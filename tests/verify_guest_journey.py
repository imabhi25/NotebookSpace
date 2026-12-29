"""Exercise NotebookSpace in clean browser contexts against a local test API.

Run with LLM_PROVIDER=fake on the server. The sample has real, seeded citations.
The question checks use the normal HTTP, embedding, storage and UI code paths.
"""
from collections import Counter
import os
from pathlib import Path
import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Page, expect, sync_playwright


FRONTEND_URL = os.getenv("FRONTEND_URL", "http://127.0.0.1:5173").rstrip("/")
SCREENSHOTS_DIR = os.getenv("NOTEBOOKSPACE_SCREENSHOTS_DIR")


def snapshot(page: Page, name: str) -> None:
    if SCREENSHOTS_DIR:
        directory = Path(SCREENSHOTS_DIR)
        directory.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=directory / f"{name}.png", animations="disabled")


def button(page: Page, name: str):
    return page.get_by_role("button", name=name, exact=True)


def expect_write(page: Page, path: str, method: str = "POST"):
    return page.expect_response(
        lambda r: r.request.method == method and urlsplit(r.url).path.endswith(path),
        timeout=90_000,
    )


def check_sample(page: Page) -> str:
    expect(page.get_by_role("heading", name="My notebooks")).to_be_visible(timeout=90_000)
    expect(page.get_by_role("button", name=re.compile("sign in|register", re.I))).to_have_count(0)
    expect(page.get_by_test_id("guest-workspace-banner")).to_be_visible()
    snapshot(page, "guest_01_dashboard")
    with expect_write(page, "/subjects/sample") as sample:
        page.get_by_test_id("create-sample-notebook-btn").click()
    expect(page.get_by_test_id("answer-view")).to_be_visible(timeout=120_000)
    expect(page.get_by_test_id("conflict-view")).to_contain_text("5 percent per day")
    expect(page.get_by_test_id("select-all-sources")).to_be_checked()
    button(page, "Sources").click()
    page.get_by_role("menuitem", name="syllabus.pdf, page 2").click()
    expect(page.get_by_test_id("source-reader")).to_contain_text("10 percent per day")
    button(page, "Back to answer").click()
    button(page, "More actions").click()
    page.get_by_role("menuitem", name="Retrieval details").click()
    expect(page.get_by_test_id("retrieval-map-view")).to_be_visible()
    button(page, "Back to notes").click()
    with expect_write(page, "/notes") as saved:
        button(page, "Save to note").click()
    assert saved.value.ok and saved.value.json()["citations"]
    expect(page.get_by_role("complementary", name="Study panel")).to_contain_text("late penalty")
    print("Sample creation, citation reader, retrieval details and saved answer passed.")
    return sample.value.json()["id"]


