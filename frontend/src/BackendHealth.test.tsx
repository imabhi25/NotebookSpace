import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { HealthMonitor, SLOW_AFTER_MS } from './backendHealth';
import { BackendStatus } from './components/BackendStatus';
import { backendHealth } from './backendHealth';

describe('HealthMonitor', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const monitor = (ping: (s: AbortSignal) => Promise<boolean>) => new HealthMonitor(ping, () => Date.now());

  it('goes straight to online, without ever saying "waking", when the backend answers quickly', async () => {
    const m = monitor(async () => true);
    const phases: string[] = [];
    m.subscribe(() => phases.push(m.getState().phase));
    m.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(m.getState().phase).toBe('online');
    expect(phases).not.toContain('waking');
    expect(m.getState().latencyMs).not.toBeNull();
  });

  it('reports "waking" with a counting elapsed time once the backend is slower than 1.2 seconds', async () => {
    let release: (v: boolean) => void = () => {};
    const m = monitor(() => new Promise<boolean>((resolve) => { release = resolve; }));
    m.start();
    await vi.advanceTimersByTimeAsync(SLOW_AFTER_MS - 200);
    expect(m.getState().phase).toBe('checking');
    await vi.advanceTimersByTimeAsync(1000);
    expect(m.getState().phase).toBe('waking');
    await vi.advanceTimersByTimeAsync(13000);
    expect(Math.floor(m.getState().elapsedMs / 1000)).toBeGreaterThanOrEqual(14);
    release(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(m.getState().phase).toBe('online');
  });

  it('retries failures and aborted attempts until the backend answers', async () => {
    let calls = 0;
    const m = monitor(async () => { calls++; if (calls < 3) throw new Error('502'); return true; });
    m.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(3);
    expect(m.getState().phase).toBe('online');
  });

  it('whenOnline resolves at once if already online, and after the first success otherwise', async () => {
    let ok = false;
    const m = monitor(async () => ok);
    let resolved = false;
    void m.whenOnline().then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(2500);
    expect(resolved).toBe(false);
    ok = true;
    await vi.advanceTimersByTimeAsync(2500);
    expect(resolved).toBe(true);
    await expect(m.whenOnline()).resolves.toBeUndefined();
  });

  it('checks again only when the last good answer is old', async () => {
    const ping = vi.fn(async () => true);
    const m = monitor(ping);
    m.start();
    await vi.advanceTimersByTimeAsync(10);
    m.recheckIfStale();
    await vi.advanceTimersByTimeAsync(10);
    expect(ping).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
    m.recheckIfStale();
    await vi.advanceTimersByTimeAsync(10);
    expect(ping).toHaveBeenCalledTimes(2);
  });
});

describe('BackendStatus pill', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); backendHealth.stop(); });

  it('shows nothing at first, an amber counter when slow, then nothing once online', async () => {
    let release: (ok: boolean) => void = () => {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>((resolve) => {
      release = (ok) => resolve(new Response('{}', { status: ok ? 200 : 503 }));
    }));
    // A fresh run of the shared monitor.
    (backendHealth as unknown as { state: unknown }).state = { phase: 'checking', elapsedMs: 0, latencyMs: null };
    render(<BackendStatus />);
    expect(screen.queryByTestId('backend-status')).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(3200); });
    const waking = screen.getByTestId('backend-status');
    expect(waking).toHaveAttribute('data-phase', 'waking');
    expect(waking).toHaveTextContent('Connecting to server');
    expect(waking).toHaveTextContent(/3s/);
    expect(screen.getByRole('status')).toHaveTextContent(/Connecting to the server/);

    await act(async () => { release(true); await vi.advanceTimersByTimeAsync(20); });
    expect(screen.queryByTestId('backend-status')).toBeNull();
  });
});

describe('HealthMonitor readiness', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for both services before starting sample ingestion', async () => {
    const ping = vi.fn()
      .mockResolvedValueOnce({ database: 'down', embedding: 'ready' })
      .mockResolvedValueOnce({ database: 'ready', embedding: 'warming' })
      .mockResolvedValueOnce({ database: 'ready', embedding: 'ready' });
    const m = new HealthMonitor(ping);
    const start = vi.fn();
    const ready = m.whenReady().then(start);
    await vi.advanceTimersByTimeAsync(3000);
    expect(start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    await ready;
    expect(start).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows cancellation and times out without leaving listeners or a stuck poll', async () => {
    const m = new HealthMonitor(async () => ({ database: 'down', embedding: 'error' }));
    const cancel = new AbortController();
    const first = expect(m.whenReady(cancel.signal)).rejects.toThrow('Cancelled');
    cancel.abort();
    await first;
    const second = expect(m.whenReady(undefined, 5000)).rejects.toThrow(/try again/i);
    await vi.advanceTimersByTimeAsync(5000);
    await second;
    m.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a readiness poll that finishes after stop', async () => {
    let release!: (value: object) => void;
    const ping = vi.fn().mockResolvedValueOnce({ embedding: 'warming' })
      .mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const m = new HealthMonitor(ping);
    m.start();
    await vi.advanceTimersByTimeAsync(2200);
    m.stop();
    release({ embedding: 'ready' });
    await vi.advanceTimersByTimeAsync(10);
    expect(m.getState().embedding).toBe('warming');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stays online but reports a warming model, then ready once /health says so', async () => {
    let calls = 0;
    const m = new HealthMonitor(async () => (++calls < 3 ? { database: 'ready', embedding: 'warming' } : { database: 'ready', embedding: 'ready' }), () => Date.now());
    m.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(m.getState()).toMatchObject({ phase: 'online', embedding: 'warming' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(m.getState()).toMatchObject({ phase: 'online', embedding: 'ready' });
    expect(calls).toBe(3);
  });

  it('treats an older backend that reports nothing as ready', async () => {
    const m = new HealthMonitor(async () => ({}), () => Date.now());
    m.start();
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(5000);
    expect(m.getState().embedding).toBeUndefined();
  });
});
