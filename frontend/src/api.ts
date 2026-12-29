import {
  Subject,
  Source,
  Conversation,
  MessageItem,
  Note,
  PassageItem,
  User,
  AskResponse,
  RetrievalMapResponse,
  HealthDetail,
} from './types';

export const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL || (import.meta.env.PROD ? '/api' : 'http://localhost:8000')
).replace(/\/+$/, '');

const TOKEN_KEY = 'notebook_auth_token';
let volatileToken: string | null | undefined;
let sessionRevision = 0;
const localSessionListeners = new Set<() => void>();

export const hasTemporarySession = (): boolean => typeof volatileToken === 'string';

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export class NoteConflict extends ApiError {
  constructor(public readonly current: Note | null) {
    super(current ? 409 : 404, current
      ? 'This note has changed since you opened it.'
      : 'This note was deleted.');
    this.name = 'NoteConflict';
  }
}

export const getToken = (): string | null => {
  if (volatileToken !== undefined) return volatileToken;
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
};

function invalidateSessionRequests() {
  sessionRevision++;
  sessionInitPromise = null;
  clearInFlightRequests();
}

export const setToken = (token: string | null): void => {
  invalidateSessionRequests();
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
    volatileToken = undefined;
  } catch {
    // Storage may be blocked. Keep one workspace for the lifetime of this tab.
    volatileToken = token;
  }
  localSessionListeners.forEach((sync) => sync());
};

/** Other tabs share the stored guest key. A tab using memory-only storage is independent. */
export function watchWorkspaceChange(onChange: () => void): () => void {
  let observed = getToken();
  const sync = () => { observed = getToken(); };
  const check = () => {
    if (volatileToken !== undefined) return;
    let stored: string | null;
    try { stored = localStorage.getItem(TOKEN_KEY); } catch { return; }
    if (stored === observed) return;
    observed = stored;
    invalidateSessionRequests();
    onChange();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === TOKEN_KEY || event.key === null) check();
  };
  localSessionListeners.add(sync);
  window.addEventListener('storage', onStorage);
  // A suspended tab may have missed the original storage event.
  window.addEventListener('pageshow', check);
  window.addEventListener('focus', check);
  return () => {
    localSessionListeners.delete(sync);
    window.removeEventListener('storage', onStorage);
    window.removeEventListener('pageshow', check);
    window.removeEventListener('focus', check);
  };
}

export const getAuthHeaders = (extraHeaders: Record<string, string> = {}): Record<string, string> => {
  const token = getToken();
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
};

const inFlightRequests = new Map<string, Promise<any>>();

/** Clears all or matching in-flight request promises. */
export function clearInFlightRequests(endpointPrefix?: string): void {
  if (!endpointPrefix) {
    inFlightRequests.clear();
  } else {
    for (const key of Array.from(inFlightRequests.keys())) {
      if (key.startsWith(endpointPrefix) || key.startsWith(`GET:${endpointPrefix}`)) {
        inFlightRequests.delete(key);
      }
    }
  }
}

type Session = { token: string; user: User };
let sessionInitPromise: Promise<Session> | null = null;

// Startup, an early user action and session recovery must all join the same request.
function createGuestSession(): Promise<Session> {
  if (sessionInitPromise) return sessionInitPromise;
  const revision = sessionRevision;
  const initialToken = getToken();
  const pending = rawApiFetch<Session>('/auth/guest-session', { method: 'POST' })
    .then((session) => {
      if (!session?.token || !session.user?.id) throw new Error('Could not start a guest workspace.');
      if (revision !== sessionRevision || initialToken !== getToken()) {
        throw new Error('The active workspace changed. Please try again.');
      }
      setToken(session.token);
      return session;
    })
    .finally(() => {
      if (sessionInitPromise === pending) sessionInitPromise = null;
    });
  sessionInitPromise = pending;
  return pending;
}

async function getOrInitToken(): Promise<string> {
  return getToken() || (await createGuestSession()).token;
}

