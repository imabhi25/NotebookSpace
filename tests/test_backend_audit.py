"""Regression tests for the backend audit fixes. All data here is synthetic."""
import ipaddress
import uuid

import pytest
from fastapi.testclient import TestClient

from api.main import app, reset_rate_limits
from db.connection import get_connection
from db.notebook_store import _escape_like
from ingestion import parsers

client = TestClient(app)


@pytest.fixture
def nb(monkeypatch):
    """A guest with two notebooks, a pasted source, a conversation and a note in the first."""
    monkeypatch.setenv("LLM_PROVIDER", "fake")
    monkeypatch.delenv("DEMO_MODE", raising=False)
    monkeypatch.delenv("ENVIRONMENT", raising=False)
    reset_rate_limits()
    body = client.post("/auth/guest-session").json()
    h = {"Authorization": f"Bearer {body['token']}"}
    sid = client.post("/subjects", json={"name": "SYNTHETIC audit A"}, headers=h).json()["id"]
    other_sid = client.post("/subjects", json={"name": "SYNTHETIC audit B"}, headers=h).json()["id"]
    src = client.post(
        f"/subjects/{sid}/sources/paste",
        json={"title": f"SYNTHETIC audit {uuid.uuid4().hex[:8]}", "text": "SYNTHETIC TEST TEXT about heaps."},
        headers=h,
    ).json()
    conv = client.post(f"/subjects/{sid}/conversations", json={"title": "SYNTHETIC chat"}, headers=h).json()
    note = client.post(
        f"/subjects/{sid}/notes", json={"title": "SYNTHETIC note", "content": "SYNTHETIC body."}, headers=h
    ).json()
    yield {"h": h, "sid": sid, "other_sid": other_sid, "src": src["id"], "conv": conv["id"], "note": note["id"]}
    with get_connection() as conn:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("DELETE FROM users WHERE id = %s;", (body["user"]["id"],))


# --- Malformed ids answer 404, not 500 ------------------------------------------------------

@pytest.mark.parametrize(
    "method,path",
    [
        ("GET", "/subjects/not-a-uuid"),
        ("GET", "/subjects/not-a-uuid/sources"),
        ("GET", "/subjects/{sid}/sources/not-a-uuid"),
        ("GET", "/subjects/{sid}/conversations/not-a-uuid/messages"),
        ("DELETE", "/subjects/{sid}/notes/not-a-uuid"),
    ],
)
def test_malformed_ids_answer_404(nb, method, path):
    resp = client.request(method, path.format(sid=nb["sid"]), headers=nb["h"])
    assert resp.status_code == 404


def test_malformed_selected_source_ids_are_ignored_not_a_500(nb):
    url = f"/subjects/{nb['sid']}/conversations/{nb['conv']}/messages"
    resp = client.post(url, json={"question": "What about heaps?", "selected_source_ids": ["nope"]}, headers=nb["h"])
    assert resp.status_code == 200
    assert resp.json()["abstain_reason"] == "no_sources_selected"


# --- A resource addressed through the wrong notebook is not changed -------------------------

def test_wrong_notebook_cannot_rename_or_delete_a_source(nb):
    base = f"/subjects/{nb['other_sid']}/sources/{nb['src']}"
    assert client.put(base, json={"title": "SYNTHETIC hijacked"}, headers=nb["h"]).status_code == 404
    assert client.delete(base, headers=nb["h"]).status_code == 404
    src = client.get(f"/subjects/{nb['sid']}/sources/{nb['src']}", headers=nb["h"]).json()
    assert src["title"] != "SYNTHETIC hijacked"


def test_wrong_notebook_cannot_rename_or_delete_a_conversation(nb):
    base = f"/subjects/{nb['other_sid']}/conversations/{nb['conv']}"
    assert client.put(base, json={"title": "SYNTHETIC hijacked"}, headers=nb["h"]).status_code == 404
    assert client.delete(base, headers=nb["h"]).status_code == 404
    conv = client.get(f"/subjects/{nb['sid']}/conversations/{nb['conv']}", headers=nb["h"]).json()
    assert conv["title"] == "SYNTHETIC chat"


