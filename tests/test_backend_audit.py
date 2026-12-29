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


def test_delete_confirmation_only_removes_the_notebook_revision_that_was_reviewed(nb):
    h = nb["h"]
    path = f"/subjects/{nb['sid']}"
    original = client.get(path, headers=h).json()
    note = client.post(path + "/notes", headers=h, json={"title": "Other tab", "content": "New work"}).json()
    stale = {"expected_updated_at": original["updated_at"]}
    assert client.delete(path, headers=h, params=stale).status_code == 409
    assert client.delete(path, headers=h, params={"expected_updated_at": "invalid"}).status_code == 422
    assert note in client.get(path + "/notes", headers=h).json()
    updated = client.get(path, headers=h).json()
    revision = {"expected_updated_at": updated["updated_at"]}
    assert client.delete(path, headers=h, params=revision).status_code == 200
    assert client.delete(path, headers=h, params=revision).status_code == 404
    assert client.get(f"/subjects/{nb['other_sid']}", headers=h).status_code == 200


def test_nearer_unselected_chunks_cannot_crowd_out_public_or_selected_passages(nb, monkeypatch):
    """Exercise pgvector with many closer matches that neither search may return."""
    from db import retrieval
    from db.connection import transaction
    from db.notebook_store import search_scoped

    vector = [1.0] + [0.0] * 383
    monkeypatch.setattr(retrieval, "embed_text", lambda _: vector)
    monkeypatch.setattr("ingestion.embedder.embed_text", lambda _: vector)
    with transaction() as conn, conn.transaction(force_rollback=True):
        # Make the approximate plan attractive even in a small test database.
        # Its first few neighbors are all outside both eligible sets.
        conn.execute("SET LOCAL jit = off")
        conn.execute("SET LOCAL enable_sort = off")
        conn.execute("SET LOCAL enable_seqscan = off")
        conn.execute("SET LOCAL hnsw.ef_search = 3")
        conn.execute("SET LOCAL hnsw.iterative_scan = off")
        user = conn.execute("SELECT user_id FROM subjects WHERE id = %s", (nb["sid"],)).fetchone()[0]
        other = conn.execute(
            """INSERT INTO sources (user_id, subject_id, title, file_name, source_type)
               VALUES (%s, %s, 'Omitted', 'omitted.txt', 'txt') RETURNING id""", (user, nb["sid"]),
        ).fetchone()[0]
        conn.execute(
            """INSERT INTO chunks (user_id, subject_id, source_id, file_name, page_number, chunk_index, chunk_text, embedding)
               SELECT %s, %s, %s, 'omitted.txt', 1, i, 'Omitted',
                      (ARRAY[1::real, (i * 0.00001)::real] || array_fill(0::real, ARRAY[382]))::vector
               FROM generate_series(1, 100) AS i""", (user, nb["sid"], other),
        )
        name = f"shared-{uuid.uuid4()}.pdf"
        doc = conn.execute("INSERT INTO documents (file_name) VALUES (%s) RETURNING id", (name,)).fetchone()[0]
        conn.execute(
            """INSERT INTO chunks (document_id, file_name, page_number, chunk_index, chunk_text, embedding)
               VALUES (%s, %s, 1, 0, 'Public', %s::vector)""", (doc, name, [1.0, 0.02] + [0.0] * 382),
        )
        shared = retrieval.search("unrelated", k=1)
        selected = search_scoped("unrelated", user, nb["sid"], [nb["src"]], k=1)
        assert [hit["file_name"] for hit in shared] == [name]
        assert [hit["source_id"] for hit in selected] == [nb["src"]]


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


def test_only_the_matching_note_acknowledges_a_pending_create_after_reload(nb):
    path = f"/subjects/{nb['sid']}/notes"
    data = {"title": "Same title", "content": "", "request_id": str(uuid.uuid4())}
    pending = {"pending_request_id": data["request_id"]}
    saved = client.post(path, headers=nb["h"], json=data).json()
    client.post(path, headers=nb["h"], json={**data, "request_id": str(uuid.uuid4())})
    rows = client.get(path, headers=nb["h"], params=pending).json()
    assert [n for n in rows if "request_id" in n] == [{**saved, "request_id": data["request_id"]}]
    assert not any("request_id" in n for n in client.get(path, headers=nb["h"]).json())
    assert client.get(f"/subjects/{nb['other_sid']}/notes", headers=nb["h"], params=pending).json() == []


