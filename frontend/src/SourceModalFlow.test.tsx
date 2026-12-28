import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { SourceModal } from './components/SourceModal';

const noop = async () => {};
const files = () => [
  new File(['a'], 'a.pdf', { type: 'application/pdf' }),
  new File(['b'], 'b.md', { type: 'text/markdown' }),
];

describe('SourceModal upload flow', () => {
  it('opens the file picker from the keyboard', () => {
    const { container } = render(<SourceModal isOpen onClose={noop} onUploadFiles={noop} onPasteText={noop} onAddUrl={noop} />);
    const picker = vi.spyOn(container.querySelector<HTMLInputElement>('input[type=file]')!, 'click');
    const drop = screen.getByRole('button', { name: /drop files here/i });
    fireEvent.keyDown(drop, { key: 'Enter' });
    fireEvent.keyDown(drop, { key: ' ' });
    expect(picker).toHaveBeenCalledTimes(2);
  });

  it('does not discard a new paste when the previous upload timer fires', async () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      render(<SourceModal isOpen onClose={onClose} onUploadFiles={noop} onPasteText={noop} onAddUrl={noop} initialFiles={[files()[0]]} />);
      await act(async () => { fireEvent.click(screen.getByTestId('submit-add-source-btn')); });
      fireEvent.click(screen.getByRole('button', { name: 'Paste Text' }));
      fireEvent.change(screen.getByLabelText(/Text Content/), { target: { value: 'Second source' } });
      act(() => { vi.advanceTimersByTime(800); });
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByLabelText(/Text Content/)).toHaveValue('Second source');
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates a reopened dialog from an earlier upload and its close timer', async () => {
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      let release!: () => void;
      const upload = vi.fn(() => new Promise<void>((done) => { release = done; }));
      const props = { onClose, onUploadFiles: upload, onPasteText: noop, onAddUrl: noop };
      const { rerender } = render(<SourceModal isOpen {...props} initialFiles={[files()[0]]} />);
      fireEvent.click(screen.getByTestId('submit-add-source-btn'));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      rerender(<SourceModal isOpen={false} {...props} />);
      rerender(<SourceModal isOpen {...props} initialTab="paste" />);
      expect(screen.getByLabelText(/Text Content/)).toBeEnabled();
      await act(async () => { release(); });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('submit-add-source-btn')).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes a queued file and pluralises the button', () => {
    render(<SourceModal isOpen onClose={() => {}} onUploadFiles={noop} onPasteText={noop} onAddUrl={noop} initialFiles={files()} />);
    expect(screen.getByRole('button', { name: 'Add 2 Sources' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove file' })[0]);
    expect(screen.getByRole('button', { name: 'Add Source' })).toBeTruthy();
    expect(screen.queryByText('a.pdf')).toBeNull();
  });

  it('shows plain loading copy, then auto-closes when every file is added', async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    let release: () => void = () => {};
    const upload = vi.fn(() => new Promise<void>((r) => { release = r; }));
    render(<SourceModal isOpen onClose={onClose} onUploadFiles={upload} onPasteText={noop} onAddUrl={noop} initialFiles={[files()[0]]} />);
    fireEvent.click(screen.getByTestId('submit-add-source-btn'));
    expect(screen.getByTestId('submit-add-source-btn').textContent).toBe('Adding sources...');
    await act(async () => { release(); });
    expect(screen.getByText('✓ Added')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(700); });
    expect(onClose).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('stays open with Done and Add more when a file fails', async () => {
    const onClose = vi.fn();
    render(<SourceModal isOpen onClose={onClose} onUploadFiles={async () => { throw new Error('Bad file'); }} onPasteText={noop} onAddUrl={noop} initialFiles={[files()[0]]} />);
    fireEvent.click(screen.getByTestId('submit-add-source-btn'));
    await screen.findByText('✕ Failed');
    expect(screen.getByRole('button', { name: 'Add more' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });
});