def check_recovery(page: Page, sample_id: str) -> None:
    # A transient identity check failure must not replace a visitor's workspace.
    token = page.evaluate("localStorage.getItem('notebook_auth_token')")
    assert token
    page.route("**/auth/me", lambda route: route.fulfill(
        status=503,
        headers={"Access-Control-Allow-Origin": FRONTEND_URL},
        json={"detail": "Temporary outage"},
    ))
    page.reload()
    expect(page.get_by_role("alert")).to_contain_text("Could not load your notebooks")
    page.unroute("**/auth/me")
    button(page, "Try again").click()
    expect(page.get_by_test_id("answer-view")).to_be_visible()
    assert token == page.evaluate("localStorage.getItem('notebook_auth_token')")

    # Leave a deletion confirmation and a sample menu open in other tabs.
    delete_tab = page.context.new_page()
    reset_tab = page.context.new_page()
    errors = []
    for tab in (delete_tab, reset_tab):
        tab.on("pageerror", lambda error: errors.append(str(error)))
        tab.goto(FRONTEND_URL)
        tab.get_by_role("button", name=re.compile("^Options for ")).first.click()
    delete_tab.get_by_role("menuitem", name="Delete…").click()

    # Lose a response *after* the real server has committed the note.
    committed = []

    def drop_response(route):
        if route.request.method != "POST":
            return route.continue_()
        response = route.fetch()
        assert response.ok
        committed.append(response.json()["id"])
        route.abort("failed")

    page.route("**/subjects/*/notes", drop_response)
    page.get_by_test_id("new-note-btn").click()
    page.get_by_role("textbox", name="Note title").fill("Retry exercise")
    body = page.get_by_role("textbox", name="Note body")
    body.fill("Keep this after a dropped response.")
    expect(button(page, "Retry save")).to_be_visible()
    expect(body).to_have_text("Keep this after a dropped response.")
    page.unroute("**/subjects/*/notes")
    with expect_write(page, "/notes") as replay:
        button(page, "Retry save").click()
    assert committed == [replay.value.json()["id"]]
    button(page, "Notes").click()
    page.reload()
    expect(page.get_by_text("Retry exercise", exact=True)).to_have_count(1)

    # Neither stale tab may delete the newly committed work.
    with expect_write(delete_tab, f"/subjects/{sample_id}", "DELETE") as stale_delete:
        delete_tab.get_by_test_id("confirm-delete-subject-btn").click()
    assert stale_delete.value.status == 409
    expect(delete_tab.get_by_role("alert")).to_contain_text("Nothing was deleted")
    button(delete_tab, "Review notebook").click()
    expect(delete_tab.get_by_text("Retry exercise", exact=True)).to_be_visible()
    delete_tab.close()
    reset_tab.once("dialog", lambda dialog: dialog.accept())
    with expect_write(reset_tab, "/subjects/sample") as stale_reset:
        reset_tab.get_by_test_id(f"reset-sample-{sample_id}").click()
    assert stale_reset.value.status == 409
    expect(reset_tab.get_by_role("alert")).to_contain_text("sample changed")
    expect(button(reset_tab, "Try again")).to_have_count(0)
    reset_tab.close()
    assert not errors, errors
    print("Stale delete and reset preserved the newer note.")

    # Replace the seeded notebook without a destructive client-side delete.
    button(page, "Back to notebooks").click()
    page.get_by_role("button", name=re.compile("^Options for ")).first.click()
    page.once("dialog", lambda dialog: dialog.accept())
    with expect_write(page, "/subjects/sample") as reset:
        page.get_by_test_id(f"reset-sample-{sample_id}").click()
    assert parse_qs(urlsplit(reset.value.url).query)["replace_subject_id"] == [sample_id]
    assert "expected_updated_at" in parse_qs(urlsplit(reset.value.url).query)
    assert reset.value.ok and reset.value.json()["id"] != sample_id
    expect(page.get_by_test_id("conflict-view")).to_contain_text("5 percent per day")
    expect(page.get_by_text("Retry exercise", exact=True)).to_have_count(0)
    print("Session recovery, interrupted note save, retry and sample reset passed.")


