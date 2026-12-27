/**
 * Admin email-template editor service.
 *
 * Owns: shaping and validation for the admin email-template list and edit
 * pages over `email_templates`, and the audited update write. Edit-only by
 * design: no template creation or deletion — a template's existence, merge
 * fields, and send site are code (`emailTemplateRegistry.ts` plus the calling
 * service), while its wording, enabled flag, and PII classification are data
 * an admin may edit. Does not own rendering or sending (`emailService`) or
 * seeding (`scripts/seed_email_templates.py`).
 *
 * Required patterns: every save that changes the template appends one
 * `audit_entries` row (`email_template.updated`, each changed field's value
 * before and after) in the same transaction as the update; a save that changes nothing writes nothing, neither the row, its
 * version, the audit log nor the sidecar, and reports `unchanged`. Where the
 * authoring tree is written (the curated authoring adapter declares
 * `writesAuthoringFiles`: a developer machine before go-live), a save also writes the template's committed sidecar,
 * `curated/email_templates/<key>.json`, through the curated authoring adapter
 * before the transaction, so the edit survives the next seeding: a sidecar that
 * cannot be written refuses the save (ServiceUnavailableError), and a transaction
 * that then fails puts the earlier sidecar back. On a deployed host the database
 * is the whole write. Where the authoring tree is written, a seeded test persona's save is
 * refused (ForbiddenError) before anything is written, so a switchable test
 * identity cannot rewrite committed source; on a deployed host any admin may
 * save.
 * The subject and body are cleaned with the shared write-time sanitizer before
 * validation, and the stored text is passed through the same cleaner before the
 * audit's changed-field comparison.
 * Validation enforces the template contract: non-empty subject and body,
 * logic-less single-brace `{token}` syntax, the token set exactly equal to
 * the variant's declared merge-field set (an omitted required token would
 * silently send a broken email, for example a verification email with no
 * link; an unknown token would reach members as literal braces), and the
 * classification enum. Disabling a template suppresses that email type at
 * send time; the edit page carries warning copy, strongest for a template
 * that carries a live credential link.
 */
import { emailTemplates, transaction, type EmailTemplateRow } from '../db/db';
import { emailTemplateSidecarPath, formatEmailTemplateSidecar } from '../lib/emailTemplateSidecar';
import { getCuratedAuthoringAdapter } from '../adapters/curatedAuthoringAdapter';
import { writeFileThenCommit } from './curatedSaveFlow';
import { resolveCuratedRootDir } from './curatorMediaService';
import { appendAuditEntry } from './auditService';
import { auditChangesBetween } from '../lib/auditChanges';
import { ForbiddenError, NotFoundError, ValidationError } from './serviceErrors';
import { isSeededTestPersonaMemberId } from '../lib/personaGuards';
import { TOKEN_LINK_TEMPLATE_KEYS } from '../lib/productionCopy';
import {
  INVALID_TEXT_ENCODING_MESSAGE, sanitizeUserText, type TextShape,
} from '../lib/textSanitizer';
import {
  emailTemplateMergeFields,
  type EmailPiiClass,
} from './emailTemplateRegistry';
import type { PageViewModel } from '../types/page';

const CLASSIFICATIONS: EmailPiiClass[] = ['public', 'internal', 'confidential', 'restricted'];
const SUBJECT_MAX = 300;
const BODY_MAX = 20000;

export interface EmailTemplateListRowViewModel {
  templateKey: string;
  subjectTemplate: string;
  classification: string;
  enabledLabel: string;
  isDisabled: boolean;
  updatedAtDisplay: string;
  editHref: string;
}

export interface EmailTemplateListContent {
  rows: EmailTemplateListRowViewModel[];
  totalCount: number;
  disabledCount: number;
  hasDisabled: boolean;
}

export interface EmailTemplateEditFields {
  subjectTemplate: string;
  bodyTemplate: string;
  piiClassification: string;
  isEnabled: boolean;
}

