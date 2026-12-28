import { normalizeFileName, type AskResponse, type Citation } from './types';

const validCitation = (c: Citation) =>
  typeof c?.file === 'string' && !!c.file.trim() && Number.isSafeInteger(c.page) && c.page > 0;

/** Reject unusable payloads before a malformed field can break the entire chat. */
export function isDemoAnswer(data: AskResponse | null): boolean {
  if (!data || typeof data.answer !== 'string' || (!data.answer.trim() && !data.abstained)) return false;
  const { citations = [], conflicts = [], retrieved = [] } = data;
  return Array.isArray(citations) && citations.every(validCitation)
    && Array.isArray(conflicts) && conflicts.every((conflict) =>
      typeof conflict?.topic === 'string' && Array.isArray(conflict.claims)
      && conflict.claims.every((claim) => validCitation(claim) && typeof claim.value === 'string'
        && (claim.upload_date == null || typeof claim.upload_date === 'string')))
    && Array.isArray(retrieved) && retrieved.every((item) => item && typeof item === 'object'
      && typeof (item.file || item.file_name || '') === 'string'
      && typeof (item.text || item.chunk_text || '') === 'string'
      && typeof (item.page ?? item.page_number ?? 0) === 'number');
}

/** Inline links and the passage navigator must step through the same set of pages. */
export function demoCitations(result?: AskResponse | null): Citation[] {
  if (!result || result.abstained || result.abstain_reason === 'generation_failed') return [];
  const seen = new Set<string>();
  const unique: Citation[] = [];
  const add = ({ file, page }: Citation) => {
    const key = `${normalizeFileName(file)}:${page}`;
    if (seen.has(key)) return;
    seen.add(key);
    unique.push({ file, page });
  };
  result.citations?.forEach(add);
  result.conflicts?.forEach((conflict) => conflict.claims.forEach(add));
  return unique;
}
