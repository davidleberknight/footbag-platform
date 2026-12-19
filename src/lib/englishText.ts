// Finds the part of a title that cannot go in a web address, to show the person
// who wrote it. A title becomes an address, so every letter in it needs an a to z
// form; accents have one.

import { hasUnconvertibleLetters, slugifyForTag } from '../services/slugify';

/** The words of a title that cannot go in a web address, or null when all can. */
export function nonEnglishInTitle(title: string): string | null {
  const words = title.split(/\s+/).filter((w) => hasUnconvertibleLetters(w));
  if (words.length > 0) return words.join(' ');
  return slugifyForTag(title) === '' ? title : null;
}

export function mustBeEnglishMessage(offendingText: string): string {
  return `This text must be in English: "${offendingText}"`;
}
