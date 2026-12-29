import React, { useState, useEffect, useRef } from 'react';
import { api, ApiError, apiErrorMessage, API_BASE_URL, NoteConflict, watchWorkspaceChange } from './api';
import { downloadFile } from './exportNotes';
import { newRequestId } from './requestId';
import { clearNotebookDrafts, noteDraftKey, readNoteDraft } from './noteDraft';
import { demoCitations, isDemoAnswer } from './demo';
import { takePrefetched, clearPrefetchCache, invalidateNotebook } from './prefetch';
import {
  Subject,
  Source,
  Conversation,
  MessageItem,
  Note,
  User,
  SubjectSettings,
  Citation,
  ActiveCitation,
  DocumentItem,
  PassageItem,
  AskResponse,
} from './types';
import { DashboardView } from './components/DashboardView';
import { SampleProgress, SampleProgressState } from './components/SampleProgress';
import { backendHealth } from './backendHealth';
import { WorkspaceSkeleton } from './components/WorkspaceSkeleton';
import { lazyView, preloadWhenIdle } from './lazyView';
import { Sidebar } from './components/Sidebar';
import { Composer } from './components/Composer';
import { AssistantMessage } from './components/AssistantMessage';
import { SourcePanel } from './components/SourcePanel';
import { useKeyboardInset, useMediaQuery } from './viewport';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content?: string;
  result?: AskResponse | null;
  loading?: boolean;
  error?: string | null;
  questionText?: string;
}

interface AppProps {
  isDemoMode?: boolean;
  defaultView?: 'notebooks' | 'demo';
}

const isDemoFromQuery =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('demo') === 'true';

// Mirror the server's first-question title without splitting a Unicode character.
function questionTitle(question: MessageItem): string {
  const chars = Array.from(question.content.trim());
  return chars.slice(0, 40).join('') + (chars.length > 40 ? '...' : '');
}

// Remember exclusions per notebook. Newly added sources start selected and an
// explicit "clear" remains empty on reload when nothing new has been added.
function initialSelection(subjectId: string, sources: Source[]): string[] {
  let excluded = new Set<string>();
  try {
    const ids = JSON.parse(localStorage.getItem(`notebookspace_excluded_${subjectId}`) || '[]');
    if (Array.isArray(ids)) excluded = new Set(ids);
  } catch { /* storage is optional */ }
  return sources.filter((s) => s.status === 'ready' && !excluded.has(s.id)).map((s) => s.id);
}

const processing = (source: Source) => source.status === 'processing' || source.status === 'uploading';

// The workspace (chat, sources, inspector, math rendering) is the largest view; load it on demand.
const SubjectWorkspaceView = lazyView(
  () => import('./components/SubjectWorkspaceView').then((m) => m.SubjectWorkspaceView),
  <WorkspaceSkeleton />
);

export function App(props: AppProps = {}) {
  // Unmount the previous session, including dialogs and the notebook list.
  // The only state carried over is a local, unsaved draft for the user to keep.
  const [draft, setDraft] = useState<string | null>(null);
  if (draft === null) return <NotebookApp {...props} onWorkspaceChanged={setDraft} />;
  return <WorkspaceChanged draft={draft} onContinue={() => {
    window.history.replaceState({}, '', '/');
    setDraft(null);
  }} />;
}

function WorkspaceChanged({ draft, onContinue }: { draft: string; onContinue: () => void }) {
  const [downloaded, setDownloaded] = useState(false);
  const [copyInstead, setCopyInstead] = useState(false);
  const unsaved = !!draft && !downloaded;
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);
  const download = () => {
    try {
      downloadFile(new Blob([draft], { type: 'text/markdown' }), 'notebookspace-draft.md');
      setDownloaded(true);
    } catch {
      setCopyInstead(true);
    }
  };
  return (
    <main className="app-shell">
      <section className="dashboard-empty-state workspace-change" aria-labelledby="workspace-change-title">
        <h1 className="empty-heading" id="workspace-change-title">Workspace changed in another tab</h1>
        <p className="empty-subtext" role="alert">
          {draft ? 'This tab has an unsaved draft. Download it before continuing. It stays out of the new workspace.'
            : 'This tab closed the previous workspace. You can now open the current one.'}
        </p>
        {draft && <button className="btn btn-primary" type="button" onClick={download}>Download draft</button>}
        {copyInstead && <textarea readOnly aria-label="Copy your unsaved draft" value={draft} />}
        <button className={draft ? 'btn btn-secondary' : 'btn btn-primary'} type="button" onClick={onContinue}>
          {unsaved ? 'Discard draft and continue' : 'Open current workspace'}
        </button>
      </section>
    </main>
  );
}

