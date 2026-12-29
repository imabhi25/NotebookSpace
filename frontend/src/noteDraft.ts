import type { Note } from './types';

export type NoteSource = Pick<Note, 'is_saved_answer' | 'citations'>;
export type NoteSnapshot = { title: string; html: string };

// Only the open, unsaved edit belongs here. Never persist a workspace token,
// the server's original note body, or a notebook's list of saved notes.
export interface NoteDraft extends NoteSnapshot {
  noteId?: string;
  updatedAt?: string;
  requestId?: string;
  attempted?: NoteSnapshot;
  source?: NoteSource;
  conflicted?: boolean;
}

const prefix = 'notebookspace_note_v1:';
export function noteDraftKey(userId: string | undefined, subjectId: string) {
  return userId ? `${prefix}${userId}:${subjectId}` : null;
}

export function readNoteDraft(key: string | null): NoteDraft | null {
  if (!key) return null;
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (typeof value?.title !== 'string' || typeof value?.html !== 'string') return null;
    if (value.noteId !== undefined && (typeof value.noteId !== 'string' || !value.noteId
      || typeof value.updatedAt !== 'string')) return null;
    if (value.requestId !== undefined && (typeof value.requestId !== 'string'
      || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value.requestId))) return null;
    if (value.attempted && (typeof value.attempted.title !== 'string'
      || typeof value.attempted.html !== 'string')) return null;
    if (value.source && !Array.isArray(value.source.citations)) return null;
    return value;
  } catch {
    return null;
  }
}

export function storeNoteDraft(key: string | null, value: NoteDraft | null): boolean {
  if (!key) return false;
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    // A quota failure must not resurrect an older edit on the next reload.
    try { sessionStorage.removeItem(key); } catch { /* Storage blocked. */ }
    return false;
  }
}

/** Forget only this workspace's tab-local drafts on reset or notebook deletion. */
export function clearNotebookDrafts(userId?: string, subjectId?: string) {
  if (!userId) return;
  const notePrefix = `${prefix}${userId}:`;
  const chatPrefix = 'notebookspace_draft_' + (subjectId ? subjectId + '_' : '');
  try {
    for (const key of Object.keys(sessionStorage)) {
      if ((subjectId ? key === notePrefix + subjectId : key.startsWith(notePrefix))
        || key.startsWith(chatPrefix)) sessionStorage.removeItem(key);
    }
  } catch { /* Keep notebook actions available when storage is blocked. */ }
}
