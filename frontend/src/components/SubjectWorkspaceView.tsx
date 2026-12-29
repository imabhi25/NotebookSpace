import { EmptyStateIcon } from './EmptyStateIcon';
import React, { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useNoteEditor, type NoteActions } from '../useNoteEditor';
import { noteDraftKey } from '../noteDraft';
import { downloadFile, exportAllNotes, notebookMarkdown, unsavedMarkdown } from '../exportNotes';
import { api, ApiError, NoteConflict } from '../api';
import { settingsForDepth } from '../answerDepth';
import {
  Subject,
  Source,
  Conversation,
  MessageItem,
  Note,
  Citation,
  ActiveCitation,
  SubjectSettings,
  User,
  normalizeFileName,
} from '../types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { lazyView, preloadWhenIdle } from '../lazyView';
import { SourceRow, SourceTypeIcon, TYPE_INFO } from './SourceRow';
import { autoCleanTitle } from '../sourceTitles';
import { useModalFocus } from '../useModalFocus';
import { useMediaQuery, READER_NAV_ROOM_MIN_WIDTH } from '../viewport';
import { SourceReader, type ReaderNotice } from './SourceReader';
import { useSourceText } from '../useSourceText';
import type { PassageInput } from '../sourcePages';
import { RetrievalMapView } from './RetrievalMapView';
import { SessionDialog, SessionsPopoverList } from './WorkspaceNav';
import { abstainCopy, abstainText } from '../abstain';
import { CommandPalette } from './CommandPalette';
import { BackendStatus } from './BackendStatus';
import { CrossSourceCheck } from './CrossSourceCheck';
import { crossSourceCheck } from '../answerTelemetry';
import { CommandItem, matchShortcut, shortcutLabel } from '../commandPalette';
import { noteToText, sanitizeNoteHtml, safeNoteUrl } from '../noteHtml';

// Dialogs load when first opened and are fetched in the background once the workspace is idle.
const SourceModal = lazyView(() => import('./SourceModal').then((m) => m.SourceModal));
const SourceViewerModal = lazyView(() => import('./SourceViewerModal').then((m) => m.SourceViewerModal));
import { Composer, ComposerScope } from './Composer';
import { BrandLogo } from './BrandLogo';
import { WorkspaceHeaderMenus } from './WorkspaceHeaderMenus';

const TRASH_ICON = (size: number) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9 6V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V6" /><path d="M4 6h16" /><path d="M6.5 9l1 10a2 2 0 0 0 2 1.8h5a2 2 0 0 0 2-1.8l1-10" />
  </svg>
);
// Two-step delete: the first click turns the trash into a red "Delete?" pill (auto-cancels after 4s, on blur or Escape).
function NoteDeleteButton({ variant, label, onConfirm, skipConfirm }: { variant: 'editor' | 'list'; label: string; onConfirm: () => void; skipConfirm?: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(t);
  }, [armed]);
  const base = variant === 'editor' ? 'rail-icon-btn note-editor-delete tip-end' : 'source-item-btn source-delete-btn';
  if (armed) {
    return (
      <button type="button" className={`note-delete-confirm note-delete-confirm-btn ${variant === 'editor' ? 'is-editor' : ''}`} autoFocus data-testid="note-delete-confirm"
        aria-label={`Confirm delete note ${label}`} onClick={(e) => { e.stopPropagation(); setArmed(false); onConfirm(); }}
        onBlur={() => setArmed(false)} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setArmed(false); } }}>
        Delete?
      </button>
    );
  }
  return (
    <button type="button" className={base} aria-label="Delete note" title="Delete note" data-tooltip="Delete note"
      onClick={(e) => { e.stopPropagation(); if (skipConfirm) onConfirm(); else setArmed(true); }}>
      {TRASH_ICON(variant === 'editor' ? 18 : 13)}
    </button>
  );
}

// Source tags like [syllabus.pdf p.2] stay out of the reading view; sources are one click away on the Sources icon.
const stripCitationTags = (text: string) => text.replace(/[ \t]*\[[^\]\n]*?\bp\.\s*\d+[^\]\n]*\]/gi, '').replace(/[ \t]+([.,;:!?])/g, '$1');
const SAMPLE_TAG = /^\*\*\[Sample Answer\]\*\*\s*/;

const NAV_PREF_KEY = 'notebookspace_nav_open';
const CONTEXT_PREF_KEY = 'notebookspace_context_open';
const NAV_W_KEY = 'notebookspace_nav_w';
const CTX_W_KEY = 'notebookspace_ctx_w';
const NAV_W = { def: 280, min: 220, max: 420, snap: 130 };
const CTX_W = { def: 340, min: 280, max: 540, snap: 160, note: 400 };
// Narrower desktops keep all three columns comfortable: a slimmer default and note width below 1280px.
const narrowDesktop = () => typeof window !== 'undefined' && window.innerWidth < 1280;
const ctxDefault = () => (narrowDesktop() ? 340 : CTX_W.def);
const ctxNoteWidth = () => (narrowDesktop() ? 400 : CTX_W.note);
const clampW = (v: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(v)));
function readWidth(key: string, def: number, min: number, max: number): number {
  try {
    const n = Number(window.localStorage.getItem(key));
    return Number.isFinite(n) && n > 0 ? clampW(n, min, max) : def;
  } catch { return def; }
}
function writeWidth(key: string, v: number): void { try { window.localStorage.setItem(key, String(v)); } catch { /* optional */ } }
function readPanelPref(key: string): boolean {
  try {
    const stored = window.localStorage.getItem(key);
    return stored === null ? true : stored === '1';
  } catch {
    return true;
  }
}
function createDraftStore() {
  // Storage can be readable but full. An unsaved edit (including clearing the
  // input) must win over the last successful write when switching chats.
  const local = new Map<string, string>();
  return {
    readDraft(key: string) {
      if (local.has(key)) return local.get(key)!;
      try { return window.sessionStorage.getItem(key) ?? ''; } catch { return ''; }
    },
    writeDraft(key: string, value: string) {
      try {
        if (value) window.sessionStorage.setItem(key, value);
        else window.sessionStorage.removeItem(key);
        local.delete(key);
      } catch {
        local.set(key, value);
      }
    },
  };
}
const AUTO_RENAME_KEY = 'notebookspace_auto_rename';
type SourceSortKey = 'title' | 'date';
const SORT_OPTIONS: { value: SourceSortKey; label: string }[] = [
  { value: 'title', label: 'Title (A–Z)' },
  { value: 'date', label: 'Date added' },
];
function readAutoRename(): boolean {
  try { return window.localStorage.getItem(AUTO_RENAME_KEY) === '1'; } catch { return false; }
}
function writePanelPref(key: string, open: boolean): void {
  try {
    window.localStorage.setItem(key, open ? '1' : '0');
  } catch {
    /* storage unavailable: the choice still applies for this visit */
  }
}

const STARTER_PROMPTS = [
  'Summarize key policies & grading',
  'Check for updates or conflicts',
  'Outline main topics to study',
];

/** Notebook title that reads as plain text until clicked, then edits in place. Enter/blur saves, Escape cancels. */
const NotebookTitle: React.FC<{ name: string; onRename?: (name: string) => void; editSignal?: number }> = ({ name, onRename, editSignal = 0 }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);
  useEffect(() => { if (editing) { inputRef.current?.focus(); inputRef.current?.select(); } }, [editing]);
  // The notebook menu's Customize action asks for the same inline edit as clicking the title.
  useEffect(() => { if (editSignal > 0 && onRename) { doneRef.current = false; setDraft(name); setEditing(true); } }, [editSignal]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!onRename) return <h1 className="workspace-subject-pill-name">{name}</h1>;
  const finish = (save: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    const next = draft.trim();
    setEditing(false);
    if (save && next && next !== name) onRename(next);
  };
  return (
    <h1 className="workspace-subject-pill-name notebook-title">
      {editing ? (
        <input ref={inputRef} className="notebook-title-input" value={draft} aria-label="Notebook name" maxLength={200}
          size={Math.max(draft.length, 3)}
          onChange={(e) => setDraft(e.target.value)} onBlur={() => finish(true)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(name); finish(false); }
          }} />
      ) : (
        <span className="notebook-title-text" role="button" tabIndex={0} title="Click to rename"
          onClick={() => { doneRef.current = false; setDraft(name); setEditing(true); }}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ' || e.key === 'F2') { e.preventDefault(); doneRef.current = false; setDraft(name); setEditing(true); } }}>{name}</span>
      )}
    </h1>
  );
};

interface SubjectWorkspaceViewProps {
  subject: Subject;
  saveBeforeLeave?: React.MutableRefObject<(() => Promise<boolean>) | null>;
  takeUnsavedWork?: React.MutableRefObject<(() => string) | null>;
  sources: Source[];
  conversations?: Conversation[];
  notes: Note[];
  activeConversationId?: string | null;
  selectedSourceIds: string[];
  /** Kept for callers; the empty chat shows a fixed set of study prompts. */
  starterQuestions?: string[];
  isDemoMode: boolean;
  currentUser?: User | null;
  onBackToDashboard: () => void;
  onSelectSources: (ids: string[]) => void;
  onSelectConversation?: (convId: string) => void;
  onCreateConversation?: () => Promise<void>;
  creatingSession?: boolean;
  onRenameConversation?: (convId: string, title: string, revision: string) => Promise<void>;
  onDeleteConversation?: (convId: string, revision: string) => Promise<void>;
  onUploadFiles: (files: File[]) => Promise<void>;
  onPasteText: (title: string, text: string) => Promise<void>;
  onAddUrl: (url: string, title?: string) => Promise<void>;
  onRenameSource: (source: Source, title: string) => Promise<void>;
  /** Renames the open notebook (click-to-edit title in the header). */
  onRenameSubject?: (name: string) => Promise<void>;
  onDeleteSource: (source: Source) => Promise<void>;
  onRetrySource: (source: Source) => Promise<void>;
  onReplaceSource: (source: Source, file: File) => Promise<void>;
  onSendMessage: (question: string, options?: { is_retry?: boolean; retry_message_id?: string }) => Promise<void>;
  onDeleteMessage?: (messageId: string) => Promise<void> | void;
  onUpdateSettings: (settings: SubjectSettings) => Promise<void>;
  onCreateNote: NoteActions['create'];
  onSaveAnswerAsNote: (msg: MessageItem) => Promise<void>;
  onUpdateNote: NoteActions['update'];
  onDeleteNote: NoteActions['remove'];
  messages: MessageItem[];
  chatLoading: boolean;
  historyLoading?: boolean;
  historyError?: boolean;
  onStopGeneration?: () => void;
  onResetWorkspace?: () => Promise<void>;
  /** Removes every turn of the open chat. */
  onClearChat?: () => Promise<void>;
}

interface ReaderState {
  sourceId: string;
  page: number;
  mode: 'cited' | 'current';
  version: number;
  cite: { messageId: string; citation: ActiveCitation } | null;
  /** The panel was collapsed when the reader opened; closing the reader puts it back. */
  panelWasCollapsed: boolean;
  /** The source was replaced while the reader was open. */
  replaced: boolean;
}
interface ReturnTarget {
  opener: HTMLElement | null;
  anchorTurnId: string | null;
  anchorOffset: number;
  scrollTop: number;
  userScrolled: boolean;
}

