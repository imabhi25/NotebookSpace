import { useEffect, useRef, useState } from 'react';
import { ApiError, NoteConflict } from './api';
import { looksLikeHtml, sanitizeNoteHtml, toEditorHtml } from './noteHtml';
import { exceedsCharacterLimit } from './characterLimit';
import { newRequestId } from './requestId';
import type { Note } from './types';

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'deleting';
type NoteSource = Pick<Note, 'is_saved_answer' | 'citations'>;
type Snapshot = { title: string; html: string };
interface Draft {
  session: number;
  requestId?: string;
  note: Note | null;
  title: string;
  html: string;
  saved: Snapshot;
  attempted?: Snapshot & { version: number };
  copySource?: NoteSource;
  conflict?: NoteConflict;
  version: number;
  dirty: boolean;
  pending: Promise<boolean> | null;
  status: SaveStatus;
}

export type NoteActions = {
  create: (title: string, content: string, requestId?: string, source?: NoteSource) => Promise<Note | void>;
  update: (id: string, title: string, content: string, expectedUpdatedAt: string) => Promise<Note | void>;
  remove: (id: string, expectedUpdatedAt: string) => Promise<void>;
};

function snapshot(d: Draft) {
  const title = d.title.trim() || 'New Note';
  const body = sanitizeNoteHtml(d.html).trim();
  // Keep escaped plain text distinguishable from legacy Markdown on reopen.
  const html = !looksLikeHtml(body) && body.includes('&') ? `<p>${body}</p>` : body;
  return { title, html, version: d.version };
}

