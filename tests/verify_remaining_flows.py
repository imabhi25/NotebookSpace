"""Complement the guest journey with session management, Stop and source replacement.

Run against the local disposable database and fake provider from the README.
Only the browser's response delivery is interrupted. The API writes are real.
"""
import os
import re

from playwright.sync_api import Page, expect, sync_playwright

from verify_guest_journey import FRONTEND_URL, button, expect_write, snapshot


def open_session(page: Page, name: str) -> None:
    button(page, "Conversation history").click()
    button(page, f"Manage session {name}").click()
    expect(page.get_by_role("textbox", name="Session name")).to_have_value(name)


def rename_session(page: Page, old: str, new: str) -> None:
    open_session(page, old)
    dialog = page.get_by_role("dialog", name="Manage session")
    dialog.get_by_role("textbox", name="Session name").fill(new)
    dialog.get_by_role("button", name="Save", exact=True).click()
    expect(dialog).to_have_count(0)
    expect(button(page, "Conversation history")).to_be_focused()


def check_sessions(page: Page) -> None:
    composer = page.get_by_role("textbox", name="Ask a question about your course materials")
    composer.fill("Unsent question in the first session")
    rename_session(page, "New Conversation", "Memory basics")
    button(page, "Conversation history").click()
    with expect_write(page, "/conversations") as created:
        button(page, "New session").click()
    assert created.value.ok
    expect(composer).to_have_value("")
    rename_session(page, "New Conversation", "C pointers")
    composer.fill("Current session draft")

    page.set_viewport_size({"width": 320, "height": 740})
    button(page, "Conversation history").click()
    history = page.get_by_role("dialog", name="Conversation history")
    expect(button(page, "C pointers")).to_have_attribute("aria-current", "true")
    expect(button(page, "Manage session Memory basics")).to_be_in_viewport()
    assert history.evaluate("el => el.scrollWidth <= el.clientWidth")
    snapshot(page, "sessions_01_history_mobile")
    button(page, "Manage session Memory basics").click()
    dialog = page.get_by_role("dialog", name="Manage session")
    expect(dialog).to_be_visible()
    snapshot(page, "sessions_02_manage_mobile")
    button(page, "Delete session").click()
    warning = page.get_by_role("dialog", name="Delete session?")
    expect(warning).to_contain_text("unsent question")
    expect(warning.get_by_role("button", name="Cancel")).to_be_focused()
    snapshot(page, "sessions_03_confirm_mobile")
    page.keyboard.press("Escape")
    expect(warning).to_have_count(0)
    open_session(page, "Memory basics")
    button(page, "Delete session").click()
    button(page, "Delete session").click()
    expect(warning).to_have_count(0)
    expect(composer).to_have_value("Current session draft")
    button(page, "Conversation history").click()
    expect(button(page, "Memory basics")).to_have_count(0)
    expect(button(page, "C pointers")).to_have_attribute("aria-current", "true")
    page.keyboard.press("Escape")
    page.set_viewport_size({"width": 1440, "height": 900})
    page.reload()
    expect(composer).to_have_value("Current session draft")
    button(page, "Conversation history").click()
    expect(button(page, "C pointers")).to_have_attribute("aria-current", "true")
    expect(button(page, "Memory basics")).to_have_count(0)
    page.keyboard.press("Escape")
    print("Session rename, mobile cancel and deletion, draft and reload passed.")


def check_stop(page: Page) -> None:
    """Finish the API request but hold its response until Stop is pressed."""
    held = []
    path = "**/subjects/*/conversations/*/messages"
    page.route(path, lambda route: held.append(route) if route.request.method == "POST" else route.continue_())
    composer = page.get_by_role("textbox", name="Ask a question about your course materials")
    question = "What do pointers store?"
    composer.fill(question)
    with page.expect_request(lambda r: r.method == "POST" and r.url.endswith("/messages")):
        button(page, "Ask Question").click()
    stop = button(page, "Stop generation")
    expect(stop).to_be_visible()
    response = held[0].fetch(timeout=90_000)
    assert response.ok
    # Move past the guard against accidental double-clicks on the send button.
    page.clock.fast_forward(600)
    with expect_write(page, "/stop") as stopped:
        stop.click()
    assert stopped.value.ok and stopped.value.json()["id"] == response.json()["id"]
    held[0].fulfill(response=response)
    page.unroute(path)
    expect(composer).to_be_enabled()
    expect(stop).to_have_count(0)
    expect(page.get_by_role("heading", name=question, exact=True)).to_have_count(1)
    page.reload()
    expect(page.get_by_role("heading", name=question, exact=True)).to_have_count(1)
    print("Stop preserved an answer already saved by the server.")


