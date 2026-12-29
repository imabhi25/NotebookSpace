import { useState } from 'react';
import { ApiError } from '../api';
import { useModalFocus } from '../useModalFocus';
import { exceedsCharacterLimit } from '../characterLimit';
import type { Conversation } from '../types';

interface SessionsViewProps {
  conversations: Conversation[];
  activeConversationId?: string | null;
  onNewSession?: () => void;
  onSelectSession?: (conversationId: string) => void;
  onManageSession?: (conversation: Conversation) => void;
  managementDisabled?: boolean;
}

/** Study sessions for this notebook: start a new one or return to an earlier one. Lives in the study panel. */
export function SessionsView({ conversations, activeConversationId, onNewSession, onSelectSession }: SessionsViewProps) {
  const sessions = [...conversations].sort(
    (a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
  );
  return (
    <div className="right-panel-body sessions-panel-body">
      <button type="button" className="study-action-btn" onClick={onNewSession} disabled={!onNewSession} data-testid="nav-new-session">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true">
          <line x1="12" y1="5" x2="12" y2="19" />
          <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
        <span>New session</span>
      </button>
      <h3 className="study-section-label" id="study-sessions-title">Recent sessions</h3>
      {sessions.length === 0 ? (
        <p className="study-empty">No sessions yet. Ask a question to start one.</p>
      ) : (
        <ul className="study-list" aria-labelledby="study-sessions-title">
          {sessions.map((c) => {
            const active = c.id === activeConversationId;
            return (
              <li key={c.id}>
                <button
                  type="button"
                  className={`study-row ${active ? 'active' : ''}`}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelectSession?.(c.id)}
                  title={c.title || 'Untitled session'}
                >
                  <span className="study-row-label">{c.title || 'Untitled session'}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const dayLabel = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

/** Compact session list for the History popover under the header clock button. */
export function SessionsPopoverList({
  conversations, activeConversationId, onNewSession, onSelectSession, onManageSession, managementDisabled,
}: SessionsViewProps) {
  const sessions = [...conversations].sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
  return (
    <>
      <button type="button" className="history-new-btn" onClick={onNewSession} disabled={!onNewSession} data-testid="nav-new-session">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
        <span>New session</span>
      </button>
      <div className="history-divider" role="separator" />
      <h3 className="history-label" id="history-sessions-title">Recent sessions</h3>
      {sessions.length === 0 ? (
        <p className="history-empty">No sessions yet. Ask a question to start one.</p>
      ) : (
        <ul className="history-list" aria-labelledby="history-sessions-title">
          {sessions.map((c) => {
            const active = c.id === activeConversationId;
            const sub = [dayLabel(c.updated_at), c.message_count ? `${c.message_count} message${c.message_count === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
            return (
              <li key={c.id}>
                <button type="button" className={`history-row${active ? ' active' : ''}`} aria-current={active ? 'true' : undefined}
                  onClick={() => onSelectSession?.(c.id)} title={c.title || 'Untitled session'} aria-label={c.title || 'Untitled session'}>
                  <span className="history-row-text">
                    <span className="history-row-title">{c.title || 'Untitled session'}</span>
                    {sub && <span className="history-row-sub">{sub}</span>}
                  </span>
                  {active && <svg className="history-row-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>}
                </button>
                {onManageSession && (
                  <button type="button" className="btn-icon history-manage" aria-haspopup="dialog"
                    aria-label={`Manage session ${c.title || 'Untitled session'}`} title="Rename or delete session"
                    disabled={managementDisabled} onClick={() => onManageSession(c)}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
                    </svg>
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

interface SessionDialogProps {
  session: Conversation;
  hasDraft: boolean;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onClose: () => void;
}

/** Editing and deleting are separate steps. Enter in the name field can only rename. */
export function SessionDialog({ session, hasDraft, onRename, onDelete, onClose }: SessionDialogProps) {
  const [name, setName] = useState(session.title);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const close = () => { if (!busy) onClose(); };
  const ref = useModalFocus(true, close);
  const title = name.trim();
  const tooLong = exceedsCharacterLimit(title, 200);
  const canRename = !!title && title !== session.title && !tooLong;

  const submit = async () => {
    if (busy || stale || (!confirm && !canRename)) return;
    setBusy(true);
    setError('');
    try {
      if (confirm) await onDelete(session.id);
      else await onRename(session.id, title);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setStale(true);
        setError('This session changed. Close this dialog and review the latest version in Conversation history.');
      } else {
        setError(confirm ? 'Could not delete this session. Please try again.' : 'Could not rename this session. Please try again.');
      }
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={close}>
      <div className="modal-content modal-content-sm session-dialog" ref={ref} role="dialog" aria-modal="true"
        aria-labelledby="session-dialog-title" aria-busy={busy} tabIndex={-1} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <h2 id="session-dialog-title">{confirm ? 'Delete session?' : 'Manage session'}</h2>
          <button type="button" className="modal-close-btn" disabled={busy} onClick={close} aria-label="Close">&times;</button>
        </div>
        <form key={confirm ? 'delete' : 'name'} className="modal-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
          {confirm ? (
            <div id="session-delete-details">
              <p>This permanently deletes “{session.title}” and its messages. Your notes and sources will stay in this notebook.</p>
              {hasDraft && <p>This session’s unsent question will also be deleted.</p>}
            </div>
          ) : (
            <div className="form-group">
              <label htmlFor="session-name">Session name</label>
              <input id="session-name" type="text" data-autofocus required value={name} disabled={busy} readOnly={stale}
                aria-invalid={tooLong} onChange={e => { setName(e.target.value); setError(''); }} />
              {tooLong && <span role="alert">Use 200 characters or fewer.</span>}
            </div>
          )}
          {error && <div role="alert" className="form-error-banner">{error}</div>}
          <div className="modal-actions">
            {!confirm && !stale && (
              <button type="button" className="btn btn-danger session-delete" disabled={busy}
                aria-label="Delete session" title="Delete session" onClick={() => { setError(''); setConfirm(true); }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                  strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 6h16M9 6V3h6v3M6 9l1 12h10l1-12M10 10v7m4-7v7" />
                </svg>
                <span>Delete session</span>
              </button>
            )}
            <div className="session-choices">
              <button type="button" className="btn modal-cancel-btn" autoFocus={confirm} onClick={close} disabled={busy}>{stale ? 'Done' : 'Cancel'}</button>
              {stale ? null : confirm ? (
                <button type="submit" className="btn btn-danger" aria-describedby="session-delete-details" disabled={busy}>
                  {busy ? 'Deleting…' : 'Delete session'}
                </button>
              ) : (
                <button type="submit" className="btn btn-primary" disabled={busy || !canRename}>{busy ? 'Saving…' : 'Save'}</button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
