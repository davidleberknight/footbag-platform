/**
 * The before-and-after record an audit entry keeps of an edit: each field that
 * actually changed, with its old and new value. An unchanged field is left
 * out, so an edit that changed nothing collects nothing. A removal notes each
 * of its fields against null, so what was removed reads the same way.
 */
export type AuditChangeSet = Record<string, { before: unknown; after: unknown }>;

export class AuditChanges {
  private readonly changes: AuditChangeSet = {};

  note(field: string, before: unknown, after: unknown): this {
    const was = before ?? null;
    const now = after ?? null;
    if (JSON.stringify(was) !== JSON.stringify(now)) this.changes[field] = { before: was, after: now };
    return this;
  }

  isEmpty(): boolean {
    return Object.keys(this.changes).length === 0;
  }

  forAudit(): AuditChangeSet {
    return this.changes;
  }
}

/**
 * The changed fields between two rows, over the columns named. A null row is
 * one that does not exist: before a creation, or after a removal.
 */
export function auditChangesBetween<K extends string>(
  before: Readonly<Partial<Record<K, unknown>>> | null,
  after: Readonly<Partial<Record<K, unknown>>> | null,
  fields: readonly K[],
): AuditChanges {
  const changes = new AuditChanges();
  for (const field of fields) changes.note(field, before?.[field], after?.[field]);
  return changes;
}
