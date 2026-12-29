import { useEffect, useRef, useState } from 'react';
import { ApiError, NoteConflict } from './api';
import { looksLikeHtml, sanitizeNoteHtml, toEditorHtml } from './noteHtml';
import { exceedsCharacterLimit } from './characterLimit';
import { newRequestId } from './requestId';
import { readNoteDraft, storeNoteDraft, type NoteSnapshot, type NoteSource } from './noteDraft';
import type { Note } from './types';

type SaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'deleting';
interface Draft extends NoteSnapshot {
  session: number;
  requestId?: string;
  note: Note | null;
  saved: NoteSnapshot;
  attempted?: NoteSnapshot & { version: number };
  copySource?: NoteSource;
  conflict?: NoteConflict;
  recovered?: boolean;
  storageFailed?: boolean;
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

function snapshot(d: NoteSnapshot & { version: number }) {
  const title = d.title.trim() || 'New Note';
  const body = sanitizeNoteHtml(d.html).trim();
  // Keep escaped plain text distinguishable from legacy Markdown on reopen.
  const html = !looksLikeHtml(body) && body.includes('&') ? `<p>${body}</p>` : body;
  return { title, html, version: d.version };
}

function restoredDraft(key: string | null, notes: Note[]): Draft | null {
  const backup = readNoteDraft(key);
  if (!backup) return null;
  const note = notes.find(n => backup.noteId ? n.id === backup.noteId
    : backup.requestId && n.request_id === backup.requestId) ?? null;
  const title = backup.title;
  const html = sanitizeNoteHtml(backup.html);
  const local = snapshot({ title, html, version: 0 });
  const saved = { title: note?.title ?? 'New Note', html: toEditorHtml(note?.content ?? '').trim() };
  // The keepalive write sent on page hide may have succeeded after all.
  if (note && local.title === note.title && (local.html === note.content || local.html === saved.html)) return null;
  const acknowledged = note && backup.attempted?.title === note.title && backup.attempted.html === note.content;
  const changed = backup.noteId ? !note || (note.updated_at !== backup.updatedAt && !acknowledged)
    : note && !acknowledged;
  const conflict = backup.conflicted || changed ? new NoteConflict(note) : undefined;
  const attempted = backup.attempted && !acknowledged && !conflict
    ? snapshot({ ...backup.attempted, version: -1 }) : undefined;
  return {
    title, html, note, saved, requestId: backup.requestId, attempted, conflict, copySource: backup.source,
    session: 1, version: 0, dirty: true, pending: null, status: 'error', recovered: true,
  };
}

// One writer per editor. New keystrokes replace the queued snapshot while a write
// is in flight. A close waits for the last edit to reach the same note.
export function useNoteEditor(actions: NoteActions, key: string | null, notes: Note[]) {
  // The workspace is keyed by notebook. Recover once, after its notes load.
  const [view, setView] = useState<Draft | null>(() => restoredDraft(key, notes));
  const draft = useRef<Draft | null>(view && { ...view });
  const [error, setError] = useState(view?.conflict?.message ?? (view ? 'Recovered an unsaved draft from this tab.' : ''));
  const timer = useRef<number>();
  const session = useRef(view?.session ?? 0);
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const backup = (d: Draft) => {
    if (draft.current !== d || !key) return;
    const source = d.copySource ?? d.note;
    d.storageFailed = !storeNoteDraft(key, d.dirty ? {
      noteId: d.note?.id, updatedAt: d.note?.updated_at, requestId: d.requestId,
      title: d.title, html: d.html, attempted: d.attempted, conflicted: !!d.conflict,
      source: source && (source.is_saved_answer || source.citations.length)
        ? { is_saved_answer: source.is_saved_answer, citations: source.citations } : undefined,
    } : null);
  };

  const publish = (d: Draft, status: SaveStatus) => {
    d.status = status;
    backup(d);
    if (draft.current === d) setView({ ...d });
  };

  const showConflict = (d: Draft, conflict: NoteConflict) => {
    d.conflict = conflict;
    if (!d.note && conflict.current) d.note = conflict.current;
    d.attempted = undefined;
    setError(conflict.message);
    publish(d, 'error');
  };

  function save(d = draft.current): Promise<boolean> {
    if (!d) return Promise.resolve(true);
    if (d.status === 'deleting' || d.conflict) return Promise.resolve(false);
    if (d.pending) return d.pending;
    if (!d.dirty) return Promise.resolve(true);
    d.recovered = false;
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
            backup(d);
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
          }
          d.attempted = undefined;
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
    d.recovered = false;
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
    storeNoteDraft(key, null);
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

  const discardDraft = () => {
    const d = draft.current;
    if (!d || d.status !== 'error' || d.pending) return;
    if (d.dirty && !window.confirm('Discard your unsaved edits in this tab?')) return;
    const current = d.conflict ? d.conflict.current : d.note;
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
    storeNoteDraft(key, null);
    return d?.dirty && d.status !== 'deleting' ? { title: d.title, html: d.html } : null;
  };

  useEffect(() => {
    if (!draft.current) storeNoteDraft(key, null);
    const warn = (event: BeforeUnloadEvent) => {
      if (!draft.current?.dirty) return;
      event.preventDefault();
      event.returnValue = true;
    };
    const saveWhenHidden = () => {
      if (document.hidden && !draft.current?.recovered) void save();
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('visibilitychange', saveWhenHidden);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('visibilitychange', saveWhenHidden);
      window.clearTimeout(timer.current);
      // Browser history navigation can unmount the workspace without a button click.
      if (draft.current?.dirty && !draft.current.recovered) void save();
    };
  }, []);

  return { view, error, open, edit, finish, save, saveCopy, discardDraft, remove, takeUnsavedNote };
}
