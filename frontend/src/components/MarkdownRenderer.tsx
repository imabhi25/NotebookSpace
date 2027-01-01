import React from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { Citation, normalizeFileName } from '../types';
import { createCitationRegex, parsePageList, stripCitationMarkers, stripCitationTags } from '../citationRefs';

interface MarkdownRendererProps {
  content: string;
  citations?: Citation[];
  isThisMessageSelected?: boolean;
  selectedCitation?: { file: string; page: number; messageId?: string } | null;
  onSelectCitation?: (cit: Citation) => void;
  /** Marks a citation whose source has been replaced or removed, so the marker can say so. */
  citationState?: (cit: Citation) => 'replaced' | 'removed' | undefined;
  /** Other names an answer may use for a cited source, such as its file name when `file` is a title. */
  citationAliases?: (cit: Citation) => string[];
}

/**
 * Safely parse inline markdown formatting (**bold**, *italic*, and `code`).
 */
function renderInlineFormatting(text: string): React.ReactNode[] {
  if (!text) return [];
  const parts: React.ReactNode[] = [];
  // `code`, ***bold italic***, **bold** (tolerating a sloppy single closing *), then *italic*.
  const inlineRegex = /(`[^`]+`|\*\*\*[^*]+?\*\*\*|\*\*[^*]+?\*{1,2}|\*[^*\s](?:[^*]*?[^*\s])?\*)/g;
  // Any asterisk left over is an orphan marker, never visible prose.
  const pushText = (t: string) => { const c = t.replace(/\*+/g, ''); if (c) parts.push(c); };
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = inlineRegex.exec(text)) !== null) {
    const start = match.index;
    const end = inlineRegex.lastIndex;
    const raw = match[0];

    if (start > lastIdx) pushText(text.slice(lastIdx, start));

    if (raw.startsWith('`')) {
      parts.push(<code key={`code-${start}`} className="inline-code">{raw.slice(1, -1)}</code>);
    } else {
      const inner = raw.replace(/^\*+/, '').replace(/\*+$/, '');
      const lead = raw.length - raw.replace(/^\*+/, '').length;
      if (lead >= 3) {
        parts.push(<strong key={`bi-${start}`} className="md-strong"><em className="md-em">{inner}</em></strong>);
      } else if (lead === 2) {
        parts.push(<strong key={`bold-${start}`} className="md-strong">{inner}</strong>);
      } else {
        parts.push(<em key={`em-${start}`} className="md-em">{inner}</em>);
      }
    }

    lastIdx = end;
  }

  if (lastIdx < text.length) pushText(text.slice(lastIdx));

  return parts;
}

interface MathSpan {
  start: number;
  end: number;
  tex: string;
  display: boolean;
}

const isSpace = (ch: string | undefined) => ch === undefined || /\s/.test(ch);
const isDigit = (ch: string | undefined) => ch !== undefined && /\d/.test(ch);

/**
 * Find $...$ and $$...$$ spans, pairing delimiters left to right. An inline span opens only
 * on a "$" followed by a non-space and closes only on a "$" preceded by a non-space and not
 * followed by a digit, so prices like "$5 and $10" stay text. "\$" is a literal dollar,
 * backtick code is never math, and inline math never crosses a line break.
 */
function findMathSpans(text: string): MathSpan[] {
  const spans: MathSpan[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '$') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const close = text.indexOf('`', i + 1);
      i = close === -1 ? i + 1 : close + 1;
      continue;
    }
    if (ch !== '$') {
      i++;
      continue;
    }
    if (text[i + 1] === '$') {
      const close = text.indexOf('$$', i + 2);
      if (close > i + 2) {
        spans.push({ start: i, end: close + 2, tex: text.slice(i + 2, close), display: true });
        i = close + 2;
      } else {
        i += 2;
      }
      continue;
    }
    if (isSpace(text[i + 1])) {
      i++;
      continue;
    }
    let close = -1;
    for (let j = i + 1; j < text.length && text[j] !== '\n'; j++) {
      if (text[j] === '\\') {
        j++;
        continue;
      }
      if (text[j] === '$' && !isSpace(text[j - 1]) && !isDigit(text[j + 1])) {
        close = j;
        break;
      }
    }
    if (close === -1) {
      i++;
      continue;
    }
    spans.push({ start: i, end: close + 1, tex: text.slice(i + 1, close), display: false });
    i = close + 1;
  }
  return spans;
}

function renderPlainText(text: string): React.ReactNode[] {
  return renderInlineFormatting(text).map((part) =>
    typeof part === 'string' ? part.replace(/\\\$/g, '$') : part
  );
}

/**
 * Render $...$ and $$...$$ with KaTeX. HTML output only, so the hidden MathML copy can never
 * show up as duplicated text; the TeX source is the accessible name instead. If KaTeX cannot
 * parse an expression, its source is shown as plain text.
 */
