/**
 * The "show my email" and "show my WhatsApp" boxes, shared by the forms that
 * give the person sending them a role people must be able to reach them in.
 */
import { formCheckbox } from './parseFormBody';
import type { ContactConsent } from '../services/memberService';

/** The fields a form's schema spreads in; a form that never drew the boxes reads as unticked. */
export const contactConsentFields = {
  show_email: formCheckbox('Show my email', '0'),
  show_whatsapp: formCheckbox('Show my WhatsApp', '0'),
};

/** What was ticked, from the parsed form or from a refused one's raw values. */
export function contactConsentFrom(fields: Partial<Record<string, string | string[]>>): ContactConsent {
  const ticked = (value: string | string[] | undefined): boolean =>
    (Array.isArray(value) ? value[value.length - 1] : value) === '1';
  return { email: ticked(fields['show_email']), whatsapp: ticked(fields['show_whatsapp']) };
}