def check_edits(page: Page) -> None:
    source = page.get_by_role("checkbox", name="Select syllabus.pdf")
    source.uncheck()
    page.get_by_test_id("new-note-btn").click()
    page.get_by_role("textbox", name="Note title").fill("Office hours")
    page.get_by_role("textbox", name="Note body").fill("Bring the revised proof on Monday.")
    # Leave before the autosave debounce. There must be exactly one complete note.
    button(page, "Back to notebooks").click()
    expect(page.get_by_role("heading", name="My notebooks")).to_be_visible()
    page.go_back()
    expect(source).not_to_be_checked()
    expect(page.get_by_text("Bring the revised proof on Monday.", exact=True)).to_be_visible()
    page.get_by_test_id("new-note-btn").click()
    page.get_by_role("textbox", name="Note title").fill("Outline for the week")
    button(page, "Notes").click()
    page.reload()
    expect(page.get_by_text("Outline for the week", exact=True)).to_be_visible()
    expect(page.get_by_text("Office hours", exact=True)).to_have_count(1)
    expect(source).not_to_be_checked()
    expect(page.get_by_test_id("answer-view")).to_be_visible()
    snapshot(page, "guest_02_notes")
    composer = page.get_by_role("textbox", name="Ask a question about your course materials")
    for width in (320, 390):
        page.set_viewport_size({"width": width, "height": 844})
        expect(composer).to_be_visible()
        # Wait for the desktop side panels to finish collapsing after a resize.
        page.wait_for_function(
            "() => document.querySelector('#question-input')?.getBoundingClientRect().width > innerWidth * 0.7",
            timeout=5000,
        )
        assert page.locator("body").evaluate("(body) => body.scrollWidth <= window.innerWidth")
    expect(button(page, "Toggle sources panel")).to_have_attribute("aria-expanded", "false")
    snapshot(page, "guest_03_mobile")
    page.get_by_test_id("scope-chip").click()
    scope = page.get_by_role("dialog", name="Materials for the next question")
    scope.get_by_role("button", name="Clear", exact=True).click()
    expect(composer).to_be_disabled()
    scope.get_by_role("button", name="Select all ready", exact=True).click()
    page.keyboard.press("Escape")
    expect(composer).to_be_enabled()
    button(page, "Toggle sources panel").click()
    expect(source).to_be_visible()
    expect(source).to_be_checked()
    page.keyboard.press("Escape")
    expect(button(page, "Toggle sources panel")).to_have_attribute("aria-expanded", "false")
    page.set_viewport_size({"width": 1440, "height": 900})
    button(page, "Back to notebooks").click()
    print("Immediate navigation, reload, title-only note, source selection and mobile controls passed.")


def check_offline_note(page: Page) -> None:
    """Recover after Back and reload, even if the final keepalive request fails."""
    workspace_url = page.url
    text = "Keep my draft while the API is offline."
    # Chromium can outlive page.route for an unload keepalive. Fail the
    # request in this document only, restoring real fetch on reload.
    page.evaluate("""() => {
        const send = window.fetch;
        window.fetch = (url, opts) => opts?.method === "POST" && String(url).endsWith("/notes")
            ? Promise.reject(new TypeError("Offline test")) : send(url, opts);
    }""")
    page.get_by_test_id("new-note-btn").click()
    page.get_by_role("textbox", name="Note title").fill("Offline lab plan")
    body = page.get_by_role("textbox", name="Note body")
    body.fill(text)
    page.go_back()
    expect(button(page, "Retry save")).to_be_visible()
    expect(page).to_have_url(workspace_url)
    expect(body).to_have_text(text)
    button(page, "Notebook actions").click()
    with page.expect_download() as exported:
        page.get_by_role("menuitem", name="Export notes", exact=True).click()
    download = exported.value
    assert download.suggested_filename.endswith(".md")
    markdown = download.path().read_text(encoding="utf-8")
    assert "Offline lab plan" in markdown and text in markdown
    page.once("dialog", lambda dialog: dialog.accept())
    page.reload()
    expect(page.get_by_role("alert")).to_contain_text("Recovered an unsaved draft")
    expect(body).to_have_text(text)
    expect(page.get_by_label("Note title")).to_have_value("Offline lab plan")
    with expect_write(page, "/notes") as saved:
        button(page, "Retry save").click()
    assert saved.value.ok
    note = saved.value.json()
    button(page, "Notes").click()
    page.reload()
    expect(page.get_by_text(text, exact=True)).to_have_count(1)
    assert not page.evaluate("text => Object.values(sessionStorage).some(v => v.includes(text))", text)
    print("Browser Back, offline Markdown export, reload and note recovery passed.")
    check_note_conflict(page, note)


