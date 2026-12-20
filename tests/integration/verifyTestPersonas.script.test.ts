/**
 * The staging persona verifier counts the persona catalog, and only the catalog.
 *
 * The finance persona seeds, beside the catalog, a world of fake paying members
 * under the same member-id prefix. They exist so the finance pages show figures:
 * nobody signs in as them, so they carry the placeholder hash rather than a real
 * one, and the seed writes no persona-seed audit row about them. A verifier that
 * counts every row under the prefix reports each of them as a stale-hash persona
 * and as a missing audit row, so the staging smoke fails on a correctly seeded
 * staging and no redeploy can turn it green.
 *
 * The verifier's query runs inside the web container on the staging host, so it
 * cannot be run whole from a test. The query is sliced out of the script and run
 * under node against a database built here, which is the shape the other host
 * script suites use.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { hostIdentityAnswer } from '../fixtures/hostIdentityStub';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { setTestEnv, createTestDb, cleanupTestDb } from '../fixtures/testDb';
import { insertMember, insertAuditEntry, insertOnboardingTask } from '../fixtures/factories';

const SCRIPT = join(process.cwd(), 'scripts/verify-test-personas.sh');
const CONTAINER_DB = '/app/db/footbag.db';
const SIGNUP_STEPS = ['personal_details', 'legacy_claim', 'club_affiliations'] as const;
const ARGON_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

/** The in-container node program, between the `node <<'JS'` line and its terminator. */
function verifierQuery(dbPath: string): string {
  const text = readFileSync(SCRIPT, 'utf8');
  const start = text.indexOf("exec -T web node <<'JS'\n");
  const end = text.indexOf('\nJS\n', start);
  expect(start, 'the verifier no longer runs its query through the web container').toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const body = text.slice(text.indexOf('\n', start) + 1, end);
  expect(body.includes(CONTAINER_DB), 'the query no longer opens the container database').toBe(true);
  return body.split(CONTAINER_DB).join(dbPath);
}

function onboard(db: BetterSqlite3.Database, memberId: string): void {
  for (const step of SIGNUP_STEPS) insertOnboardingTask(db, memberId, step, 'completed');
}

describe('staging persona verifier: counts the catalog personas, not the finance demo members', () => {
  let dbPath: string;
  let result: {
    personasSeeded: number;
    personasExpectingCredentials: number;
    onboardedPersonasSeeded: number;
    auditRowsSeeded: number;
    passwordHashesArgon2: number;
    staleHashSlugs: Array<{ slug: string }>;
  };

  beforeAll(() => {
    ({ dbPath } = setTestEnv('3121'));
    const db = createTestDb(dbPath);
    // One catalog persona, seeded the way the persona seed leaves it.
    insertMember(db, { id: 'member_persona_casey', slug: 'casey', password_hash: ARGON_HASH });
    onboard(db, 'member_persona_casey');
    insertAuditEntry(db, { action_type: 'testkit.persona_seed', entity_id: 'member_persona_casey' });
    // Two finance demo members, seeded the way the finance seed leaves them.
    insertMember(db, { id: 'member_persona_fin_demo_ada', slug: 'fin_demo_ada' });
    onboard(db, 'member_persona_fin_demo_ada');
    insertMember(db, { id: 'member_persona_fin_demo_ben', slug: 'fin_demo_ben' });
    onboard(db, 'member_persona_fin_demo_ben');
    db.close();

    const run = spawnSync('node', ['-e', verifierQuery(dbPath)], {
      cwd: process.cwd(), encoding: 'utf8', ...SPAWN_GUARD,
    });
    expect(run.status, run.stderr).toBe(0);
    result = JSON.parse(run.stdout.trim().split('\n').pop()!);
  });

  afterAll(() => cleanupTestDb(dbPath));

  it('reports no stale-hash persona when only the finance demo members carry the placeholder hash', () => {
    // A finance demo member counted here fails the staging smoke on a correctly
    // seeded staging, naming members nobody is meant to sign in as.
    expect(result.staleHashSlugs).toEqual([]);
    expect(result.personasExpectingCredentials).toBe(1);
    expect(result.passwordHashesArgon2).toBe(1);
  });

  it('matches one seed audit row to each onboarded catalog persona', () => {
    // Counting the finance demo members as onboarded personas makes the
    // idempotency check expect audit rows the seed never writes.
    expect(result.onboardedPersonasSeeded).toBe(1);
    expect(result.auditRowsSeeded).toBe(1);
    expect(result.personasSeeded).toBe(1);
  });
});

describe('staging persona verifier: the credential file it opens', () => {
  let dir: string;
  beforeEach(() => { dir = createScratchDir('verify-personas'); });
  afterEach(() => removeScratch(dir));

  /** The whole script against a stand-in host that confirms staging and records each session's stream. */
  function verify(credential: string) {
    mkdirSync(join(dir, 'AWS'), { recursive: true });
    mkdirSync(join(dir, 'bin'), { recursive: true });
    writeFileSync(join(dir, 'AWS', 'AWS_OPERATOR.txt'), credential, { mode: 0o600 });
    writeFileSync(join(dir, 'known_hosts'), 'footbag-staging ssh-ed25519 AAAAstub\n', { mode: 0o600 });
    const stream = join(dir, 'stream');
    writeFileSync(join(dir, 'bin', 'ssh'), [
      '#!/usr/bin/env bash',
      'if [[ "${1:-}" == "-G" ]]; then printf "user footbag\\nhostname 203.0.113.10\\n"; exit 0; fi',
      hostIdentityAnswer(),
      `cat > ${JSON.stringify(stream)}`,
      `echo 'PERSONA_JSON:{"personasSeeded":1}'`,
    ].join('\n'), { mode: 0o755 });
    const r = spawnSync('bash', [SCRIPT, '--target', 'staging'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: dir,
        PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
        FOOTBAG_KNOWN_HOSTS: join(dir, 'known_hosts'),
      },
      ...SPAWN_GUARD,
    });
    const sent = existsSync(stream) ? readFileSync(stream, 'utf8').split('\n')[0] : null;
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', sent };
  }

  it('sends the password whether or not a line break follows it', () => {
    // Defect caught: a correct credential file an editor saved without its
    // final line break ending the check with no word about why.
    for (const credential of ['stub-sudo-pass\n', 'stub-sudo-pass']) {
      const r = verify(credential);
      expect(r.status, r.stderr).toBe(0);
      expect(r.sent).toBe('stub-sudo-pass');
      expect(r.stdout).toBe('{"personasSeeded":1}\n');
    }
  });

  it('refuses an empty credential file by name, before reaching the host', () => {
    const r = verify('');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/the first line of ~\/AWS\/AWS_OPERATOR\.txt is empty/);
    expect(r.stderr).not.toMatch(/host confirmed/);
  });
});
