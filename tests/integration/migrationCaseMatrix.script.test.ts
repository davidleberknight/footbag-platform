/**
 * scripts/migration-case-matrix.sh: the migrating deploy's cases, run on a real
 * host and judged by what each deploy reported happened.
 *
 * The deploy is a stand-in for the cases that reach a host, and the shipped
 * script for those that must be refused before one. Nothing reaches a host or
 * AWS.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { detachedRun, handedOnRun, HANDED_ON_NOTE } from '../fixtures/productionPasswordHandoff';

const REPO_ROOT = process.cwd();
const SCRIPT = join(REPO_ROOT, 'scripts/migration-case-matrix.sh');
const PASSWORD = 'fixture-sudo-password';

let dir: string;
let scripts: string;
let callLog: string;

function script(name: string, body: string[]): void {
  const path = join(scripts, name);
  writeFileSync(path, ['#!/usr/bin/env bash', 'set -euo pipefail',
    'line=""; [[ -t 0 ]] || IFS= read -r line || true',
    // The third column is the handoff marker the call carried, if any.
    `printf '%s\\t%s\\t%s\\n' "${name} $*" "$line" "\${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" >> "$CALLS"`, ...body, ''].join('\n'));
  chmodSync(path, 0o755);
}

beforeEach(() => {
  dir = createScratchDir('migration-matrix');
  scripts = join(dir, 'scripts');
  callLog = join(dir, 'calls.tsv');
  mkdirSync(scripts);
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'state'));
  // The alias tells the credential rule which account the password is for.
  writeFileSync(join(dir, 'bin', 'ssh'), '#!/usr/bin/env bash\nprintf "hostname 192.0.2.10\\nuser footbag\\n"\n');
  chmodSync(join(dir, 'bin', 'ssh'), 0o755);

  // The deploy: what the host half and the code deploy report for each case.
  // BREAK names the one thing a case gets wrong.
  script('deploy-migrate.sh', [
    'file="" target="" prev=""',
    'for a in "$@"; do [[ "$prev" == --migration ]] && file="$a"; [[ "$prev" == --target ]] && target="$a"; prev="$a"; done',
    'base="$(basename -- "$file")"',
    'case "${target}:${base}" in staging:matrix_*_additive.sql|staging:matrix_*_failing.sql|staging:matrix_*_orphan.sql|staging:matrix_*_rows.sql|production:matrix_*.sql) ;;',
    `  *) [[ "$BREAK" == "unrefused" ]] && exit 0; [[ "$BREAK" == late-refusal ]] && printf 'FACT\\thost-half-started\\n' >> "$FOOTBAG_CR_REPORT_TO"; exec bash ${JSON.stringify(join(REPO_ROOT, 'scripts/deploy-migrate.sh'))} "$@" </dev/null ;;`,
    'esac',
    `source ${JSON.stringify(join(REPO_ROOT, 'scripts/lib/closing-report.sh'))}`,
    'cr_fact host-half-started',
    'put_back() { cr_error "deploy-code.sh: host half on footbag: $1"; [[ "$BREAK" == not-identical ]] || cr_fact migration-restored; exit 1; }',
    'sum="$(sha256sum < "$file")"; led="$STATE/$base"',
    'case "$base" in',
    '  *_failing.sql) [[ "$BREAK" == other-failure ]] && put_back "the disk is full"; [[ "$BREAK" == no-failure ]] && cr_finish; put_back "ERROR: the migration SQL failed" ;;',
    '  *_orphan.sql) put_back "ERROR: the migration left foreign-key violations: x|1|y|0" ;;',
    'esac',
    'if [[ -f "$led" ]]; then',
    '  if [[ "$(cat "$led")" == "$sum" ]]; then cr_fact migration-skipped; cr_fact release-live; cr_finish; fi',
    '  [[ "$BREAK" == edited-taken ]] && { cr_fact migration-applied; cr_finish; }',
    '  cr_error "ERROR: ${base} was already applied to this database, but the file has"; exit 1',
    'fi',
    'if [[ "$BREAK" == not-applied ]]; then cr_fact release-live; cr_finish; fi',
    'printf "%s\\n" "$sum" > "$led"',
    'cr_fact migration-applied',
    'if [[ "$BREAK" != not-serving ]]; then cr_fact release-live; fi',
    '[[ "$BREAK" == unpinned ]] || cr_proved "the database before the migration is pinned off the host at s3://footbag-${target}-db-snapshots/pre-migration/${base%.sql}/footbag-20260101T000000Z.db.gz, kept thirty days (the host half read it back)"',
    'cr_finish',
  ]);
  script('host-diagnostics.sh', [
    'n="$(cat "$STATE/reads" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$STATE/reads"',
    'sum=1; [[ "$BREAK" == rows-changed && "$n" -gt 0 ]] && sum=2',
    '[[ "$BREAK" == rows-changed-after-restore && "$n" -gt 1 ]] && sum=2',
    'shopt -s nullglob; for f in "$STATE"/matrix_*; do echo "LEDGER $(basename "$f")"; done',
    'echo "DIGEST members rows=3 sha256=$sum"; echo "DIGEST audit rows=9 sha256=1"',
  ]);
  script('production-live-marker.sh', ['echo "/footbag/production/app/production_live currently reads: $([[ "$BREAK" == live ]] && echo true || echo false)"']);
  script('restore-db.sh', ['[[ "$BREAK" == declined ]] && exit 1', 'rm -f "$STATE"/matrix_*']);
  writeFileSync(join(dir, 'aws'), [
    '#!/usr/bin/env bash',
    'case "$*" in',
    '  *pre-migration/*) printf "pre-migration/left/footbag-20260101T000000Z.db.gz\\n" ;;',
    '  *footbag-production-archive*) n="$(cat "$STATE/lists" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$STATE/lists"',
    '    printf "a.html\\t1\\n"; if ! [[ "$BREAK" == archive-changed && "$n" -gt 0 ]]; then printf "b.html\\t2\\n"; fi ;;',
    'esac', ''].join('\n'));
  chmodSync(join(dir, 'aws'), 0o755);
});
afterEach(() => removeScratch(dir));

/**
 * Staging takes the password on stdin. Production's is never filed, so a
 * production run is handed it the way a calling run hands it on (the marker and
 * a pipe), or, with `input` empty, has nothing and no terminal to type it at.
 */