def test_stale_note_writes_cannot_overwrite_or_delete_newer_edits(nb):
    h = nb["h"]
    path = f"/subjects/{nb['sid']}/notes/{nb['note']}"
    original = client.get(path, headers=h).json()
    version = {"expected_updated_at": original["updated_at"]}
    changes = {**version, "content": "First tab"}
    saved = client.put(path, json=changes, headers=h).json()
    assert saved["updated_at"] > original["updated_at"]
    # A retry after the response was lost must acknowledge the committed
    # change without advancing the version again.
    assert client.put(path, json=changes, headers=h).json() == saved
    for stale in (
        client.put(path, json={**version, "content": "Second tab"}, headers=h),
        client.delete(path, params=version, headers=h),
    ):
        assert stale.status_code == 409
        assert stale.json()["current_note"] == saved
    assert client.get(path, headers=h).json() == saved
    current = {"expected_updated_at": saved["updated_at"].replace("+00:00", "Z")}
    assert client.delete(path, params=current, headers=h).status_code == 200
    assert client.put(path, json=changes, headers=h).status_code == 404
    assert client.delete(path, params=current, headers=h).status_code == 404


def test_note_conflicts_are_scoped_and_require_a_valid_timestamp(nb):
    path = f"/subjects/{nb['sid']}/notes/{nb['note']}"
    other_path = f"/subjects/{nb['other_sid']}/notes/{nb['note']}"
    for url, stamp, expected in (
        (other_path, "2026-01-01T00:00:00Z", 404),
        (path, "2026-01-01T00:00:00", 422),
        (path, "invalid", 422),
    ):
        version = {"expected_updated_at": stamp}
        for result in (
            client.put(url, headers=nb["h"], json={**version, "title": "Unrelated"}),
            client.delete(url, headers=nb["h"], params=version),
        ):
            assert result.status_code == expected
            assert "current_note" not in result.json()
    assert client.get(path, headers=nb["h"]).json()["title"] == "SYNTHETIC note"


def test_concurrent_note_updates_accept_exactly_one_writer(nb):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    path = f"/subjects/{nb['sid']}/notes/{nb['note']}"
    stamp = client.get(path, headers=nb["h"]).json()["updated_at"]
    start = Barrier(2)

    def write(text):
        start.wait(timeout=10)
        return client.put(path, headers=nb["h"], json={"expected_updated_at": stamp, "content": text})

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(write, ["Concurrent A", "Concurrent B"]))
    winner, loser = sorted(results, key=lambda response: response.status_code)
    assert (winner.status_code, loser.status_code) == (200, 409)
    assert loser.json()["current_note"] == winner.json() == client.get(path, headers=nb["h"]).json()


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


@pytest.mark.parametrize("removal", ["pair", "request", "single"])
def test_conversation_title_follows_the_first_remaining_question(nb, removal):
    h, path = nb["h"], f"/subjects/{nb['sid']}/conversations"
    chat = client.post(path, headers=h, json={}).json()
    base = f"{path}/{chat['id']}"
    url = base + "/messages"

    def ask(question):
        key = str(uuid.uuid4())
        response = client.post(url, headers=h, json={"question": question, "request_id": key})
        assert response.status_code == 200
        return key, response.json()

    def title():
        return client.get(base, headers=h).json()["title"]

    first = "📒" * 40 + " private question"
    key, answer = ask(first)
    ask("Keep this one")
    assert title() == first[:40] + "..."
    if removal == "pair":
        query = {"message_ids": [answer["question_id"], answer["id"]]}
        assert client.delete(url, headers=h, params=query).json() == {"deleted": 2}
    elif removal == "request":
        assert client.delete(f"{base}/turns/{key}", headers=h).json() == {"deleted": 2}
    else:
        assert client.delete(f"{url}/{answer['id']}", headers=h).status_code == 200
        assert title() == first[:40] + "..."
        assert client.delete(f"{url}/{answer['question_id']}", headers=h).status_code == 200
    assert title() == "Keep this one"
    assert client.delete(url, headers=h).json() == {"deleted": 2}
    assert title() == "New Conversation"
    ask("Fresh question")
    assert title() == "Fresh question"
    assert client.put(base, headers=h, json={"title": "My study notes"}).status_code == 200
    assert client.delete(url, headers=h).json() == {"deleted": 2}
    assert title() == "My study notes"


