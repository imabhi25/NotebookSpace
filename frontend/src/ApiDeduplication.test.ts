import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api, setToken, clearInFlightRequests, watchWorkspaceChange } from './api';
import { Subject, User } from './types';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('In-flight request deduplication', () => {
  beforeEach(() => {
    setToken('test-token');
    clearInFlightRequests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setToken(null);
    clearInFlightRequests();
  });

  it('shows a concise validation message without repeating the submitted data', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse(422, {
      detail: [{ loc: ['body', 'question'], msg: 'String should have at most 4000 characters', input: 'private question' }],
    }));
    await expect(api.getSubjects()).rejects.toMatchObject({
      status: 422, message: 'Question: String should have at most 4000 characters',
    });
  });

  it('bounds session writes but lets the composer control a generated answer', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(200, {}));
    const stamp = '2026-10-01T00:00:00.123456+00:00';
    await api.createConversation('subject');
    await api.renameConversation('subject', 'chat', 'Lecture', stamp);
    await api.deleteConversation('subject', 'chat', stamp);
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({ title: 'Lecture', expected_updated_at: stamp });
    expect(decodeURIComponent(String(fetch.mock.calls[2][0]))).toContain('expected_updated_at=' + stamp);
    const controller = new AbortController();
    await api.sendMessage('subject', 'chat', 'Question', [], controller.signal);
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [, options] of fetch.mock.calls.slice(0, 3)) expect(options?.signal).toBeTruthy();
    expect(fetch.mock.calls[3][1]?.signal).toBe(controller.signal);
  });

  it('only clears the reviewed rows and never treats an empty turn as a full clear', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(200, {}));
    await api.deleteMessages('subject', 'chat', []);
    expect(fetch).not.toHaveBeenCalled();
    await api.clearHistory('subject', 'chat', ['one', 'two']);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0];
    expect(String(url)).toMatch(/\/messages\/clear$/);
    expect(options?.method).toBe('POST');
    expect(options?.signal).toBeTruthy();
    expect(JSON.parse(String(options?.body))).toEqual({ expected_message_ids: ['one', 'two'] });
  });

  it('sends the reviewed source revision on every mutation and uses the safe file endpoint', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(200, {}));
    const stamp = '2026-10-01T00:00:00.123456+00:00';
    const file = new File(['New text'], 'week2.txt', { type: 'text/plain' });
    await api.renameSource('subject', 'item', 'Week 2', stamp);
    await api.retrySource('subject', 'item', stamp);
    await api.deleteSource('subject', 'item', stamp);
    await api.replaceSource('subject', 'item', file, stamp);
    const [rename, retry, remove, replace] = fetch.mock.calls;
    expect(JSON.parse(String(rename[1]?.body))).toEqual({ title: 'Week 2', expected_updated_at: stamp });
    for (const [url] of [retry, remove]) {
      expect(new URL(String(url)).searchParams.get('expected_updated_at')).toBe(stamp);
    }
    expect(String(replace[0])).toMatch(/\/sources\/item\/replace$/);
    expect(replace[1]?.method).toBe('PUT');
    const body = replace[1]?.body as FormData;
    expect(body.get('expected_updated_at')).toBe(stamp);
    expect(body.get('file')).toBe(file);
  });

  it('sends full-precision note revisions and bounds every autosave and delete', async () => {
    const stamp = '2026-10-01T00:00:00.123456+00:00';
    const current = { id: 'note', subject_id: 'subject', updated_at: stamp };
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(200, current))
      .mockResolvedValueOnce(jsonResponse(409, { current_note: current }))
      .mockResolvedValueOnce(jsonResponse(409, { current_note: current }));
    await api.createNote('subject', { title: 'Plan', content: 'Study' });
    await expect(api.updateNote('subject', 'note', { content: 'Read', expected_updated_at: stamp }))
      .rejects.toMatchObject({ status: 409, current });
    await expect(api.deleteNote('subject', 'note', stamp)).rejects.toMatchObject({ status: 409, current });
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body)).expected_updated_at).toBe(stamp);
    expect(new URL(String(fetch.mock.calls[2][0])).searchParams.get('expected_updated_at')).toBe(stamp);
    for (const [, options] of fetch.mock.calls) expect(options?.signal).toBeTruthy();
  });

  it('deduplicates concurrent GET /subjects requests into a single network call', async () => {
    const mockSubjects: Subject[] = [
      {
        id: 'sub-1',
        name: 'Math 101',
        course_code: 'MATH101',
        description: null,
        is_archived: false,
        source_count: 1,
        settings: { response_length: 'default', response_style: 'general' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ];

    let fetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.includes('/subjects')) {
        fetchCount++;
        // Simulate network latency so concurrent calls overlap
        await new Promise((resolve) => setTimeout(resolve, 50));
        return jsonResponse(200, mockSubjects);
      }
      return jsonResponse(404, {});
    });

    // Fire 3 concurrent requests (simulating initial page load)
    const [res1, res2, res3] = await Promise.all([
      api.getSubjects(true),
      api.getSubjects(true),
      api.getSubjects(true),
    ]);

    expect(fetchCount).toBe(1);
    expect(res1).toEqual(mockSubjects);
    expect(res2).toEqual(mockSubjects);
    expect(res3).toEqual(mockSubjects);
  });

  it('deduplicates concurrent GET /auth/me calls into a single network call', async () => {
    const mockUser: User = { id: 'user-1', email: 'test@example.com' };

    let fetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/auth/me')) {
        fetchCount++;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return jsonResponse(200, mockUser);
      }
      return jsonResponse(404, {});
    });

    const [u1, u2] = await Promise.all([api.getMe(), api.getMe()]);

    expect(fetchCount).toBe(1);
    expect(u1).toEqual(mockUser);
    expect(u2).toEqual(mockUser);
  });

  it('ensures subsequent non-concurrent calls trigger fresh network requests', async () => {
    const mockSubjects: Subject[] = [
      {
        id: 'sub-1',
        name: 'Math 101',
        course_code: null,
        description: null,
        is_archived: false,
        source_count: 0,
        settings: { response_length: 'default', response_style: 'general' },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
    ];

    let fetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.includes('/subjects')) {
        fetchCount++;
        return jsonResponse(200, mockSubjects);
      }
      return jsonResponse(404, {});
    });

    // First call
    const first = await api.getSubjects(true);
    expect(fetchCount).toBe(1);
    expect(first).toEqual(mockSubjects);

    // Subsequent call after first completed
    const second = await api.getSubjects(true);
    expect(fetchCount).toBe(2);
    expect(second).toEqual(mockSubjects);
  });

  it('clears failed in-flight request so subsequent calls can retry', async () => {
    let callCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.includes('/subjects')) {
        callCount++;
        if (callCount === 1) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return jsonResponse(500, { detail: 'Database error' });
        }
        return jsonResponse(200, []);
      }
      return jsonResponse(404, {});
    });

    // Concurrent failing calls
    await expect(Promise.all([api.getSubjects(), api.getSubjects()])).rejects.toThrow('Database error');
    expect(callCount).toBe(1);

    // Subsequent call after failure should retry cleanly
    const retry = await api.getSubjects();
    expect(callCount).toBe(2);
    expect(retry).toEqual([]);
  });

  it('invalidates in-flight requests when a mutation or auth change occurs', async () => {
    let fetchCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes('/subjects')) {
        fetchCount++;
        if (init?.method === 'DELETE') {
          return jsonResponse(200, { ok: true });
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        return jsonResponse(200, []);
      }
      return jsonResponse(404, {});
    });

    // Start a GET request
    const p1 = api.getSubjects(true);

    // Mutation occurs while GET was in flight
    await api.deleteSubject('sub-1');

    // A new GET request started after mutation should not latch onto the pre-mutation promise
    const p2 = api.getSubjects(true);

    await Promise.all([p1, p2]);
    // fetch was called for p1 (GET), deleteSubject (DELETE), and p2 (GET)
    expect(fetchCount).toBe(3);
  });
});

