import { GENUINE_HYPHEN_TOKENS } from '../content/freestyleDisplayNameExceptions';
import { toTitleCase } from './titleCase';

/**
 * A trick name as a reader sees it, wherever it is shown as a name: slug
 * separators read as spaces and the words take Title Case, except a compound
 * adjective on the display-name exception list, which keeps its genuine hyphen
 * ("Cross-body Sole Stall"). Stored names, sorting and notation never use it:
 * a formula writes the same move in lowercase.
 */
export function trickDisplayName(storedName: string): string {
  const words = storedName
    .split(/[\s_]+/)
    .filter(Boolean)
    .flatMap(w => (GENUINE_HYPHEN_TOKENS.includes(w.toLowerCase()) ? [w] : w.split(/-+/).filter(Boolean)));
  return toTitleCase(words.join(' '));
}
