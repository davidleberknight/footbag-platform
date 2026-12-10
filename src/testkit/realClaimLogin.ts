/**
 * The sign-in details of an account the real-claim journey builds.
 *
 * Kept apart from the journey, which opens the database, so a check that signs
 * in to a deployed test account from outside can read them without one.
 */

// A throwaway registration password, which only has to satisfy the registration
// password policy. Kept as a local literal (not imported from the persona-secret
// module, whose import-time env guard would otherwise bind its importers to
// dev/staging and break app boot elsewhere).
export const REAL_CLAIM_PASSWORD = 'realclaim-journey-pw';

// Synthetic, id-unique login address for a built claimant account. Only the login
// email is synthetic; the account's name and profile slug come from the real record.
// The email is never a real mailbox and is never an identity key -- the journey links
// the legacy record by its id, not by an email match.
export function realClaimEmail(legacyMemberId: string): string {
  const suffix = legacyMemberId.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `real_claim_${suffix}@personas.test`;
}
