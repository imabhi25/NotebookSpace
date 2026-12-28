import { expect, it } from 'vitest';
import { notebookMarkdown } from './exportNotes';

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
