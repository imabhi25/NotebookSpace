import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { DashboardView } from './components/DashboardView';

const noop = async () => {};
const subject = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, user_id: 'u', name, course_code: null, description: null, is_archived: false,
  settings: { response_length: 'default', response_style: 'general' },
  created_at: '2026-10-01T10:00:00Z', updated_at: '2026-10-12T10:00:00Z', source_count: 3, ...extra,
}) as any;
const subjects = [
  subject('a', 'Algorithms', { course_code: 'EECS 3101' }),
  subject('b', 'Operating Systems', { source_count: 1 }),
  subject('c', 'Old Course', { is_archived: true }),
];
const props = {
  subjects, loading: false, onOpenSubject: () => {}, onCreateSubject: noop, onUpdateSubject: noop,
  onArchiveSubject: noop, onRestoreSubject: noop, onDeleteSubject: noop,
};

describe('Notebook launcher grid', () => {
  it('ignores surrounding whitespace in a pasted search term', () => {
    render(<DashboardView {...props} />);
    fireEvent.change(screen.getByPlaceholderText('Search notebooks…'), { target: { value: '  EECS 3101  ' } });
    expect(screen.getByTestId('subject-card-a')).toBeVisible();
    expect(screen.queryByTestId('subject-card-b')).toBeNull();
  });

  it('lets an editor remove a course code and description without first changing the name', async () => {
    const save = vi.fn(noop);
    render(<DashboardView {...props} subjects={[{ ...subjects[0], description: 'Previous term' }]} onUpdateSubject={save} />);
    fireEvent.click(screen.getByRole('button', { name: 'Options for Algorithms' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText(/Course code/), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: ' ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(screen.queryByText('Edit notebook')).toBeNull());
    expect(save).toHaveBeenCalledWith('a', { name: 'Algorithms', course_code: '', description: '' });
  });

  it('keeps focus inside the edit and delete confirmations and labels both dialogs', () => {
    render(<DashboardView {...props} />);
    for (const label of ['Rename', 'Delete…']) {
      const menu = screen.getByRole('button', { name: 'Options for Algorithms' });
      menu.focus();
      fireEvent.click(menu);
      fireEvent.click(screen.getByRole('menuitem', { name: label }));
      const modal = screen.getByRole('dialog', { name: label === 'Rename' ? 'Edit notebook' : 'Delete notebook?' });
      expect(modal.contains(document.activeElement)).toBe(true);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(menu).toHaveFocus();
    }
  });

  it.each(['Archive', 'Restore'])('shows a failed %s and lets the user retry', async (action) => {
    const change = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    const open = () => fireEvent.click(screen.getByRole('button', {
      name: action === 'Archive' ? 'Options for Algorithms' : 'Options for Old Course',
    }));
    render(<DashboardView {...props} onArchiveSubject={change} onRestoreSubject={change} />);
    open();
    fireEvent.click(screen.getByRole('menuitem', { name: action }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/offline/);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(change).toHaveBeenCalledTimes(2);
  });

  it('shows every notebook as a card with its tag and meta line, and opens one on click', () => {
    const onOpenSubject = vi.fn();
    render(<DashboardView {...props} onOpenSubject={onOpenSubject} />);

    expect(screen.getByRole('heading', { name: 'My notebooks' })).toBeInTheDocument();
    const card = screen.getByTestId('subject-card-a');
    expect(within(card).getByText('EECS 3101')).toBeInTheDocument();
    expect(within(card).getByText('3 sources · Updated Oct 12')).toBeInTheDocument();
    expect(within(card).getByText(/^Open/)).toBeInTheDocument();
    expect(within(screen.getByTestId('subject-card-b')).getByText('1 source · Updated Oct 12')).toBeInTheDocument();
    expect(screen.queryByText(/Engine/i)).toBeNull();
    expect(document.querySelector('.library-nav')).toBeNull();
    expect(screen.getByText('Upload PDFs, slides, or notes')).toBeInTheDocument();
    expect(screen.queryByText(/Select a notebook/)).toBeNull();

    fireEvent.click(card);
    expect(onOpenSubject).toHaveBeenCalledWith('a');
  });

  it('filters with All, Active and Archived', () => {
    render(<DashboardView {...props} />);
    expect(screen.getByTestId('subject-card-c')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Active' }));
    expect(screen.queryByTestId('subject-card-c')).toBeNull();
    expect(screen.getByTestId('subject-card-a')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Archived' }));
    expect(screen.getByTestId('subject-card-c')).toBeInTheDocument();
    expect(screen.queryByTestId('subject-card-a')).toBeNull();
  });

  it('gives the same notebook the same mark tone every time', () => {
    const { unmount } = render(<DashboardView {...props} />);
    const tone = screen.getByTestId('subject-card-a').querySelector('.notebook-card-mark')!.className;
    unmount();
    render(<DashboardView {...props} />);
    expect(screen.getByTestId('subject-card-a').querySelector('.notebook-card-mark')!.className).toBe(tone);
    expect(tone).toMatch(/tone-[1-6]/);
  });

  it('opens the card menu without opening the notebook, and archives from it', () => {
    const onOpenSubject = vi.fn();
    const onArchiveSubject = vi.fn(noop);
    render(<DashboardView {...props} onOpenSubject={onOpenSubject} onArchiveSubject={onArchiveSubject} />);

    fireEvent.click(screen.getByRole('button', { name: 'Options for Algorithms' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));
    expect(onArchiveSubject).toHaveBeenCalledWith('a');
    expect(onOpenSubject).not.toHaveBeenCalled();
  });

  it('confirms a sample upgrade and never deletes the existing notebook from the client', async () => {
    const sample = subject('demo', 'CS 401: Systems Programming (Sample)', { course_code: 'CS 401', source_count: 1 });
    const replace = vi.fn(noop);
    const remove = vi.fn(noop);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      render(<DashboardView {...props} subjects={[sample]} onDeleteSubject={remove} onCreateSampleSubject={replace} />);
      const upgrade = screen.getByTestId('update-sample-demo');
      fireEvent.click(upgrade);
      expect(replace).not.toHaveBeenCalled();
      fireEvent.click(upgrade);
      await waitFor(() => expect(upgrade).toBeEnabled());
      expect(replace).toHaveBeenCalledWith('demo');
      expect(remove).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });

  it('shows the sample card and a new-notebook card in the normal grid when there are no notebooks', () => {
    const onCreateSampleSubject = vi.fn(async () => {});
    render(<DashboardView {...props} subjects={[]} onCreateSampleSubject={onCreateSampleSubject} />);
    expect(screen.queryByTestId('dashboard-empty-state')).not.toBeInTheDocument();
    expect(screen.getByText('CS 401: Systems Programming (Sample)')).toBeInTheDocument();
    expect(screen.getByText('Create another notebook')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('create-sample-notebook-btn'));
    expect(onCreateSampleSubject).toHaveBeenCalled();
  });
});