export interface EmailTemplateEditContent {
  templateKey: string;
  formAction: string;
  fields: EmailTemplateEditFields;
  mergeFieldList: string[];
  hasMergeFields: boolean;
  classificationOptions: Array<{ value: string; label: string; selected: boolean }>;
  carriesCredentialLink: boolean;
  backHref: string;
  savedNotice: string | null;
  unchanged: boolean;
  fieldErrors: Record<string, string>;
  errorList: string[];
  hasErrors: boolean;
}

export interface EmailTemplateEditInput {
  subjectTemplate?: string;
  bodyTemplate?: string;
  piiClassification?: string;
  isEnabled?: boolean;
}

export type UpdateTemplateResult =
  | { status: 'saved' }
  | { status: 'unchanged' };

interface EditPageOptions {
  saved?: boolean;
  unchanged?: boolean;
  submitted?: EmailTemplateEditInput;
  fieldErrors?: Record<string, string>;
}

// Stored timestamps are UTC; naming the zone stops an admin reading the figure
// as their own clock.
function tsDisplay(iso: string): string {
  return `${iso.slice(0, 19).replace('T', ' ')} UTC`;
}

const TOKEN_RE = /\{([a-z][a-zA-Z0-9]*)\}/g;

// Mechanical template-text validation, mirroring the seeder's sidecar checks:
// single well-formed braces, camelCase tokens, no conditional syntax; then the
// strict registry contract: the used token set equals the declared set.
function validateTemplateText(
  field: string,
  label: string,
  text: string,
  declared: readonly string[],
  errors: Record<string, string>,
): void {
  if (text.includes('{{') || text.includes('}}')) {
    errors[field] = `${label}: templates are plain text with single-brace {token} merge fields; doubled braces are not supported.`;
    return;
  }
  let depth = 0;
  for (const ch of text) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    if (depth > 1 || depth < 0) {
      errors[field] = `${label}: unbalanced or nested braces.`;
      return;
    }
  }
  if (depth !== 0) {
    errors[field] = `${label}: unclosed '{'.`;
    return;
  }
  for (const m of text.matchAll(/\{([^}]*)\}/g)) {
    const token = m[1] ?? '';
    if (!/^[a-z][a-zA-Z0-9]*$/.test(token)) {
      errors[field] = `${label}: malformed merge token {${token}}.`;
      return;
    }
    if (!declared.includes(token)) {
      errors[field] = `${label}: unknown merge field {${token}}. Allowed: ${declared.length ? declared.map((t) => `{${t}}`).join(' ') : '(none)'}.`;
      return;
    }
  }
}

function cleanedStored(stored: string, shape: TextShape): string {
  const result = sanitizeUserText(stored, shape);
  return result.status === 'ok' ? result.text : stored;
}

// Read from the stored template, so a switched-off email never promises a send.
function savedNoticeFor(row: EmailTemplateRow): string {
  return row.is_enabled === 1
    ? 'Saved. The next send of this email uses the new wording.'
    : 'Saved. This email is switched off, so it will not be sent until you enable it again.';
}

function shapeRow(row: EmailTemplateRow): EmailTemplateListRowViewModel {
  return {
    templateKey: row.template_key,
    subjectTemplate: row.subject_template,
    classification: row.pii_classification,
    enabledLabel: row.is_enabled ? 'enabled' : 'disabled',
    isDisabled: !row.is_enabled,
    updatedAtDisplay: tsDisplay(row.updated_at),
    editHref: `/admin/email-templates/${row.template_key}/edit`,
  };
}