def check_note_conflict(page: Page, note: dict) -> None:
    """A second editor cannot silently replace edits from the first tab."""
    peer = page.context.new_page()
    errors = []
    peer.on("pageerror", lambda error: errors.append(str(error)))
    peer.goto(page.url)
    path = "/notes/" + note["id"]
    earlier = "Monday, 10 AM"
    later = "Monday, 2 PM"
    for tab in (page, peer):
        tab.get_by_text(note["title"], exact=True).click()
        expect(tab.get_by_role("textbox", name="Note body")).to_be_visible()
    with expect_write(page, path, "PUT") as first:
        page.get_by_role("textbox", name="Note body").fill(earlier)
    assert first.value.ok
    body = peer.get_by_role("textbox", name="Note body")
    with expect_write(peer, path, "PUT") as second:
        body.fill(later)
    assert second.value.status == 409
    expect(peer.get_by_role("alert")).to_contain_text("changed since")
    peer.once("dialog", lambda dialog: dialog.accept())
    peer.reload()
    expect(body).to_have_text(later)
    expect(button(peer, "Use saved version")).to_be_visible()
    snapshot(peer, "guest_note_conflict")
    with expect_write(peer, "/notes") as copied:
        button(peer, "Save as copy").click()
    assert copied.value.ok and copied.value.json()["id"] != note["id"]
    button(peer, "Notes").click()
    peer.reload()
    for text in (earlier, later):
        expect(peer.get_by_text(text, exact=True)).to_have_count(1)
    peer.close()
    assert not errors, errors
    button(page, "Notes").click()
    page.reload()
    expect(page.get_by_text(note["title"] + " (copy)", exact=True)).to_be_visible()
    print("Two-tab note conflict, reload and separate copy passed.")


def check_history_recovery(page: Page) -> None:
    """A failed chat switch must leave the note editor and both drafts intact."""
    composer = page.get_by_role("textbox", name="Ask a question about your course materials")
    question = "Draft for my earlier session"
    composer.fill(question)
    button(page, "Conversation history").click()
    previous = page.locator(".history-row.active").get_attribute("aria-label")
    assert previous
    with expect_write(page, "/conversations") as created:
        button(page, "New session").click()
    assert created.value.ok
    expect(page.get_by_test_id("starter-state")).to_be_visible()
    expect(composer).to_have_value("")

    notes = "**/subjects/*/notes"
    messages = "**/subjects/*/conversations/*/messages"
    page.route(notes, lambda route: (
        route.abort("failed") if route.request.method == "POST" else route.continue_()
    ))
    page.get_by_test_id("new-note-btn").click()
    body = page.get_by_role("textbox", name="Note body")
    draft = "Keep this note through a failed conversation switch."
    body.fill(draft)
    expect(button(page, "Retry save")).to_be_visible()
    page.route(messages, lambda route: (
        route.abort("failed") if route.request.method == "GET" else route.continue_()
    ))
    button(page, "Conversation history").click()
    button(page, previous).click()
    expect(button(page, "Retry conversation")).to_be_visible()
    expect(body).to_have_text(draft)
    expect(composer).to_be_disabled()
    page.unroute(messages)
    button(page, "Retry conversation").click()
    expect(page.get_by_test_id("answer-view")).to_have_count(2)
    expect(composer).to_have_value(question)
    expect(body).to_have_text(draft)
    composer.fill("")
    page.unroute(notes)
    with expect_write(page, "/notes") as saved:
        button(page, "Retry save").click()
    assert saved.value.ok and draft in saved.value.json()["content"]
    button(page, "Notes").click()
    expect(page.get_by_text(draft, exact=True)).to_be_visible()
    print("Conversation retry kept the selected chat, unsent question and offline note.")


def check_concurrent_clear(page: Page) -> None:
    """A confirmation open in this tab must not erase a newer question."""
    peer = page.context.new_page()
    errors = []
    peer.on("pageerror", lambda error: errors.append(str(error)))
    peer.goto(page.url)
    expect(peer.get_by_test_id("answer-view")).to_have_count(1)
    button(page, "Notebook actions").click()
    page.get_by_role("menuitem", name=re.compile("Delete chat history")).click()
    question = "Which room is the lab in?"
    peer.get_by_role("textbox", name="Ask a question about your course materials").fill(question)
    with expect_write(peer, "/messages") as sent:
        button(peer, "Ask Question").click()
    assert sent.value.ok
    expect(peer.get_by_test_id("answer-view")).to_have_count(2)
    alerts = []

    def accept(dialog):
        alerts.append(dialog.message)
        dialog.accept()

    page.once("dialog", accept)
    with expect_write(page, "/messages/clear") as stale:
        button(page, "Delete history").click()
    assert stale.value.status == 409
    expect(page.get_by_role("heading", name=question)).to_be_visible()
    expect(page.get_by_test_id("answer-view")).to_have_count(2)
    assert len(alerts) == 1 and "Nothing was deleted" in alerts[0]
    peer.close()
    assert not errors, errors
    print("Stale clear preserved the newer turn and refreshed the chat.")


