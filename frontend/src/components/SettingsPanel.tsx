import { ReferenceIcon } from './ReferenceIcon';
import React, { useState } from 'react';
import { SubjectSettings, User } from '../types';
import { useModalFocus } from '../useModalFocus';
import { exportAllNotes } from '../exportNotes';
import { ReadingFont, getReadingFont, setReadingFont } from '../readingFont';
import { AnswerDepth, depths, settingsForDepth } from '../answerDepth';

const DEFAULTS_KEY = 'notebookspace_default_response_settings';
const STYLES: SubjectSettings['response_style'][] = ['general', 'learning-guide'];
let temporaryDefaults: SubjectSettings | null = null;

// Returns the saved defaults for new notebooks, or null when the user has never changed them.
export const readDefaultResponseSettings = (): SubjectSettings | null => {
  if (temporaryDefaults) return temporaryDefaults;
  try {
    const raw = window.localStorage.getItem(DEFAULTS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (depths.some((d) => d.value === parsed?.response_length) && STYLES.includes(parsed?.response_style)) {
      return { response_length: parsed.response_length, response_style: parsed.response_style };
    }
  } catch {
    // ignore
  }
  return null;
};

/** Two-or-three-way pill control; replaces native selects so the dialog matches the rest of the UI. */
const SettingsSegmented: React.FC<{ labelledBy: string; value: string; options: [string, string][]; onChange: (v: string) => void }> = ({ labelledBy, value, options, onChange }) => (
  <div className="settings-segmented" role="radiogroup" aria-labelledby={labelledBy}>
    {options.map(([v, text]) => (
      <button key={v} type="button" role="radio" aria-checked={value === v} className="settings-seg" onClick={() => onChange(v)}>{text}</button>
    ))}
  </div>
);

interface SettingsPanelProps {
  currentUser?: User | null;
  onRequestReset: () => void;
  onClose: () => void;
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({ onRequestReset, onClose }) => {
  const modalRef = useModalFocus(true, onClose);
  const [defaults, setDefaults] = useState<SubjectSettings>(
    () => readDefaultResponseSettings() || { response_length: 'default', response_style: 'general' }
  );
  const [font, setFont] = useState<ReadingFont>(getReadingFont);
  const [temporary, setTemporary] = useState(!!temporaryDefaults);
  const chooseFont = (next: ReadingFont) => {
    setFont(next);
    setReadingFont(next);
  };
  const [exportState, setExportState] = useState<'idle' | 'working' | 'done' | 'failed'>('idle');

  const saveDefaults = (next: SubjectSettings) => {
    setDefaults(next);
    try {
      window.localStorage.setItem(DEFAULTS_KEY, JSON.stringify(next));
      temporaryDefaults = null;
      setTemporary(false);
    } catch {
      temporaryDefaults = next;
      setTemporary(true);
    }
  };

  const handleExport = async () => {
    setExportState('working');
    try {
      await exportAllNotes();
      setExportState('done');
    } catch {
      setExportState('failed');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        ref={modalRef}
        className="modal-content settings-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-panel-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id="settings-panel-title">Settings</h2>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Close">
            <ReferenceIcon name="close" size={16} />
          </button>
        </div>

        <div className="settings-panel-body">
          <section className="settings-section" aria-labelledby="settings-reading-title">
            <h3 id="settings-reading-title" className="settings-section-title">Reading &amp; study</h3>
            <div className="settings-field">
              <span className="settings-field-label" id="reading-font-label">Reading font</span>
              <SettingsSegmented labelledBy="reading-font-label" value={font}
                options={[['sans', 'Clean Sans'], ['serif', 'Academic Serif']]} onChange={(v) => chooseFont(v as ReadingFont)} />
            </div>
            <div className="settings-field">
              <span className="settings-field-label" id="answer-depth-label">Answer depth</span>
              <SettingsSegmented labelledBy="answer-depth-label" value={defaults.response_length}
                options={depths.map((d) => [d.value, d.label])} onChange={(v) => saveDefaults(settingsForDepth(v as AnswerDepth))} />
            </div>
            <p className="settings-section-hint">Depth applies to new notebooks. Each notebook can change its own.</p>
            {temporary && <p role="status" className="settings-section-hint">Storage is unavailable. This default applies only in this tab until you reload.</p>}
          </section>

          <section className="settings-section" aria-labelledby="settings-data-title">
            <h3 id="settings-data-title" className="settings-section-title">Privacy &amp; storage</h3>
            <p className="settings-section-hint">
              NotebookSpace stores your notebooks, sources, chats and notes on the server. This browser holds your guest access key.
              Clearing site data or resetting your workspace ends access. Export your notes first.
            </p>
            <p className="settings-section-hint">When you ask a question, Gemini may receive the question, recent conversation and relevant source passages.</p>
            <div className="settings-rows">
              <div className="settings-row settings-row-static">
                <span className="settings-row-label">Export all notes</span>
                <button type="button" className="settings-action-btn" onClick={handleExport} disabled={exportState === 'working'}>
                  {exportState === 'working' ? 'Preparing…' : 'Export JSON'}
                </button>
              </div>
              {(exportState === 'done' || exportState === 'failed') && (
                <p className="settings-section-hint" role="status">{exportState === 'done' ? 'Downloaded' : 'Export failed. Try again.'}</p>
              )}
              <div className="settings-row settings-row-static">
                <span className="settings-row-label">Reset workspace</span>
                <button type="button" className="settings-action-btn settings-action-danger" aria-label="Reset Workspace" onClick={onRequestReset}>
                  Reset…
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
};
