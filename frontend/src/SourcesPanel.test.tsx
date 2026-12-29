import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SubjectWorkspaceView } from './components/SubjectWorkspaceView';
import App from './App';
import { api, NoteConflict } from './api';
import { Conversation, Source, Subject } from './types';

const subject: Subject = {
  id: 'sp-subject', name: 'Algorithms', course_code: 'EECS 3101',
  settings: { response_length: 'default', response_style: 'general' }, is_archived: false,
  source_count: 2, created_at: '2026-10-12', updated_at: '2026-10-12',
};
const src = (id: string, title: string, extra: Partial<Source> = {}): Source => ({
  id, subject_id: subject.id, user_id: 'guest', title, file_name: title, source_type: 'pdf', status: 'ready',
  version: 1, page_count: 3, word_count: 500, created_at: '2026-10-12', updated_at: '2026-10-12', ...extra,
});
const chats: Conversation[] = [
  { id: 'c1', subject_id: subject.id, user_id: 'guest', title: 'Exam prep', created_at: '2026-10-12', updated_at: '2026-10-12', message_count: 2 },
  { id: 'c2', subject_id: subject.id, user_id: 'guest', title: 'Older chat', created_at: '2026-10-11', updated_at: '2026-10-11', message_count: 4 },
];
const done = async () => {};
const workspace = (sources: Source[], selected: string[], onSelectSources = vi.fn()) => (
  <SubjectWorkspaceView subject={subject} sources={sources} selectedSourceIds={selected}
    conversations={chats} notes={[]} activeConversationId="c1" starterQuestions={[]} isDemoMode={false}
    onBackToDashboard={vi.fn()} onSelectSources={onSelectSources} onSelectConversation={vi.fn()}
    onCreateConversation={done} onRenameConversation={done} onDeleteConversation={done}
    onUploadFiles={done} onPasteText={done} onAddUrl={done} onRenameSource={done}
    onDeleteSource={done} onRetrySource={done} onReplaceSource={done} onSendMessage={done}
    onUpdateSettings={done} onCreateNote={done} onSaveAnswerAsNote={done}
    onUpdateNote={done} onDeleteNote={done} messages={[]} chatLoading={false} />
);
const panel = () => screen.getByRole('complementary', { name: 'Sources' });
const study = () => screen.getByRole('complementary', { name: 'Study panel' });
// jsdom has no PointerEvent; a MouseEvent carries the fields the resize handle reads.
if (!(window as any).PointerEvent) {
  (window as any).PointerEvent = class extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: any = {}) { super(type, init); this.pointerId = init.pointerId ?? 0; }
  };
}
const originalWidth = window.innerWidth;
beforeEach(() => { window.innerWidth = 1440; window.localStorage.clear(); });
afterEach(() => { window.innerWidth = originalWidth; vi.restoreAllMocks(); });

