/** The API counts Unicode code points. Avoid allocating an array for large pasted files. */
export function exceedsCharacterLimit(text: string, limit: number): boolean {
  if (text.length <= limit) return false;
  if (text.length > limit * 2) return true;
  let count = 0;
  for (const _ of text) if (++count > limit) return true;
  return false;
}
