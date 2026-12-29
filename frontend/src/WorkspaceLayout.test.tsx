import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SubjectWorkspaceView } from './components/SubjectWorkspaceView';
import App from './App';
import { DashboardView } from './components/DashboardView';
import { api, ApiError, setToken } from './api';
import * as exportNotes from './exportNotes';
import { clearPrefetchCache, prefetchNotebook, takePrefetched } from './prefetch';
import { MessageItem, Source, Subject } from './types';

const subject: Subject = {
  id: 'layout-subject', name: 'A notebook title that must remain available in full', course_code: 'EECS 3101',
  settings: { response_length: 'default', response_style: 'general' }, is_archived: false,
  source_count: 1, created_at: '2026-10-12', updated_at: '2026-10-12',
};
const source: Source = {
  id: 'source', subject_id: subject.id, user_id: 'guest', title: 'Lecture', file_name: 'lecture.pdf',
  source_type: 'pdf', status: 'ready', version: 1, page_count: 1, word_count: 50,
  created_at: '2026-10-12', updated_at: '2026-10-12',
};
const message: MessageItem = {
  id: 'answer', conversation_id: 'chat', user_id: 'guest', role: 'assistant',
  content: 'Initialization establishes the invariant [lecture.pdf p.1].',
  citations: [{ file: 'lecture.pdf', page: 1, source_id: 'source', source_version: 1 }],
  conflicts: [], conflict_detected: false, abstained: false, retrieved: [],
  selected_source_ids: ['source'], source_versions: { source: 1 },
  tokens: { input: 1, output: 1, total: 2 }, latency: 0, created_at: '2026-10-12',
};
const done = async () => {};
function workspace(onBackToDashboard = vi.fn()) {
  return <SubjectWorkspaceView subject={subject} sources={[source]} selectedSourceIds={['source']}
    conversations={[]} notes={[]} activeConversationId={null} starterQuestions={[]} isDemoMode={false}
    onBackToDashboard={onBackToDashboard} onSelectSources={vi.fn()} onSelectConversation={vi.fn()}
    onCreateConversation={done} onRenameConversation={done} onDeleteConversation={done}
    onUploadFiles={done} onPasteText={done} onAddUrl={done} onRenameSource={done}
    onDeleteSource={done} onRetrySource={done} onReplaceSource={done} onSendMessage={done}
    onUpdateSettings={done} onCreateNote={done} onSaveAnswerAsNote={done}
    onUpdateNote={done} onDeleteNote={done} messages={[message]} chatLoading={false} />;
}
const studyToggle = () => screen.getByRole('button', { name: /Toggle study panel|Open citations panel/ });
const sourcesToggle = () => screen.getByRole('button', { name: 'Toggle sources panel' });
const originalWidth = window.innerWidth;
beforeEach(() => {
  window.innerWidth = 1440;
  window.localStorage.clear();
  vi.spyOn(api, 'getPassages').mockResolvedValue([]);
});
afterEach(() => { window.innerWidth = originalWidth; clearPrefetchCache(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function withoutRandomUUID() {
  vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
}

describe('Workspace navigation and progressive disclosure', () => {
  it('keeps the old answer visible and offers retry again after a failed retry', async () => {
    const retry = vi.fn().mockRejectedValue(new Error('Please try later.'));
    render(React.cloneElement(workspace(), {
      messages: [{ ...message, id: 'q1', role: 'user', content: 'Why does this work?' }, message],
      onSendMessage: retry,
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry question' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Please try later.');
    expect(screen.getByText(/Initialization establishes/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry question' })).toBeEnabled();
    expect(screen.queryByTestId('retry-loading-answer')).toBeNull();
  });

  it('shows a retryable error instead of an empty library during an outage', async () => {
    window.history.replaceState({}, '', '/');
    vi.spyOn(api, 'ensureSession').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ id: 'guest', email: 'Guest Workspace' });
    vi.spyOn(api, 'getSubjects').mockResolvedValue([subject]);
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your notebooks');
    expect(screen.queryByTestId('create-sample-notebook-btn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('subject-card-' + subject.id)).toBeVisible();
  });

  it('opens the link and text source entry points without enabling empty chat', async () => {
    render(React.cloneElement(workspace(), { sources: [], messages: [], starterQuestions: ['A suggested question'] }));
    expect(screen.getByRole('button', { name: 'Ask Question' })).toBeDisabled();
    expect(screen.queryByText('A suggested question')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Import a webpage/ }));
    expect(await screen.findByLabelText(/Public Webpage URL/)).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: /Paste lecture text/ }));
    expect(await screen.findByLabelText(/Text Content/)).toBeVisible();
  });

  it.each(['empty', 'ready', 'conversation'])('keeps one bottom composer in the %s state', state => {
    const { container } = render(React.cloneElement(workspace(), {
      sources: state === 'empty' ? [] : [source],
      messages: state === 'conversation' ? [message] : [],
    }));
    const main = container.querySelector('.workspace-main-area')!;
    expect(main.querySelectorAll('.composer-container')).toHaveLength(1);
    expect(main.lastElementChild).toHaveClass('composer-container');
  });

  it('does not carry the notebook list into a workspace, but keeps dashboard navigation', () => {
    const back = vi.fn();
    render(<DashboardView workspaceMode subjects={[subject]} loading={false} activeSubjectId={subject.id}
      onOpenSubject={vi.fn()} onCreateSubject={done} onUpdateSubject={done} onArchiveSubject={done}
      onRestoreSubject={done} onDeleteSubject={done}>{workspace(back)}</DashboardView>);
    expect(screen.queryByRole('complementary', { name: 'Notebooks sidebar' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: "Back to notebooks" }));
    expect(back).toHaveBeenCalledOnce();
  });

  const mockNotebook = () => {
    window.history.replaceState({}, '', '/subject/' + subject.id);
    vi.spyOn(api, 'ensureSession').mockResolvedValue({ id: 'guest', email: 'Guest Workspace' });
    vi.spyOn(api, 'getSubjects').mockResolvedValue([subject]);
    vi.spyOn(api, 'getSubject').mockResolvedValue(subject);
    vi.spyOn(api, 'getSources').mockResolvedValue([source]);
    vi.spyOn(api, 'getConversations').mockResolvedValue([]);
    vi.spyOn(api, 'createConversation').mockResolvedValue({
      id: 'chat', subject_id: subject.id, user_id: 'guest', title: 'New Conversation',
      created_at: '2026-10-12', updated_at: '2026-10-12',
    });
    vi.spyOn(api, 'getNotes').mockResolvedValue([]);
    vi.spyOn(api, 'getStarterQuestions').mockResolvedValue([]);
  };

  const sendFromComposer = async (text: string) => {
    const input = await screen.findByRole('textbox', { name: /Ask a question/ });
    fireEvent.change(input, { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask Question' }));
    return input;
  };

  const session = (id: string, title: string) => ({
    id, title, user_id: 'guest', subject_id: subject.id, message_count: 2,
    created_at: '2026-10-12', updated_at: '2026-10-12',
  });
  const selectSession = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Conversation history' })).getByRole('button', { name }));
  };

  it('keeps an unsaved note and retries only the selected conversation after a failed switch', async () => {
    withoutRandomUUID();
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Latest'), session('older', 'Earlier')]);
    const read = vi.spyOn(api, 'getMessages').mockResolvedValueOnce([message])
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ ...message, conversation_id: 'older', content: 'Earlier reply' }]);
    const save = vi.spyOn(api, 'createNote').mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({
        id: 'note-1', title: 'New Note', content: 'Draft to keep', subject_id: subject.id, user_id: 'guest',
        citations: [], is_saved_answer: false, created_at: '2026-10-12', updated_at: '2026-10-12',
      });
    render(<App />);
    await screen.findByTestId('answer-view');
    fireEvent.click(screen.getByTestId('new-note-btn'));
    const body = await screen.findByRole('textbox', { name: 'Note body' });
    body.innerHTML = 'Draft to keep';
    fireEvent.input(body);
    await screen.findByRole('button', { name: 'Retry save' }, { timeout: 3000 });
    selectSession('Earlier');
    const retry = await screen.findByRole('button', { name: 'Retry conversation' });
    expect(screen.getByRole('textbox', { name: 'Note body' })).toHaveTextContent('Draft to keep');
    expect(screen.getByRole('textbox', { name: /Ask a question/ })).toBeDisabled();
    expect(screen.queryByTestId('starter-state')).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText('Earlier reply')).toBeVisible();
    expect(read.mock.calls.map(([, id]) => id)).toEqual(['chat', 'older', 'older']);
    expect(api.getSubject).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox', { name: 'Note body' })).toBe(body);
    expect(screen.getByRole('textbox', { name: /Ask a question/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry save' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[0][1].request_id).toMatch(uuidV4);
    expect(save.mock.calls[0]).toEqual(save.mock.calls[1]);
  });

  it('opens sources and notes when the first history request fails and recovers in place', async () => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Latest')]);
    vi.spyOn(api, 'getMessages').mockRejectedValueOnce(new Error('Failed to read')).mockResolvedValue([message]);
    render(<App />);
    const retry = await screen.findByRole('button', { name: 'Retry conversation' });
    expect(screen.getByLabelText('Select Lecture')).toBeChecked();
    expect(screen.getByTestId('new-note-btn')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Ask Question' })).toBeDisabled();
    fireEvent.click(retry);
    expect(await screen.findByTestId('answer-view')).toBeVisible();
    expect(api.getSources).toHaveBeenCalledTimes(1);
  });

  it('ignores a late history failure after another session has opened', async () => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Latest'), session('older', 'Earlier')]);
    let fail!: (error: Error) => void;
    vi.spyOn(api, 'getMessages').mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
      .mockResolvedValue([{ ...message, conversation_id: 'older', content: 'Earlier reply' }]);
    render(<App />);
    await screen.findByTestId('chat-history-loading');
    selectSession('Earlier');
    await screen.findByText('Earlier reply');
    await act(async () => fail(new Error('offline')));
    expect(screen.getByText('Earlier reply')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry conversation' })).toBeNull();
  });

  it('creates one new chat and respects a newer selection while it is being created', async () => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Latest'), session('older', 'Earlier')]);
    vi.spyOn(api, 'getMessages').mockResolvedValueOnce([message])
      .mockResolvedValue([{ ...message, conversation_id: 'older', content: 'Earlier reply' }]);
    let finish!: (value: ReturnType<typeof session>) => void;
    vi.mocked(api.createConversation).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<App />);
    await screen.findByTestId('answer-view');
    selectSession('New session');
    selectSession('New session');
    expect(api.createConversation).toHaveBeenCalledTimes(1);
    selectSession('Earlier');
    await screen.findByText('Earlier reply');
    await act(async () => finish(session('fresh', 'Just created')));
    expect(screen.getByText('Earlier reply')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(screen.getByRole('button', { name: 'Earlier' })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: 'Just created' })).not.toHaveAttribute('aria-current');
  });

  const manageSession = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Manage session ' + name }));
    return within(screen.getByRole('dialog', { name: 'Manage session' }));
  };

  it('refreshes only the stale source and requires a new removal confirmation with its latest revision', async () => {
    mockNotebook();
    const current = { ...source, title: 'Revised lecture', updated_at: '2026-11-16', version: 2 };
    const other = { ...source, id: 'other', title: 'Handout' };
    vi.mocked(api.getSources).mockResolvedValueOnce([source, other]).mockResolvedValue([current, other]);
    const remove = vi.spyOn(api, 'deleteSource').mockRejectedValueOnce(new ApiError(409, 'Source changed'))
      .mockResolvedValue(undefined);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const notice = vi.spyOn(window, 'alert').mockImplementation(() => {});
    render(<App />);
    const options = (title: string) => screen.findByRole('button', { name: 'Options for ' + title });
    const erase = async (title: string) => {
      fireEvent.click(await options(title));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
    };
    await erase(source.title);
    await options(current.title);
    expect(notice).toHaveBeenCalledWith('Source changed');
    expect(confirm).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(subject.id, source.id, source.updated_at);
    expect(screen.getByRole('checkbox', { name: 'Select Revised lecture' })).toBeChecked();
    await erase(current.title);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Options for Revised lecture' })).toBeNull());
    expect(remove).toHaveBeenLastCalledWith(subject.id, current.id, current.updated_at);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(await options(other.title)).toBeVisible();
  });

  it('keeps a failed session rename editable and preserves the message count on retry', async () => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Review')]);
    vi.spyOn(api, 'getMessages').mockResolvedValue([message]);
    const name = '🌍'.repeat(200);
    const rename = vi.spyOn(api, 'renameConversation').mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValue({ ...session('chat', name), message_count: undefined });
    render(<App />);
    await screen.findByTestId('answer-view');
    const dialog = manageSession('Review');
    const input = dialog.getByRole('textbox', { name: 'Session name' });
    const save = dialog.getByRole('button', { name: 'Save' });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'k', ctrlKey: true });
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: '   ' } });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: name + 'x' } });
    expect(dialog.getByRole('alert')).toHaveTextContent('200 characters');
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: ' ' + name + ' ' } });
    fireEvent.click(save);
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not rename');
    expect(input).toHaveValue(' ' + name + ' ');
    fireEvent.click(save);
    await waitFor(() => expect(input).not.toBeInTheDocument());
    expect(rename).toHaveBeenLastCalledWith(subject.id, 'chat', name, '2026-10-12');
    expect(screen.getByRole('button', { name: 'Conversation history' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(screen.getByRole('button', { name })).toHaveTextContent('1 message');
  });

  it('confirms session deletion, keeps the draft after failure and removes only the confirmed chat on retry', async () => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Current'), session('other', 'Other')]);
    const read = vi.spyOn(api, 'getMessages').mockResolvedValue([message]);
    const remove = vi.spyOn(api, 'deleteConversation').mockRejectedValueOnce(new Error('Response lost'))
      .mockRejectedValue(new ApiError(404, 'Missing'));
    const key = 'notebookspace_draft_' + subject.id + '_other';
    sessionStorage.setItem(key, 'Unsent text');
    render(<App />);
    await screen.findByTestId('answer-view');
    const confirm = () => {
      fireEvent.click(manageSession('Other').getByRole('button', { name: 'Delete session' }));
      return within(screen.getByRole('dialog', { name: 'Delete session?' }));
    };
    const cancel = confirm().getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();
    fireEvent.click(cancel);
    expect(remove).not.toHaveBeenCalled();
    const dialog = confirm();
    expect(dialog.getByText(/unsent question/)).toBeVisible();
    const button = dialog.getByRole('button', { name: 'Delete session' });
    fireEvent.click(button);
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not delete');
    expect(sessionStorage.getItem(key)).toBe('Unsent text');
    fireEvent.click(button);
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not delete');
    expect(sessionStorage.getItem(key)).toBe('Unsent text');
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Current')]);
    fireEvent.click(button);
    await waitFor(() => expect(button).not.toBeInTheDocument());
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(remove).toHaveBeenLastCalledWith(subject.id, 'other', '2026-10-12');
    expect(read).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(screen.queryByRole('button', { name: 'Other' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Current' })).toHaveAttribute('aria-current', 'true');
  });

  it('blocks a stale session confirmation, refreshes the chat and keeps the unsent question', async () => {
    mockNotebook();
    const original = session('chat', 'Original');
    const newer = { ...original, title: 'Updated', updated_at: '2026-10-13' };
    vi.mocked(api.getConversations).mockResolvedValueOnce([original]).mockResolvedValue([newer]);
    vi.spyOn(api, 'getMessages').mockResolvedValueOnce([message])
      .mockResolvedValue([{ ...message, id: 'latest', content: 'Newer response from another tab' }]);
    const remove = vi.spyOn(api, 'deleteConversation').mockRejectedValue(new ApiError(409, 'Conflict'));
    render(<App />);
    await screen.findByTestId('answer-view');
    const input = screen.getByRole('textbox', { name: /Ask a question/ });
    fireEvent.change(input, { target: { value: 'Keep my unsent question' } });
    fireEvent.click(manageSession('Original').getByRole('button', { name: 'Delete session' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This session changed');
    expect(remove).toHaveBeenCalledWith(subject.id, 'chat', original.updated_at);
    expect(screen.queryByRole('button', { name: 'Delete session' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    await screen.findByText('Newer response from another tab');
    expect(input).toHaveValue('Keep my unsent question');
    expect(manageSession('Updated').getByRole('textbox', { name: 'Session name' })).toHaveValue('Updated');
  });

  it('reloads a changed history before a fresh clear and includes only the reviewed message IDs', async () => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Latest')]);
    vi.spyOn(api, 'getMessages').mockResolvedValueOnce([message])
      .mockResolvedValue([{ ...message, id: 'regenerated', content: 'Regenerated elsewhere' }]);
    const warn = vi.spyOn(window, 'alert').mockImplementation(() => {});
    const clear = vi.spyOn(api, 'clearHistory').mockRejectedValueOnce(new ApiError(409, 'Conflict'))
      .mockResolvedValue(undefined);
    render(<App />);
    await screen.findByTestId('answer-view');
    const confirm = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Notebook actions' }));
      fireEvent.click(screen.getByRole('menuitem', { name: /Delete chat history/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Delete history' }));
    };
    confirm();
    await screen.findByText('Regenerated elsewhere');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Nothing was deleted'));
    expect(clear).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledWith(subject.id, 'chat', [message.id]);
    confirm();
    await screen.findByTestId('starter-state');
    expect(clear).toHaveBeenLastCalledWith(subject.id, 'chat', ['regenerated']);
  });

  it('switches to the most recent surviving session without unmounting the note editor', async () => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Active'), session('older', 'Old'),
      { ...session('recent', 'Recent'), updated_at: '2026-11-02' }]);
    const read = vi.spyOn(api, 'getMessages').mockResolvedValueOnce([message])
      .mockResolvedValue([{ ...message, id: 'a2', conversation_id: 'recent', content: 'The remaining answer.' }]);
    vi.spyOn(api, 'deleteConversation').mockResolvedValue(undefined);
    render(<App />);
    await screen.findByTestId('answer-view');
    fireEvent.click(screen.getByTestId('new-note-btn'));
    const note = await screen.findByRole('textbox', { name: 'Note title' });
    fireEvent.click(manageSession('Active').getByRole('button', { name: 'Delete session' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    expect(await screen.findByText('The remaining answer.')).toBeVisible();
    expect(read).toHaveBeenLastCalledWith(subject.id, 'recent');
    expect(screen.getByRole('textbox', { name: 'Note title' })).toBe(note);
    expect(api.createConversation).not.toHaveBeenCalled();
  });

  it.each([false, true])('recovers after deleting the last session when its replacement fails (committed %s)', async committed => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValueOnce([session('chat', 'Last')]).mockResolvedValueOnce([])
      .mockResolvedValue(committed ? [session('new', 'Fresh')] : []);
    vi.spyOn(api, 'getMessages').mockResolvedValueOnce([message]).mockResolvedValue([]);
    const remove = vi.spyOn(api, 'deleteConversation').mockResolvedValue(undefined);
    vi.mocked(api.createConversation).mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(session('new', 'Fresh'));
    render(<App />);
    await screen.findByTestId('answer-view');
    fireEvent.click(manageSession('Last').getByRole('button', { name: 'Delete session' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }));
    const retry = await screen.findByRole('button', { name: 'Retry new session' });
    expect(screen.queryByTestId('answer-view')).toBeNull();
    expect(screen.getByRole('textbox', { name: /Ask a question/ })).toBeDisabled();
    fireEvent.click(retry);
    await screen.findByTestId('starter-state');
    expect(remove).toHaveBeenCalledOnce();
    expect(api.createConversation).toHaveBeenCalledTimes(committed ? 1 : 2);
    expect(screen.getByRole('textbox', { name: /Ask a question/ })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(screen.getByRole('button', { name: 'Fresh' })).toHaveAttribute('aria-current', 'true');
    expect(screen.queryByRole('button', { name: 'Last' })).toBeNull();
  });

  it.each([
    ['Latest', 'Latest', 'Latest'],
    ['📒'.repeat(40) + '...', 'Second question', 'New Conversation'],
  ])('updates counts and only replaces an automatic title after deletion (%s)', async (initial, next, empty) => {
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', initial)]);
    const question = { ...message, id: 'q', role: 'user' as const, content: '📒'.repeat(40) + ' private question' };
    const second = { ...question, id: 'q2', content: 'Second question' };
    vi.spyOn(api, 'getMessages').mockResolvedValue([question, message, second, { ...message, id: 'a2' }]);
    vi.spyOn(api, 'deleteMessages').mockResolvedValue(undefined);
    const clear = vi.spyOn(api, 'clearHistory').mockResolvedValue(undefined);
    render(<App />);
    await screen.findAllByTestId('answer-view');
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(screen.getByRole('button', { name: initial })).toHaveTextContent('4 messages');
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[0]);
    fireEvent.click(screen.getByText('Remove turn'));
    await waitFor(() => expect(screen.getAllByTestId('answer-view')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(screen.getByRole('button', { name: next })).toHaveTextContent('2 messages');
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Notebook actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete chat history/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete history' }));
    await screen.findByTestId('starter-state');
    expect(clear).toHaveBeenCalledWith(subject.id, 'chat', ['q2', 'a2']);
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(screen.getByRole('button', { name: empty })).not.toHaveTextContent('messages');
  });

  it('keeps existing answers visible after removing the final source without allowing new questions', () => {
    render(React.cloneElement(workspace(), {
      sources: [], selectedSourceIds: [], messages: [{ ...message, retrieved: [
        { source_id: 'source', file_name: 'lecture.pdf', page_number: 1, text: 'Initialization', score: 0.8 },
      ] }],
    }));
    expect(screen.getByTestId('answer-view')).toHaveTextContent('Initialization establishes the invariant');
    fireEvent.click(screen.getByRole('button', { name: 'Sources' }));
    expect(screen.getByText('removed')).toBeVisible();
    expect(screen.queryByTestId('zero-sources-state')).toBeNull();
    expect(screen.getByRole('button', { name: 'Retry question' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: /Ask a question/ })).toBeDisabled();
  });

  it('does not offer follow-up questions without any selected sources', () => {
    render(React.cloneElement(workspace(), {
      selectedSourceIds: [], messages: [{ ...message, abstained: true, abstain_reason: 'not_found' }],
    }));
    expect(screen.getByTestId('abstained-view')).toBeVisible();
    expect(screen.queryByRole('group', { name: 'Suggested follow-up questions' })).toBeNull();
  });

  it.each(['Retry', 'Send', 'Retry without randomUUID'])('replays a lost answer via %s without duplicating the question', async (action) => {
    if (action === 'Retry without randomUUID') withoutRandomUUID();
    mockNotebook();
    const send = vi.spyOn(api, 'sendMessage').mockRejectedValueOnce(new Error('Response lost'))
      .mockResolvedValue({ ...message, question_id: 'stored-user' });
    vi.spyOn(api, 'getMessages').mockRejectedValue(new Error('Refresh failed'));
    const remove = vi.spyOn(api, 'deleteMessages').mockResolvedValue(undefined);
    render(<App />);
    const input = await sendFromComposer('What is the invariant?');
    const retry = await screen.findByRole('button', { name: 'Retry question' });
    expect(input).toHaveValue('What is the invariant?');
    const request = send.mock.calls[0][5]?.request_id;
    expect(request).toMatch(uuidV4);
    fireEvent.click(action === 'Send' ? screen.getByRole('button', { name: 'Ask Question' }) : retry);
    expect(await screen.findByTestId('answer-view')).toBeVisible();
    expect(send.mock.calls[1][5]).toMatchObject({ request_id: request, is_retry: false });
    expect(screen.getAllByRole('heading', { name: 'What is the invariant?' })).toHaveLength(1);
    await waitFor(() => expect(input).toHaveValue(''));
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByText('Remove turn'));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(subject.id, 'chat', ['stored-user', message.id]));
  });

  it('stops the original request, then removes only that stored turn', async () => {
    mockNotebook();
    const send = vi.spyOn(api, 'sendMessage').mockImplementation((_s, _c, _q, _ids, signal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped')))));
    const stop = vi.spyOn(api, 'stopTurn').mockResolvedValue({ id: 'stop-row', question_id: 'question-row', abstain_reason: 'stopped' });
    const remove = vi.spyOn(api, 'deleteMessages').mockResolvedValue(undefined);
    render(<App />);
    await sendFromComposer('Stop this turn');
    const button = await screen.findByRole('button', { name: 'Stop generation' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
    fireEvent.click(button);
    expect(await screen.findByTestId('delete-turn-btn-stop-row')).toBeVisible();
    const request = send.mock.calls[0][5]?.request_id;
    expect(request).toEqual(expect.any(String));
    expect(stop).toHaveBeenCalledWith(subject.id, 'chat', request);
    fireEvent.click(screen.getByTestId('delete-turn-btn-stop-row'));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(subject.id, 'chat', ['question-row', 'stop-row']));
  });

  it('shows an already saved answer when Stop arrives after the commit', async () => {
    mockNotebook();
    vi.spyOn(api, 'sendMessage').mockImplementation((_s, _c, _q, _ids, signal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped')))));
    vi.spyOn(api, 'stopTurn').mockResolvedValue({ id: message.id, question_id: 'stored', abstain_reason: null });
    vi.spyOn(api, 'getMessages').mockResolvedValue([message]);
    render(<App />);
    await sendFromComposer('Already answered');
    const button = await screen.findByRole('button', { name: 'Stop generation' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
    fireEvent.click(button);
    expect(await screen.findByTestId('answer-view')).toBeVisible();
    expect(screen.queryByTestId('abstained-view')).toBeNull();
  });

  it('removes an unconfirmed turn by request ID without clearing the chat', async () => {
    mockNotebook();
    const send = vi.spyOn(api, 'sendMessage').mockRejectedValue(new Error('Disconnected'));
    const remove = vi.spyOn(api, 'deleteRequestedTurn').mockResolvedValue(undefined);
    const clear = vi.spyOn(api, 'clearHistory').mockResolvedValue(undefined);
    render(<App />);
    await sendFromComposer('Disconnected turn');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove turn' }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(subject.id, 'chat', send.mock.calls[0][5]?.request_id));
    expect(clear).not.toHaveBeenCalled();
  });

  it('drops an in-flight preview when another workspace becomes active', async () => {
    mockNotebook();
    setToken('first');
    try {
      prefetchNotebook(subject.id);
      const pending = takePrefetched(subject.id);
      expect(pending).not.toBeNull();
      setToken('second');
      expect(await pending).toBeNull();
    } finally {
      setToken(null);
    }
  });

  it('closes the old workspace on a reset in another tab and offers only unsaved work for download', async () => {
    setToken('original');
    mockNotebook();
    vi.mocked(api.getConversations).mockResolvedValue([session('chat', 'Latest')]);
    vi.spyOn(api, 'getMessages').mockResolvedValue([message]);
    vi.mocked(api.getSubjects).mockResolvedValue([]);
    const save = vi.spyOn(api, 'createNote').mockRejectedValue(new Error('old session'));
    const download = vi.spyOn(exportNotes, 'downloadFile').mockImplementation(() => {});
    render(<App />);
    await screen.findByTestId('answer-view');
    fireEvent.change(screen.getByRole('textbox', { name: /Ask a question/ }), { target: { value: 'Unsent question text' } });
    fireEvent.click(screen.getByTestId('new-note-btn'));
    const body = await screen.findByRole('textbox', { name: 'Note body' });
    body.innerHTML = 'Keep this <strong>draft</strong>';
    fireEvent.input(body);
    act(() => {
      localStorage.setItem('notebook_auth_token', 'replacement');
      window.dispatchEvent(new StorageEvent('storage', { key: 'notebook_auth_token' }));
    });
    expect(await screen.findByRole('heading', { name: 'Workspace changed in another tab' })).toBeVisible();
    expect(screen.queryByTestId('answer-view')).toBeNull();
    expect(screen.queryByLabelText('Note body')).toBeNull();
    expect(screen.queryByText(subject.name)).toBeNull();
    expect(screen.getByRole('button', { name: 'Discard draft and continue' })).toBeVisible();
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Download draft' }));
    const [file, name] = download.mock.calls[0];
    expect(name).toBe('notebookspace-draft.md');
    const text = await file.text();
    expect(text).toContain('Keep this **draft**');
    expect(text).toContain('Unsent question text');
    expect(text).not.toContain(subject.name);
    expect(text).not.toContain('Initialization establishes');
    fireEvent.click(screen.getByRole('button', { name: 'Open current workspace' }));
    expect(await screen.findByTestId('create-sample-notebook-btn')).toBeVisible();
    expect(window.location.pathname).toBe('/');
    expect(save).not.toHaveBeenCalled();
  });

  it('hides the previous library when another tab clears the workspace, without exporting saved data', async () => {
    setToken('original');
    mockNotebook();
    window.history.replaceState({}, '', '/');
    render(<App />);
    await screen.findByTestId('subject-card-' + subject.id);
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(await screen.findByRole('button', { name: 'Open current workspace' })).toBeVisible();
    expect(screen.queryByText(subject.name)).toBeNull();
    expect(screen.queryByText('Download draft')).toBeNull();
  });

  it('does not open a prefetched copy with the old name after a dashboard rename', async () => {
    mockNotebook();
    window.history.replaceState({}, '', '/');
    const changed = { ...subject, name: 'Renamed notebook' };
    vi.spyOn(api, 'updateSubject').mockResolvedValue(changed);
    render(<App />);
    const card = await screen.findByTestId('subject-card-' + subject.id);
    prefetchNotebook(subject.id);
    vi.mocked(api.getSubject).mockResolvedValue(changed);
    fireEvent.click(within(card).getByRole('button', { name: /Options for/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText(/Notebook name/), { target: { value: changed.name } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await screen.findByText(changed.name);
    fireEvent.click(card);
    expect(await screen.findByRole('heading', { name: changed.name })).toBeVisible();
  });

  it('picks up finished imports after reopening a notebook mid-upload', async () => {
    mockNotebook();
    vi.mocked(api.getSources).mockResolvedValueOnce([{ ...source, status: 'processing' }]);
    render(<App />);
    expect(await screen.findByText('Processing...')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Ask a question about your course materials' })).toBeDisabled();
    await waitFor(() => expect(screen.getByLabelText('Select Lecture')).toBeChecked(), { timeout: 4000 });
    expect(screen.getByRole('textbox', { name: 'Ask a question about your course materials' })).toBeEnabled();
    expect(api.getSources).toHaveBeenCalledTimes(2);
  });

  it('remembers a cleared selection when reopening and selects only new sources', async () => {
    mockNotebook();
    const { unmount } = render(<App />);
    const selectAll = await screen.findByTestId('select-all-sources');
    expect(selectAll).toBeChecked();
    fireEvent.click(selectAll);
    expect(selectAll).not.toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Ask a question about your course materials' })).toBeDisabled();
    expect(screen.queryByRole('group', { name: 'Starter questions' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Select all ready sources' })).toBeVisible();
    unmount();
    vi.mocked(api.getSources).mockResolvedValue([source, { ...source, id: 'second', title: 'New file' }]);
    render(<App />);
    expect(await screen.findByLabelText('Select Lecture')).not.toBeChecked();
    expect(screen.getByLabelText('Select New file')).toBeChecked();
  });

  it('returns to the dashboard without reopening the first notebook', async () => {
    mockNotebook();
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: "Back to notebooks" }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'My notebooks' })).toBeVisible());
    expect(screen.getByTestId('subject-card-' + subject.id)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "Back to notebooks" })).not.toBeInTheDocument();
    expect(window.location.pathname).toBe('/');
  });

  it('starts with both desktop panels open and has no separate inspector toggle', () => {
    render(workspace());
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(sourcesToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByRole('button', { name: /inspector/i })).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Inspector and Notes Panel' })).toBeNull();
    fireEvent.click(studyToggle());
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(studyToggle());
    expect(screen.getByRole('complementary', { name: 'Study panel' })).toBeVisible();
  });

  it.each([1440, 768, 390])('keeps the study panel with notes accessible at %ipx', async width => {
    window.innerWidth = width;
    render(workspace());
    if (studyToggle().getAttribute('aria-expanded') === 'false') {
      fireEvent.click(studyToggle());
    }
    expect(screen.getByRole('complementary', { name: 'Study panel' })).toBeVisible();
    expect(screen.getByTestId('new-note-btn')).toBeVisible();
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'true');
  });

  it('starts compact screens closed, supports both panels, and restores focus on Escape', () => {
    window.innerWidth = 390;
    render(workspace());
    expect(sourcesToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByRole('heading', { name: subject.name })).toHaveTextContent(subject.name);
    fireEvent.click(sourcesToggle()); fireEvent.click(studyToggle());
    expect(sourcesToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(studyToggle()).toHaveFocus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(sourcesToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(sourcesToggle()).toHaveFocus();
  });

  it('gives both phone panel toggles real button semantics, names and state', () => {
    window.innerWidth = 390;
    render(workspace());
    for (const toggle of [sourcesToggle(), studyToggle()]) {
      expect(toggle.tagName).toBe('BUTTON');
      expect(toggle).toHaveAttribute('type', 'button');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(toggle).toHaveAttribute('aria-controls');
      expect(toggle).toHaveAttribute('title');
      expect(document.getElementById(toggle.getAttribute('aria-controls')!)).not.toBeNull();
    }
  });

  it('keeps chat settings reachable through the keyboard-operated notebook menu', () => {
    render(workspace());
    const trigger = screen.getByRole('button', { name: 'Notebook actions' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const configure = screen.getByRole('menuitem', { name: 'Configure chat' });
    expect(configure).toHaveFocus();
    fireEvent.keyDown(configure, { key: 'ArrowDown' });
    expect(screen.getByRole('menuitem', { name: 'Customize notebook' })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(trigger); fireEvent.click(screen.getByRole('menuitem', { name: 'Configure chat' }));
    expect(screen.getByLabelText('Response Length')).toBeVisible();
  });

  it('lists the notebook actions, with delete chat history disabled when there is no chat', () => {
    render(React.cloneElement(workspace(), { messages: [] }));
    fireEvent.click(screen.getByRole('button', { name: 'Notebook actions' }));
    for (const name of ['Configure chat', 'Customize notebook', 'Retrieval analytics', 'Export notes']) {
      expect(screen.getByRole('menuitem', { name })).toBeEnabled();
    }
    expect(screen.getByRole('menuitem', { name: /Delete chat history/ })).toBeDisabled();
  });

  it('customizes the notebook title inline from the menu', () => {
    render(React.cloneElement(workspace(), { onRenameSubject: done }));
    fireEvent.click(screen.getByRole('button', { name: 'Notebook actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Customize notebook' }));
    expect(screen.getByLabelText('Notebook name')).toHaveFocus();
  });

  it('keeps a failed inline rename available to retry with the dashboard title limit', async () => {
    mockNotebook();
    const name = 'Long lecture notes '.repeat(8).trim();
    const update = vi.spyOn(api, 'updateSubject').mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ...subject, name });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: subject.name }));
    const input = screen.getByLabelText('Notebook name');
    expect(input).toHaveAttribute('maxlength', '200');
    fireEvent.change(input, { target: { value: name } });
    fireEvent.blur(input);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not rename this notebook.');
    expect(screen.getByRole('heading', { name: subject.name })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Retry rename' }));
    expect(await screen.findByRole('heading', { name })).toBeVisible();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(update.mock.calls).toEqual([[subject.id, { name }], [subject.id, { name }]]);
  });

  it('does not let a delayed rename undo newer chat settings', async () => {
    mockNotebook();
    let finish!: (value: Subject) => void;
    const renamed = { ...subject, name: 'Renamed during settings change' };
    const update = vi.spyOn(api, 'updateSubject')
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue({ ...renamed, settings: { ...subject.settings, response_length: 'detailed' } });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: subject.name }));
    const input = screen.getByLabelText('Notebook name');
    fireEvent.change(input, { target: { value: renamed.name } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Notebook actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Configure chat/ }));
    fireEvent.change(screen.getByLabelText('Response Length'), { target: { value: 'detailed' } });
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    await act(async () => finish(renamed));
    expect(screen.getByLabelText('Response Length')).toHaveValue('detailed');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('heading', { name: renamed.name })).toBeVisible();
  });

  it('does not save a title while Enter confirms an IME candidate and lets Escape cancel it', () => {
    const rename = vi.fn();
    render(React.cloneElement(workspace(), { onRenameSubject: rename }));
    fireEvent.keyDown(screen.getByRole('button', { name: subject.name }), { key: ' ' });
    const input = screen.getByLabelText('Notebook name');
    fireEvent.change(input, { target: { value: '数学' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(input).toBeVisible();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.getByRole('heading', { name: subject.name })).toBeVisible();
    expect(rename).not.toHaveBeenCalled();
  });

  it('confirms before deleting chat history', async () => {
    const clear = vi.fn(async () => {});
    render(React.cloneElement(workspace(), { onClearChat: clear }));
    fireEvent.click(screen.getByRole('button', { name: 'Notebook actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete chat history/ }));
    expect(clear).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete history' }));
    expect(clear).toHaveBeenCalledOnce();
  });

  it('toggles the reading font from a single-line settings row, with no theme picker anywhere', () => {
    render(workspace());
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.queryByText(/Appearance|Dark|System/)).toBeNull();
    expect(screen.queryAllByRole('menuitemradio')).toHaveLength(0);
    const font = screen.getByRole('menuitem', { name: /Reading font/ });
    expect(font).toHaveTextContent('Sans');
    fireEvent.click(font);
    expect(document.documentElement.getAttribute('data-reading-font')).toBe('serif');
    expect(font).toHaveTextContent('Serif');
    fireEvent.click(font);
    expect(document.documentElement.getAttribute('data-reading-font')).toBe('sans');
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('cycles answer depth in the settings popover, saves it, and has no second settings window', async () => {
    const update = vi.fn(async () => {});
    render(React.cloneElement(workspace(), { onUpdateSettings: update }));
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.queryByRole('menuitem', { name: /All settings/ })).toBeNull();
    const depth = screen.getByRole('menuitem', { name: /Answer depth/ });
    expect(depth).toHaveTextContent('Balanced');
    expect(screen.getByRole('button', { name: 'Answer depth: Balanced' })).toBeVisible();
    fireEvent.click(depth);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ response_length: 'detailed', response_style: 'learning-guide' }));
  });

  it('can return from Concise to Balanced in quick settings', async () => {
    const update = vi.fn(async () => {});
    render(React.cloneElement(workspace(), { onUpdateSettings: update, subject: {
      ...subject, settings: { response_length: 'concise', response_style: 'general' },
    } }));
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const depth = screen.getByRole('menuitem', { name: /Answer depth/ });
    expect(depth).toHaveTextContent('Concise');
    fireEvent.click(depth);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ response_length: 'default', response_style: 'general' }));
  });

  it('shows three starter cards that send their question, and no pills above the composer', () => {
    const send = vi.fn(async () => {});
    render(React.cloneElement(workspace(), { messages: [], onSendMessage: send }));
    expect(screen.getByRole('heading', { name: 'What do you want to study?' })).toBeVisible();
    expect(screen.queryByRole('group', { name: 'Suggested questions' })).toBeNull();
    expect(screen.queryByText('What is the late penalty?')).toBeNull();
    const cards = within(screen.getByRole('group', { name: 'Starter questions' })).getAllByRole('button');
    expect(cards.map((c) => c.textContent?.replace('→', ''))).toEqual([
      'Summarize key policies & grading', 'Check for updates or conflicts', 'Outline main topics to study',
    ]);
    fireEvent.click(cards[1]);
    expect(send).toHaveBeenCalledWith('Check for updates or conflicts');
  });

  it('with no sources shows the study-space heading and three add-source cards', () => {
    render(React.cloneElement(workspace(), { sources: [], messages: [] }));
    expect(screen.getByRole('heading', { name: 'Start your study space' })).toBeVisible();
    const cards = within(screen.getByRole('group', { name: 'Add sources' })).getAllByRole('button');
    expect(cards).toHaveLength(3);
    expect(screen.getByText('Drop PDFs or notes here')).toBeVisible();
    expect(screen.getByRole('button', { name: '+ Add source' })).toBeVisible();
    expect(screen.queryByRole('searchbox', { name: 'Search the web for new sources' })).toBeNull();
    expect(screen.getByTestId('scope-chip')).toHaveTextContent('0 sources');
    expect(screen.getByText('Your notes will appear here')).toBeVisible();
  });

  it('opens help and the reset confirmation from the settings popover', async () => {
    const reset = vi.fn(async () => {});
    render(React.cloneElement(workspace(), { onResetWorkspace: reset }));
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Help & shortcuts' }));
    expect(await screen.findByRole('dialog', { name: 'Help & shortcuts' })).toBeVisible();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reset workspace' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reset Workspace' }));
    expect(reset).toHaveBeenCalledOnce();
  });

  it('keeps Notes in Study and opens history separately', () => {
    render(workspace());
    expect(within(screen.getByRole('complementary', { name: 'Sources' })).getByTestId('add-source-btn')).toBeVisible();
    expect(screen.getByTestId('new-note-btn')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Conversation history' }));
    expect(screen.getByRole('dialog', { name: 'Conversation history' })).toBeVisible();
    expect(screen.getByTestId('nav-new-session')).toBeVisible();
  });

  it('starts Sources as a closed drawer at 768px and below, docked above it; Notes is a drawer at 1024px and below', () => {
    window.innerWidth = 768;
    const { unmount } = render(workspace());
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(sourcesToggle()).toHaveAttribute('aria-expanded', 'false');
    unmount();
    window.innerWidth = 900;
    const half = render(workspace());
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(sourcesToggle()).toHaveAttribute('aria-expanded', 'true');
    half.unmount();
    window.innerWidth = 1025;
    render(workspace());
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(sourcesToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('complementary', { name: 'Study panel' })).toBeVisible();
  });

  it('opens the study panel on demand as an overlay at 700px', () => {
    window.innerWidth = 700;
    render(workspace());
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(studyToggle());
    expect(studyToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('complementary', { name: 'Study panel' })).toBeVisible();
  });
});
