import { StrictMode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearNotebookDrafts, noteDraftKey, readNoteDraft, storeNoteDraft } from './noteDraft';
import { useNoteEditor } from './useNoteEditor';
import type { Note } from './types';

const key = noteDraftKey('guest', 'lab')!;
const note: Note = {
  id: 'note', subject_id: 'lab', user_id: 'guest', title: 'Plan', content: 'Previous content',
  updated_at: '2026-11-01T00:00:00.111222Z', created_at: '', is_saved_answer: false, citations: [],
};
const local = { title: 'Plan', html: '<p>Local</p>', noteId: note.id, updatedAt: note.updated_at };
const actions = { create: vi.fn(), update: vi.fn(), remove: vi.fn() };

function editor(notes = [note], scope = key) {
  return renderHook(() => useNoteEditor(actions, scope, notes), { wrapper: StrictMode });
}

beforeEach(() => { sessionStorage.clear(); vi.resetAllMocks(); });
afterEach(() => { vi.restoreAllMocks(); sessionStorage.clear(); });

it('recovers an unsent create only in this guest and notebook, using the same request id', async () => {
  actions.create.mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce({ ...note, content: 'Offline' });
  const first = editor();
  await act(() => first.result.current.open(null));
  act(() => first.result.current.edit({ html: 'Offline' }));
  const id = readNoteDraft(key)?.requestId;
  expect(id).toEqual(expect.any(String));
  await act(async () => { await first.result.current.save(); });
  expect(readNoteDraft(key)?.html).toBe('Offline');
  // A different guest, or a different notebook, must never pick up this text.
  expect(editor([], noteDraftKey('other', 'lab')!).result.current.view).toBeNull();
  expect(editor([], noteDraftKey('guest', 'other')!).result.current.view).toBeNull();
  const restored = editor();
  expect(restored.result.current.view?.html).toBe('Offline');
  expect(restored.result.current.error).toMatch(/Recovered/);
  expect(actions.create).toHaveBeenCalledTimes(1);
  await act(async () => { await restored.result.current.save(); });
  expect(actions.create).toHaveBeenLastCalledWith('New Note', 'Offline', id);
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('checks for edits or deletion during the outage before any retry, even across another reload', async () => {
  storeNoteDraft(key, local);
  const changed = { ...note, content: 'Changed', updated_at: '2026-11-02T00:00:00Z' };
  const restored = editor([changed]);
  expect(restored.result.current.view?.conflict?.current).toEqual(changed);
  act(() => restored.result.current.edit({ html: 'Further edits' }));
  const again = editor([changed]);
  expect(again.result.current.view?.html).toBe('Further edits');
  expect(await again.result.current.save()).toBe(false);
  const removed = editor([]);
  expect(removed.result.current.view?.conflict?.current).toBeNull();
  expect(await removed.result.current.save()).toBe(false);
  expect(actions.update).not.toHaveBeenCalled();
  expect(actions.create).not.toHaveBeenCalled();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  act(() => removed.result.current.discardDraft());
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('recognizes the last write during page hide and keeps subsequent text against the new revision', async () => {
  const saved = { ...note, content: local.html, updated_at: '2026-11-02T00:00:00Z' };
  storeNoteDraft(key, local);
  expect(editor([saved]).result.current.view).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
  storeNoteDraft(key, { ...local, html: 'Final', attempted: { title: local.title, html: local.html } });
  const restored = editor([saved]);
  expect(restored.result.current.view?.conflict).toBeUndefined();
  await act(async () => { await restored.result.current.save(); });
  expect(actions.update).toHaveBeenCalledExactlyOnceWith(note.id, 'Plan', 'Final', saved.updated_at);
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('matches a page-hide create by request id, even if a different note is identical', () => {
  const requestId = crypto.randomUUID();
  const copy = { title: 'Plan', html: '', requestId, attempted: { title: 'Plan', html: '' } };
  const other = { ...note, content: '' };
  const created = { ...other, id: 'created', request_id: requestId };
  storeNoteDraft(key, copy);
  expect(editor([other]).result.current.view?.recovered).toBe(true);
  expect(editor([other, created]).result.current.view).toBeNull();
  expect(readNoteDraft(key)).toBeNull();
  storeNoteDraft(key, copy);
  const revised = { ...created, content: 'A peer already updated this note' };
  expect(editor([other, revised]).result.current.view?.conflict?.current).toEqual(revised);
  expect(actions.create).not.toHaveBeenCalled();
  expect(actions.update).not.toHaveBeenCalled();
});

it('backs up only the local change and drops it on workspace handoff without writing to another session', async () => {
  const { result, unmount } = editor();
  await act(() => result.current.open(note));
  act(() => result.current.edit({ html: 'Unsent edit' }));
  expect(sessionStorage.getItem(key)).not.toContain('Previous content');
  expect(result.current.takeUnsavedNote()).toEqual({ title: 'Plan', html: 'Unsent edit' });
  unmount();
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(actions.update).not.toHaveBeenCalled();
});

it('keeps an editable draft in memory when storage is full and removes stale recovery data', async () => {
  const { result } = editor();
  await act(() => result.current.open(note));
  act(() => result.current.edit({ html: 'First' }));
  expect(readNoteDraft(key)?.html).toBe('First');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  act(() => result.current.edit({ html: 'Later' }));
  expect(readNoteDraft(key)).toBeNull();
  expect(result.current.view?.storageFailed).toBe(true);
  expect(result.current.view?.html).toBe('Later');
  await act(async () => { await result.current.save(); });
  expect(actions.update).toHaveBeenCalledExactlyOnceWith(note.id, 'Plan', 'Later', note.updated_at);
});

it('ignores malformed storage and clears only the requested notebook on deletion', () => {
  for (const value of ['{', '{"html":23}', '{"title":"x","html":"x","noteId":"n"}']) {
    sessionStorage.setItem(key, value);
    expect(readNoteDraft(key)).toBeNull();
  }
  const other = noteDraftKey('guest', 'lab2')!;
  const foreign = noteDraftKey('other', 'lab')!;
  for (const k of [key, other, foreign]) storeNoteDraft(k, local);
  sessionStorage.setItem('notebookspace_draft_lab_chat', 'Unsent question');
  sessionStorage.setItem('notebookspace_draft_lab2_chat', 'Another question');
  clearNotebookDrafts('guest', 'lab');
  expect(readNoteDraft(key)).toBeNull();
  expect(sessionStorage.getItem('notebookspace_draft_lab_chat')).toBeNull();
  expect(sessionStorage.getItem('notebookspace_draft_lab2_chat')).toBe('Another question');
  expect(readNoteDraft(other)).toEqual(local);
  clearNotebookDrafts('guest');
  expect(readNoteDraft(other)).toBeNull();
  expect(readNoteDraft(foreign)).toEqual(local);
});