def test_simultaneous_questions_keep_the_first_title_and_each_answer_with_its_question(nb):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from db.notebook_store import (
        create_conversation, get_conversation_by_id, get_messages_for_conversation, save_message,
    )

    uid = client.get("/auth/me", headers=nb["h"]).json()["id"]
    chat = create_conversation(uid, nb["sid"])
    cid = chat["id"]
    gate = Barrier(2, timeout=10)

    def ask(text):
        gate.wait()
        question = save_message(uid, cid, "user", text)
        # Both tabs have submitted their question before either answer arrives.
        gate.wait()
        save_message(uid, cid, "assistant", f"Answer to {text}", reply_to_id=question["id"])

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(ask, ("Question A", "Question B")))
    rows = get_messages_for_conversation(uid, cid)
    assert [row["role"] for row in rows] == ["user", "assistant", "user", "assistant"]
    assert get_conversation_by_id(uid, cid)["title"] == rows[0]["content"]
    for i in (0, 2):
        assert rows[i + 1]["content"] == f"Answer to {rows[i]['content']}"


def test_lost_chat_response_and_repeat_questions_are_different_turns(nb):
    base = f"/subjects/{nb['sid']}/conversations/{nb['conv']}"
    url, h = base + "/messages", nb["h"]
    body = {"question": "Same wording?", "selected_source_ids": [], "request_id": str(uuid.uuid4())}
    first = client.post(url, headers=h, json=body).json()
    replay = client.post(url, headers=h, json=body)
    assert replay.status_code == 200 and replay.json()["id"] == first["id"]
    changed = {**body, "question": "Another question?"}
    assert client.post(url, headers=h, json=changed).status_code == 409
    # If the first transmission never arrived, a retry with a fresh request
    # must not replace an earlier question with identical text.
    second = {**body, "request_id": str(uuid.uuid4()), "is_retry": True, "retry_message_id": "error-local"}
    next_answer = client.post(url, headers=h, json=second).json()
    rows = client.get(url, headers=h).json()
    assert len(rows) == 4 and rows[1]["id"] == first["id"] and rows[3]["id"] == next_answer["id"]
    assert rows[0]["id"] == first["question_id"] and rows[2]["id"] == next_answer["question_id"]
    turn = f"{base}/turns/{body['request_id']}"
    assert client.delete(turn.replace(nb['sid'], nb['other_sid']), headers=h).status_code == 404
    assert client.delete(turn, headers=h).json() == {"deleted": 2}
    assert client.delete(turn, headers=h).json() == {"deleted": 0}
    assert [m["id"] for m in client.get(url, headers=h).json()] == [m["id"] for m in rows[2:]]


def test_stopping_an_inflight_turn_survives_reload_and_blocks_a_late_reply(nb):
    from db.notebook_store import TurnChangedError, question_id_for_request, save_message

    uid = client.get("/auth/me", headers=nb["h"]).json()["id"]
    request_id = uuid.uuid4()
    base = f"/subjects/{nb['sid']}/conversations/{nb['conv']}"
    turn = f"{base}/turns/{request_id}"
    kw = {"user_id": uid, "conversation_id": nb["conv"]}
    q = save_message(**kw, role="user", content="Stop this turn", request_id=request_id)
    assert q["id"] == str(question_id_for_request(nb["conv"], request_id))
    followup = save_message(**kw, role="user", content="Next turn")
    a = save_message(**kw, role="assistant", content="Next answer", reply_to_id=followup["id"])
    result = client.post(turn + "/stop", headers=nb["h"])
    assert result.status_code == 200 and result.json()["abstain_reason"] == "stopped"
    assert client.post(turn + "/stop", headers=nb["h"]).json()["id"] == result.json()["id"]
    with pytest.raises(TurnChangedError):
        save_message(**kw, role="assistant", content="Late reply", reply_to_id=q["id"])
    rows = client.get(base + "/messages", headers=nb["h"]).json()
    assert [m["id"] for m in rows] == [q["id"], result.json()["id"], followup["id"], a["id"]]
    assert client.delete(turn, headers=nb["h"]).json()["deleted"] == 2
    assert client.post(turn + "/stop", headers=nb["h"]).status_code == 404