// True when the session a request was sent with is missing, expired or unknown to the server.
async function isSessionLost(tokenUsed: string | null): Promise<boolean> {
  if (!tokenUsed) return true;
  // Another request already replaced the session: retry with the current one, no probe needed.
  if (getToken() !== tokenUsed) return true;
  try {
    // A private or removed notebook can fail several parallel resources at
    // once. Share one identity check with those requests and with startup.
    await apiFetch<User>('/auth/me');
    return getToken() !== tokenUsed;
  } catch (error) {
    return getToken() !== tokenUsed || (error instanceof ApiError && error.status === 401);
  }
}

// Generic fetch wrapper with error parsing and automatic guest session init
export function apiErrorMessage(detail: unknown, fallback: string): string {
  if (typeof detail === 'string' && detail.trim()) return detail;
  // FastAPI also includes the original input and validator context. Never
  // repeat those fields in a banner or chat, especially for long documents.
  if (Array.isArray(detail)) {
    const issue = detail.find((entry) => typeof entry?.msg === 'string' && entry.msg.trim());
    if (issue) {
      const field = Array.isArray(issue.loc) ? issue.loc.at(-1) : undefined;
      const prefix = typeof field === 'string' && /^[a-z][a-z0-9_]{0,39}$/i.test(field)
        ? field[0].toUpperCase() + field.slice(1).replace(/_/g, ' ') + ': ' : '';
      return prefix + issue.msg.slice(0, 240);
    }
  }
  return fallback;
}

async function rawApiFetch<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const url = `${API_BASE_URL}${endpoint}`;
  const needsSession = !endpoint.startsWith('/auth/');
  if (needsSession && !getToken()) await getOrInitToken();
  const send = () => {
    const headers = getAuthHeaders(options.headers as Record<string, string>);
    if (!headers['Content-Type'] && options.body && !(options.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }
    // Allow for an idle API host to start. Session dialogs need a retry path
    // without interrupting long document uploads or generated answers.
    const bounded = !options.method || options.method === 'GET' || !needsSession
      || options.method === 'DELETE' || endpoint.endsWith('/messages/clear')
      || (options.method === 'PUT' && /\/sources\/[^/?]+$/.test(endpoint))
      || endpoint.startsWith('/subjects/sample') || /\/(?:conversations|notes)(?:\/[^/?]+)?(?:\?.*)?$/.test(endpoint);
    const signal = options.signal ?? (bounded ? AbortSignal.timeout?.(90_000) : undefined);
    return fetch(url, { ...options, headers, signal });
  };
  let tokenUsed = getToken();
  let res = await send();

  // User-data routes answer 404 for a missing or expired session, exactly as they do for a
  // resource that does not exist. The session probe (/auth/me) still answers 401, so it is
  // asked which of the two happened before a fresh guest session replaces the old one.
  const sessionLost =
    needsSession &&
    (res.status === 401 || (res.status === 404 && (await isSessionLost(tokenUsed))));

  if (sessionLost) {
    // Parallel requests can all notice the lost session. Only the first clears it, so the
    // rest reuse the replacement instead of each creating another guest account.
    if (getToken() === tokenUsed) setToken(null);
    // Never replay a write under another identity.
    if (!options.method || options.method === 'GET') {
      tokenUsed = await getOrInitToken();
      res = await send();
    } else {
      throw new ApiError(401, 'Your workspace session changed. Reload before trying again.');
    }
  }

  if (!res.ok) {
    let errorDetail = `Request failed (${res.status})`;
    let currentNote: Note | undefined;
    try {
      const errJson = await res.json();
      errorDetail = apiErrorMessage(errJson?.detail, errorDetail);
      currentNote = errJson?.current_note;
    } catch {
      // ignore
    }
    if (options.method === 'PUT' || options.method === 'DELETE') {
      const note = endpoint.match(/^\/subjects\/([^/]+)\/notes\/([^/?]+)(?:\?.*)?$/);
      if (note && res.status === 404) throw new NoteConflict(null);
      if (note && res.status === 409 && currentNote
        && currentNote.subject_id === note[1] && currentNote.id === note[2]) {
        throw new NoteConflict(currentNote);
      }
    }
    throw new ApiError(res.status, errorDetail);
  }
  const result = await res.json();
  if (needsSession && getToken() !== tokenUsed) {
    throw new ApiError(401, 'The workspace changed during this request.');
  }
  return result;
}