// One writer per editor. New keystrokes replace the queued snapshot while a write
// is in flight. A close waits for the last edit to reach the same note.
export function useNoteEditor(actions: NoteActions) {
  const draft = useRef<Draft | null>(null);
  const [view, setView] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const timer = useRef<number>();
  const session = useRef(0);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const publish = (d: Draft, status: SaveStatus) => {
    d.status = status;
    if (draft.current === d) setView({ ...d });
  };

  const showConflict = (d: Draft, conflict: NoteConflict) => {
    d.conflict = conflict;
    d.attempted = undefined;
    setError(conflict.message);
    publish(d, 'error');
  };

  function save(d = draft.current): Promise<boolean> {
    if (!d) return Promise.resolve(true);
    if (d.status === 'deleting' || d.conflict) return Promise.resolve(false);
    if (d.pending) return d.pending;
    if (!d.dirty) return Promise.resolve(true);
    window.clearTimeout(timer.current);
    setError('');
    publish(d, 'saving');
    const write = async () => {
      try {
        while (draft.current === d && d.dirty && d.status !== 'deleting') {
          // After a lost response, acknowledge the exact write that may have
          // committed before sending the next edit with its new revision.
          const { title, html, version } = d.attempted ?? snapshot(d);
          if (exceedsCharacterLimit(html, 100000)) {
            setError('This note is too long to save. Shorten it and try again.');
            publish(d, 'error');
            return false;
          }
          if (title !== d.saved.title || html !== d.saved.html) {
            d.attempted = { title, html, version };
            if (d.note) {
              const updated = await actionsRef.current.update(d.note.id, title, html, d.note.updated_at);
              if (updated) d.note = updated;
            } else if (html || title !== 'New Note') {
              const note = d.copySource
                ? await actionsRef.current.create(title, html, d.requestId, d.copySource)
                : await actionsRef.current.create(title, html, d.requestId);
              if (note) d.note = note;
            }
            d.saved = { title, html };
            d.attempted = undefined;
          }
          d.dirty = d.version !== version;
        }
        if (d.status === 'deleting') return false;
        publish(d, d.note || d.saved.html || d.saved.title !== 'New Note' ? 'saved' : 'idle');
        return true;
      } catch (error) {
        if (error instanceof NoteConflict) {
          showConflict(d, error);
        } else if (d.status !== 'deleting') {
          // A rejected payload never committed. Allow correcting the draft.
          if (error instanceof ApiError && error.status < 500) d.attempted = undefined;
          setError('Your changes could not be saved.');
          publish(d, 'error');
        }
        return false;
      } finally {
        window.clearTimeout(timer.current);
        d.pending = null;
      }
    };
    // Start on the next microtask so even an unchanged draft clears pending.
    d.pending = Promise.resolve().then(write);
    return d.pending;
  }

  const edit = (change: { title: string } | { html: string }) => {
    const d = draft.current;
    if (!d || d.status === 'deleting') return;
    Object.assign(d, change);
    d.version++;
    d.dirty = true;
    if (d.conflict) {
      publish(d, 'error');
      return;
    }
    setError('');
    publish(d, 'saving');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { void save(d); }, 500);
  };

  const close = (d: Draft) => {
    if (draft.current !== d) return;
    window.clearTimeout(timer.current);
    draft.current = null;
    setError('');
    setView(null);
  };

  const finish = async (after?: () => void) => {
    const d = draft.current;
    if (d) {
      if (!await save(d) || draft.current !== d || d.dirty || d.status === 'deleting') return;
      close(d);
    }
    after?.();
  };

  const start = (note: Note | null) => {
    const title = note?.title ?? 'New Note';
    const html = toEditorHtml(note?.content ?? '');
    const d: Draft = {
      requestId: note ? undefined : newRequestId(),
      session: ++session.current, title, html, note, saved: { title, html: html.trim() }, version: 0,
      dirty: false, pending: null, status: note ? 'saved' : 'idle',
    };
    draft.current = d;
    publish(d, d.status);
  };

  const open = (note: Note | null) => finish(() => start(note));

  const saveCopy = () => {
    const d = draft.current;
    if (!d?.conflict || d.pending) return;
    const source = d.note ?? d.conflict.current;
    if (source?.is_saved_answer || source?.citations.length) {
      d.copySource = { is_saved_answer: source.is_saved_answer, citations: source.citations };
    }
    const suffix = ' (copy)';
    d.title = Array.from(d.title.trim() || 'New Note').slice(0, 200 - suffix.length).join('') + suffix;
    d.note = null;
    d.requestId = newRequestId();
    d.saved = { title: 'New Note', html: '' };
    d.conflict = undefined;
    d.dirty = true;
    void save(d);
  };

  const discardConflict = () => {
    const d = draft.current;
    if (!d?.conflict || d.pending) return;
    if (d.dirty && !window.confirm('Discard your unsaved edits in this tab?')) return;
    const current = d.conflict.current;
    close(d);
    if (current) start(current);
  };

  const remove = async () => {
    const d = draft.current;
    if (!d || d.conflict || d.status === 'deleting') return;
    window.clearTimeout(timer.current);
    publish(d, 'deleting');
    // A first autosave may still be obtaining the ID to delete.
    await d.pending;
    if (draft.current !== d || d.conflict) return;
    try {
      if (d.note) await actionsRef.current.remove(d.note.id, d.note.updated_at);
      close(d);
    } catch (error) {
      if (error instanceof NoteConflict) {
        showConflict(d, error);
        return;
      }
      setError('Could not delete this note. Please try again.');
      publish(d, 'error');
    }
  };

  // A different tab replaced our workspace. Detach before React unmounts:
  // the normal autosave and cleanup paths must not write to the new session.
  const takeUnsavedNote = () => {
    const d = draft.current;
    window.clearTimeout(timer.current);
    draft.current = null;
    return d?.dirty && d.status !== 'deleting' ? { title: d.title, html: d.html } : null;
  };

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!draft.current?.dirty) return;
      event.preventDefault();
      event.returnValue = true;
    };
    const saveWhenHidden = () => {
      if (document.hidden) void save();
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('visibilitychange', saveWhenHidden);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('visibilitychange', saveWhenHidden);
      window.clearTimeout(timer.current);
      // Browser history navigation can unmount the workspace without a button click.
      if (draft.current?.dirty) void save();
    };
  }, []);

  return { view, error, open, edit, finish, save, saveCopy, discardConflict, remove, takeUnsavedNote };
}