function matrix(target: string, broken = '', input = `${PASSWORD}\n`) {
  const env: NodeJS.ProcessEnv = {
    ...process.env, ...awsIdentityStubEnv(dir),
    PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, HOME: dir,
    MIGRATION_MATRIX_SCRIPTS: scripts, MIGRATION_MATRIX_AWS_BIN: join(dir, 'aws'),
    CALLS: callLog, STATE: join(dir, 'state'), BREAK: broken,
  };
  delete env.FOOTBAG_CR_REPORT_TO;
  delete env.DEPLOY_TARGET;
  if (target === 'production') {
    // Taken away explicitly: the fixture lays the case's environment over the inherited one.
    const prodEnv = { ...env, FOOTBAG_CR_REPORT_TO: undefined, DEPLOY_TARGET: undefined };
    const r = input === ''
      ? detachedRun(['bash', SCRIPT, '--target', target], prodEnv)
      : handedOnRun(['bash', SCRIPT, '--target', target], input.replace(/\n$/, ''), prodEnv);
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }
  const r = spawnSync('bash', [SCRIPT, '--target', target], { encoding: 'utf8', input, env, ...SPAWN_GUARD });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
const calls = () => (existsSync(callLog) ? readFileSync(callLog, 'utf8').replace(/\n$/, '').split('\n').map((l) => l.split('\t')) : []);
const deploys = () => calls().filter(([c]) => /^deploy-migrate\.sh .*matrix_\d+_(additive|failing|orphan|rows)\.sql$/.test(c!) && /--target (staging|production) /.test(c!));

describe('on staging', () => {
  // Defect caught: a case dropped, or one whose outcome is claimed and never
  // read; a run that asks for a word nobody is there to type.
  it('runs every case to the end, unattended, the password reaching only the deploys', () => {
    const r = matrix('staging');
    expect(r.status, r.out).toBe(0);
    for (const proved of [
      'no migration named: refused', 'a missing file: refused', 'an unreadable file: refused', 'an empty file: refused',
      'a file managing its own transaction: refused', 'an illegal name: refused', 'no target: refused', 'an unknown target: refused',
      'an additive migration: applied', 'an additive migration: the preserved rows are unchanged',
      'the same file again: skipped', 'the same file, edited: refused',
      'a failing second statement: the database put back byte for byte', 'an orphan row: the database put back byte for byte',
      'a migration that writes rows: applied', 'the site serves after every case',
    ]) expect(r.out, proved).toContain(`  - ${proved}`);
    expect(deploys().map(([c]) => c!.match(/_([a-z]+)\.sql$/)![1])).toEqual(['additive', 'additive', 'additive', 'failing', 'orphan', 'rows']);
    for (const [call, line] of deploys()) {
      expect(call).toContain('--target staging --yes ');
      expect(line).toBe(PASSWORD);
    }
    for (const [call, line] of calls()) {
      expect(call).not.toContain(PASSWORD);
      if (!deploys().some(([c]) => c === call)) expect(line, call).toBe('');
    }
    // A numbered name would publish a rehearsal of a migration that does not exist.
    for (const [call] of deploys()) expect(call).not.toMatch(/\/\d{4}_/);
    // Defect caught: a staging child told a password is being handed on, which
    // would make it take staging's password as production's.
    for (const [call, , marker] of calls()) expect(marker, call).toBe('');
  });

  // Defect caught: a deploy that did the wrong thing, read as the case passing
  // from its exit status alone.
  it.each([
    ['unrefused', /no migration named: the run was not refused/],
    ['late-refusal', /no migration named: refused only after the host was reached/],
    ['not-applied', /an additive migration: the migration was not applied/],
    ['rows-changed', /an additive migration: the preserved rows changed: > DIGEST members rows=3 sha256=2/],
    ['edited-taken', /the same file, edited: it was not refused/],
    ['no-failure', /a failing second statement: the migration should have failed/],
    ['other-failure', /a failing second statement: the deploy failed, but not with the failure this case makes/],
    ['not-identical', /a failing second statement: the database was not proved byte-identical/],
    ['not-serving', /the site was not proved serving/],
  ])('fails when the deploy gets it wrong: %s', (broken, said) => {
    const r = matrix('staging', broken);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(said);
  });

  // Defect caught: a case that waits for a message the deploy no longer
  // prints, so it can only ever fail on the real host.
  it('expects the messages the deploy prints', () => {
    const half = readFileSync(join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const sender = readFileSync(join(REPO_ROOT, 'scripts/deploy-code.sh'), 'utf8');
    for (const said of ['restore_and_fail "the migration SQL failed"', 'restore_and_fail "the migration left foreign-key violations:',
      'ERROR: ${MIGRATION_NAME} was already applied to this database, but the file has']) expect(half, said).toContain(said);
    expect(sender).toContain('is pinned off the host at ${pinned_line#---FOOTBAG-MIGRATION--- PINNED }, kept thirty days');
  });
});

describe('on production', () => {
  // Defect caught: more typed words than the three promised, a flag that
  // skips one, or the throwaway table left behind after a run that reads done.
  it('makes three changes, none unattended, and leaves nothing behind', () => {
    const r = matrix('production');
    expect(r.status, r.out).toBe(0);
    const changes = calls().filter(([c]) => /^(deploy-migrate|restore-db)/.test(c!));
    expect(changes.map(([c]) => c!.replace(/\S*matrix_\d+_/g, ''))).toEqual([
      'deploy-migrate.sh --target production --migration failing.sql',
      'deploy-migrate.sh --target production --migration additive.sql',
      'restore-db.sh --target production --snapshot additive/footbag-20260101T000000Z.db.gz',
    ].map((c) => c));
    expect(changes[2]![0]).toContain('--snapshot pre-migration/matrix_');
    for (const [, line] of changes) expect(line).toBe(PASSWORD);
    expect(r.out).toContain(HANDED_ON_NOTE);
    // Defect caught: a production child, or a host read, handed nothing or
    // handed the password without the marker, so it asks at the terminal again
    // (or, on the reads, finds no password at all); or the password in argv.
    const hostReads = calls().filter(([c]) => /^host-diagnostics/.test(c!));
    expect(hostReads.length).toBeGreaterThan(0);
    for (const [call, line, marker] of [...changes, ...hostReads]) {
      expect(line, call).toBe(PASSWORD);
      expect(marker, call).toBe('1');
    }
    for (const [call] of calls()) expect(call).not.toContain(PASSWORD);
    for (const proved of ['a failing migration: the database put back byte for byte', 'an additive migration: one ledger row',
      "an additive migration: the archive's 2 objects are unchanged", 'the pinned snapshot restored: the throwaway migration is gone',
      'the pinned snapshot restored: the preserved rows are unchanged']) expect(r.out, proved).toContain(`  - ${proved}`);
    expect(r.out).not.toContain('may still hold the throwaway migration');
  });

  // Defect caught: throwaway migrations run on a production members are using.
  it('runs nothing on a live production', () => {
    const r = matrix('production', 'live');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/production is live/);
    expect(deploys()).toEqual([]);
  });

  // Defect caught: a run that failed after the throwaway table landed, ending
  // with no word of how to take it off again.
  it.each([
    ['declined', /the pinned snapshot was not restored/],
    ['rows-changed', /the preserved rows changed/],
    ['archive-changed', /the archive's objects changed/],
  ])('says how to remove the throwaway table when it stops before removing it: %s', (broken, said) => {
    const r = matrix('production', broken);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(said);
    expect(r.out).toMatch(/may still hold the throwaway migration matrix_\d+_additive\.sql/);
    expect(r.out).toMatch(/--target production --snapshot \\\n +pre-migration\/matrix_\d+_additive\/footbag-20260101T000000Z\.db\.gz/);
  });

  // Defect caught: a restore run to a snapshot the deploy never named.
  it('restores nothing when the deploy pinned no snapshot', () => {
    const r = matrix('production', 'unpinned');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/named no pinned snapshot/);
    expect(calls().some(([c]) => /^restore-db/.test(c!))).toBe(false);
  });

  // Defect caught: a restore that lost rows reported as the cases passing.
  it('fails when the restored rows differ', () => {
    const r = matrix('production', 'rows-changed-after-restore');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/the pinned snapshot restored: the preserved rows changed/);
  });

  // Defect caught: a second run pinning a snapshot that already holds the
  // first run's table, so restoring it can no longer remove it.
  it('refuses while an earlier run\'s throwaway migration is still there, naming the snapshot to restore', () => {
    writeFileSync(join(dir, 'state', 'matrix_20260101000000_additive.sql'), 'x\n');
    const r = matrix('production');
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/an earlier run left matrix_20260101000000_additive\.sql on production/);
    expect(r.out).toContain('pre-migration/left/footbag-20260101T000000Z.db.gz');
    expect(deploys()).toEqual([]);
  });
});

describe('what it refuses', () => {
  // Defect caught: a run aimed at whichever environment a default names, or
  // reaching a host with no password to give it.
  it.each([
    ['no target', '', `${PASSWORD}\n`],
    ['an unknown target', 'elsewhere', `${PASSWORD}\n`],
    ['no password', 'staging', ''],
    ['no production password, and no terminal to type it at', 'production', ''],
  ])('%s', (_, target, input) => {
    const r = matrix(target, '', input);
    expect(r.status).not.toBe(0);
    expect(calls()).toEqual([]);
  });
});
