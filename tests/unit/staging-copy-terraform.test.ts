/**
 * Where a copy of production for staging may live, and who may read it.
 *
 * Before go-live a copy of production (credentials and payment identifiers
 * removed, member personal data kept) goes only to staging, inside AWS, and
 * never reaches a workstation. Production's host puts it under staging-copy/
 * in its own snapshot bucket; the staging host fetches it from there. Three
 * things hold that: the prefix expires quickly and is never replicated to the
 * recovery region, and staging's runtime role may read only that prefix, only
 * from the staging host's own address, because the dev-and-tester role can
 * assume that runtime role from a workstation.
 *
 * Read from the HCL as text: the suite has no initialized tree and no
 * credential, by design.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { hclBlocks } from '../fixtures/hclBlocks';

const prodS3 = readFileSync(resolve(__dirname, '../../terraform/production/s3.tf'), 'utf-8');
const stagingIam = readFileSync(resolve(__dirname, '../../terraform/staging/iam.tf'), 'utf-8');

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
  const at = source.indexOf(`Sid      = "${sid}"`);
  expect(at, `Sid ${sid}`).toBeGreaterThan(-1);
  const next = source.indexOf('Sid ', at + 10);
  return source.slice(at, next === -1 ? undefined : next);
}

describe('production keeps a copy for staging briefly, and only in its own region', () => {
  it('expires staging-copy/ after two days and a replaced copy a day after that', () => {
    // Defect caught: a copy of every member's personal data kept in the
    // snapshot bucket indefinitely, outside any retention the policy records.
    const r = rule(block(prodS3, 'aws_s3_bucket_lifecycle_configuration', 'snapshots'), 'expire-staging-copy');
    expect(r).toMatch(/^\s*filter \{ prefix = "staging-copy\/" \}$/m);
    expect(r).toMatch(/^\s*expiration \{ days = 2 \}$/m);
    expect(r).toMatch(/^\s*noncurrent_version_expiration \{ noncurrent_days = 1 \}$/m);
  });

  it('never replicates the prefix to the recovery region', () => {
    // Defect caught: the copy carried into the locked recovery bucket, where
    // it outlives the two-day expiry under a 90-day lock.
    const replication = hclBlocks(prodS3, 'resource')
      .filter((b) => b.type === 'aws_s3_bucket_replication_configuration');
    expect(replication.length).toBeGreaterThan(0);
    for (const b of replication) expect(b.body, b.name).not.toContain('staging-copy');
  });
});

describe('staging reads the copy only from its own host', () => {
  it('allows only a get under staging-copy/, from the staging host\'s static address', () => {
    // Defect caught: a developer who assumes staging's runtime role through
    // the dev-and-tester role fetching the copy to a workstation, or the
    // grant reaching production's own snapshots.
    const s = statement(stagingIam, 'ReadProductionCopyFromThisHost');
    expect(s).toMatch(/Action\s+=\s+\["s3:GetObject"\]/);
    expect(s).toContain('Resource = "${local.production_snapshots_bucket_arn}/staging-copy/*"');
    expect(s).toContain('IpAddress = { "aws:SourceIp" = "${aws_lightsail_static_ip.web.ip_address}/32" }');
  });

  it('lists only the staging-copy/ prefix, from the same address', () => {
    // Defect caught: the listing grant exposing the names and times of every
    // production snapshot to whoever holds the role.
    const s = statement(stagingIam, 'ListProductionCopyFromThisHost');
    expect(s).toMatch(/Action\s+=\s+\["s3:ListBucket"\]/);
    expect(s).toContain('StringLike = { "s3:prefix" = "staging-copy/*" }');
    expect(s).toContain('IpAddress  = { "aws:SourceIp" = "${aws_lightsail_static_ip.web.ip_address}/32" }');
  });

  it('names production\'s snapshot bucket, not staging\'s own', () => {
    // Defect caught: the grant pointing at a bucket the copy is never put in,
    // so the first copy-to-staging run fails with AccessDenied.
    expect(stagingIam).toMatch(/^\s*production_snapshots_bucket_arn = "arn:aws:s3:::footbag-production-db-snapshots"$/m);
  });
});