def test_wrong_notebook_cannot_edit_or_delete_a_note(nb):
    base = f"/subjects/{nb['other_sid']}/notes/{nb['note']}"
    assert client.put(base, json={"title": "SYNTHETIC hijacked"}, headers=nb["h"]).status_code == 404
    assert client.delete(base, headers=nb["h"]).status_code == 404
    note = client.get(f"/subjects/{nb['sid']}/notes/{nb['note']}", headers=nb["h"]).json()
    assert note["title"] == "SYNTHETIC note"


def test_notebook_optional_fields_can_be_cleared_or_left_unchanged(nb):
    url = f"/subjects/{nb['sid']}"
    data = {"course_code": "TEST 101", "description": "Previous term"}
    assert client.put(url, headers=nb["h"], json=data).status_code == 200
    renamed = client.put(url, headers=nb["h"], json={"name": "Renamed"}).json()
    assert all(renamed[k] == v for k, v in data.items())
    cleared = client.put(url, headers=nb["h"], json={"course_code": "", "description": "  "}).json()
    assert cleared["name"] == "Renamed"
    assert cleared["course_code"] is None and cleared["description"] is None


def test_recent_notebooks_follow_real_edits_but_not_a_replayed_save(nb):
    h, base = nb["h"], f"/subjects/{nb['sid']}"

    def recent():
        return [(s["id"], s["updated_at"]) for s in client.get("/subjects", headers=h).json()]

    def check_write(method, path, **kwargs):
        before = dict(recent())[nb["sid"]]
        response = client.request(method, base + path, headers=h, **kwargs)
        assert response.status_code == 200
        first_id, last_edit = recent()[0]
        assert first_id == nb["sid"] and last_edit > before
        assert client.get(base, headers=h).json()["updated_at"] == last_edit
        return response.json()

    client.put(f"/subjects/{nb['other_sid']}", headers=h, json={"name": "Most recent"})
    assert recent()[0][0] == nb["other_sid"]
    draft = {"title": "A reminder", "content": "Bring handout", "request_id": str(uuid.uuid4())}
    note = check_write("POST", "/notes", json=draft)
    saved = recent()
    assert client.post(base + "/notes", headers=h, json=draft).json()["id"] == note["id"]
    assert recent() == saved
    updated = check_write("PUT", f"/notes/{note['id']}", json={"content": "Read handout"})
    assert updated["title"] == draft["title"]
    check_write("DELETE", f"/notes/{note['id']}")
    check_write("PUT", f"/sources/{nb['src']}", json={"title": "Revised label"})
    conversation = f"/conversations/{nb['conv']}"
    check_write("PUT", conversation, json={"title": "Planning"})
    check_write("POST", conversation + "/messages", json={"question": "Review", "selected_source_ids": []})
    check_write("DELETE", conversation + "/messages")
    check_write("DELETE", conversation)


def test_note_create_is_idempotent_per_notebook_even_after_edits(nb):
    url = f"/subjects/{nb['sid']}/notes"
    data = {"request_id": str(uuid.uuid4()), "title": "Same title", "content": "First"}
    first = client.post(url, headers=nb["h"], json=data).json()
    note_id = first["id"]
    result = client.put(f"{url}/{note_id}", headers=nb["h"], json={"content": "Revised"})
    assert result.status_code == 200
    replay = client.post(url, headers=nb["h"], json=data).json()
    assert replay["id"] == note_id and replay["content"] == "Revised"
    assert len([n for n in client.get(url, headers=nb["h"]).json() if n["title"] == data["title"]]) == 1
    other = client.post(f"/subjects/{nb['other_sid']}/notes", headers=nb["h"], json=data).json()
    assert other["id"] != note_id and other["content"] == "First"
    data["request_id"] = str(uuid.uuid4())
    assert client.post(url, headers=nb["h"], json=data).json()["id"] != note_id


