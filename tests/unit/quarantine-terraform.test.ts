/**
 * Where a restore puts a database too damaged to back up, and for how long.
 *
 * Once production is live a restore replaces a database only once it is
 * proved off the host. A damaged one cannot be backed up, so it is uploaded as
 * it stands, with its write-ahead log, under quarantine/ in the environment's
 * own snapshot bucket. Three things hold that in both trees: the host may put
 * and read back objects there and nothing more, the prefix expires after
 * thirty days, and no replication rule carries it to the recovery region,
 * where the restore search would meet it. The snapshot a migration pins before
 * it runs is held the same way under pre-migration/.
 *
 * Read from the HCL as text: the suite has no initialized tree and no
 * credential, by design.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { hclBlocks } from '../fixtures/hclBlocks';

const TREES = ['production', 'staging'] as const;
const read = (tree: string, file: string): string =>
  readFileSync(resolve(__dirname, `../../terraform/${tree}/${file}`), 'utf-8');

function block(source: string, type: string, name: string): string {
  const found = hclBlocks(source, 'resource').find((b) => b.type === type && b.name === name);
  expect(found, `${type}.${name}`).toBeDefined();
  return found!.body;
}

/** The body of the lifecycle rule with the given id. */
function rule(body: string, id: string): string {
  const at = body.indexOf(`id     = "${id}"`);
  expect(at, `rule ${id}`).toBeGreaterThan(-1);
  const start = body.lastIndexOf('rule {', at);
  const end = body.indexOf('\n  }', at);
  return body.slice(start, end);
}

/** The jsonencode statement carrying the given Sid, up to the next one. */
function statement(source: string, sid: string): string {
  const at = source.indexOf(`Sid    = "${sid}"`);
  expect(at, `Sid ${sid}`).toBeGreaterThan(-1);
  const next = source.indexOf('Sid ', at + 10);
  return source.slice(at, next === -1 ? undefined : next);
}

describe.each(TREES)('the %s tree keeps a quarantined database', (tree) => {
  it('expires quarantine/ after thirty days and a replaced object a week after that', () => {
    // Defect caught: a damaged copy of every member's data kept indefinitely,
    // or expired before anyone has examined it.
    const r = rule(block(read(tree, 's3.tf'), 'aws_s3_bucket_lifecycle_configuration', 'snapshots'), 'expire-quarantine');
    expect(r).toMatch(/^\s*filter \{ prefix = "quarantine\/" \}$/m);
    expect(r).toMatch(/^\s*expiration \{ days = 30 \}$/m);
    expect(r).toMatch(/^\s*noncurrent_version_expiration \{ noncurrent_days = 7 \}$/m);
  });

  it('never replicates the prefix to the recovery region', () => {
    // Defect caught: the damaged file carried into a recovery bucket, under a
    // lock that outlives its expiry, where a restore could pick it.
    const replication = hclBlocks(read(tree, 's3.tf'), 'resource')
      .filter((b) => b.type === 'aws_s3_bucket_replication_configuration');
    expect(replication.length).toBeGreaterThan(0);
    for (const b of replication) expect(b.body, b.name).not.toContain('quarantine');
  });

  it('lets the host put and read back under quarantine/ only', () => {
    // Defect caught: a restore that cannot upload the damaged file refuses
    // every recovery of it; a wider grant lets the host write over backups.
    const s = statement(read(tree, 'iam.tf'), 'WriteQuarantinedDatabase');
    expect(s).toMatch(/Action = \[\s*"s3:PutObject",\s*"s3:GetObject"\s*\]/);
    expect(s).toContain('Resource = ["${aws_s3_bucket.snapshots.arn}/quarantine/*"]');
  });
});

// The snapshot a migration takes before it runs is copied out of routine/,
// which keeps two days, into pre-migration/ in the same bucket.
describe.each(TREES)('the %s tree keeps a migration\'s pinned snapshot', (tree) => {
  it('expires pre-migration/ after thirty days and a replaced object a week after that', () => {
    // Defect caught: the way back from a migration aged out with the routine
    // stream, or every pinned copy of every member's data kept for ever.
    const r = rule(block(read(tree, 's3.tf'), 'aws_s3_bucket_lifecycle_configuration', 'snapshots'), 'expire-pre-migration');
    expect(r).toMatch(/^\s*filter \{ prefix = "pre-migration\/" \}$/m);
    expect(r).toMatch(/^\s*expiration \{ days = 30 \}$/m);
    expect(r).toMatch(/^\s*noncurrent_version_expiration \{ noncurrent_days = 7 \}$/m);
  });

  it('never replicates the prefix to the recovery region', () => {
    // Defect caught: a pinned copy carried into the locked recovery bucket,
    // which keeps it past the thirty days its retention promises.
    for (const b of hclBlocks(read(tree, 's3.tf'), 'resource').filter((x) => x.type === 'aws_s3_bucket_replication_configuration')) {
      expect(b.body, b.name).not.toContain('pre-migration');
    }
  });

  it('lets the host put and read back under pre-migration/ only', () => {
    // Defect caught: a migration refused because its snapshot cannot be
    // pinned; a wider grant lets the host write over other backups.
    const s = statement(read(tree, 'iam.tf'), 'PinPreMigrationSnapshot');
    expect(s).toMatch(/Action = \[\s*"s3:PutObject",\s*"s3:GetObject"\s*\]/);
    expect(s).toContain('Resource = ["${aws_s3_bucket.snapshots.arn}/pre-migration/*"]');
  });
});
