import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { lazyView } from './lazyView';

function Editor({ name }: { name: string }) {
  return <label>{name}<input /></label>;
}

it('keeps a newly loaded editor mounted when a parent receives fresh data', async () => {
  const load = vi.fn(async () => Editor);
  const View = lazyView(load, <p>Loading</p>);
  const { rerender } = render(<View name="Draft" />);
  const field = await screen.findByLabelText('Draft');
  field.focus();
  fireEvent.change(field, { target: { value: 'Keep this draft' } });
  rerender(<View name="Updated" />);
  expect(screen.getByLabelText('Updated')).toHaveValue('Keep this draft');
  expect(screen.getByLabelText('Updated')).toHaveFocus();
  expect(load).toHaveBeenCalledTimes(1);
});

it('can load on demand after an idle preload failed', async () => {
  const load = vi.fn(async () => Editor).mockRejectedValueOnce(new Error('offline'));
  const View = lazyView(load);
  await expect(View.preload()).rejects.toThrow('offline');
  await expect(View.preload()).resolves.toBeUndefined();
  render(<View name="Draft" />);
  expect(screen.getByLabelText('Draft')).toBeVisible();
  expect(load).toHaveBeenCalledTimes(2);
});

it('uses the latest props and permits a retry after a failed first load', async () => {
  const load = vi.fn(async () => Editor).mockRejectedValueOnce(new Error('offline'));
  const View = lazyView(load);
  const { rerender } = render(<View name="Draft" />);
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not load/i);
  rerender(<View name="Latest" />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(screen.getByLabelText('Latest')).toBeVisible();
  expect(load).toHaveBeenCalledTimes(2);
});

it('allows a failed dialog to close without dismissing its workspace', async () => {
  const View = lazyView<{ onClose: () => void; isOpen: boolean }>(async () => { throw new Error('offline'); });
  const onClose = vi.fn();
  const { rerender } = render(<View isOpen onClose={onClose} />);
  await screen.findByRole('dialog');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
  rerender(<View isOpen={false} onClose={onClose} />);
  expect(screen.queryByRole('alert')).toBeNull();
});