def test_autosave_allows_title_only_notes_and_clearing_the_body(nb):
    base = f"/subjects/{nb['sid']}/notes"
    created = client.post(base, json={"title": "Lecture notes", "content": ""}, headers=nb["h"])
    assert created.status_code == 200
    assert created.json()["content"] == ""
    url = f"{base}/{nb['note']}"
    assert client.put(url, json={"content": ""}, headers=nb["h"]).status_code == 200
    assert client.get(url, headers=nb["h"]).json()["content"] == ""
    assert client.put(url, json={"title": "  "}, headers=nb["h"]).status_code == 422


# --- Retry only replaces an assistant turn of the same conversation -------------------------

def test_retry_never_deletes_a_user_message(nb):
    url = f"/subjects/{nb['sid']}/conversations/{nb['conv']}/messages"
    client.post(url, json={"question": "What about heaps?", "selected_source_ids": [nb["src"]]}, headers=nb["h"])
    before = client.get(url, headers=nb["h"]).json()
    user_msg = next(m for m in before if m["role"] == "user")

    client.post(
        url,
        json={
            "question": "What about heaps?",
            "selected_source_ids": [nb["src"]],
            "is_retry": True,
            "retry_message_id": user_msg["id"],
        },
        headers=nb["h"],
    )
    after = client.get(url, headers=nb["h"]).json()
    assert user_msg["id"] in [m["id"] for m in after]


# --- Input limits -----------------------------------------------------------------------

def test_overlong_password_is_rejected_before_hashing():
    resp = client.post(
        "/auth/register", json={"email": f"audit_{uuid.uuid4().hex}@test.com", "password": "x" * 10_000}
    )
    assert resp.status_code == 422


# --- Keyword search treats LIKE wildcards literally --------------------------------------

def test_like_wildcards_are_escaped():
    assert _escape_like("max_len") == "max\\_len"
    assert _escape_like("50%") == "50\\%"
    assert _escape_like("a\\b") == "a\\\\b"


# --- URL fetching -------------------------------------------------------------------------

@pytest.mark.parametrize("addr", ["100.64.0.1", "::ffff:127.0.0.1", "169.254.169.254", "10.0.0.5", "127.0.0.1"])
def test_non_public_addresses_are_blocked(addr):
    assert parsers.is_ip_private_or_restricted(ipaddress.ip_address(addr))


def test_public_address_is_allowed():
    assert not parsers.is_ip_private_or_restricted(ipaddress.ip_address("93.184.216.34"))


def test_oversized_page_stops_downloading_at_the_limit(monkeypatch):
    pulled = {"n": 0}

    class _Endless:
        is_redirect = False
        status_code = 200
        headers = {"content-type": "text/html"}
        charset_encoding = None

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def iter_bytes(self):
            while True:
                pulled["n"] += 1
                yield b"x" * 1024 * 1024

    class _Client:
        def __init__(self, *a, **k):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def stream(self, method, url, headers=None):
            return _Endless()

    monkeypatch.setattr(parsers, "validate_url_safe", lambda url: None)
    monkeypatch.setattr(parsers.httpx, "Client", _Client)
    with pytest.raises(ValueError, match="5 MB"):
        parsers.fetch_and_parse_url("https://example.org/huge")
    assert pulled["n"] <= 6


