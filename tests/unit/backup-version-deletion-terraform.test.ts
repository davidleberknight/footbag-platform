/**
 * Who may delete a stored version of a database backup, and who hears of a
 * backup deleted by hand.
 *
 * Every backup bucket is versioned, so an ordinary delete only writes a delete
 * marker and the backup stays recoverable as a version. Deleting the version
 * itself is what destroys it, so on every backup bucket in both trees that is
 * refused to every principal but the operator user, who needs it to remove a
 * mistaken delete marker. Lifecycle expiry is not a principal and is untouched.
 *
 * Read from the HCL as text: the suite has no initialized tree and no
 * credential, by design.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { hclBlocks } from '../fixtures/hclBlocks';

const BUCKETS = {
  production: ['snapshots', 'dr', 'routine_dr'],
  staging: ['snapshots', 'routine_dr'],
} as const;

/**
 * The photo backup copy holds no database backup and has no delete alarm of its
 * own, but its superseded versions are the only undo for member photos deleted
 * in bulk, so it carries the same refusal.
 */
const VERSION_GUARDED_ONLY = ['media_dr'] as const;

const s3 = (tree: string): string =>
  readFileSync(resolve(__dirname, `../../terraform/${tree}/s3.tf`), 'utf-8');

/** The policy statement carrying the Sid, in the named policy document. */
function denyStatement(tree: string, bucket: string): string {
  const doc = hclBlocks(s3(tree), 'data').find((b) => b.type === 'aws_iam_policy_document' && b.name === bucket);
  expect(doc, `${tree} policy document ${bucket}`).toBeDefined();
  const body = doc!.body;
  const at = body.indexOf('sid    = "DenyBackupVersionDeletion"');
  expect(at, `${tree} ${bucket}: DenyBackupVersionDeletion`).toBeGreaterThan(-1);
  const next = body.indexOf('statement {', at);
  return body.slice(at, next === -1 ? undefined : next);
}

describe.each(Object.entries(BUCKETS))('the %s tree\'s backup buckets', (tree, buckets) => {
  // Defect caught: the runtime role's credential, taken from the host, or any
  // other principal, erases the backup history version by version, past every
  // retention window the buckets promise.
  it.each([...buckets, ...VERSION_GUARDED_ONLY])('refuse version deletion on %s to every principal but the operator user', (bucket) => {
    const s = denyStatement(tree, bucket);
    expect(s).toMatch(/effect = "Deny"/);
    expect(s).toMatch(/identifiers = \["\*"\]/);
    expect(s).toMatch(/actions\s+= \["s3:DeleteObjectVersion"\]/);
    expect(s).toContain(`resources = ["\${aws_s3_bucket.${bucket}.arn}/*"]`);
    // Defect caught: the operator cannot undo a mistaken delete, because
    // removing the marker is itself a version delete; or the exemption widens
    // to a role the host can assume.
    expect(s).toMatch(/test\s+= "ArnNotEquals"/);
    expect(s).toMatch(/variable = "aws:PrincipalArn"/);
    expect(s).toContain('values   = ["arn:aws:iam::${var.aws_account_id}:user/footbag-operator"]');
  });

  // Defect caught: a backup deleted through the API by a mistaken script or a
  // stolen credential goes unnoticed until its noncurrent window has passed,
  // so the undo the versioning promises is never made.
  it('sends every backup bucket\'s events to EventBridge and alarms on a delete made through the API', () => {
    const cw = readFileSync(resolve(__dirname, `../../terraform/${tree}/cloudwatch.tf`), 'utf-8');
    const notifications = hclBlocks(cw, 'resource').filter((b) => b.type === 'aws_s3_bucket_notification');
    for (const bucket of buckets) {
      const n = notifications.find((b) => new RegExp(`^\\s*bucket\\s*= aws_s3_bucket\\.${bucket}\\.id\\s*$`, 'm').test(b.body));
      expect(n, `${tree} ${bucket}: notification`).toBeDefined();
      expect(n!.body, `${tree} ${bucket}`).toMatch(/^\s*eventbridge\s*= true\s*$/m);
      // A gate on the notification would leave deletes unwatched until a flag flips.
      expect(n!.body, `${tree} ${bucket}`).not.toMatch(/^\s*count\s*=/m);
    }
    const rules = hclBlocks(cw, 'resource').filter((b) => b.type === 'aws_cloudwatch_event_rule' && b.name.startsWith('backup_deleted'));
    const watched = rules.flatMap((r) => [...r.body.matchAll(/aws_s3_bucket\.([a-z_]+)\.bucket/g)].map((m) => m[1])).sort();
    expect(watched).toEqual([...buckets].sort());
    for (const r of rules) {
      expect(r.body, r.name).toMatch(/source\s*= \["aws\.s3"\]/);
      expect(r.body, r.name).toMatch(/"detail-type" = \["Object Deleted"\]/);
      // Defect caught: lifecycle expiry, which deletes all day, paging the
      // alarm topic until the alarm is ignored.
      expect(r.body, r.name).toMatch(/reason = \["DeleteObject"\]/);
      const target = hclBlocks(cw, 'resource').find((b) => b.type === 'aws_cloudwatch_event_target'
        && b.body.includes(`aws_cloudwatch_event_rule.${r.name}.name`));
      expect(target, `${r.name}: target`).toBeDefined();
      const topic = r.name.endsWith('_us_west_2') ? 'alarms_us_west_2' : 'alarms';
      expect(target!.body).toMatch(new RegExp(`arn\\s*= aws_sns_topic\\.${topic}\\.arn`));
    }
  });

  // Defect caught: a backup bucket added to the tree without the refusal.
  it('names every policy document whose bucket holds a backup', () => {
    const docs = hclBlocks(s3(tree), 'data')
      .filter((b) => b.type === 'aws_iam_policy_document' && b.body.includes('DenyBackupVersionDeletion'))
      .map((b) => b.name)
      .sort();
    expect(docs).toEqual([...buckets, ...VERSION_GUARDED_ONLY].sort());
  });
});
