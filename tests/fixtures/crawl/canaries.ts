/**
 * The audience of every seeded private value, taken from the member-data
 * governance taxonomy, and the spellings a page could render it in.
 *
 * - Birth date: the owner and administrators only.
 * - Login email, phone and WhatsApp: hidden by default (owner and
 *   administrators); a member who opts a field in shows it to signed-in members,
 *   never to a visitor.
 * - Biography: signed-in members; everyone on a Hall of Fame or Big Add Posse
 *   honoree's profile, where it is part of the honor record.
 * - City: signed-in members, even on an honoree's public profile.
 * - Declared former surname and old email: private matching anchors. The
 *   governance text clears them on erasure and states no wider audience, so
 *   they are treated as owner and administrators only.
 * - Donation dedication: never published; the donor's own history and the
 *   administrative payment views only.
 * - Payment records (the reference, the provider's reference and the amount of a
 *   one-time and of a yearly gift): the same two readers, on the same pages.
 * - An administrator's direct message: the recipient and administrators only.
 *
 * "Members" means onboarded members: a registrant still in the wizard is signed
 * in but is not yet a member.
 */
import type { Canary, ViewerClass } from './oracles';
import type { PrivateFieldCanaries } from '../factories';

const PRIVATE: ReadonlySet<ViewerClass> = new Set(['owner', 'admin']);
const MEMBERS: ReadonlySet<ViewerClass> = new Set(['member', 'owner', 'admin']);
const EVERYONE: ReadonlySet<ViewerClass> = new Set(['anonymous', 'pending', 'member', 'owner', 'admin']);

function phoneForms(v: string): string[] {
  return [v, v.replace(/\D/g, '')];
}

const BIRTH_DATE_FORMS = ['1931-02-03', 'February 3, 1931', '3 February 1931', 'Feb 3, 1931'];

/** An amount in dollars, with and without the thousands comma. Bare cents are
 *  left out: six digits in a row can turn up by chance inside a random id. */
function amountForms(cents: number): string[] {
  const dollars = (cents / 100).toFixed(2);
  return [dollars, dollars.replace(/^(\d+)(\d{3}\.)/, '$1,$2')];
}

/** What a member's payment records hold, each for the member and administrators only. */
export function paymentCanariesFor(seed: PrivateFieldCanaries): Canary[] {
  const { id: subjectMemberId, donationNote, payment, yearlyGift } = seed.hidden;
  return [
    { field: 'donation dedication', subjectMemberId, forms: [donationNote], audience: PRIVATE },
    {
      field: 'payment reference', subjectMemberId, audience: PRIVATE,
      forms: [payment.reference, payment.intentId, payment.checkoutSessionId],
    },
    { field: 'payment amount', subjectMemberId, forms: amountForms(payment.amountCents), audience: PRIVATE },
    {
      field: 'yearly gift reference', subjectMemberId, audience: PRIVATE,
      forms: [yearlyGift.reference, yearlyGift.subscriptionId],
    },
    { field: 'yearly gift amount', subjectMemberId, forms: amountForms(yearlyGift.amountCents), audience: PRIVATE },
  ];
}

export function canariesFor(seed: PrivateFieldCanaries): Canary[] {
  const h = seed.hidden;
  const s = seed.shown;
  return [
    { field: 'birth date', subjectMemberId: h.id, forms: BIRTH_DATE_FORMS, audience: PRIVATE },
    { field: 'login email (not opted in)', subjectMemberId: h.id, forms: [h.loginEmail], audience: PRIVATE },
    { field: 'phone (not opted in)', subjectMemberId: h.id, forms: phoneForms(h.phone), audience: PRIVATE },
    { field: 'WhatsApp (not opted in)', subjectMemberId: h.id, forms: phoneForms(h.whatsapp), audience: PRIVATE },
    { field: 'biography', subjectMemberId: h.id, forms: [h.bio], audience: MEMBERS },
    { field: 'city', subjectMemberId: h.id, forms: [h.city], audience: MEMBERS },
    { field: 'declared former surname', subjectMemberId: h.id, forms: [h.formerSurname], audience: PRIVATE },
    { field: 'declared old email', subjectMemberId: h.id, forms: [h.oldEmail], audience: PRIVATE },
    ...paymentCanariesFor(seed),
    { field: 'administrator message', subjectMemberId: h.id, forms: [h.adminMessageBody], audience: PRIVATE },
    { field: 'login email (opted in)', subjectMemberId: s.id, forms: [s.loginEmail], audience: MEMBERS },
    { field: 'phone (opted in)', subjectMemberId: s.id, forms: phoneForms(s.phone), audience: MEMBERS },
    { field: 'WhatsApp (opted in)', subjectMemberId: s.id, forms: phoneForms(s.whatsapp), audience: MEMBERS },
    { field: 'honoree biography', subjectMemberId: s.id, forms: [s.bio], audience: EVERYONE },
    { field: 'honoree city', subjectMemberId: s.id, forms: [s.city], audience: MEMBERS },
  ];
}