describe('Guest workspace continuity', () => {
  const session = { token: 'one-key', user: { id: 'guest', email: 'Guest Workspace' } };

  afterEach(() => {
    vi.restoreAllMocks();
    setToken(null);
  });

  it('shares initialization between startup, a parallel mount and the first data request', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      calls.push(String(input));
      if (String(input).endsWith('/auth/guest-session')) return jsonResponse(200, session);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer one-key');
      return jsonResponse(200, []);
    });
    const [a, b, notebooks] = await Promise.all([api.ensureSession(), api.ensureSession(), api.getSubjects()]);
    expect(a).toEqual(session.user);
    expect(b).toEqual(a);
    expect(notebooks).toEqual([]);
    expect(calls.filter((url) => url.endsWith('/auth/guest-session'))).toHaveLength(1);
  });

  it.each([429, 503, 'offline'])('retains the existing guest key when /auth/me returns %s', async (status) => {
    setToken('original');
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      if (typeof status === 'string') throw new TypeError('Failed to fetch');
      return jsonResponse(status, { detail: 'Please try later.' });
    });
    await expect(api.ensureSession()).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('notebook_auth_token')).toBe('original');
    fetch.mockResolvedValue(jsonResponse(200, session.user));
    expect(await api.ensureSession()).toEqual(session.user);
  });

  it('also shares a single replacement after a confirmed expiry', async () => {
    setToken('expired');
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
      String(input).endsWith('/auth/me') ? jsonResponse(401, {}) : jsonResponse(200, session)
    );
    await Promise.all([api.ensureSession(), api.ensureSession()]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('notebook_auth_token')).toBe('one-key');
  });

  it('does not overwrite a newer identity with a late guest response', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(200, session));
    const pending = api.ensureSession();
    setToken('signed-in');
    await expect(pending).rejects.toThrow(/workspace changed/);
    expect(localStorage.getItem('notebook_auth_token')).toBe('signed-in');
  });

  it('retains the current workspace on reset failure and lets the next attempt recover', async () => {
    setToken('original');
    const fetch = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(429, { detail: 'Please wait' }))
      .mockResolvedValueOnce(jsonResponse(200, session))
      .mockResolvedValueOnce(jsonResponse(200, {}));
    await expect(api.resetGuestSession()).rejects.toThrow('Please wait');
    expect(localStorage.getItem('notebook_auth_token')).toBe('original');
    expect(fetch).toHaveBeenCalledTimes(1);
    await api.resetGuestSession();
    expect(localStorage.getItem('notebook_auth_token')).toBe('one-key');
    expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining('/auth/logout'),
      expect.objectContaining({ headers: { Authorization: 'Bearer original' } }));
  });

  it('shares the session check after concurrent notebook resources return 404', async () => {
    setToken('guest');
    const probes = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/auth/me')) {
        probes();
        return jsonResponse(200, session.user);
      }
      return jsonResponse(404, { detail: 'Missing notebook' });
    });
    const outcomes = await Promise.allSettled([api.getSubject('missing'), api.getNotes('missing'), api.getSources('missing')]);
    expect(outcomes.every((r) => r.status === 'rejected')).toBe(true);
    expect(probes).toHaveBeenCalledOnce();
    expect(localStorage.getItem('notebook_auth_token')).toBe('guest');
  });

  it('does not replay a write in a different workspace', async () => {
    setToken('original');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(401, {}));
    await expect(api.createSubject({ name: 'Biology' })).rejects.toThrow(/session changed/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('forgets old reads on an external workspace reset and rejects their late responses', async () => {
    setToken('first');
    const changed = vi.fn();
    const unwatch = watchWorkspaceChange(changed);
    try {
      let complete!: (response: Response) => void;
      const fetch = vi.spyOn(globalThis, 'fetch')
        .mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }))
        .mockResolvedValueOnce(jsonResponse(200, []));
      const old = api.getSubjects();
      localStorage.setItem('notebook_auth_token', 'second');
      window.dispatchEvent(new StorageEvent('storage', { key: 'notebook_auth_token' }));
      window.dispatchEvent(new Event('focus'));
      expect(changed).toHaveBeenCalledTimes(1);
      await expect(api.getSubjects()).resolves.toEqual([]);
      complete(jsonResponse(200, [{ name: 'Previous guest' }]));
      await expect(old).rejects.toThrow('workspace changed');
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      unwatch();
    }
  });

  it('ignores local resets and unrelated storage, and detects a clear while the page was suspended', () => {
    const changed = vi.fn();
    const unwatch = watchWorkspaceChange(changed);
    try {
      setToken('same-tab');
      window.dispatchEvent(new StorageEvent('storage', { key: 'reading_font' }));
      window.dispatchEvent(new Event('pageshow'));
      expect(changed).not.toHaveBeenCalled();
      localStorage.clear();
      window.dispatchEvent(new Event('pageshow'));
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      unwatch();
    }
    localStorage.setItem('notebook_auth_token', 'another');
    window.dispatchEvent(new Event('pageshow'));
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('does not silently post unauthenticated data if session creation fails', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(429, { detail: 'Please wait' }));
    await expect(api.createSubject({ name: 'Math' })).rejects.toThrow('Please wait');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