def check_chat(page: Page) -> str:
    button(page, "Create new notebook").click()
    page.get_by_label(re.compile("Notebook name")).fill("Algorithms lab")
    button(page, "Create Notebook").click()
    page.get_by_role("button", name=re.compile("Paste lecture text")).click()
    page.get_by_label(re.compile("Source Title")).fill("Lab schedule")
    page.get_by_label(re.compile("Text Content")).fill("The algorithms lab meets every Monday at 10 AM in room 207.")
    with expect_write(page, "/sources/paste") as added:
        page.get_by_test_id("submit-add-source-btn").click()
    source = added.value.json()
    assert source["status"] == "ready"
    expect(page.get_by_test_id("select-all-sources")).to_be_checked()
    check_offline_note(page)
    # Simulate losing a reply after the model and database have both finished.
    committed = []

    def lose_first_answer(route):
        if route.request.method != "POST":
            return route.continue_()
        response = route.fetch()
        assert response.ok
        committed.append(response.json()["id"])
        route.abort("failed")

    pattern = "**/subjects/*/conversations/*/messages"
    page.route(pattern, lose_first_answer)
    question = "When does the algorithms lab meet?"
    composer = page.get_by_role("textbox", name="Ask a question about your course materials")
    composer.fill(question)
    button(page, "Ask Question").click()
    expect(button(page, "Retry question")).to_be_visible()
    expect(composer).to_have_value(question)
    page.unroute(pattern)
    with expect_write(page, "/messages") as first:
        button(page, "Retry question").click()
    answer = first.value.json()
    assert committed == [answer["id"]]
    expect(composer).to_have_value("")
    assert first.value.ok and answer["selected_source_ids"] == [source["id"]]
    assert {row["source_id"] for row in answer["retrieved"]} == {source["id"]}
    expect(page.get_by_test_id("answer-view")).to_be_visible()
    with expect_write(page, "/messages") as retry:
        button(page, "Retry question").click()
    assert retry.value.ok and retry.value.json()["id"] != answer["id"]
    page.reload()
    expect(page.get_by_test_id("answer-view")).to_have_count(1)
    expect(page.get_by_role("heading", name=question)).to_have_count(1)
    check_concurrent_clear(page)
    check_history_recovery(page)
    button(page, "Notebook actions").click()
    page.get_by_role("menuitem", name=re.compile("Delete chat history")).click()
    with expect_write(page, "/messages/clear") as clear:
        button(page, "Delete history").click()
    assert clear.value.ok and clear.value.json()["deleted"] == 4
    page.reload()
    expect(page.get_by_test_id("select-all-sources")).to_be_checked()
    expect(page.get_by_test_id("chat-history-loading")).to_have_count(0)
    expect(page.get_by_test_id("answer-view")).to_have_count(0)
    expect(page.get_by_role("heading", name=question)).to_have_count(0)
    button(page, "Conversation history").click()
    expect(page.locator(".history-row.active")).to_have_attribute("aria-label", "New Conversation")
    expect(button(page, question)).to_have_count(0)
    button(page, "Conversation history").click()
    print("Manual notebook, text ingestion, scoped retrieval, lost reply, retry and history clearing passed.")
    return page.url


