/**
 * Whether a piece of curator prose can stand as a page's one line under its
 * title: a single sentence. Anything more belongs in the body, unchanged,
 * never cut to fit.
 */
export function fitsHeroLine(text: string | null | undefined): boolean {
  const line = (text ?? '').trim();
  return line !== '' && !/[.!?]["”’')]*\s+\S/.test(line);
}