function NotebookApp({
  isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true' || isDemoFromQuery,
  defaultView,
  onWorkspaceChanged,
}: AppProps & { onWorkspaceChanged: (draft: string) => void }) {
  useKeyboardInset();
  // Fetch the workspace code in the background so opening a notebook does not wait on it.
  useEffect(() => {
    preloadWhenIdle(SubjectWorkspaceView);
  }, []);

  // --------------------------------------------------------------------------
  // NAVIGATION ROUTING STATE
  // --------------------------------------------------------------------------
  const getInitialRoute = (): { view: 'notebooks' | 'workspace' | 'demo'; subjectId?: string } => {
    if (defaultView) return { view: defaultView };
    if (typeof window === 'undefined') return { view: 'notebooks' };

    const path = window.location.pathname;
    const queryDemo = new URLSearchParams(window.location.search).get('demo') === 'true';
    if (queryDemo || path === '/demo') {
      return { view: 'demo' };
    }
    const match = path.match(/^\/subject\/([^\/]+)/);
    if (match) {
      return { view: 'workspace', subjectId: match[1] };
    }
    if (path === '/dashboard') {
      return { view: 'notebooks' };
    }

    return { view: 'notebooks' };
  };

  const [route, setRoute] = useState<{ view: 'notebooks' | 'workspace' | 'demo'; subjectId?: string }>(getInitialRoute);
  const saveBeforeLeave = useRef<(() => Promise<boolean>) | null>(null);
  const takeUnsavedWork = useRef<(() => string) | null>(null);
  const navigation = useRef(0);

  // Sync URL changes via browser back / forward
  useEffect(() => {
    const handlePopState = async () => {
      const request = ++navigation.current;
      const path = window.location.pathname;
      const queryDemo = new URLSearchParams(window.location.search).get('demo') === 'true';
      const current = routeRef.current;
      const save = saveBeforeLeave.current;
      if (current.view === 'workspace' && current.subjectId && save) {
        // popstate runs after the address changed. Keep the current editor
        // mounted until its last edit is safe, even when the API is offline.
        const saved = await save();
        if (request !== navigation.current || current !== routeRef.current) return;
        if (!saved) {
          window.history.pushState({}, '', `/subject/${current.subjectId}`);
          return;
        }
      }
      if (queryDemo || path === '/demo') {
        setRoute({ view: 'demo' });
        return;
      }
      const match = path.match(/^\/subject\/([^\/]+)/);
      if (match) {
        setRoute({ view: 'workspace', subjectId: match[1] });
      } else {
        setRoute({ view: 'notebooks' });
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      navigation.current++;
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  const navigateTo = (newView: 'notebooks' | 'workspace' | 'demo', subjectId?: string) => {
    navigation.current++;
    let url = '/';
    if (newView === 'demo') {
      url = '/demo';
    } else if (newView === 'workspace' && subjectId) {
      url = `/subject/${subjectId}`;
    }
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', url);
    }
    setRoute({ view: newView, subjectId });
  };

  // --------------------------------------------------------------------------
  // USER / AUTH STATE
  // --------------------------------------------------------------------------
  const [currentUser, setCurrentUser] = useState<User | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const retryLoad = () => {
    setLoadError(null);
    setLoadAttempt((n) => n + 1);
  };

  // --------------------------------------------------------------------------
  // NOTEBOOKS / SUBJECTS STATE
  // --------------------------------------------------------------------------
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [subjectsLoading, setSubjectsLoading] = useState(true);

  // Active Subject Notebook state
  const [activeSubject, setActiveSubject] = useState<Subject | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [selectedSourceIds, setSelectedSourceIds] = useState<string[]>([]);
  const [starterQuestions, setStarterQuestions] = useState<string[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [chatLoading, setChatLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [isMobileNotebooksOpen, setIsMobileNotebooksOpen] = useState(false);
  const chatAbortRef = useRef<AbortController | null>(null);
  const retryInFlight = useRef(false);
  const lastSendTimeRef = useRef<number>(0);

  // Only the current route can publish a response. In particular, a slow notebook
  // must never render its messages or redirect a newer one back to the library.
  const routeRef = useRef(route);
  React.useLayoutEffect(() => {
    routeRef.current = route;
    return () => { routeRef.current = { view: 'notebooks' }; };
  }, [route]);
  const stillHere = () => routeRef.current === route;
  const conversationRequest = useRef(0);
  const creatingConversation = useRef<symbol | null>(null);

  React.useLayoutEffect(() => watchWorkspaceChange(() => {
    clearPrefetchCache();
    if (route.view === 'demo') {
      // The public viewer can stay open. Recheck identity before returning to notebooks.
      setCurrentUser(null);
      setSubjects([]);
      return;
    }
    if (!currentUser) {
      // Two tabs might be opening the same browser's first guest session.
      retryLoad();
      return;
    }
    conversationRequest.current++;
    chatAbortRef.current?.abort();
    const draft = takeUnsavedWork.current?.() ?? '';
    clearNotebookDrafts(currentUser.id);
    onWorkspaceChanged(draft);
  }), [route, currentUser, onWorkspaceChanged]);

  useEffect(() => {
    if (route.view === 'demo') return;
    let cancelled = false;
    setLoadError(null);
    setActiveSubject(null);
    setSubjectsLoading(true);
    setMessages([]);
    setActiveConversationId(null);
    setHistoryLoading(false);
    setHistoryError(false);
    setCreatingSession(false);
    setChatLoading(false);

    const load = async () => {
      if (!currentUser) {
        const user = await api.ensureSession();
        if (!cancelled) setCurrentUser(user);
        return; // The user change starts a single data load.
      }
      const id = route.subjectId;
      if (route.view !== 'workspace' || !id) {
        const data = await api.getSubjects(true);
        if (!cancelled) setSubjects(data);
        return;
      }

      const backup = readNoteDraft(noteDraftKey(currentUser.id, id));
      // Reconcile a recovering editor with a fresh list, including a create
      // that might have succeeded as the old document was unloading.
      if (backup) invalidateNotebook(id);
      const warmed = await takePrefetched(id);
      if (cancelled) return;
      const [subj, srcs, convs, nts, sqs] = warmed
        ? [warmed.subject, warmed.sources, warmed.conversations, warmed.notes, warmed.starterQuestions] as const
        : await Promise.all([
            api.getSubject(id), api.getSources(id), api.getConversations(id),
            backup?.requestId && !backup.noteId
              ? api.getNotes(id, undefined, backup.requestId)
              : api.getNotes(id),
            api.getStarterQuestions(id).catch(() => []),
          ]);
      if (cancelled) return;
      const first = convs[0] ?? await api.createConversation(id, 'New Conversation');
      if (cancelled) return;
      setActiveSubject(subj);
      setSources(srcs);
      setConversations(convs.length ? convs : [first]);
      setNotes(nts);
      setStarterQuestions(sqs);
      setSelectedSourceIds(initialSelection(id, srcs));
      setActiveConversationId(first.id);
      if (convs.length) await loadHistory(id, first.id, warmed?.firstMessages);
    };

    void load().catch((err) => {
      if (cancelled) return;
      setLoadError(err instanceof ApiError && err.status === 404
        ? 'This notebook is unavailable in this workspace.'
        : err instanceof ApiError && err.status === 429
          ? err.message
          : 'Could not load your notebooks. Check your connection and try again.');
    }).finally(() => {
      if (!cancelled && currentUser) setSubjectsLoading(false);
    });
    return () => {
      cancelled = true;
      conversationRequest.current++;
      creatingConversation.current = null;
      chatAbortRef.current?.abort();
      chatAbortRef.current = null;
    };
  }, [route, currentUser, loadAttempt]);

  const applyStoppedFilter = (convId: string, msgs: MessageItem[]): MessageItem[] => {
    try {
      const value = localStorage.getItem(`notebookspace_stopped_${convId}`);
      if (!value) return msgs;
      const { question, previousId } = JSON.parse(value);
      const last = msgs[msgs.length - 1];
      const user = msgs[msgs.length - 2];
      if (last?.role !== 'assistant' || last.id === previousId || user?.role !== 'user' || user.content !== question) {
        return msgs;
      }
      return [...msgs.slice(0, -1), {
        ...last, content: 'Generation stopped by user.', abstained: true, abstain_reason: 'stopped',
      }];
    } catch { return msgs; }
  };

  // A history outage must not unmount an open editor or change the selected
  // session on retry. Only the latest session can publish a result or error.
  const loadHistory = async (subjectId: string, convId: string, prefetched?: MessageItem[] | null) => {
    const request = ++conversationRequest.current;
    const current = () => request === conversationRequest.current && stillHere();
    setHistoryError(false);
    setHistoryLoading(true);
    try {
      const msgs = prefetched ?? await api.getMessages(subjectId, convId);
      if (current()) {
        setMessages(applyStoppedFilter(convId, msgs));
        setConversations((prev) => prev.map((c) => c.id === convId ? { ...c, message_count: msgs.length } : c));
      }
    } catch {
      if (current()) setHistoryError(true);
    } finally {
      if (current()) setHistoryLoading(false);
    }
  };

  const handleSelectConversation = async (convId: string) => {
    if (!activeSubject || (convId === activeConversationId && (chatLoading || historyLoading))) return;
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    setChatLoading(false);
    setMessages([]);
    setActiveConversationId(convId);
    await loadHistory(activeSubject.id, convId);
  };

  // Create new conversation
  const handleCreateConversation = async (replaceLast = false) => {
    if (!activeSubject || creatingConversation.current) return;
    const empty = replaceLast || !activeConversationId;
    if (empty) {
      setHistoryLoading(true);
      setHistoryError(false);
    }
    setCreatingSession(true);
    const pending = Symbol();
    creatingConversation.current = pending;
    const request = conversationRequest.current;
    try {
      if (empty) {
        // The previous create may have committed before its response was lost.
        // A second tab could also have started a session in the meantime.
        const existing = await api.getConversations(activeSubject.id);
        if (!stillHere() || creatingConversation.current !== pending) return;
        if (existing.length) {
          setConversations(existing);
          if (request === conversationRequest.current) void handleSelectConversation(existing[0].id);
          return;
        }
      }
      const conv = await api.createConversation(activeSubject.id, 'New Conversation');
      if (!stillHere() || creatingConversation.current !== pending) return;
      setConversations((prev) => [conv, ...prev.filter((c) => c.id !== conv.id)]);
      // A later selection takes precedence even if creation completed last.
      if (request !== conversationRequest.current) return;
      conversationRequest.current++;
      chatAbortRef.current?.abort();
      chatAbortRef.current = null;
      setChatLoading(false);
      setHistoryLoading(false);
      setHistoryError(false);
      setActiveConversationId(conv.id);
      setMessages([]);
    } catch (err: any) {
      if (!stillHere() || creatingConversation.current !== pending) return;
      if (empty && request === conversationRequest.current) {
        setHistoryLoading(false);
        setHistoryError(true);
      } else alert(err.message || 'Failed to create conversation');
    } finally {
      if (creatingConversation.current === pending) {
        creatingConversation.current = null;
        setCreatingSession(false);
      }
    }
  };

  // Refresh only the affected session. After a local write, leave its old
  // revision in place if the server already has more messages than we saw.
  // On conflict reload the active history without replacing the workspace
  // or discarding an unsent question or an open note.
  const refreshSession = async (convId: string, expectedCount?: number) => {
    if (!activeSubject) return;
    const request = conversationRequest.current;
    const list = await api.getConversations(activeSubject.id).catch(() => null);
    if (!stillHere() || request !== conversationRequest.current) return;
    const current = list?.find(c => c.id === convId);
    const previous = conversations.find(c => c.id === convId)?.updated_at;
    if (current && current.updated_at !== previous
      && (expectedCount === undefined || expectedCount === current.message_count)) {
      // An older list request can finish after a successful local rename.
      setConversations(prev => prev.map(c => c.id === convId && c.updated_at === previous ? current : c));
    }
    if (expectedCount === undefined && activeConversationId === convId) {
      await loadHistory(activeSubject.id, convId);
    }
  };

  // Rename conversation
  const handleRenameConversation = async (convId: string, title: string, revision: string) => {
    if (!activeSubject) return;
    let updated: Conversation;
    try {
      updated = await api.renameConversation(activeSubject.id, convId, title, revision);
    } catch (err) {
      if (stillHere() && err instanceof ApiError && err.status === 409) await refreshSession(convId);
      throw err;
    }
    if (!stillHere()) return;
    // The rename endpoint omits message_count. Keep the current session metadata.
    setConversations(prev => prev.map(c => c.id === convId
      ? { ...c, title: updated.title, updated_at: updated.updated_at } : c));
  };

  // Delete conversation
  const handleDeleteConversation = async (convId: string, revision: string) => {
    if (!activeSubject) return;
    const request = conversationRequest.current;
    try {
      await api.deleteConversation(activeSubject.id, convId, revision);
    } catch (err) {
      if (stillHere() && err instanceof ApiError && err.status === 409) await refreshSession(convId);
      // A 404 could be a lost success response or a missing endpoint. Only
      // discard the session's draft if the server confirms the session is gone.
      if (!(err instanceof ApiError && err.status === 404)) throw err;
      const sessions = await api.getConversations(activeSubject.id);
      if (sessions.some(c => c.id === convId)) throw err;
    }
    try { localStorage.removeItem(`notebookspace_stopped_${convId}`); } catch { /* optional */ }
    if (!stillHere()) return;
    setConversations(prev => prev.filter(c => c.id !== convId));
    if (activeConversationId !== convId || request !== conversationRequest.current) return;
    const next = conversations.filter(c => c.id !== convId)
      .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
    if (next) {
      void handleSelectConversation(next.id);
    } else {
      // Never leave the composer attached to a deleted session, even when
      // the request for a fresh session fails.
      setActiveConversationId(null);
      setMessages([]);
      void handleCreateConversation(true);
    }
  };

  const selectSources = (ids: string[]) => {
    if (!activeSubject) return;
    const selected = new Set(ids);
    const ready = sources.filter((s) => s.status === 'ready');
    setSelectedSourceIds(ready.filter((s) => selected.has(s.id)).map((s) => s.id));
    try {
      const excluded = ready.filter((s) => !selected.has(s.id)).map((s) => s.id);
      localStorage.setItem(`notebookspace_excluded_${activeSubject.id}`, JSON.stringify(excluded));
    } catch { /* selection remains available in memory */ }
  };

  const starterRequest = useRef(0);
  const refreshStarters = async (subjectId: string) => {
    const request = ++starterRequest.current;
    const suggestions = await api.getStarterQuestions(subjectId).catch(() => []);
    if (stillHere() && request === starterRequest.current) setStarterQuestions(suggestions);
  };

  // Opening a notebook during an import can capture a processing row with no
  // upload promise in this tab. Refresh just those rows until they settle.
  const pendingSources = sources.filter(processing).map((s) => s.id).join(',');
  useEffect(() => {
    const id = activeSubject?.id;
    if (!pendingSources || !id || route.subjectId !== id) return;
    const pending = new Set(pendingSources.split(','));
    let cancelled = false;
    let checking = false;
    let delay = 1500;
    let timer: number;
    const check = async () => {
      if (document.hidden || checking || cancelled) return;
      checking = true;
      try {
        const rows = await api.getSources(id);
        if (cancelled) return;
        const fresh = new Map(rows.map((s) => [s.id, s]));
        const settled = [...pending].filter((key) => !fresh.has(key) || !processing(fresh.get(key)!));
        if (settled.length) {
          const ready = initialSelection(id, rows.filter((s) => settled.includes(s.id)));
          setSources((prev) => prev.flatMap((s) => processing(s) && pending.has(s.id) ? fresh.get(s.id) ?? [] : s));
          setSelectedSourceIds((prev) => [...new Set([...prev, ...ready])]);
          void refreshStarters(id);
          return;
        }
      } catch (error) {
        if (error instanceof ApiError && [401, 404].includes(error.status)) return;
      } finally {
        checking = false;
      }
      delay = Math.min(delay * 2, 15_000);
      if (!cancelled) timer = window.setTimeout(check, delay);
    };
    const resume = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void check();
    };
    timer = window.setTimeout(check, delay);
    document.addEventListener('visibilitychange', resume);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [route, activeSubject?.id, pendingSources]);

  // A 200 response can carry a failed source. Keep the row for Retry, leave it
  // out of the selection and surface the error without discarding pasted text.
  const receiveSource = (source: Source) => {
    if (!stillHere()) return;
    const autoSelect = initialSelection(source.subject_id, [source]).length > 0;
    setSources((prev) => [source, ...prev.filter((s) => s.id !== source.id)]);
    setSelectedSourceIds((prev) => {
      if (source.status !== 'ready') return prev.filter((id) => id !== source.id);
      if (prev.includes(source.id) || !autoSelect) return prev;
      return [...prev, source.id];
    });
    void refreshStarters(source.subject_id);
    if (source.status === 'failed') throw new Error(source.error_message || 'Could not process this source.');
  };

  const handleUploadFiles = async (files: File[]) => {
    if (!activeSubject) return;
    for (const file of files) receiveSource(await api.uploadSource(activeSubject.id, file));
  };

  const handlePasteText = async (title: string, text: string) => {
    if (activeSubject) receiveSource(await api.pasteSource(activeSubject.id, title, text));
  };

  const handleAddUrl = async (url: string, title?: string) => {
    if (activeSubject) receiveSource(await api.urlSource(activeSubject.id, url, title));
  };

  const changeSource = async (reviewed: Source, submit: () => Promise<Source | void>) => {
    if (activeSubject?.id !== reviewed.subject_id || !stillHere()) return;
    const { id, subject_id } = reviewed;
    const apply = (latest?: Source) => {
      if (!stillHere()) return;
      // A delayed response must not undo a subsequent replacement or rename.
      setSources(prev => prev.flatMap(s => {
        if (s.id !== id || s.updated_at !== reviewed.updated_at) return [s];
        return latest ? [{ ...s, ...latest }] : [];
      }));
      if (latest?.status !== 'ready') {
        setSelectedSourceIds(prev => prev.filter(key => key !== id));
      } else if (reviewed.status !== 'ready' && initialSelection(subject_id, [latest]).length) {
        setSelectedSourceIds(prev => prev.includes(id) ? prev : [...prev, id]);
      }
      void refreshStarters(subject_id);
    };
    let updated: Source | void;
    try {
      updated = await submit();
    } catch (err) {
      // Only drop a missing source after the list confirms it is gone. Also
      // reconcile a lost response without retrying a write on the user's behalf.
      if (stillHere() && (!(err instanceof ApiError) || err.status === 404 || err.status === 409)) {
        const list = await api.getSources(subject_id).catch(() => null);
        if (list) apply(list.find(s => s.id === id));
      }
      throw err;
    }
    apply(updated || undefined);
    if (updated?.status === 'failed') throw new Error(updated.error_message || 'Could not process this source.');
  };

  const handleRenameSource = (s: Source, title: string) =>
    changeSource(s, () => api.renameSource(s.subject_id, s.id, title, s.updated_at));
  const handleDeleteSource = (s: Source) =>
    changeSource(s, () => api.deleteSource(s.subject_id, s.id, s.updated_at));
  const handleRetrySource = (s: Source) =>
    changeSource(s, () => api.retrySource(s.subject_id, s.id, s.updated_at));
  const handleReplaceSource = (s: Source, file: File) =>
    changeSource(s, () => api.replaceSource(s.subject_id, s.id, file, s.updated_at));

  // Send grounded chat message
  const handleSendMessage = async (
    queryText: string,
    options?: { is_retry?: boolean; retry_message_id?: string }
  ) => {
    if (!activeSubject || !activeConversationId || chatLoading || historyLoading || historyError || chatAbortRef.current) return;
    const trimmed = queryText.trim();
    if (!trimmed) return;

    lastSendTimeRef.current = Date.now();

    try { localStorage.removeItem(`notebookspace_stopped_${activeConversationId}`); } catch { /* optional */ }

    const last = messages[messages.length - 1];
    // Sending the restored composer text and clicking Retry both replay the
    // same interrupted request. A fresh question gets a distinct ID.
    const repeat = !options?.is_retry && last?.id.startsWith('error-') && last.request_id
      && messages[messages.length - 2]?.content === trimmed;
    const target = repeat ? last : messages.find((m) => m.id === options?.retry_message_id);
    const requestId = target?.request_id ?? (options?.is_retry ? undefined : newRequestId());
    const localTurn = target?.request_id && /^(error|stopped)-/.test(target.id);
    const replay = localTurn && target?.id.startsWith('error-')
      && selectedSourceIds.length === target.selected_source_ids.length
      && selectedSourceIds.every((id) => target.selected_source_ids.includes(id));
    retryInFlight.current = !!target || !!options?.is_retry;
    if (!retryInFlight.current) {
      // Optimistic user turn only if not retrying
      const tempUserMsg: MessageItem = {
        id: `temp-${requestId ?? Date.now()}`,
        request_id: requestId,
        conversation_id: activeConversationId,
        user_id: currentUser?.id || '',
        role: 'user',
        content: trimmed,
        citations: [],
        conflicts: [],
        conflict_detected: false,
        abstained: false,
        retrieved: [],
        selected_source_ids: selectedSourceIds,
        source_versions: {},
        tokens: { input: 0, output: 0, total: 0 },
        latency: 0,
        created_at: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, tempUserMsg]);
    }
    setChatLoading(true);

    const controller = new AbortController();
    chatAbortRef.current = controller;

    try {
      const answer = await api.sendMessage(
        activeSubject.id,
        activeConversationId,
        trimmed,
        selectedSourceIds,
        controller.signal,
        {
          request_id: requestId,
          is_retry: localTurn ? !replay : options?.is_retry,
          retry_message_id: localTurn ? undefined : options?.retry_message_id,
        }
      );
      if (controller.signal.aborted) return;
      // A failed refresh must not turn a successfully persisted answer into a
      // retryable error (which could submit the same question twice).
      const [msgs, convs] = await Promise.all([
        api.getMessages(activeSubject.id, activeConversationId).catch(() => null),
        api.getConversations(activeSubject.id).catch(() => null),
      ]);
      if (controller.signal.aborted) return;
      if (msgs) {
        setMessages(msgs);
      } else {
        setMessages((prev) => {
          const next = prev.map((m) => {
            if (m.id === target?.id) return answer;
            if (requestId && m.role === 'user' && m.request_id === requestId && answer.question_id) {
              return { ...m, id: answer.question_id };
            }
            return m;
          });
          return target ? next : [...next, answer];
        });
      }
      if (convs) setConversations(convs);
    } catch (err: any) {
      if (controller.signal.aborted) return;
      if (options?.is_retry || target) throw err;
      // Inline error on failed question with Retry button
      const errorMsg: MessageItem = {
        id: `error-${requestId ?? Date.now()}`,
        request_id: requestId,
        conversation_id: activeConversationId,
        user_id: currentUser?.id || '',
        role: 'assistant',
        content: err.message || 'Unable to generate response. Service temporarily unavailable.',
        abstained: false,
        abstain_reason: 'generation_failed',
        citations: [],
        conflicts: [],
        conflict_detected: false,
        retrieved: [],
        selected_source_ids: selectedSourceIds,
        source_versions: {},
        tokens: { input: 0, output: 0, total: 0 },
        latency: 0,
        created_at: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, errorMsg]);
      // Re-throw so composer in SubjectWorkspaceView preserves question text
      throw err;
    } finally {
      if (chatAbortRef.current === controller) {
        setChatLoading(false);
        chatAbortRef.current = null;
      }
    }
  };

  const handleStopGeneration = () => {
    if (Date.now() - lastSendTimeRef.current < 500) {
      return;
    }
    if (!chatAbortRef.current) return;
    chatAbortRef.current.abort();
    chatAbortRef.current = null;
    setChatLoading(false);
    if (retryInFlight.current) return;
    if (activeSubject && activeConversationId) {
      const requestId = messages[messages.length - 1]?.request_id;
      if (!requestId) {
        try {
          const question = messages[messages.length - 1]?.content;
          const previousId = messages[messages.length - 2]?.id;
          localStorage.setItem(`notebookspace_stopped_${activeConversationId}`, JSON.stringify({ question, previousId }));
        } catch { /* optional */ }
      }
      const stoppedMsg: MessageItem = {
        id: `stopped-${requestId ?? Date.now()}`,
        request_id: requestId,
        conversation_id: activeConversationId,
        user_id: currentUser?.id || '',
        role: 'assistant',
        content: 'Generation stopped by user.',
        abstained: true,
        abstain_reason: 'stopped',
        citations: [],
        conflicts: [],
        conflict_detected: false,
        retrieved: [],
        selected_source_ids: selectedSourceIds,
        source_versions: {},
        tokens: { input: 0, output: 0, total: 0 },
        latency: 0,
        created_at: new Date().toISOString(),
      };
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.role === 'assistant') {
          return [...prev.slice(0, -1), stoppedMsg];
        }
        return [...prev, stoppedMsg];
      });
      if (requestId) {
        const request = conversationRequest.current;
        void api.stopTurn(activeSubject.id, activeConversationId, requestId).then(async (result) => {
          if (request !== conversationRequest.current || !stillHere()) return;
          // If the API had already finished, reflect its saved answer. Only
          // reconcile the interrupted pair, never a more recent question.
          const answer = result.abstain_reason === 'stopped'
            ? { ...stoppedMsg, id: result.id, request_id: undefined }
            : (await api.getMessages(activeSubject.id, activeConversationId)).find((m) => m.id === result.id);
          if (!answer || request !== conversationRequest.current || !stillHere()) return;
          setMessages((prev) => {
            if (!prev.some((m) => m.id === stoppedMsg.id)) return prev;
            return prev.map((m) => {
              if (m.id === stoppedMsg.id) return answer;
              if (m.role === 'user' && m.request_id === requestId) return { ...m, id: result.question_id };
              return m;
            });
          });
          void refreshSession(activeConversationId, messages.length + 1);
        }).catch(() => {
          // An aborted POST may never have reached the API. Keep the local
          // placeholder so it can still be removed or retried by request ID.
        });
      }
    }
  };

  // Keep the thread intact until the server has committed the deletion.
  const removeMessages = async (ids?: string[]) => {
    if (!activeSubject || !activeConversationId || historyLoading || historyError || chatLoading) return;
    const request = ++conversationRequest.current;
    setHistoryLoading(true);
    try {
      const stored = (ids ?? messages.map(m => m.id)).filter(id => !/^(temp|stopped|error)-/.test(id));
      const pending = ids && messages.find((m) => ids.includes(m.id) && m.id.startsWith('temp-'));
      if (!ids) {
        await api.clearHistory(activeSubject.id, activeConversationId, stored);
      } else if (pending?.request_id) {
        await api.deleteRequestedTurn(activeSubject.id, activeConversationId, pending.request_id);
      } else {
        await api.deleteMessages(activeSubject.id, activeConversationId, stored);
      }
      if (!stillHere()) return;
      const remaining = ids ? messages.filter((m) => !ids.includes(m.id)) : [];
      const count = remaining.filter((m) => !/^(temp|stopped|error)-/.test(m.id)).length;
      const first = messages.find((m) => m.role === 'user');
      const next = remaining.find((m) => m.role === 'user');
      setConversations((prev) => prev.map((c) => {
        if (c.id !== activeConversationId) return c;
        const rename = first && first !== next && c.title === questionTitle(first);
        const title = rename ? (next ? questionTitle(next) : 'New Conversation') : c.title;
        return { ...c, title, message_count: count };
      }));
      if (request === conversationRequest.current) {
        setMessages(remaining);
        void refreshSession(activeConversationId, count);
      }
      if (!ids || messages.some((m) => ids.includes(m.id) && m.abstain_reason === 'stopped')) {
        try { localStorage.removeItem(`notebookspace_stopped_${activeConversationId}`); } catch { /* optional */ }
      }
    } catch (err) {
      if (!stillHere() || request !== conversationRequest.current) return;
      if (err instanceof ApiError && err.status === 409) {
        alert('This chat changed. Nothing was deleted. Review the latest messages before trying again.');
        await refreshSession(activeConversationId);
      } else {
        alert('Could not delete these messages. Please try again.');
      }
    } finally {
      if (request === conversationRequest.current) setHistoryLoading(false);
    }
  };

  const handleDeleteMessage = async (msgId: string) => {
    const idx = messages.findIndex((m) => m.id === msgId);
    if (idx < 0) return;
    const first = messages[idx].role === 'assistant' && messages[idx - 1]?.role === 'user' ? idx - 1 : idx;
    const pair = messages[first].role === 'user' && messages[first + 1]?.role === 'assistant';
    await removeMessages(messages.slice(first, first + (pair ? 2 : 1)).map((m) => m.id));
  };

  // Each endpoint returns a whole notebook snapshot. Merge only the fields
  // it wrote, so a delayed rename cannot revert later settings or an archive.
  const applySubjectUpdate = (
    updated: Subject,
    changes: Partial<Pick<Subject, 'name' | 'course_code' | 'description' | 'settings' | 'is_archived'>>
  ) => {
    invalidateNotebook(updated.id);
    const merge = (item: Subject) => {
      if (item.id !== updated.id) return item;
      const next = { ...item };
      if (changes.name !== undefined) next.name = updated.name;
      if (changes.course_code !== undefined) next.course_code = updated.course_code;
      if (changes.description !== undefined) next.description = updated.description;
      if (changes.settings !== undefined) next.settings = updated.settings;
      if (changes.is_archived !== undefined) next.is_archived = updated.is_archived;
      if (Date.parse(updated.updated_at) > Date.parse(item.updated_at)) next.updated_at = updated.updated_at;
      return next;
    };
    setSubjects((prev) => prev.map(merge));
    setActiveSubject((prev) => prev && merge(prev));
  };

  const handleUpdateSettings = async (settings: SubjectSettings) => {
    if (!activeSubject) return;
    applySubjectUpdate(await api.updateSubject(activeSubject.id, { settings }), { settings });
  };

  // Notes
  const handleCreateNote = async (
    title: string, content: string, requestId?: string, source?: Pick<Note, 'is_saved_answer' | 'citations'>,
  ): Promise<Note | void> => {
    if (!activeSubject) return;
    const note = await api.createNote(activeSubject.id, {
      title, content, request_id: requestId,
      is_saved_answer: source?.is_saved_answer, citations: source?.citations,
    });
    if (stillHere()) setNotes((prev) => [note, ...prev.filter((n) => n.id !== note.id)]);
    // A replayed create can return an existing note edited elsewhere since
    // we lost the first response. Never overwrite that edit on a retry.
    if (requestId && (note.title !== title || note.content !== content)) throw new NoteConflict(note);
    return note;
  };

  const handleSaveAnswerAsNote = async (msg: MessageItem) => {
    if (!activeSubject) return;
    const msgIdx = messages.findIndex((m) => m.id === msg.id);
    const prevUser = [...messages.slice(0, msgIdx)].reverse().find((m) => m.role === 'user');
    const title = prevUser?.content?.trim() || (msg.citations?.[0]?.file
      ? `Answer from ${msg.citations[0].file}`
      : `Answer: ${msg.content.slice(0, 30)}...`);
    const questionTitle = Array.from(title).slice(0, 200).join('');

    // Idempotent: prevent duplicate note creation on double-save
    const alreadySaved = notes.find(
      (n) => n.is_saved_answer && n.content === msg.content && n.title === questionTitle
    );
    if (alreadySaved) {
      return;
    }

    const note = await api.createNote(activeSubject.id, {
      title: questionTitle,
      content: msg.content,
      request_id: msg.id,
      is_saved_answer: true,
      citations: msg.citations,
    });
    if (stillHere()) setNotes((prev) => [note, ...prev.filter((n) => n.id !== note.id)]);
  };

  const syncNoteConflict = (noteId: string, error: unknown): never => {
    if (stillHere() && error instanceof NoteConflict) {
      const current = error.current;
      setNotes((prev) => current
        ? prev.map((n) => n.id === noteId ? current : n)
        : prev.filter((n) => n.id !== noteId));
    }
    throw error;
  };

  const handleUpdateNote = async (noteId: string, title: string, content: string, expectedUpdatedAt: string) => {
    if (!activeSubject) return;
    const updated = await api.updateNote(activeSubject.id, noteId, {
      title, content, expected_updated_at: expectedUpdatedAt,
    }).catch((error) => syncNoteConflict(noteId, error));
    if (stillHere()) setNotes((prev) => prev.map((n) => (n.id === noteId ? updated : n)));
    return updated;
  };

  const handleDeleteNote = async (noteId: string, expectedUpdatedAt: string) => {
    if (!activeSubject) return;
    await api.deleteNote(activeSubject.id, noteId, expectedUpdatedAt)
      .catch((error) => syncNoteConflict(noteId, error));
    if (stillHere()) setNotes((prev) => prev.filter((n) => n.id !== noteId));
  };

  // Subject CRUD for Dashboard
  const handleCreateSubject = async (data: { name: string; course_code?: string; description?: string; settings?: Record<string, any> }) => {
    const subj = await api.createSubject(data);
    if (!stillHere()) return;
    setSubjects((prev) => [subj, ...prev]);
    navigateTo('workspace', subj.id);
  };

  // The sample notebook is three real stages; each is shown as it runs so a cold start reads as progress.
  const [sampleProgress, setSampleProgress] = useState<SampleProgressState | null>(null);
  const sampleRunRef = useRef<AbortController | null>(null);
  const sampleTarget = useRef<Pick<Subject, 'id' | 'updated_at'>>();
  const dismissSampleProgress = () => {
    sampleRunRef.current?.abort();
    sampleRunRef.current = null;
    setSampleProgress(null);
  };
  useEffect(() => {
    setSampleProgress(null);
    return () => {
      sampleRunRef.current?.abort();
      sampleRunRef.current = null;
    };
  }, [route]);
  const handleCreateSampleSubject = async (replace?: Pick<Subject, 'id' | 'updated_at'>) => {
    if (sampleRunRef.current) return;
    sampleTarget.current = replace;
    const replaceId = replace?.id;
    const run = new AbortController();
    sampleRunRef.current = run;
    const live = () => sampleRunRef.current === run && stillHere();
    const startedAt = Date.now();
    const doneAt: number[] = [];
    let step = 1;
    const show = (error: string | null = null, retryable = true) => {
      if (live()) setSampleProgress({ step, error, retryable, startedAt, doneAt: [...doneAt] });
    };
    try {
      show();
      await backendHealth.whenReady(run.signal);
      if (!live()) return;
      doneAt.push(Date.now());
      step = 2;
      show();
      const subj = await api.createSampleSubject(replaceId, replace?.updated_at);
      if (replaceId) {
        invalidateNotebook(replaceId);
        clearNotebookDrafts(currentUser?.id, replaceId);
      }
      if (!live()) return;
      doneAt.push(Date.now());
      step = 3;
      show();
      try {
        await api.getRetrievalMap(subj.id, { signal: AbortSignal.timeout(2500) });
      } catch {
        // The projection is recomputed when the inspector opens; do not block the notebook on it.
      }
      doneAt.push(Date.now());
      if (!live()) return;
      setSubjects((prev) => [subj, ...prev.filter((s) => s.id !== replaceId && s.id !== subj.id)]);
      setSampleProgress(null);
      navigateTo('workspace', subj.id);
    } catch (err: any) {
      if (live() && replaceId && err instanceof ApiError && [404, 409].includes(err.status)) {
        invalidateNotebook(replaceId);
        retryLoad();
        show(err.status === 409 ? 'This sample changed. Review it before resetting it.'
          : 'This sample is no longer available. Check the refreshed notebook list.', false);
      } else {
        show(err?.message || 'The sample notebook could not be created.');
      }
    } finally {
      if (sampleRunRef.current === run) sampleRunRef.current = null;
    }
  };

  const handleUpdateSubject = async (
    subjId: string,
    data: { name?: string; course_code?: string; description?: string }
  ) => {
    applySubjectUpdate(await api.updateSubject(subjId, data), data);
  };

  const handleArchiveSubject = async (subjId: string) => {
    applySubjectUpdate(await api.archiveSubject(subjId), { is_archived: true });
  };

  const handleRestoreSubject = async (subjId: string) => {
    applySubjectUpdate(await api.restoreSubject(subjId), { is_archived: false });
  };

  const handleDeleteSubject = async (subjId: string, expectedUpdatedAt: string) => {
    try {
      await api.deleteSubject(subjId, expectedUpdatedAt);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        invalidateNotebook(subjId);
        if (stillHere() && route.view === 'notebooks') retryLoad();
      }
      // A retry after a lost response may find the notebook already gone.
      // Confirm it through the list before forgetting this tab's drafts.
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      const notebooks = await api.getSubjects(true);
      if (notebooks.some((n) => n.id === subjId)) throw error;
    }
    clearNotebookDrafts(currentUser?.id, subjId);
    clearPrefetchCache();
    setSubjects((prev) => prev.filter((s) => s.id !== subjId));
    if (stillHere() && route.subjectId === subjId) navigateTo('notebooks');
  };

  const handleResetWorkspace = async () => {
    try {
      const session = await api.resetGuestSession();
      clearNotebookDrafts(currentUser?.id);
      clearPrefetchCache();
      setCurrentUser(session.user);
      setSubjects([]);
      navigateTo('notebooks');
    } catch {
      alert('Could not start a new workspace. Your current workspace is still available.');
    }
  };

  // --------------------------------------------------------------------------
  // STANDALONE PUBLIC DEMO ASSISTANT (Preserved & Verified)
  // --------------------------------------------------------------------------
  const [demoMessages, setDemoMessages] = useState<ChatMessage[]>([]);
  const [demoQuestion, setDemoQuestion] = useState('');
  const [demoLoading, setDemoLoading] = useState(false);
  const [demoSelectedCitation, setDemoSelectedCitation] = useState<ActiveCitation | null>(null);
  const [demoPassages, setDemoPassages] = useState<PassageItem[]>([]);
  const [demoPassageLoading, setDemoPassageLoading] = useState(false);
  const [demoPassageFailed, setDemoPassageFailed] = useState(false);
  const [isDemoSourceOpen, setIsDemoSourceOpen] = useState(false);
  const [demoDocuments, setDemoDocuments] = useState<DocumentItem[]>([]);
  const [demoDocumentStatus, setDemoDocumentStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [demoConnecting, setDemoConnecting] = useState(false);
  const [demoUploadFile, setDemoUploadFile] = useState<File | null>(null);
  const [demoUploading, setDemoUploading] = useState(false);
  const [demoUploadMsg, setDemoUploadMsg] = useState<string | null>(null);
  const [isDemoSidebarOpenMobile, setIsDemoSidebarOpenMobile] = useState(false);
  const demoSidebarIsDrawer = useMediaQuery('(max-width: 1024px)');
  const demoPassageIsSheet = useMediaQuery('(max-width: 768px)');

  useEffect(() => {
    if (!demoSidebarIsDrawer) setIsDemoSidebarOpenMobile(false);
  }, [demoSidebarIsDrawer]);

  const demoPassageReqId = useRef(0);
  const demoAsk = useRef<AbortController | null>(null);
  const demoDocumentRequest = useRef<AbortController | null>(null);
  const demoTurn = useRef(0);
  const demoThreadBottomRef = useRef<HTMLDivElement>(null);
  const demoLatestTurnRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (demoLatestTurnRef.current && typeof demoLatestTurnRef.current.scrollIntoView === 'function') {
      demoLatestTurnRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [demoMessages, demoLoading]);

  const fetchDemoDocuments = async () => {
    demoDocumentRequest.current?.abort();
    const controller = new AbortController();
    demoDocumentRequest.current = controller;
    setDemoDocumentStatus('loading');
    setDemoConnecting(false);
    const notice = window.setTimeout(() => {
      if (demoDocumentRequest.current === controller) setDemoConnecting(true);
    }, 4000);
    const timeout = window.setTimeout(() => controller.abort(), 90_000);
    try {
      const res = await fetch(`${API_BASE_URL}/documents`, { signal: controller.signal });
      if (!res.ok) throw new Error('Documents unavailable');
      const data = await res.json();
      if (!Array.isArray(data) || data.some((doc) => typeof doc?.file_name !== 'string' || !doc.file_name.trim())) {
        throw new Error('Invalid document list');
      }
      if (controller.signal.aborted) throw new Error('Document request stopped');
      setDemoDocuments(data);
      setDemoDocumentStatus('ready');
    } catch {
      if (demoDocumentRequest.current === controller) setDemoDocumentStatus('error');
    } finally {
      window.clearTimeout(notice);
      window.clearTimeout(timeout);
      if (demoDocumentRequest.current === controller) {
        demoDocumentRequest.current = null;
        setDemoConnecting(false);
      }
    }
  };

  const clearDemoSource = () => {
    ++demoPassageReqId.current;
    setDemoSelectedCitation(null);
    setDemoPassages([]);
    setDemoPassageLoading(false);
    setDemoPassageFailed(false);
    setIsDemoSourceOpen(false);
  };

  const handleDemoNewChat = () => {
    demoAsk.current?.abort();
    demoAsk.current = null;
    setDemoLoading(false);
    setDemoMessages([]);
    setDemoQuestion('');
    clearDemoSource();
    setIsDemoSidebarOpenMobile(false);
  };

  const stopDemoAsk = () => {
    const pending = demoMessages[demoMessages.length - 1];
    if (!demoAsk.current || !pending?.loading) return;
    demoAsk.current.abort();
    demoAsk.current = null;
    setDemoLoading(false);
    setDemoQuestion(pending.questionText ?? '');
    setDemoMessages((prev) => prev[prev.length - 1]?.id === pending.id ? prev.slice(0, -2) : prev);
  };

  useEffect(() => {
    if (route.view !== 'demo') return;
    void fetchDemoDocuments();
    return () => {
      demoDocumentRequest.current?.abort();
      demoDocumentRequest.current = null;
      handleDemoNewChat();
    };
  }, [route.view]);

  const loadDemoPassage = async (messageId: string, citation: Citation) => {
    const reqId = ++demoPassageReqId.current;
    setDemoSelectedCitation({ ...citation, messageId });
    setDemoPassageLoading(true);
    setDemoPassageFailed(false);
    try {
      const data = await api.getPassages(citation.file, citation.page);
      if (reqId !== demoPassageReqId.current) return;
      if (!Array.isArray(data) || data.some((item) => typeof (item?.text ?? item?.chunk_text) !== 'string')) {
        throw new Error('Invalid passage');
      }
      setDemoPassages(data);
    } catch {
      if (reqId !== demoPassageReqId.current) return;
      setDemoPassages([]);
      setDemoPassageFailed(true);
    } finally {
      if (reqId === demoPassageReqId.current) setDemoPassageLoading(false);
    }
  };

  const handleDemoSelectCitation = (cit: Citation, messageId?: string) => {
    const targetMsgId =
      messageId || demoSelectedCitation?.messageId || demoActiveMessage?.id || '';
    setIsDemoSourceOpen(true);
    loadDemoPassage(targetMsgId, cit);
  };

  const executeDemoAsk = async (queryText: string) => {
    const trimmed = queryText.trim();
    if (!trimmed || demoAsk.current) return;

    const controller = new AbortController();
    demoAsk.current = controller;
    clearDemoSource();
    const turn = ++demoTurn.current;
    const userMessageId = `user-${turn}`;
    const assistantMessageId = `asst-${turn}`;

    setDemoMessages((prev) => [
      ...prev,
      { id: userMessageId, role: 'user', content: trimmed },
      { id: assistantMessageId, role: 'assistant', loading: true, questionText: trimmed },
    ]);
    setDemoQuestion('');
    setDemoLoading(true);

    // Leave room for a cold start and both provider attempts. Never resubmit
    // automatically: a delayed request might already have reached the model.
    const timeout = window.setTimeout(() => controller.abort(), 180_000);
    try {
      const res = await fetch(`${API_BASE_URL}/ask`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: trimmed, k: 5 }),
      });

      if (!res.ok) {
        const errData = typeof res.json === 'function' ? await res.json().catch(() => ({})) : {};
        throw new Error(apiErrorMessage(errData?.detail, `Server returned status ${res.status}`));
      }

      const data: AskResponse = await res.json().catch(() => null);
      if (controller.signal.aborted || !isDemoAnswer(data)) throw new Error('Could not read the answer. Please try again.');
      setDemoMessages((prev) =>
        prev.map((msg) =>
          msg.id === assistantMessageId
            ? { ...msg, loading: false, result: data, error: null }
            : msg
        )
      );

      const first = demoCitations(data)[0];
      if (first && window.innerWidth > 768) {
        setIsDemoSourceOpen(true);
        void loadDemoPassage(assistantMessageId, first);
      }
    } catch (err: any) {
      if (demoAsk.current !== controller) return;
      const error = controller.signal.aborted
        ? 'The answer took too long. Your question is ready to try again.'
        : err.message || 'Could not get an answer. Please try again.';
      setDemoQuestion((current) => current || trimmed);
      setDemoMessages((prev) =>
        prev.map((msg) =>
          msg.id === assistantMessageId
            ? { ...msg, loading: false, error, result: null }
            : msg
        )
      );
    } finally {
      window.clearTimeout(timeout);
      if (demoAsk.current === controller) {
        demoAsk.current = null;
        setDemoLoading(false);
      }
    }
  };

  const handleDemoUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isDemoMode) {
      setDemoUploadMsg('Error: Upload is disabled in demo mode.');
      return;
    }
    if (!demoUploadFile) return;

    setDemoUploading(true);
    setDemoUploadMsg(null);
    const formData = new FormData();
    formData.append('file', demoUploadFile);

    try {
      const res = await fetch(`${API_BASE_URL}/upload`, {
        method: 'POST',
        body: formData,
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(apiErrorMessage(errData?.detail, 'Upload failed'));
      }
      const data = await res.json();
      setDemoUploadMsg(`Successfully uploaded ${data.file_name}: stored ${data.chunks_stored} chunk(s).`);
      setDemoUploadFile(null);
      fetchDemoDocuments();
    } catch (err: any) {
      setDemoUploadMsg(`Error: ${err.message}`);
    } finally {
      setDemoUploading(false);
    }
  };

  const demoActiveMessage = demoSelectedCitation
    ? demoMessages.find((m) => m.id === demoSelectedCitation.messageId)
    : [...demoMessages]
        .reverse()
        .find((m) => m.result && (m.result.citations?.length || m.result.conflicts?.length));

  const demoActiveCitations = demoCitations(demoActiveMessage?.result);

  const demoActiveRetrieved = demoActiveMessage?.result?.retrieved || [];

  return (
    <div className="app-shell">
      {/* RENDER ACTIVE ROUTE VIEW */}
      {route.view === 'demo' ? (
        /* Standalone Public Demo View */
        <div className="chat-app-root">
          {isDemoSidebarOpenMobile && (
            <div
              className="sidebar-overlay"
              onClick={() => setIsDemoSidebarOpenMobile(false)}
              aria-hidden="true"
            />
          )}

          <Sidebar
            documents={demoDocuments}
            documentStatus={demoDocumentStatus}
            onRetryDocuments={fetchDemoDocuments}
            isDemoMode={true}
            onNewChat={handleDemoNewChat}
            onUpload={handleDemoUpload}
            uploadFile={demoUploadFile}
            setUploadFile={setDemoUploadFile}
            uploading={demoUploading}
            uploadMsg={demoUploadMsg}
            isOpenMobile={isDemoSidebarOpenMobile}
            onCloseMobile={() => setIsDemoSidebarOpenMobile(false)}
          />

          <div className="chat-main-area">
            <header className="chat-header">
              <div className="chat-header-left">
                <button
                  type="button"
                  className="btn-icon mobile-menu-btn"
                  onClick={() => setIsDemoSidebarOpenMobile(true)}
                  aria-label="Open sidebar menu"
                  aria-expanded={isDemoSidebarOpenMobile}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <line x1="3" y1="12" x2="21" y2="12" />
                    <line x1="3" y1="6" x2="21" y2="6" />
                    <line x1="3" y1="18" x2="21" y2="18" />
                  </svg>
                </button>
                <span className="chat-header-title">NotebookSpace</span>
              </div>
              <div className="chat-header-right">
                <span className="demo-pill" data-testid="demo-pill">
                  Public demo
                </span>
                <button
                  type="button"
                  className="btn-icon mobile-new-btn"
                  onClick={handleDemoNewChat}
                  aria-label="New conversation"
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                </button>
              </div>
            </header>

            {demoConnecting && (
              <p className="demo-connection" role="status">Connecting to the demo. The first visit after a break can take about a minute.</p>
            )}
            {demoMessages.length === 0 ? (
              <main className="empty-state-scroll-container">
                <div className="empty-state-centered-box">
                  <div className="empty-state-brand-mark" aria-hidden="true">
                    <span className="brand-logo-letter empty-state-logo-letter">N</span>
                  </div>
                  <h1 className="empty-state-heading">What would you like to understand?</h1>
                  <p className="empty-state-subtext">
                    Ask about your course. Every answer starts with your sources.
                  </p>
                  <div className="starter-chips-container" role="group" aria-label="Starter questions">
                    <button
                      type="button"
                      className="starter-chip-btn"
                      onClick={() => {
                        setDemoQuestion('What is the grade breakdown for this course?');
                        executeDemoAsk('What is the grade breakdown for this course?');
                      }}
                    >
                      Grade breakdown
                    </button>
                    <button
                      type="button"
                      className="starter-chip-btn"
                      onClick={() => {
                        setDemoQuestion('Where is the lecture room and when does class meet?');
                        executeDemoAsk('Where is the lecture room and when does class meet?');
                      }}
                    >
                      Lecture room
                    </button>
                    <button
                      type="button"
                      className="starter-chip-btn"
                      onClick={() => {
                        executeDemoAsk('What is the midterm examination date according to the syllabus and the announcement?');
                      }}
                    >
                      Midterm date change
                    </button>
                  </div>
                  <Composer
                    question={demoQuestion}
                    placeholder="Ask about this course…"
                    setQuestion={setDemoQuestion}
                    onSubmit={(e) => {
                      e.preventDefault();
                      executeDemoAsk(demoQuestion);
                    }}
                    loading={demoLoading}
                  />
                </div>
              </main>
            ) : (
              <>
                <main className="thread-scroll-container">
                  <div className="thread-content-max">
                    <div className="thread-messages-list">
                      {demoMessages.map((msg, idx) => (
                        <div
                          key={msg.id}
                          ref={idx === demoMessages.length - 1 ? demoLatestTurnRef : undefined}
                          className={`thread-turn turn-${msg.role}`}
                        >
                          {msg.role === 'user' ? (
                            <div className="user-message-bubble">{msg.content}</div>
                          ) : (
                            <AssistantMessage
                              messageId={msg.id}
                              loading={msg.loading}
                              error={msg.error}
                              result={msg.result}
                              searchedQuery={msg.questionText}
                              selectedCitation={demoSelectedCitation}
                              onSelectCitation={(cit, mId) =>
                                handleDemoSelectCitation(cit, mId || msg.id)
                              }
                            />
                          )}
                        </div>
                      ))}
                      <div ref={demoThreadBottomRef} />
                    </div>
                  </div>
                </main>
                <Composer
                  question={demoQuestion}
                  placeholder="Ask about this course…"
                  setQuestion={setDemoQuestion}
                  onSubmit={(e) => {
                    e.preventDefault();
                    executeDemoAsk(demoQuestion);
                  }}
                  loading={demoLoading}
                  onStop={stopDemoAsk}
                />
              </>
            )}
          </div>

          {isDemoSourceOpen && demoPassageIsSheet && (
            <div className="sidebar-overlay" aria-hidden="true" onClick={clearDemoSource} />
          )}
          <SourcePanel
            modal={demoPassageIsSheet}
            selectedCitation={demoSelectedCitation}
            citations={demoActiveCitations}
            passages={demoPassages}
            passageLoading={demoPassageLoading}
            passageFailed={demoPassageFailed}
            retrieved={demoActiveRetrieved as any}
            onSelectCitation={(cit) => {
              const targetMsgId = demoSelectedCitation?.messageId || demoActiveMessage?.id;
              if (targetMsgId) {
                handleDemoSelectCitation(cit, targetMsgId);
              }
            }}
            onClose={clearDemoSource}
            isOpen={isDemoSourceOpen}
          />
        </div>
      ) : (
        /* NotebookLM-Style Unified Shell */
        <DashboardView
          subjects={subjects}
          workspaceMode={route.view === 'workspace'}
          loading={subjectsLoading}
          loadError={loadError}
          onRetryLoad={retryLoad}
          activeSubjectId={activeSubject?.id}
          currentUser={currentUser}
          onOpenSubject={(id) => navigateTo('workspace', id)}
          onCreateSubject={handleCreateSubject}
          onCreateSampleSubject={handleCreateSampleSubject}
          onUpdateSubject={handleUpdateSubject}
          onArchiveSubject={handleArchiveSubject}
          onRestoreSubject={handleRestoreSubject}
          onDeleteSubject={handleDeleteSubject}
          onResetWorkspace={handleResetWorkspace}
          isMobileSidebarOpen={isMobileNotebooksOpen}
          onSetMobileSidebarOpen={setIsMobileNotebooksOpen}
        >
          {route.view === 'workspace' && loadError ? (
            <div className="dashboard-empty-state" role="alert">
              <p>{loadError}</p>
              <button className="btn btn-primary" type="button" onClick={retryLoad}>Try again</button>
              <button className="btn btn-secondary" type="button" onClick={() => navigateTo('notebooks')}>Back to notebooks</button>
            </div>
          ) : route.view === 'workspace' && activeSubject && activeSubject.id === route.subjectId ? (
            /* Selected Notebook Workspace View */
            <SubjectWorkspaceView
              key={activeSubject.id}
              saveBeforeLeave={saveBeforeLeave}
              takeUnsavedWork={takeUnsavedWork}
              subject={activeSubject}
              sources={sources}
              conversations={conversations}
              notes={notes}
              activeConversationId={activeConversationId}
              selectedSourceIds={selectedSourceIds}
              starterQuestions={starterQuestions}
              isDemoMode={isDemoMode}
              currentUser={currentUser}
              onBackToDashboard={() => navigateTo('notebooks')}
              onSelectSources={selectSources}
              onSelectConversation={handleSelectConversation}
              onCreateConversation={handleCreateConversation}
              creatingSession={creatingSession}
              onRenameConversation={handleRenameConversation}
              onDeleteConversation={handleDeleteConversation}
              onUploadFiles={handleUploadFiles}
              onPasteText={handlePasteText}
              onAddUrl={handleAddUrl}
              onRenameSource={handleRenameSource}
              onRenameSubject={(name) => handleUpdateSubject(activeSubject.id, { name })}
              onDeleteSource={handleDeleteSource}
              onRetrySource={handleRetrySource}
              onReplaceSource={handleReplaceSource}
              onSendMessage={handleSendMessage}
              onUpdateSettings={handleUpdateSettings}
              onCreateNote={handleCreateNote}
              onSaveAnswerAsNote={handleSaveAnswerAsNote}
              onUpdateNote={handleUpdateNote}
              onDeleteNote={handleDeleteNote}
              onDeleteMessage={handleDeleteMessage}
              onClearChat={chatLoading || historyLoading || historyError ? undefined : () => removeMessages()}
              messages={messages}
              chatLoading={chatLoading}
              historyLoading={historyLoading}
              historyError={historyError}
              onStopGeneration={handleStopGeneration}
              onResetWorkspace={handleResetWorkspace}
            />
          ) : route.view === 'workspace' ? (
            <WorkspaceSkeleton />
          ) : null}
        </DashboardView>
      )}
      {sampleProgress && (
        <SampleProgress state={sampleProgress} onDismiss={dismissSampleProgress}
          onRetry={() => { void handleCreateSampleSubject(sampleTarget.current); }} />
      )}
    </div>
  );
}

export default App;