def check_workspace_reset(page: Page, errors: list[str]) -> None:
    """A reset closes other tabs without uploading their unsaved changes."""
    peer = page.context.new_page()
    peer.on("pageerror", lambda error: errors.append(str(error)))
    peer.goto(page.url)
    question = "An unsent question from an earlier session."
    draft = "Keep this draft only on this device."
    peer.get_by_role("textbox", name="Ask a question about your course materials").fill(question)
    attempted = []

    def block_save(route):
        if route.request.method == "POST":
            attempted.append(True)
            return route.abort("failed")
        return route.continue_()

    peer.route("**/subjects/*/notes", block_save)
    peer.get_by_test_id("new-note-btn").click()
    peer.get_by_role("textbox", name="Note body").fill(draft)
    expect(button(peer, "Retry save")).to_be_visible()
    attempts_before_reset = len(attempted)
    page.bring_to_front()
    button(page, "Settings").click()
    page.get_by_role("menuitem", name="Reset workspace").click()
    button(page, "Reset Workspace").click()
    expect(page.get_by_test_id("create-sample-notebook-btn")).to_be_visible()
    expect(page.get_by_text("Algorithms lab")).to_have_count(0)
    snapshot(page, "guest_05_workspace_reset")

    peer.bring_to_front()
    expect(peer.get_by_role("heading", name="Workspace changed in another tab")).to_be_visible()
    expect(peer.get_by_text("Algorithms lab")).to_have_count(0)
    expect(peer.get_by_role("textbox", name="Note body")).to_have_count(0)
    snapshot(peer, "guest_06_unsaved_draft")
    with peer.expect_download() as exported:
        button(peer, "Download draft").click()
    markdown = exported.value.path().read_text(encoding="utf-8")
    assert draft in markdown and question in markdown
    assert "Algorithms lab" not in markdown and "Offline lab plan" not in markdown
    button(peer, "Open current workspace").click()
    expect(peer.get_by_test_id("create-sample-notebook-btn")).to_be_visible()
    assert len(attempted) == attempts_before_reset
    peer.close()
    print("Workspace reset in another tab closed the old session and recovered only local edits.")


def check_temporary_session(page: Page) -> None:
    page.add_init_script("""
        for (const name of ['localStorage', 'sessionStorage']) {
            Object.defineProperty(window, name, {
                get() { throw new DOMException('Storage disabled', 'SecurityError'); }
            });
        }
    """)
    page.goto(FRONTEND_URL)
    banner = page.get_by_test_id("guest-workspace-banner")
    expect(banner).to_contain_text("Reloading or closing this tab will end access")
    expect(banner).not_to_contain_text("persist across reloads")
    page.get_by_test_id("create-sample-notebook-btn").click()
    expect(page.get_by_test_id("answer-view")).to_be_visible(timeout=120_000)
    page.get_by_test_id("new-note-btn").click()
    page.get_by_role("textbox", name="Note body").fill("Temporary session draft")
    button(page, "Back to notebooks").click()
    expect(page.get_by_role("heading", name="My notebooks")).to_be_visible()
    page.go_back()
    expect(page.get_by_text("Temporary session draft", exact=True)).to_be_visible()
    print("Blocked storage warning and same-tab guest access passed.")


def run_test() -> None:
    expect.set_options(timeout=15_000)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_EXECUTABLE_PATH"))
        errors = []
        requests = Counter()
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("request", lambda req: requests.update([(req.method, urlsplit(req.url).path)]))
        page.goto(FRONTEND_URL)
        sample_id = check_sample(page)
        check_recovery(page, sample_id)
        assert not any(method == "DELETE" for method, _ in requests)
        assert sum(n for (m, path), n in requests.items() if m == "POST" and path.endswith("/auth/guest-session")) == 1
        check_edits(page)
        private_url = check_chat(page)

        other = browser.new_page()
        other.on("pageerror", lambda error: errors.append(str(error)))
        other.goto(FRONTEND_URL)
        expect(other.get_by_test_id("create-sample-notebook-btn")).to_be_visible()
        other.goto(private_url)
        expect(other.get_by_role("alert")).to_contain_text("unavailable in this workspace")
        expect(other.get_by_text("Lab schedule")).to_have_count(0)
        snapshot(other, "guest_04_visitor_b_isolated")

        check_workspace_reset(page, errors)
        temporary = browser.new_page()
        temporary.on("pageerror", lambda error: errors.append(str(error)))
        check_temporary_session(temporary)
        browser.close()
        assert not errors, errors
        print("Independent guests, private links, reset and browser error checks passed.")


if __name__ == "__main__":
    run_test()