export const SubjectWorkspaceView: React.FC<SubjectWorkspaceViewProps> = ({
  subject,
  currentUser,
  saveBeforeLeave,
  takeUnsavedWork,
  sources,
  conversations,
  notes,
  activeConversationId,
  onSelectConversation,
  onCreateConversation,
  creatingSession = false,
  onRenameConversation,
  onDeleteConversation,
  selectedSourceIds,
  isDemoMode,
  onBackToDashboard,
  onSelectSources,
  onUploadFiles,
  onPasteText,
  onAddUrl,
  onRenameSource,
  onRenameSubject,
  onDeleteSource,
  onRetrySource,
  onReplaceSource,
  onSendMessage,
  onDeleteMessage,
  onUpdateSettings,
  onCreateNote,
  onSaveAnswerAsNote,
  onUpdateNote,
  onDeleteNote,
  messages,
  chatLoading,
  historyLoading = false,
  historyError = false,
  onStopGeneration,
  onResetWorkspace,
  onClearChat,
}) => {
  // --------------------------------------------------------------------------
  // LAYOUT STATE: Independently Collapsible Side Panels
  // --------------------------------------------------------------------------
  const compactViewport = () => typeof window !== 'undefined' && window.innerWidth <= 768;
  const overlayViewport = () => typeof window !== 'undefined' && window.innerWidth <= 1024;
  const [isCompact, setIsCompact] = useState(compactViewport);
  // Navigation (left) and materials (right) collapse independently. Where they are docked the
  // choice is remembered; where they are overlays they always start closed.
  const [isNavCollapsed, setIsNavCollapsed] = useState(() => compactViewport() || !readPanelPref(NAV_PREF_KEY));
  const [navW, setNavW] = useState(() => readWidth(NAV_W_KEY, NAV_W.def, NAV_W.min, NAV_W.max));
  const [ctxW, setCtxW] = useState(() => readWidth(CTX_W_KEY, ctxDefault(), CTX_W.min, CTX_W.max));
  const [resizing, setResizing] = useState<'left' | 'right' | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [isContextCollapsed, setIsContextCollapsed] = useState(() => overlayViewport() || !readPanelPref(CONTEXT_PREF_KEY));
  const [renameTick, setRenameTick] = useState(0);
  const [titleChange, setTitleChange] = useState<{ name: string; status: 'saving' | 'failed' } | null>(null);
  const renameNotebook = async (name: string) => {
    if (!onRenameSubject || titleChange?.status === 'saving') return;
    setTitleChange({ name, status: 'saving' });
    try {
      await onRenameSubject(name);
      setTitleChange(null);
    } catch {
      setTitleChange({ name, status: 'failed' });
    }
  };
  const contextToggleRef = useRef<HTMLButtonElement>(null);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const navPanelRef = useRef<HTMLElement>(null);
  const chatAreaRef = useRef<HTMLElement>(null);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const scrollThreadToBottom = () => {
    const el = chatAreaRef.current?.querySelector<HTMLElement>('.thread-scroll-container');
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el?.scrollTo?.({ top: el.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
  };
  // Offer a jump to the latest message once the feed is scrolled more than 120px above the bottom.
  useEffect(() => {
    const el = chatAreaRef.current?.querySelector<HTMLElement>('.thread-scroll-container');
    if (!el) { setShowScrollDown(false); return; }
    const update = () => setShowScrollDown(el.scrollHeight - el.scrollTop - el.clientHeight > 120);
    update();
    el.addEventListener('scroll', update, { passive: true });
    return () => el.removeEventListener('scroll', update);
  }, [messages.length, chatLoading]);
  const contextPanelRef = useRef<HTMLElement>(null);
  const evidenceOpenerRef = useRef<HTMLElement | null>(null);
  const lastSendTimeRef = useRef<number>(0);

  useEffect(() => {
    if (chatLoading) {
      lastSendTimeRef.current = Date.now();
    }
  }, [chatLoading]);

  const handleSafeStopGeneration = () => {
    if (Date.now() - lastSendTimeRef.current < 500) {
      return;
    }
    onStopGeneration?.();
  };
  // The study panel stays docked beside the conversation above 1024px; at 1024px and below it is an on-demand overlay drawer.
  // Navigation becomes a drawer at 1024px and below.
  const isContextOverlay = useMediaQuery('(max-width: 1024px)', overlayViewport());
  const phoneCopy = useMediaQuery('(max-width: 480px)', typeof window !== 'undefined' && window.innerWidth <= 480);
  const resizingRef = useRef(false);
  // Reopening a closed panel always starts from its default width, not the squeezed one it was closed at.
  const resetNavWidth = () => { setNavW(NAV_W.def); writeWidth(NAV_W_KEY, NAV_W.def); rootRef.current?.style.setProperty('--nav-w', `${NAV_W.def}px`); };
  const resetCtxWidth = () => { noteWidthRestore.current = null; setCtxW(ctxDefault()); writeWidth(CTX_W_KEY, ctxDefault()); rootRef.current?.style.setProperty('--ctx-w', `${ctxDefault()}px`); };
  const navAutoCollapsed = useRef(false);
  // Sources is docked beside the conversation above 768px, so it may never squeeze the conversation below 380px.
  const navMaxWidth = () => {
    const container = rootRef.current?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1280);
    return clampW(Math.min(NAV_W.max, container - 400), NAV_W.min, NAV_W.max);
  };
  // Between 769px and 1120px two open panels would leave the conversation under 420px: the other one steps aside.
  const tightForBothPanels = (navWidth: number, ctxWidth: number) => {
    if (typeof window === 'undefined') return false;
    const w = window.innerWidth;
    return w > 768 && w <= 1120 && w - navWidth - ctxWidth < 420;
  };
  const setNavCollapsed = (collapsed: boolean, remember = true) => {
    if (remember) navAutoCollapsed.current = false;
    if (!collapsed && isNavCollapsed && !resizingRef.current) resetNavWidth();
    if (!collapsed && !isContextCollapsed && tightForBothPanels(Math.min(NAV_W.def, navMaxWidth()), ctxW)) setIsContextCollapsed(true);
    setIsNavCollapsed(collapsed);
    if (remember && !isCompact) writePanelPref(NAV_PREF_KEY, !collapsed);
  };
  const setContextCollapsed = (collapsed: boolean, remember = true) => {
    if (!collapsed && isContextCollapsed && !resizingRef.current) resetCtxWidth();
    if (!collapsed && !isNavCollapsed && !isCompact && tightForBothPanels(navW, ctxW)) setIsNavCollapsed(true);
    setIsContextCollapsed(collapsed);
    if (remember && !isContextOverlay) writePanelPref(CONTEXT_PREF_KEY, !collapsed);
  };
  const refocusNavToggle = useRef(false);
  const closeNavPanel = () => { refocusNavToggle.current = true; setNavCollapsed(true); };
  // The collapse button that held focus unmounts with the panel; the expand button that replaces it takes focus.
  useEffect(() => {
    if (refocusNavToggle.current && isNavCollapsed) { refocusNavToggle.current = false; navToggleRef.current?.focus(); }
  }, [isNavCollapsed]);
  // The toggle that reopens the panel only exists once the panel is collapsed, so focus moves to it after the render.
  const refocusContextToggle = useRef(false);
  const closeContextPanel = () => { refocusContextToggle.current = true; setContextCollapsed(true); };
  // Drag the inner edge of a side panel. Width is written straight to a CSS variable while dragging (no re-render
  // per frame) and committed on release; dragging far enough in collapses the panel, dragging out re-opens it.
  const startResize = (side: 'left' | 'right') => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch { /* optional */ }
    document.body.style.userSelect = 'none';
    (document.body.style as { webkitUserSelect?: string }).webkitUserSelect = 'none';
    const cfg = side === 'left' ? NAV_W : CTX_W;
    const collapsed0 = side === 'left' ? isNavCollapsed : isContextCollapsed;
    const startW = collapsed0 ? (side === 'left' ? 52 : 0) : (side === 'left' ? navW : ctxW);
    const startX = e.clientX;
    const varName = side === 'left' ? '--nav-w' : '--ctx-w';
    let width = side === 'left' ? navW : ctxW;
    let collapsed = collapsed0;
    setResizing(side);
    resizingRef.current = true;
    document.body.style.userSelect = 'none';
    window.getSelection()?.removeAllRanges();
    const move = (ev: PointerEvent) => {
      ev.preventDefault();
      const raw = startW + (side === 'left' ? ev.clientX - startX : startX - ev.clientX);
      const shouldCollapse = raw < cfg.snap;
      if (shouldCollapse !== collapsed) {
        collapsed = shouldCollapse;
        if (side === 'left') setNavCollapsed(shouldCollapse); else setContextCollapsed(shouldCollapse);
      }
      width = clampW(raw, cfg.min, side === 'left' ? navMaxWidth() : cfg.max);
      rootRef.current?.style.setProperty(varName, `${width}px`);
      if (side === 'left') {
        rootRef.current?.style.setProperty('--sources-panel-width', `${width}px`);
      } else {
        rootRef.current?.style.setProperty('--study-panel-width', `${width}px`);
      }
    };
    const done = () => {
      document.body.style.userSelect = '';
      (document.body.style as { webkitUserSelect?: string }).webkitUserSelect = '';
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', done);
      setResizing(null);
      resizingRef.current = false;
      if (side === 'left') {
        setNavW(width);
        writeWidth(NAV_W_KEY, width);
        rootRef.current?.style.setProperty('--sources-panel-width', `${width}px`);
      } else {
        setCtxW(width);
        writeWidth(CTX_W_KEY, width);
        rootRef.current?.style.setProperty('--study-panel-width', `${width}px`);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', done);
    window.addEventListener('pointercancel', done);
  };
  const resizeHandle = (side: 'left' | 'right', inPanel: boolean) => (
    <div className={`panel-resize-handle panel-resize-${side} ${inPanel ? 'in-panel' : 'in-slot'}`} role="separator" aria-orientation="vertical"
      aria-label={side === 'left' ? 'Resize sources panel' : 'Resize study panel'} tabIndex={0}
      aria-valuemin={side === 'left' ? NAV_W.min : CTX_W.min} aria-valuemax={side === 'left' ? NAV_W.max : CTX_W.max}
      aria-valuenow={side === 'left' ? (isNavCollapsed ? 0 : navW) : (isContextCollapsed ? 0 : ctxW)}
      data-resizing={resizing === side ? 'true' : undefined}
      onPointerDown={startResize(side)} onDoubleClick={() => resetWidth(side)} onKeyDown={nudgeWidth(side)} />
  );
  const resetWidth = (side: 'left' | 'right') => {
    if (side === 'left') {
      setNavW(NAV_W.def);
      writeWidth(NAV_W_KEY, NAV_W.def);
      setNavCollapsed(false);
      rootRef.current?.style.setProperty('--sources-panel-width', `${NAV_W.def}px`);
    } else {
      setCtxW(ctxDefault());
      writeWidth(CTX_W_KEY, ctxDefault());
      setContextCollapsed(false);
      rootRef.current?.style.setProperty('--study-panel-width', `${ctxDefault()}px`);
    }
    rootRef.current?.style.removeProperty(side === 'left' ? '--nav-w' : '--ctx-w');
    if (side === 'left') {
      rootRef.current?.style.removeProperty('--sources-panel-width');
    } else {
      rootRef.current?.style.removeProperty('--study-panel-width');
    }
  };
  const nudgeWidth = (side: 'left' | 'right') => (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const dir = (e.key === 'ArrowRight' ? 1 : -1) * (side === 'left' ? 1 : -1) * (e.shiftKey ? 48 : 16);
    if (side === 'left') { const v = clampW(navW + dir, NAV_W.min, navMaxWidth()); setNavW(v); writeWidth(NAV_W_KEY, v); }
    else { const v = clampW(ctxW + dir, CTX_W.min, CTX_W.max); setCtxW(v); writeWidth(CTX_W_KEY, v); }
  };
  useEffect(() => {
    if (isContextCollapsed && refocusContextToggle.current) {
      refocusContextToggle.current = false;
      contextToggleRef.current?.focus();
    }
  }, [isContextCollapsed]);

  const contextOverlayOpen = isContextOverlay && !isContextCollapsed;
  const navDrawerOpen = isCompact && !isNavCollapsed;
  // One Escape handler for the panel (defined with the reader below), so the overlay's focus hook
  // and the workspace's key handler take the same steps.
  const panelEscapeRef = useRef<() => void>(() => {});
  useModalFocus<HTMLElement>(contextOverlayOpen, () => panelEscapeRef.current(), contextPanelRef);
  // Source reader state lives here, with the other layout state, because layout values derive from it.
  const [reader, setReader] = useState<ReaderState | null>(null);
  const [readerExpanded, setReaderExpanded] = useState(false);
  const readerEscapeRef = useRef<() => void>(() => {});
  const roomForNav = useMediaQuery(`(min-width: ${READER_NAV_ROOM_MIN_WIDTH}px)`, typeof window !== 'undefined' && window.innerWidth >= READER_NAV_ROOM_MIN_WIDTH);
  // Derived, never stored: the saved navigation preference is not touched.
  const navHiddenByReader = readerExpanded && !isContextOverlay && !roomForNav;
  useModalFocus<HTMLElement>(navDrawerOpen, closeNavPanel, navPanelRef);

  useEffect(() => {
    let wasCompact = compactViewport();
    const onResize = () => {
      const next = compactViewport();
      if (next === wasCompact) return;
      wasCompact = next;
      setIsCompact(next);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Crossing a breakpoint switches between docked (remembered) and overlay (closed) states.
  useEffect(() => { setIsNavCollapsed(isCompact || !readPanelPref(NAV_PREF_KEY)); }, [isCompact]);
  useEffect(() => { setIsContextCollapsed(isContextOverlay || !readPanelPref(CONTEXT_PREF_KEY)); }, [isContextOverlay]);

  useEffect(() => {
    if (chatAreaRef.current) chatAreaRef.current.inert = contextOverlayOpen || navDrawerOpen;
  }, [contextOverlayOpen, navDrawerOpen]);

  useEffect(() => {
    if (contextOverlayOpen && contextPanelRef.current) {
      contextPanelRef.current.inert = false; // the inert sync below has not run yet in this commit
      contextPanelRef.current.focus();
    }
  }, [contextOverlayOpen]);

  useEffect(() => {
    if (navDrawerOpen && navPanelRef.current) {
      navPanelRef.current.inert = false;
      navPanelRef.current.focus();
    }
  }, [navDrawerOpen]);




  const [isPanelDragOver, setIsPanelDragOver] = useState(false);

  // Whichever panels are collapsed are removed from the tab order and the accessibility tree.
  useEffect(() => {
    if (contextPanelRef.current) contextPanelRef.current.inert = isContextCollapsed;
  }, [isContextCollapsed]);
  useEffect(() => {
    if (navPanelRef.current) navPanelRef.current.inert = isNavCollapsed || navHiddenByReader;
  }, [isNavCollapsed, navHiddenByReader]);
  const [droppedFiles, setDroppedFiles] = useState<File[]>([]);

  // Right contextual panel view: 'notes' | 'retrieval'
  const [contextView, setContextView] = useState<'notes' | 'retrieval'>('notes');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [managedSession, setManagedSession] = useState<Conversation | null>(null);
  const historyRootRef = useRef<HTMLDivElement>(null);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!historyOpen) return;
    const onDown = (e: PointerEvent) => { if (!historyRootRef.current?.contains(e.target as Node)) setHistoryOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setHistoryOpen(false); historyBtnRef.current?.focus(); } };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey, true); };
  }, [historyOpen]);
  const [selectedRetrievalMessageId, setSelectedRetrievalMessageId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedRetrievalMessageId(null);
  }, [activeConversationId]);

  useEffect(() => {
    if (selectedRetrievalMessageId && !messages.some((m) => m.id === selectedRetrievalMessageId)) {
      setSelectedRetrievalMessageId(null);
    }
  }, [messages, selectedRetrievalMessageId]);

  // Search queries
  const [sourceSearch, setSourceSearch] = useState('');
  const [autoRename, setAutoRename] = useState<boolean>(readAutoRename);
  const [sourceSort, setSourceSort] = useState<SourceSortKey | null>(null);
  const [isSortOpen, setIsSortOpen] = useState(false);
  const sortRootRef = useRef<HTMLDivElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!isSortOpen) return;
    const onDown = (e: MouseEvent) => { if (!sortRootRef.current?.contains(e.target as Node)) setIsSortOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setIsSortOpen(false); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey, true); };
  }, [isSortOpen]);
  const [webQuery, setWebQuery] = useState('');
  const [webHint, setWebHint] = useState('');
  const [initialUrl, setInitialUrl] = useState('');
  const [noteSearch, setNoteSearch] = useState('');

  // Modals
  const [isAddSourceOpen, setIsAddSourceOpen] = useState(false);
  const [sourceEntryTab, setSourceEntryTab] = useState<'upload' | 'paste' | 'url' | undefined>();

  const openSourceEntry = (tab: 'upload' | 'paste' | 'url') => {
    withViewTransition(() => {
      setSourceEntryTab(tab);
      setIsAddSourceOpen(true);
    });
  };
  const openAddSources = (tab?: 'upload' | 'paste' | 'url') => {
    withViewTransition(() => {
      if (tab) setSourceEntryTab(tab);
      setIsAddSourceOpen(true);
    });
  };
  const closeAddSources = () => {
    withViewTransition(() => {
      setIsAddSourceOpen(false);
      setSourceEntryTab(undefined);
      setDroppedFiles([]);
      setInitialUrl('');
    });
  };
  const openSettings = () => withViewTransition(() => setIsSettingsOpen(true));
  const closeSettings = () => withViewTransition(() => setIsSettingsOpen(false));
  useEffect(() => {
    try {
      if (sessionStorage.getItem('notebookspace_add_materials') === subject.id) {
        sessionStorage.removeItem('notebookspace_add_materials');
        setIsAddSourceOpen(true);
      }
    } catch { /* Browser storage may be unavailable. The Add sources button remains usable. */ }
  }, [subject.id]);

  const [viewingSource, setViewingSource] = useState<Source | null>(null);
  const [viewerStatus, setViewerStatus] = useState<'loading' | 'error' | 'ready'>('ready');

  // The Add sources dialog mounts on first open and then stays mounted, so a pasted draft survives closing it.
  const hasOpenedAddSource = useRef(false);
  if (isAddSourceOpen) hasOpenedAddSource.current = true;

  useEffect(() => {
    preloadWhenIdle(SourceModal);
    preloadWhenIdle(SourceViewerModal);
  }, []);
  const [renamingSource, setRenamingSource] = useState<Source | null>(null);
  const [newSourceTitle, setNewSourceTitle] = useState('');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [retryingMessageId, setRetryingMessageId] = useState<string | null>(null);

  useEffect(() => {
    if (!chatLoading) {
      setRetryingMessageId(null);
    }
  }, [chatLoading]);

  const withViewTransition = (fn: () => void) => {
    if (typeof document === 'undefined' || typeof document.startViewTransition !== 'function'
      || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      fn();
      return;
    }
    // Resizing or starting another transition can skip the animation even
    // though the browser still runs the update. Never replay that update.
    const transition = document.startViewTransition(fn);
    void transition.ready.catch(() => undefined);
  };

  const [pendingSettings, setPendingSettings] = useState<SubjectSettings | null>(null);
  const desiredSettings = useRef<SubjectSettings | null>(null);
  const responseSettings = pendingSettings ?? subject.settings;

  // Settings are stored as a pair. Merge edits into the latest choice, then
  // send one write at a time so an earlier response cannot undo the next one.
  const saveSettings = async (patch: Partial<SubjectSettings>) => {
    const lengths: SubjectSettings['response_length'][] = ['concise', 'default', 'detailed'];
    const styles: SubjectSettings['response_style'][] = ['general', 'learning-guide'];
    const writing = desiredSettings.current !== null;
    const current = desiredSettings.current ?? subject.settings;
    const next: SubjectSettings = {
      response_length: current && lengths.includes(current.response_length) ? current.response_length : 'default',
      response_style: current && styles.includes(current.response_style) ? current.response_style : 'general',
      ...patch,
    };
    desiredSettings.current = next;
    setPendingSettings(next);
    setSettingsError(null);
    if (writing) return;
    while (desiredSettings.current) {
      const saving: SubjectSettings = desiredSettings.current;
      try {
        await onUpdateSettings(saving);
      } catch (err: any) {
        if (desiredSettings.current === saving) {
          setSettingsError(`Settings were not saved. ${err?.message || 'Please try again.'}`);
        }
      }
      if (desiredSettings.current === saving) desiredSettings.current = null;
    }
    setPendingSettings(null);
  };

  const editor = useNoteEditor(
    { create: onCreateNote, update: onUpdateNote, remove: onDeleteNote },
    noteDraftKey(currentUser?.id, subject.id), notes,
  );
  const isCreateNoteOpen = !!editor.view;
  const editingNote = editor.view?.note;
  const noteFormTitle = editor.view?.title ?? '';
  const noteFormContent = editor.view?.html ?? '';
  const noteSaveStatus = editor.view?.status ?? 'idle';
  const noteConflict = editor.view?.conflict;
  const deleteListedNote = async (note: Note) => {
    try {
      await onDeleteNote(note.id, note.updated_at);
    } catch (error) {
      if (error instanceof NoteConflict) {
        alert(error.current ? 'This note changed. Review the latest version before deleting it.' : error.message);
      } else {
        alert('Could not delete this note. Please try again.');
      }
    }
  };
  const revealNote = () => {
    setReader(null);
    setReaderExpanded(false);
    setContextView('notes');
    setIsContextCollapsed(false);
  };
  // A failed save must offer an action even when the panel started closed on a phone.
  useEffect(() => {
    if (editor.error) revealNote();
  }, [editor.error]);
  const backToNotebooks = () => {
    if (editor.error) revealNote();
    void editor.finish(onBackToDashboard);
  };
  useLayoutEffect(() => {
    if (!saveBeforeLeave || !editor.view) return;
    saveBeforeLeave.current = async () => {
      const saved = await editor.save();
      if (!saved) revealNote();
      return saved;
    };
    return () => { saveBeforeLeave.current = null; };
  }, [saveBeforeLeave, editor.view, editor.save]);

  // Focus trap refs
  const settingsModalRef = useModalFocus(isSettingsOpen, () => setIsSettingsOpen(false));
  const renameModalRef = useModalFocus(Boolean(renamingSource), () => setRenamingSource(null));

  // Citation inspection state
  const [selectedCitation, setSelectedCitation] = useState<ActiveCitation | null>(null);

  // Composer & Turn Feedback
  // The draft question is kept per notebook and session, so switching, reloading or a failed send never loses it.
  const [{ readDraft, writeDraft }] = useState(createDraftStore);
  const sessionDraftKey = (id: string) => `notebookspace_draft_${subject.id}_${id}`;
  const draftKey = sessionDraftKey(activeConversationId || 'new');
  const draftKeyRef = useRef(draftKey);
  const [question, setQuestionState] = useState(() => readDraft(draftKey));
  const setQuestion = (value: string) => {
    setQuestionState(value);
    writeDraft(draftKeyRef.current, value);
  };
  useLayoutEffect(() => {
    if (draftKeyRef.current === draftKey) return;
    draftKeyRef.current = draftKey;
    setQuestionState(readDraft(draftKey));
  }, [draftKey, readDraft]);
  useLayoutEffect(() => {
    if (!takeUnsavedWork) return;
    takeUnsavedWork.current = () => {
      const note = editor.takeUnsavedNote();
      writeDraft(draftKey, '');
      return unsavedMarkdown(note, question);
    };
    return () => { takeUnsavedWork.current = null; };
  }, [takeUnsavedWork, editor.takeUnsavedNote, draftKey, question, writeDraft]);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [savedNoteMsgId, setSavedNoteMsgId] = useState<string | null>(null);
  const [savingNoteMsgId, setSavingNoteMsgId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ id: string; text: string } | null>(null);

  // File replacement input ref
  const replaceFileInputRef = useRef<HTMLInputElement>(null);
  const replacementTarget = useRef<Source | null>(null);
  const [replacingSources, setReplacingSources] = useState<string[]>([]);

  const threadBottomRef = useRef<HTMLDivElement>(null);

  // Opening a notebook keeps the thread at the top, so the question and the start of the answer are visible.
  // Only a message the user just sent (or the answer arriving for it) scrolls to the bottom.
  const prevMessageCountRef = useRef(0);
  useEffect(() => {
    const prev = prevMessageCountRef.current;
    prevMessageCountRef.current = messages.length;
    const bottom = threadBottomRef.current;
    const scroller = bottom?.closest('.thread-scroll-container') as HTMLElement | null;
    const appended = prev > 0 && messages.length > prev && messages.length - prev <= 2;
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!scroller) return;
    if (scroller.scrollHeight <= scroller.clientHeight + 1) {
      // Everything fits: rest at the very top so the first line is never cut by the edge.
      scroller.scrollTop = 0;
    } else if (chatLoading || appended) {
      if (bottom && typeof bottom.scrollIntoView === 'function') {
        bottom.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' });
      } else {
        scroller.scrollTo?.({ top: scroller.scrollHeight, behavior: reduce ? 'auto' : 'smooth' });
      }
    } else if (prev === 0) {
      scroller.scrollTop = 0;
    }
  }, [messages, chatLoading]);


  // Escape key handler to close all workspace modals
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (renamingSource) {
          setRenamingSource(null);
        } else if (isCreateNoteOpen) {
          void flushRef.current();
        } else if (isSettingsOpen) {
          setIsSettingsOpen(false);
        } else if (viewingSource) {
          closeViewer();
        } else if (isAddSourceOpen) {
          setIsAddSourceOpen(false);
        } else if (contextOverlayOpen) {
          panelEscapeRef.current();
        } else if (readerExpanded) {
          // Docked: the panel is not modal, but an expanded reader still steps back one level.
          readerEscapeRef.current();
        } else if (navDrawerOpen) {
          closeNavPanel();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [renamingSource, isCreateNoteOpen, isSettingsOpen, viewingSource, isAddSourceOpen, contextOverlayOpen, navDrawerOpen, readerExpanded]);

  // Ready sources
  const readySources = sources.filter((s) => s.status === 'ready');

  // Source selection handlers
  const handleToggleSource = (sourceId: string) => {
    if (selectedSourceIds.includes(sourceId)) {
      onSelectSources(selectedSourceIds.filter((id) => id !== sourceId));
    } else {
      onSelectSources([...selectedSourceIds, sourceId]);
    }
  };

  const handleSelectAllSources = () => {
    onSelectSources(readySources.map((s) => s.id));
  };

  const handleWebSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const query = webQuery.trim();
    if (!query) {
      setWebHint('Paste a link to a page to add it as a source.');
      return;
    }
    const candidate = /^https?:\/\//i.test(query) ? query : /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(query) ? `https://${query}` : '';
    try {
      if (candidate) {
        new URL(candidate);
        setInitialUrl(candidate);
        setWebQuery('');
        setWebHint('');
        setIsAddSourceOpen(true);
        return;
      }
    } catch {
      // fall through to the hint
    }
    setWebHint('Web search is not available yet. Paste a link and it is added as a source.');
  };


  const handleClearSources = () => {
    onSelectSources([]);
  };

  // Replace source file trigger
  const handleTriggerReplace = (source: Source) => {
    // A different tab can change this source while the file chooser is open.
    replacementTarget.current = source;
    replaceFileInputRef.current?.click();
  };

  const handleReplaceFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const target = replacementTarget.current;
    replacementTarget.current = null;
    e.target.value = '';
    if (!file || !target) return;
    setReplacingSources(prev => [...prev, target.id]);
    try {
      await onReplaceSource(target, file);
    } catch (err: any) {
      const detail = err.message || 'Could not replace this source.';
      alert(err instanceof ApiError && [400, 422].includes(err.status)
        ? detail + ' The original source is unchanged.' : detail);
    } finally {
      setReplacingSources(prev => prev.filter(id => id !== target.id));
    }
  };

  // View full source content modal
  const viewerRequest = useRef(0);
  const closeViewer = () => { viewerRequest.current++; setViewingSource(null); };
  const handleOpenSourceViewer = async (s: Source) => {
    const request = ++viewerRequest.current;
    setViewingSource(s);
    setViewerStatus('loading');
    try {
      const full = await api.getSourceDetail(subject.id, s.id);
      if (request !== viewerRequest.current) return;
      if (full) {
        setViewingSource(full);
      }
      setViewerStatus('ready');
    } catch (err) {
      if (request !== viewerRequest.current) return;
      setViewerStatus('error');
    }
  };


  // --------------------------------------------------------------------------
  // COMMAND PALETTE AND SHORTCUTS (Cmd/Ctrl+K, B and \)
  // --------------------------------------------------------------------------
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [answerMenu, setAnswerMenu] = useState<{ id: string; kind: 'sources' | 'more' } | null>(null);
  useEffect(() => {
    if (!answerMenu) return;
    const onDown = (e: PointerEvent) => { if (!(e.target as Element | null)?.closest?.('[data-sources-menu]')) setAnswerMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setAnswerMenu(null); };
    document.addEventListener('pointerdown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [answerMenu]);
  const toggleSourcesPanel = () => (isNavCollapsed ? setNavCollapsed(false) : closeNavPanel());
  const toggleStudyPanel = () => (isContextCollapsed ? setContextCollapsed(false) : closeContextPanel());
  const openNoteEditor = (note: Note | null) => {
    withViewTransition(() => {
      void editor.open(note);
      setNoteBlock('normal');
      setNoteMenu(null);
      setReader(null);
      setReaderExpanded(false);
      setContextView('notes');
      setContextCollapsed(false);
    });
  };
  const noteBodyRef = useRef<HTMLDivElement>(null);
  const [noteMenu, setNoteMenu] = useState<null | 'block' | 'more'>(null);
  const [noteFormats, setNoteFormats] = useState({ bold: false, italic: false });
  const [noteBlock, setNoteBlock] = useState('normal');
  const flushNote = editor.finish;
  const flushRef = useRef(flushNote);
  flushRef.current = flushNote;

  // Populate only when mounting the canvas. Updating innerHTML on input would
  // reset the browser selection and undo stack.
  const canvasVisible = isCreateNoteOpen && contextView === 'notes' && !reader;
  useLayoutEffect(() => {
    const el = noteBodyRef.current;
    if (!canvasVisible || !el) return;
    el.innerHTML = sanitizeNoteHtml(noteFormContent);
    try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch { /* unsupported */ }
  }, [canvasVisible, editor.view?.session]);
  const noteIsBlank = (el: HTMLElement) => !(el.textContent ?? '').trim() && !el.querySelector('hr,li,pre,img');
  const noteInput = () => {
    const el = noteBodyRef.current;
    if (!el) return;
    const html = noteIsBlank(el) ? '' : el.innerHTML;
    editor.edit({ html });
    noteSyncFormats();
  };
  const noteExec = (cmd: string, value?: string) => {
    const el = noteBodyRef.current;
    if (!el) return;
    el.focus();
    try { document.execCommand(cmd, false, value); } catch { /* unsupported */ }
    noteInput();
  };
  const noteInsertHtml = (html: string) => noteExec('insertHTML', html);
  const noteSelectedText = () => window.getSelection()?.toString() ?? '';
  const escapeHtmlText = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const noteBlockFormat = (tag: 'p' | 'h1' | 'h2' | 'h3') => { noteExec('formatBlock', tag); setNoteBlock(tag === 'p' ? 'normal' : tag); setNoteMenu(null); };
  const noteLink = () => {
    const url = safeNoteUrl(window.prompt('Link URL', 'https://') ?? '');
    if (url) noteExec('createLink', url);
  };
  const noteInlineCode = () => noteInsertHtml(`<code>${escapeHtmlText(noteSelectedText() || 'code')}</code>`);
  const noteCodeBlock = () => noteInsertHtml(`<pre><code>${escapeHtmlText(noteSelectedText() || 'code')}</code></pre><p><br></p>`);
  const noteClearFormat = () => { noteExec('removeFormat'); noteExec('formatBlock', 'p'); noteExec('unlink'); setNoteMenu(null); };
  const noteMore = (cmd: () => void) => { cmd(); setNoteMenu(null); };
  const noteHistory = (cmd: 'undo' | 'redo') => noteExec(cmd);
  const noteSyncFormats = () => {
    const el = noteBodyRef.current;
    const sel = window.getSelection();
    if (!el || !sel || !sel.anchorNode || !el.contains(sel.anchorNode)) return;
    try {
      const block = String(document.queryCommandValue('formatBlock') || '').toLowerCase().replace(/[<>]/g, '');
      let bold = document.queryCommandState('bold');
      // Headings are bold by default; only count Bold as pressed there when the selection sits in an explicit <b>/<strong>.
      if (bold && /^h[1-3]$/.test(block)) {
        const n = sel.anchorNode;
        bold = Boolean((n instanceof Element ? n : n.parentElement)?.closest('b,strong'));
      }
      setNoteFormats({ bold, italic: document.queryCommandState('italic') });
      const v = String(document.queryCommandValue('formatBlock') || '').toLowerCase().replace(/[<>]/g, '');
      setNoteBlock(/^h[1-3]$/.test(v) ? v : 'normal');
    } catch { /* unsupported (e.g. tests) */ }
  };
  useEffect(() => {
    if (!isCreateNoteOpen) return;
    document.addEventListener('selectionchange', noteSyncFormats);
    return () => document.removeEventListener('selectionchange', noteSyncFormats);
  });
  // Close the block-style / more-formatting popovers on an outside press or Escape.
  useEffect(() => {
    if (!noteMenu) return;
    const onDown = (e: PointerEvent) => { if (!(e.target as Element | null)?.closest?.('[data-note-menu]')) setNoteMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setNoteMenu(null); } };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey, true); };
  }, [noteMenu]);
  // A note needs room: widen the study panel to 400px while one is open (and restore it afterwards).
  // Widening happens once, when the note opens: a width the user drags to afterwards is theirs and is never overridden.
  const noteWidthRestore = useRef<number | null>(null);
  const noteWidthApplied = useRef(false);
  useEffect(() => {
    if (isCreateNoteOpen && contextView === 'notes') {
      if (!noteWidthApplied.current) {
        noteWidthApplied.current = true;
        if (noteWidthRestore.current === null && ctxW < ctxNoteWidth()) { noteWidthRestore.current = ctxW; setCtxW(ctxNoteWidth()); }
      }
      // On <=1420px desktops the note editor would squeeze the chat, so Sources folds to its rail (not remembered).
      if (window.innerWidth <= 1420 && window.innerWidth > 1024 && !isNavCollapsed && !navAutoCollapsed.current) {
        navAutoCollapsed.current = true; setNavCollapsed(true, false);
      }
    } else if (noteWidthRestore.current !== null || noteWidthApplied.current) {
      noteWidthApplied.current = false;
      const prev = noteWidthRestore.current ?? ctxW;
      noteWidthRestore.current = null;
      setCtxW((w) => (w === ctxNoteWidth() ? prev : w));
    }
    if (!(isCreateNoteOpen && contextView === 'notes') && navAutoCollapsed.current) {
      navAutoCollapsed.current = false; setNavCollapsed(false, false);
    }
  }, [isCreateNoteOpen, contextView, ctxW]);
  // A shortcut never opens on top of another dialog; the dialog owns the keyboard until it closes.
  const dialogOpen = isAddSourceOpen || isCreateNoteOpen || isSettingsOpen || Boolean(viewingSource)
    || Boolean(renamingSource) || Boolean(managedSession);
  const shortcutRef = useRef({ dialogOpen, paletteOpen, toggleSourcesPanel, toggleStudyPanel });
  shortcutRef.current = { dialogOpen, paletteOpen, toggleSourcesPanel, toggleStudyPanel };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const shortcut = matchShortcut(e);
      if (!shortcut) return;
      const state = shortcutRef.current;
      if (shortcut === 'palette') {
        // Closing is also handled here, so the same keys that opened the palette close it.
        if (state.dialogOpen && !state.paletteOpen) return;
        e.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      if (state.dialogOpen || state.paletteOpen) return;
      e.preventDefault();
      if (shortcut === 'sources') state.toggleSourcesPanel();
      else state.toggleStudyPanel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Downloads the notebook's notes and the open chat as one Markdown file.
  const exportNotes = () => {
    const markdown = notebookMarkdown(subject.name, notes, messages, editor.view);
    const name = subject.name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'notebook';
    downloadFile(new Blob([markdown], { type: 'text/markdown' }), `${name}-notes.md`);
  };
  const exportWorkspace = async () => {
    if (editor.view && !await editor.save()) return false;
    await exportAllNotes();
    return true;
  };

  const buildPaletteItems = (): CommandItem[] => {
    const typeLabel = (t: string) => ({ pdf: 'PDF', url: 'Web page', pasted: 'Pasted text', markdown: 'Markdown', txt: 'Text' }[t] ?? 'Document');
    const items: CommandItem[] = [];
    if (onCreateConversation) {
      items.push({ id: 'a-new-session', group: 'Actions', label: 'New session', icon: 'session', keywords: 'conversation chat start', run: () => { void onCreateConversation(); } });
    }
    items.push(
      { id: 'a-add-sources', group: 'Actions', label: 'Add sources', icon: 'add', keywords: 'upload paste link pdf file', run: () => setIsAddSourceOpen(true) },
      { id: 'a-new-note', group: 'Actions', label: 'New note', icon: 'note', keywords: 'write save', run: () => openNoteEditor(null) },
      { id: 'a-history', group: 'Actions', label: 'Conversation history', icon: 'history', keywords: 'sessions past chats', run: () => setHistoryOpen(true) },
      { id: 'a-sources-panel', group: 'Actions', label: isNavCollapsed ? 'Show sources panel' : 'Hide sources panel', icon: 'sources', keywords: 'sidebar rail', shortcut: 'B', run: toggleSourcesPanel },
      { id: 'a-study-panel', group: 'Actions', label: isContextCollapsed ? 'Show notes panel' : 'Hide notes panel', icon: 'notes', keywords: 'notes study evidence', shortcut: '\\', run: toggleStudyPanel },
      { id: 'a-notebooks', group: 'Actions', label: 'Back to notebooks', icon: 'back', keywords: 'library home dashboard', run: backToNotebooks },
    );
    for (const c of conversations ?? []) {
      items.push({
        id: `c-${c.id}`, group: 'Sessions', icon: 'chat', label: c.title || 'New session',
        hint: c.id === activeConversationId ? 'Current session' : undefined,
        run: () => onSelectConversation?.(c.id),
      });
    }
    for (const src of readySources) {
      items.push({
        id: `s-${src.id}`, group: 'Sources', label: src.title,
        sourceBadge: { type: (src.source_type || 'doc').toLowerCase(), badge: (TYPE_INFO[(src.source_type || '').toLowerCase()] || { badge: 'DOC' }).badge },
        tag: 'Open in reader',
        keywords: `${typeLabel(src.source_type)} ${src.file_name} read view reader`, run: () => { void handleOpenSourceViewer(src); },
      });
    }
    for (const n of notes) {
      items.push({
        id: `n-${n.id}`, group: 'Notes', icon: 'note', label: n.title || 'Untitled note',
        hint: noteToText(n.content).replace(/\s+/g, ' ').trim().slice(0, 80) || undefined,
        keywords: noteToText(n.content).slice(0, 400), run: () => openNoteEditor(n),
      });
    }
    return items;
  };

  // --------------------------------------------------------------------------
  // CITATION INSPECTION HANDLERS
  // --------------------------------------------------------------------------
  // Show a view in the materials panel, opening it (as an overlay where it is one) if it is closed.
  const openContext = (view: 'notes' | 'retrieval' = 'notes') => {
    if (view) { setContextView(view); if (reader) { setReader(null); setReaderExpanded(false); } }
    setIsContextCollapsed(false);
  };
  // Sources live in the left panel; show it (as a drawer on narrow screens) when something points at them.
  const openSources = () => {
    setIsNavCollapsed(false);
    window.setTimeout(() => {
      const el = navPanelRef.current;
      if (el) { el.inert = false; if (isCompact) el.focus(); }
    }, 0);
  };

  // Filenames need not be unique. Use the saved ID whenever a citation has one.
  const sourceForCitation = (cit: Citation) => {
    if (cit.source_id) return sources.find((s) => s.id === cit.source_id);
    const name = normalizeFileName(cit.file);
    const files = sources.filter((s) => normalizeFileName(s.file_name) === name);
    const matches = files.length ? files : sources.filter((s) => normalizeFileName(s.title) === name);
    return matches.length === 1 ? matches[0] : undefined;
  };

  const handleSelectCitation = (cit: Citation, messageId: string, options?: { keepOpener?: boolean }) => {
    const active = document.activeElement;
    if (!options?.keepOpener) {
      evidenceOpenerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    }
    const activeCit: ActiveCitation = { ...cit, messageId };
    setSelectedCitation(activeCit);

    const matchingSource = sourceForCitation(cit);

    const fallbackSrc: Source = {
      id: cit.source_id || 'removed-source',
      subject_id: subject.id,
      user_id: 'user',
      title: cit.file,
      file_name: cit.file,
      status: 'ready',
      version: cit.source_version ?? 1,
      source_type: (cit.file.endsWith('.pdf') ? 'pdf' : cit.file.endsWith('.md') ? 'md' : 'txt') as any,
      page_count: 0,
      word_count: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const isReplaced = Boolean(matchingSource && cit.source_version && matchingSource.version !== cit.source_version);
    const targetSrc = matchingSource ?? fallbackSrc;
    startReader(
      targetSrc,
      cit.page,
      isReplaced ? 'current' : 'cited',
      isReplaced ? targetSrc.version : (cit.source_version ?? targetSrc.version),
      { messageId, citation: activeCit }
    );
  };

  const handleSelectPassageFromRetrieval = (fileName: string, pageNumber: number, sourceId: string) => {
    const matchingSource = sources.find((s) => s.id === sourceId);
    const cit: Citation = {
      file: fileName,
      page: pageNumber,
      source_id: sourceId,
      source_version: matchingSource?.version ?? 1,
    };
    handleSelectCitation(cit, '');
  };

  // --------------------------------------------------------------------------
  // SOURCE READER
  // --------------------------------------------------------------------------
  const [readerAnnouncement, setReaderAnnouncement] = useState('');
  const [readerFocusTick, setReaderFocusTick] = useState(0);
  const returnTargetRef = useRef<ReturnTarget | null>(null);
  const readerExpandRef = useRef<HTMLButtonElement>(null);
  const readerHeadingRef = useRef<HTMLHeadingElement>(null);
  const readerSource = reader ? sources.find((s) => s.id === reader.sourceId) : undefined;
  const readerRemoved = Boolean(reader && !readerSource);
  const readerText = useSourceText(subject.id, reader && readerSource ? reader.sourceId : null, readerSource?.version ?? null, Boolean(reader && readerSource));
  const readerNotice: ReaderNotice = !reader || reader.mode === 'cited' ? 'none' : reader.replaced ? 'replaced' : 'current';

  // Text to look for on the page: the full chunks saved with the answer, else the saved excerpt.
  const readerPassages = React.useMemo<PassageInput[]>(() => {
    if (!reader || reader.mode !== 'cited' || !reader.cite) return [];
    const cit = reader.cite.citation;
    const msg = messages.find((m) => m.id === reader.cite!.messageId);
    const chunks = (msg?.retrieved ?? []).filter((r) => {
      const file = r.file || r.file_name;
      const pg = r.page !== undefined ? r.page : r.page_number;
      const t = r.text || r.chunk_text;
      if (r.source_version && cit.source_version && r.source_version !== cit.source_version) return false;
      const matches = r.source_id ? r.source_id === reader.sourceId
        : !!file && normalizeFileName(file) === normalizeFileName(cit.file);
      return matches && pg === reader.page && typeof t === 'string' && t.trim().length > 0;
    });
    if (chunks.length) return chunks.map((r) => ({ text: (r.text || r.chunk_text) as string, kind: 'passage' as const }));
    return cit.excerpt && cit.page === reader.page ? [{ text: cit.excerpt, kind: 'excerpt' as const }] : [];
  }, [reader, messages]);

  const announce = (message: string) => {
    setReaderAnnouncement('');
    window.setTimeout(() => setReaderAnnouncement(message), 30);
  };
  const readerScroller = () => chatAreaRef.current?.querySelector<HTMLElement>('.thread-scroll-container') ?? null;
  const prefersReducedMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Accepts a getter so the target is looked up after React has re-rendered.
  const focusSoon = (target: HTMLElement | null | undefined | (() => HTMLElement | null | undefined)) => window.setTimeout(() => {
    const el = typeof target === 'function' ? target() : target;
    if (el && el.isConnected) el.focus({ preventScroll: true });
  }, 0);

  // Opening a source to read it, with no citation: first page, no passage mark.
  const openSourceInReader = (src: Source) => {
    if (src.status !== 'ready') return;
    startReader(src, 1, 'cited', src.version, null);
    // The navigation drawer would cover the sheet on small screens.
    if (isCompact) setIsNavCollapsed(true);
  };
  const startReader = (
    src: Source, page: number, intent: 'cited' | 'current', version: number,
    cite: { messageId: string; citation: ActiveCitation } | null,
  ) => {
    const active = document.activeElement;
    const opener = active instanceof HTMLElement && active !== document.body ? active : null;
    let keyboard = false;
    try { keyboard = active instanceof HTMLElement && active.matches(':focus-visible'); } catch { /* unsupported */ }
    returnTargetRef.current = { opener, anchorTurnId: null, anchorOffset: 0, scrollTop: 0, userScrolled: false };
    setReader({
      sourceId: src.id,
      page,
      mode: intent,
      version,
      cite,
      // Remembered across a reader opened on top of a reader, so closing restores the original state.
      panelWasCollapsed: reader ? reader.panelWasCollapsed : isContextCollapsed,
      replaced: false,
    });
    setReaderExpanded(false);
    // Opening the panel for the reader is temporary: the saved panel preference is never written.
    if (isContextCollapsed) setContextCollapsed(false, false);
    announce(intent === 'current' ? `Opened current version of ${src.title}` : `Opened ${src.title}`);
    if (keyboard) setReaderFocusTick((t) => t + 1);
  };
  useEffect(() => {
    if (readerFocusTick > 0) focusSoon(readerHeadingRef.current);
  }, [readerFocusTick]);

  const closeReader = () => {
    const wasCollapsed = reader?.panelWasCollapsed ?? false;
    const opener = returnTargetRef.current?.opener;
    returnTargetRef.current = null;
    setReader(null);
    setReaderExpanded(false);
    if (wasCollapsed) setContextCollapsed(true, false);
    announce('Reader closed');
    // The opener may have been replaced while the reader was open (the pointer stands in for the button
    // while expanded), so fall back to the current "Open source" button, then the evidence block.
    const back = () => (opener && opener.isConnected && !opener.closest('[inert]') ? opener : null)
      ?? document.querySelector<HTMLElement>('[data-testid="open-reader-btn"]')
      ?? chatAreaRef.current;
    if (wasCollapsed) {
      focusSoon(() => back() ?? contextToggleRef.current);
    } else {
      focusSoon(() => back() ?? contextPanelRef.current);
    }
  };

  const expandReader = () => {
    const scroller = readerScroller();
    const t = returnTargetRef.current ?? { opener: null, anchorTurnId: null, anchorOffset: 0, scrollTop: 0, userScrolled: false };
    t.userScrolled = false;
    if (scroller) {
      const top = scroller.getBoundingClientRect().top;
      const turn = Array.from(scroller.querySelectorAll<HTMLElement>('[data-turn-id]')).find((el) => el.getBoundingClientRect().top >= top);
      t.scrollTop = scroller.scrollTop;
      t.anchorTurnId = turn?.dataset.turnId ?? null;
      t.anchorOffset = turn ? turn.getBoundingClientRect().top - top : 0;
    }
    returnTargetRef.current = t;
    setReaderExpanded(true);
    announce('Reader expanded');
  };

  const collapseReader = () => {
    if (!readerExpanded) return;
    const scroller = readerScroller();
    const t = returnTargetRef.current;
    const slot = chatAreaRef.current?.closest('.workspace-layout')?.querySelector<HTMLElement>('.context-slot') ?? null;
    if (scroller) scroller.style.overflowAnchor = 'none'; // the browser must not move the scroll while the width animates
    setReaderExpanded(false);
    announce('Returned to the answer');

    const finish = () => {
      if (scroller) {
        if (t && !t.userScrolled) {
          const anchor = t.anchorTurnId
            ? Array.from(scroller.querySelectorAll<HTMLElement>('[data-turn-id]')).find((el) => el.dataset.turnId === t.anchorTurnId)
            : undefined;
          if (anchor) {
            scroller.scrollTop += anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - t.anchorOffset;
          } else if (t.scrollTop <= scroller.scrollHeight - scroller.clientHeight) {
            scroller.scrollTop = t.scrollTop;
          }
        }
        scroller.style.overflowAnchor = '';
      }
      // Focus moves after the scroll, so it cannot scroll the answer away from the restored place.
      const target = [readerExpandRef.current, chatAreaRef.current].find((el) => el && el.isConnected);
      target?.focus({ preventScroll: true });
    };

    // Wait for the panel's width transition; an overlay or reduced motion has none to wait for.
    if (isContextOverlay || prefersReducedMotion() || !slot) {
      window.setTimeout(() => window.requestAnimationFrame(finish), 0);
      return;
    }
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      slot.removeEventListener('transitionend', onEnd);
      window.clearTimeout(timer);
      finish();
    };
    const onEnd = (e: TransitionEvent) => { if (e.target === slot && e.propertyName === 'width') run(); };
    slot.addEventListener('transitionend', onEnd);
    const duration = (parseFloat(getComputedStyle(slot).transitionDuration) || 0.25) * 1000;
    const timer = window.setTimeout(run, duration + 50);
  };

  // Escape steps back one level: expanded reader, then the reader/panel (overlay), then nothing when docked.
  const handlePanelEscape = () => {
    if (readerExpanded) collapseReader();
    else if (reader) closeReader();
    else closeContextPanel();
  };
  panelEscapeRef.current = handlePanelEscape;
  readerEscapeRef.current = () => { if (readerExpanded) collapseReader(); };

  const onNavToggle = () => {
    if (navHiddenByReader) {
      collapseReader();
      if (isNavCollapsed) setNavCollapsed(false);
    } else if (isNavCollapsed) {
      setNavCollapsed(false);
    } else {
      closeNavPanel();
    }
  };

  const goToReaderPage = (page: number) => {
    if (!reader) return;
    setReader({ ...reader, page });
    const order = readerText.order;
    const total = readerSource && readerSource.page_count > 0 ? readerSource.page_count : order.length;
    const unit = readerSource && readerSource.source_type !== 'pdf' ? 'Section' : 'Page';
    announce(`${unit} ${page}${total ? ` of ${total}` : ''}`);
  };

  // The student scrolling the conversation themselves (not the reflow) cancels the scroll restore.
  useEffect(() => {
    if (!readerExpanded) return;
    const scroller = readerScroller();
    if (!scroller) return;
    const mark = () => { if (returnTargetRef.current) returnTargetRef.current.userScrolled = true; };
    const onKey = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) mark();
    };
    const onPointer = (e: PointerEvent) => {
      // Only a press on the scrollbar itself, not on content inside the scroller.
      if (e.target === scroller) mark();
    };
    scroller.addEventListener('wheel', mark, { passive: true });
    scroller.addEventListener('touchmove', mark, { passive: true });
    scroller.addEventListener('keydown', onKey);
    scroller.addEventListener('pointerdown', onPointer);
    return () => {
      scroller.removeEventListener('wheel', mark);
      scroller.removeEventListener('touchmove', mark);
      scroller.removeEventListener('keydown', onKey);
      scroller.removeEventListener('pointerdown', onPointer);
    };
  }, [readerExpanded]);

  // A source opened without a citation starts at its first stored page, whatever that number is.
  useEffect(() => {
    if (reader && !reader.cite && readerText.status === 'ready' && !readerText.order.includes(reader.page)) {
      setReader({ ...reader, page: readerText.order[0] });
    }
  }, [reader, readerText.status, readerText.order]);

  // The reader closes with its conversation; a replaced source switches to its current text.
  useEffect(() => {
    setReader(null);
    setReaderExpanded(false);
  }, [activeConversationId]);
  useEffect(() => {
    if (reader && reader.mode === 'cited' && readerSource && readerSource.version !== reader.version) {
      setReader({ ...reader, mode: 'current', version: readerSource.version, replaced: true });
    }
  }, [reader, readerSource]);

  // --------------------------------------------------------------------------
  // ANSWER ACTIONS
  // --------------------------------------------------------------------------
  const handleCopyAnswer = async (text: string, msgId: string) => {
    setActionError(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMsgId(msgId);
      setTimeout(() => setCopiedMsgId(null), 2500);
    } catch {
      setActionError({ id: msgId, text: 'Could not copy this answer. Select the text and copy it manually.' });
    }
  };

  const handleSaveToNote = async (msg: MessageItem) => {
    if (savingNoteMsgId === msg.id || savedNoteMsgId === msg.id) return;
    setActionError(null);
    setSavingNoteMsgId(msg.id);
    try {
      await onSaveAnswerAsNote(msg);
      setSavedNoteMsgId(msg.id);
      openContext('notes');
      setTimeout(() => setSavedNoteMsgId(null), 2500);
    } catch {
      setActionError({ id: msg.id, text: 'Could not save this answer to notes. Please try again.' });
    } finally {
      setSavingNoteMsgId(null);
    }
  };

  const retryAnswer = async (message: MessageItem) => {
    if (chatLoading || historyLoading) return;
    const idx = messages.findIndex((m) => m.id === message.id);
    const previous = messages[idx - 1];
    if (previous?.role !== 'user') return;
    setActionError(null);
    setRetryingMessageId(message.id);
    try {
      await onSendMessage(previous.content, { is_retry: true, retry_message_id: message.id });
      // A failed POST restores its text to the composer. A successful retry
      // consumes that draft only if the user has not started a different one.
      if (message.id.startsWith('error-') && draftKeyRef.current === draftKey && question.trim() === previous.content) {
        if (readDraft(draftKey).trim() === previous.content) writeDraft(draftKey, '');
        setQuestionState((value) => value.trim() === previous.content ? '' : value);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Please try again.';
      setActionError({ id: message.id, text: `Could not retry this answer. ${reason}` });
    } finally {
      setRetryingMessageId(null);
    }
  };

  const composerScope: ComposerScope = {
    sources,
    selectedSourceIds,
    onToggleSource: (id) => handleToggleSource(id),
    onSelectAllReady: () => handleSelectAllSources(),
    onClearSources: () => handleClearSources(),
    onOpenMaterials: () => openSources(),
  };

  // Whether a cited source has since been removed or replaced, so its marker can say so.
  const citationStateOf = (c: Citation): 'replaced' | 'removed' | undefined => {
    const src = sourceForCitation(c);
    if (!src) return 'removed';
    return typeof c.source_version === 'number' && src.version !== c.source_version ? 'replaced' : undefined;
  };

  const handleSeeRetrieval = (messageId: string) => {
    setSelectedRetrievalMessageId(messageId);
    openContext('retrieval');
    setTimeout(() => {
      contextPanelRef.current?.focus();
    }, 0);
  };

  // Filtered sources & notes
  const displayTitleFor = (src: Source) => (autoRename ? autoCleanTitle(src) : src.title);
  const filteredSources = sources.filter((s) => {
    if (!sourceSearch.trim()) return true;
    const q = sourceSearch.toLowerCase();
    return s.title.toLowerCase().includes(q) || s.file_name.toLowerCase().includes(q) || displayTitleFor(s).toLowerCase().includes(q);
  });
  if (sourceSort) {
    filteredSources.sort((a, b) => {
      if (sourceSort === 'title') return displayTitleFor(a).localeCompare(displayTitleFor(b), undefined, { sensitivity: 'base', numeric: true });
      return (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0);
    });
  }
  const allReadySelected = readySources.length > 0 && readySources.every((s) => selectedSourceIds.includes(s.id));
  const someReadySelected = readySources.some((s) => selectedSourceIds.includes(s.id));
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someReadySelected && !allReadySelected;
  });
  const toggleAutoRename = () => {
    const next = !autoRename;
    setAutoRename(next);
    try { window.localStorage.setItem(AUTO_RENAME_KEY, next ? '1' : '0'); } catch { /* choice applies for this visit */ }
  };
  const toggleSelectAll = () => onSelectSources(allReadySelected ? [] : readySources.map((s) => s.id));

  const filteredNotes = notes.filter((n) => {
    if (!noteSearch.trim()) return true;
    const q = noteSearch.toLowerCase();
    return n.title.toLowerCase().includes(q) || noteToText(n.content).toLowerCase().includes(q);
  });


  return (
    <div className={`workspace-root workspace-layout${resizing ? ' is-resizing' : ''}`} ref={rootRef}
      style={{
        ...(isCompact ? {} : { '--nav-w': `${navW}px`, '--sources-panel-width': `${navW}px` }),
        ...(isContextOverlay || reader ? {} : { '--ctx-w': `${ctxW}px`, '--study-panel-width': `${ctxW}px` }),
      } as React.CSSProperties}
      data-nav-open={!isNavCollapsed && !navHiddenByReader} data-context-open={!isContextCollapsed}
      data-note-open={contextView === 'notes' && isCreateNoteOpen && !reader ? 'true' : undefined}
      data-reader={reader ? (readerExpanded ? 'expanded' : 'compact') : undefined}>
      <div className="sr-only" role="status" aria-live="polite" data-testid="reader-live-region">{readerAnnouncement}</div>
      <input
        ref={replaceFileInputRef}
        type="file"
        accept=".pdf,.txt,.md,.markdown"
        style={{ display: 'none' }}
        onChange={handleReplaceFileChange}
      />

      <header className="workspace-top-bar workspace-control-bar">
        <div className="workspace-header-left">
          <div className="workspace-brand">
            <button type="button" className="workspace-logo-btn workspace-back-btn"
              onClick={backToNotebooks} title="All notebooks" aria-label="Back to notebooks">
              <BrandLogo size={24} />
            </button>
          </div>
          <div className="workspace-subject-pill workspace-notebook-identity" aria-busy={titleChange?.status === 'saving'}>
            <NotebookTitle name={titleChange?.status === 'saving' ? titleChange.name : subject.name}
              onRename={onRenameSubject && titleChange?.status !== 'saving' ? renameNotebook : undefined} editSignal={renameTick} />
          </div>
        </div>
        <div className="workspace-top-right workspace-essential-actions">
          <BackendStatus className="backend-status-bar" />
          <div className="header-menu-root palette-root">
          <button type="button" className="workspace-history-btn" onClick={() => setPaletteOpen((o) => !o)} aria-label="Search and commands"
            title={`Search and commands (${shortcutLabel('K')})`} aria-haspopup="dialog" aria-expanded={paletteOpen} data-palette-trigger data-testid="open-command-palette">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></svg><span>Search</span><kbd className="workspace-kbd" aria-hidden="true">{shortcutLabel('K')}</kbd>
          </button>
          {paletteOpen && <CommandPalette items={buildPaletteItems()} onClose={() => setPaletteOpen(false)} />}
          </div>
          <div className="header-menu-root" ref={historyRootRef}>
            <button type="button" ref={historyBtnRef} className="workspace-history-btn" onClick={() => setHistoryOpen((o) => !o)} aria-label="Conversation history" title="Conversation history" aria-haspopup="dialog" aria-expanded={historyOpen}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 11a9 9 0 119 10M3 4v7h7M12 7v5l3 2"/></svg>
            </button>
            {historyOpen && (
              <div className="header-menu history-popover" role="dialog" aria-label="Conversation history">
                <SessionsPopoverList conversations={conversations ?? []} activeConversationId={activeConversationId}
                  onNewSession={onCreateConversation ? () => { void onCreateConversation(); setHistoryOpen(false); } : undefined}
                  managementDisabled={creatingSession || chatLoading || historyLoading || historyError}
                  onManageSession={onRenameConversation && onDeleteConversation ? session => {
                    setHistoryOpen(false);
                    historyBtnRef.current?.focus();
                    setManagedSession(session);
                  } : undefined}
                  onSelectSession={onSelectConversation ? id => { onSelectConversation(id); setHistoryOpen(false); } : undefined} />
              </div>
            )}
          </div>
          {isDemoMode && <span className="demo-pill" data-testid="demo-pill">Public demo</span>}
          <WorkspaceHeaderMenus hasChat={messages.length > 0}
            answerDepth={responseSettings?.response_length ?? 'default'}
            onAnswerDepth={(depth) => saveSettings(settingsForDepth(depth))}
            onConfigureChat={openSettings}
            onCustomize={() => setRenameTick((n) => n + 1)}
            onRetrievalAnalytics={() => { setSelectedRetrievalMessageId(null); openContext('retrieval'); }}
            onExportNotes={exportNotes}
            onExportWorkspace={exportWorkspace}
            onClearChat={onClearChat}
            onResetWorkspace={onResetWorkspace && (async () => {
              if (!editor.view || await editor.save()) await onResetWorkspace();
            })} />
        </div>
      </header>
      {titleChange?.status === 'failed' && (
        <div role="alert" className="form-error-banner notebook-rename-error">
          <span>Could not rename this notebook.</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void renameNotebook(titleChange.name)}>
            Retry rename
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTitleChange(null)}>Dismiss</button>
        </div>
      )}
      {/* ======================================================================
          3-COLUMN WORKSPACE BODY
          ====================================================================== */}
      <div className="workspace-body">
        {(contextOverlayOpen || navDrawerOpen) && (
          <div className="sidebar-overlay workspace-panels-overlay" aria-hidden="true"
            onClick={() => {
              if (contextOverlayOpen) closeContextPanel();
              else closeNavPanel();
            }} />
        )}
        <div className="workspace-canvas">
        {/* LEFT: sources (notebook, add, find, selection, list) */}
        <div className={`nav-slot ${isNavCollapsed || navHiddenByReader ? 'is-collapsed' : ''}`}>
          {isNavCollapsed && resizeHandle('left', false)}
          {(isNavCollapsed || navHiddenByReader) && (
            <div className="nav-expand-rail" role="toolbar" aria-label="Sources rail" aria-orientation="vertical">
              <button type="button" ref={navToggleRef} className="rail-icon-btn workspace-nav-toggle" onClick={onNavToggle}
                title={`Show sources panel (${shortcutLabel('B')})`}
                aria-label="Toggle sources panel" aria-expanded={false} aria-controls="workspace-nav-panel">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true">
                  <rect x="3" y="3" width="18" height="18" rx="3" /><path d="M9 3v18" />
                </svg>
              </button>
              <button type="button" className="rail-icon-btn" onClick={() => setIsAddSourceOpen(true)}
                aria-label="Add sources" title="Add sources">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true">
                  <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>
              {sources.length > 0 && <span className="nav-rail-divider" aria-hidden="true" />}
              <div className="nav-rail-sources">
                {sources.map((src) => {
                  const t = (src.source_type || 'doc').toLowerCase();
                  const info = TYPE_INFO[t] || { badge: 'DOC', label: 'Document' };
                  const tip = `${displayTitleFor(src)}${src.status === 'ready' && src.page_count > 0 ? ` · ${src.page_count} ${src.page_count === 1 ? 'page' : 'pages'}` : ''}`;
                  return (
                    <button key={src.id} type="button" className={`rail-icon-btn rail-source-btn ${selectedSourceIds.includes(src.id) ? 'is-selected' : ''}`}
                      data-tip={tip} aria-label={tip} aria-pressed={selectedSourceIds.includes(src.id)}
                      disabled={src.status !== 'ready'} onClick={() => handleToggleSource(src.id)}>
                      <SourceTypeIcon type={t} badge={info.badge} />
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <aside className="workspace-nav workspace-sources-rail sources-panel" id="workspace-nav-panel" aria-label="Sources"
            aria-hidden={isNavCollapsed || navHiddenByReader} ref={navPanelRef} tabIndex={-1}>
            {!isNavCollapsed && resizeHandle('left', true)}
            <div className="rail-header sources-panel-header">
              <div className="rail-title-group">
                <h2 className="rail-title" aria-label={`Sources (${sources.length})`}>Sources<span className="sr-only"> ({sources.length})</span></h2>
                <span className="rail-count-pill" aria-hidden="true">{sources.length}</span>
              </div>
              <button type="button" className="rail-icon-btn workspace-nav-toggle" onClick={onNavToggle}
                title={`Hide sources panel (${shortcutLabel('B')})`}
                aria-label="Toggle sources panel" aria-expanded={!isNavCollapsed && !navHiddenByReader} aria-controls="workspace-nav-panel">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true">
                  <rect x="3" y="3" width="18" height="18" rx="3" /><path d="M9 3v18" />
                </svg>
              </button>
            </div>
            <div
              className={`sources-panel-body ${isPanelDragOver ? 'is-drag-over' : ''}`}
              onDragOver={(e) => {
                if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
                e.preventDefault();
                setIsPanelDragOver(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsPanelDragOver(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setIsPanelDragOver(false);
                const files = Array.from(e.dataTransfer?.files || []);
                if (files.length > 0) {
                  setDroppedFiles(files);
                  setIsAddSourceOpen(true);
                }
              }}
            >
              {sources.length > 0 && (
              <div className="sources-search-row">
                  {sources.length > 0 && (
                    <label className="rail-find sources-search">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><line x1="20" y1="20" x2="16.5" y2="16.5" /></svg>
                      <input type="search" placeholder="Filter sources..." aria-label="Find in sources" value={sourceSearch}
                        onChange={(e) => setSourceSearch(e.target.value)} />
                    </label>
                  )}
                  <button type="button" className="sources-add-btn" onClick={() => setIsAddSourceOpen(true)} data-testid="add-source-btn"
                    aria-label="Add sources" title="Add sources">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true">
                      <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                    </svg>
                  </button>
                </div>
              )}

              {sources.length > 0 && (
                <div className="sources-toolbar">
                  <div className="sources-toolbar-left">
                    <button type="button" className={`sources-tool-btn ${autoRename ? 'is-active' : ''}`} onClick={toggleAutoRename}
                      aria-label={autoRename ? 'Restore original filenames' : 'Clean up source titles'} aria-pressed={autoRename} data-tip={autoRename ? 'Restore original filenames' : 'Clean up source titles'}>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z" /><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" />
                      </svg>
                    </button>
                    <div className="sources-sort" ref={sortRootRef}>
                      <button type="button" className={`sources-tool-btn ${isSortOpen || sourceSort ? 'is-active' : ''}`} aria-label="Sort sources"
                        aria-haspopup="menu" aria-expanded={isSortOpen} title="Sort sources" onClick={() => setIsSortOpen((o) => !o)}>
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                          <line x1="4" y1="7" x2="20" y2="7" /><line x1="4" y1="12" x2="15" y2="12" /><line x1="4" y1="17" x2="10" y2="17" />
                        </svg>
                      </button>
                      {isSortOpen && (
                        <div className="sources-sort-menu" role="menu" aria-label="Sort sources">
                          {SORT_OPTIONS.map((o) => (
                            <button key={o.value} type="button" role="menuitemradio" aria-checked={sourceSort === o.value}
                              className={`sources-sort-item ${sourceSort === o.value ? 'is-selected' : ''}`}
                              onClick={() => { setSourceSort(o.value); setIsSortOpen(false); }}>
                              <span>{o.label}</span>
                              {sourceSort === o.value && (
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.5" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>
                              )}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  <label className="sources-select-all">
                    <span>Select all</span>
                    <input ref={selectAllRef} type="checkbox" className="source-row-checkbox" checked={allReadySelected}
                      disabled={readySources.length === 0} onChange={toggleSelectAll} aria-label="Select all sources" data-testid="select-all-sources" />
                  </label>
                </div>
              )}

              {sources.length === 0 ? (
                <div className="sources-empty" data-testid="sources-drop-zone">
                  <svg className="sources-empty-icon" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h4" />
                  </svg>
                  <p className="sources-empty-title">Drop PDFs or notes here</p>
                  <button type="button" className="sources-empty-link" onClick={() => setIsAddSourceOpen(true)}>+ Add source</button>
                </div>
              ) : (
                <>
                  <p className="sr-only" aria-live="polite">{selectedSourceIds.length} of {readySources.length} selected</p>
                  <div className="sources-list-scroll sources-list">
                    {filteredSources.length === 0 ? (
                      <p className="sidebar-empty-box"><EmptyStateIcon />No sources matching search.</p>
                    ) : (
                      <ul className="workspace-sources-ul sources-list-items">
                        {filteredSources.map((s) => (
                          <SourceRow
                            key={s.id}
                            source={s}
                            displayTitle={displayTitleFor(s)}
                            isSelected={selectedSourceIds.includes(s.id)}
                            replacing={replacingSources.includes(s.id)}
                            onToggle={() => handleToggleSource(s.id)}
                            onView={() => handleOpenSourceViewer(s)}
                            onRead={() => openSourceInReader(s)}
                            onRename={() => { setRenamingSource(s); setNewSourceTitle(s.title); }}
                            onRetry={() => { void onRetrySource(s).catch((err) => alert(err.message || 'Could not retry this source.')); }}
                            onReplace={() => handleTriggerReplace(s)}
                            onRemove={() => {
                              if (window.confirm(`Remove source "${s.title}" from this notebook?`)) {
                                void onDeleteSource(s).catch((err) => alert(err.message || 'Could not delete this source.'));
                              }
                            }}
                          />
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              )}

              {sources.length > 0 && <div className="rail-footer">
                <form className="sources-web-search" role="search" aria-label="Add a web page as a source" onSubmit={handleWebSearch}>
                  <input type="search" className="sources-web-input" placeholder="Paste a link to add it"
                    aria-label="Search the web for new sources" value={webQuery}
                    onChange={(e) => { setWebQuery(e.target.value); if (webHint) setWebHint(''); }} />
                  <div className="sources-web-controls">
                    <button type="submit" className="sources-web-go" aria-label="Add this link as a source" title="Add this link as a source">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="5" y1="12" x2="19" y2="12" />
                        <polyline points="13 6 19 12 13 18" />
                      </svg>
                    </button>
                  </div>
                  {webHint && <p className="sources-web-hint" role="status">{webHint}</p>}
                </form>
              </div>}
            </div>
          </aside>
        </div>

        {/* --------------------------------------------------------------------
            2. CENTER CHAT AREA: Chat-style reading experience
            -------------------------------------------------------------------- */}
        <section className="workspace-main-area workspace-center" aria-label="Chat" ref={chatAreaRef} tabIndex={-1} data-focus-fallback>
          {/* Conversation Thread */}
          {historyLoading ? (
            <div className="empty-state-scroll-container" role="status" aria-live="polite" aria-label="Loading conversation history" data-testid="chat-history-loading">
              <div className="empty-state-centered-box" style={{ maxWidth: '560px', width: '100%', alignItems: 'stretch' }}>
                <div className="skeleton-loader" aria-hidden="true" style={{ width: '100%' }}>
                  <span className="skeleton-line line-short" style={{ width: '35%', marginBottom: '14px' }} />
                  <span className="skeleton-line line-long" style={{ width: '92%', marginBottom: '8px' }} />
                  <span className="skeleton-line line-long" style={{ width: '78%', marginBottom: '28px' }} />
                  <span className="skeleton-line line-short" style={{ width: '28%', marginBottom: '14px' }} />
                  <span className="skeleton-line line-long" style={{ width: '88%', marginBottom: '8px' }} />
                  <span className="skeleton-line line-med" style={{ width: '64%' }} />
                </div>
              </div>
            </div>
          ) : historyError ? (
            <div className="empty-state-scroll-container">
              <div className="empty-state-centered-box">
                <p role="alert">{activeConversationId
                  ? 'Could not load this conversation. Check your connection and try again.'
                  : 'Could not start a new session. Check your connection and try again.'}</p>
                {activeConversationId && onSelectConversation && (
                  <button type="button" className="btn btn-secondary" onClick={() => onSelectConversation(activeConversationId)}>
                    Retry conversation
                  </button>
                )}
                {!activeConversationId && onCreateConversation && (
                  <button type="button" className="btn btn-secondary" onClick={() => void onCreateConversation()}>
                    Retry new session
                  </button>
                )}
              </div>
            </div>
          ) : sources.length === 0 && messages.length === 0 ? (
            <div className="empty-state-scroll-container">
              <div className="study-intro workspace-zero-sources-box" data-testid="zero-sources-state">
                <BrandLogo size={28} />
                <h1 className="study-intro-heading" data-testid="empty-state-heading">Start your study space</h1>
                <p className="study-intro-sub">Bring your course PDFs, lecture notes, or web pages to ask grounded questions and write study notes.</p>
                <div className="study-card-grid" role="group" aria-label="Add sources">
                  <button type="button" className="study-card" onClick={() => openSourceEntry('upload')} data-testid="add-first-source-btn">
                    <span>Upload PDFs or notes</span><span className="study-card-arrow" aria-hidden="true">→</span>
                  </button>
                  <button type="button" className="study-card" onClick={() => openSourceEntry('paste')}>
                    <span>Paste lecture text</span><span className="study-card-arrow" aria-hidden="true">→</span>
                  </button>
                  <button type="button" className="study-card" onClick={() => openSourceEntry('url')}>
                    <span>Import a webpage</span><span className="study-card-arrow" aria-hidden="true">→</span>
                  </button>
                </div>
              </div>
            </div>
          ) : messages.length === 0 ? (
            <div className="empty-state-scroll-container">
              <div className="study-intro" data-testid="starter-state">
                <BrandLogo size={28} />
                <h1 className="study-intro-heading" data-testid="empty-state-heading">What do you want to study?</h1>
                <p className="study-intro-sub">Ask a question across your selected sources—answers cite exact pages and flag conflicting updates.</p>

                {readySources.length > 0 && !someReadySelected && (
                  <div className="workspace-no-sources-alert" role="status">
                    <p>Choose a source for your question.</p>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={handleSelectAllSources}>Select all ready sources</button>
                  </div>
                )}
                {someReadySelected && (
                  <div className="study-card-grid" role="group" aria-label="Starter questions">
                    {STARTER_PROMPTS.map((q) => (
                      <button key={q} type="button" className="study-card" onClick={() => { void Promise.resolve(onSendMessage(q)).catch(() => undefined); }}>
                        <span>{q}</span><span className="study-card-arrow" aria-hidden="true">→</span>
                      </button>
                    ))}
                  </div>
                )}

                {readySources.length === 0 && (
                  <div className="workspace-no-sources-alert" role="status">
                    <p>No ready sources in this notebook yet.</p>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setIsAddSourceOpen(true)}
                    >
                      Add course materials
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="thread-scroll-container">
                <div className="thread-content-max">
                  <div className="thread-messages-list">
                    {messages.map((msg) => {
                      const isThisRetrying = retryingMessageId === msg.id && chatLoading;
                      return (
                      <div key={msg.id} className={`thread-turn turn-${msg.role}`} data-turn-id={msg.id}>
                        {msg.role === 'user' ? (
                          <div className="user-turn-wrapper">
                            <h2 className="question-heading" data-testid="question-heading">{msg.content}</h2>
                          </div>
                        ) : isThisRetrying ? (
                          <div className="assistant-message message-loading in-place-retry" role="status" aria-label="Thinking" data-testid={`retry-loading-${msg.id}`}>
                            <span className="thinking-dot" role="img" aria-label="Thinking" />
                          </div>
                        ) : (
                          <div className="assistant-message">
                            {actionError?.id === msg.id && <p role="alert" className="form-error-banner">{actionError.text}</p>}
                            {/* 1. Abstention / Not Found view */}
                            {msg.abstained || msg.abstain_reason === 'generation_failed' ? (
                              (() => {
                                const copy = abstainCopy(msg, selectedSourceIds.length);
                                const recoveryChips = ['Summarize selected sources', 'List key topics'];
                                const hasSyllabusOrPolicy = sources.some((s) =>
                                  /syllabus|policy|grading|schedule|handout|rule/i.test(s.title || s.file_name || '')
                                );
                                if (hasSyllabusOrPolicy) {
                                  recoveryChips.push('Show course policies');
                                } else {
                                  recoveryChips.push('Explain core concepts');
                                }
                                return (
                                  <div className="abstain-prose" data-testid="abstained-view" role={copy.tone === 'error' ? 'alert' : 'status'}>
                                    <p className="answer-text">
                                      {msg.abstain_reason === 'generation_failed'
                                        ? <><span>{copy.title}.</span> <span>{copy.body}</span></>
                                        : abstainText(msg, selectedSourceIds.length)}
                                    </p>
                                    {someReadySelected && <div className="abstain-recovery-chips" role="group" aria-label="Suggested follow-up questions">
                                      {recoveryChips.map((chipText) => (
                                        <button
                                          key={chipText}
                                          type="button"
                                          disabled={chatLoading}
                                          className="starter-chip-btn abstain-recovery-chip"
                                          onClick={() => { void Promise.resolve(onSendMessage(chipText)).catch(() => undefined); }}
                                        >
                                          {chipText}
                                        </button>
                                      ))}
                                    </div>}
                                    <div className="answer-action-toolbar">
                                      <button
                                        type="button"
                                        className="answer-action-btn"
                                        onClick={() => void retryAnswer(msg)} disabled={chatLoading || historyLoading || !someReadySelected}
                                        title="Retry question with current sources"
                                        aria-label="Retry question"
                                        data-tooltip="Retry"
                                        data-testid={`retry-btn-${msg.id}`}
                                      >
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" aria-hidden="true">
                                          <polyline points="1 4 1 10 7 10" />
                                          <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
                                        </svg>
                                      </button>
                                      {msg.retrieved && msg.retrieved.length > 0 && (
                                        <button
                                          type="button"
                                          className="answer-action-btn"
                                          onClick={() => handleSeeRetrieval(msg.id)}
                                          title="Retrieval details"
                                          aria-label="Retrieval details"
                                          data-tooltip="Retrieval details"
                                          data-testid={`see-retrieval-btn-${msg.id}`}
                                        >
                                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" aria-hidden="true">
                                            <circle cx="11" cy="11" r="7" />
                                            <line x1="21" y1="21" x2="16.65" y2="16.65" />
                                          </svg>
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        className="answer-action-btn delete-turn-btn"
                                        onClick={() => onDeleteMessage?.(msg.id)}
                                        aria-label="Remove turn"
                                        data-tooltip="Remove turn"
                                        data-testid={`delete-turn-btn-${msg.id}`}
                                      >
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" aria-hidden="true">
                                          <polyline points="3 6 5 6 21 6" />
                                          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                                        </svg>
                                      </button>
                                    </div>
                                  </div>
                                );
                              })()
                            ) : (
                              <div className="answer-view-container" data-testid="answer-view">
                                {/* Earlier source version warning */}
                                {(() => {
                                  const outdated = sources.filter((s) => {
                                    const msgVer = msg.source_versions?.[s.id];
                                    return msgVer !== undefined && s.version > msgVer;
                                  });
                                  if (outdated.length > 0) {
                                    return (
                                      <div
                                        className="outdated-version-badge"
                                        data-testid="outdated-source-warning"
                                      >
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2">
                                          <circle cx="12" cy="12" r="10" />
                                          <line x1="12" y1="8" x2="12" y2="12" />
                                          <line x1="12" y1="16" x2="12.01" y2="16" />
                                        </svg>
                                        <span>
                                          Based on earlier source version (
                                          {outdated
                                            .map((s) => `${s.title || s.file_name} v${msg.source_versions[s.id]}`)
                                            .join(', ')}{' '}
                                          vs current {outdated.map((s) => `v${s.version}`).join(', ')})
                                        </span>
                                      </div>
                                    );
                                  }
                                  return null;
                                })()}

                                {/* Grounded Answer Body */}
                                <div className="answer-text">
                                  <MarkdownRenderer
                                    content={stripCitationTags((msg.content || '').replace(SAMPLE_TAG, ''))}
                                    citations={msg.citations || []}
                                    isThisMessageSelected={selectedCitation?.messageId === msg.id}
                                    selectedCitation={selectedCitation}
                                    onSelectCitation={(cit) => handleSelectCitation(cit, msg.id)}
                                    citationState={citationStateOf}
                                  />
                                </div>

                                {/* Cross-Source Evidence Check: several sources, or a flagged contradiction */}
                                {(() => {
                                  const check = crossSourceCheck(msg);
                                  return check ? (
                                    <CrossSourceCheck
                                      check={check}
                                      onOpen={(o) => handleSelectCitation({ ...o, source_id: o.source_id ?? undefined }, msg.id)}
                                    />
                                  ) : null;
                                })()}

                                {/* One quiet icon row, hugging the last line: Copy, Save, Sources, Retry, Remove */}
                                <div className="answer-action-toolbar">
                                  <button type="button" className="answer-action-btn" onClick={() => handleCopyAnswer(stripCitationTags(msg.content || ''), msg.id)}
                                    aria-label="Copy" data-tooltip={copiedMsgId === msg.id ? 'Copied' : 'Copy'}>
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                                  </button>
                                  <button type="button" className="answer-action-btn" onClick={() => handleSaveToNote(msg)} disabled={!!savingNoteMsgId}
                                    data-tooltip={savedNoteMsgId === msg.id ? 'Saved to notes' : 'Save to notes'} aria-label="Save to note" data-testid={`save-note-btn-${msg.id}`}>
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" /></svg>
                                  </button>
                                  {msg.retrieved && msg.retrieved.length > 0 && (
                                    <span className="answer-sources-anchor" data-sources-menu>
                                      <button type="button" className="answer-action-btn"
                                        onClick={() => ((msg.citations || []).length > 0 ? setAnswerMenu((m) => (m?.id === msg.id && m.kind === 'sources' ? null : { id: msg.id, kind: 'sources' })) : handleSeeRetrieval(msg.id))}
                                        data-tooltip="Sources" aria-label="Sources" aria-haspopup="menu" aria-expanded={answerMenu?.id === msg.id && answerMenu.kind === 'sources'} data-testid={`sources-btn-${msg.id}`}>
                                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>
                                      </button>
                                      {answerMenu?.id === msg.id && answerMenu.kind === 'sources' && (
                                        <div className="answer-sources-menu" role="menu" aria-label="Sources for this answer">
                                          {(msg.citations || []).map((c, cIdx) => {
                                            const src = sourceForCitation(c);
                                            const label = src?.title || c.file?.replace(/\.(pdf|md|txt)$/i, '') || 'Source';
                                            const state = citationStateOf(c);
                                            if (state === 'removed') {
                                              return (
                                                <span key={`${c.file}-${c.page}-${cIdx}`} className="answer-sources-item is-removed" title={c.source_id ? `${label} was removed from the notebook` : 'This citation could not be matched to a single source.'}>
                                                  <span className="answer-sources-item-title">{label}</span><span className="answer-sources-item-page">{c.source_id ? 'removed' : 'unavailable'}</span>
                                                </span>
                                              );
                                            }
                                            const isReplaced = state === 'replaced';
                                            return (
                                              <button key={`${c.file}-${c.page}-${cIdx}`} type="button" role="menuitem" className="answer-sources-item"
                                                aria-label={isReplaced ? `Open current version in reader (v${src?.version})` : `${c.file}, page ${c.page}`}
                                                onClick={() => { setAnswerMenu(null); handleSelectCitation(c, msg.id); }}>
                                                <span className="answer-sources-item-title">{label}</span>
                                                <span className="answer-sources-item-page">{isReplaced ? `v${src?.version}` : `p. ${c.page}`}</span>
                                              </button>
                                            );
                                          })}
                                        </div>
                                      )}
                                    </span>
                                  )}
                                  <button type="button" className="answer-action-btn"
                                    onClick={() => void retryAnswer(msg)} disabled={chatLoading || historyLoading || !someReadySelected}
                                    aria-label="Retry question" data-tooltip="Retry" data-testid={`retry-btn-${msg.id}`}>
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true"><polyline points="1 4 1 10 7 10" /><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" /></svg>
                                  </button>
                                  <span className="answer-sources-anchor" data-sources-menu>
                                    <button type="button" className="answer-action-btn" onClick={() => setAnswerMenu((m) => (m?.id === msg.id && m.kind === 'more' ? null : { id: msg.id, kind: 'more' }))}
                                      aria-label="More actions" data-tooltip="More" aria-haspopup="menu" aria-expanded={answerMenu?.id === msg.id && answerMenu.kind === 'more'} data-testid={`more-btn-${msg.id}`}>
                                      <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" /></svg>
                                    </button>
                                    {answerMenu?.id === msg.id && answerMenu.kind === 'more' && (
                                      <div className="answer-sources-menu" role="menu" aria-label="More actions">
                                        {msg.retrieved && msg.retrieved.length > 0 && (
                                          <button type="button" role="menuitem" className="answer-sources-item" data-testid={`see-retrieval-btn-${msg.id}`}
                                            onClick={() => { setAnswerMenu(null); handleSeeRetrieval(msg.id); }}>Retrieval details</button>
                                        )}
                                        <button type="button" role="menuitem" className="answer-sources-item is-danger" data-testid={`delete-turn-btn-${msg.id}`}
                                          onClick={() => { setAnswerMenu(null); onDeleteMessage?.(msg.id); }}>Remove turn</button>
                                      </div>
                                    )}
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                    })}

                    {chatLoading && !retryingMessageId && (
                      <div className="thread-turn turn-assistant">
                        <div className="assistant-message message-loading" role="status" aria-label="Thinking">
                          <span className="thinking-dot" role="img" aria-label="Thinking" />
                        </div>
                      </div>
                    )}

                    <div ref={threadBottomRef} />
                  </div>
                </div>
              </div>

            </>
          )}
              {/* Pinned Bottom Composer */}
              {!isSettingsOpen && settingsError && (
                <div className="form-error-banner" role="alert">
                  {settingsError}{' '}
                  <button type="button" className="btn btn-secondary" onClick={openSettings}>Configure chat</button>
                  <button type="button" className="btn btn-secondary" onClick={() => setSettingsError(null)}>Dismiss</button>
                </div>
              )}
              <Composer
                question={question}
                setQuestion={setQuestion}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (question.trim() && !chatLoading) {
                    lastSendTimeRef.current = Date.now();
                    const q = question.trim();
                    const originalKey = draftKey;
                    try {
                      setQuestion('');
                      await onSendMessage(q);
                    } catch {
                      if (!readDraft(originalKey)) {
                        writeDraft(originalKey, q);
                        if (draftKeyRef.current === originalKey) setQuestionState((value) => value || q);
                      }
                    }
                  }
                }}
                loading={chatLoading}
                onStop={handleSafeStopGeneration}
                scope={composerScope}
                blockedReason={historyLoading ? 'Loading your conversation'
                  : historyError ? 'Retry your conversation to continue'
                  : sources.length === 0 ? 'Add a source to start chatting'
                  : readySources.length === 0 ? 'Waiting for a ready source'
                  : !someReadySelected ? 'Select a source to ask a question' : undefined}
                placeholder={phoneCopy ? 'Ask anything...' : 'Ask about your sources...'}
                onAddSources={() => openAddSources()}
                scrollDown={{ visible: showScrollDown, onClick: scrollThreadToBottom }}
                depth={{
                  value: responseSettings?.response_length ?? 'default',
                  onChange: (v) => saveSettings(settingsForDepth(v)),
                }}
              />
        </section>

        <div
          className={`context-slot ${isContextCollapsed ? 'is-collapsed' : ''}`}
        >
          {/* The slot is unclipped, so the whole 10px hit area sits centered on the seam (inside the aside it was cut to ~5px). */}
          {resizeHandle('right', false)}
        {isContextCollapsed && (
          <button type="button" ref={contextToggleRef} className="rail-icon-btn context-expand-btn" onClick={() => setContextCollapsed(false)}
            title={`Toggle study panel (${shortcutLabel('\\')})`} aria-label="Toggle study panel" aria-expanded={false} aria-controls="workspace-sources-panel">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="3" /><path d="M15 3v18" />
            </svg>
          </button>
        )}
        {/* --------------------------------------------------------------------
            RIGHT: floating materials panel (sources)
            -------------------------------------------------------------------- */}
        <aside
          className={`workspace-sidebar workspace-context-panel study-panel ${!isContextCollapsed ? 'sidebar-open' : ''}`}
          id="workspace-sources-panel" aria-hidden={isContextCollapsed} ref={contextPanelRef} tabIndex={-1}
          aria-label={reader ? 'Source reader' : 'Study panel'} data-reader={reader ? (readerExpanded ? 'expanded' : 'compact') : undefined}
        >
          {reader ? (
            <SourceReader
              title={readerSource?.title ?? reader.cite?.citation.file ?? 'Source'}
              sourceType={readerSource?.source_type ?? 'pdf'}
              version={reader.version}
              pageCount={readerSource?.page_count ?? 0}
              page={reader.page}
              expanded={readerExpanded}
              notice={readerNotice}
              currentVersion={readerSource?.version}
              passages={readerPassages}
              text={readerText}
              removed={readerRemoved}
              onPage={goToReaderPage}
              onToggleExpanded={() => (readerExpanded ? collapseReader() : expandReader())}
              onBack={closeReader}
              onViewPlain={() => { if (readerSource) void handleOpenSourceViewer(readerSource); }}
              expandButtonRef={readerExpandRef}
              headingRef={readerHeadingRef}
            />
          ) : (
            <>
              {contextView === 'notes' && (
                <>
                  {!isCreateNoteOpen && (
                    <div className="rail-header notes-panel-header study-panel-header">
                      <div className="rail-title-group">
                        <h2 className="rail-title">Notes<span className="sr-only"> ({notes.length})</span></h2>
                        {notes.length > 0 && <span className="rail-count-pill" aria-hidden="true">{notes.length}</span>}
                      </div>
                      <button type="button" ref={contextToggleRef} className="rail-icon-btn context-collapse-btn" onClick={closeContextPanel}
                        title={`Hide study panel (${shortcutLabel('\\')})`} aria-label="Toggle study panel" aria-expanded={!isContextCollapsed} aria-controls="workspace-sources-panel">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true">
                          <rect x="3" y="3" width="18" height="18" rx="3" /><path d="M15 3v18" />
                        </svg>
                      </button>
                    </div>
                  )}
                  <div className="right-panel-body study-panel-body tab-panel-fade" key="panel-notes">
              {isCreateNoteOpen ? (
                <form className="note-editor studio-note" data-testid="inline-note-editor" aria-label={editingNote ? 'Edit note' : 'New note'}
                  onSubmit={(e) => { e.preventDefault(); void flushNote(); }}
                  onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void flushNote(); } }}>
                  <div className="note-editor-bar">
                    <nav className="note-breadcrumb" aria-label="Breadcrumb">
                      <button type="button" className="note-editor-back" onClick={() => void flushNote()}>Notes</button>
                      <svg className="note-crumb-sep" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg>
                      <span className="note-crumb-current" aria-current="page">Note</span>
                    </nav>
                    <button type="button" ref={contextToggleRef} className="rail-icon-btn context-collapse-btn" onClick={() => { void flushNote(closeContextPanel); }}
                      title="Hide study panel" aria-label="Collapse panel">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" aria-hidden="true">
                        <rect x="3" y="3" width="18" height="18" rx="3" /><path d="M15 3v18" />
                      </svg>
                    </button>
                  </div>
                  <div className="note-title-row">
                    <input id="note-title-input" className="note-editor-title note-studio-title" type="text" placeholder="New Note" aria-label="Note title"
                      disabled={noteSaveStatus === 'deleting'} value={noteFormTitle} onChange={(e) => editor.edit({ title: Array.from(e.target.value).slice(0, 200).join('') })} onFocus={(e) => { if (e.currentTarget.value === 'New Note') e.currentTarget.select(); }} />
                    {noteSaveStatus !== 'idle' && noteSaveStatus !== 'error' && (
                      <span className="note-save-status" aria-live="polite" data-testid="note-save-status">
                        {noteSaveStatus === 'saving' ? 'Saving…' : noteSaveStatus === 'deleting' ? 'Deleting…' : '✓ Saved'}
                      </span>
                    )}
                    {!noteConflict && !editor.view?.recovered && <NoteDeleteButton variant="editor" label={editingNote?.title ?? 'note'} onConfirm={() => { void editor.remove(); }}
                      skipConfirm={!editingNote && !sanitizeNoteHtml(noteFormContent).replace(/<[^>]*>/g, '').trim() && (noteFormTitle.trim() === '' || noteFormTitle === 'New Note')} />}
                  </div>
                  {editor.error && (
                    <div className="note-save-error" role="alert">
                      <span>{editor.error}{editor.view?.storageFailed && ' Keep this tab open. Your browser could not store a recovery copy.'}</span>
                      {noteConflict ? (
                        <div className="note-conflict-actions">
                          <button type="button" onClick={editor.saveCopy}>Save as copy</button>
                          <button type="button" onClick={editor.discardDraft}>
                            {noteConflict.current ? 'Use saved version' : editor.view?.dirty ? 'Discard draft' : 'Back to notes'}
                          </button>
                        </div>
                      ) : editor.view?.dirty && (
                        <div className="note-conflict-actions">
                          <button type="button" onClick={() => void editor.save()}>Retry save</button>
                          <button type="button" onClick={editor.discardDraft}>Discard draft</button>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="note-toolbar" role="toolbar" aria-label="Formatting">
                    <button type="button" className="note-tool tip-start" aria-label="Undo" data-tooltip="Undo" onMouseDown={(e) => e.preventDefault()} onClick={() => noteHistory('undo')}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 14L4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H6" /></svg></button>
                    <button type="button" className="note-tool tip-start" aria-label="Redo" data-tooltip="Redo" onMouseDown={(e) => e.preventDefault()} onClick={() => noteHistory('redo')}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 14l5-5-5-5" /><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5v0A5.5 5.5 0 0 0 9.5 20H18" /></svg></button>
                    <span className="note-tool-sep" aria-hidden="true" />
                    <div className="note-menu-anchor" data-note-menu>
                      <button type="button" className={`note-block-btn ${noteMenu === 'block' ? 'is-open' : ''}`} aria-label="Text style" data-tooltip="See options" aria-haspopup="menu" aria-expanded={noteMenu === 'block'}
                        onMouseDown={(e) => e.preventDefault()} onClick={() => setNoteMenu(noteMenu === 'block' ? null : 'block')}>
                        {noteBlock === 'normal' ? 'Normal' : `H${noteBlock[1]}`}<span aria-hidden="true"> ▾</span>
                      </button>
                      {noteMenu === 'block' && (
                        <div className="note-popover note-block-menu" role="menu" aria-label="Text style">
                          {([['p', 'Normal'], ['h1', 'Heading 1'], ['h2', 'Heading 2'], ['h3', 'Heading 3']] as const).map(([tag, label]) => (
                            <button key={tag} type="button" role="menuitemradio" aria-checked={(noteBlock === 'normal' ? 'p' : noteBlock) === tag}
                              className={`note-menu-item note-menu-${tag}`} onMouseDown={(e) => e.preventDefault()} onClick={() => noteBlockFormat(tag)}>{label}</button>
                          ))}
                        </div>
                      )}
                    </div>
                    <span className="note-tool-sep" aria-hidden="true" />
                    <button type="button" className={`note-tool note-tool-bold ${noteFormats.bold ? 'is-active' : ''}`} aria-label="Bold" aria-pressed={noteFormats.bold} data-tooltip="Bold" onMouseDown={(e) => e.preventDefault()} onClick={() => noteExec('bold')}>B</button>
                    <button type="button" className={`note-tool note-tool-italic ${noteFormats.italic ? 'is-active' : ''}`} aria-label="Italic" aria-pressed={noteFormats.italic} data-tooltip="Italic" onMouseDown={(e) => e.preventDefault()} onClick={() => noteExec('italic')}><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="19" y1="4" x2="10" y2="4" /><line x1="14" y1="20" x2="5" y2="20" /><line x1="15" y1="4" x2="9" y2="20" /></svg></button>
                    <span className="note-tool-sep" aria-hidden="true" />
                    <button type="button" className="note-tool" aria-label="Insert link" data-tooltip="Insert link" onMouseDown={(e) => e.preventDefault()} onClick={noteLink}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5" /><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5" /></svg>
                    </button>
                    <button type="button" className="note-tool" aria-label="Inline code" data-tooltip="Inline code" onMouseDown={(e) => e.preventDefault()} onClick={noteInlineCode}>{'<>'}</button>
                    <button type="button" className="note-tool tip-end" aria-label="Code block" data-tooltip="Code block" onMouseDown={(e) => e.preventDefault()} onClick={noteCodeBlock}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4" /><path d="M10 9l-2.5 3 2.5 3" /><path d="M14 9l2.5 3-2.5 3" /></svg></button>
                    <span className="note-tool-sep" aria-hidden="true" />
                    <div className="note-menu-anchor note-more-anchor" data-note-menu>
                      <button type="button" className={`note-tool tip-end ${noteMenu === 'more' ? 'is-active' : ''}`} aria-label="More formatting" data-tooltip="More options" aria-haspopup="menu" aria-expanded={noteMenu === 'more'}
                        onMouseDown={(e) => e.preventDefault()} onClick={() => setNoteMenu(noteMenu === 'more' ? null : 'more')}>•••</button>
                    </div>
                    {noteMenu === 'more' && (
                      <div className="note-popover note-more-pill" role="toolbar" aria-label="More formatting" data-note-menu>
                        <button type="button" className="note-tool" aria-label="Bulleted list" data-tooltip="Bulleted list" onMouseDown={(e) => e.preventDefault()} onClick={() => noteMore(() => noteExec('insertUnorderedList'))}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="9" y1="6" x2="20" y2="6" /><line x1="9" y1="12" x2="20" y2="12" /><line x1="9" y1="18" x2="20" y2="18" /><circle cx="4.5" cy="6" r="1" fill="currentColor" /><circle cx="4.5" cy="12" r="1" fill="currentColor" /><circle cx="4.5" cy="18" r="1" fill="currentColor" /></svg></button>
                        <button type="button" className="note-tool" aria-label="Numbered list" data-tooltip="Numbered list" onMouseDown={(e) => e.preventDefault()} onClick={() => noteMore(() => noteExec('insertOrderedList'))}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="10" y1="6" x2="20" y2="6" /><line x1="10" y1="12" x2="20" y2="12" /><line x1="10" y1="18" x2="20" y2="18" /><path d="M4 5l1.5-1v4" /><path d="M3.8 11.5a1.4 1.4 0 0 1 2.6.7c0 1-1.4 1.6-2.6 3h2.8" /><path d="M3.8 18.2h2.4l-1.2 1.4a1.3 1.3 0 1 1-1.2 1.7" /></svg></button>
                        <button type="button" className="note-tool" aria-label="Blockquote" data-tooltip="Blockquote" onMouseDown={(e) => e.preventDefault()} onClick={() => noteMore(() => noteExec('formatBlock', 'blockquote'))}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9.5 7H6a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h2.5v1.5A2.5 2.5 0 0 1 6 18" /><path d="M20 7h-3.5a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2H19v1.5a2.5 2.5 0 0 1-2.5 2.5" /></svg></button>
                        <button type="button" className="note-tool" aria-label="Horizontal divider" data-tooltip="Horizontal divider" onMouseDown={(e) => e.preventDefault()} onClick={() => noteMore(() => noteExec('insertHorizontalRule'))}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><line x1="4" y1="12" x2="20" y2="12" /></svg></button>
                        <button type="button" className="note-tool tip-end" aria-label="Clear formatting" data-tooltip="Clear formatting" onMouseDown={(e) => e.preventDefault()} onClick={noteClearFormat}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 6V4h14v2" /><line x1="12" y1="4" x2="12" y2="12" /><line x1="9" y1="20" x2="15" y2="20" /><line x1="12" y1="16" x2="12" y2="20" /><line x1="4" y1="20" x2="20" y2="4" /></svg></button>
                      </div>
                    )}
                  </div>
                  {editingNote?.citations && editingNote.citations.length > 0 && (
                    <div className="note-citations-chips">
                      {editingNote.citations.map((c, cIdx) => (
                        <button key={cIdx} type="button" className="citation-chip note-citation-chip"
                          onClick={() => { void flushNote(() => handleSelectCitation(c, editingNote.id)); }}
                          title={`${c.file} (Page ${c.page})`}>
                          <span className="citation-chip-num">{cIdx + 1}</span>
                          <span className="citation-chip-name">{c.file}</span>
                          <span className="citation-chip-page">p.{c.page}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  <div id="note-content-input" ref={noteBodyRef} className="note-editor-body note-studio-canvas" contentEditable={noteSaveStatus !== 'deleting'} suppressContentEditableWarning
                    role="textbox" aria-multiline="true" aria-label="Note body" data-placeholder="Write your study notes, formulas, or key takeaways..."
                    data-empty={noteFormContent === '' ? 'true' : 'false'} spellCheck
                    onInput={noteInput}
                    onPaste={(e) => { e.preventDefault(); const t = e.clipboardData.getData('text/plain'); if (t) noteExec('insertText', t); }}
                    onDrop={(e) => { e.preventDefault(); const t = e.dataTransfer.getData('text/plain'); if (t) noteExec('insertText', t); }}
                    onKeyUp={noteSyncFormats} onMouseUp={noteSyncFormats} />
                </form>
              ) : (
              <>
              <div className="notes-top-bar">
                <button type="button" className="notes-new-pill" data-testid="new-note-btn" onClick={() => openNoteEditor(null)}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.25" aria-hidden="true">
                    <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                  <span>New note</span>
                </button>
              </div>

              {notes.length > 5 && (
                <div className="source-search-container">
                  <input
                    type="text"
                    placeholder="Find notes..."
                    value={noteSearch}
                    onChange={(e) => setNoteSearch(e.target.value)}
                    className="source-search-input"
                  />
                </div>
              )}

              <div className="notes-list-scroll">
                {notes.length === 0 ? (
                  <div className="notes-empty">
                    <svg className="notes-empty-icon" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M5 4h11l3 3v13H5z" /><path d="M9 11h6M9 15h4" />
                    </svg>
                    <p className="notes-empty-title">Your notes will appear here</p>
                    <p className="notes-empty-sub">Save helpful answers or write your own takeaways.</p>
                  </div>
                ) : filteredNotes.length === 0 ? (
                  <p className="sidebar-empty-box"><EmptyStateIcon />No notes matching search.</p>
                ) : (
                  <ul className="workspace-notes-ul">
                    {filteredNotes.map((n) => (
                      <li
                        key={n.id}
                        className="workspace-note-item"
                        tabIndex={0}
                        role="button"
                        onKeyDown={(e) => {
                          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            openNoteEditor(n);
                          }
                        }}
                        onClick={() => {
                          openNoteEditor(n);
                        }}
                      >
                        <div className="note-card-top">
                          <span className="note-title-text" title={n.title}>{n.title}</span>
                          {n.is_saved_answer ? (
                            <span className="saved-answer-tag">Saved Answer</span>
                          ) : (
                            <span className="personal-note-tag">Note</span>
                          )}
                        </div>
                        <p className="note-snippet-text">{noteToText(n.content)}</p>
                        {n.citations && n.citations.length > 0 && (
                          <div className="note-citations-container" onClick={(e) => e.stopPropagation()}>
                            <div className="note-citations-chips">
                              {n.citations.map((c, cIdx) => (
                                <button
                                  key={cIdx}
                                  type="button"
                                  className="citation-chip note-citation-chip"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleSelectCitation(c, n.id);
                                  }}
                                  title={`${c.file} (Page ${c.page})`}
                                  data-testid={`note-citation-chip-${cIdx}`}
                                >
                                  <span className="citation-chip-num">{cIdx + 1}</span>
                                  <span className="citation-chip-name">{c.file}</span>
                                  <span className="citation-chip-page">p.{c.page}</span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                        <div className="note-card-footer" onClick={(e) => e.stopPropagation()}>
                          <span className="note-date">
                            {new Date(n.updated_at).toLocaleDateString()}
                          </span>
                          <NoteDeleteButton variant="list" label={n.title} onConfirm={() => { void deleteListedNote(n); }} />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              </>
              )}
            </div>
            </>
          )}

          {/* RIGHT PANEL CONTENT: RETRIEVAL MAP VIEW */}
          {contextView === 'retrieval' && (
            <div className="right-panel-body retrieval-panel-body">
              <button type="button" className="selected-source-view" onClick={() => setContextView('notes')}>Back to notes</button>
              <RetrievalMapView
                subjectId={subject.id}
                conversationId={activeConversationId || (messages.length > 0 ? messages[0].conversation_id : undefined)}
                messageId={selectedRetrievalMessageId || undefined}
                selectedSourceIds={selectedRetrievalMessageId ? undefined : selectedSourceIds}
                sources={sources}
                onSelectPassage={handleSelectPassageFromRetrieval}
              />
            </div>
          )}
          </>
        )}

        </aside>
        </div>
        </div>

      </div>


      {/* ======================================================================
          MODALS: Add Source, View Source, Rename Source, Note, Settings
          ====================================================================== */}
      {(isAddSourceOpen || hasOpenedAddSource.current) && (
        <SourceModal
          isOpen={isAddSourceOpen}
          initialTab={sourceEntryTab}
          initialFiles={droppedFiles}
          initialUrl={initialUrl}
          onClose={closeAddSources}
          onUploadFiles={onUploadFiles}
          onPasteText={onPasteText}
          onAddUrl={onAddUrl}
        />
      )}

      {viewingSource && (
        <SourceViewerModal
          source={viewingSource}
          status={viewerStatus}
          onRetry={() => { void handleOpenSourceViewer(viewingSource); }}
          onClose={closeViewer}
        />
      )}

      {managedSession && onRenameConversation && onDeleteConversation && (
        <SessionDialog session={managedSession} onClose={() => setManagedSession(null)}
          hasDraft={!!readDraft(sessionDraftKey(managedSession.id)).trim()}
          onRename={(id, title) => onRenameConversation(id, title, managedSession.updated_at)}
          onDelete={async id => {
            await onDeleteConversation(id, managedSession.updated_at);
            writeDraft(sessionDraftKey(id), '');
          }} />
      )}

      {/* Rename Source Modal */}
      {renamingSource && (
        <div className="modal-backdrop" onClick={() => setRenamingSource(null)}>
          <div ref={renameModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Rename source"
            className="modal-content modal-content-sm" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Rename Source</h2>
              <button type="button" className="modal-close-btn" onClick={() => setRenamingSource(null)} aria-label="Close">
                &times;
              </button>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (newSourceTitle.trim()) {
                  try {
                    await onRenameSource(renamingSource, newSourceTitle.trim());
                    setRenamingSource(null);
                  } catch (err: any) {
                    if (err instanceof ApiError && [404, 409].includes(err.status)) setRenamingSource(null);
                    alert(err.message || 'Could not rename this source.');
                  }
                }
              }}
              className="modal-form"
            >
              <div className="form-group">
                <label htmlFor="rename-src-input">Display Title</label>
                <input
                  id="rename-src-input" maxLength={200}
                  type="text"
                  required
                  value={newSourceTitle}
                  onChange={(e) => setNewSourceTitle(e.target.value)}
                  autoFocus
                />
              </div>
              <div className="modal-actions">
                <button type="submit" className="btn btn-primary">
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Notebook Settings Modal */}
      {isSettingsOpen && (
        <div className="modal-backdrop" onClick={closeSettings}>
          <div ref={settingsModalRef} className="modal-content modal-content-sm settings-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Notebook Settings</h2>
              <button type="button" className="modal-close-btn" onClick={closeSettings} aria-label="Close">
                &times;
              </button>
            </div>
            <div className="modal-form">
              {settingsError && (
                <div className="form-error-banner" role="alert">
                  {settingsError}
                </div>
              )}
              <div className="form-group">
                <label htmlFor="settings-resp-length">Response Length</label>
                <select
                  id="settings-resp-length"
                  value={responseSettings?.response_length || 'default'}
                  onChange={(e) =>
                    saveSettings({ response_length: e.target.value as SubjectSettings['response_length'] })
                  }
                >
                  <option value="concise">Concise (brief, direct facts)</option>
                  <option value="default">Default (balanced)</option>
                  <option value="detailed">Detailed (in-depth breakdown)</option>
                </select>
              </div>

              <div className="form-group">
                <label htmlFor="settings-resp-style">Response Style</label>
                <select
                  id="settings-resp-style"
                  value={responseSettings?.response_style || 'general'}
                  onChange={(e) =>
                    saveSettings({ response_style: e.target.value as SubjectSettings['response_style'] })
                  }
                >
                  <option value="general">General (objective academic assistant)</option>
                  <option value="learning-guide">Learning Guide (interactive tutor, step-by-step)</option>
                </select>
              </div>

              <div className="settings-note" role="status">
                {pendingSettings ? 'Saving settings…' : 'These preferences apply to this notebook.'}
              </div>

              <div className="modal-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={closeSettings}
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
