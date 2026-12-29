import { expect, it } from 'vitest';
import { notebookMarkdown } from './exportNotes';
import { NoteConflict } from './api';

it('includes both the newer note and the local draft when edits conflict', () => {
  const note = { id: 'one', subject_id: 'sub', user_id: 'guest', title: 'Plan', content: 'First tab',
    is_saved_answer: false, citations: [], created_at: '', updated_at: '2026-10-02T00:00:00Z' };
  const draft = { note, dirty: true, title: 'Plan', html: '<p>Second tab</p>', conflict: new NoteConflict(note) };
  const text = notebookMarkdown('Study', [note], [], draft);
  expect(text).toContain('### Plan (local draft)\n\nSecond tab');
  expect(text).toContain('### Plan\n\nFirst tab');
  expect(notebookMarkdown('Study', [], [], { ...draft, conflict: new NoteConflict(null) }))
    .toContain('### Plan (local draft)\n\nSecond tab');
});

it('includes a new unsaved note and preserves study formatting in Markdown', () => {
  const html = '<h2>Overview</h2><p><b>Alpha</b> &amp; <em>Beta</em></p>'
    + '<ol><li>Read</li><li>Review</li></ol><blockquote>Practice</blockquote>'
    + '<p><a href="https://example.org/notes">Source</a></p>';
  const result = notebookMarkdown('Notebook', [], [], { note: null, dirty: true, title: 'Draft', html });
  expect(result).toContain('### Draft\n\n## Overview\n\n**Alpha** & *Beta*');
  expect(result).toContain('1. Read\n2. Review\n\n> Practice');
  expect(result).toContain('[Source](<https://example.org/notes>)');
});

it('keeps title-only drafts but omits untouched blank editors', () => {
  const draft = { note: null, dirty: true, title: 'Outline', html: '' };
  expect(notebookMarkdown('Lab', [], [], draft)).toContain('### Outline');
  expect(notebookMarkdown('Lab', [], [], { ...draft, title: 'New Note' })).toBe('# Lab\n');
});