function renderMath(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  let lastIdx = 0;

  for (const span of findMathSpans(text)) {
    if (span.start > lastIdx) {
      parts.push(...renderPlainText(text.slice(lastIdx, span.start)));
    }
    try {
      const html = katex.renderToString(span.tex, {
        displayMode: span.display,
        throwOnError: true,
        output: 'html',
      });
      parts.push(
        <span
          key={`math-${span.start}`}
          className={span.display ? 'math-display' : 'math-inline'}
          role="math"
          aria-label={span.tex}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      );
    } catch {
      parts.push(text.slice(span.start, span.end));
    }
    lastIdx = span.end;
  }

  if (lastIdx < text.length) {
    parts.push(...renderPlainText(text.slice(lastIdx)));
  }

  return parts;
}

const withoutExtension = (name: string) => name.replace(/\.(pdf|md|txt)$/, '');

/** The validated citations a marker refers to. An exact name wins over one without its extension. */
function resolveMarker(label: string, pageList: string, citations: Citation[], aliases?: (cit: Citation) => string[]): Citation[] {
  const target = normalizeFileName(label);
  const names = (c: Citation) => [c.file, c.title, ...(aliases?.(c) ?? [])].map(normalizeFileName).filter(Boolean);
  const exact = citations.filter((c) => names(c).includes(target));
  const named = exact.length ? exact : citations.filter((c) => names(c).some((n) => withoutExtension(n) === target));
  return parsePageList(pageList).flatMap((page) => named.filter((c) => c.page === page));
}

function hasResolvedMarker(text: string, citations: Citation[], aliases?: (cit: Citation) => string[]): boolean {
  return [...text.matchAll(createCitationRegex())].some((m) => resolveMarker(m[1], m[2], citations, aliases).length > 0);
}

// Each resolved citation is held by one private-use character while markdown and math are parsed,
// so a marker inside **bold** text cannot split the formatting around it.
const TOKEN_BASE = 0xe000;
const TOKEN_LIMIT = 0x1900;

function insertChips(nodes: React.ReactNode, chips: React.ReactNode[]): React.ReactNode {
  return React.Children.toArray(nodes).flatMap((node): React.ReactNode[] => {
    if (typeof node === 'string') {
      return node.split(/([\ue000-\uf8ff])/).filter(Boolean)
        .map((part) => (part.length === 1 && chips[part.charCodeAt(0) - TOKEN_BASE]) || part);
    }
    if (React.isValidElement<{ children?: React.ReactNode }>(node) && node.props.children) {
      return [React.cloneElement(node, undefined, insertChips(node.props.children, chips))];
    }
    return [node];
  });
}

type CitationOptions = Omit<MarkdownRendererProps, 'content'>;

function CitationChip({ cit, options }: { cit: Citation; options: CitationOptions }) {
  const { isThisMessageSelected, selectedCitation, onSelectCitation, citationState } = options;
  const state = citationState?.(cit);
  const label = (
    <>
      <span className="inline-citation-name">{cit.file}</span>
      <span className="inline-citation-page">p.{cit.page}</span>
    </>
  );
  if (state === 'removed') {
    return (
      <span className="inline-citation-btn is-removed" data-testid="inline-citation" title={`${cit.file}, page ${cit.page}: source no longer available`}>
        {label}<span className="sr-only"> (source no longer available)</span>
      </span>
    );
  }
  const selected: Partial<Citation> | null | undefined = selectedCitation;
  const isActive = Boolean(isThisMessageSelected && selected?.page === cit.page
    && (selected.source_id && cit.source_id
      ? selected.source_id === cit.source_id
      : normalizeFileName(selected.file) === normalizeFileName(cit.file)));
  const replaced = state === 'replaced' ? ' (source since replaced)' : '';
  return (
    <button type="button" className={`inline-citation-btn${isActive ? ' active' : ''}`} data-testid="inline-citation"
      aria-label={`Citation: ${cit.file} page ${cit.page}${replaced}`} title={`${cit.file}, page ${cit.page}${replaced}`}
      onClick={() => onSelectCitation?.(cit)}>
      {label}
    </button>
  );
}

/**
 * Render text with its [filename p.N] markers as citation buttons. Only markers that match a validated
 * citation become buttons. Any other marker is dropped, so the answer never shows an unchecked source.
 */
export function renderTextWithCitations(text: string, options: CitationOptions): React.ReactNode {
  if (!text) return null;
  const { citations = [], onSelectCitation, citationAliases } = options;
  const chips: React.ReactNode[] = [];
  const marked = onSelectCitation && citations.length > 0
    ? text.replace(createCitationRegex(), (raw: string, label: string, pages: string) => {
        const resolved = resolveMarker(label, pages, citations, citationAliases);
        if (!resolved.length || chips.length + resolved.length > TOKEN_LIMIT) return raw;
        return resolved.map((cit) => {
          chips.push(<CitationChip key={`cit-${chips.length}`} cit={cit} options={options} />);
          return String.fromCharCode(TOKEN_BASE + chips.length - 1);
        }).join('');
      })
    : text;
  const rendered = renderMath(stripCitationTags(stripCitationMarkers(marked)));
  return chips.length ? insertChips(rendered, chips) : rendered;
}