def check_replacement(page: Page, source: dict) -> None:
    # An unreadable file must not retire the only copy of the lecture.
    notices = []

    def accept(dialog):
        notices.append(dialog.message)
        dialog.accept()

    page.once("dialog", accept)
    button(page, f"Options for {source['title']}").click()
    with page.expect_file_chooser() as invalid:
        page.get_by_role("menuitem", name="Replace", exact=True).click()
    with expect_write(page, "/replace", "PUT") as refused:
        invalid.value.set_files({"name": "blank.txt", "mimeType": "text/plain", "buffer": b"  \n"})
    assert refused.value.status == 400
    expect(button(page, f"Options for {source['title']}")).to_be_enabled()
    assert len(notices) == 1 and "original source is unchanged" in notices[0]
    page.reload()
    expect(page.get_by_test_id("select-all-sources")).to_be_checked()
    print("A blank replacement left the original source ready and selected after reload.")

    button(page, f"Options for {source['title']}").click()
    with page.expect_file_chooser() as picker:
        page.get_by_role("menuitem", name="Replace", exact=True).click()
    with expect_write(page, "/replace", "PUT") as replaced:
        picker.value.set_files({
            "name": "pointers-v2.txt", "mimeType": "text/plain",
            "buffer": b"Pointers hold memory addresses. Dereferencing a pointer accesses the value.",
        })
    assert replaced.value.ok
    after = replaced.value.json()
    assert after["id"] == source["id"] and after["version"] == source["version"] + 1 and after["status"] == "ready"
    url = page.url
    page.reload()
    expect(page).to_have_url(url)
    expect(button(page, f"Options for {after['title']}")).to_be_visible()
    expect(page.get_by_test_id("select-all-sources")).to_be_checked()
    button(page, "Back to notebooks").click()
    expect(page.get_by_role("heading", name="My notebooks")).to_be_visible()
    page.go_back()
    expect(page).to_have_url(url)
    expect(button(page, f"Options for {after['title']}")).to_be_visible()
    page.go_forward()
    expect(page.get_by_role("heading", name="My notebooks")).to_be_visible()
    print("Replacement kept the same source, with version and selection preserved across navigation.")


def check_final_session(page: Page) -> None:
    """Lose the server response after it has created a replacement for the final chat."""
    expect(page.get_by_role("heading", name="What do pointers store?")).to_be_visible()
    created = []

    def drop_reply(route):
        if route.request.method != "POST":
            return route.continue_()
        response = route.fetch()
        assert response.ok
        created.append(response.json()["id"])
        route.abort("failed")

    path = "**/subjects/*/conversations"
    page.route(path, drop_reply)
    open_session(page, "C pointers")
    button(page, "Delete session").click()
    button(page, "Delete session").click()
    expect(button(page, "Retry new session")).to_be_visible()
    expect(page.get_by_role("textbox", name="Ask a question about your course materials")).to_be_disabled()
    page.unroute(path)
    with expect_write(page, "/conversations", "GET") as sessions:
        button(page, "Retry new session").click()
    assert len(created) == 1 and created == [c["id"] for c in sessions.value.json()]
    expect(page.get_by_test_id("starter-state")).to_be_visible()
    expect(page.get_by_test_id("select-all-sources")).to_be_checked()
    button(page, "Conversation history").click()
    expect(page.locator(".history-row")).to_have_count(1)
    expect(button(page, "New Conversation")).to_have_attribute("aria-current", "true")
    print("Deleting the last session and recovering a lost replacement response kept exactly one fresh chat.")


def check_landscape_menus(page: Page) -> None:
    """The final control must be reachable without scrolling the notebook behind the menu."""
    for _ in range(5):
        with expect_write(page, "/conversations") as new:
            button(page, "New session").click()
        assert new.value.ok
        button(page, "Conversation history").click()
    expect(page.locator(".history-row")).to_have_count(6)
    page.keyboard.press("Escape")
    for width, height in ((640, 360), (680, 340)):
        page.set_viewport_size({"width": width, "height": height})
        for label in ("Conversation history", "Notebook actions", "Settings"):
            button(page, label).click()
            menu = page.locator(".header-menu")
            target = menu.get_by_role("button" if label == "Conversation history" else "menuitem").last
            target.evaluate("el => el.scrollIntoView({ block: 'end', behavior: 'instant' })")
            expect(target).to_be_in_viewport(ratio=1)
            expect(menu).to_be_in_viewport(ratio=1)
            page.keyboard.press("Escape")
    print("Landscape history, actions and settings stayed inside the viewport.")


def main() -> None:
    expect.set_options(timeout=15_000)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=os.getenv("CHROMIUM_EXECUTABLE_PATH"))
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        page.clock.install()
        page.goto(FRONTEND_URL + "/demo")
        expect(page.get_by_test_id("demo-pill")).to_have_text("Public demo")
        expect(page.get_by_text("Uploads are disabled in the public demo.")).to_be_visible()
        expect(page.get_by_role("button", name=re.compile("sign in|register", re.I))).to_have_count(0)
        page.goto(FRONTEND_URL)
        button(page, "Create new notebook").click()
        page.get_by_label(re.compile("Notebook name")).fill("Systems programming")
        button(page, "Create Notebook").click()
        page.get_by_role("button", name=re.compile("Paste lecture text")).click()
        page.get_by_label(re.compile("Source Title")).fill("Pointers")
        page.get_by_label(re.compile("Text Content")).fill("Pointers in C store memory addresses. Use free to release allocated memory.")
        with expect_write(page, "/sources/paste") as pasted:
            page.get_by_test_id("submit-add-source-btn").click()
        source = pasted.value.json()
        assert source["status"] == "ready"
        expect(page.get_by_test_id("select-all-sources")).to_be_checked()
        check_sessions(page)
        check_stop(page)
        check_replacement(page, source)
        page.go_back()
        check_final_session(page)
        check_landscape_menus(page)
        browser.close()
        assert not errors, errors


if __name__ == "__main__":
    main()
