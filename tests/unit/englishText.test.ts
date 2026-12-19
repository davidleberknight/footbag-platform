import { describe, it, expect } from 'vitest';
import { nonEnglishInTitle } from '../../src/lib/englishText';

describe('nonEnglishInTitle', () => {
  // Defect caught: the writer is refused without seeing which words to change.
  it('returns only the words that cannot go in an address', () => {
    expect(nonEnglishInTitle('Worlds in 東京 and Москва')).toBe('東京 Москва');
    expect(nonEnglishInTitle('⚽⚽')).toBe('⚽⚽');
    expect(nonEnglishInTitle('Été à Montréal')).toBeNull();
  });
});