/**
 * Simple markdown blocks renderer supporting headings, code blocks, lists, and paragraphs
 * without dangerous raw HTML injection.
 */
export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({ content, ...options }) => {
  if (!content) return null;

  const lines = content.split('\n');
  const blocks: React.ReactNode[] = [];
  let inCodeBlock = false;
  let codeBuffer: string[] = [];
  let codeLanguage = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Code block start / end
    if (line.startsWith('```')) {
      if (inCodeBlock) {
        blocks.push(
          <pre key={`code-${i}`} className="code-block" data-language={codeLanguage || undefined}>
            <code className={codeLanguage ? `language-${codeLanguage}` : undefined}>{codeBuffer.join('\n')}</code>
          </pre>
        );
        codeBuffer = [];
        codeLanguage = '';
        inCodeBlock = false;
      } else {
        inCodeBlock = true;
        codeLanguage = line.slice(3).trim();
      }
      continue;
    }

    if (inCodeBlock) {
      codeBuffer.push(line);
      continue;
    }

    // Headings
    if (line.startsWith('# ')) {
      blocks.push(
        <h2 key={`h1-${i}`} className="md-heading-1">
          {renderTextWithCitations(line.slice(2), options)}
        </h2>
      );
      continue;
    }
    if (line.startsWith('## ')) {
      blocks.push(
        <h3 key={`h2-${i}`} className="md-heading-2">
          {renderTextWithCitations(line.slice(3), options)}
        </h3>
      );
      continue;
    }
    if (line.startsWith('### ')) {
      blocks.push(
        <h4 key={`h3-${i}`} className="md-heading-3">
          {renderTextWithCitations(line.slice(4), options)}
        </h4>
      );
      continue;
    }

    // Bullet points ("-", "*" or "•", optionally indented)
    const bulletMatch = line.match(/^(\s*)[-*•]\s+(.*)$/);
    if (bulletMatch && !/^\s*\*\*/.test(line)) {
      blocks.push(
        <li key={`li-${i}`} className="md-list-item" style={bulletMatch[1].length >= 2 ? { marginLeft: 18 + 16 * Math.floor(bulletMatch[1].length / 2) } : undefined}>
          {renderTextWithCitations(bulletMatch[2], options)}
        </li>
      );
      continue;
    }

    // Numbered list
    const numMatch = line.match(/^(\d+)\.\s+(.*)$/);
    if (numMatch) {
      blocks.push(
        <div key={`num-${i}`} className="md-numbered-item">
          <span className="md-num-badge">{numMatch[1]}.</span>
          <span>
            {renderTextWithCitations(numMatch[2], options)}
          </span>
        </div>
      );
      continue;
    }

    // Table row detection
    if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
      const tableLines = [line];
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith('|') && lines[i + 1].trim().endsWith('|')) {
        i++;
        tableLines.push(lines[i]);
      }
      if (tableLines.length >= 2) {
        const headerRow = tableLines[0].trim().slice(1, -1).split('|').map((c) => c.trim());
        const hasDelimiter = tableLines[1].trim().includes('---');
        const bodyLines = hasDelimiter ? tableLines.slice(2) : tableLines.slice(1);
        blocks.push(
          <div key={`tbl-${i}`} className="table-responsive">
            <table className="md-table">
              <thead>
                <tr>
                  {headerRow.map((cell, cIdx) => (
                    <th key={cIdx}>{renderTextWithCitations(cell, options)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {bodyLines.map((rowStr, rIdx) => {
                  const cells = rowStr.trim().slice(1, -1).split('|').map((c) => c.trim());
                  return (
                    <tr key={rIdx}>
                      {cells.map((cell, cIdx) => (
                        <td key={cIdx}>{renderTextWithCitations(cell, options)}</td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
        continue;
      }
    }

    // Empty line
    if (!line.trim()) {
      blocks.push(<div key={`sp-${i}`} className="md-spacer" />);
      continue;
    }

    // Paragraph
    blocks.push(
      <p key={`p-${i}`} className="md-paragraph">
        {renderTextWithCitations(line, options)}
      </p>
    );
  }

  // Flush open code block if any
  if (inCodeBlock && codeBuffer.length > 0) {
    blocks.push(
      <pre key="code-final" className="code-block">
        <code>{codeBuffer.join('\n')}</code>
      </pre>
    );
  }

  // The model can list its sources without marking where each one applies. Show them after the answer.
  const { citations = [], onSelectCitation, citationAliases } = options;
  if (onSelectCitation && citations.length > 0 && !hasResolvedMarker(content, citations, citationAliases)) {
    blocks.push(
      <p key="unplaced-citations" className="md-paragraph" data-testid="unplaced-citations">
        {citations.map((cit, idx) => <CitationChip key={idx} cit={cit} options={options} />)}
      </p>
    );
  }

  return <div className="markdown-content">{blocks}</div>;
};
