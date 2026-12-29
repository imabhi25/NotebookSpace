import { api, getToken } from './api';
import { looksLikeHtml, sanitizeNoteHtml } from './noteHtml';
import type { MessageItem, Note } from './types';

export function downloadFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Let the browser start reading the file before releasing its URL.
    window.setTimeout(URL.revokeObjectURL.bind(URL), 1000, url);
  }
}

function richTextMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(sanitizeNoteHtml(html), 'text/html');
  const render = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    const el = node as Element;
    const inner = Array.from(el.childNodes, render).join('');
    switch (el.tagName) {
      case 'P': return inner + '\n\n';
      case 'BR': return '  \n';
      case 'HR': return '\n\n---\n\n';
      case 'STRONG': return '**' + inner + '**';
      case 'EM': return '*' + inner + '*';
      case 'H1':
      case 'H2':
      case 'H3': return '#'.repeat(Number(el.tagName[1])) + ' ' + inner + '\n\n';
      case 'A': return el.hasAttribute('href') ? '[' + inner + '](<' + el.getAttribute('href') + '>)' : inner;
      case 'BLOCKQUOTE': return inner.trim().split('\n').map((line) => '> ' + line).join('\n') + '\n\n';
      case 'UL':
      case 'OL': return inner + '\n';
      case 'LI': {
        const list = el.parentElement;
        const number = list?.tagName === 'OL' ? Array.from(list.children).indexOf(el) + 1 : null;
        return (number ? number + '. ' : '- ') + inner.trim() + '\n';
      }
      case 'PRE': return '~~~\n' + el.textContent + '\n~~~\n\n';
      case 'CODE': return '`' + inner + '`';
      default: return inner;
    }
  };
  return render(doc.body).trim();
}

interface OpenNote {
  note: Note | null;
  title: string;
  html: string;
  dirty: boolean;
  conflict?: Error;
}

/** An offline export must include the local edit, even during a failed save. */
export function notebookMarkdown(
  name: string, notes: Note[], messages: MessageItem[], draft: OpenNote | null,
): string {
  const parts = ['# ' + name];
  const sections = notes.map((note) => {
    if (draft?.dirty && !draft.conflict && draft.note?.id === note.id) return draftSection(draft);
    const content = looksLikeHtml(note.content) ? richTextMarkdown(note.content) : note.content;
    return '### ' + (note.title || 'Untitled note') + '\n\n' + content;
  });
  if (draft?.conflict) {
    sections.unshift(draftSection({ ...draft, title: (draft.title.trim() || 'New Note') + ' (local draft)' }));
  } else if (draft?.dirty && !draft.note && (draft.html.trim() || (draft.title.trim() && draft.title.trim() !== 'New Note'))) {
    sections.unshift(draftSection(draft));
  }
  if (sections.length) parts.push('## Notes', ...sections);
  if (messages.length) parts.push('## Chat', ...messages.map((m) =>
    '**' + (m.role === 'user' ? 'You' : 'Assistant') + ':** ' + m.content));
  return parts.join('\n\n') + '\n';
}

function draftSection(draft: Pick<OpenNote, 'title' | 'html'>): string {
  return '### ' + (draft.title.trim() || 'New Note') + '\n\n' + richTextMarkdown(draft.html);
}

/** After a session switch only recover edits from this tab, never the saved notebook or chat. */
export function unsavedMarkdown(note: Pick<OpenNote, 'title' | 'html'> | null, question: string): string {
  const parts: string[] = [];
  if (note) parts.push(draftSection(note));
  if (question.trim()) parts.push('### Unsent question\n\n' + question);
  return parts.join('\n\n');
}

/** Downloads every notebook's notes as one JSON file. Rejects if any request fails. */
export async function exportAllNotes(): Promise<void> {
  const session = getToken();
  const subjects = await api.getSubjects(true);
  const notebooks = [];
  for (const s of subjects) {
    const notes = await api.getNotes(s.id);
    notebooks.push({
      name: s.name,
      course_code: s.course_code,
      description: s.description,
      is_archived: s.is_archived,
      notes: notes.map((n) => ({
        title: n.title,
        content: n.content,
        is_saved_answer: n.is_saved_answer,
        citations: n.citations,
        created_at: n.created_at,
        updated_at: n.updated_at,
      })),
    });
  }
  if (session !== getToken()) throw new Error('The workspace changed during export.');
  const blob = new Blob([JSON.stringify({ exported_at: new Date().toISOString(), notebooks }, null, 2)], { type: 'application/json' });
  downloadFile(blob, 'notebookspace-notes-' + new Date().toISOString().slice(0, 10) + '.json');
}
