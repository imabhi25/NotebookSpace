import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import type { Citation } from './types';

const syllabus: Citation = { file: 'syllabus.pdf', page: 2, source_id: 's' };
const week4: Citation = { file: 'Week 4 update', page: 1, source_id: 'w' };
const names = () => screen.queryAllByTestId('inline-citation').map((c) => c.textContent);

describe('Inline citations', () => {
  it('opens the validated citation behind a marker', () => {
    const onSelect = vi.fn();
    const { container } = render(<MarkdownRenderer content="Worth 25 percent [syllabus.pdf p.2]." citations={[syllabus]} onSelectCitation={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Citation: syllabus.pdf page 2' }));
    expect(onSelect).toHaveBeenCalledWith(syllabus);
    expect(container.textContent).toBe('Worth 25 percent syllabus.pdfp.2.');
  });

  it('never shows an unvalidated page or source', () => {
    const { container } = render(<MarkdownRenderer content="A [syllabus.pdf p.2, 9] and B [made_up.pdf p.1]." citations={[syllabus]} onSelectCitation={vi.fn()} />);
    expect(names()).toEqual(['syllabus.pdfp.2']);
    expect(container.textContent).not.toContain('made_up');
  });

  it('matches a file name to a citation saved under its title', () => {
    render(<MarkdownRenderer content="Now 5 percent [week4.md p.1]." citations={[week4]} onSelectCitation={vi.fn()} citationAliases={() => ['week4.md']} />);
    expect(names()).toEqual(['Week 4 updatep.1']);
  });

  it('keeps bold text and math intact around a marker', () => {
    const { container } = render(<MarkdownRenderer content={'**Late [syllabus.pdf p.2] penalty** is $x^2$ [syllabus.pdf p.2].'} citations={[syllabus]} onSelectCitation={vi.fn()} />);
    expect(container.querySelector('strong')?.textContent).toBe('Late syllabus.pdfp.2 penalty');
    expect(container.querySelectorAll('.math-inline')).toHaveLength(1);
    expect(names()).toHaveLength(2);
  });

  it('lists citations after an answer that has no usable markers', () => {
    render(<MarkdownRenderer content="Two sources [syllabus.pdf p.2; week4.md p.1]." citations={[syllabus, week4]} onSelectCitation={vi.fn()} />);
    expect(screen.getByTestId('unplaced-citations')).toBeInTheDocument();
    expect(names()).toHaveLength(2);
  });

  it('shows a removed source without offering to open it', () => {
    render(<MarkdownRenderer content="Old [syllabus.pdf p.2]." citations={[syllabus]} onSelectCitation={vi.fn()} citationState={() => 'removed'} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByTestId('inline-citation')).toHaveTextContent('source no longer available');
  });

  it('marks only the open citation as active', () => {
    const other = { ...syllabus, source_id: 'copy' };
    render(<MarkdownRenderer content="A [syllabus.pdf p.2]." citations={[syllabus, other]} onSelectCitation={vi.fn()} isThisMessageSelected selectedCitation={syllabus} />);
    expect(screen.getAllByTestId('inline-citation').map((c) => c.classList.contains('active'))).toEqual([true, false]);
  });
});
