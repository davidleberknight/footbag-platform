/**
 * Production resources whose loss cannot be undone carry
 * `lifecycle { prevent_destroy = true }`, so a plan that would destroy or replace
 * one refuses at plan time. The application key encrypts every secret parameter
 * and both primary alarm topics; the static IP is the address the legacy zone
 * and the origin record point at; the source-profile user is the identity both
 * runtime roles trust by its internal id; the trail bucket holds the audit
 * record; the production-live marker, recreated, would read pre-live again.
 * Read from the Terraform text, as the alarm-routing checks are.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { hclBlocks } from '../fixtures/hclBlocks';

const dir = resolve(__dirname, '../../terraform/production');
const blocks = readdirSync(dir)
  .filter((f) => f.endsWith('.tf'))
  .flatMap((f) => hclBlocks(readFileSync(resolve(dir, f), 'utf8'), 'resource'));

const GUARDED = [
  ['aws_kms_key', 'main'],
  ['aws_lightsail_static_ip', 'web'],
  ['aws_iam_user', 'source_profile'],
  ['aws_s3_bucket', 'cloudtrail'],
  // Recreated, it reads its seed "false", which re-arms the deploy that
  // replaces the production database.
  ['aws_ssm_parameter', 'app_production_live'],
] as const;

describe('production durability guards', () => {
  it('every resource whose loss cannot be undone refuses to be destroyed', () => {
    // Defect caught: a plan replacing one of these (a renamed key, a changed
    // name) destroyed it on apply, silencing alarms, moving the site's address,
    // breaking both runtime roles' trust, or losing the audit record.
    for (const [type, name] of GUARDED) {
      const block = blocks.find((b) => b.type === type && b.name === name);
      expect(block, `${type}.${name} exists`).toBeDefined();
      expect(block!.body, `${type}.${name}`).toMatch(/lifecycle\s*\{[^}]*prevent_destroy\s*=\s*true/);
    }
  });
});