def test_clear_is_scoped_atomic_and_independent_of_question_limits(nb):
    from db.notebook_store import save_message

    uid = client.get("/auth/me", headers=nb["h"]).json()["id"]
    url = f"/subjects/{nb['sid']}/conversations/{nb['conv']}/messages"
    for i in range(20):
        save_message(user_id=uid, conversation_id=nb["conv"], role="user" if i % 2 == 0 else "assistant", content=str(i))
    ids = [m["id"] for m in client.get(url, headers=nb["h"]).json()]
    # No partial removal when a stale selection names a missing message.
    assert client.delete(url, headers=nb["h"], params={"message_ids": [ids[0], str(uuid.uuid4())]}).status_code == 409
    assert client.delete(url.replace(nb["sid"], nb["other_sid"]), headers=nb["h"]).status_code == 404
    assert [m["id"] for m in client.get(url, headers=nb["h"]).json()] == ids
    assert client.delete(url, headers=nb["h"], params={"message_ids": ids[2:4]}).json() == {"deleted": 2}
    assert [m["id"] for m in client.get(url, headers=nb["h"]).json()] == ids[:2] + ids[4:]
    assert client.delete(url, headers=nb["h"]).json() == {"deleted": 18}
    assert client.get(url, headers=nb["h"]).json() == []
    assert client.post(url, json={"question": "Still available?"}, headers=nb["h"]).status_code == 200


def test_failed_or_late_replacement_cannot_destroy_a_turn(nb):
    from db.notebook_store import TurnChangedError, save_message

    uid = client.get("/auth/me", headers=nb["h"]).json()["id"]
    url = f"/subjects/{nb['sid']}/conversations/{nb['conv']}/messages"
    base = {"user_id": uid, "conversation_id": nb["conv"]}
    q = save_message(**base, role="user", content="What are heaps?")
    old = save_message(**base, role="assistant", content="Original answer", reply_to_id=q["id"])
    retry = {**base, "role": "assistant", "reply_to_id": q["id"], "replace_message_id": old["id"]}
    # JSON serialization fails after the old answer has been deleted in the transaction.
    with pytest.raises(TypeError):
        save_message(**retry, content="Bad metadata", citations=[{"file": object()}])
    assert client.get(url, headers=nb["h"]).json() == [q, old]
    new = save_message(**retry, content="Updated answer")
    assert new["created_at"] == old["created_at"]
    with pytest.raises(TurnChangedError):
        save_message(**retry, content="Stale retry")
    assert client.get(url, headers=nb["h"]).json() == [q, new]
    assert client.delete(url, headers=nb["h"]).status_code == 200
    with pytest.raises(TurnChangedError):
        save_message(**base, role="assistant", content="Late response", reply_to_id=q["id"])
    stale = client.post(url, headers=nb["h"], json={
        "question": q["content"], "selected_source_ids": [nb["src"]],
        "is_retry": True, "retry_message_id": new["id"],
    })
    assert stale.status_code == 409
    assert client.get(url, headers=nb["h"]).json() == []


def test_old_answer_survives_unavailable_provider_and_mismatched_retries(nb, monkeypatch):
    import answering.notebook_answer as notebook
    from answering.llm import LLMServiceError
    from db.notebook_store import save_message

    class Offline:
        def generate(self, system, user):
            raise LLMServiceError("quota", "provider diagnostic")

    monkeypatch.setattr(notebook, "get_llm_client", lambda: Offline())
    uid = client.get("/auth/me", headers=nb["h"]).json()["id"]
    url = f"/subjects/{nb['sid']}/conversations/{nb['conv']}/messages"
    base = {"user_id": uid, "conversation_id": nb["conv"]}
    q = save_message(**base, role="user", content="What are heaps?")
    old = save_message(**base, role="assistant", content="Original answer")
    retry = {"question": q["content"], "selected_source_ids": [nb["src"]], "is_retry": True, "retry_message_id": old["id"]}
    for payload in [retry, {**retry, "question": "Other question"}, {**retry, "selected_source_ids": []}]:
        response = client.post(url, headers=nb["h"], json=payload)
        assert response.status_code == 409
        assert "provider diagnostic" not in response.text
        assert client.get(url, headers=nb["h"]).json() == [q, old]