/**
 * Deduplicated fetch wrapper:
 * In-flight GET requests sharing the same endpoint share the same Promise.
 * When the Promise resolves or rejects, it is removed from in-flight storage so subsequent
 * calls fire fresh requests. Mutations (POST/PUT/DELETE) clear in-flight GET requests.
 */
async function apiFetch<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const isGet = method === 'GET' && !options.body && !options.signal;

  if (method !== 'GET') {
    clearInFlightRequests();
    return rawApiFetch<T>(endpoint, options).finally(clearInFlightRequests);
  }
  if (!isGet) return rawApiFetch<T>(endpoint, options);

  const key = `GET:${endpoint}`;
  const existing = inFlightRequests.get(key);
  if (existing) {
    return existing as Promise<T>;
  }

  const promise = rawApiFetch<T>(endpoint, options).finally(() => {
    if (inFlightRequests.get(key) === promise) {
      inFlightRequests.delete(key);
    }
  });

  inFlightRequests.set(key, promise);
  return promise;
}

export const api = {
  // Auth
  async register(email: string, password: string): Promise<{ token: string; user: User }> {
    const data = await apiFetch<{ token: string; user: User }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    setToken(data.token);
    return data;
  },

  async login(email: string, password: string): Promise<{ token: string; user: User }> {
    const data = await apiFetch<{ token: string; user: User }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    setToken(data.token);
    return data;
  },

  async demoLogin(): Promise<{ token: string; user: User }> {
    const data = await apiFetch<{ token: string; user: User }>('/auth/demo-login', {
      method: 'POST',
    });
    setToken(data.token);
    return data;
  },

  async getMe(): Promise<User | null> {
    const token = getToken();
    if (!token) return null;
    try {
      const user = await apiFetch<User>('/auth/me');
      if (getToken() !== token) return this.getMe();
      if (!user?.id) throw new Error('Could not verify this workspace.');
      return user;
    } catch (error) {
      if (getToken() !== token) return this.getMe();
      // A cold host, network error, or 5xx does not invalidate a guest's only key.
      if (!(error instanceof ApiError && error.status === 401)) throw error;
      setToken(null);
      return null;
    }
  },

  createGuestSession,

  async resetGuestSession(): Promise<Session> {
    // Keep the only key to the old workspace until a new one actually exists.
    const previous = getToken();
    const session = await createGuestSession();
    if (previous && previous !== session.token) {
      void fetch(`${API_BASE_URL}/auth/logout`, {
        method: 'POST', headers: { Authorization: `Bearer ${previous}` },
      }).catch(() => undefined);
    }
    return session;
  },

  async ensureSession(): Promise<User> {
    if (getToken()) {
      const user = await this.getMe();
      if (user) return user;
    }
    return (await createGuestSession()).user;
  },

  async getAuthConfig(): Promise<{ allow_demo_login: boolean; demo_mode: boolean }> {
    try {
      return await apiFetch<{ allow_demo_login: boolean; demo_mode: boolean }>('/auth/config');
    } catch {
      return { allow_demo_login: false, demo_mode: false };
    }
  },

  async logout(): Promise<void> {
    try {
      await apiFetch('/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    } finally {
      setToken(null);
    }
  },

  // Subjects
  async getSubjects(includeArchived = false, search?: string, sortBy = 'updated_at'): Promise<Subject[]> {
    const params = new URLSearchParams();
    if (includeArchived) params.append('include_archived', 'true');
    if (search) params.append('search', search);
    params.append('sort_by', sortBy);
    return apiFetch<Subject[]>(`/subjects?${params.toString()}`);
  },

  async createSubject(data: {
    name: string;
    course_code?: string;
    description?: string;
    settings?: Record<string, any>;
  }): Promise<Subject> {
    return apiFetch<Subject>('/subjects', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  /** Backend liveness probe: no session, no body. True only for an OK response. */
  async checkHealth(signal?: AbortSignal): Promise<boolean> {
    const res = await fetch(`${API_BASE_URL}/health`, { signal, cache: 'no-store' });
    return res.ok;
  },

  /** Like checkHealth, but also returns the readiness fields. Null when not OK; fields are absent on an older backend. */
  async getHealth(signal?: AbortSignal): Promise<HealthDetail | null> {
    const res = await fetch(`${API_BASE_URL}/health`, { signal, cache: 'no-store' });
    if (!res.ok) return null;
    try {
      const body = await res.json();
      if (!body || typeof body !== 'object' || Array.isArray(body) || (body.status && body.status !== 'ok')) return null;
      return {
        database: typeof body?.database === 'string' ? body.database : undefined,
        embedding: typeof body?.embedding === 'string' ? body.embedding : undefined,
      };
    } catch {
      return null;
    }
  },

  async createSampleSubject(replaceId?: string, expectedUpdatedAt?: string): Promise<Subject> {
    const params = new URLSearchParams();
    if (replaceId) params.set('replace_subject_id', replaceId);
    if (replaceId && expectedUpdatedAt) params.set('expected_updated_at', expectedUpdatedAt);
    const query = params.size ? '?' + params : '';
    return apiFetch<Subject>(`/subjects/sample${query}`, {
      method: 'POST',
    });
  },

  async getSubject(id: string): Promise<Subject> {
    return apiFetch<Subject>(`/subjects/${id}`);
  },

  async updateSubject(
    id: string,
    data: {
      name?: string;
      course_code?: string;
      description?: string;
      is_archived?: boolean;
      settings?: Record<string, any>;
    }
  ): Promise<Subject> {
    return apiFetch<Subject>(`/subjects/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  },

  async deleteSubject(id: string, expectedUpdatedAt?: string): Promise<void> {
    const query = expectedUpdatedAt ? '?expected_updated_at=' + encodeURIComponent(expectedUpdatedAt) : '';
    await apiFetch(`/subjects/${id}${query}`, { method: 'DELETE' });
  },

  async archiveSubject(id: string): Promise<Subject> {
    return apiFetch<Subject>(`/subjects/${id}/archive`, { method: 'POST' });
  },

  async restoreSubject(id: string): Promise<Subject> {
    return apiFetch<Subject>(`/subjects/${id}/restore`, { method: 'POST' });
  },

  async getStarterQuestions(subjectId: string): Promise<string[]> {
    return apiFetch<string[]>(`/subjects/${subjectId}/starter-questions`);
  },

  // Sources
  async getSources(subjectId: string, search?: string): Promise<Source[]> {
    const params = search ? `?search=${encodeURIComponent(search)}` : '';
    return apiFetch<Source[]>(`/subjects/${subjectId}/sources${params}`);
  },

  async uploadSource(subjectId: string, file: File): Promise<Source> {
    const formData = new FormData();
    formData.append('file', file);
    return apiFetch<Source>(`/subjects/${subjectId}/sources/upload`, {
      method: 'POST',
      body: formData,
    });
  },

  async pasteSource(subjectId: string, title: string, text: string): Promise<Source> {
    return apiFetch<Source>(`/subjects/${subjectId}/sources/paste`, {
      method: 'POST',
      body: JSON.stringify({ title, text }),
    });
  },

  async urlSource(subjectId: string, url: string, title?: string): Promise<Source> {
    return apiFetch<Source>(`/subjects/${subjectId}/sources/url`, {
      method: 'POST',
      body: JSON.stringify({ url, title }),
    });
  },

  async getSourceDetail(
    subjectId: string,
    sourceId: string,
    options?: { includePassages?: boolean },
  ): Promise<Source> {
    // Only add the query when opting out, so the default request is unchanged.
    const query = options?.includePassages === false ? '?include_passages=false' : '';
    return apiFetch<Source>(`/subjects/${subjectId}/sources/${sourceId}${query}`);
  },

  async renameSource(subjectId: string, sourceId: string, title: string, expectedUpdatedAt: string): Promise<Source> {
    return apiFetch<Source>(`/subjects/${subjectId}/sources/${sourceId}`, {
      method: 'PUT',
      body: JSON.stringify({ title, expected_updated_at: expectedUpdatedAt }),
    });
  },

  async deleteSource(subjectId: string, sourceId: string, expectedUpdatedAt: string): Promise<void> {
    const query = new URLSearchParams({ expected_updated_at: expectedUpdatedAt });
    await apiFetch(`/subjects/${subjectId}/sources/${sourceId}?${query}`, { method: 'DELETE' });
  },

  async retrySource(subjectId: string, sourceId: string, expectedUpdatedAt: string): Promise<Source> {
    const query = new URLSearchParams({ expected_updated_at: expectedUpdatedAt });
    return apiFetch<Source>(`/subjects/${subjectId}/sources/${sourceId}/retry?${query}`, {
      method: 'POST',
    });
  },

  async replaceSource(subjectId: string, sourceId: string, file: File, expectedUpdatedAt: string): Promise<Source> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('expected_updated_at', expectedUpdatedAt);
    return apiFetch<Source>(`/subjects/${subjectId}/sources/${sourceId}/replace`, {
      method: 'PUT',
      body: formData,
    });
  },

  // Conversations
  async getConversations(subjectId: string): Promise<Conversation[]> {
    return apiFetch<Conversation[]>(`/subjects/${subjectId}/conversations`);
  },

  async createConversation(subjectId: string, title?: string): Promise<Conversation> {
    return apiFetch<Conversation>(`/subjects/${subjectId}/conversations`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    });
  },

  async renameConversation(subjectId: string, conversationId: string, title: string, expectedUpdatedAt: string): Promise<Conversation> {
    return apiFetch<Conversation>(`/subjects/${subjectId}/conversations/${conversationId}`, {
      method: 'PUT',
      body: JSON.stringify({ title, expected_updated_at: expectedUpdatedAt }),
    });
  },

  async deleteConversation(subjectId: string, conversationId: string, expectedUpdatedAt: string): Promise<void> {
    const query = new URLSearchParams({ expected_updated_at: expectedUpdatedAt });
    await apiFetch(`/subjects/${subjectId}/conversations/${conversationId}?${query}`, {
      method: 'DELETE',
    });
  },

  async getMessages(subjectId: string, conversationId: string): Promise<MessageItem[]> {
    return apiFetch<MessageItem[]>(`/subjects/${subjectId}/conversations/${conversationId}/messages`);
  },

  async sendMessage(
    subjectId: string,
    conversationId: string,
    question: string,
    selectedSourceIds: string[],
    signal?: AbortSignal,
    options?: { is_retry?: boolean; retry_message_id?: string; request_id?: string }
  ): Promise<MessageItem> {
    return apiFetch<MessageItem>(`/subjects/${subjectId}/conversations/${conversationId}/messages`, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        question,
        selected_source_ids: selectedSourceIds,
        request_id: options?.request_id,
        is_retry: options?.is_retry || false,
        retry_message_id: options?.retry_message_id || null,
      }),
    });
  },

  async stopTurn(subjectId: string, conversationId: string, requestId: string): Promise<{
    id: string; question_id: string; abstain_reason: string | null;
  }> {
    return apiFetch(`/subjects/${subjectId}/conversations/${conversationId}/turns/${requestId}/stop`, {
      method: 'POST',
    });
  },

  async deleteRequestedTurn(subjectId: string, conversationId: string, requestId: string): Promise<void> {
    await apiFetch(`/subjects/${subjectId}/conversations/${conversationId}/turns/${requestId}`, {
      method: 'DELETE',
    });
  },

  async deleteMessage(subjectId: string, conversationId: string, messageId: string): Promise<void> {
    await apiFetch(`/subjects/${subjectId}/conversations/${conversationId}/messages/${messageId}`, {
      method: 'DELETE',
    });
  },

  async clearHistory(subjectId: string, conversationId: string, reviewedIds: string[]): Promise<void> {
    await apiFetch(`/subjects/${subjectId}/conversations/${conversationId}/messages/clear`, {
      method: 'POST',
      body: JSON.stringify({ expected_message_ids: reviewedIds }),
    });
  },

  async deleteMessages(subjectId: string, conversationId: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const query = new URLSearchParams();
    ids.forEach((id) => query.append('message_ids', id));
    await apiFetch(`/subjects/${subjectId}/conversations/${conversationId}/messages?${query}`, {
      method: 'DELETE',
    });
  },

  // Notes
  async getNotes(subjectId: string, search?: string, pendingRequestId?: string): Promise<Note[]> {
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (pendingRequestId) params.set('pending_request_id', pendingRequestId);
    return apiFetch<Note[]>(`/subjects/${subjectId}/notes${params.size ? '?' + params : ''}`);
  },

  async createNote(
    subjectId: string,
    data: {
      request_id?: string;
      title: string;
      content: string;
      is_saved_answer?: boolean;
      citations?: any[];
    }
  ): Promise<Note> {
    const body = JSON.stringify(data);
    return apiFetch<Note>(`/subjects/${subjectId}/notes`, {
      method: 'POST', body, keepalive: new Blob([body]).size < 60_000,
    });
  },

  async updateNote(
    subjectId: string,
    noteId: string,
    data: { title?: string; content?: string; expected_updated_at: string }
  ): Promise<Note> {
    const body = JSON.stringify(data);
    return apiFetch<Note>(`/subjects/${subjectId}/notes/${noteId}`, {
      method: 'PUT', body, keepalive: new Blob([body]).size < 60_000,
    });
  },

  async deleteNote(subjectId: string, noteId: string, expectedUpdatedAt: string): Promise<void> {
    const params = new URLSearchParams({ expected_updated_at: expectedUpdatedAt });
    await apiFetch(`/subjects/${subjectId}/notes/${noteId}?${params}`, { method: 'DELETE' });
  },

  // Passages & Ask
  async getRetrievalMap(
    subjectId: string,
    options?: {
      conversationId?: string;
      messageId?: string;
      question?: string;
      selectedSourceIds?: string[];
      signal?: AbortSignal;
    }
  ): Promise<RetrievalMapResponse> {
    const params = new URLSearchParams();
    if (options?.conversationId) params.append('conversation_id', options.conversationId);
    if (options?.messageId) params.append('message_id', options.messageId);
    if (options?.question) params.append('question', options.question);
    if (options?.selectedSourceIds) {
      if (options.selectedSourceIds.length === 0) params.append('selected_source_ids', '');
      for (const sid of options.selectedSourceIds) {
        params.append('selected_source_ids', sid);
      }
    }
    const queryStr = params.toString() ? `?${params.toString()}` : '';
    return apiFetch<RetrievalMapResponse>(`/subjects/${subjectId}/retrieval-map${queryStr}`, { signal: options?.signal });
  },

  async getPassages(file: string, page: number, subjectId?: string, sourceId?: string): Promise<PassageItem[]> {
    // Passages are served only to a signed-in session. A refusal reads as "nothing to show".
    let url = `/passages?file=${encodeURIComponent(file)}&page=${page}`;
    if (!subjectId && !sourceId) url += '&demo=true';
    if (subjectId) url += `&subject_id=${encodeURIComponent(subjectId)}`;
    if (sourceId) url += `&source_id=${encodeURIComponent(sourceId)}`;
    try {
      return await apiFetch<PassageItem[]>(url);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return [];
      throw error;
    }
  },

  async legacyAsk(question: string, k = 5): Promise<AskResponse> {
    const res = await fetch(`${API_BASE_URL}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question, k }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(apiErrorMessage(err?.detail, `Server returned ${res.status}`));
    }
    return res.json();
  },

  /** Invalidate in-flight cached promises manually if needed. */
  clearInFlight(endpointPrefix?: string): void {
    clearInFlightRequests(endpointPrefix);
  },
};