describe('Sources panel', () => {
  it('with no sources shows the actions, the link bar and the drop zone, with no count and no selection row', () => {
    render(workspace([], []));
    const zone = within(panel()).getByTestId('sources-drop-zone');
    expect(zone).toHaveTextContent('Drop PDFs or notes here');
    expect(within(panel()).getByRole('heading', { name: /^Sources \(\d+\)$/ })).toHaveTextContent(/^Sources \(\d+\)$/);
    expect(within(panel()).queryByText(/of \d+ selected/)).toBeNull();
    expect(within(panel()).queryByText('Select all')).toBeNull();
    expect(screen.queryByText('No materials added yet.')).toBeNull();
    expect(within(panel()).queryByRole('button', { name: 'Add sources' })).toBeNull(); // the empty state carries the one add action
    expect(within(panel()).getByRole('button', { name: '+ Add source' })).toBeInTheDocument();
    expect(within(panel()).queryByRole('button', { name: 'Create note' })).toBeNull(); // notes live in the study panel
    expect(within(panel()).queryByRole('button', { name: /Switch notebook/ })).toBeNull(); // the breadcrumb switches notebooks
    expect(within(panel()).queryByRole('button', { name: 'Add materials' })).toBeNull();
    expect(within(panel()).queryByRole('searchbox', { name: 'Search the web for new sources' })).toBeNull(); // no link bar while empty
    expect(within(panel()).queryByRole('combobox', { name: 'Where to search' })).toBeNull(); // the single-option select was removed
    expect(within(panel()).queryByRole('combobox', { name: 'Research depth' })).toBeNull(); // the disabled depth selector was removed
  });

  it('keeps the dialog update when resizing skips its view transition', async () => {
    const original = Object.getOwnPropertyDescriptor(document, 'startViewTransition');
    const transition = vi.fn((change: () => void) => {
      change();
      return { ready: Promise.reject(new DOMException('Viewport changed', 'InvalidStateError')) };
    });
    Object.defineProperty(document, 'startViewTransition', { configurable: true, value: transition });
    try {
      render(workspace([], []));
      fireEvent.click(within(panel()).getByRole('button', { name: '+ Add source' }));
      expect(await screen.findByText('Add sources to notebook')).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByText('Add sources to notebook')).toBeNull());
      expect(transition).toHaveBeenCalled();
    } finally {
      if (original) Object.defineProperty(document, 'startViewTransition', original);
      else Reflect.deleteProperty(document, 'startViewTransition');
    }
  });

  it('opens the add dialog from the drop zone, and queues dropped files in it', async () => {
    render(workspace([], []));
    fireEvent.click(within(panel()).getByRole('button', { name: '+ Add source' }));
    expect(await screen.findByText('Add sources to notebook')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    const file = new File(['%PDF-1.4'], 'handout.pdf', { type: 'application/pdf' });
    fireEvent.drop(within(panel()).getByTestId('sources-drop-zone'), { dataTransfer: { files: [file], types: ['Files'] } });
    expect(await screen.findByText('handout.pdf')).toBeInTheDocument();
  });

  it('with sources drops the drop zone, has no select-all row, and shows the count in the title', () => {
    const onSelectSources = vi.fn();
    render(workspace([src('a', 'Syllabus.pdf'), src('b', 'Lecture 7.pdf')], ['a'], onSelectSources));
    expect(within(panel()).queryByTestId('sources-drop-zone')).toBeNull();
    expect(within(panel()).getByRole('button', { name: 'Add sources' })).toBeInTheDocument();
    expect(within(panel()).getByRole('heading', { name: /^Sources \(\d+\)$/ })).toHaveTextContent(/^Sources \(\d+\)$/);
    expect(within(panel()).getByText('Select all')).toBeInTheDocument();

    fireEvent.click(within(panel()).getByRole('checkbox', { name: 'Select Lecture 7.pdf' }));
    expect(onSelectSources).toHaveBeenCalledWith(['a', 'b']);

    fireEvent.click(within(panel()).getByRole('checkbox', { name: 'Select all sources' }));
    expect(onSelectSources).toHaveBeenLastCalledWith(['a', 'b']);
  });

  it('auto-rename cleans filenames in the list and toggles back', () => {
    render(workspace([src('a', 'QUESTIONS_v1.pdf'), src('b', 'announcement_week4.md')], ['a']));
    const toggle = within(panel()).getByRole('button', { name: /clean up source titles|restore original filenames/i });
    fireEvent.click(toggle);
    expect(within(panel()).getByText('Questions (v1)')).toBeInTheDocument();
    expect(within(panel()).getByText('Week 4 Announcement')).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(within(panel()).getByText('QUESTIONS_v1.pdf')).toBeInTheDocument();
  });

  it('the sort menu offers title, date and page count', () => {
    render(workspace([src('a', 'Zed.pdf'), src('b', 'Alpha.pdf')], []));
    fireEvent.click(within(panel()).getByRole('button', { name: 'Sort sources' }));
    expect(within(panel()).getAllByRole('menuitemradio').map((el) => el.textContent)).toEqual(['Title (A–Z)', 'Date added']);
    fireEvent.click(within(panel()).getByRole('menuitemradio', { name: 'Title (A–Z)' }));
    const titles = within(panel()).getAllByTestId(/source-checkbox-/).map((el) => el.getAttribute('aria-label'));
    expect(titles).toEqual(['Select Alpha.pdf', 'Select Zed.pdf']);
  });

  it('the link bar opens the add dialog on the link tab with the link filled in, and explains anything else', async () => {
    render(workspace([src('a', 'Syllabus.pdf')], ['a']));
    const bar = within(panel()).getByRole('searchbox', { name: 'Search the web for new sources' });
    fireEvent.change(bar, { target: { value: 'how do heaps work' } });
    fireEvent.click(within(panel()).getByRole('button', { name: 'Add this link as a source' }));
    expect(within(panel()).getByRole('status')).toHaveTextContent('Web search is not available yet');
    expect(screen.queryByText('Add sources to notebook')).toBeNull();

    fireEvent.change(bar, { target: { value: 'example.com/notes' } });
    fireEvent.click(within(panel()).getByRole('button', { name: 'Add this link as a source' }));
    expect(await screen.findByText('Add sources to notebook')).toBeInTheDocument();
    expect(await screen.findByLabelText(/Public Webpage URL/)).toHaveValue('https://example.com/notes');
    expect(bar).toHaveValue('');
  });

  it('Find in sources filters the list by name; Create note lives in the study panel', () => {
    render(workspace([src('a', 'Syllabus.pdf'), src('b', 'Lecture 7.pdf')], ['a']));
    expect(within(panel()).getByRole('heading', { name: /^Sources \(2\)$/ })).toBeInTheDocument();
    expect(within(panel()).queryByTestId('rail-selected-count')).toBeNull();
    fireEvent.change(within(panel()).getByRole('searchbox', { name: 'Find in sources' }), { target: { value: 'lect' } });
    expect(within(panel()).queryByText('Syllabus.pdf')).toBeNull();
    expect(within(panel()).getByText('Lecture 7.pdf')).toBeInTheDocument();

    fireEvent.click(within(study()).getByTestId('new-note-btn'));
    expect(within(study()).getByTestId('inline-note-editor')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /note/i })).toBeNull();
  });

  it('writes and saves a note inline in the study panel, with Ctrl+Enter', async () => {
    const onCreateNote = vi.fn(async () => {});
    render(React.cloneElement(workspace([src('a', 'Syllabus.pdf')], ['a']), { onCreateNote }));
    fireEvent.click(within(study()).getByTestId('new-note-btn'));
    fireEvent.change(within(study()).getByPlaceholderText('New Note'), { target: { value: 'Heaps' } });
    const body = within(study()).getByRole('textbox', { name: 'Note body' });
    body.innerHTML = 'Min-heap basics';
    fireEvent.input(body);
    fireEvent.keyDown(within(study()).getByTestId('inline-note-editor'), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(onCreateNote).toHaveBeenCalledWith('Heaps', 'Min-heap basics', expect.any(String)));
    await waitFor(() => expect(within(study()).queryByTestId('inline-note-editor')).toBeNull());
  });

  it('autosaves an existing note on a pause and on returning to Notes, with no Save button', async () => {
    const onUpdateNote = vi.fn(async () => {});
    const note = { id: 'n1', title: 'Heaps', content: 'Min-heap', citations: [], created_at: '', updated_at: '2026-10-01T00:00:00.123456+00:00' } as any;
    render(React.cloneElement(workspace([src('a', 'Syllabus.pdf')], ['a']), { onUpdateNote, notes: [note] }));
    fireEvent.click(within(study()).getByText('Heaps'));
    expect(within(study()).queryByRole('button', { name: 'Save' })).toBeNull();
    expect(within(study()).getByTestId('note-save-status')).toHaveTextContent('✓ Saved');
    const body = within(study()).getByRole('textbox', { name: 'Note body' });
    body.innerHTML = 'Min-heap basics';
    fireEvent.input(body);
    await waitFor(() => expect(onUpdateNote).toHaveBeenCalledWith('n1', 'Heaps', 'Min-heap basics', note.updated_at), { timeout: 3000 });
    body.innerHTML = 'Min-heap basics, more';
    fireEvent.input(body);
    fireEvent.click(within(study()).getByRole('button', { name: 'Notes' }));
    await waitFor(() => expect(onUpdateNote).toHaveBeenLastCalledWith('n1', 'Heaps', 'Min-heap basics, more', note.updated_at));
    await waitFor(() => expect(within(study()).queryByTestId('inline-note-editor')).toBeNull());
  });

  it('keeps chat switching in the study panel and out of the sources rail', () => {
    const onSelect = vi.fn();
    render(React.cloneElement(workspace([src('a', 'Syllabus.pdf')], ['a']), { onSelectConversation: onSelect }));
    expect(within(panel()).queryByText('Exam prep')).toBeNull();
    expect(within(panel()).queryByRole('button', { name: /New session/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(within(screen.getByRole('dialog', { name: 'Conversation history' })).getByRole('button', { name: 'Exam prep' })).toHaveAttribute('aria-current', 'true');
    expect(within(screen.getByRole('dialog', { name: 'Conversation history' })).getByRole('button', { name: 'Older chat' })).not.toHaveAttribute('aria-current');
    expect(within(screen.getByRole('dialog', { name: 'Conversation history' })).getByTestId('nav-new-session')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Conversation history' })).getByRole('button', { name: 'Older chat' }));
    expect(onSelect).toHaveBeenCalledWith('c2');
  });

  it('keeps the revision from when the file picker opened and leaves the source selected during upload', async () => {
    const old = src('a', 'Guide.pdf');
    const newer = { ...old, updated_at: '2026-10-13', version: 2 };
    let finish!: () => void;
    const onReplaceSource = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const view = (s: Source) => React.cloneElement(workspace([s], ['a']), { onReplaceSource });
    const { container, rerender } = render(view(old));
    const options = () => screen.getByRole('button', { name: 'Options for Guide.pdf' });
    fireEvent.click(options());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Replace' }));
    rerender(view(newer));
    const file = new File(['Current notes'], 'week2.txt');
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
    expect(onReplaceSource).toHaveBeenCalledWith(old, file);
    expect(options()).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Select Guide.pdf' })).toBeChecked();
    expect(screen.getByText('Replacing…')).toBeVisible();
    finish();
    await waitFor(() => expect(options()).toBeEnabled());
  });

  it('rows have one always-present menu button and checkbox, and no separate action icons', () => {
    const onDeleteSource = vi.fn(done);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const view = workspace([src('a', 'Syllabus.pdf'), src('b', 'Notes', { source_type: 'pasted', status: 'failed' })], ['a']);
    render(React.cloneElement(view, { onDeleteSource }));
    const row = within(panel()).getByText('Syllabus.pdf').closest('li')!;
    expect(within(row).getAllByRole('button')).toHaveLength(2);
    expect(row.querySelector('.source-row-meta')).toBeNull();
    expect(within(row).queryByRole('button', { name: /^(View|Rename|Delete|Replace|Retry) / })).toBeNull();
    expect(within(row).getByRole('checkbox', { name: 'Select Syllabus.pdf' })).toBeInTheDocument();
    expect(row).toHaveTextContent('PDF');
    expect(row).toHaveTextContent('3 pages');

    fireEvent.click(within(row).getByRole('button', { name: 'Options for Syllabus.pdf' }));
    const menu = screen.getByRole('menu', { name: 'Options for Syllabus.pdf' });
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Read', 'View', 'Rename', 'Replace', 'Remove']);
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Remove' }));
    expect(onDeleteSource).toHaveBeenCalledWith(src('a', 'Syllabus.pdf'));
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(within(panel()).getByRole('button', { name: 'Options for Notes' }));
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Retry' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('has draggable resize handles that reset on double-click, and starts at the default widths', () => {
    const { container } = render(workspace([src('a', 'Syllabus.pdf')], ['a']));
    const root = container.querySelector<HTMLElement>('.workspace-layout')!;
    expect(root.style.getPropertyValue('--nav-w')).toBe('280px');
    expect(root.style.getPropertyValue('--ctx-w')).toBe('340px');
    const left = screen.getByRole('separator', { name: 'Resize sources panel' });
    fireEvent.keyDown(left, { key: 'ArrowRight' });
    expect(root.style.getPropertyValue('--nav-w')).toBe('296px');
    fireEvent.doubleClick(left);
    expect(root.style.getPropertyValue('--nav-w')).toBe('280px');
    expect(screen.getByRole('separator', { name: 'Resize study panel' })).toBeInTheDocument();
    expect(left).not.toHaveAttribute('title');
    // A squeezed panel reopens at its default width after being closed.
    fireEvent.keyDown(left, { key: 'ArrowLeft', shiftKey: true });
    expect(root.style.getPropertyValue('--nav-w')).toBe('232px');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle sources panel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Toggle sources panel' }));
    expect(root.style.getPropertyValue('--nav-w')).toBe('280px');
    expect(study()).toHaveClass('workspace-context-panel');
    expect(study().closest('.context-slot')).not.toHaveClass('is-collapsed');
    expect(panel().closest('.nav-slot')).not.toHaveClass('is-collapsed');
  });

  it('collapses the Sources rail from its own button, reopens from the top bar, and takes it out of reach', () => {
    render(workspace([src('a', 'Syllabus.pdf')], ['a']));
    expect(screen.getByRole('button', { name: 'Toggle sources panel' })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle sources panel' }));
    expect(screen.queryByRole('complementary', { name: 'Sources' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Select Syllabus.pdf' })).toBeNull();
    // The collapse button lives inside the rail; a rail-edge expand button takes over and keeps focus.
    const expand = screen.getByRole('button', { name: 'Toggle sources panel' });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(expand).toHaveFocus();
    fireEvent.click(expand);
    expect(panel()).toBeInTheDocument();
  });

  it('collapses the study panel from its own button and returns focus to its toggle', () => {
    render(workspace([src('a', 'Syllabus.pdf')], ['a']));
    fireEvent.click(screen.getByRole('button', { name: /Toggle study panel|Open citations panel/ }));
    expect(screen.queryByRole('complementary', { name: 'Study panel' })).toBeNull();
    const toggle = screen.getByRole('button', { name: /Toggle study panel|Open citations panel/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
    fireEvent.click(toggle);
    expect(study()).toBeInTheDocument();
  });

  it('remembers each panel preference independently while docked', () => {
    const { unmount } = render(workspace([src('a', 'Syllabus.pdf')], ['a']));
    fireEvent.click(screen.getByRole('button', { name: /Toggle study panel|Open citations panel/ }));
    expect(window.localStorage.getItem('notebookspace_context_open')).toBe('0');
    expect(window.localStorage.getItem('notebookspace_nav_open')).toBeNull();
    unmount();
    render(workspace([src('a', 'Syllabus.pdf')], ['a']));
    expect(screen.getByRole('button', { name: /Toggle study panel|Open citations panel/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('button', { name: 'Toggle sources panel' })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Toggle sources panel' }));
    expect(window.localStorage.getItem('notebookspace_nav_open')).toBe('0');
    expect(screen.queryByRole('complementary', { name: 'Sources' })).toBeNull();
  });

  it('keeps the study panel docked (not an overlay) at 1025px, with a slimmer default width', () => {
    window.innerWidth = 1025;
    const { container } = render(workspace([src('a', 'Syllabus.pdf')], ['a']));
    expect(screen.getByRole('button', { name: /Toggle study panel/ })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Toggle sources panel' })).toHaveAttribute('aria-expanded', 'true');
    expect(container.querySelector<HTMLElement>('.workspace-layout')!.style.getPropertyValue('--ctx-w')).toBe('340px');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(study()).toBeVisible();
    expect(screen.getByRole('separator', { name: 'Resize study panel' })).toBeInTheDocument();
  });

  it('starts the study panel as an overlay at phone width and does not store its open state', () => {
    window.innerWidth = 700;
    render(workspace([src('a', 'Syllabus.pdf')], ['a']));
    expect(screen.getByRole('button', { name: /Toggle study panel|Open citations panel/ })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: /Toggle study panel|Open citations panel/ }));
    expect(study()).toBeVisible();
    expect(window.localStorage.getItem('notebookspace_context_open')).toBeNull();
  });

  it('opening a notebook lands straight in its conversation', async () => {
    window.history.replaceState({}, '', '/subject/' + subject.id);
    vi.spyOn(api, 'ensureSession').mockResolvedValue({ id: 'guest', email: 'Guest Workspace' } as any);
    vi.spyOn(api, 'getSubjects').mockResolvedValue([subject]);
    vi.spyOn(api, 'getSubject').mockResolvedValue(subject);
    vi.spyOn(api, 'getSources').mockResolvedValue([src('a', 'Syllabus.pdf')]);
    vi.spyOn(api, 'getConversations').mockResolvedValue(chats);
    vi.spyOn(api, 'getNotes').mockResolvedValue([]);
    vi.spyOn(api, 'getStarterQuestions').mockResolvedValue([]);
    const getMessages = vi.spyOn(api, 'getMessages').mockResolvedValue([
      { id: 'm1', conversation_id: 'c1', user_id: 'guest', role: 'user', content: 'When is the final exam?', citations: [], conflicts: [],
        conflict_detected: false, abstained: false, retrieved: [], selected_source_ids: [], source_versions: {},
        tokens: { input: 0, output: 0, total: 0 }, latency: 0, created_at: '2026-10-12' } as any,
    ]);
    const createConversation = vi.spyOn(api, 'createConversation');
    render(<App />);
    expect(await screen.findByText('When is the final exam?')).toBeInTheDocument();
    await waitFor(() => expect(getMessages).toHaveBeenCalledWith(subject.id, 'c1'));
    expect(createConversation).not.toHaveBeenCalled();
    expect(screen.queryByText(/Chats/)).toBeNull();
    window.history.replaceState({}, '', '/');
  });
});

describe('Note autosave', () => {
  const note = { id: 'n1', subject_id: subject.id, user_id: 'guest', title: 'Heaps', content: 'Initial',
    is_saved_answer: false, citations: [], created_at: '', updated_at: '2026-10-01T00:00:00.123456+00:00' };
  const edit = (html: string) => {
    const body = screen.getByRole('textbox', { name: 'Note body' });
    body.innerHTML = html;
    fireEvent.input(body);
  };

  it('keeps editing a conflicting draft locally, then saves a separate copy with its citations', async () => {
    const original = { ...note, is_saved_answer: true, citations: [{ file: 'Week 1', page: 2 }] };
    const current = { ...original, content: 'Remote', updated_at: '2026-10-02T00:00:00Z' };
    const onUpdateNote = vi.fn().mockRejectedValue(new NoteConflict(current));
    const onCreateNote = vi.fn().mockResolvedValue({ ...original, id: 'copy' });
    const onBackToDashboard = vi.fn();
    render(React.cloneElement(workspace([], []), { notes: [original], onUpdateNote, onCreateNote, onBackToDashboard }));
    fireEvent.click(screen.getByText('Heaps'));
    edit('Local');
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('changed since');
    expect(screen.queryByRole('button', { name: 'Delete note' })).toBeNull();
    edit('Local revision');
    fireEvent.change(screen.getByLabelText('Note title'), { target: { value: '📓'.repeat(201) } });
    expect(screen.getByLabelText('Note title')).toHaveValue('📓'.repeat(200));
    fireEvent.click(screen.getByRole('button', { name: 'Back to notebooks' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save as copy' }));
    expect(await screen.findByText('✓ Saved')).toBeVisible();
    expect(onBackToDashboard).not.toHaveBeenCalled();
    expect(onUpdateNote).toHaveBeenCalledExactlyOnceWith(note.id, note.title, 'Local', note.updated_at);
    expect(onCreateNote).toHaveBeenCalledExactlyOnceWith('📓'.repeat(193) + ' (copy)', 'Local revision',
      expect.any(String), { is_saved_answer: true, citations: original.citations });
  });

  it('requires confirmation to replace unsaved edits and uses the new version for the next delete', async () => {
    const current = { ...note, content: 'Newer body', updated_at: '2026-10-02T00:00:00Z' };
    const onUpdateNote = vi.fn().mockRejectedValue(new NoteConflict(current));
    const onDeleteNote = vi.fn().mockResolvedValue(undefined);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(React.cloneElement(workspace([], []), { notes: [note], onUpdateNote, onDeleteNote }));
    fireEvent.click(screen.getByText('Heaps'));
    edit('My changes');
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use saved version' }));
    expect(screen.getByLabelText('Note body')).toHaveTextContent('My changes');
    fireEvent.click(screen.getByRole('button', { name: 'Use saved version' }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Note body')).toHaveTextContent('Newer body');
    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }));
    fireEvent.click(screen.getByTestId('note-delete-confirm'));
    await waitFor(() => expect(onDeleteNote).toHaveBeenCalledExactlyOnceWith(note.id, current.updated_at));
  });

  it('offers a copy after a remote delete and never recreates the original on its own', async () => {
    const onUpdateNote = vi.fn().mockRejectedValue(new NoteConflict(null));
    const onCreateNote = vi.fn();
    render(React.cloneElement(workspace([], []), { notes: [note], onUpdateNote, onCreateNote }));
    fireEvent.click(screen.getByText('Heaps'));
    edit('My changes');
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('deleted');
    expect(screen.getByLabelText('Note body')).toHaveTextContent('My changes');
    expect(screen.getByRole('button', { name: 'Save as copy' })).toBeVisible();
    vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(screen.queryByLabelText('Note body')).toBeNull();
    expect(onCreateNote).not.toHaveBeenCalled();
  });

  it('retries a lost reply before sending later typing with the acknowledged version', async () => {
    const saved = { ...note, content: 'First edit', updated_at: '2026-10-02T00:00:00Z' };
    const onUpdateNote = vi.fn().mockRejectedValueOnce(new TypeError('Lost response'))
      .mockResolvedValueOnce(saved).mockResolvedValueOnce({ ...saved, content: 'Later' });
    render(React.cloneElement(workspace([], []), { notes: [note], onUpdateNote }));
    fireEvent.click(screen.getByText('Heaps'));
    edit('First edit');
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be saved');
    edit('Later');
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    await waitFor(() => expect(screen.queryByLabelText('Note body')).toBeNull());
    expect(onUpdateNote.mock.calls).toEqual([
      [note.id, note.title, 'First edit', note.updated_at],
      [note.id, note.title, 'First edit', note.updated_at],
      [note.id, note.title, 'Later', saved.updated_at],
    ]);
  });

  it('keeps an unsaved edit on screen if Back encounters a failed request', async () => {
    const path = '/subject/' + subject.id;
    window.history.replaceState({}, '', path);
    vi.spyOn(api, 'ensureSession').mockResolvedValue({ id: 'guest', email: 'Guest Workspace' });
    vi.spyOn(api, 'getSubjects').mockResolvedValue([subject]);
    vi.spyOn(api, 'getSubject').mockResolvedValue(subject);
    vi.spyOn(api, 'getSources').mockResolvedValue([]);
    vi.spyOn(api, 'getConversations').mockResolvedValue(chats);
    vi.spyOn(api, 'getNotes').mockResolvedValue([note]);
    vi.spyOn(api, 'getStarterQuestions').mockResolvedValue([]);
    vi.spyOn(api, 'getMessages').mockResolvedValue([]);
    const update = vi.spyOn(api, 'updateNote').mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ...note, content: 'Unsent' });
    render(<App />);
    fireEvent.click(await screen.findByText('Heaps'));
    edit('Unsent');
    const back = () => {
      window.history.replaceState({}, '', '/');
      fireEvent(window, new PopStateEvent('popstate'));
    };
    back();
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be saved/);
    expect(screen.getByLabelText('Note body')).toHaveTextContent('Unsent');
    expect(window.location.pathname).toBe(path);
    back();
    expect(await screen.findByRole('heading', { name: 'My notebooks' })).toBeVisible();
    expect(update).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/');
  });

  it('exports the open draft immediately, once, even before autosave', async () => {
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const download = vi.fn((_blob: Blob) => 'blob:notes');
    URL.createObjectURL = download;
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      render(React.cloneElement(workspace([], []), { notes: [note] }));
      fireEvent.click(screen.getByText('Heaps'));
      edit('<p>Final edit</p><p>Next paragraph</p>');
      fireEvent.click(screen.getByRole('button', { name: 'Notebook actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Export notes' }));
      await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
      const contents = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(download.mock.calls[0][0]);
      });
      expect(contents).toContain('Final edit\n\nNext paragraph');
      expect(contents).not.toContain('Initial');
      expect(contents.match(/### Heaps/g)).toHaveLength(1);
      expect(screen.getByTestId('inline-note-editor')).toBeVisible();
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  it('reports a failed all-notes export and never exports stale content after a failed save', async () => {
    const subjects = vi.spyOn(api, 'getSubjects').mockResolvedValue([]);
    const onUpdateNote = vi.fn().mockRejectedValue(new Error('offline'));
    render(React.cloneElement(workspace([], []), { notes: [note], onUpdateNote }));
    fireEvent.click(screen.getByText('Heaps'));
    edit('Unsent');
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Export/ }));
    expect(await screen.findByText(/could not export/i)).toBeVisible();
    expect(subjects).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Note body')).toHaveTextContent('Unsent');
  });

  it('flushes an edit before navigating and keeps a failed draft open for retry', async () => {
    const onBackToDashboard = vi.fn();
    const onCreateNote = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(note);
    render(React.cloneElement(workspace([], []), { onCreateNote, onBackToDashboard }));
    fireEvent.click(screen.getByTestId('new-note-btn'));
    edit('A &amp; B');
    fireEvent.click(screen.getByRole('button', { name: 'Back to notebooks' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be saved');
    expect(onBackToDashboard).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveTextContent('A & B');
    expect(screen.queryByText('✓ Saved')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry save' }));
    expect(await screen.findByText('✓ Saved')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Back to notebooks' }));
    await waitFor(() => expect(onBackToDashboard).toHaveBeenCalledTimes(1));
    expect(onCreateNote).toHaveBeenCalledTimes(2);
    const requestId = onCreateNote.mock.calls[0][2];
    expect(requestId).toEqual(expect.any(String));
    expect(onCreateNote).toHaveBeenLastCalledWith('New Note', '<p>A &amp; B</p>', requestId);
  });

  it('queues newer edits behind a slow create and waits for the last update before closing', async () => {
    let created!: (value: typeof note) => void;
    const onCreateNote = vi.fn(() => new Promise<typeof note>((resolve) => { created = resolve; }));
    let updated!: () => void;
    const onUpdateNote = vi.fn(() => new Promise<void>((resolve) => { updated = resolve; }));
    const onBackToDashboard = vi.fn();
    render(React.cloneElement(workspace([], []), { onCreateNote, onUpdateNote, onBackToDashboard }));
    fireEvent.click(screen.getByTestId('new-note-btn'));
    edit('First version');
    await waitFor(() => expect(onCreateNote).toHaveBeenCalledTimes(1), { timeout: 3000 });
    edit('Second version');
    fireEvent.change(screen.getByLabelText('Note title'), { target: { value: 'Revised title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back to notebooks' }));
    expect(onUpdateNote).not.toHaveBeenCalled();
    created(note);
    await waitFor(() => expect(onUpdateNote).toHaveBeenCalledWith('n1', 'Revised title', 'Second version', note.updated_at));
    expect(onBackToDashboard).not.toHaveBeenCalled();
    expect(screen.getByTestId('note-save-status')).toHaveTextContent('Saving');
    updated();
    await waitFor(() => expect(onBackToDashboard).toHaveBeenCalledTimes(1));
    expect(onCreateNote).toHaveBeenCalledTimes(1);
    expect(onUpdateNote).toHaveBeenCalledTimes(1);
  });

  it('does not send overlapping updates when a second edit arrives during a save', async () => {
    let release!: () => void;
    const onUpdateNote = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }))
      .mockResolvedValue(undefined);
    render(React.cloneElement(workspace([], []), { notes: [note], onUpdateNote }));
    fireEvent.click(screen.getByText('Heaps'));
    edit('Slow');
    await waitFor(() => expect(onUpdateNote).toHaveBeenCalledOnce(), { timeout: 3000 });
    edit('Final');
    fireEvent.click(screen.getByRole('button', { name: 'Notes' }));
    expect(screen.getByTestId('inline-note-editor')).toBeVisible();
    expect(onUpdateNote).toHaveBeenCalledOnce();
    release();
    await waitFor(() => expect(screen.queryByTestId('inline-note-editor')).toBeNull());
    expect(onUpdateNote).toHaveBeenLastCalledWith('n1', 'Heaps', 'Final', note.updated_at);
  });

  it('flushes pending changes on browser history navigation', async () => {
    const onUpdateNote = vi.fn(done);
    const { unmount } = render(React.cloneElement(workspace([], []), { notes: [note], onUpdateNote }));
    fireEvent.click(screen.getByText('Heaps'));
    edit('Last sentence');
    unmount();
    await waitFor(() => expect(onUpdateNote).toHaveBeenCalledWith('n1', 'Heaps', 'Last sentence', note.updated_at));
  });
});
