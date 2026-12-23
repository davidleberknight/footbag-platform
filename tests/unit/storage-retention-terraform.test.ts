/**
 * How long a stored copy really lasts in the versioned buckets.
 *
 * In a versioned bucket an expiry only hides an object behind a delete marker,
 * and the bytes go when the superseded version expires, on a clock that starts
 * when it was hidden. A period is therefore the sum of the two windows, and
 * each of these passes `terraform validate` when it is wrong: the off-region
 * database copies leave as their lock lapses, an unfinished upload leaves about
 * two days after it began, the full copy taken at launch leaves after a year
 * (a rehearsal's after thirty days), and old Terraform state leaves after
 * ninety days but never the newest twenty versions.
 *
 * Read from the HCL as text: the suite has no initialized tree and no
 * credential, by design.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { hclBlocks } from '../fixtures/hclBlocks';

interface Rule {
  prefix: string;
  current?: number;
  superseded?: number;
  keepNewest?: number;
  abortParts?: number;
}

function resource(tree: string, type: string, name: string): string {
  const source = readFileSync(resolve(__dirname, `../../terraform/${tree}/s3.tf`), 'utf-8');
  const found = hclBlocks(source, 'resource').find((b) => b.type === type && b.name === name);
  expect(found, `${tree} ${type}.${name}`).toBeDefined();
  return found!.body.replace(/^\s*#.*$/gm, '');
}

/** The enabled lifecycle rules of a bucket; prefix '' is the whole bucket. */
function rules(tree: string, bucket: string): Rule[] {
  const body = resource(tree, 'aws_s3_bucket_lifecycle_configuration', bucket);
  const num = (text: string, pattern: RegExp): number | undefined => {
    const m = pattern.exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const parts = body.split(/^ {2}rule \{/m).slice(1);
  // A rule or an expiry written in a form this does not read would otherwise go
  // unseen, and with it whatever it deletes.
  expect(body.match(/\brule\b"?\s*\{/g) ?? [], `${tree} ${bucket}: every rule is read`).toHaveLength(parts.length);
  expect(body.match(/^\s*expiration\s*\{/gm) ?? [], `${tree} ${bucket}: every expiry is a number of days`)
    .toHaveLength((body.match(/^\s*expiration\s*\{\s*days\s*=\s*\d+\s*\}/gm) ?? []).length);
  return parts
    .filter((r) => /^\s*status\s*=\s*"Enabled"\s*$/m.test(r))
    .map((r) => ({
      prefix: /filter\s*\{\s*prefix\s*=\s*"([^"]*)"/.exec(r)?.[1] ?? '',
      current: num(r, /^\s*expiration\s*\{\s*days\s*=\s*(\d+)/m),
      superseded: num(r, /noncurrent_version_expiration\s*\{[^}]*?noncurrent_days\s*=\s*(\d+)/),
      keepNewest: num(r, /noncurrent_version_expiration\s*\{[^}]*?newer_noncurrent_versions\s*=\s*(\d+)/),
      abortParts: num(r, /abort_incomplete_multipart_upload\s*\{\s*days_after_initiation\s*=\s*(\d+)/),
    }));
}

const under = (all: Rule[], prefix: string): Rule => {
  const found = all.filter((r) => r.prefix === prefix);
  expect(found, `rules for ${prefix || 'the whole bucket'}`).toHaveLength(1);
  return found[0];
};

// Every rule each bucket carries, by the prefix it covers: [days until hidden,
// days until a hidden version goes, newest versions always kept, days until an
// unfinished upload is cleared].
type Windows = [current?: number, superseded?: number, keepNewest?: number, abortParts?: number];
const MEDIA: Record<string, Windows> = {
  '': [undefined, 30],
  'pending/': [1, 1, undefined, 1],
};
const ROUTINE_DR: Record<string, Windows> = { 'routine/': [2, 2] };
const UNFINISHED_ONLY: Windows = [undefined, undefined, undefined, 7];
const EVERY_RULE: [string, string, Record<string, Windows>][] = [
  ['production', 'media', MEDIA],
  ['production', 'media_dr', MEDIA],
  ['production', 'snapshots', {
    '': UNFINISHED_ONLY, 'routine/': [2, 7], 'hourly/': [30, 7], 'daily/': [400, 90],
    'staging-copy/': [2, 1], 'quarantine/': [30, 7], 'pre-migration/': [30, 7],
  }],
  ['production', 'dr', {
    '': UNFINISHED_ONLY, 'routine/': [90, 1], 'hourly/': [90, 1], 'daily/': [90, 1], 'pre-flip/': [365, 1],
  }],
  ['production', 'routine_dr', ROUTINE_DR],
  ['staging', 'media', MEDIA],
  ['staging', 'media_dr', MEDIA],
  ['staging', 'snapshots', {
    '': UNFINISHED_ONLY, 'routine/': [1, 1], 'hourly/': [2, 1], 'daily/': [3, 1],
    'quarantine/': [30, 7], 'pre-migration/': [30, 7], 'pre-flip/': [30, 1],
  }],
  ['staging', 'routine_dr', ROUTINE_DR],
  ['shared', 'terraform_state', { '': [undefined, 90, 20] }],
];

describe('every lifecycle rule in the storage buckets', () => {
  it.each(EVERY_RULE)('deletes only what is meant to go: %s %s', (tree, bucket, expected) => {
    // Defect caught: a window shortened, or a rule added over a narrower prefix,
    // which S3 applies in place of the longer one, so a live database copy, a
    // finished photo, the launch copy or a recent state version is deleted.
    const found = rules(tree, bucket)
      .map((r) => [r.prefix, r.current, r.superseded, r.keepNewest, r.abortParts])
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    const wanted = Object.entries(expected)
      .map(([prefix, [current, superseded, keepNewest, abortParts]]) => [prefix, current, superseded, keepNewest, abortParts])
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    expect(found).toEqual(wanted);
  });

  it.each(EVERY_RULE)('applies to its own bucket, which keeps versions: %s %s', (tree, bucket) => {
    // Defect caught: a copied block still naming another bucket, so one bucket
    // gets the other's expiries; or versioning suspended, so an expiry deletes
    // the bytes at once and nothing can be undone.
    const itself = new RegExp(`^\\s*bucket\\s*=\\s*aws_s3_bucket\\.${bucket}\\.id\\s*$`, 'm');
    expect(resource(tree, 'aws_s3_bucket_lifecycle_configuration', bucket)).toMatch(itself);
    const versioning = resource(tree, 'aws_s3_bucket_versioning', bucket);
    expect(versioning).toMatch(itself);
    expect(versioning).toMatch(/^\s*(?:versioning_configuration\s*\{\s*)?status\s*=\s*"Enabled"\s*\}?\s*$/m);
  });

  it.each(['production', 'staging', 'shared'])('are declared once for each bucket in the %s tree', (tree) => {
    // Defect caught: a second configuration for a bucket. S3 holds one for each,
    // so the later apply replaces the first and all its windows.
    const dir = resolve(__dirname, `../../terraform/${tree}`);
    const buckets = readdirSync(dir)
      .filter((file) => file.endsWith('.tf'))
      .flatMap((file) => hclBlocks(readFileSync(resolve(dir, file), 'utf-8'), 'resource'))
      .filter((b) => b.type === 'aws_s3_bucket_lifecycle_configuration')
      .map((b) => /^\s*bucket\s*=\s*aws_s3_bucket\.(\w+)/m.exec(b.body)?.[1] ?? `${b.name}: bucket not read`);
    expect(buckets.length).toBeGreaterThan(0);
    expect(buckets).toEqual([...new Set(buckets)]);
    expect(buckets.filter((b) => b.endsWith('not read'))).toEqual([]);
  });
});

describe('the locked off-region database copies', () => {
  const dr = rules('production', 'dr');
  const lockDays = Number(/^\s*days\s*=\s*(\d+)/m.exec(resource('production', 'aws_s3_bucket_object_lock_configuration', 'dr'))?.[1]);

  it.each(['routine/', 'hourly/', 'daily/'])('hides a %s copy as its lock lapses and removes it the next day', (prefix) => {
    // Defect caught: a second window as long as the first keeps every member's
    // data twice the stated period; a first window shorter than the lock hides
    // a copy that is still meant to be found.
    expect(lockDays).toBe(90);
    expect(under(dr, prefix)).toMatchObject({ current: lockDays, superseded: 1 });
  });

  it('removes the full copy taken at launch after a year, never before its lock ends', () => {
    // Defect caught: a complete copy of the member database that nothing ever
    // removes, or one removed on the routine copies' ninety days.
    const launch = under(dr, 'pre-flip/');
    expect(launch).toMatchObject({ current: 365, superseded: 1 });
    expect(launch.current!).toBeGreaterThan(lockDays);
  });

  it('expires nothing by a rule over the whole bucket', () => {
    // Defect caught: S3 honours the shorter of two overlapping windows, so a
    // bucket-wide expiry silently overrides the launch copy's year.
    const whole = dr.filter((r) => r.prefix === '');
    expect(whole).toHaveLength(1);
    expect(whole[0].current).toBeUndefined();
    expect(whole[0].superseded).toBeUndefined();
  });

  it('clears the parts of an upload left unfinished for a week', () => {
    // Defect caught: the host writes the launch copy here in parts, and parts
    // left by a killed upload are not objects, so no expiry reaches them.
    expect(under(dr, '').abortParts).toBe(7);
  });
});

describe('a launch copy made in rehearsal on staging', () => {
  it('is removed after thirty days', () => {
    // Defect caught: a rehearsal's full database copy kept without end.
    expect(under(rules('staging', 'snapshots'), 'pre-flip/')).toMatchObject({ current: 30, superseded: 1 });
  });
});

describe.each(['production', 'staging'])('unfinished uploads in the %s tree', (tree) => {
  it.each(['media', 'media_dr'])('leave %s about two days after they began, and finished media keeps its undo window', (bucket) => {
    // Defect caught: with only the bucket-wide window, an upload stated to go
    // after a day keeps its bytes for a month more; a window shortened for the
    // whole bucket instead would take away the undo for deleted photos.
    const all = rules(tree, bucket);
    expect(under(all, 'pending/')).toMatchObject({ current: 1, superseded: 1 });
    expect(under(all, '')).toMatchObject({ superseded: 30 });
    expect(under(all, '').current).toBeUndefined();
  });
});

describe('old versions of the Terraform state', () => {
  it('expire after ninety days, always keeping the newest twenty, and the current state never does', () => {
    // Defect caught: state holds secrets in plain text, so versions kept
    // forever keep every retired one; a window without the count would leave a
    // tree nobody has applied for three months with no version to recover from.
    const all = rules('shared', 'terraform_state');
    expect(under(all, '')).toMatchObject({ superseded: 90, keepNewest: 20 });
    for (const r of all) expect(r.current).toBeUndefined();
  });
});