def test_replay_does_not_start_another_call_and_stop_wins_while_generating(nb, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from answering.llm import LLMResponse

    generating, finish = Event(), Event()
    calls = []

    class SlowProvider:
        model = "test"

        def generate(self, system, user):
            calls.append("generate")
            generating.set()
            assert finish.wait(15)
            return LLMResponse('{"supported":true,"answer":"Later answer","citations":[]}', 1, 1, 0.2)

    monkeypatch.setattr("answering.notebook_answer.get_llm_client", lambda: SlowProvider())
    h = nb["h"]
    base = f"/subjects/{nb['sid']}/conversations/{nb['conv']}"
    data = {"question": "What are heaps?", "selected_source_ids": [nb["src"]], "request_id": str(uuid.uuid4())}
    url = base + "/messages"
    with ThreadPoolExecutor(max_workers=1) as pool:
        original = pool.submit(client.post, url, headers=h, json=data)
        try:
            assert generating.wait(10)
            assert client.post(url, headers=h, json=data).status_code == 409
            stop = client.post(f"{base}/turns/{data['request_id']}/stop", headers=h)
            assert stop.json()["abstain_reason"] == "stopped"
        finally:
            finish.set()
        assert original.result(timeout=10).status_code == 409
    assert len(calls) == 1
    saved = client.get(url, headers=h).json()
    assert len(saved) == 2 and saved[1]["id"] == stop.json()["id"]
    assert client.post(url, headers=h, json=data).json()["abstain_reason"] == "stopped"
    retry = client.post(url, headers=h, json={**data, "is_retry": True})
    assert retry.json()["content"] == "Later answer" and len(calls) == 2
    assert len(client.get(url, headers=h).json()) == 2
    # A delayed stop must not delete the completed answer.
    assert client.post(f"{base}/turns/{data['request_id']}/stop", headers=h).json()["id"] == retry.json()["id"]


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


@pytest.mark.parametrize("failure", ["blank", "unsupported", "embedding", "database"])
def test_replacement_failure_preserves_ready_source_and_passages(nb, monkeypatch, failure):
    from api import main

    url = f"/subjects/{nb['sid']}/sources/{nb['src']}"
    before = client.get(url, headers=nb["h"]).json()
    assert before["status"] == "ready" and before["passages"]
    file = ("lecture.txt", b"New material on graphs.")
    if failure == "blank":
        file = ("empty.txt", b"  \n")
    elif failure == "unsupported":
        file = ("notes.csv", b"abc")
    else:
        def fail(*args, **kwargs):
            raise RuntimeError("private processing detail")
        monkeypatch.setattr(main, "embed_batch" if failure == "embedding" else "update_source_status", fail)
    response = client.put(url + "/replace", data={"expected_updated_at": before["updated_at"]},
                          files={"file": file}, headers=nb["h"])
    assert response.status_code in (400, 422, 503)
    assert "private processing detail" not in response.text
    assert client.get(url, headers=nb["h"]).json() == before


def test_source_review_guards_rename_removal_retry_and_replacement(nb):
    url = f"/subjects/{nb['sid']}/sources/{nb['src']}"
    h = nb["h"]
    before = client.get(url, headers=h).json()
    guard = {"expected_updated_at": before["updated_at"]}
    assert client.put(url, headers=h, json={"title": "My notes", **guard}).is_success
    file = {"file": ("new.md", b"Updated guide to graph algorithms.")}
    assert client.put(url + "/replace", data=guard, files=file, headers=h).status_code == 409
    assert client.put(url, json={"title": "Outdated", **guard}, headers=h).status_code == 409
    assert client.post(url + "/retry", params=guard, headers=h).status_code == 409
    assert client.delete(url, params=guard, headers=h).status_code == 409
    renamed = client.get(url, headers=h).json()
    assert renamed["title"] == "My notes" and renamed["passages"][0]["id"] == before["passages"][0]["id"]
    reviewed = {"expected_updated_at": renamed["updated_at"]}
    assert client.put(url + "/replace", files=file, headers=h).status_code == 422
    assert client.put(url + "/replace", files=file, data=reviewed, headers=h).is_success
    after = client.get(url, headers=h).json()
    assert after["version"] == before["version"] + 1 and after["id"] == before["id"]
    assert after["title"] == "My notes" and after["file_name"] == "new.md"
    assert after["source_type"] == "markdown" and after["source_url"] is None
    assert "graph algorithms" in after["raw_content"] and "graph algorithms" in after["passages"][0]["text"]
    assert client.delete(url, params=reviewed, headers=h).status_code == 409
    assert client.delete(url, params={"expected_updated_at": after["updated_at"]}, headers=h).is_success


def test_change_during_embedding_cancels_replacement_without_holding_the_notebook_lock(nb, monkeypatch):
    from api import main

    url = f"/subjects/{nb['sid']}/sources/{nb['src']}"
    h = nb["h"]
    before = client.get(url, headers=h).json()
    embed = main.embed_batch

    def concurrent_rename(texts):
        assert client.put(url, json={"title": "Changed in another tab"}, headers=h).is_success
        return embed(texts)

    monkeypatch.setattr(main, "embed_batch", concurrent_rename)
    response = client.put(url + "/replace", headers=h, data={"expected_updated_at": before["updated_at"]},
                          files={"file": ("new.txt", b"Replacement lecture on graphs.")})
    assert response.status_code == 409
    current = client.get(url, headers=h).json()
    assert current["title"] == "Changed in another tab"
    assert current["raw_content"] == before["raw_content"] and current["version"] == before["version"]


@pytest.mark.parametrize("old_fetch_succeeds", [True, False])
def test_late_url_import_cannot_overwrite_or_remove_its_replacement(nb, monkeypatch, old_fetch_succeeds):
    from api import main

    base, h = f"/subjects/{nb['sid']}/sources", nb["h"]
    stored = []

    def late_fetch(url, title):
        # Let the interruption timeout release this slot, then replace the
        # expired URL before its original network request comes back.
        with get_connection() as conn, conn.transaction():
            source_id = str(conn.execute(
                """UPDATE sources SET updated_at = clock_timestamp() - interval '1 day'
                   WHERE subject_id = %s AND source_url = %s RETURNING id""",
                (nb["sid"], url),
            ).fetchone()[0])
        failed = next(s for s in client.get(base, headers=h).json() if s["id"] == source_id)
        assert failed["status"] == "failed"
        path = f"{base}/{source_id}"
        response = client.put(path + "/replace", headers=h, data={"expected_updated_at": failed["updated_at"]},
                              files={"file": ("current.txt", b"Current material about networks.")})
        assert response.is_success
        stored.append((path, client.get(path, headers=h).json()))
        if old_fetch_succeeds:
            return "Old name", [("old.txt", 1, "Stale material from the previous URL.")]
        raise main.SourceInputError("The old request timed out.")

    monkeypatch.setattr(main, "fetch_and_parse_url", late_fetch)
    response = client.post(base + "/url", headers=h, json={"url": "https://example.org/lecture"})
    assert len(stored) == 1
    path, replaced = stored[0]
    assert client.get(path, headers=h).json() == replaced
    assert response.status_code == 409


def test_stale_session_mutations_leave_new_messages_and_titles_intact(nb):
    url = f"/subjects/{nb['sid']}/conversations/{nb['conv']}"
    headers = nb["h"]
    reviewed = client.get(url, headers=headers).json()
    guard = {"expected_updated_at": reviewed["updated_at"]}
    assert client.post(url + "/messages", json={"question": "Newer question"}, headers=headers).is_success
    newer = client.get(url, headers=headers).json()
    assert newer["updated_at"] != reviewed["updated_at"]
    assert client.delete(url, params=guard, headers=headers).status_code == 409
    assert client.put(url, json={"title": "Stale title", **guard}, headers=headers).status_code == 409
    assert client.get(url, headers=headers).json() == newer
    assert len(client.get(url + "/messages", headers=headers).json()) == 2
    foreign = url.replace(nb["sid"], nb["other_sid"])
    assert client.delete(foreign, params=guard, headers=headers).status_code == 404
    guard = {"expected_updated_at": newer["updated_at"]}
    assert client.put(url, json={"title": "Reviewed", **guard}, headers=headers).is_success
    assert client.delete(url, params=guard, headers=headers).status_code == 409
    current = client.get(url, headers=headers).json()
    assert current["title"] == "Reviewed"
    assert client.delete(url, params={"expected_updated_at": current["updated_at"]}, headers=headers).is_success


def test_clear_requires_the_exact_reviewed_history_even_after_a_same_size_retry(nb):
    from db.notebook_store import save_message

    url = f"/subjects/{nb['sid']}/conversations/{nb['conv']}/messages"
    h = nb["h"]
    base = {"user_id": client.get("/auth/me", headers=h).json()["id"], "conversation_id": nb["conv"]}
    q = save_message(**base, role="user", content="Question")
    a = save_message(**base, role="assistant", content="Answer", reply_to_id=q["id"])
    stale = {"expected_message_ids": [q["id"], a["id"]]}
    updated = save_message(**base, role="assistant", content="New answer", reply_to_id=q["id"], replace_message_id=a["id"])
    current = {"expected_message_ids": [q["id"], updated["id"]]}
    clear = url + "/clear"
    assert client.post(clear, json={}, headers=h).status_code == 422
    assert client.post(clear, json=stale, headers=h).status_code == 409
    assert client.post(clear, json={"expected_message_ids": []}, headers=h).status_code == 409
    assert client.post(clear.replace(nb["sid"], nb["other_sid"]), json=current, headers=h).status_code == 404
    assert [m["id"] for m in client.get(url, headers=h).json()] == current["expected_message_ids"]
    assert client.post(clear, json=current, headers=h).json() == {"deleted": 2}
    assert client.get(url, headers=h).json() == []
    assert client.post(clear, json={"expected_message_ids": []}, headers=h).json() == {"deleted": 0}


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