export const emailTemplateAdminService = {
  getTemplateListPage(): PageViewModel<EmailTemplateListContent> {
    const rows = (emailTemplates.listAll.all() as EmailTemplateRow[]).map(shapeRow);
    const disabledCount = rows.filter((r) => r.isDisabled).length;
    return {
      seo: { title: 'Email Templates', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_email_templates', title: 'Email Templates',
        instructions: {
          what: 'The wording of every email the platform sends.',
          why: 'To fix or improve a message without a code change.',
          how: 'Open a template to edit its subject and body, or turn it off.',
          headsUp: [
            'Templates cannot be created or deleted here. New ones arrive with code changes.',
            'Turning a template off stops that email being sent at all.',
            'Turning off a template that carries a sign-in or password link stops members completing that step.',
            'Every save is recorded in the audit log.',
          ],
        },
      },
      content: {
        rows,
        totalCount: rows.length,
        disabledCount,
        hasDisabled: disabledCount > 0,
      },
    };
  },

  // Edit page for one template. Returns null for an unknown key (controller
  // maps to 404). `opts` re-renders after a save (saved banner) or a
  // validation failure (submitted values plus per-field errors).
  getTemplateEditPage(templateKey: string, opts: EditPageOptions = {}): PageViewModel<EmailTemplateEditContent> | null {
    const row = emailTemplates.getByKey.get(templateKey) as EmailTemplateRow | undefined;
    if (!row) return null;

    const sub = opts.submitted;
    const fields: EmailTemplateEditFields = {
      subjectTemplate: sub ? (sub.subjectTemplate ?? '') : row.subject_template,
      bodyTemplate: sub ? (sub.bodyTemplate ?? '') : row.body_template,
      piiClassification: sub ? (sub.piiClassification ?? '') : row.pii_classification,
      isEnabled: sub ? (sub.isEnabled ?? false) : row.is_enabled === 1,
    };

    const mergeFieldList = (emailTemplateMergeFields(templateKey) ?? []).map((t) => `{${t}}`);
    const fieldErrors = opts.fieldErrors ?? {};
    const errorList = Object.values(fieldErrors);

    return {
      seo: { title: 'Email Templates', noindex: true },
      page: {
        sectionKey: 'admin', pageKey: 'admin_email_template_edit', title: row.template_key,
        instructions: {
          what: 'Edits one email\'s subject, body, privacy class, and whether it is sent.',
          how: 'Edit the text and save, using exactly the merge fields listed.',
          headsUp: ['Plain text only.'],
        },
      },
      content: {
        templateKey: row.template_key,
        formAction: `/admin/email-templates/${row.template_key}/edit`,
        fields,
        mergeFieldList,
        hasMergeFields: mergeFieldList.length > 0,
        classificationOptions: CLASSIFICATIONS.map((c) => ({
          value: c,
          label: c,
          selected: c === fields.piiClassification,
        })),
        carriesCredentialLink: TOKEN_LINK_TEMPLATE_KEYS.includes(row.template_key),
        backHref: '/admin/email-templates',
        savedNotice: opts.saved === true ? savedNoticeFor(row) : null,
        unchanged: opts.unchanged === true,
        fieldErrors,
        errorList,
        hasErrors: errorList.length > 0,
      },
    };
  },

  // Update one template's editable fields, then append one audit entry, in a
  // single transaction; a submission identical to the stored template writes
  // nothing and returns `unchanged`. Throws NotFoundError for an unknown key,
  // ForbiddenError for a test persona where the committed sidecar would be
  // written, and ValidationError (with per-field messages) on bad input.
  updateTemplate(templateKey: string, input: EmailTemplateEditInput, actorMemberId: string): UpdateTemplateResult {
    const current = emailTemplates.getByKey.get(templateKey) as EmailTemplateRow | undefined;
    if (!current) throw new NotFoundError(`No email template "${templateKey}"`);
    if (getCuratedAuthoringAdapter().writesAuthoringFiles && isSeededTestPersonaMemberId(actorMemberId)) {
      throw new ForbiddenError(
        'Email templates cannot be edited by a test persona on a developer machine, where the save would rewrite the committed template file.',
      );
    }

    // Cleaned before every check, so the brace and merge-field checks judge the
    // text that is stored. The cleaner keeps single-brace {token} fields.
    const cleanSubject = sanitizeUserText(input.subjectTemplate ?? '', 'single_line');
    const cleanBody = sanitizeUserText(input.bodyTemplate ?? '', 'multi_line');
    const subject = cleanSubject.status === 'ok' ? cleanSubject.text : '';
    const body = cleanBody.status === 'ok' ? cleanBody.text : '';
    const classification = input.piiClassification ?? '';
    const isEnabled = input.isEnabled === true;

    const errors: Record<string, string> = {};
    if (cleanSubject.status === 'invalid_encoding') errors.subjectTemplate = INVALID_TEXT_ENCODING_MESSAGE;
    else if (!subject) errors.subjectTemplate = 'Subject: required.';
    else if (subject.length > SUBJECT_MAX) errors.subjectTemplate = `Subject: at most ${SUBJECT_MAX} characters.`;
    if (cleanBody.status === 'invalid_encoding') errors.bodyTemplate = INVALID_TEXT_ENCODING_MESSAGE;
    else if (!body) errors.bodyTemplate = 'Body: required.';
    else if (body.length > BODY_MAX) errors.bodyTemplate = `Body: at most ${BODY_MAX} characters.`;
    if (!CLASSIFICATIONS.includes(classification as EmailPiiClass)) {
      errors.piiClassification = 'Classification: choose one of the listed values.';
    }

    const declared = emailTemplateMergeFields(templateKey) ?? [];
    if (!errors.subjectTemplate) validateTemplateText('subjectTemplate', 'Subject', subject, declared, errors);
    if (!errors.bodyTemplate) validateTemplateText('bodyTemplate', 'Body', body, declared, errors);
    // Every declared merge field must appear somewhere in the message: an
    // omitted {verifyUrl} would send a verification email with no link.
    if (!errors.subjectTemplate && !errors.bodyTemplate) {
      const used = new Set(
        [...subject.matchAll(TOKEN_RE), ...body.matchAll(TOKEN_RE)].map((m) => m[1] ?? ''),
      );
      const missing = declared.filter((t) => !used.has(t));
      if (missing.length) {
        errors.bodyTemplate = `Body: the message must use every merge field; missing ${missing.map((t) => `{${t}}`).join(' ')}.`;
      }
    }
    if (Object.keys(errors).length) {
      throw new ValidationError('Some fields need attention.', { fieldErrors: errors });
    }

    // The stored text goes through the same cleaner before comparing, so an
    // unchanged resubmission of a template saved before cleaning existed is not
    // recorded as an edit merely because the cleaner tidied it.
    const changedFields: string[] = [];
    if (subject !== cleanedStored(current.subject_template, 'single_line')) changedFields.push('subject_template');
    if (body !== cleanedStored(current.body_template, 'multi_line')) changedFields.push('body_template');
    if ((isEnabled ? 1 : 0) !== current.is_enabled) changedFields.push('is_enabled');
    if (classification !== current.pii_classification) changedFields.push('pii_classification');
    if (changedFields.length === 0) return { status: 'unchanged' };

    const now = new Date().toISOString();
    const sidecar = formatEmailTemplateSidecar({
      templateKey,
      subjectTemplate: subject,
      bodyTemplate: body,
      piiClassification: classification,
      isEnabled,
    });
    writeFileThenCommit(() => getCuratedAuthoringAdapter().writeAuthoringFile(
      () => emailTemplateSidecarPath(resolveCuratedRootDir(), templateKey), sidecar,
    ), () => transaction(() => {
      emailTemplates.updateByKey.run(
        subject, body, isEnabled ? 1 : 0, classification, now, actorMemberId, templateKey,
      );
      appendAuditEntry({
        actionType: 'email_template.updated',
        actorType: 'admin',
        actorMemberId,
        entityType: 'email_template',
        entityId: templateKey,
        metadata: {
          changedFields,
          changes: auditChangesBetween<string>({ ...current }, {
            subject_template: subject, body_template: body,
            is_enabled: isEnabled ? 1 : 0, pii_classification: classification,
          }, changedFields).forAudit(),
        },
      });
    }));
    return { status: 'saved' };
  },
};
