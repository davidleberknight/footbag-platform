/**
 * Each membership tier's number with its IFPA name: the one wording every page
 * and email uses, so a reader never meets a bare tier number they have to look
 * up. Pure and database-free, so the email registry can read it too.
 */
export type MemberTier = 'tier0' | 'tier1' | 'tier2' | 'tier3';

export const TIER_NAMES: Record<MemberTier, string> = {
  tier0: 'Tier 0 Registered Member',
  tier1: 'Tier 1 IFPA Member',
  tier2: 'Tier 2 IFPA Organizer Member',
  tier3: 'Tier 3 IFPA Director',
};
