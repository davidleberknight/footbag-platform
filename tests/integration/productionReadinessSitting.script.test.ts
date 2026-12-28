/**
 * scripts/production-readiness-sitting.sh: the first readiness pass for one
 * environment, run as one command that calls each step's own script in order,
 * asks the checks only a person can make, and records every step in the
 * cutover log.
 *
 * What carries the risk: a step run out of order or twice; a run that carries
 * on past a failure, a declined check or a blocked step; the host password
 * reaching a step that does not take it, or any argv; a log row that says a
 * step happened when it did not, or a log a run corrupts; a resume that redoes
 * a one-time act; and a derived value (the backup to restore, the time a drill
 * started) taken from the wrong place.
 *
 * Every child is a stand-in that records its arguments, whether its stdin was
 * a terminal and the first line it was given, and answers from a rule table.
 * Full runs go through a pseudo-terminal so the questions are asked at a real terminal
 * and answered from the test. Nothing reaches AWS or a host.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { spawnAtTerminal } from '../fixtures/ptySession';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { DAY_MS, dateOnly } from '../fixtures/clock';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';
import { PRODUCTION_PROMPT } from '../fixtures/productionPasswordHandoff';

const REPO_ROOT = process.cwd();
const SCRIPT = join(REPO_ROOT, 'scripts/production-readiness-sitting.sh');
const PASSWORD = 'fixture-sudo-password';
/** Every production pass after the first, as dry-run arguments. */
const LATER_PASSES = ['2', '3', '4', '5', '6'].map((n) => ['production', '--pass', n]);
const LOG_HEAD = '# Cutover log\n\n## 8. The 14-day close-watch\n\nNothing yet.\n';

let dir: string;
let root: string;
let logReal: string;
let stubLog: string;
let rulesFile: string;

/**
 * One rule per line, first match wins: a glob over "<path> <args>", the exit
 * codes to answer with on successive calls (the last repeating), stdout (with
 * per-call variants split on "~", the last repeating), a warning and a fact for
 * the child's closing report.
 */
interface Rule { match: string; codes?: number[]; stdout?: string; warn?: string; fact?: string }
const DEFAULT_RULES: Rule[] = [
  { match: 'scripts/admin-bootstrap-token.sh * status*', stdout: 'ABSENT: /footbag/x/admin_bootstrap_token does not exist.' },
  { match: 'scripts/host-diagnostics.sh * table-digests', stdout: 'DIGEST members rows=3 sha256=' + 'a'.repeat(64) },
  { match: 'scripts/deploy-migrate.sh *', fact: 'migration-applied' },
  // The marker line production-live-marker.sh prints before go-live.
  { match: 'scripts/production-live-marker.sh --status*', stdout: 'Marker /footbag/production/app/production_live currently reads: false' },
  // The status read's switch line, as arming.sh prints it for a dark switch.
  { match: 'scripts/arming.sh --target production --switch email --status*', stdout: 'SSM  (/footbag/production/app/email_send_armed): dark' },
  // The two protections as arming.sh reads them back once armed.
  {
    match: 'scripts/arming.sh --target production --switch url_screening --status*',
    stdout: 'tfvars (x.tfvars): url_screening_armed = armed\\nSSM  (/footbag/production/app/url_screening_armed): armed',
  },
  {
    match: 'scripts/arming.sh --target production --switch reachability --status*',
    stdout: 'tfvars (x.tfvars): reachability_armed = armed\\nSSM  (/footbag/production/app/reachability_armed): armed',
  },
  // The URL-screening key's status line for one environment holding a key, as
  // provision-url-screening-key.sh prints it.
  {
    match: 'scripts/provision-url-screening-key.sh --target * status*',
    stdout: '== URL screening key and switch ==\\n\\n  x\\n    key:      set (39 characters); value not shown\\n    switch:   url_screening_armed = armed',
  },
  // The archive cookie values as verify-host-env.sh passes them once published.
  {
    match: 'scripts/verify-host-env.sh --target production',
    stdout: [
      '  PASS  published at /footbag/production/app/archive_cookie_domain: ARCHIVE_COOKIE_DOMAIN=.footbag.org',
      '  PASS  published at /footbag/production/app/archive_key_pair_id: ARCHIVE_KEY_PAIR_ID=K2ABCDEFGHIJ',
      '  PASS  archive cookie signer matches committed host config: ARCHIVE_COOKIE_SIGNER=ssm',
    ].join('\\n'),
  },
  // arming.sh reads the parameter store only when given --profile; without one
  // it prints the switch line as not read, which no armed or dark proof matches.
  {
    match: 'scripts/arming.sh --target staging --status',
    stdout: 'tfvars (x.tfvars): payments_armed = armed\\nSSM  (/footbag/staging/app/payments_armed): (no --profile; not read)',
  },
  // Without --profile, arming.sh cannot check the Stripe credentials itself and
  // asks for a typed attestation instead; nothing answers it here, so it aborts.
  { match: 'scripts/arming.sh --target staging --state dark', codes: [1], stdout: 'Aborted: nothing has been changed.' },
  { match: 'scripts/arming.sh --target staging --state armed', codes: [1], stdout: 'Aborted: nothing has been changed.' },
  // Staging's payments switch, read as arming.sh prints it: as seeded, then
  // after s08b turns it dark, then after s08d arms it again.
  {
    match: 'scripts/arming.sh --target staging --status --profile footbag-operator',
    stdout: [
      'tfvars (x.tfvars): payments_armed = armed\\nSSM  (/footbag/staging/app/payments_armed): armed',
      'tfvars (x.tfvars): payments_armed = dark\\nSSM  (/footbag/staging/app/payments_armed): dark',
      'tfvars (x.tfvars): payments_armed = armed\\nSSM  (/footbag/staging/app/payments_armed): armed',
    ].join('~'),
  },
  // The restore drill's verdict block, as restore-db prints it for a snapshot
  // holding members and audit history.
  {
    match: 'scripts/restore-db.sh * --drill*',
    stdout: '  RESTORE DRILL PASSED on host\\n  Members:       12\\n  Payments:      0\\n  Newest audit:  2026-11-24T10:00:00.000Z',
  },
  // The denial check's stdout line when every refusal rests on an explicit deny.
  { match: 'scripts/verify-dev-tester-role-denials.sh *', stdout: 'No findings.' },
];

const STUB = `#!/usr/bin/env bash
rel="\${0#"$SITTING_ROOT"/}"
call="$rel $*"
tty=0; [ -t 0 ] && tty=1
line=""
if [ "$tty" = 0 ]; then IFS= read -r line || line=""; fi
printf '%s\\t%s\\t%s\\t%s\\n' "$call" "$tty" "$line" "\${FOOTBAG_HOST_PASSWORD_HANDOFF:-}" >> "$STUB_LOG"
code=0; out=""; warn=""; fact=""; n=0
while IFS='|' read -r pat codes o w f; do
  n=$((n + 1))
  [[ "$call" == $pat ]] || continue
  idx="$(cat "$STUB_STATE/$n" 2>/dev/null || echo 0)"
  IFS=, read -r -a cs <<<"$codes"
  code="\${cs[$idx]:-\${cs[-1]}}"
  echo $((idx + 1)) > "$STUB_STATE/$n"
  IFS='~' read -r -a os <<<"$o"
  out=""; if (( \${#os[@]} )); then out="\${os[$idx]:-\${os[-1]}}"; fi
  warn="$w"; fact="$f"
  break
done < "$STUB_RULES"
[ -n "$out" ] && printf '%b\\n' "$out"
if [ -n "$warn$fact" ]; then
  source "$REPORT_LIB"
  [ -n "$warn" ] && cr_warn "$warn"
  [ -n "$fact" ] && cr_fact "$fact"
  [ "$code" = 0 ] && cr_finish
fi
exit "$code"
`;

function writeRules(rules: Rule[]): void {
  // New rules start counting their calls afresh.
  rmSync(join(dir, 'state'), { recursive: true, force: true });
  mkdirSync(join(dir, 'state'));
  const lines = [...rules, ...DEFAULT_RULES, { match: '*' }].map((r) =>
    // "|", not a tab: read collapses runs of tabs, which would shift empty fields.
    [r.match, (r.codes ?? [0]).join(','), r.stdout ?? '', r.warn ?? '', r.fact ?? ''].join('|'));
  writeFileSync(rulesFile, lines.join('\n') + '\n');
}

/** Every child path the dry run lists, each a stand-in in the stub tree. */
function stageTree(): void {
  for (const args of [['staging'], ['production'], ...LATER_PASSES]) {
    const r = spawnSync('bash', [SCRIPT, '--target', ...args, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.status, r.stderr).toBe(0);
    for (const m of r.stdout.matchAll(/(?:^|\] |\s)((?:scripts|legacy_data)\/\S+\.sh|deploy_to_aws\.sh|run_all_tests\.sh)/gm)) {
      const path = join(root, m[1]);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, STUB);
      chmodSync(path, 0o755);
    }
  }
  writeFileSync(join(root, 'npm'), STUB);
  chmodSync(join(root, 'npm'), 0o755);
  // Read by the run itself, not listed as a step: the alarm-mail status.
  const status = join(root, 'scripts', 'reconfirm-alarm-subscriptions.sh');
  writeFileSync(status, STUB);
  chmodSync(status, 0o755);
}

/** The aws stand-in: the routine backups, one modified `offsetSecs` from now. */
function awsStub(offsetSecs: number): string {
  const path = join(dir, `aws-s3-${offsetSecs}`);
  writeFileSync(path, [
    '#!/usr/bin/env bash',
    `echo "aws $*" >> ${JSON.stringify(stubLog)}`,
    'old="$(date -u -d "-3 days" +%Y-%m-%dT%H:%M:%S+00:00)"',
    `new="$(date -u -d "${offsetSecs >= 0 ? '+' : ''}${offsetSecs} seconds" +%Y-%m-%dT%H:%M:%S+00:00)"`,
    'printf "%s\\troutine/2026/11/07/footbag-20261107T000000Z.db.gz\\n" "$old"',
    'printf "%s\\troutine/2026/11/10/footbag-20261110T120000Z.db.gz\\n" "$new"',
    'printf "%s\\troutine/2026/11/10/not-a-backup.txt\\n" "$new"',
  ].join('\n') + '\n');
  chmodSync(path, 0o755);
  return path;
}

/**
 * Moves the run's clock back to the last time it was `time` UTC, and returns
 * that moment: a date(1) on its PATH that answers for then and runs on from it.
 * Only a call that names no time of its own is moved.
 */
function pinClock(time: string): number {
  const now = Date.now();
  let pinned = Date.parse(`${dateOnly(now)}T${time}:00Z`);
  if (pinned > now) pinned -= DAY_MS;
  const real = spawnSync('bash', ['-c', 'command -v date'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.trim();
  writeFileSync(join(dir, 'bin', 'date'), [
    '#!/usr/bin/env bash',
    `for a in "$@"; do [[ "$a" == -d* || "$a" == --date* ]] && exec ${real} "$@"; done`,
    `exec ${real} -d "@$(( $(${real} +%s) - ${Math.round((now - pinned) / 1000)} ))" "$@"`,
    '',
  ].join('\n'));
  chmodSync(join(dir, 'bin', 'date'), 0o755);
  return pinned;
}

/** Makes the deploy-migrate stand-in keep each migration it is given; returns a reader of them, in call order. */
function keepMigrations(): () => string[] {
  const kept = join(dir, 'migrations');
  mkdirSync(kept, { recursive: true });
  const stub = join(root, 'scripts', 'deploy-migrate.sh');
  writeFileSync(stub, `#!/usr/bin/env bash\ncp "$4" ${JSON.stringify(kept)}/"$(ls ${JSON.stringify(kept)} | wc -l)"\n${readFileSync(stub, 'utf-8').replace(/^#!.*\n/, '')}`);
  return () => readdirSync(kept).sort((a, b) => Number(a) - Number(b)).map((f) => readFileSync(join(kept, f), 'utf-8'));
}

/** The tables left after running `sql` on a database holding `tables`. */
async function tablesAfter(tables: string[], sql: string): Promise<string[]> {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  for (const t of tables) db.exec(`CREATE TABLE ${t} (id INTEGER PRIMARY KEY)`);
  db.exec(sql);
  const left = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
  db.close();
  return left.map((r) => r.name);
}

beforeEach(() => {
  dir = createScratchDir('readiness-sitting');
  root = join(dir, 'root');
  stubLog = join(dir, 'calls.tsv');
  rulesFile = join(dir, 'rules.tsv');
  mkdirSync(join(root, 'footbag_private_repo', 'cutover'), { recursive: true });
  logReal = join(dir, 'real-cutover-log.md');
  writeFileSync(logReal, LOG_HEAD);
  symlinkSync(logReal, join(root, 'footbag_private_repo', 'cutover', 'CUTOVER_LOG.md'));
  // The private checkout is a git repository, whose uncommitted files the run lists at its end.
  spawnSync('git', ['init', '-q', join(root, 'footbag_private_repo')], SPAWN_GUARD);
  // The alias tells the credential rule which account the host password is for.
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'ssh'), '#!/usr/bin/env bash\nprintf "hostname 192.0.2.10\\nuser footbag\\n"\n');
  chmodSync(join(dir, 'bin', 'ssh'), 0o755);
  // Staging's credential file only: production's password is typed at the
  // terminal, never filed.
  mkdirSync(join(dir, 'home', 'AWS'), { recursive: true });
  writeFileSync(join(dir, 'home', 'AWS', 'AWS_OPERATOR.txt'), `${PASSWORD}\n`, { mode: 0o600 });
  writeRules([]);
  stageTree();
  // The tree the steps run from is a committed checkout, as the real one is;
  // the private checkout inside it is ignored there, as it is in the real one.
  writeFileSync(join(root, '.gitignore'), 'footbag_private_repo/\n');
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'stand-in tree');
});

function git(...args: string[]): string {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf-8', ...SPAWN_GUARD });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}
afterEach(() => removeScratch(dir));

/** Appends a line to a committed file in the stand-in tree, and commits it. */
function append(rel: string, message: string): void {
  const path = join(root, rel);
  writeFileSync(path, `${readFileSync(path, 'utf-8')}# changed\n`);
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', message);
}

function env(extra: Record<string, string> = {}, arn?: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...awsIdentityStubEnv(dir, arn ? { arn } : {}),
    PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
    HOME: join(dir, 'home'),
    SITTING_ROOT: root,
    SITTING_NPM_BIN: join(root, 'npm'),
    SITTING_AWS_BIN: awsStub(120),
    SITTING_POLL_SECS: '0',
    STUB_LOG: stubLog,
    STUB_RULES: rulesFile,
    STUB_STATE: join(dir, 'state'),
    REPORT_LIB: join(REPO_ROOT, 'scripts/lib/closing-report.sh'),
    ...extra,
  };
}

/**
 * At a terminal, answering each question in turn. Staging takes its credential
 * file on stdin unless `stdin` says otherwise. Production's password is never
 * filed: the run asks for it first, at the terminal, and PASSWORD is typed
 * there before the answers, unless `stdin` says otherwise.
 */
function sit(args: string[], answers: string[] = [], o: { stdin?: string; env?: Record<string, string>; arn?: string; wrap?: string; typeAhead?: string; script?: string } = {}) {
  const target = args[args.indexOf('--target') + 1];
  const production = target === 'production' && !args.includes('--dry-run');
  const cred = join(dir, 'home', 'AWS', 'AWS_OPERATOR.txt');
  const redirect = o.stdin ?? (production ? '' : `< ${JSON.stringify(cred)}`);
  const typed = production && o.stdin === undefined ? [PASSWORD, ...answers] : answers;
  const inner = `${o.wrap ?? ''} bash ${JSON.stringify(o.script ?? SCRIPT)} ${args.join(' ')} ${redirect}; echo "EXIT=$?"`;
  const r = spawnAtTerminal(inner, {
    typed: typed.map((a) => `${a}\n`).join(''),
    typeAhead: o.typeAhead,
    env: { ...process.env, ...env(o.env, o.arn) },
  });
  const out = r.stdout ?? '';
  const m = out.match(/EXIT=(\d+)/);
  return { status: m ? Number(m[1]) : -1, out };
}

/** `marker` is the handoff marker the step was run with: '1' for production's own password, '' otherwise. */
interface Call { call: string; tty: boolean; line: string; marker: string }
function calls(): Call[] {
  if (!existsSync(stubLog)) return [];
  return readFileSync(stubLog, 'utf-8').split('\n').filter(Boolean).filter((l) => !l.startsWith('aws ')).map((l) => {
    const [call, tty, line, marker] = l.split('\t');
    return { call, tty: tty === '1', line: line ?? '', marker: marker ?? '' };
  });
}
const firstCall = (re: RegExp) => calls().findIndex((c) => re.test(c.call));
/** The steps' own calls, without the once-per-run alarm-mail status read. */
const stepCalls = () => calls().filter((c) => !/^scripts\/reconfirm-alarm-subscriptions\.sh --target \S+ --status$/.test(c.call));
const log = () => readFileSync(logReal, 'utf-8');
const rows = () => log().split('\n').filter((l) => /^\| \d{4}-/.test(l)).map((l) => l.split(' | ').map((c) => c.replace(/^\| | \|$/g, '')));
const YES = (n: number) => Array.from({ length: n }, () => 'yes');

describe('the dry run', () => {
  // Defect caught: a listing that runs, reads the credential, or writes a row,
  // so a look at the plan does part of it.
  it('lists the steps and runs, reads and writes nothing', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], {
      encoding: 'utf-8', input: `${PASSWORD}\n`, env: { ...process.env, ...env() }, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/p08f +read +\[password on stdin\] scripts\/host-diagnostics\.sh --target production ses-bounces --since \{SINCE<p08e\}/);
    expect(r.stdout).toMatch(/p91a +once +\[password on stdin\] scripts\/copy-production-db\.sh --target production --to-staging/);
    expect(r.stdout).not.toContain(PASSWORD);
    expect(calls()).toEqual([]);
    expect(log()).toBe(LOG_HEAD);
  });
});

describe('the Stripe test-mode exercise on production', () => {
  // Defect caught: the exercise held as one blocked row, so the sitting names
  // nothing to run; or a step given the wrong stdin, so the test-clock link (which
  // takes the host password) refuses mid-sitting, or a key-reading script is fed
  // the password where it expects the terminal.
  it('runs as steps before the video walk, each script given the stdin it takes', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], {
      encoding: 'utf-8', env: { ...process.env, ...env() }, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split('\n');
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    const videoWalk = at(/^\s+p92 /);
    expect(videoWalk).toBeGreaterThan(-1);
    for (const script of ['link-stripe-test-clock.sh', 'activate-payments.sh --target production --profile footbag-operator --deactivate']) {
      const steps = lines.map((l, i) => ({ l, i }))
        .filter(({ l }) => l.includes(script) && /^\s+p2[12]\S*\s+(once|read|idem)\s/.test(l));
      expect(steps.length, script).toBeGreaterThan(0);
      for (const { l, i } of steps) {
        expect(i, l).toBeLessThan(videoWalk);
        expect(l, l).toContain('[password on stdin]');
      }
    }
    for (const script of [
      'capture-stripe-golden-payloads.sh',
      'create-stripe-endpoint.sh --target production --mode test',
      // Reads its key and its APPLY at the terminal and takes nothing on stdin.
      'rehearse-stripe-dunning.sh --target production --apply',
    ]) {
      const steps = lines.map((l, i) => ({ l, i }))
        .filter(({ l }) => l.includes(script) && /^\s+p2[12]\S*\s+(once|read|idem)\s/.test(l));
      expect(steps.length, script).toBeGreaterThan(0);
      for (const { l, i } of steps) {
        expect(i, l).toBeLessThan(videoWalk);
        expect(l, l).not.toContain('[password on stdin]');
      }
    }
    // Defect caught: the capture writing a tracked file while the stage still
    // has a deploy to make, which refuses uncommitted work and leaves payments
    // half switched off.
    expect(at(/^\s+p22a /)).toBeGreaterThan(at(/^\s+p22f /));
    // The capture lists the events since the exercise's first flow began.
    expect(r.stdout).toMatch(/capture-stripe-golden-payloads\.sh --target production --list --since \{SINCE<p21f\}/);
  });
});

describe('the production alarm proofs', () => {
  // Defect caught: an alarm the proof table says a step proves that the step
  // never raises or reads, so the operator walks away believing an alarm's mail
  // was proved when it was not; or a step raising an alarm no table row
  // accounts for, so the table and the sitting drift apart unseen.
  it('raises and reads every alarm the proof table assigns to a step, and no other', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], {
      encoding: 'utf-8', env: { ...process.env, ...env() }, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    const step = new Map<string, string>();
    for (const m of r.stdout.matchAll(/^ {2}(p\S+) +\S+ +(.*)$/gm)) step.set(m[1], m[2]);
    const table = readFileSync(join(REPO_ROOT, 'scripts/lib/alarm-proofs.tsv'), 'utf-8')
      .split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((l) => l.split('\t'));
    const flag = (cmd: string, single: string, prefix: string) => {
      const out = new Set<string>();
      for (const m of cmd.matchAll(new RegExp(`--(${single}|${prefix}) (\\S+)`, 'g'))) {
        out.add(m[1] === prefix ? `${m[2]}*` : m[2]);
      }
      return out;
    };
    const claimed = new Map<string, Set<string>>();
    for (const [name, region, , steps] of table) {
      // An alarm absent before the zone move cites no pass-1 step.
      for (const id of steps.split(' ').filter((s) => s !== '-')) {
        expect(step.has(id), `${name} names step ${id}, which production does not run`).toBe(true);
        const cmd = step.get(id)!;
        if (!/send-test-alarm\.sh|verify-alarm-mail\.sh/.test(cmd)) continue;
        const raising = cmd.includes('send-test-alarm.sh');
        const key = raising || region === 'us-east-1' ? name : name.endsWith('*') ? name : `${name}@${region}`;
        if (!claimed.has(id)) claimed.set(id, new Set());
        claimed.get(id)!.add(key);
      }
    }
    for (const id of ['p94b', 'p94d', 'p94g', 'p94h', 'p94i']) {
      const cmd = step.get(id)!;
      const named = cmd.includes('send-test-alarm.sh') ? flag(cmd, 'alarm', 'alarm-prefix') : flag(cmd, 'cycle', 'cycle-prefix');
      const rowsFor = [...(claimed.get(id) ?? [])];
      // A step may name a family by its prefix, covering several table rows.
      const covers = (n: string, row: string) => n === row
        || (n.endsWith('*') && !row.includes('@') && row.startsWith(n.slice(0, -1)));
      expect(rowsFor.filter((row) => ![...named].some((n) => covers(n, row))), `${id} proves none of these`).toEqual([]);
      expect([...named].filter((n) => !rowsFor.some((row) => covers(n, row))), `${id} names these, which no row gives it`).toEqual([]);
    }
    // The us-west-2 raise is made in that region, and the mail read finds it there.
    expect(step.get('p94h')).toContain('--region us-west-2');
  });

  // Defect caught: the sitting still names an alarm that does not exist, so the
  // pass waits on a proof nobody can make.
  it('names no checkpoint alarm', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], {
      encoding: 'utf-8', env: { ...process.env, ...env() }, ...SPAWN_GUARD,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/checkpoint/i);
    expect(r.stdout).toMatch(/^ {2}p94j +read +scripts\/verify-alarm-inventory\.sh --target production/m);
  });
});

describe('a full staging run', () => {
  // Defect caught: steps run out of the order their dependencies need, run
  // twice, or a step skipped silently.
  it('runs every step once, in order, to the end', () => {
    // Well clear of 14:00Z, before which the snapshot read is due within the hour.
    pinClock('16:00');
    const r = sit(['--target', 'staging'], YES(7));
    // The fresh instance's first snapshot is due a day after the replacement
    // this run made, so the run defers that one read and ends pending on it.
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/VERDICT: PENDING: deferred s13c +\(exit 3\)/);
    const ids = rows().map((c) => c[3]);
    const dryIds = [...spawnSync('bash', [SCRIPT, '--target', 'staging', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD })
      .stdout.matchAll(/^ {2}(s\d+[a-z]?\d*) /gm)].map((m) => m[1]);
    expect(ids).toEqual(dryIds);
    expect(new Set(ids).size).toBe(ids.length);
    // The orders a person would otherwise have to hold in their head.
    const digest = (n: number) => calls().map((c, i) => [c, i] as const).filter(([c]) => /table-digests/.test(c.call))[n][1];
    expect(digest(0)).toBeLessThan(firstCall(/deploy-migrate\.sh/));
    expect(firstCall(/deploy-migrate\.sh/)).toBeLessThan(digest(1));
    expect(firstCall(/--state dark/)).toBeLessThan(firstCall(/--state armed/));
    // Staging always has administrators, and the first-admin claim grants only
    // while none exists, so staging provisions no claim token it could never
    // use, and removes any one left there, proving it gone.
    expect(firstCall(/admin-bootstrap-token\.sh .*provision/)).toBe(-1);
    expect(firstCall(/admin-bootstrap-token\.sh --target staging cleanup/)).toBeGreaterThan(-1);
    expect(firstCall(/admin-bootstrap-token\.sh --target staging cleanup/)).toBeLessThan(firstCall(/admin-bootstrap-token\.sh --target staging status/));
  });

  // Defect caught: the password reaching a step that reads its stdin as an
  // answer or a link, or missing from one that needs it, or put in argv.
  it('gives the password on stdin to exactly the steps that take it', () => {
    pinClock('16:00');
    sit(['--target', 'staging'], YES(7));
    // Every form of bootstrap-host takes the password, the replacement included:
    // it reads the host's AWS access keys off the old instance to carry them over.
    const takesIt = /^scripts\/(bootstrap-host\.sh --target staging( --status| --restore-database| --replace-instance)?$|(deploy-migrate|install-backup-timer|restore-db|restore-host|incident-drill|verify-prelive-probes|step-amazon-linux|harden-sshd|verify-host-env|reclaim-host-disk|resync-host-clock|payments-pause|outbound-mail-pause|bulk-send-pause)\.sh )/;
    expect(calls().some((c) => /^scripts\/restore-host\.sh --target staging --delete-old$/.test(c.call))).toBe(true);
    expect(calls().length).toBeGreaterThan(10);
    // The drill stops and restarts the host, so it needs the password; a table
    // that dropped it, or ran it as an ask, would leave the drill unwalked.
    expect(calls().some((c) => /^scripts\/incident-drill\.sh --target staging$/.test(c.call) && c.line === PASSWORD)).toBe(true);
    for (const c of calls()) {
      expect(c.call, c.call).not.toContain(PASSWORD);
      if (takesIt.test(c.call)) {
        expect(c.line, c.call).toBe(PASSWORD);
      } else {
        expect(c.tty, c.call).toBe(true);
      }
    }
  });
});

describe('the host rebuild drills', () => {
  const at = (re: RegExp) => stepCalls().findIndex((c) => re.test(c.call));

  // Defect caught: the drills handed to the operator as a list of commands, or
  // run in an order that deletes the old host before the restored one has
  // proved itself, deploys before the restore, or bootstraps before the
  // replacement exists; or the restore run without the host password it needs.
  it('runs the staging snapshot restore, then the fresh instance, in order, each script given the stdin it takes', () => {
    const r = sit(['--target', 'staging', '--from-step', 's11a', '--to-step', 's13b'], YES(3));
    expect(r.status, r.out).toBe(0);
    const restore = at(/^scripts\/restore-host\.sh --target staging$/);
    const drills = stepCalls().map((c, i) => [c, i] as const).filter(([c]) => /^scripts\/restore-db\.sh --target staging --drill$/.test(c.call)).map(([, i]) => i);
    const deleteOlds = stepCalls().map((c, i) => [c, i] as const).filter(([c]) => /^scripts\/restore-host\.sh --target staging --delete-old$/.test(c.call)).map(([, i]) => i);
    const deleteOld = deleteOlds[0];
    const rollback = at(/^scripts\/rehearse-code-rollback\.sh --target staging$/);
    const replace = at(/^scripts\/bootstrap-host\.sh --target staging --replace-instance$/);
    const bootstrap = at(/^scripts\/bootstrap-host\.sh --target staging --restore-database$/);
    const deploys = stepCalls().map((c, i) => [c, i] as const).filter(([c]) => /^deploy_to_aws\.sh --target staging$/.test(c.call)).map(([, i]) => i);
    expect(restore).toBeGreaterThan(-1);
    // One deploy, after the restore; the fresh instance's deploy is the
    // bootstrap's own, so another there would only redeploy what it shipped.
    expect(deploys).toHaveLength(1);
    expect(restore).toBeLessThan(deploys[0]);
    expect(deploys[0]).toBeLessThan(drills[0]);
    expect(drills[0]).toBeLessThan(deleteOld);
    expect(deleteOld).toBeLessThan(replace);
    expect(replace).toBeLessThan(bootstrap);
    // The fresh instance's restored database is drilled too.
    expect(drills).toHaveLength(2);
    expect(bootstrap).toBeLessThan(drills[1]);
    expect(stepCalls()[restore].line).toBe(PASSWORD);
    expect(stepCalls()[deleteOld].line).toBe(PASSWORD);
    expect(stepCalls()[bootstrap].line).toBe(PASSWORD);
    expect(stepCalls()[replace].line).toBe(PASSWORD);
    // The code rollback is rehearsed last, on the host that stays.
    expect(deleteOlds).toHaveLength(1);
    expect(drills[1]).toBeLessThan(rollback);
    // Then the retention read and both buckets' restore drills.
    for (const re of [/^scripts\/apply-snapshot-retention\.sh --target staging --verify/, /^scripts\/restore-bucket\.sh --target staging --bucket media --drill$/, /^scripts\/restore-bucket\.sh --target staging --bucket archive --drill$/]) {
      expect(at(re), String(re)).toBeGreaterThan(drills[1]);
    }
  });

  // Defect caught: a host rebuild, restore or fresh-instance bootstrap started
  // over a critical alarm, or refused on a host just built, whose CPU burst
  // allowance is always spent; or a critical alarm left firing after one, with
  // the run carrying on regardless.
  it('reads the host\'s health before and the alarms after each heavy step', () => {
    const r = sit(['--target', 'staging', '--from-step', 's11a', '--to-step', 's13b'], YES(3));
    expect(r.status, r.out).toBe(0);
    // Each heavy step, then the next step's command: the alarm read comes
    // after the step (and its proof read) and before the next step runs.
    // The fresh instance's bootstrap (s11k) lets through the backup alarms its
    // missing database raises, and waits for them to clear after it; the
    // snapshot restore (s11c) has a database, so its backup alarms still stop
    // it, and it waits the usual ten minutes.
    const pairs: [RegExp, RegExp, string, string][] = [
      [/^scripts\/restore-host\.sh --target staging$/, /^deploy_to_aws\.sh --target staging$/,
        'scripts/check-env-health.sh --target staging --allow-site-down --alarms-only --report-burst --wait-minutes 15',
        'scripts/check-env-health.sh --target staging --alarms-only --report-burst --wait-minutes 10'],
      [/^scripts\/bootstrap-host\.sh --target staging --restore-database$/, /^scripts\/verify-alarm-mail\.sh .*--cycle footbag-staging-db-backup-stale$/,
        'scripts/check-env-health.sh --target staging --allow-site-down --fresh-instance --alarms-only --report-burst --wait-minutes 15',
        'scripts/check-env-health.sh --target staging --alarms-only --report-burst --wait-minutes 25'],
    ];
    const all = stepCalls().map((c) => c.call);
    for (const [heavy, next, before, afterRead] of pairs) {
      const step = at(heavy);
      expect(step, String(heavy)).toBeGreaterThan(1);
      const following = all.findIndex((c, k) => k > step && next.test(c));
      // Health read, then the mute of the step's expected alarms, then the step.
      expect(all.slice(step - 2, step)).toEqual([
        before,
        'scripts/mute-expected-alarms.sh --target staging --minutes 240',
      ]);
      // After it: the alarm read, then the mute lifted, before the next step.
      // The lift waits for the muted alarms to read OK: the read before it
      // waits only for critical ones, and lifting a mute while a muted alarm
      // still reads ALARM mails that alarm after all.
      const after = all.indexOf(afterRead, step);
      const unmute = all.indexOf('scripts/mute-expected-alarms.sh --target staging --clear --wait-minutes 15', step);
      expect(after, `alarm read after ${heavy}`).toBeGreaterThan(step);
      expect(unmute).toBeGreaterThan(after);
      expect(following, `next step after ${heavy}`).toBeGreaterThan(unmute);
    }
    // A light step gets no health read of its own.
    const replace = at(/^scripts\/bootstrap-host\.sh --target staging --replace-instance$/);
    expect(stepCalls()[replace - 1].call).not.toMatch(/check-env-health/);
  });

  it('does not start a heavy step on an unfit host, and resumes at that step within the same stretch', () => {
    writeRules([{ match: 'scripts/check-env-health.sh --target staging --allow-site-down*', codes: [1] }]);
    const r = sit(['--target', 'staging', '--from-step', 's11k', '--to-step', 's13b']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s11k/);
    expect(at(/^scripts\/bootstrap-host\.sh --target staging --restore-database$/)).toBe(-1);
    // Nothing was muted for a step that never started.
    expect(at(/^scripts\/mute-expected-alarms\.sh/)).toBe(-1);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['s11k', 'scripts/check-env-health.sh --target staging --allow-site-down --fresh-instance --alarms-only --report-burst --wait-minutes 15', 'failed (health)']);
    // The resume a stop prints keeps the stretch's end, so it does not run on
    // past the drills into the steps after them.
    expect(r.out).toMatch(/--from-step s11k --to-step s13b/);
  });

  it('records a heavy step done but stops before the next one while a critical alarm stays in ALARM', () => {
    writeRules([{ match: 'scripts/check-env-health.sh --target staging --alarms-only*', codes: [1] }]);
    const r = sit(['--target', 'staging', '--from-step', 's11k', '--to-step', 's13b']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s11k1/);
    expect(rows().some((row) => row[3] === 's11k' && row[5] === 'ok')).toBe(true);
    expect(at(/^scripts\/verify-account-baseline\.sh/)).toBe(-1);
    // The mute is lifted even though the run stops, once the muted alarms
    // have had their wait.
    expect(at(/^scripts\/mute-expected-alarms\.sh --target staging --clear --wait-minutes 15$/)).toBeGreaterThan(-1);
  });

  // Defect caught: a finished rebuild stopped as a failure because its proof
  // was read once, seconds after the reboot, before the host's next backup had
  // landed; the operator then repeats an hour of work already done.
  it('reads a heavy step\'s proof again when the host is not settled yet, without running the step twice', () => {
    writeRules([{ match: 'scripts/bootstrap-host.sh --target staging --status', codes: [1, 1, 0] }]);
    const r = sit(['--target', 'staging', '--from-step', 's11k', '--to-step', 's11k']);
    expect(r.status, r.out).toBe(0);
    const ran = stepCalls().map((c) => c.call);
    expect(ran.filter((c) => c === 'scripts/bootstrap-host.sh --target staging --status')).toHaveLength(3);
    expect(ran.filter((c) => c === 'scripts/bootstrap-host.sh --target staging --restore-database')).toHaveLength(1);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['s11k', 'scripts/bootstrap-host.sh --target staging --restore-database', 'ok']);
  });

  // Defect caught: a proof that never passes waited on for ever, or stopped on
  // with its own output thrown away, so nobody can tell what is unfinished.
  it('stops on a proof that never passes, showing what the proof said', () => {
    writeRules([{
      match: 'scripts/bootstrap-host.sh --target staging --status', codes: [1],
      stdout: 'PENDING  Backup timer', warn: 'the proof found the backup late',
    }]);
    const r = sit(['--target', 'staging', '--from-step', 's11k', '--to-step', 's11k1']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s11k /);
    expect(r.out).toMatch(/PENDING {2}Backup timer/);
    // Its own warning reaches the closing report, not only the stream.
    expect(r.out).toMatch(/Warnings \(\d+\):[\s\S]*the proof found the backup late/);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['s11k', 'scripts/bootstrap-host.sh --target staging --restore-database', 'failed (proof)']);
    expect(at(/^scripts\/verify-alarm-mail\.sh/)).toBe(-1);
  });

  it('lifts the mute when the heavy step itself fails', () => {
    // Defect caught: a failed rebuild leaving its alarms muted, so the
    // operator investigating it is not told when they fire.
    writeRules([{ match: 'scripts/bootstrap-host.sh --target staging --restore-database', codes: [1] }]);
    const r = sit(['--target', 'staging', '--from-step', 's11k', '--to-step', 's13b']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s11k/);
    // Lifted at once: a run that stops does not wait on alarms to clear.
    const muted = at(/^scripts\/mute-expected-alarms\.sh --target staging --minutes 240$/);
    const lifted = at(/^scripts\/mute-expected-alarms\.sh --target staging --clear$/);
    expect(muted).toBeGreaterThan(-1);
    expect(lifted).toBeGreaterThan(muted);
  });

  it('ends in error, naming the unmute, when lifting the mute fails', () => {
    // Defect caught: a failed unmute reported as a warning on a run that
    // otherwise closes clean, so the expected alarms stay muted for the rest
    // of the window and a real fault in it pages nobody.
    writeRules([{ match: 'scripts/mute-expected-alarms.sh --target staging --clear*', codes: [1] }]);
    const r = sit(['--target', 'staging', '--from-step', 's11k', '--to-step', 's11k']);
    expect(at(/^scripts\/mute-expected-alarms\.sh --target staging --clear --wait-minutes 15$/)).toBeGreaterThan(-1);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/Errors \(\d+\):[\s\S]*mute-expected-alarms\.sh --target staging --clear --wait-minutes 15 exited 1/);
  });

  it('carries on unmuted, with a warning, when the mute script fails', () => {
    // Defect caught: a heavy step blocked by its own mute. Only the mute
    // fails here; a failed unmute is an error, its own case above.
    writeRules([{ match: 'scripts/mute-expected-alarms.sh --target staging --minutes *', codes: [2] }]);
    const r = sit(['--target', 'staging', '--from-step', 's11k', '--to-step', 's11k']);
    expect(r.status, r.out).toBe(0);
    expect(at(/^scripts\/bootstrap-host\.sh --target staging --restore-database$/)).toBeGreaterThan(-1);
    expect(r.out).toMatch(/mute-expected-alarms\.sh --target staging --minutes 240 exited 2/);
  });

  // Defect caught: the production drills replacing a live production's
  // serving host, or starting on a tree with changes still to apply.
  it('stops before any production drill when production is live', () => {
    writeRules([{ match: 'scripts/production-live-marker.sh --status*', stdout: 'Marker /footbag/production/app/production_live currently reads: true' }]);
    const r = sit(['--target', 'production', '--from-step', 'p90a', '--to-step', 'p90s'], YES(2));
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT p90a/);
    expect(at(/restore-host\.sh|bootstrap-host\.sh --target production --replace-instance/)).toBe(-1);
  });

  // Defect caught: a resume at the host restore or the fresh-instance rebuild
  // replaces a production that went live since, because the marker and email
  // reads it stands on were taken by an earlier run, or not at all.
  it('runs a production drill only on marker and email reads this run took', () => {
    const read = (id: string, cmd: string) => `| 2026-11-24T00:00:00Z | 2026-11-24T00:01:00Z | production | ${id} | ${cmd} | ok |  |`;
    writeFileSync(logReal, `${log().trimEnd()}\n${read('p90a', 'scripts/production-live-marker.sh --status --profile footbag-operator')}\n${read('p90c', 'scripts/arming.sh --target production --switch email --status --profile footbag-operator')}\n`);
    writeRules([{ match: 'scripts/production-live-marker.sh --status*', stdout: 'Marker /footbag/production/app/production_live currently reads: true' }]);
    for (const [step, needs] of [['p90f', 'p90a p90c'], ['p90m', 'p90l1 p90l2']]) {
      const r = sit(['--target', 'production', '--from-step', step, '--to-step', step], YES(2));
      expect(r.status, r.out).toBe(3);
      expect(rows().at(-1)!.slice(3, 6)).toEqual([step, expect.any(String), `skipped (needs ${needs})`]);
    }
    expect(at(/^scripts\/restore-host\.sh --target production$|--replace-instance$/)).toBe(-1);
  });

  // Defect caught: a stop at the host restore prints a resume at the restore
  // itself, which then skips for want of this run's reads, so the operator is
  // handed a command that can never run the drill.
  it('resumes a stopped host restore at the marker read it stands on', () => {
    writeRules([{ match: 'scripts/restore-host.sh --target production', codes: [1] }]);
    const r = sit(['--target', 'production', '--from-step', 'p90a', '--to-step', 'p90f'], YES(3));
    expect(r.out).toMatch(/VERDICT: STOPPED AT p90f/);
    expect(r.out).toMatch(/--from-step p90a --to-step p90f/);
    expect(r.out).not.toMatch(/--from-step p90f/);
  });

  // Defect caught: a stop at the fresh-instance rebuild printed a resume at the
  // first marker read, so the resumed run took the host restore and the
  // old-instance delete again, replacing and deleting hosts a second time.
  it('resumes a stopped fresh-instance rebuild at the reads just before it, not at the host restore', () => {
    writeRules([{ match: 'scripts/bootstrap-host.sh --target production --replace-instance', codes: [1] }]);
    const r = sit(['--target', 'production', '--from-step', 'p90l1', '--to-step', 'p90m'], YES(3));
    expect(r.out).toMatch(/VERDICT: STOPPED AT p90m/);
    expect(r.out).toMatch(/--from-step p90l1 --to-step p90m/);
    expect(r.out).not.toMatch(/--from-step p90a/);
    // The reads it stands on are this run's own, taken just before it.
    expect(at(/^scripts\/production-live-marker\.sh --status/)).toBeGreaterThan(-1);
    expect(at(/^scripts\/production-live-marker\.sh --status/)).toBeLessThan(at(/--replace-instance$/));
    expect(at(/^scripts\/arming\.sh --target production --switch email --status/)).toBeLessThan(at(/--replace-instance$/));
    expect(at(/^scripts\/restore-host\.sh/)).toBe(-1);
  });

  // Defect caught: a production restore started while email is armed, so the
  // restored host's worker resends, from the snapshot's day-old database, mail
  // the old host had already sent to real members.
  it('stops before the production restore unless the email switch reads dark', () => {
    writeRules([{ match: 'scripts/arming.sh --target production --switch email --status*', stdout: 'SSM  (/footbag/production/app/email_send_armed): armed' }]);
    const armed = sit(['--target', 'production', '--from-step', 'p90a', '--to-step', 'p90s'], YES(2));
    expect(armed.status).toBe(1);
    expect(armed.out).toMatch(/VERDICT: STOPPED AT p90c/);
    expect(at(/restore-host\.sh/)).toBe(-1);

    writeRules([]);
    writeFileSync(stubLog, '');
    const dark = sit(['--target', 'production', '--from-step', 'p90a', '--to-step', 'p90s']);
    const restore = at(/^scripts\/restore-host\.sh --target production$/);
    expect(restore).toBeGreaterThan(at(/arming\.sh --target production --switch email --status/));
    expect(restore).toBeGreaterThan(at(/terraform-apply-all\.sh --target production --check/));
    // Defect caught: the deploy onto the restored host refused for an
    // uncommitted file, found only after the host has been replaced.
    const release = at(/^scripts\/verify-production-release\.sh/);
    expect(release).toBeGreaterThan(-1);
    expect(release).toBeLessThan(restore);
    expect(stepCalls()[restore].line).toBe(PASSWORD);
    // Defect caught: the fresh-instance rebuild held back on production, so the
    // drill never proves on production the replacement that carries the host's
    // keys; or it runs without the password its key read and a live host's
    // stop need; or the bootstrap that stands on it runs before it.
    expect(dark.status, dark.out).toBe(0);
    const replace = at(/^scripts\/bootstrap-host\.sh --target production --replace-instance$/);
    expect(replace).toBeGreaterThan(restore);
    expect(stepCalls()[replace].line).toBe(PASSWORD);
    expect(at(/^scripts\/bootstrap-host\.sh --target production --restore-database$/)).toBeGreaterThan(replace);
    const result = (id: string) => rows().find((c) => c[3] === id)?.[5];
    for (const id of ['p90m', 'p90n', 'p90o', 'p90q', 'p90r', 'p90s']) expect(result(id), id).toBe('ok');
    expect(at(/^deploy_to_aws\.sh --target production --all-data/)).toBe(-1);
  });

  // Defect caught: the host restore started on the strength of a marker read
  // and an email read logged by an earlier run, when production may have gone
  // live or email been armed since; the reads it stands on count only when
  // this run took them.
  it('does not let a read logged by an earlier run stand in for one this run must take', () => {
    sit(['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a']);
    const ok = (id: string, cmd: string) => `| 2026-11-24T00:00:00Z | 2026-11-24T00:01:00Z | production | ${id} | ${cmd} | ok |  |`;
    writeFileSync(logReal, `${log().trimEnd()}\n${ok('p90a', 'scripts/production-live-marker.sh --status --profile footbag-operator')}\n${ok('p90c', 'scripts/arming.sh --target production --switch email --status --profile footbag-operator')}\n`);
    writeFileSync(stubLog, '');
    const r = sit(['--target', 'production', '--from-step', 'p90f', '--to-step', 'p90f']);
    expect(r.status, r.out).toBe(3);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['p90f', expect.any(String), 'skipped (needs p90a p90c)']);
    expect(at(/restore-host\.sh/)).toBe(-1);
  });

  // Defect caught: a dependency gate that skips whatever the log says, so the
  // restore onto the fresh instance never runs once the rebuild is done; or one
  // that runs it with no rebuild recorded, so it lands on the old host.
  it('runs a step whose dependency is recorded done, and skips it until then', () => {
    sit(['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a']);
    writeFileSync(stubLog, '');
    const before = sit(['--target', 'production', '--from-step', 'p90n', '--to-step', 'p90n']);
    expect(before.status, before.out).toBe(3);
    expect(rows().find((c) => c[3] === 'p90n')?.[5]).toBe('skipped (needs p90m)');
    expect(at(/^scripts\/bootstrap-host\.sh --target production --restore-database$/)).toBe(-1);
    // The rebuild recorded done.
    writeFileSync(logReal, `${log().trimEnd()}\n| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | p90m | scripts/bootstrap-host.sh --target production --replace-instance | ok |  |\n`);
    const r = sit(['--target', 'production', '--from-step', 'p90n', '--to-step', 'p90n']);
    expect(r.status, r.out).toBe(0);
    expect(at(/^scripts\/bootstrap-host\.sh --target production --restore-database$/)).toBeGreaterThan(-1);
  });
});

describe('stopping', () => {
  // Defect caught: a run that carries on after a step failed, or stops without
  // saying what did not run and how to resume.
  it('stops at the first failed step, names what did not run and how to resume', () => {
    writeRules([{ match: 'scripts/send-test-alarm.sh *', codes: [1] }]);
    const r = sit(['--target', 'staging'], YES(7));
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s04a/);
    expect(r.out).toMatch(/--from-step s04a/);
    expect(r.out).toMatch(/not run: s04b s04c s04d s04e s05b/);
    expect(firstCall(/table-digests|deploy-migrate/)).toBe(-1);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['s04a', expect.any(String), 'failed (exit 1)']);
  });

  // Defect caught: a hurried "y" or a bare Enter taken as yes.
  it.each([['y'], ['']])('treats %j as a decline and stops there', (answer) => {
    const r = sit(['--target', 'production', '--from-step', 'p19a'], [answer, 'yes']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT p19a/);
    expect(rows().at(-1)![5]).toBe('declined');
    expect(stepCalls()).toEqual([]);
  });

  /**
   * A copy of the script whose video walk (p92) is blocked; no shipped row is.
   * The rebuild the walk stands on is logged done, so nothing else holds it.
   */
  function withBlockedRow(): string {
    writeFileSync(logReal, `${LOG_HEAD}\n## 9. Production-readiness sitting\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | p90m | x | ok |  |\n`);
    const copy = join(dir, 'copy', 'scripts');
    mkdirSync(copy, { recursive: true });
    symlinkSync(join(REPO_ROOT, 'scripts', 'lib'), join(copy, 'lib'));
    const text = readFileSync(SCRIPT, 'utf-8').replace(/^ {2}'p92\|read\+act\|.*$/m, "  'p92|blocked|-|-|Not yet scriptable'");
    expect(text).toContain("'p92|blocked|");
    const path = join(copy, 'production-readiness-sitting.sh');
    writeFileSync(path, text);
    return path;
  }

  // Defect caught: resuming at a blocked step reads as done.
  it('stays pending when resumed at a blocked step', () => {
    const r = sit(['--target', 'production', '--from-step', 'p92', '--to-step', 'p92'], [], { script: withBlockedRow() });
    expect(r.status).toBe(3);
    expect(r.out).toMatch(/VERDICT: PENDING: blocked p92/);
  });

  // Defect caught: a blocked step that ends the run, so every runnable step
  // after it waits on work nobody can do yet.
  it('carries on past a blocked step to the steps after it, and names every blocked one', () => {
    const r = sit(['--target', 'production', '--from-step', 'p92', '--to-step', 'p91a'], [], { script: withBlockedRow() });
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/VERDICT: PENDING: blocked p92 +\(exit 3\)/);
    expect(rows().map((c) => [c[3], c[5]])).toEqual([['p90m', 'ok'], ['p92', 'blocked'], ['p91a0', 'ok'], ['p91a', 'ok']]);
  });

  // Defect caught: an alarm proof left as a placeholder rather than run.
  it('runs the production alarm proofs to the end of the pass', () => {
    const r = sit(['--target', 'production', '--from-step', 'p94a', '--to-step', 'p95']);
    expect(r.status, r.out).toBe(0);
    for (const id of ['p94a', 'p94c', 'p94g', 'p94h', 'p94j', 'p95']) {
      expect(rows().find((c) => c[3] === id)?.[5], id).toBe('ok');
    }
  });

  describe('the migration cases', () => {
    const run = ['--target', 'production', '--from-step', 'p91a', '--to-step', 'p91'];
    const stagingFile = () => join(dir, 'home', 'AWS', 'AWS_OPERATOR.txt');

    // Defect caught: production's password sent to staging's host or staging's
    // to production's, or production migrated before staging met every case.
    it('sends each host its own password, staging before production', () => {
      writeFileSync(stagingFile(), 'fixture-staging-password\nnot the password\n', { mode: 0o600 });
      const r = sit(run);
      expect(r.status, r.out).toBe(0);
      expect(stepCalls().map((c) => [c.call, c.tty ? 'tty' : c.line])).toEqual([
        ['scripts/copy-production-db.sh --target production --to-staging', PASSWORD],
        ['scripts/restore-db.sh --target staging --production-copy', 'fixture-staging-password'],
        ['scripts/migration-case-matrix.sh --target staging', 'fixture-staging-password'],
        ['scripts/migration-case-matrix.sh --target production', PASSWORD],
      ]);
      expect(r.out).not.toContain('fixture-staging-password');
      // Defect caught: production's password handed to a production step
      // without the handoff marker, so the step asks at the terminal again; or
      // staging's password marked as handed on, so a step would take staging's
      // password as production's.
      expect(stepCalls().map((c) => [c.call, c.marker])).toEqual([
        ['scripts/copy-production-db.sh --target production --to-staging', '1'],
        ['scripts/restore-db.sh --target staging --production-copy', ''],
        ['scripts/migration-case-matrix.sh --target staging', ''],
        ['scripts/migration-case-matrix.sh --target production', '1'],
      ]);
      // Asked once, at the start, and never shown.
      expect(r.out.split(PRODUCTION_PROMPT).length).toBe(2);
      expect(r.out).not.toContain(PASSWORD);
    });

    // Defect caught: the edit read before the deploys that could have undone
    // it, so it proves nothing; or staging left holding a copy of production.
    it('reads that the video edit survived only after production was redeployed, and ends by rebuilding staging', () => {
      const all = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
      const ids = [...all.matchAll(/^ {2}(p\S+) /gm)].map((m) => m[1]);
      expect(ids.indexOf('p92')).toBeGreaterThan(-1);
      expect(ids.indexOf('p92c')).toBeGreaterThan(ids.indexOf('p91'));
      expect(ids.at(-1)).toBe('p91d');
      expect(all).toMatch(/^ {2}p91d +once +deploy_to_aws\.sh --target staging --from-csv -m$/m);
      sit(['--target', 'production', '--from-step', 'p92c', '--to-step', 'p92c'], YES(1));
      expect(rows().at(-1)!.slice(3, 6)).toEqual(['p92c', expect.any(String), 'skipped (needs p91 p90m)']);
    });

    // Defect caught: the video read after the migrations made to wait on the
    // walk's own read, which counts only in the run that took it, so a run
    // resumed after the walk can never reach it.
    it('reads the video edit in a run resumed after the walk, once the production cases passed', () => {
      const before = sit(['--target', 'production', '--from-step', 'p92c', '--to-step', 'p92c']);
      expect(before.status, before.out).toBe(3);
      expect(rows().at(-1)!.slice(3, 6)).toEqual(['p92c', expect.any(String), 'skipped (needs p91 p90m)']);
      writeFileSync(stubLog, '');
      writeFileSync(logReal, `${log().trimEnd()}\n`
        + '| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | p90m | scripts/bootstrap-host.sh --target production --replace-instance | ok |  |\n'
        + '| 2026-11-25T00:00:00Z | 2026-11-25T01:00:00Z | production | p91 | scripts/migration-case-matrix.sh --target production | ok |  |\n');
      const r = sit(['--target', 'production', '--from-step', 'p92c', '--to-step', 'p92c']);
      expect(r.status, r.out).toBe(0);
      expect(stepCalls().map((c) => c.call)).toEqual([
        'scripts/host-diagnostics.sh --target production curation-walk --since 2026-11-24T00:00:00Z',
      ]);
      expect(rows().at(-1)!.slice(3, 6)).toEqual(['p92c', expect.any(String), 'ok']);
    });

    // Defect caught: a staging password file others can read used anyway, or a
    // missing one replaced by production's password.
    it.each([['readable by others', 0o644], ['missing', 0]])('stops at the staging step when staging\'s password file is %s', (_, mode) => {
      if (mode) chmodSync(stagingFile(), mode);
      else rmSync(stagingFile());
      const r = sit(run);
      expect(r.status, r.out).toBe(1);
      expect(r.out).toMatch(/VERDICT: STOPPED AT p91b/);
      expect(stepCalls().map((c) => c.call)).toEqual(['scripts/copy-production-db.sh --target production --to-staging']);
    });

    // Defect caught: production migrated though the cases failed on staging.
    it('keeps the cases off production until they have passed on staging', () => {
      const r = sit(['--target', 'production', '--from-step', 'p91', '--to-step', 'p91']);
      expect(r.status, r.out).toBe(3);
      expect(rows().at(-1)!.slice(3, 6)).toEqual(['p91', expect.any(String), 'skipped (needs p91c)']);
      expect(stepCalls()).toEqual([]);
    });
  });

  // Defect caught: the staging restore's account-wide alarms judged by a person
  // searching a mailbox; judged against a run before the restore began or a
  // question that ran nothing; production's runs in the same stretch left out,
  // so an alarm a production drill tripped stops the staging sitting; or judged
  // over a window whose start nothing recorded, so any verdict is a guess.
  it('reads the staging restore\'s unexplained alarms from AWS against the runs since the restore began, and not without a window', () => {
    const head = ['', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|'];
    writeFileSync(logReal, LOG_HEAD + [...head,
      '| 2026-11-20T00:00:00Z | 2026-11-20T00:05:00Z | staging | s11b | scripts/verify-account-baseline.sh --profile footbag-operator | ok |  |',
      '| 2026-11-26T01:10:28Z | 2026-11-26T01:30:39Z | staging | s11c | scripts/restore-host.sh --target staging | ok |  |',
      '| 2026-11-26T01:31:00Z | 2026-11-26T01:40:00Z | staging | s11d | deploy_to_aws.sh --target staging | ok |  |',
      '| 2026-11-26T01:41:00Z | 2026-11-26T01:41:00Z | staging | s11e | - | ok | answered yes |',
      // The three alarms are account-wide: a production run in the stretch
      // can trip them too, wherever its pass is logged; its reads cannot.
      '| 2026-11-26T02:00:00Z | 2026-11-26T02:10:00Z | production | p02b | scripts/bootstrap-host.sh --target production | ok |  |',
      '| 2026-11-26T02:11:00Z | 2026-11-26T02:12:00Z | production | p90q | scripts/verify-alarm-mail.sh --target production | ok |  |',
      '',
      '## 10. Production-readiness sitting, pass 2', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      '| 2026-11-26T03:00:00Z | 2026-11-26T03:05:00Z | production | p2-1 | scripts/production-cutover.sh --target production | ok |  |',
      '',
    ].join('\n'));
    // The stand-in keeps a copy of the windows file the step was handed,
    // since the run removes its scratch directory on the way out.
    const kept = join(dir, 'windows.kept');
    const verify = join(root, 'scripts', 'verify-alarm-mail.sh');
    writeFileSync(verify, `#!/usr/bin/env bash\nprev=""; for a in "$@"; do [[ "$prev" == --windows-file ]] && cp "$a" ${JSON.stringify(kept)}; prev="$a"; done\n${STUB.split('\n').slice(1).join('\n')}`);
    chmodSync(verify, 0o755);
    const r = sit(['--target', 'staging', '--from-step', 's11h', '--to-step', 's11h']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/\(yes\/no/);
    expect(stepCalls().map((c) => c.call)).toEqual([expect.stringMatching(
      /^scripts\/verify-alarm-mail\.sh --target staging --since 2026-11-26T01:10:28Z --windows-file \S+ --unexplained footbag-production-iam-write footbag-production-alerting-disabled footbag-production-break-glass-host-access$/)]);
    expect(readFileSync(kept, 'utf-8')).toBe([
      '2026-11-26T01:10:28Z 2026-11-26T01:30:39Z s11c',
      '2026-11-26T01:31:00Z 2026-11-26T01:40:00Z s11d',
      '2026-11-26T02:00:00Z 2026-11-26T02:10:00Z p02b',
      '2026-11-26T03:00:00Z 2026-11-26T03:05:00Z p2-1',
      '',
    ].join('\n'));

    writeFileSync(logReal, LOG_HEAD);
    const blind = sit(['--target', 'staging', '--from-step', 's11h', '--to-step', 's11h']);
    expect(blind.status).toBe(1);
    expect(blind.out).toMatch(/VERDICT: STOPPED AT s11h/);
    expect(blind.out).toContain('could not be prepared: no start time recorded for step s11c');
  });

  // Defect caught: a pending verdict over a run that also failed, so a caller
  // branching on "pending" carries on past a real error.
  it('reports a failure, not pending, when an error follows a deferred step', () => {
    writeRules([
      { match: 'scripts/reconfirm-alarm-subscriptions.sh --target * --status', codes: [3] },
      { match: 'scripts/check-env-health.sh --target staging --alarms-only*', codes: [1] },
    ]);
    const r = sit(['--target', 'staging', '--from-step', 's10a', '--to-step', 's11c']);
    expect(rows().find((c) => c[3] === 's10a')?.[5]).toBe('deferred (alarm mail not confirmed)');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/VERDICT: FAILED/);
    expect(r.out).not.toMatch(/VERDICT: PENDING/);
  });

  // Defect caught: a "yes" typed while the run was still busy answering a
  // question the operator has not read, so the steps after it run on an
  // attestation nobody gave, and the "no" typed at the question is never read.
  it('does not take a yes typed before the question as its answer', () => {
    const r = sit(['--target', 'production', '--from-step', 'p19a', '--to-step', 'p21a'], ['no'], { typeAhead: 'yes\n' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT p19a/);
    expect(firstCall(/create-stripe-endpoint/)).toBe(-1);
  });

  // Defect caught: a read of an instance nobody replaced recorded as proof of
  // the replacement; or the archive refilled and edited on
  // a staging still fed by the crawl.
  it('does not read, refill or edit what the step before it did not make ready', () => {
    writeRules([{ match: 'scripts/archive-source-switch.sh *', codes: [1] }]);
    sit(['--target', 'staging', '--from-step', 's11k1', '--to-step', 's11k1']);
    sit(['--target', 'staging', '--from-step', 's13c', '--to-step', 's13c']);
    const byId = () => Object.fromEntries(rows().map((c) => [c[3], c[5]]));
    expect(byId()).toMatchObject({ s11k1: 'skipped (needs s11j)', s13c: 'skipped (needs s11j)' });
    expect(firstCall(/verify-alarm-mail|verify-host-snapshots/)).toBe(-1);
    sit(['--target', 'staging', '--from-step', 's14b', '--to-step', 's14c']);
    expect(byId()).toMatchObject({ s14b: 'skipped (needs s14a)', s14c: 'skipped (needs s14a)' });
    expect(firstCall(/sync-archive-to-staging|rehearse-archive-edit/)).toBe(-1);
  });
});

describe('what a stop resumes, and what a skipped step leaves behind', () => {
  const AT = '2026-11-24T01:00:00Z';
  /** A log holding an ok row for each of `done`, under pass 1's heading or the one given. */
  const logged = (done: string[], heading = '## 9. Production-readiness sitting') =>
    writeFileSync(logReal, `${LOG_HEAD}\n${heading}\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n${done.map((id) => `| ${AT} | ${AT} | production | ${id} | x | ok |  |`).join('\n')}\n`);
  const result = (id: string) => rows().filter((c) => c[3] === id).at(-1)?.[5];
  const run = (pass: string, from: string, to: string) => ['--target', 'production', '--pass', pass, '--from-step', from, '--to-step', to];
  /** The stretch the stop told the operator to run next. */
  const printed = (out: string): string[] => {
    const m = /Resume with:\s+bash scripts\/production-readiness-sitting\.sh [^\n]*--from-step (\S+) --to-step (\S+)/.exec(out);
    expect(m, out).not.toBeNull();
    return [m![1], m![2]];
  };
  const LIVE: Rule = { match: 'scripts/production-live-marker.sh --status*', stdout: 'Marker /footbag/production/app/production_live currently reads: true' };
  const EMAIL_ARMED: Rule = { match: 'scripts/arming.sh --target production --switch email --status*', stdout: 'SSM  (/footbag/production/app/email_send_armed): armed' };

  // Defect caught: a stop between a drill and the reads it must take in the
  // same run prints a resume at the stopped step, so the resumed run skips the
  // drill for want of those reads and carries on to the acts after it. Each row
  // is a stop at another place in such a stretch: every read between the marker
  // and the restore, the rebuild's second read, the release candidate's data
  // check, and the go question before the record switch.
  it.each([
    ['1', 'p90b', 'p90a', 'p90f', [{ match: 'scripts/terraform-apply-all.sh --target production --check', codes: [1] }], [], []],
    ['1', 'p90b1', 'p90a', 'p90f', [{ match: 'scripts/verify-production-release.sh*', codes: [1] }], [], []],
    ['1', 'p90c', 'p90a', 'p90f', [EMAIL_ARMED], [], []],
    ['1', 'p90d', 'p90a', 'p90f', [{ match: 'scripts/verify-host-snapshots.sh --target production', codes: [1] }], [], []],
    ['1', 'p90e', 'p90a', 'p90f', [{ match: 'scripts/bootstrap-host.sh --target production --status', codes: [1] }], [], []],
    ['1', 'p90l2', 'p90l1', 'p90m', [EMAIL_ARMED], [], []],
    ['3', 'p3-1a', 'p3-1', 'p3-3b', [{ match: 'scripts/check-public-personal-data.sh*', codes: [1] }], ['yes'], []],
    ['5', 'p6-0', 'p4-0a', 'p4-1', [], ['no'], ['yes']],
  ] as [string, string, string, string, Rule[], string[], string[]][])('in pass %s, a stop at %s resumes at %s, and that resume runs %s', (pass, stop, resume, drill, fault, first, again) => {
    const mended = pass === '5' ? [LIVE] : [];
    writeRules([...fault, ...mended]);
    const stopped = sit(run(pass, pass === '3' ? 'p3-0' : resume, drill), first);
    expect(stopped.status, stopped.out).toBe(1);
    expect(stopped.out).toContain(`VERDICT: STOPPED AT ${stop} `);
    expect(result(drill)).toBeUndefined();
    expect(printed(stopped.out)).toEqual([resume, drill]);
    writeRules(mended);
    const resumed = sit(run(pass, resume, drill), again);
    expect(resumed.status, resumed.out).toBe(0);
    expect(result(drill)).toBe('ok');
    expect(rows().filter((c) => /^skipped/.test(c[5]))).toEqual([]);
  });

  // Defect caught: a resume moved back over a step that changes something, so
  // the operator's next command restores the host a second time; or moved back
  // for a drill the stretch never reaches.
  it('resumes at the stopped step when a change lies before it, or the stretch ends before the drill', () => {
    writeRules([{ match: 'npm run test:deployed *', codes: [1] }]);
    const restored = sit(run('1', 'p90a', 'p90m'));
    expect(result('p90f')).toBe('ok');
    expect(printed(restored.out)).toEqual(['p90g1', 'p90m']);

    writeRules([{ match: 'scripts/verify-host-snapshots.sh --target production', codes: [1] }]);
    expect(printed(sit(run('1', 'p90a', 'p90e')).out)).toEqual(['p90d', 'p90e']);
  });

  // Defect caught: a stop between the rollback snapshot and the go-live marker
  // prints a resume that skips the marker, for want of the data checks taken
  // before the snapshot, so launch day is handed a command that cannot finish.
  it.each([
    ['p4-9a', 'scripts/restore-db.sh --target production --drill*'],
    ['p4-9b', 'scripts/verify-prod-email.sh *'],
    ['p4-10', 'scripts/production-live-marker.sh --set live --dry-run*'],
  ])('a stop at %s, after the rollback snapshot, resumes at the data checks and sets the marker', (stop, match) => {
    const members: Rule = { match: 'scripts/restore-db.sh --target production --drill*', stdout: '  Members: 42' };
    logged(['p4-8b'], '## 12. Production-readiness sitting, pass 4');
    writeRules([{ match, codes: [1] }, members]);
    const stopped = sit(run('4', 'p4-8c', 'p4-10a'));
    expect(stopped.out).toContain(`VERDICT: STOPPED AT ${stop} `);
    expect(result('p4-9')).toBe('ok');
    expect(result('p4-10a')).toBeUndefined();
    expect(printed(stopped.out)).toEqual(['p4-8c', 'p4-10a']);
    writeRules([members]);
    const resumed = sit(run('4', 'p4-8c', 'p4-10a'));
    expect(resumed.status, resumed.out).toBe(0);
    expect(result('p4-10a')).toBe('ok');
  });

  // Defect caught: a read or walk recorded ok over a window that opened at a
  // step that was skipped, so the log reads as proof of a restore, a rebuild or
  // a payment that never happened.
  it('records nothing ok that is judged from the start of a step this run skipped', () => {
    sit(run('1', 'p90f', 'p90k'));
    expect(result('p90f')).toBe('skipped (needs p90a p90c)');
    expect(result('p90k')).toBe('skipped (needs p90f)');

    sit(run('1', 'p90m', 'p92c'), ['']);
    expect(result('p90m')).toBe('skipped (needs p90l1 p90l2)');
    expect(result('p91')).toBe('ok');
    expect(['p90q', 'p90t', 'p90t1', 'p92', 'p92c'].map(result)).toEqual(Array(5).fill('skipped (needs p90m)'));

    sit(run('1', 'p21f', 'p21z'), ['']);
    expect(['p21f', 'p21y', 'p21z'].map(result)).toEqual(Array(3).fill('skipped (needs p21d p21e)'));
    expect(calls().filter((c) => /verify-alarm-mail|require-taken|job-runs|curation-walk|golden-payloads/.test(c.call))).toEqual([]);
  });

  // Defect caught: a need nothing can meet, so a read resumed on its own after
  // the step it judges is done can never pass.
  it('runs the same steps on their own once the step each is judged from is recorded done', () => {
    logged(['p90f', 'p90m', 'p91', 'p21d', 'p21e', 'p21f']);
    for (const [from, to, enters] of [['p90k', 'p90k', []], ['p90t', 'p92', ['']], ['p92c', 'p92c', []], ['p21y', 'p21z', ['']]] as [string, string, string[]][]) {
      const r = sit(run('1', from, to), enters);
      expect(r.status, r.out).toBe(0);
    }
    for (const id of ['p90k', 'p90t', 'p90t1', 'p92', 'p92c', 'p21y', 'p21z']) {
      expect(result(id), id).toBe('ok');
    }
    expect(calls().find((c) => /golden-payloads.* --list/.test(c.call))?.call).toContain(`--since ${AT}`);
  });

  // Defect caught: a stretch repeated on its own (the full load, the first
  // administrator, the migration cases, the staging rebuild) held back by a
  // need only a whole pass could meet.
  it('runs the load, the first administrator, the migration cases and the staging rebuild each as its own stretch', () => {
    writeRules([{ match: 'scripts/bringup-status.sh --target production *', stdout: ' 6. First admin      DONE  x' }]);
    for (const [from, to, enters] of [['p04a', 'p04c', []], ['p10a', 'p10d', ['']], ['p91a0', 'p91', []], ['p91d', 'p91d', []]] as [string, string, string[]][]) {
      const r = sit(run('1', from, to), enters);
      expect(r.status, r.out).toBe(0);
    }
    expect(rows().map((c) => [c[3], c[5]])).toEqual(
      ['p04a', 'p04b', 'p04c', 'p10a', 'p10b', 'p10c', 'p10d', 'p91a0', 'p91a', 'p91b', 'p91c', 'p91', 'p91d'].map((id) => [id, 'ok']));
  });

  // Defect caught: a skipped step's start kept, so a step that reads "since it
  // started" is given the moment of the skip. Every shipped reader also waits
  // on the step itself, so the pair that holds this one is taken out of a copy.
  it('keeps no start time for a step it skipped', () => {
    const scripts = join(dir, 'copy', 'scripts');
    mkdirSync(scripts, { recursive: true });
    symlinkSync(join(REPO_ROOT, 'scripts', 'lib'), join(scripts, 'lib'));
    const text = readFileSync(SCRIPT, 'utf-8').replace(' p90k:p90f', '');
    expect(text).not.toContain('p90k:p90f');
    const script = join(scripts, 'production-readiness-sitting.sh');
    writeFileSync(script, text);
    const r = sit(run('1', 'p90f', 'p90k'), [], { script });
    expect(result('p90f')).toBe('skipped (needs p90a p90c)');
    expect(r.out).toMatch(/VERDICT: STOPPED AT p90k /);
    expect(r.out).toContain('no start time recorded for step p90f');
    expect(calls().filter((c) => /verify-alarm-mail/.test(c.call))).toEqual([]);
  });

  // Defect caught: a step, in any pass, judged from or timed after one that can
  // be skipped, without standing on it or on all that it stands on, so it runs
  // though the other did not. The shipped lists are run on their own, and what
  // each step's row names is related to what it is held to need.
  it('holds every step judged from a skippable step to that step, or to all it stands on', () => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const lists = text.slice(text.indexOf('\nSTAGING_STEPS=('), text.indexOf('\ncase "${TARGET}:${PASS}" in\n', text.indexOf('\nSTAGING_GROUPS=(')));
    const sets = [['STAGING_STEPS', 'STAGING_NEEDS'], ['PRODUCTION_STEPS', 'PRODUCTION_NEEDS'],
      ...[2, 3, 4, 5, 6].map((n) => [`PRODUCTION_PASS${n}_STEPS`, `PRODUCTION_PASS${n}_NEEDS`])];
    const file = join(dir, 'lists.sh');
    writeFileSync(file, `set -euo pipefail\n${lists}\n${sets.map(([s, n]) => `printf 'LIST %s\\n' "$${n}"; printf '%s\\n' "\${${s}[@]}"`).join('\n')}\n`);
    const r = spawnSync('bash', [file], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.status, r.stderr).toBe(0);
    const loose: string[] = [];
    let judged = 0;
    for (const list of r.stdout.split(/^LIST /m).slice(1)) {
      const [pairs, ...steps] = list.trimEnd().split('\n');
      const needs = new Map<string, string[]>();
      for (const [step, need] of pairs.split(' ').map((p) => p.split(':'))) needs.set(step, [...(needs.get(step) ?? []), need]);
      for (const step of steps) {
        const id = step.split('|')[0];
        const refs = [...step.matchAll(/(?:SINCE<|RUNS_FILE<|\|after=)([ps]\d[a-z0-9-]*)/g)].map((m) => m[1]);
        for (const ref of new Set(refs)) {
          const standsOn = needs.get(ref);
          if (!standsOn) continue;
          judged += 1;
          const held = needs.get(id) ?? [];
          if (!held.includes(ref) && !standsOn.every((n) => held.includes(n))) loose.push(`${id} is judged from ${ref}`);
        }
      }
    }
    expect(judged).toBeGreaterThan(5);
    expect(loose).toEqual([]);
  });
});

describe('refusals', () => {
  it('refuses no target, a target it does not know, and a step not on the list', () => {
    for (const args of [[], ['--target', 'prod'], ['--target', 'staging', '--from-step', 's42']]) {
      const r = spawnSync('bash', [SCRIPT, ...args, '--dry-run'], { encoding: 'utf-8', env: { ...process.env, ...env() }, ...SPAWN_GUARD });
      expect(r.status, args.join(' ')).toBe(2);
    }
    expect(calls()).toEqual([]);
  });

  // Defect caught: a run started without the redirect hanging on, or taking an
  // answer typed at the terminal as the password.
  it('refuses a terminal on stdin, naming the credential file', () => {
    const r = sit(['--target', 'staging'], [], { stdin: '' });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/< ~\/AWS\/AWS_OPERATOR\.txt bash scripts\/production-readiness-sitting\.sh --target staging/);
    expect(calls()).toEqual([]);
    expect(log()).toBe(LOG_HEAD);
  });

  // Defect caught: an unattended run, with nobody to answer, carrying on.
  it('refuses with no terminal to ask on', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'staging'], {
      encoding: 'utf-8', input: `${PASSWORD}\n`, env: { ...process.env, ...env() }, ...SPAWN_GUARD,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no terminal to ask on/);
    expect(calls()).toEqual([]);
  });

  // Defect caught: the pass run as the dev-and-tester job role.
  it('refuses any identity but the footbag-operator IAM user', () => {
    const r = sit(['--target', 'staging'], [], { arn: 'arn:aws:sts::000000000000:assumed-role/FootbagDevTester/session' });
    expect(r.status).toBe(1);
    expect(calls()).toEqual([]);
    expect(log()).toBe(LOG_HEAD);
  });
});

describe('--status', () => {
  // Defect caught: a status read that applies or acts, writes a row, or reads a
  // log row as proof the work is done.
  it('runs only proof commands, writes nothing, and says which states come from the log only', () => {
    // Before any run, not even the section heading is written.
    expect(sit(['--target', 'staging', '--to-step', 's02a', '--status']).status).toBe(3);
    expect(log()).toBe(LOG_HEAD);
    sit(['--target', 'staging', '--to-step', 's02a']);
    const before = log();
    const callsBefore = calls().length;
    const r = sit(['--target', 'staging', '--to-step', 's04b', '--status']);
    expect(r.status).toBe(3);
    expect(log()).toBe(before);
    const ran = calls().slice(callsBefore).map((c) => c.call);
    expect(ran.length).toBeGreaterThan(0);
    for (const c of ran) expect(c).toMatch(/--status$/);
    expect(r.out).toMatch(/s02a +RECORDED ok at \S+ \(log only\)/);
    expect(r.out).toMatch(/s01b +RE-RUN PROVES; recorded ok/);
    // Defect caught: a gate whose re-run is its proof read as a one-time act
    // recorded in the log, because its proof also says when it may defer.
    expect(r.out).toMatch(/s01e +RE-RUN PROVES; recorded ok/);
    expect(r.out).toMatch(/s02 +DONE \(proved by scripts\/bootstrap-host\.sh --target staging --status\)/);
    expect(r.out).toMatch(/s04a +NOT RUN/);
  });

  // Defect caught: the status of the fresh instance's bootstrap read from the
  // log's want of a rebuild row, so a host the shared bootstrap check proves
  // finished reads skipped and the operator re-runs a heavy step for nothing.
  it('reads the fresh-instance bootstrap from its own proof, not from the rebuild row it stands on', () => {
    const r = sit(['--target', 'production', '--from-step', 'p90n', '--to-step', 'p90n', '--status']);
    expect(r.out).toMatch(/p90n +DONE \(proved by scripts\/bootstrap-host\.sh --target production --status\)/);
    expect(r.out).not.toMatch(/p90n +SKIPPED/);
  });

  // Defect caught: a production status read that cannot be had without the
  // host password, so an operator who only wants to see where the pass stands
  // is turned away, or one who gives it is asked a second time.
  it('on production, asks once and runs the host proofs with the password typed', () => {
    const r = sit(['--target', 'production', '--from-step', 'p02b', '--to-step', 'p02b', '--status']);
    expect(r.out.split(PRODUCTION_PROMPT).length, r.out).toBe(2);
    expect(r.out).toMatch(/p02b +DONE \(proved by scripts\/bootstrap-host\.sh --target production --status\)/);
    expect(stepCalls().map((c) => [c.call, c.line, c.marker])).toEqual([
      ['scripts/bootstrap-host.sh --target production --status', PASSWORD, '1'],
    ]);
  });

  // Defect caught: a staging credential file saved without a final newline read
  // as no credential, so every proof that needs the host reads UNKNOWN and the
  // status ends pending although the password was supplied.
  it('on staging, runs the host proofs with a credential file whose only line has no trailing newline', () => {
    writeFileSync(join(dir, 'home', 'AWS', 'AWS_OPERATOR.txt'), PASSWORD, { mode: 0o600 });
    const r = sit(['--target', 'staging', '--from-step', 's02', '--to-step', 's02', '--status']);
    expect(r.out).toMatch(/s02 +DONE \(proved by scripts\/bootstrap-host\.sh --target staging --status\)/);
    expect(r.out).not.toMatch(/s02 +UNKNOWN/);
    expect(stepCalls().map((c) => [c.call, c.line])).toEqual([
      ['scripts/bootstrap-host.sh --target staging --status', PASSWORD],
    ]);
  });

  it('on production, reads on without the host proofs when no password is given, and says so', () => {
    const r = sit(['--target', 'production', '--from-step', 'p02b', '--to-step', 'p02b', '--status'], [''], { stdin: '' });
    expect(r.out.split(PRODUCTION_PROMPT).length, r.out).toBe(2);
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/No production host sudo password was given, so the status skips the reads that need the host/);
    expect(r.out).toMatch(/p02b +UNKNOWN \(its proof needs the credential on stdin\)/);
    expect(r.out).not.toMatch(/ERROR: the production host sudo password was empty/);
    expect(stepCalls()).toEqual([]);
  });
});

describe('resuming', () => {
  // Defect caught: a resume that rewrites earlier rows, or runs steps before
  // the one it was told to start from.
  it('runs from --from-step on and keeps earlier log content', () => {
    sit(['--target', 'staging', '--to-step', 's01b']);
    const before = log();
    const callsBefore = calls().length;
    const r = sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04a']);
    expect(r.status, r.out).toBe(0);
    expect(log().startsWith(before)).toBe(true);
    // Only the step resumed from was run and recorded.
    expect(rows().map((c) => c[3])).toEqual(['s01c', 's01b', 's04a']);
    expect(calls().slice(callsBefore).map((c) => c.call.split(' ')[0])).not.toContain('scripts/apply-account-baseline.sh');
  });

  // Defect caught: a run resumed part way ending DONE with nothing saying the
  // steps before it were not proved by this run, so its closing report reads
  // as the whole pass proved.
  it('names the steps before --from-step as not proved by this run, and says nothing when it starts at the first step', () => {
    const resumed = sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04a']);
    expect(resumed.status, resumed.out).toBe(0);
    expect(resumed.out).toMatch(/the steps before s04a: not run \(--from-step\)/);
    const first = sit(['--target', 'staging', '--to-step', 's01c']);
    expect(first.status, first.out).toBe(0);
    expect(first.out).not.toMatch(/not run \(--from-step\)/);
  });
});

describe('the cutover log', () => {
  // Defect caught: the section written twice, rows landing under another
  // section, or the symlink into the private checkout replaced by a file.
  it('creates the section once, appends under it, and keeps the symlink', () => {
    sit(['--target', 'staging', '--to-step', 's01c']);
    sit(['--target', 'staging', '--from-step', 's01b', '--to-step', 's01b']);
    expect(log().match(/^## 9\. Production-readiness sitting$/gm)).toHaveLength(1);
    expect(rows().map((c) => c[3])).toEqual(['s01c', 's01b']);
    expect(lstatSync(join(root, 'footbag_private_repo', 'cutover', 'CUTOVER_LOG.md')).isSymbolicLink()).toBe(true);
  });

  // Defect caught: the log rewritten in place, so a run killed mid-write
  // truncates every row; or the whole-file rename leaving its temporary copy
  // beside the log, or the log readable more widely than before.
  it('rewrites the log by a rename beside the real file, leaving no copy and keeping its mode', () => {
    sit(['--target', 'staging', '--to-step', 's01c']);
    chmodSync(logReal, 0o640);
    const before = lstatSync(logReal).ino;
    sit(['--target', 'staging', '--from-step', 's01b', '--to-step', 's01b']);
    expect(rows().map((c) => c[3])).toEqual(['s01c', 's01b']);
    // A new file renamed into place, not the old one truncated and rewritten.
    expect(lstatSync(logReal).ino).not.toBe(before);
    expect(lstatSync(logReal).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir).filter((f) => f.startsWith('.real-cutover-log.md.'))).toEqual([]);
  });

  // Defect caught: a later section (another pass's records) either blocking the
  // run or receiving its rows.
  it('keeps writing under its own section when a later section follows it', () => {
    sit(['--target', 'staging', '--to-step', 's01c']);
    writeFileSync(logReal, log() + '\n## 10. Something later\n');
    const r = sit(['--target', 'staging', '--from-step', 's01b', '--to-step', 's01b']);
    expect(r.status, r.out).toBe(0);
    const text = log();
    expect(text.indexOf('| staging | s01b |')).toBeLessThan(text.indexOf('## 10. Something later'));
    expect(text.trimEnd().endsWith('## 10. Something later')).toBe(true);
  });

  // Defect caught: a row that cannot say which code ran it, so no row can be
  // matched to a commit, and a run from a changed tree reads like one from a
  // clean checkout of the same commit.
  it('opens every row\'s notes with the commit, the uncommitted count and a fingerprint of the uncommitted changes', () => {
    const head = git('rev-parse', 'HEAD');
    const once = () => {
      sit(['--target', 'staging', '--from-step', 's01c', '--to-step', 's01c']);
      const notes = rows().at(-1)![6];
      const m = notes.match(/^at ([0-9a-f]{40}), (\d+) uncommitted, tree ([0-9a-f]{12})/);
      expect(m, notes).not.toBeNull();
      return { commit: m![1], count: Number(m![2]), tree: m![3] };
    };
    const clean = once();
    expect(clean).toMatchObject({ commit: head, count: 0 });
    // A tracked file changed.
    writeFileSync(join(root, 'scripts', 'terraform-apply-all.sh'), `${STUB}# changed\n`);
    const changed = once();
    expect(changed).toMatchObject({ commit: head, count: 1 });
    expect(changed.tree).not.toBe(clean.tree);
    // A new file the commit does not hold, among what the step runs (its own
    // halves), is code the run may have used too, and its content counts, not
    // only its name.
    const half = join(root, 'scripts', 'internal', 'terraform-apply-all-remote.sh');
    mkdirSync(dirname(half), { recursive: true });
    writeFileSync(half, 'echo one\n');
    const added = once();
    expect(added).toMatchObject({ commit: head, count: 2 });
    expect(added.tree).not.toBe(changed.tree);
    writeFileSync(half, 'echo two\n');
    const changedAgain = once();
    expect(changedAgain.tree).not.toBe(added.tree);
    // Defect caught: a stray file outside what the step runs (an operator's
    // scratch folder) counted in the row, so the row lapses whenever that
    // file changes or goes, though the code the step ran has not moved.
    writeFileSync(join(root, 'scripts', 'new-helper.sh'), 'echo one\n');
    const stray = once();
    expect(stray).toMatchObject({ commit: head, count: 2, tree: changedAgain.tree });
    writeFileSync(join(root, 'scripts', 'new-helper.sh'), 'echo two\n');
    expect(once()).toMatchObject({ count: 2, tree: changedAgain.tree });
    // A file the checkout ignores is not code the run used: changing it moves
    // neither the count nor the fingerprint.
    writeFileSync(join(root, '.gitignore'), 'footbag_private_repo/\nlocal-notes.txt\n');
    git('add', '.gitignore');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'ignore notes');
    const beforeIgnored = once();
    writeFileSync(join(root, 'local-notes.txt'), 'one\n');
    const ignoredOnce = once();
    writeFileSync(join(root, 'local-notes.txt'), 'two\n');
    const ignoredTwice = once();
    expect(ignoredOnce).toMatchObject({ count: beforeIgnored.count, tree: beforeIgnored.tree });
    expect(ignoredTwice).toMatchObject({ count: beforeIgnored.count, tree: beforeIgnored.tree });
  });

  // Defect caught: a run from a tree with no commit to name, so its rows carry
  // nothing that ties them to code.
  it('refuses to run from a tree that is not a git checkout', () => {
    rmSync(join(root, '.git'), { recursive: true, force: true });
    const r = sit(['--target', 'staging', '--to-step', 's01c']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/not a git checkout/);
    expect(calls()).toEqual([]);
    expect(log()).toBe(LOG_HEAD);
  });

  it('refuses a missing log', () => {
    writeFileSync(logReal, '');
    spawnSync('rm', ['-f', logReal], SPAWN_GUARD);
    const r = sit(['--target', 'staging', '--to-step', 's01c']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/private operations checkout is missing/);
  });

  // Defect caught: a child's warning shown in the stream and then lost.
  it('carries a child warning into its own closing report', () => {
    writeRules([{ match: 'scripts/terraform-apply-all.sh --target staging', warn: 'stand-in plan drift warning' }]);
    const r = sit(['--target', 'staging', '--to-step', 's01c']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/Warnings \(1\):\s+- terraform-apply-all\.sh: stand-in plan drift warning/);
  });
});

describe('derived values', () => {
  // Defect caught: the restore taking any key the listing happens to hold, or
  // the backup search reading a bucket that does not exist, so the restore
  // drill stops before it starts. Staging's snapshot bucket has no db- in its
  // name, as production's has.
  it('restores the newest routine backup in the environment\'s own snapshot bucket', () => {
    sit(['--target', 'staging', '--from-step', 's06', '--to-step', 's06']);
    const buckets = readFileSync(stubLog, 'utf-8').split('\n')
      .filter((l) => l.startsWith('aws s3api list-objects-v2 '))
      .map((l) => l.match(/--bucket (\S+)/)?.[1]);
    expect(buckets).toEqual(['footbag-staging-snapshots']);
    const restore = calls().find((c) => /restore-db\.sh .*--snapshot/.test(c.call))!;
    expect(restore.call).toBe('scripts/restore-db.sh --target staging --snapshot routine/2026/11/10/footbag-20261110T120000Z.db.gz');
  });

  it('stops the restore when the bucket holds no routine backup', () => {
    const empty = join(dir, 'aws-empty');
    writeFileSync(empty, '#!/usr/bin/env bash\nprintf "2026-11-10T12:00:00+00:00\\troutine/2026/11/10/not-a-backup.txt\\n"\n');
    chmodSync(empty, 0o755);
    const r = sit(['--target', 'staging', '--from-step', 's06', '--to-step', 's06'], [], { env: { SITTING_AWS_BIN: empty } });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/no routine backup was found in footbag-staging-snapshots/);
    expect(firstCall(/restore-db\.sh/)).toBe(-1);
  });

  // Defect caught: the mint listing given a time other than the drill's own
  // start, so it attributes the wrong firings.
  it('lists mints since the drill step started', () => {
    sit(['--target', 'production', '--from-step', 'p14a', '--to-step', 'p14b']);
    const drill = rows().find((c) => c[3] === 'p14a')!;
    const listing = calls().find((c) => /list-host-access-mints/.test(c.call))!;
    expect(drill[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(listing.call).toBe(`scripts/list-host-access-mints.sh --since ${drill[0]}`);
  });

  // The same on a resume, from the drill's recorded row, whose start and
  // finish differ: the listing must begin at the start, or it misses the
  // drill's own mint.
  it('lists mints since the recorded drill start when resumed after the drill', () => {
    writeFileSync(logReal, LOG_HEAD + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      '| 2026-11-10T10:00:00Z | 2026-11-10T10:05:00Z | production | p14a | scripts/host-break-glass.sh --drill --target production | ok |  |',
      '',
    ].join('\n'));
    sit(['--target', 'production', '--from-step', 'p14b', '--to-step', 'p14b']);
    expect(stepCalls().map((c) => c.call)).toEqual([
      'scripts/list-host-access-mints.sh --since 2026-11-10T10:00:00Z',
    ]);
  });

  // Defect caught: a durability rehearsal whose migration the host skipped
  // recorded as passed.
  it('fails the migration step when the deploy records no applied migration', () => {
    writeRules([{ match: 'scripts/deploy-migrate.sh *', fact: 'migration-skipped' }]);
    const r = sit(['--target', 'staging', '--from-step', 's05c', '--to-step', 's05c']);
    expect(r.status).toBe(1);
    expect(rows().at(-1)![5]).toMatch(/^failed/);
    const migrate = calls().find((c) => /deploy-migrate/.test(c.call))!;
    expect(migrate.call).toMatch(/--migration \S+\/sitting_durability_\d{14}\.sql$/);
  });

  // Defect caught: the durability probe leaving its table behind, so every later
  // code-only deploy finds the deployed schema differing from schema.sql and
  // refuses. The probe must still be a real migration the host records.
  it('generates a probe migration that runs and leaves the schema as it was', async () => {
    const kept = keepMigrations();
    const r = sit(['--target', 'staging', '--from-step', 's05c', '--to-step', 's05c']);
    expect(r.status, r.out).toBe(0);
    const [sql] = kept();
    expect(sql).toMatch(/CREATE TABLE sitting_durability_\d{14}/);
    expect(await tablesAfter([], sql)).toEqual([]);
  });

  // Defect caught: a probe table left on staging, or brought back by the
  // restore, surviving into the next ordinary deploy, which then refuses on
  // schema drift. The cleanup is a migration deploy that removes the probe
  // table s05c's run created, read from this run or, on a resume, from s05c's
  // recorded row.
  it('removes the probe table of the recorded durability run', async () => {
    writeFileSync(logReal, LOG_HEAD + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      '| 2026-11-10T07:04:16Z | 2026-11-10T07:10:19Z | staging | s05c | scripts/deploy-migrate.sh --target staging --migration /tmp/tmp.x/sitting_durability_20261110070416.sql | ok |  |',
      '',
    ].join('\n'));
    const kept = keepMigrations();
    const r = sit(['--target', 'staging', '--from-step', 's07d', '--to-step', 's07d']);
    expect(r.status, r.out).toBe(0);
    const deploy = stepCalls().find((c) => /deploy-migrate/.test(c.call))!;
    expect(deploy.call).toMatch(/--migration \S+\/sitting_durability_cleanup_20261110070416\.sql$/);
    expect(deploy.line).toBe(PASSWORD);
    const [sql] = kept();
    expect(await tablesAfter(['sitting_durability_20261110070416', 'members'], sql)).toEqual(['members']);
  });

  it('removes the probe table of the durability run in the same run', async () => {
    const kept = keepMigrations();
    const r = sit(['--target', 'staging', '--from-step', 's05b', '--to-step', 's07d']);
    expect(r.status, r.out).toBe(0);
    const [probe, cleanup] = kept();
    const stamp = probe.match(/sitting_durability_(\d{14})/)![1];
    expect(await tablesAfter([`sitting_durability_${stamp}`], cleanup)).toEqual([]);
    // Defect caught: a probe the migrating deploy's own gate refuses, as it
    // refuses any drop that does not declare itself, so both drills stop.
    for (const [name, sql] of [['probe', probe], ['cleanup', cleanup]] as const) {
      const file = join(dir, `${name}.sql`);
      writeFileSync(file, sql);
      const gate = spawnSync('bash', [join(REPO_ROOT, 'scripts/ci/check_migrations_additive.sh'), '--file', file], { encoding: 'utf-8', ...SPAWN_GUARD });
      expect(gate.status, `${name}: ${gate.stdout}${gate.stderr}`).toBe(0);
    }
  });

  it('stops the cleanup deploy when no durability run is recorded', () => {
    const r = sit(['--target', 'staging', '--from-step', 's07d', '--to-step', 's07d']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/step s05c has no ok row/);
    expect(firstCall(/deploy-migrate/)).toBe(-1);
  });

  // Defect caught: the preserved tables changing across the migration unnoticed.
  it('passes the digests that match and fails the ones that differ', () => {
    const same = 'DIGEST members rows=3 sha256=' + 'b'.repeat(64);
    writeRules([{ match: 'scripts/host-diagnostics.sh * table-digests', stdout: same }]);
    // Nobody is asked anything: the two digest reads are the whole proof.
    expect(sit(['--target', 'staging', '--from-step', 's05b', '--to-step', 's05e']).status).toBe(0);

    writeRules([{ match: 'scripts/host-diagnostics.sh * table-digests',
      stdout: `${same}~DIGEST members rows=3 sha256=${'c'.repeat(64)}` }]);
    const r = sit(['--target', 'staging', '--from-step', 's05b', '--to-step', 's05e']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s05e/);
    expect(rows().at(-1)![6]).toMatch(/the preserved tables changed: > DIGEST members rows=3 sha256=c{64}/);
    // Defect caught: the stop handing the operator a resume at the comparison,
    // which has no digests saved in a new run and can only fail again; the
    // check restarts at the save.
    expect(r.out).toMatch(/--from-step s05b --to-step s05e/);
  });
});

describe('the restore fallback and the archive edge wait', () => {
  // Defect caught: a restore whose erasure replay stopped left half-finished,
  // or a failed replay recorded as a restore that finished.
  it('runs the replay when the restore fails, asking nothing first, and records which one finished it', () => {
    writeRules([
      { match: 'scripts/restore-db.sh --target staging --snapshot *', codes: [1] },
      { match: 'scripts/restore-db.sh --target staging --resume-erasure-replay', codes: [0] },
    ]);
    const r = sit(['--target', 'staging', '--from-step', 's06', '--to-step', 's06'], []);
    expect(r.status, r.out).toBe(0);
    // Defect caught: a yes asked before a fallback that asks for its own APPLY.
    expect(r.out).not.toMatch(/yes\/no/);
    expect(r.out).toMatch(/Running its fallback, scripts\/restore-db\.sh --target staging --resume-erasure-replay/);
    const row = rows().at(-1)!;
    expect(row[5]).toBe('ok');
    expect(row[6]).toMatch(/finished by --resume-erasure-replay/);
  });

  it('keeps the step failed when the replay fails too', () => {
    writeRules([
      { match: 'scripts/restore-db.sh --target staging --snapshot *', codes: [1] },
      { match: 'scripts/restore-db.sh --target staging --resume-erasure-replay', codes: [2] },
    ]);
    const r = sit(['--target', 'staging', '--from-step', 's06', '--to-step', 's06'], []);
    expect(r.status).toBe(1);
    expect(rows().at(-1)![5]).toMatch(/^failed/);
    expect(r.out).toMatch(/and its fallback exit 2/);
  });

  // Defect caught: an endpoint missing events left for the operator to
  // repair by hand, or a repaired endpoint recorded as still short.
  it('offers the endpoint repair when the endpoint check fails, and records it', () => {
    writeRules([
      { match: 'scripts/create-stripe-endpoint.sh --target production --mode test --verify', codes: [1] },
      { match: 'scripts/create-stripe-endpoint.sh --target production --mode test --verify --repair', codes: [0] },
    ]);
    const r = sit(['--target', 'production', '--from-step', 'p21a', '--to-step', 'p21a'], []);
    expect(r.status, r.out).toBe(0);
    expect(firstCall(/--verify --repair$/)).toBeGreaterThan(firstCall(/--mode test --verify$/));
    const row = rows().at(-1)!;
    expect(row[5]).toBe('ok');
    expect(row[6]).toMatch(/finished by --repair/);
  });

  // Defect caught: the pass stopping on the archive stage, which refuses a
  // platform served under its own name, as production's is from preview on.
  it('runs no archive stage, which production is past', () => {
    for (const target of ['staging', 'production']) {
      const out = spawnSync('bash', [SCRIPT, '--target', target, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
      expect(out).toMatch(/verify-archive-edge|publish-archive|restore-db/);
      expect(out).not.toContain('--stage archive-base');
    }
  });

  // Defect caught: a read that waits on an earlier step run though that step
  // never finished, so it reads whatever an older one left.
  it('stops a read whose step to wait on has no finish', () => {
    const stop = sit(['--target', 'production', '--from-step', 'p08f', '--to-step', 'p08f']);
    expect(stop.status).toBe(1);
    expect(stop.out).toMatch(/step p08e has no finish recorded/);
    expect(firstCall(/ses-bounces/)).toBe(-1);
  });
});

describe('checks made by a read rather than asked', () => {
  const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');

  // Defect caught: the bounce check reads a bounce older than the probe, or runs
  // before the feed has had its minutes, or passes when the feed recorded none.
  it('reads the bounce feed for a bounce newer than the probe, and stops when there is none', () => {
    const started = at(7 * 60_000);
    writeFileSync(logReal, log() + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      `| ${started} | ${at(6 * 60_000)} | production | p08e | scripts/verify-prod-email.sh --profile footbag-operator --bounce-probe | ok |  |`,
      '',
    ].join('\n'));
    const ok = sit(['--target', 'production', '--from-step', 'p08f', '--to-step', 'p08f']);
    expect(ok.status, ok.out).toBe(0);
    expect(calls().map((c) => c.call)).toContain(
      `scripts/host-diagnostics.sh --target production ses-bounces --since ${started}`);
    expect(ok.out).not.toMatch(/\(yes\/no/);

    writeRules([{ match: 'scripts/host-diagnostics.sh * ses-bounces *', codes: [3] }]);
    const none = sit(['--target', 'production', '--from-step', 'p08f', '--to-step', 'p08f']);
    expect(none.status).toBe(1);
    expect(none.out).toMatch(/VERDICT: STOPPED AT p08f/);
  });

  // Defect caught: the first-admin claim taken on the operator's word, or
  // passed while the token is still unspent.
  it('waits for the claim to spend the token instead of asking, and stops while it is present', () => {
    const ok = sit(['--target', 'production', '--from-step', 'p10c', '--to-step', 'p10c']);
    expect(ok.status, ok.out).toBe(0);
    expect(calls().map((c) => c.call)).toContain(
      'scripts/admin-bootstrap-token.sh --target production --profile footbag-operator status --wait-minutes 30');
    expect(ok.out).not.toMatch(/\(yes\/no/);

    writeRules([{ match: 'scripts/admin-bootstrap-token.sh * status *', codes: [3], stdout: 'PRESENT: still there' }]);
    const present = sit(['--target', 'production', '--from-step', 'p10c', '--to-step', 'p10c']);
    expect(present.status).toBe(1);
    expect(present.out).toMatch(/VERDICT: STOPPED AT p10c/);
  });
});

describe('waiting, and an interrupted step', () => {
  /**
   * An interrupt three seconds in, sent to the terminal's whole foreground
   * process group as Ctrl-C sends it, the wait's sleep included, so the run
   * stays in the foreground and production's password is typed as an
   * operator types it; and a half-minute pause between checks.
   */
  const INTERRUPTED = {
    wrap: '(timeout 3 tail -f /dev/null; kill -INT 0) &',
    env: { SITTING_POLL_SECS: '30' },
  };
  // Defect caught: a read run inside the wait it needs, when what it reads
  // cannot have arrived; an interrupt during a step leaving no row,
  // so the log reads as though the step never started; or a stop before the
  // step's command started hiding the step's earlier ok row, so the step
  // reads interrupted though nothing it owns changed.
  // Defect caught: a run interrupted while the zero-logins fire test's gate is
  // on (p13m ok, no p13o since) leaves its alarm armed with nothing said.
  it('names the gate-off command, without asking, when an interrupted run leaves the zero-logins gate on', () => {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const earlier = '2026-11-20T00:00:00Z';
    writeFileSync(logReal, LOG_HEAD + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      `| ${earlier} | ${earlier} | production | p13m | scripts/set-terraform-gate.sh --target production --gate enable_cutover_login_alarm --state on | ok |  |`,
      `| ${now} | ${now} | production | p08e | scripts/verify-prod-email.sh --bounce-probe | ok |  |`,
      '',
    ].join('\n'));
    const r = sit(['--target', 'production', '--from-step', 'p08f', '--to-step', 'p08f'], [], INTERRUPTED);
    expect(r.status).toBe(130);
    expect(r.out).toMatch(/the zero-logins gate is still on; turn it off with scripts\/set-terraform-gate\.sh --target production --gate enable_cutover_login_alarm --state off/);
    expect(calls().some((c) => /--gate enable_cutover_login_alarm --state off/.test(c.call))).toBe(false);
  });

  it('waits out the minutes a read needs, and records a stop in the wait as interrupted before the command started', () => {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const earlier = '2026-11-20T00:00:00Z';
    writeFileSync(logReal, LOG_HEAD + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      `| ${earlier} | ${earlier} | production | p08f | scripts/host-diagnostics.sh --target production ses-bounces | ok |  |`,
      `| ${now} | ${now} | production | p08e | scripts/verify-prod-email.sh --bounce-probe | ok |  |`,
      '',
    ].join('\n'));
    // The wait is minutes long, so the interrupt always lands inside it. The
    // pause between checks is long too, so it lands in the pause: bash can lose
    // an interrupt that arrives while it is reading the clock, and with no pause
    // the script does little else.
    const r = sit(['--target', 'production', '--from-step', 'p08f', '--to-step', 'p08f'], [], INTERRUPTED);
    expect(r.out).toMatch(/p08f runs no sooner than \d{2}:\d{2}:\d{2}Z \(5 minutes after p08e\)/);
    expect(r.status).toBe(130);
    expect(firstCall(/ses-bounces/)).toBe(-1);
    const row = rows().at(-1)!;
    expect(row[3]).toBe('p08f');
    expect(row[5]).toBe('interrupted (not started)');
    // Defect caught: an interrupted run leaving the zero-logins gate on with
    // nothing said. Not on here: the log has no p13m row.
    expect(r.out).not.toMatch(/zero-logins gate is still on/);
    const s = sit(['--target', 'production', '--from-step', 'p08f', '--to-step', 'p08f', '--status']);
    // The hand-written ok row names no commit, so it reads lapsed; what matters
    // is that the earlier ok row, not the stop, is the one status reads.
    expect(s.out).toMatch(new RegExp(`p08f +.*recorded ok at ${earlier}`, 'i'));
    expect(s.out).not.toMatch(/p08f +INTERRUPTED/);
  });
});

describe('steps that need alarm mail', () => {
  const PENDING = { match: 'scripts/reconfirm-alarm-subscriptions.sh --target * --status', codes: [3] };

  // Defect caught: the alarm-mail confirmation left outside the pass, so
  // nothing in the run gets it done, or a topic the operator skips stopping
  // the run although alarm mail must not block it.
  it('runs the confirmation walk at a terminal, and carries on deferred when a topic is left pending', () => {
    writeRules([PENDING, { match: 'scripts/confirm-alarm-subscription.sh --target staging', codes: [3] }]);
    const r = sit(['--target', 'staging', '--from-step', 's03', '--to-step', 's04b']);
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/VERDICT: PENDING: skipped s04b; deferred s03 s04a/);
    const walk = stepCalls().find((c) => /confirm-alarm-subscription/.test(c.call))!;
    expect(walk.call).toBe('scripts/confirm-alarm-subscription.sh --target staging');
    expect(walk.tty).toBe(true);
    // The test alarm's mail read stands on the test alarm, so it is not run
    // over a window nothing opened.
    expect(rows().map((c) => [c[3], c[5]])).toEqual([
      ['s03', 'deferred (alarm mail not confirmed)'],
      ['s04a', 'deferred (alarm mail not confirmed)'],
      ['s04b', 'skipped (needs s04a)'],
    ]);
    expect(firstCall(/verify-alarm-mail/)).toBe(-1);
  });

  // Defect caught: the subscriptions read before the walk confirmed them, so the
  // test alarm right after the walk is deferred anyway.
  it('runs the mail steps once the walk confirms every subscription', () => {
    // Pending until the walk has run, clean after it.
    writeRules([{ match: 'scripts/reconfirm-alarm-subscriptions.sh --target * --status', codes: [0] }]);
    const r = sit(['--target', 'staging', '--from-step', 's03', '--to-step', 's04b'], ['yes']);
    const walkAt = calls().findIndex((c) => /confirm-alarm-subscription/.test(c.call));
    const readAt = calls().findIndex((c) => /reconfirm-alarm-subscriptions\.sh .*--status/.test(c.call));
    expect(walkAt).toBeLessThan(readAt);
    expect(r.status, r.out).toBe(0);
    expect(rows().map((c) => [c[3], c[5]])).toEqual([['s03', 'ok'], ['s04a', 'ok'], ['s04b', 'ok']]);
  });

  it('stops when the walk fails rather than leaving a topic pending', () => {
    writeRules([{ match: 'scripts/confirm-alarm-subscription.sh --target staging', codes: [1] }]);
    const r = sit(['--target', 'staging', '--from-step', 's03', '--to-step', 's04b']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s03/);
  });

  it('walks production before its first step that needs mail', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
    const ids = [...r.stdout.matchAll(/^ {2}(p\d+[a-z]?) /gm)].map((m) => m[1]);
    const lines = r.stdout.split('\n');
    const walkAt = ids.findIndex((id) => lines.some((l) => l.startsWith(`  ${id} `) && /confirm-alarm-subscription\.sh --target production/.test(l)));
    expect(walkAt).toBeGreaterThan(-1);
    expect(walkAt).toBeLessThan(ids.indexOf('p13b'));
    expect(ids.indexOf('p13b')).toBeGreaterThan(-1);
  });

  // Defect caught: a pass stopped by alarm mail nobody can confirm yet, or a
  // test alarm sent while nothing can receive it.
  it('defers them while the subscriptions are pending, and carries on with the rest', () => {
    writeRules([PENDING]);
    const r = sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's05b']);
    // Defect caught: a run whose alarm work was all deferred passing as done.
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/VERDICT: PENDING: skipped s04b; deferred s04a s04c s04d s04e +\(exit 3\)/);
    expect(rows().map((c) => [c[3], c[5]])).toEqual([
      ['s04a', 'deferred (alarm mail not confirmed)'],
      ['s04b', 'skipped (needs s04a)'],
      ['s04c', 'deferred (alarm mail not confirmed)'],
      ['s04d', 'deferred (alarm mail not confirmed)'],
      ['s04e', 'deferred (alarm mail not confirmed)'],
      ['s05b', 'ok'],
    ]);
    expect(firstCall(/send-test-alarm/)).toBe(-1);
    expect(firstCall(/active-alarms/)).toBe(-1);
    expect(r.out).toMatch(/- deferred until alarm mail is confirmed: s04a/);
    // One read of the subscriptions serves the whole run.
    expect(calls().filter((c) => /reconfirm-alarm-subscriptions\.sh .*--status/.test(c.call))).toHaveLength(1);
  });

  // Defect caught: subscriptions confirmed by clicking their emails, which do
  // receive alarm mail, read as not confirmed, so the alarm work never runs.
  it('runs them once the subscriptions read confirmed by a click', () => {
    writeRules([{ match: 'scripts/reconfirm-alarm-subscriptions.sh --target * --status', codes: [4] }]);
    const r = sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04b'], ['yes']);
    expect(r.status, r.out).toBe(0);
    expect(rows().map((c) => [c[3], c[5]])).toEqual([['s04a', 'ok'], ['s04b', 'ok']]);
  });

  // Defect caught: the deferral firing on confirmed mail too, so the alarm work
  // never gets done.
  it('runs them once the subscriptions read clean', () => {
    const r = sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04b'], ['yes']);
    expect(r.status, r.out).toBe(0);
    expect(rows().map((c) => [c[3], c[5]])).toEqual([['s04a', 'ok'], ['s04b', 'ok']]);
    expect(firstCall(/send-test-alarm\.sh --target staging/)).toBeGreaterThan(-1);
    // Defect caught: the staging test alarm's mail judged by a person asked
    // whether two emails arrived, or from a window opening at the wrong step,
    // rather than read from AWS from the time the raise started.
    const raised = rows().find((c) => c[3] === 's04a')![0];
    expect(stepCalls().map((c) => c.call).filter((c) => /verify-alarm-mail/.test(c))).toEqual([
      `scripts/verify-alarm-mail.sh --target staging --since ${raised} --cycle footbag-staging-media-replication-backlog@us-west-2`,
    ]);
    expect(r.out).not.toMatch(/\(yes\/no/);
  });

  // Defect caught: a drill or proof that asks whether its alarm email arrived
  // run without mail, so it can only fail; its mint listing deferred with it.
  it('defers the production drills and the audit-alarm proof while mail is pending', () => {
    writeRules([PENDING]);
    const r = sit(['--target', 'production', '--from-step', 'p14a', '--to-step', 'p14b']);
    expect(r.status, r.out).toBe(3);
    expect(rows().map((c) => [c[3], c[5]])).toEqual([
      ['p14a', 'deferred (alarm mail not confirmed)'],
      ['p14a1', 'skipped (needs p14a)'],
      ['p14b', 'deferred (alarm mail not confirmed)'],
    ]);
    expect(firstCall(/host-break-glass|list-host-access-mints/)).toBe(-1);
    const audit = sit(['--target', 'production', '--from-step', 'p13k', '--to-step', 'p13k']);
    expect(audit.status).toBe(3);
    expect(firstCall(/prove-audit-alarms/)).toBe(-1);
  });

  // Defect caught: a production test alarm, drill or audit-alarm proof run while
  // nothing can receive its mail, because its row lost the marker; the alarm
  // gates and state reads around them, which need no mail, still run.
  it('defers every production step that sends or awaits alarm mail, across the whole alarm stretch', () => {
    writeRules([PENDING]);
    const r = sit(['--target', 'production', '--from-step', 'p13b', '--to-step', 'p14b'], YES(4));
    expect(r.status, r.out).toBe(3);
    expect(stepCalls().filter((c) => /send-test-alarm\.sh(?!.*--status)|host-break-glass|prove-audit-alarms|list-host-access-mints/.test(c.call))).toEqual([]);
    expect(firstCall(/set-terraform-gate\.sh --target production --gate enable_container_alarms --state on/)).toBeGreaterThan(-1);
    expect(firstCall(/send-test-alarm\.sh .*--status --expect OK/)).toBeGreaterThan(-1);
  });

  // Defect caught: the production data gates run with the local test legs,
  // which boot a local stack that says nothing about production and can be
  // killed by the memory guard, failing the step for a reason unrelated to the
  // data.
  it('runs the production data gates without the local test legs', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.stdout).toMatch(/^ {2}p08c +read +\[password on stdin\] scripts\/pre-cutover-checklist\.sh --target production .*--skip-tests/m);
    // Defect caught: the data gates warning that the live outbox gate did no
    // work, on a sitting whose own outbox step (p08d) is what proves it.
    expect(r.stdout).toMatch(/^ {2}p08c +.*pre-cutover-checklist\.sh .*--skip-outbox/m);
  });

  // Defect caught: the dry run hiding which steps wait on alarm mail.
  it('marks the steps that need alarm mail in the dry run', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.stdout).toMatch(/^ {2}p13k +once\+mail +scripts\/prove-audit-alarms\.sh$/m);
    expect(r.stdout).toMatch(/^ {2}p13d +idem +scripts\/set-terraform-gate\.sh/m);
  });

  // Defect caught: a step that ran once mail worked shown as deferred again
  // when mail is later pending, so done work reads as outstanding.
  it('keeps a mail step that already ran as recorded in --status, whatever the mail state now', () => {
    sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04a']);
    writeRules([PENDING]);
    const r = sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04a', '--status']);
    expect(r.out).toMatch(/s04a +RECORDED ok at \S+ \(log only\)/);
  });

  // Defect caught: a deferred step read as done, or forgotten once mail works.
  it('lists a deferred step as pending in --status, and says to run it once mail is confirmed', () => {
    writeRules([PENDING]);
    sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04a']);
    const pending = sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04a', '--status']);
    expect(pending.status).toBe(3);
    expect(pending.out).toMatch(/s04a +DEFERRED \(alarm mail not confirmed\)/);
    writeRules([]);
    const ready = sit(['--target', 'staging', '--from-step', 's04a', '--to-step', 's04a', '--status']);
    expect(ready.status).toBe(3);
    expect(ready.out).toMatch(/s04a +NOT RUN \(alarm mail is confirmed now: run it with --from-step s04a\)/);
  });
});

describe('passes 2 and 3', () => {
  const dryPass = (pass: string) => spawnSync('bash', [SCRIPT, '--target', 'production', '--pass', pass, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
  const listed = (out: string) => new Map([...out.matchAll(/^ {2}(p\S+) +\S+ +(.*)$/gm)].map((m) => [m[1], m[2]]));

  // Defect caught: a later pass with no list of its own, so it is run from
  // memory; or one whose stages are not the scripts that own them.
  it('lists pass 2 from the custom domain to the rehearsal, each stage the cutover script owns', () => {
    const r = dryPass('2');
    expect(r.status, r.stderr).toBe(0);
    const steps = listed(r.stdout);
    for (const [id, cmd] of [
      ['p2-1', 'scripts/production-cutover.sh --target production --stage custom-domain'],
      ['p2-3a', 'scripts/production-cutover.sh --target production --stage ses-domain'],
      ['p2-3b', '[password on stdin] scripts/ses-sender-cutover.sh --target production'],
      ['p2-6a', 'scripts/production-cutover.sh --target production --stage window'],
      ['p2-9b', 'scripts/production-cutover.sh --target production --stage rehearsal'],
      ['p2-9e', 'scripts/production-cutover.sh --target production --stage window'],
    ]) expect(steps.get(id), id).toBe(cmd);
    // Defect caught: the sender cutover's own deploy refused only after it has
    // paused mail and retired the old sender.
    const order = [...steps.keys()];
    expect(steps.get(order[order.indexOf('p2-3b') - 1]!)).toBe('scripts/verify-production-release.sh');
  });

  // Defect caught: the certificate's expiry read before the host has reported
  // it, so a good certificate stops the run.
  it('gives the host five minutes to report a new certificate before reading its expiry', () => {
    const ok = (at: string) => `| ${at} | ${at} | production | p2-5b | x | ok |  |`;
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-1', '--to-step', 'p2-1']);
    // Issued far enough ahead that the five minutes alone put the read past the
    // hour a run waits for, so it is deferred rather than waited out here.
    const issued = new Date(Date.now() + 59 * 60_000).toISOString().slice(0, 19);
    writeFileSync(logReal, `${log().trimEnd()}\n${ok(`${issued}Z`)}\n`);
    const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5c', '--to-step', 'p2-5c']);
    expect(r.out).toMatch(/Deferred: p2-5c /);
    expect(firstCall(/verify-cwagent-metrics/)).toBe(-1);
  });

  // Defect caught: pass 3's battery drifting from pass 1's reads, or still
  // expecting the site live while production rests behind the notice.
  it('runs pass 1\'s section-1 reads again in pass 3, with the notice expected on', () => {
    const pass1 = listed(spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout);
    const pass3 = listed(dryPass('3').stdout);
    // p07d, the dry run of going live, proved nothing and is not a step.
    expect(pass1.has('p07d')).toBe(false);
    for (const letter of 'bceghijklmno') {
      expect(pass1.get(`p07${letter}`), letter).toBeDefined();
      const want = pass1.get(`p07${letter}`)!.replace('--expect-live', '--expect-notice');
      expect(pass3.get(`p3-3-${letter}`), `p3-3-${letter}`).toBe(want);
    }
    expect(pass3.get('p3-3-l')).toContain('--expect-notice');
  });

  // Defect caught: the one real-money test before launch runs out of order
  // (a donation before the live key is in and payments armed, or after the
  // restore drills that should hold it), is read with a test-mode flow that
  // refuses the live key, or leaves payments taking real money on a database
  // the final load throws away. Going dark again matters because the final
  // load resets the pause: a host left armed would then take real money
  // unpaused until the load's own pause step.
  it('runs the one live $10 test after the first administrator, armed only while paused, and ends dark with the live key kept', () => {
    const ids = [...dryPass('3').stdout.matchAll(/^ {2}(p3-\S+) /gm)].map((m) => m[1]);
    const pass3 = listed(dryPass('3').stdout);
    const live = ['p3-4d', 'p3-4e', 'p3-4f', 'p3-4g', 'p3-4g1', 'p3-4h', 'p3-4i', 'p3-4j', 'p3-4k', 'p3-4l', 'p3-4m', 'p3-4n'];
    expect(ids.slice(ids.indexOf('p3-4c') + 1, ids.indexOf('p3-6a'))).toEqual(live);
    expect(pass3.get('p3-4d')).toMatch(/bringup-status\.sh --target production/);
    expect(pass3.get('p3-4e')).toBe('scripts/create-stripe-endpoint.sh --target production --mode live --verify');
    expect(pass3.get('p3-4f')).toMatch(/scripts\/activate-payments\.sh --target production --profile footbag-operator$/);
    expect(pass3.get('p3-4g1')).toMatch(/payments-pause\.sh --target production --pause /);
    expect(pass3.get('p3-4h')).toBe('scripts/arming.sh --target production --switch payments --state armed --profile footbag-operator');
    expect(pass3.get('p3-4i')).toMatch(/payments-pause\.sh --target production --resume /);
    expect(pass3.get('p3-4j')).toMatch(/verify-payment-flows\.sh .*--flow live-canary --since \{SINCE<p3-4i\}$/);
    expect(pass3.get('p3-4k')).toMatch(/payments-pause\.sh --target production --pause /);
    expect(pass3.get('p3-4l')).toBe('scripts/create-stripe-endpoint.sh --target production --mode live --verify --expect-disabled');
    expect(pass3.get('p3-4m')).toBe('scripts/arming.sh --target production --switch payments --state dark --profile footbag-operator');
    // The key is not deactivated: launch day arms with it and replaces nothing.
    expect([...pass3.values()].some((cmd) => cmd.includes('--deactivate'))).toBe(false);
    const body = readFileSync(SCRIPT, 'utf-8');
    expect(body).toMatch(/'p3-4n\|read\|cred\|stdout=\^ 3\\\. Payments \+N-A \+payments dark \.\*SSM key: live,\|/);
  });

  // Defect caught: two steps of one pass sharing an id, so the log row of one
  // reads as the other's, a resume starts at the wrong one, and a step that
  // needs one is satisfied by the other.
  it('gives every step of every pass an id of its own', () => {
    for (const args of [['staging'], ['production'], ...LATER_PASSES]) {
      const out = spawnSync('bash', [SCRIPT, '--target', ...args, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
      const ids = [...out.matchAll(/^ {2}([ps]\S+) /gm)].map((m) => m[1]);
      expect(ids.length, args.join(' ')).toBeGreaterThan(10);
      expect(ids.filter((id, i) => ids.indexOf(id) !== i), args.join(' ')).toEqual([]);
    }
  });

  it('refuses a later pass on staging and a pass it does not know', () => {
    for (const args of [['--target', 'staging', '--pass', '2'], ['--target', 'staging', '--pass', '4'], ['--target', 'production', '--pass', '7']]) {
      const r = spawnSync('bash', [SCRIPT, ...args, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
      expect(r.status, args.join(' ')).toBe(2);
    }
  });

  // Defect caught: a later pass's rows landing in pass 1's section, so its
  // re-run of a step reads as pass 1's; or a stop's resume line dropping the
  // pass, so the resume runs pass 1 instead.
  it('writes under its own section and resumes within its own pass', () => {
    writeRules([{ match: 'scripts/ses-sender-cutover.sh *', codes: [1] }]);
    const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-3a', '--to-step', 'p2-3g']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/--target production --pass 2 --from-step p2-3b --to-step p2-3g/);
    const text = log();
    expect(text).toMatch(/^## 10\. Production-readiness sitting, pass 2$/m);
    expect(text).not.toMatch(/^## 9\. /m);
    expect(text.indexOf('| production | p2-3a |')).toBeGreaterThan(text.indexOf('## 10. Production-readiness sitting, pass 2'));
  });

  // Defect caught: a step that stands on two others run once one of them is
  // done, because only its last-named need is kept.
  it('skips a step while any one of the steps it needs is not done', () => {
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-1', '--to-step', 'p2-1']);
    // Origin TLS recorded done to its last step; the cookie read never ran.
    writeFileSync(logReal, `${log().trimEnd()}\n| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | p2-5k | scripts/production-cutover.sh --target production --stage nip-io-removal | ok |  |\n`);
    const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-8b', '--to-step', 'p2-8b']);
    expect(r.status, r.out).toBe(3);
    expect(rows().find((c) => c[3] === 'p2-8b')?.[5]).toBe('skipped (needs p2-8a)');
    expect(r.out).not.toMatch(/\(yes\/no/);
  });

  // Defect caught: the window and the rehearsal run before the origin hop is
  // encrypted, because they stand on an earlier origin step than the last, so
  // every step up to the nip.io removal done but that one still opens them.
  it('skips everything that stands on origin TLS until its last step is done, and ends pending', () => {
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-1', '--to-step', 'p2-1']);
    const ok = (id: string) => `| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | ${id} | x | ok |  |`;
    writeFileSync(logReal, `${log().trimEnd()}\n${['p2-5a', 'p2-5b', 'p2-5c', 'p2-5d', 'p2-5e', 'p2-5f', 'p2-5g', 'p2-5h', 'p2-5j'].map(ok).join('\n')}\n`);
    const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-6a', '--to-step', 'p2-9g']);
    expect(r.status, r.out).toBe(3);
    const passed = rows().filter((c) => /^p2-[6-9]/.test(c[3]));
    expect(passed.length).toBeGreaterThan(12);
    for (const c of passed) expect(c[5], c[3]).toMatch(/^skipped \(needs .*\bp2-5k\b/);
    expect(firstCall(/production-cutover\.sh --target production --stage window/)).toBe(-1);
    expect(firstCall(/^deploy_to_aws\.sh/)).toBe(-1);
  });

  // Defect caught: a resumed run starting inside the Stripe test-mode stretch
  // asks for checkouts, renewals and rotations against a host that holds no
  // test key or is not armed, and its yes rows read as proof of payments that
  // never ran.
  it('skips the Stripe test-mode steps until the test key is installed and payments armed', () => {
    const ok = (id: string) => `| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | ${id} | x | ok |  |`;
    sit(['--target', 'production', '--from-step', 'p21f', '--to-step', 'p21f']);
    expect(rows().find((c) => c[3] === 'p21f')?.[5]).toBe('skipped (needs p21d p21e)');
    // Every step of the stretch: one left out runs on a host the stretch never
    // set up.
    for (const id of ['p21g', 'p21i','p21j', 'p21k0', 'p21k', 'p21l0', 'p21l1', 'p21l', 'p21m0', 'p21m', 'p21n0', 'p21n1', 'p21n',
      'p21f2']) {
      sit(['--target', 'production', '--from-step', id, '--to-step', id]);
      expect(rows().filter((c) => c[3] === id).at(-1)?.[5], id).toMatch(/^skipped \(needs p21d p21e/);
    }
    writeFileSync(logReal, `${log().trimEnd()}\n${ok('p21d')}\n`);
    sit(['--target', 'production', '--from-step', 'p21f', '--to-step', 'p21f']);
    expect(rows().filter((c) => c[3] === 'p21f').at(-1)?.[5]).toBe('skipped (needs p21e)');
    writeFileSync(logReal, `${log().trimEnd()}\n${ok('p21e')}\n`);
    // The act is shown and Enter carries on to its read.
    const r = sit(['--target', 'production', '--from-step', 'p21f', '--to-step', 'p21f'], ['']);
    expect(r.status, r.out).toBe(0);
    expect(rows().filter((c) => c[3] === 'p21f').at(-1)?.[5]).toBe('ok');
    // The renewal and dunning steps act on the member and clock p21i linked,
    // and the dunning read judges the rehearsal p21k0 ran: without it the read
    // finds no dunned subscription and fails for a reason that is not a defect.
    for (const [id, needs] of [['p21j', 'p21i'], ['p21k0', 'p21i'], ['p21k', 'p21k0']] as const) {
      sit(['--target', 'production', '--from-step', id, '--to-step', id]);
      expect(rows().filter((c) => c[3] === id).at(-1)?.[5], id).toBe(`skipped (needs ${needs})`);
    }
  });

  // Defect caught: the test endpoint disabled, payments turned off and the key
  // taken away while a checkout's expiry or the night's reconciliation is still
  // to come, after which neither read can ever pass.
  it('does not close the test-mode stage while a read that needs it open is deferred', () => {
    // Finished this minute, so the two hours and five from the top of the hour
    // leave more than one to run.
    const now = `${new Date(pinClock('12:20')).toISOString().slice(0, 19)}Z`;
    const ok = (id: string) => `| ${now} | ${now} | production | ${id} | x | ok |  |`;
    writeFileSync(logReal, `${LOG_HEAD}\n## 9. Production-readiness sitting\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n${['p21d', 'p21e', 'p21f'].map(ok).join('\n')}\n`);
    const r = sit(['--target', 'production', '--from-step', 'p21f2', '--to-step', 'p22f'], ['']);
    expect(r.status, r.out).not.toBe(0);
    expect(rows().find((c) => c[3] === 'p21f2' && /^deferred/.test(c[5])), r.out).toBeDefined();
    // Defect caught: a resume that runs on past the close into the host
    // restore and the instance replacement already done.
    expect(r.out).toMatch(/Deferred: p21f2 .* --from-step p21f2 --to-step p22a\./);
    const closing = (id: string) => rows().find((c) => c[3] === id)?.[5];
    for (const id of ['p22c', 'p22d', 'p22e', 'p22f']) expect(closing(id) ?? 'not reached', id).toMatch(/^(skipped|not reached)/);
    expect(firstCall(/arming\.sh .*--state dark|activate-payments\.sh .*--deactivate/)).toBe(-1);
  });

  // Defect caught: one of the four reads left out of what the close waits on,
  // so a resume at the close ends the stage with that read never taken; or a
  // later part of the close run though the part before it was not; or the
  // payload file written while the stage is still open, so that the next
  // rebuild's deploy refuses the uncommitted file with the site down.
  it('leaves the test-mode stage open, and writes no payload file, in a run that starts at its close', () => {
    const r = sit(['--target', 'production', '--from-step', 'p22c', '--to-step', 'p22a'], ['']);
    expect(r.status, r.out).toBe(3);
    const result = (id: string) => rows().find((c) => c[3] === id)?.[5];
    expect(['p22c', 'p22d', 'p22e', 'p22f', 'p22a'].map(result)).toEqual([
      'skipped (needs p21f2)', 'skipped (needs p21f2 p22c)', 'skipped (needs p22d)', 'skipped (needs p22e)', 'skipped (needs p22f)',
    ]);
    expect(stepCalls()).toEqual([]);
  });

  // Defect caught: the close never made even once every read it waits on has
  // passed, so production is left holding a test key with payments armed.
  it('closes the test-mode stage in the run that takes its reads, and resumes a stopped close at the first of them', () => {
    const old = '2026-11-24T01:00:00Z';
    const ok = (id: string) => `| ${old} | ${old} | production | ${id} | x | ok |  |`;
    writeFileSync(logReal, `${LOG_HEAD}\n## 9. Production-readiness sitting\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n${['p21d', 'p21e', 'p21f', 'p21y'].map(ok).join('\n')}\n`);
    writeRules([
      { match: 'scripts/arming.sh --target production --switch payments --state dark*', codes: [1, 0] },
      {
        match: 'scripts/bringup-status.sh --target production *',
        stdout: ' 2. Terraform        DONE  x\\n 3. Payments         N-A   payments dark. SSM key: placeholder, production-live marker: false\\n 4. Backup pipeline  DONE  x\\n 8. Deployed runtime DONE  x',
      },
    ]);
    const stopped = sit(['--target', 'production', '--from-step', 'p21f2', '--to-step', 'p22f'], ['']);
    expect(stopped.out).toMatch(/VERDICT: STOPPED AT p22d/);
    expect(stopped.out).toMatch(/--from-step p21f2/);
    const r = sit(['--target', 'production', '--from-step', 'p21f2', '--to-step', 'p22f'], ['']);
    expect(r.status, r.out).toBe(0);
    expect(firstCall(/activate-payments\.sh .*--deactivate/)).toBeGreaterThan(firstCall(/arming\.sh .*--switch payments --state dark/));
  });

  // Defect caught: email armed on a host whose fresh-instance drill, which
  // needs it dark, has not passed; or the archive walk opened before the origin
  // hop is encrypted.
  it('arms email only after the host drills, and reads the archive cookies only once the origin is closed', () => {
    const ids = [...dryPass('2').stdout.matchAll(/^ {2}(p\S+) /gm)].map((m) => m[1]);
    expect(ids.indexOf('p2-3e')).toBe(ids.indexOf('p2-5d') + 1);
    expect(ids.indexOf('p2-3f')).toBe(ids.indexOf('p2-3e') + 1);
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-3e', '--to-step', 'p2-3f']);
    expect(rows().find((c) => c[3] === 'p2-3e')?.[5]).toBe('skipped (needs p2-5d)');
    expect(firstCall(/arming\.sh .*--switch email --state armed/)).toBe(-1);
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-8a', '--to-step', 'p2-8a']);
    expect(rows().find((c) => c[3] === 'p2-8a')?.[5]).toBe('skipped (needs p2-5k)');
  });

  // Defect caught: the probe the live screening service alone refuses run with
  // its switch off, where it passes on nothing.
  it.each([['3', 'p3-2q1', 'p3-2r']])('reads URL screening armed in pass %s before its probe', (pass, read, probe) => {
    const ids = [...dryPass(pass).stdout.matchAll(/^ {2}(p\S+) /gm)].map((m) => m[1]);
    expect(ids.indexOf(read)).toBeGreaterThan(-1);
    expect(ids.indexOf(read)).toBe(ids.indexOf(probe) - 1);
    writeRules([{
      match: 'scripts/arming.sh --target production --switch url_screening --status*',
      stdout: 'tfvars (x.tfvars): url_screening_armed = armed\\nSSM  (/footbag/production/app/url_screening_armed): dark',
    }]);
    const r = sit(['--target', 'production', '--pass', pass, '--from-step', read, '--to-step', read]);
    expect(r.out).toMatch(new RegExp(`VERDICT: STOPPED AT ${read}`));
  });

  describe('the fresh-instance proof, read from the log', () => {
    const DRILL = ['p90m', 'p90n', 'p90o', 'p90q', 'p90q1', 'p90q2', 'p90q3'];
    const head = '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n';
    const row = (id: string, at: string, result = 'ok') => `| ${at} | ${at} | production | ${id} | x | ${result} |  |\n`;
    // The certificate issued on the 10th; the pass-1 drill rows as given.
    const write = (drill: string) => writeFileSync(logReal, `${LOG_HEAD}\n## 9. Production-readiness sitting\n\n${head}${drill}\n## 10. Production-readiness sitting, pass 2\n\n${head}${row('p2-5b', '2026-12-10T12:00:00Z')}`);

    // Defect caught: a yes typed at the terminal standing in for the drill, so
    // port 80 closes with no rebuilt host ever shown to serve the certificate.
    it('passes, asking nothing, when the whole drill passed after the certificate was issued', () => {
      write(DRILL.map((id, n) => row(id, `2026-12-11T${String(10 + n).padStart(2, '0')}:00:00Z`)).join(''));
      const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5d', '--to-step', 'p2-5d']);
      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toMatch(/\(yes\/no/);
      expect(rows().at(-1)!.slice(3, 6)).toEqual(['p2-5d', '-', 'ok']);
      expect(stepCalls()).toEqual([]);
    });

    // Defect caught: a drill run before the certificate existed, when the
    // rebuild had nothing to restore, taken as proof that it restores one.
    it('stops when the drill last passed before the certificate was issued', () => {
      write(DRILL.map((id) => row(id, '2026-12-09T10:00:00Z')).join(''));
      const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5d', '--to-step', 'p2-5e']);
      expect(r.status).toBe(1);
      expect(r.out).toMatch(/VERDICT: STOPPED AT p2-5d/);
      expect(r.out).toMatch(/p90m last passed at 2026-12-09T10:00:00Z, before p2-5b finished at 2026-12-10T12:00:00Z/);
      expect(firstCall(/set-terraform-gate/)).toBe(-1);
    });

    // Defect caught: a drill whose later rows failed or never ran (the
    // database restore onto the rebuilt host, its pages read) passed on the
    // rebuild alone.
    it.each([['failed (exit 1)'], ['deferred (not due until 10:00:00Z 2026-12-12)']])('stops when a drill row reads %j', (result) => {
      write(DRILL.map((id) => row(id, '2026-12-11T10:00:00Z', id === 'p90q3' ? result : 'ok')).join(''));
      const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5d', '--to-step', 'p2-5d']);
      expect(r.status).toBe(1);
      expect(r.out).toMatch(/pass 1's p90q3 reads/);
    });

    it('stops when a drill row never ran', () => {
      write(DRILL.filter((id) => id !== 'p90q1').map((id) => row(id, '2026-12-11T10:00:00Z')).join(''));
      const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5d', '--to-step', 'p2-5d']);
      expect(r.status).toBe(1);
      expect(r.out).toMatch(/pass 1's p90q1 has never run/);
    });
  });

  // Defect caught: the plaintext port closed, or the hop switched, with no
  // fresh instance proved to restore the certificate, after which a rebuilt
  // host answers every visitor with 502.
  it('holds the certificate-dependent origin steps until the fresh-instance proof is answered', () => {
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-1', '--to-step', 'p2-1']);
    const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5e', '--to-step', 'p2-5h']);
    expect(r.status, r.out).toBe(3);
    for (const id of ['p2-5e', 'p2-5f']) expect(rows().find((c) => c[3] === id)?.[5], id).toBe('skipped (needs p2-5d)');
    expect(rows().find((c) => c[3] === 'p2-5g')?.[5]).toBe('skipped (needs p2-5f)');
    expect(rows().find((c) => c[3] === 'p2-5h')?.[5]).toBe('skipped (needs p2-5g)');
    expect(firstCall(/set-terraform-gate\.sh .*--gate (enable_origin_https|close_origin_port_80|enable_origin_cert_alarm)/)).toBe(-1);
    expect(firstCall(/--force-renewal/)).toBe(-1);
  });
});

describe('the production steps around email, the zero-logins gate and the archive', () => {
  const dry = () => spawnSync('bash', [SCRIPT, '--target', 'production', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
  const order = (out: string) => [...out.matchAll(/^ {2}(p\d+[a-z]\d*|p\d+) /gm)].map((m) => m[1]);

  // Defect caught: the email checks run as the operator account, which the
  // email script refuses outright, so the outbox and bounce steps can only
  // fail; or the outbox check still asking for an inbox to find the message
  // in, rather than proving the send by its MessageId.
  it('runs both email checks as the production runtime role, proving the outbox by its MessageId', () => {
    const out = dry();
    // The outbox check, the bounce probe and the suppression proof.
    const email = out.split('\n').filter((l) => /verify-prod-email\.sh/.test(l));
    expect(email.length).toBe(3);
    for (const l of email) {
      expect(l).toMatch(/--profile footbag-production-runtime/);
      expect(l).not.toMatch(/--profile footbag-operator/);
      // Defect caught: no principal that can read the identity, so the check
      // refuses and the bounce domain is never judged.
      expect(l).toMatch(/--read-profile footbag-operator/);
    }
    expect(out).toMatch(/^ {2}p08d +once +\[password on stdin\] scripts\/verify-prod-email\.sh --profile footbag-production-runtime --read-profile footbag-operator --outbox$/m);
    // The bounce probe follows at once: no question about the outbox message
    // stands between them.
    expect(order(out).indexOf('p08e')).toBe(order(out).indexOf('p08d') + 1);
  });

  // Defect caught: a staging or production step that still asks the operator
  // to find, confirm or judge an email, when AWS's own records prove delivery.
  // Only the subscription confirmation walks (s03, p10f) handle mail, since
  // only a person can click their links, and they ask nothing about an
  // email's arrival.
  it('leaves no staging or production step asking about an inbox, an arrival, Show original or Gmail', () => {
    for (const args of [['staging'], ['production', '--pass', '1'], ...LATER_PASSES]) {
      const out = spawnSync('bash', [SCRIPT, '--target', ...args, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
      // A send's own --inbox argument names where it goes, and asks nothing.
      const steps = out.split('\n').filter((l) => /^ {2}[ps]\d/.test(l)).map((l) => l.replace(/ --inbox \S+/, ''));
      expect(steps.length, args.join(' ')).toBeGreaterThan(0);
      // An arrival counts only in a sentence about mail or a message: a
      // payment webhook arriving (the Stripe test-mode question) is not one.
      const asking = steps.filter((l) => /inbox|mailbox|(e?mail|message)[^.?]*arriv|Show original|Gmail/i.test(l));
      expect(asking, args.join(' ')).toEqual([]);
    }
  });

  // Defect caught: the alarm-mail proof judged from a window opening after the
  // test raises, so it can never see their notices; or from one opening at the
  // wrong step.
  it('proves the alarm test raises from AWS, from the time the first raise step started', () => {
    writeFileSync(logReal, LOG_HEAD + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      '| 2026-11-10T10:00:00Z | 2026-11-10T10:01:00Z | production | p94g | scripts/send-test-alarm.sh --target production | ok |  |',
      '| 2026-11-10T10:02:00Z | 2026-11-10T10:03:00Z | production | p94h | scripts/send-test-alarm.sh --target production | ok |  |',
      '',
    ].join('\n'));
    const r = sit(['--target', 'production', '--from-step', 'p94i', '--to-step', 'p94i']);
    expect(r.status, r.out).toBe(0);
    const proof = stepCalls().map((c) => c.call);
    expect(proof).toHaveLength(1);
    expect(proof[0]).toMatch(/^scripts\/verify-alarm-mail\.sh --target production --since 2026-11-10T10:00:00Z --cycle /);
  });

  // Defect caught: an alarm raised whose mail nothing then checks, or a mail
  // waited for from an alarm nothing raised.
  it('checks the mail of exactly the alarms the two raise steps raise', () => {
    const words = (id: string) => dry().match(new RegExp(`^ {2}${id} +(.*)$`, 'm'))![1]!.split(' ');
    const named = (id: string, flag: string, region = '') =>
      words(id).flatMap((w, i, all) => (all[i - 1] === flag ? [w + region] : []));
    expect(named('p94i', '--cycle').sort()).toEqual([...named('p94g', '--alarm'), ...named('p94h', '--alarm', '@us-west-2')].sort());
    expect(named('p94i', '--cycle-prefix').sort()).toEqual(named('p94g', '--alarm-prefix').sort());
    expect(named('p94g', '--alarm-prefix')).toContain('footbag-production-container-');
  });

  // Defect caught: the unexplained-alarm read judging against runs from before
  // the drill began, or the drill's own run missing from the windows, so its
  // own alarms read as unexplained; a staging run in the same stretch left out,
  // so an account-wide alarm it tripped reads as unexplained on production; or
  // a read's run widening the windows, so an alarm nothing in the drill caused
  // is excused by a check that changed nothing.
  it('hands the unexplained-alarm read the runs since the restore began that change something, the restore and the other environment\'s included', () => {
    writeFileSync(logReal, LOG_HEAD + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      '| 2026-11-10T09:00:00Z | 2026-11-10T09:10:00Z | production | p90e | scripts/earlier.sh | ok |  |',
      '| 2026-11-10T10:00:00Z | 2026-11-10T10:20:00Z | production | p90f | scripts/restore-host.sh --target production | ok |  |',
      '| 2026-11-10T10:21:00Z | 2026-11-10T10:22:00Z | staging | s01c | scripts/other-target.sh | ok |  |',
      '| 2026-11-10T10:23:00Z | 2026-11-10T10:24:00Z | production | p90g | - | ok |  |',
      '| 2026-11-10T10:25:00Z | 2026-11-10T10:30:00Z | production | p90h | scripts/bootstrap-host.sh --target production --status | ok |  |',
      '| 2026-11-10T10:31:00Z | 2026-11-10T10:40:00Z | production | p90l | scripts/restore-host.sh --target production --delete-old | ok |  |',
      '',
    ].join('\n'));
    // The stand-in keeps a copy of the windows file the step was handed,
    // since the run removes its scratch directory on the way out.
    const kept = join(dir, 'windows.kept');
    writeRules([{ match: 'scripts/verify-alarm-mail.sh *', codes: [0] }]);
    const verify = join(root, 'scripts', 'verify-alarm-mail.sh');
    writeFileSync(verify, `#!/usr/bin/env bash\nprev=""; for a in "$@"; do [[ "$prev" == --windows-file ]] && cp "$a" ${JSON.stringify(kept)}; prev="$a"; done\n${STUB.split('\n').slice(1).join('\n')}`);
    chmodSync(verify, 0o755);
    const r = sit(['--target', 'production', '--from-step', 'p90k', '--to-step', 'p90k']);
    expect(r.status, r.out).toBe(0);
    const call = stepCalls().map((c) => c.call)[0];
    expect(call).toMatch(/^scripts\/verify-alarm-mail\.sh --target production --since 2026-11-10T10:00:00Z --windows-file \S+ --unexplained footbag-production-iam-write footbag-production-alerting-disabled footbag-production-break-glass-host-access$/);
    expect(readFileSync(kept, 'utf-8')).toBe([
      '2026-11-10T10:00:00Z 2026-11-10T10:20:00Z p90f',
      '2026-11-10T10:21:00Z 2026-11-10T10:22:00Z s01c',
      '2026-11-10T10:31:00Z 2026-11-10T10:40:00Z p90l',
      '',
    ].join('\n'));
  });

  // Defect caught: the drill's site-record read run before its drill, or
  // without it and so judged on no start time.
  it('reads the break-glass drill\'s site record from production, after the drill', () => {
    const out = dry();
    const ids = order(out);
    expect(ids.indexOf('p14a1')).toBe(ids.indexOf('p14a') + 1);
    for (const [read, drill] of [['p14a1', 'p14a']]) {
      expect(out).toMatch(new RegExp(`^ {2}${read} +read\\+mail +\\[password on stdin\\] scripts/host-diagnostics\\.sh --target production alarm-events --since \\{SINCE<${drill}\\} --alarm footbag-production-break-glass-host-access$`, 'm'));
    }
    writeFileSync(logReal, LOG_HEAD + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      '',
    ].join('\n'));
    const r = sit(['--target', 'production', '--from-step', 'p14a1', '--to-step', 'p14a1']);
    expect(rows().find((c) => c[3] === 'p14a1')?.[5]).toBe('skipped (needs p14a)');
    expect(firstCall(/alarm-events/)).toBe(-1);
    expect(r.out).not.toMatch(/no start time recorded/);
  });

  // Defect caught: the signing read pointed at a resolver's cached answer,
  // or at no nameserver, so it cannot judge the records Route 53 serves.
  it('reads Google signing against the first Route 53 nameserver', () => {
    const tf = join(dir, 'tf-stub.sh');
    writeFileSync(tf, '#!/usr/bin/env bash\n[[ "$*" == *"output -json route53_name_servers"* ]] && { echo \'["ns-1.awsdns-01.org","ns-2.awsdns-02.com"]\'; exit 0; }\nexit 1\n');
    chmodSync(tf, 0o755);
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-4a', '--to-step', 'p2-4a'], [], { env: { TF_OUTPUT_BIN: tf } });
    expect(stepCalls().map((c) => c.call)).toEqual([
      'scripts/verify-mail-records.sh --stage signing --nameserver ns-1.awsdns-01.org --resolver 8.8.8.8 --tfvars terraform/production/terraform.tfvars',
    ]);
  });

  // Defect caught: a run that stops while the zero-logins gate is on leaves an
  // alarm armed that exists only for this fire test.
  it('turns the zero-logins gate off, asking nothing first, when the run stops before p13o', () => {
    writeRules([{ match: 'scripts/send-test-alarm.sh --target production --status --expect ALARM *', codes: [3] }]);
    const r = sit(['--target', 'production', '--from-step', 'p13m', '--to-step', 'p13o'], []);
    expect(r.status).toBe(1);
    // Defect caught: a resume at the read, whose alarm the stop disarmed, so
    // it waits four hours for an alarm that cannot fire.
    expect(r.out).toMatch(/--from-step p13m /);
    // Defect caught: a yes asked before a gate-off that asks for its own APPLY.
    expect(r.out).not.toMatch(/yes\/no/);
    expect(r.out).toMatch(/VERDICT: STOPPED AT p13n/);
    const gateOff = 'scripts/set-terraform-gate.sh --target production --gate enable_cutover_login_alarm --state off';
    expect(calls().map((c) => c.call)).toContain(gateOff);
    // The step stays failed: turning the gate off proves nothing about the alarm.
    expect(rows().find((c) => c[3] === 'p13n')![5]).toMatch(/^failed/);
  });

  // Defect caught: a run ended by --to-step between p13m and p13o, with no
  // step failed, leaves the fire test's alarm armed with nothing said.
  it('turns the zero-logins gate off when the run ends inside the fire test', () => {
    const r = sit(['--target', 'production', '--from-step', 'p13m', '--to-step', 'p13m'], []);
    const gateOff = 'scripts/set-terraform-gate.sh --target production --gate enable_cutover_login_alarm --state off';
    expect(calls().map((c) => c.call), r.out).toContain(gateOff);
    expect(rows().find((c) => c[3] === 'p13o')?.[5]).toBe('ok');
  });

  // Defect caught: a stop after the gate went on again reading an earlier
  // turning-off as the last, and leaving the alarm armed; or a stop after it
  // was turned off for good turning it off once more.
  it('reads the gate by its latest turning on or off', () => {
    const row = (id: string, at: string) => `| ${at} | ${at} | production | ${id} | x | ok |  |`;
    const gateOffs = () => calls().filter((c) => /--gate enable_cutover_login_alarm --state off/.test(c.call)).length;
    const section = `${LOG_HEAD}\n## 9. Production-readiness sitting\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n`;
    const on = [row('p13m', '2026-11-10T10:00:00Z'), row('p13o', '2026-11-10T11:00:00Z'), row('p13m', '2026-11-10T12:00:00Z')];
    writeFileSync(logReal, `${section}${on.join('\n')}\n`);
    sit(['--target', 'production', '--from-step', 'p13q', '--to-step', 'p13q'], ['']);
    expect(gateOffs()).toBe(1);
    rmSync(stubLog, { force: true });
    writeFileSync(logReal, `${section}${[...on, row('p13o', '2026-11-10T13:00:00Z')].join('\n')}\n`);
    sit(['--target', 'production', '--from-step', 'p13q', '--to-step', 'p13q'], ['']);
    expect(gateOffs()).toBe(0);
  });

  // Defect caught: a step that signs in run between arming the alarm and
  // reading it, which starts its two quiet hours again.
  it('runs nothing between arming the zero-logins alarm and reading that it fired, then turns it off', () => {
    const ids = order(dry());
    expect(ids.slice(ids.indexOf('p13m'), ids.indexOf('p13m') + 4)).toEqual(['p13m', 'p13n', 'p13o', 'p13q']);
  });

  // Defect caught: a sitting that replaces a login key, signing everyone out
  // half way, when a login key is replaced only for cause.
  it.each([['staging', '1'], ['production', '1'], ...LATER_PASSES.map((p) => [p[0], p[2]])])('replaces no login key on %s in pass %s', (target, pass) => {
    const r = spawnSync('bash', [SCRIPT, '--target', target, '--pass', pass, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.status, r.stderr).toBe(0);
    expect([...r.stdout.matchAll(/^ {2}[ps]\d\S* /gm)].length).toBeGreaterThan(5);
    expect(r.stdout.split('\n').filter((l) => /rotate-jwt|session_secret rotate/.test(l))).toEqual([]);
  });

  it('leaves the gate alone when the gate was never turned on', () => {
    // Defect caught: a stop running the gate-off when no p13m turned the gate
    // on, changing the values file for nothing.
    writeRules([{ match: 'scripts/send-test-alarm.sh --target production --status --expect ALARM *', codes: [3] }]);
    // A log with no p13m row: the gate was never turned on by this pass.
    writeFileSync(logReal, LOG_HEAD);
    sit(['--target', 'production', '--from-step', 'p13n', '--to-step', 'p13o'], []);
    expect(calls().some((c) => /--gate enable_cutover_login_alarm --state off/.test(c.call))).toBe(false);
  });

  // Defect caught: the zero-logins wait shorter than the alarm's two clean
  // hours after the sign-in a few steps earlier, so the step times out on a
  // healthy alarm.
  // Defect caught: production's fresh-instance bootstrap refused forever by
  // the backup alarms its missing database raises, or its snapshot restore
  // let through backup alarms that mean a real backup failure.
  it('lets the backup alarms through only around the fresh instance\'s bootstrap', () => {
    const lines = dry().split('\n');
    const around = (id: string) => {
      const k = lines.findIndex((l) => new RegExp(`^ {2}${id} `).test(l));
      expect(k, id).toBeGreaterThan(1);
      return { before: lines[k - 2], after: lines[k + 1] };
    };
    const fresh = around('p90n');
    expect(fresh.before).toMatch(/before +scripts\/check-env-health\.sh --target production --allow-site-down --fresh-instance --alarms-only --report-burst --wait-minutes 15$/);
    expect(fresh.after).toMatch(/after +scripts\/check-env-health\.sh --target production --alarms-only --report-burst --wait-minutes 25$/);
    const restore = around('p90f');
    expect(restore.before).toMatch(/before +scripts\/check-env-health\.sh --target production --allow-site-down --alarms-only --report-burst --wait-minutes 15$/);
    expect(restore.after).toMatch(/after +scripts\/check-env-health\.sh --target production --alarms-only --report-burst --wait-minutes 10$/);
  });

  // Defect caught: an alarm wait that ends before the alarm can have changed
  // state, so a healthy check reads as a failure and stops the sitting, or a
  // wait with no room for CloudWatch's own evaluation delay. Each wait is held
  // to twice the alarm's evaluation window as the production Terraform
  // declares it (period times evaluation periods), so a later change to the
  // alarm moves the floor with it.
  it('waits at least twice each alarm\'s evaluation window before judging it', () => {
    const blocks = readFileSync(join(process.cwd(), 'terraform', 'production', 'cloudwatch.tf'), 'utf-8')
      .split('resource "aws_cloudwatch_metric_alarm"');
    // The window of an alarm declared with one metric; an alarm built from a
    // metric expression declares its period per query and is not held here.
    const windowMinutes = (alarm: string): number | undefined => {
      const suffix = alarm.replace(/^footbag-production-/, '');
      const block = blocks.find((b) => new RegExp(`alarm_name\\s*=\\s*"\\$\\{local\\.prefix\\}-${suffix}"`).test(b));
      expect(block, `${alarm} is declared in the production Terraform`).toBeDefined();
      const period = block!.match(/\n\s*period\s*=\s*(\d+)/);
      const periods = block!.match(/\n\s*evaluation_periods\s*=\s*(\d+)/);
      return period && periods ? (Number(period[1]) * Number(periods[1])) / 60 : undefined;
    };
    const lines = dry().split('\n');
    for (const id of ['p13i', 'p13n']) {
      const line = lines.find((l) => new RegExp(`^ {2}${id} `).test(l))!;
      const wait = Number(line.match(/--wait-minutes (\d+)/)![1]);
      const held = [...line.matchAll(/--alarm (\S+)/g)]
        .map((m) => [m[1], windowMinutes(m[1])] as const)
        .filter((e): e is readonly [string, number] => e[1] !== undefined);
      expect(held.length, `${id} names an alarm whose window the Terraform declares`).toBeGreaterThan(0);
      for (const [a, w] of held) expect(wait, `${id} waits ${wait} minutes for ${a} (window ${w})`).toBeGreaterThanOrEqual(2 * w);
    }
  });

  // Defect caught: the zero-logins alarm proved only by going off on an idle
  // host, which it does whether or not its filter matches a real sign-in.
  it('proves a real sign-in is counted, after the gate is off again', () => {
    const ids = order(dry());
    expect(ids.indexOf('p13q')).toBeGreaterThan(ids.indexOf('p13o'));
    expect(dry()).toMatch(/^ {2}p13q +read\+act +scripts\/send-test-alarm\.sh --target production --status --metric LoginSuccessCount --wait-minutes \d+$/m);
  });

  // Defect caught: a person's act asked about afterwards instead of read, so
  // a yes stands in for what the read would have shown; or the act's read
  // failing and the run carrying on.
  it('shows an act and waits for Enter, then lets its read decide the step, asking no question', () => {
    writeRules([{ match: 'scripts/send-test-alarm.sh *--metric*', codes: [0], stdout: 'READ-RAN-MARKER' }]);
    const ok = sit(['--target', 'production', '--from-step', 'p13q', '--to-step', 'p13q'], ['']);
    expect(ok.status, ok.out).toBe(0);
    expect(ok.out).toMatch(/Sign out of production, then sign in again at \/login/);
    expect(ok.out).toContain('Press Enter once that is done');
    expect(ok.out).not.toMatch(/\(yes\/no/);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['p13q', expect.stringMatching(/^scripts\/send-test-alarm\.sh /), 'ok']);
    // The act comes before its read, never after it.
    const shown = ok.out.indexOf('Press Enter once that is done');
    expect(ok.out.indexOf('READ-RAN-MARKER')).toBeGreaterThan(shown);

    writeRules([{ match: 'scripts/send-test-alarm.sh *--metric*', codes: [3] }]);
    const counted = sit(['--target', 'production', '--from-step', 'p13q', '--to-step', 'p13q'], ['']);
    expect(counted.status).toBe(1);
    expect(counted.out).toMatch(/VERDICT: STOPPED AT p13q/);
  });

  // Defect caught: an act listed nowhere in the plan, so the operator meets
  // it only at the terminal; or one listed against the wrong step.
  it('lists each act on the line under its step', () => {
    const lines = dry().split('\n');
    const at = lines.findIndex((l) => /^ {2}p13q +read\+act +scripts\/send-test-alarm\.sh /.test(l));
    expect(at).toBeGreaterThan(-1);
    expect(lines[at - 1]).toMatch(/^ {8}act +Login count check\. Sign out of production/);
  });

  // Defect caught: the pointer to the runbook's reads lost with the question
  // that carried it, or printed into a pass it does not describe.
  it('names the runbook to read at the start of a production pass 1 run, and nowhere else', () => {
    const pointer = 'Before this pass: read PRODUCTION_READINESS_RUNBOOK.md';
    expect(sit(['--target', 'production', '--from-step', 'p13q', '--to-step', 'p13q'], ['']).out).toContain(pointer);
    expect(sit(['--target', 'staging', '--from-step', 's02a', '--to-step', 's02a']).out).not.toContain(pointer);
    expect(sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-7d', '--to-step', 'p2-7d']).out).not.toContain(pointer);
  });

  // Defect caught: a question the reads replaced still asked, so the operator
  // attests to what a script shows.
  it('asks none of the questions the reads replaced, and reads every one of them', () => {
    const passes: Record<string, string> = {
      '1': dry(),
      '2': spawnSync('bash', [SCRIPT, '--target', 'production', '--pass', '2', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout,
      '3': spawnSync('bash', [SCRIPT, '--target', 'production', '--pass', '3', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout,
      '6': spawnSync('bash', [SCRIPT, '--target', 'production', '--pass', '6', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout,
    };
    const kindOf = (out: string, id: string) => out.match(new RegExp(`^ {2}${id} +(\\S+) `, 'm'))?.[1];
    for (const id of ['p07a', 'p13p', 'p17a', 'p18a', 'p21c2', 'p21o']) expect(kindOf(passes['1']!, id), id).toBeUndefined();
    const reads: Record<string, string[]> = {
      '1': ['p10a', 'p13q', 'p18e', 'p21c1', 'p21f', 'p21g', 'p21j', 'p21k', 'p21l', 'p21m', 'p21n',
        'p21z', 'p21f2', 'p92', 'p92c', 'p91a0'],
      '2': ['p2-7d', 'p2-9a', 'p2-9d'],
      '3': ['p3-1', 'p3-1a', 'p3-4c', 'p3-4d', 'p3-4e', 'p3-4j'],
      '6': ['p6-4a'],
    };
    for (const [pass, ids] of Object.entries(reads)) {
      for (const id of ids) expect(kindOf(passes[pass]!, id), `${pass}:${id}`).toMatch(/^read(\+act)?$/);
    }
  });

  // Defect caught: a question declined by a line already waiting in the
  // terminal reads to the operator exactly like a no they never typed.
  it('says what it read when a question is declined', () => {
    const declined = sit(['--target', 'production', '--from-step', 'p19a', '--to-step', 'p19a'], ['CRED=x']);
    expect(declined.status).toBe(1);
    expect(declined.out).toContain('Read CRED=x, which is not yes.');
    const accepted = sit(['--target', 'production', '--from-step', 'p19a', '--to-step', 'p19a'], ['yes']);
    expect(accepted.status).toBe(0);
    expect(accepted.out).not.toContain('which is not yes');
  });

  // Defect caught: a question sends the operator to a step the table no longer
  // has, so they do work nothing later reads, or cannot do what it asks.
  it('names only steps that exist in its questions and commands', () => {
    for (const target of ['production', 'staging']) {
      const out = spawnSync('bash', [SCRIPT, '--target', target, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
      const ids = new Set([...out.matchAll(/^ {2}([ps]\d+[a-z]?\d*) /gm)].map((m) => m[1]));
      expect(ids.size).toBeGreaterThan(10);
      // A step's own line, and the act listed under it with no id of its own.
      const named = [...out.matchAll(/^ {2}(?:[ps]\d+[a-z]?\d*| {5} act) +.*$/gm)]
        .flatMap((m) => [...m[0].slice(2).replace(/^\S+/, '').matchAll(/\b([ps]\d{2}[a-z]?\d*)\b/g)].map((n) => n[1]));
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((n) => !ids.has(n))).toEqual([]);
    }
  });

  // Defect caught: the first admin taken on the operator's word that a warning
  // stopped, which nothing shows minutes after the claim; the host database's
  // own count of administrators is the proof.
  it('reads that an administrator now exists after the claim, and stops when none does', () => {
    const ids = order(dry());
    expect(ids.indexOf('p10d')).toBe(ids.indexOf('p10c') + 1);
    // Defect caught: a restore drill of a database just rebuilt, whose audit
    // log nobody has written to, stopping the pass on a sound backup.
    expect(ids.indexOf('p08a')).toBeGreaterThan(ids.indexOf('p10d'));
    expect(ids.indexOf('p08b')).toBeGreaterThan(ids.indexOf('p10d'));
    writeRules([{ match: 'scripts/bringup-status.sh *', stdout: ' 6. First admin               DONE     1 administrator(s) on the host database can sign in and act' }]);
    const ok = sit(['--target', 'production', '--from-step', 'p10d', '--to-step', 'p10d']);
    expect(ok.status, ok.out).toBe(0);
    writeRules([{ match: 'scripts/bringup-status.sh *', stdout: ' 6. First admin               PENDING  no administrator on the host database can sign in' }]);
    const none = sit(['--target', 'production', '--from-step', 'p10d', '--to-step', 'p10d']);
    expect(none.status).toBe(1);
    expect(none.out).toMatch(/VERDICT: STOPPED AT p10d/);
  });

  // Defect caught: a status read recorded ok because it exited 0, while what
  // it printed showed the wrong state (payments armed, a host row not done,
  // the agent stopped, a feed queue missing). Each read passes on the state the
  // reads section expects, and stops on any one line of it wrong.
  it.each([
    ['p07b', 'scripts/arming.sh --target production --status*', [
      'tfvars (/v/production.tfvars): payments_armed = dark',
      'SSM  (/footbag/production/app/payments_armed): dark',
    ], [
      ['tfvars (/v/production.tfvars): payments_armed = dark', 'tfvars (/v/production.tfvars): payments_armed = armed'],
      ['SSM  (/footbag/production/app/payments_armed): dark', 'SSM  (/footbag/production/app/payments_armed): <unreadable>'],
    ]],
    // The marker read before go-live: a production that already reads live
    // must stop pass 1, whose destructive steps it forbids.
    ['p07c', 'scripts/production-live-marker.sh --status*', [
      'Marker /footbag/production/app/production_live currently reads: false',
    ], [
      ['currently reads: false', 'currently reads: true'],
    ]],
    ['p07e', 'scripts/bringup-status.sh --target production --profile footbag-operator', [
      ' 2. Terraform                DONE     plan reports no changes in shared, identity or production',
      ' 3. Payments                 N-A      payments dark (stub adapter; fake checkout, no real money)',
      ' 4. Backup pipeline          DONE     timer active',
      ' 8. Deployed runtime         DONE     4 containers healthy',
    ], [
      [' 2. Terraform                DONE ', ' 2. Terraform                PENDING '],
      [' 3. Payments                 N-A      payments dark', ' 3. Payments                 PENDING  payments dark'],
      [' 4. Backup pipeline          DONE ', ' 4. Backup pipeline          UNKNOWN '],
      [' 8. Deployed runtime         DONE ', ' 8. Deployed runtime         FAILED '],
    ]],
    // The closing bring-up read after the test-mode payment stage: payments
    // back to dark, the test key gone from the key parameter and the host's
    // signing secret gone with it, and a runtime whose monitor was read.
    ['p22f', 'scripts/bringup-status.sh --target production --profile footbag-operator', [
      ' 2. Terraform                DONE     plan reports no changes in shared, identity or production',
      ' 3. Payments                 N-A      payments dark (stub adapter; fake checkout, no real money). SSM key: placeholder, production-live marker: false',
      ' 4. Backup pipeline          DONE     timer active',
      ' 8. Deployed runtime         DONE     4 containers healthy',
    ], [
      [' 3. Payments                 N-A      payments dark', ' 3. Payments                 DONE     payments armed'],
      ['SSM key: placeholder', 'SSM key: test'],
      ['production-live marker: false', 'production-live marker: false; the host still holds STRIPE_WEBHOOK_SECRET while the key parameter reads placeholder, which is a deactivation that did not finish -- re-run activate-payments.sh --deactivate'],
      [' 8. Deployed runtime         DONE ', ' 8. Deployed runtime         UNKNOWN '],
    ]],
    ['p07j', 'scripts/diagnose-cwagent.sh --target production', [
      // The agent's translated TOML names no namespace for host metrics, so
      // the settings the service reads are what the step is judged on.
      '  enabled: enabled', '  active:  active', '  json: "namespace": "CWAgent/production"',
      '  toml: present, no namespace line (/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.toml)',
    ], [
      ['  enabled: enabled', '  enabled: disabled'],
      ['  active:  active', '  active:  inactive'],
      ['CWAgent/production', 'CWAgent'],
    ]],
    ['p07m', 'scripts/activate-notification-feeds.sh --target production --status*', [
      'live feed queues: https://sqs.us-east-1.amazonaws.com/0/footbag-production-alarm-feed\thttps://sqs.us-east-1.amazonaws.com/0/footbag-production-ses-feedback-feed',
    ], [
      ['footbag-production-alarm-feed\t', 'footbag-production-alarm-feed-dlq\t'],
      ['footbag-production-ses-feedback-feed', 'footbag-production-ses-feedback-feed-dlq'],
    ]],
    // The restore drill reports its counts and does not judge them; the sitting
    // does. Defect caught: a drill of an empty or history-less snapshot (the
    // placeholder, a database never loaded) recorded as a proven restore.
    ['p08a', 'scripts/restore-db.sh --target production --drill', [
      '  RESTORE DRILL PASSED on host', '  Members:       12', '  Payments:      0', '  Newest audit:  2026-11-24T10:00:00.000Z',
    ], [
      ['  Members:       12', '  Members:       0'],
      ['  Newest audit:  2026-11-24T10:00:00.000Z', '  Newest audit:  none'],
    ]],
  ] as const)('%s passes only on the expected state', (id, match, good, breaks) => {
    const lines = good.join('\n');
    // The closing bring-up read runs only once the test key is recorded removed,
    // and a restore drill only after the first admin's claim.
    writeFileSync(logReal, `${LOG_HEAD}\n## 9. Production-readiness sitting\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | p22e | x | ok |  |\n| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | p10c | x | ok |  |\n`);
    writeRules([{ match, stdout: lines.replace(/\n/g, '\\n').replace(/\t/g, '\\t') }]);
    expect(sit(['--target', 'production', '--from-step', id, '--to-step', id]).status, id).toBe(0);
    for (const [from, to] of breaks) {
      writeRules([{ match, stdout: lines.replace(from, to).replace(/\n/g, '\\n').replace(/\t/g, '\\t') }]);
      const r = sit(['--target', 'production', '--from-step', id, '--to-step', id]);
      expect(r.status, `${id}: ${to}`).toBe(1);
      expect(r.out).toMatch(new RegExp(`VERDICT: STOPPED AT ${id}`));
    }
  });

  // Defect caught: a row whose proof holds the table's field separator, so the
  // rest of the proof is run as the step's command.
  it('holds every step row to its fields: a known kind, stdin and proof, and a runnable command', () => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const rowLines = [...text.matchAll(/^ {2}'([ps][0-9][^|']*\|.*)'$/gm)].map((m) => m[1].replace(/'"'"'/g, "'"));
    expect(rowLines.length).toBeGreaterThan(150);
    const runnable = /^(scripts\/|legacy_data\/|npm |deploy_to_aws\.sh|run_all_tests\.sh)/;
    for (const row of rowLines) {
      const f = row.split('|');
      expect(f.length, row).toBeGreaterThanOrEqual(5);
      expect(f.length, row).toBeLessThanOrEqual(7);
      const [, kind, stdin, proof, cmd, rawFallback, act] = f;
      const fallback = rawFallback === '' && f.length === 7 ? undefined : rawFallback;
      expect(kind, row).toMatch(/^(read|idem|once|ask|digest|blocked|mailwalk|record)(\+heavy(\+fresh)?)?(\+mail)?$|^read\+act$/);
      // An act rides only on a read, and every such read carries one.
      expect(f.length === 7, row).toBe(kind === 'read+act');
      if (kind === 'read+act') expect(act, row).toMatch(/\S.{40,}/);
      expect(stdin, row).toMatch(/^(cred|scred|tty|-)$/);
      if (kind === 'record') {
        // A log check names the step it follows and the steps of the pass it reads.
        expect(proof, row).toMatch(/^since=[a-z0-9-]+$/);
        expect(cmd, row).toMatch(/^[123]:[a-z0-9-]+( [a-z0-9-]+)*$/);
        continue;
      }
      expect(proof, row).toMatch(/^(-|log|rerun|defer=[0-9,]+|save|match|fact=\S+|after=\S+( && stdout=.+)?|exit=[0-9,]+|stdout=.+|(cred|tty):[0-9,]+=.+)$/);
      // Only an apply whose re-run is its proof may defer on an exit.
      if (proof.startsWith('defer=')) expect(kind, row).toBe('idem');
      if (!/^(ask|blocked)/.test(kind)) expect(cmd, row).toMatch(runnable);
      if (/^(cred|tty):/.test(proof)) expect(proof.replace(/^\w+:[0-9,]+=/, ''), row).toMatch(runnable);
      if (fallback !== undefined) expect(fallback, row).toMatch(runnable);
    }
  });

  // Defect caught: two rows sharing an id, so --from-step lands on the first,
  // the log row of one reads as the other's, and a need names either.
  // A needs list naming a step its pass lacks, or two pairs run together,
  // gates nothing; the pass refuses to list itself until it is fixed.
  it('gives every row of every pass its own id, and every need two of its steps', () => {
    for (const args of [['staging'], ['production'], ...LATER_PASSES]) {
      const r = spawnSync('bash', [SCRIPT, '--target', ...args, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
      expect(r.status, `${args.join(' ')}: ${r.stderr}`).toBe(0);
      const out = r.stdout;
      const ids = [...out.matchAll(/^ {2}([ps][0-9][0-9a-z-]*) /gm)].map((m) => m[1]);
      expect(ids.length, args.join(' ')).toBeGreaterThan(10);
      const seen = new Set<string>();
      const repeated = ids.filter((id) => (seen.has(id) ? true : (seen.add(id), false)));
      expect(repeated, args.join(' ')).toEqual([]);
    }
  });

  // Defect caught: a pair with a misspelled or other-pass step on either side,
  // or two pairs run together, accepted, so the step it should hold back runs.
  // The shipped check is lifted whole and run against a fabricated list.
  it.each([
    ['p2:p1', ''],
    ['p2:p9', 'p2:p9'],
    ['p9:p1', 'p9:p1'],
    ['p2:p1p3:p2', 'p2:p1p3:p2'],
    ['p2', 'p2'],
  ])('the needs check judges %j', (pairs, bad) => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const fn = text.slice(text.indexOf('bad_need_pair() {'), text.indexOf('\n}\n', text.indexOf('bad_need_pair() {')) + 3);
    expect(fn).toMatch(/^bad_need_pair\(\) \{[\s\S]*\n\}\n$/);
    const r = spawnSync('bash', ['-c', `${fn}\nSTEPS=('p1|read|tty|-|x' 'p2|read|tty|-|x' 'p3|read|tty|-|x')\nbad_need_pair "$1"`, 'lifted', pairs], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.stdout).toBe(bad);
    expect(r.status).toBe(bad ? 1 : 0);
  });

  // Defect caught: the URL-screening key read passing whatever it finds, since
  // its status exits 0 even on a placeholder.
  it('proves each URL-screening key set', () => {
    const steps = readFileSync(SCRIPT, 'utf-8');
    for (const [id, row] of [
      ['p18b', "'p18b|read|tty|stdout=^    key:      set \\(|scripts/provision-url-screening-key.sh --target staging status'"],
      ['p18c', "'p18c|read|tty|stdout=^    key:      set \\(|scripts/provision-url-screening-key.sh --target production status'"],
    ] as const) {
      expect(steps, id).toContain(row);
    }
  });

  // Defect caught: section 1's reads attested by a question and never run.
  it('runs the section-1 reads as steps, each with the stdin its script takes', () => {
    const out = dry();
    for (const [id, cred, cmd] of [
      ['p07h', false, 'scripts/apply-snapshot-retention.sh --target production --verify --profile footbag-operator'],
      ['p07i', false, 'scripts/apply-bucket-tls-baseline.sh --verify-only --profile footbag-operator'],
      ['p07j', true, 'scripts/diagnose-cwagent.sh --target production'],
      ['p07k', false, 'scripts/provision-ssm-secret.sh --target production --secret session_secret status --profile footbag-operator'],
      ['p07l', false, 'scripts/verify-cutover-notice.sh --function --expect-live --profile footbag-operator'],
      ['p07m', true, 'scripts/activate-notification-feeds.sh --target production --status --profile footbag-operator'],
      ['p07n', true, 'scripts/payments-pause.sh --target production --status'],
      // Gate OR4: the dev-and-tester role's denials, proved against the live account.
      ['p07o', false, 'scripts/verify-dev-tester-role-denials.sh --profile footbag-operator'],
    ] as const) {
      const line = out.split('\n').find((l) => l.startsWith(`  ${id} `));
      expect(line, id).toBeDefined();
      expect(line, id).toContain(cmd);
      expect(line!.includes('[password on stdin]'), id).toBe(cred);
    }
  });

  // Defect caught: the pre-flip write and the parity audit never read before
  // the cutover, or read outside the operator range that runs them (a row
  // after p20b falls outside W45's --to-step p20b and runs in no item).
  it('reads the pre-flip write and the tree parity in pass 1 and pass 3, each beside the check it follows', () => {
    const ids = (args: string[]) => {
      const r = spawnSync('bash', [SCRIPT, '--target', 'production', ...args, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.split('\n').filter((l) => /^ {2}p[0-9]/.test(l));
    };
    for (const [args, after, id, cmd] of [
      [[], 'p08c', 'p08c1', 'scripts/verify-preflip-write.sh --target production'],
      [[], 'p20a', 'p20a1', 'scripts/verify-terraform-parity.sh'],
      [['--pass', '3'], 'p3-3p', 'p3-3p2', 'scripts/verify-preflip-write.sh --target production'],
      [['--pass', '3'], 'p3-3q', 'p3-3r', 'scripts/verify-terraform-parity.sh'],
    ] as const) {
      const lines = ids([...args]);
      const at = lines.findIndex((l) => l.startsWith(`  ${id} `));
      expect(at, id).toBeGreaterThan(0);
      expect(lines[at], id).toMatch(new RegExp(`^ {2}${id} +read +${cmd.replace(/[.]/g, '\\.')}$`));
      // Its anchor is the row directly before it, or the one before an
      // intermediate row the same pass placed there first.
      const anchor = lines.findIndex((l) => l.startsWith(`  ${after} `));
      expect(anchor, after).toBeGreaterThanOrEqual(0);
      expect(at - anchor, `${id} after ${after}`).toBeGreaterThan(0);
      expect(at - anchor, `${id} after ${after}`).toBeLessThanOrEqual(2);
    }
    const p1 = ids([]);
    expect(p1.findIndex((l) => l.startsWith('  p20a1 ')), 'p20a1 inside W45 range').toBeLessThan(p1.findIndex((l) => l.startsWith('  p20b ')));
  });

  // Defect caught: a staging step (a drill that stops the host, a staging
  // apply) listed in a production pass, where it runs against staging inside a
  // production run and its row reads as production evidence. A few production
  // steps run a staging command by design and keep production ids.
  it('lists no staging row in any production pass', () => {
    for (const args of [[], ...LATER_PASSES.map((p) => p.slice(1))]) {
      const r = spawnSync('bash', [SCRIPT, '--target', 'production', ...args, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.split('\n').filter((l) => /^ {2}s[0-9]/.test(l)), args.join(' ')).toEqual([]);
    }
  });

  // Defect caught: a staging drill that acts on production, run by an operator
  // who was told the sitting touches staging alone.
  it('names production as the target of no staging step', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'staging', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
    const lines = r.stdout.split('\n').filter((l) => /^ {2}s[0-9]/.test(l));
    expect(lines.filter((l) => l.includes('--target staging')).length).toBeGreaterThan(50);
    expect(lines.filter((l) => l.includes('--target production'))).toEqual([]);
  });
});

describe('the cutover log', () => {
  // Defect caught: a section added after the sitting's (pass 2's records)
  // refusing every later pass-1 run, or a row landing under the wrong heading.
  it('writes a row inside the sitting section when a later section follows it', () => {
    writeFileSync(logReal, LOG_HEAD + [
      '', '## 9. Production-readiness sitting', '', 'One row per step.', '',
      '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |', '|---|---|---|---|---|---|---|',
      // A later pass keeps its own table, so a row must not land in it.
      '', '## 10. Pass 2', '', 'Later records.', '',
      '| Started (UTC) | Step | Result |', '|---|---|---|', '| 2026-12-01T00:00:00Z | P2-1 | ok |', '',
    ].join('\n'));
    const r = sit(['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a']);
    expect(r.status, r.out).toBe(0);
    const text = log();
    const rowAt = text.indexOf('| production | p02a |');
    expect(rowAt).toBeGreaterThan(text.indexOf('## 9. Production-readiness sitting'));
    expect(rowAt).toBeLessThan(text.indexOf('## 10. Pass 2'));
  });
});

describe('the run lock, the mute on any exit, and lapsed rows', () => {
  const tmp = () => { const t = join(dir, 'tmp'); mkdirSync(t, { recursive: true }); return t; };
  const lockDir = () => {
    const hash = createHash('sha256').update(`${realpathSync(logReal)}\n`).digest('hex').slice(0, 16);
    return join(tmp(), `footbag-sitting-${hash}.lock`);
  };

  // Defect caught: two sitting runs at once interleaving their steps and
  // rewriting the log over each other's rows.
  it('refuses while another live run holds the log, writing nothing', () => {
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), 'pid'), `${process.pid}\n`);
    const r = sit(['--target', 'staging', '--to-step', 's01c'], [], { env: { TMPDIR: tmp() } });
    expect(r.status).toBe(1);
    expect(r.out).toContain(`process ${process.pid}`);
    expect(stepCalls()).toEqual([]);
    expect(log()).toBe(LOG_HEAD);
  });

  // Defect caught: a run killed outright leaving a lock no later run can pass.
  it('takes over the lock of a run that is gone, and releases its own at the end', () => {
    const gone = spawnSync('true', [], SPAWN_GUARD).pid!;
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), 'pid'), `${gone}\n`);
    const r = sit(['--target', 'staging', '--to-step', 's01c'], [], { env: { TMPDIR: tmp() } });
    expect(r.status, r.out).toBe(0);
    expect(rows().map((c) => c[3])).toEqual(['s01c']);
    expect(existsSync(lockDir())).toBe(false);
  });

  // Defect caught: two runs taking over the same stale lock at once both going
  // on, because the second one's removal deleted the first one's new lock. A
  // stand-in mv lets another live run win the takeover just as this run moves
  // the stale lock aside, the moment the race happens in.
  it('refuses, and leaves the other run its lock, when another run takes over the stale lock first', () => {
    const gone = spawnSync('true', [], SPAWN_GUARD).pid!;
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), 'pid'), `${gone}\n`);
    const bin = join(dir, 'race-bin');
    mkdirSync(bin, { recursive: true });
    const realMv = ['/usr/bin/mv', '/bin/mv'].find((p) => existsSync(p))!;
    writeFileSync(join(bin, 'mv'), [
      '#!/usr/bin/env bash',
      // The move of the stale lock aside: the other run's lock lands first.
      `if [[ "$*" == *".stale."* && ! -e ${JSON.stringify(join(dir, 'raced'))} ]]; then`,
      `  : > ${JSON.stringify(join(dir, 'raced'))}`,
      `  rm -rf -- ${JSON.stringify(lockDir())}; mkdir -p -- ${JSON.stringify(lockDir())}`,
      `  printf '%s\\n' ${process.pid} > ${JSON.stringify(join(lockDir(), 'pid'))}`,
      'fi',
      `exec ${realMv} "$@"`,
    ].join('\n'), { mode: 0o755 });
    const r = sit(['--target', 'staging', '--to-step', 's01c'], [], { env: { TMPDIR: tmp(), PATH: `${bin}:${join(dir, 'bin')}:${process.env.PATH ?? ''}` } });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/took the run lock while this one was taking it over/);
    expect(readFileSync(join(lockDir(), 'pid'), 'utf-8').trim()).toBe(String(process.pid));
    expect(stepCalls()).toEqual([]);
  });

  // Defect caught: an interrupt during a heavy step leaving its alarms muted
  // for hours, so a real outage then sends no mail.
  it('lifts the mute when a heavy step is interrupted', () => {
    const stub = join(root, 'scripts', 'bootstrap-host.sh');
    // The heavy step holds on a pipe nobody writes, so the interrupt always
    // lands while it runs; its read gives up on its own so the run can end.
    const hold = join(dir, 'hold');
    expect(spawnSync('mkfifo', [hold], SPAWN_GUARD).status).toBe(0);
    writeFileSync(stub, `#!/usr/bin/env bash\n[[ "$*" == *--restore-database* ]] && read -r -t 4 _ <> ${JSON.stringify(hold)}\n${readFileSync(stub, 'utf-8').replace(/^#!.*\n/, '')}`);
    const r = sit(['--target', 'staging', '--from-step', 's11k', '--to-step', 's11k'], [], { wrap: 'timeout --preserve-status -s INT 2' });
    expect(r.status).toBe(130);
    const all = stepCalls().map((c) => c.call);
    const muted = all.indexOf('scripts/mute-expected-alarms.sh --target staging --minutes 240');
    expect(muted).toBeGreaterThan(-1);
    expect(all.indexOf('scripts/mute-expected-alarms.sh --target staging --clear')).toBeGreaterThan(muted);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['s11k', expect.any(String), 'interrupted']);
  });

  // Defect caught: a staging command run from the production list recorded as
  // though it acted on production.
  it('says in the notes when a step\'s command acts on the other environment, and still finds the row', () => {
    sit(['--target', 'production', '--from-step', 'p91d', '--to-step', 'p91d']);
    sit(['--target', 'production', '--from-step', 'p14a', '--to-step', 'p14b']);
    const byId = Object.fromEntries(rows().map((c) => [c[3], c]));
    expect(byId.p91d[2]).toBe('production');
    expect(byId.p91d[6]).toContain('runs against staging');
    expect(byId.p14b[6]).not.toContain('runs against');
    const s = sit(['--target', 'production', '--from-step', 'p91d', '--to-step', 'p91d', '--status']);
    expect(s.out).not.toMatch(/p91d +NOT RUN/);
  });

  // Defect caught: a row recorded by code that has since changed, or by no
  // known code at all, read as proof the step is done.
  it('reads a row as lapsed when it names no commit or what it ran has changed, and not otherwise', () => {
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    sit(p02a);
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    append('scripts/arming.sh', 'unrelated change');
    const unrelated = sit([...p02a, '--status']);
    expect(unrelated.out).toMatch(/p02a +RECORDED ok/);
    expect(unrelated.status).toBe(0);
    append('scripts/check-versions.sh', 'the step\'s own script changed');
    const changed = sit([...p02a, '--status']);
    expect(changed.out).toMatch(/p02a +LAPSED \(what it runs changed since [0-9a-f]{8}\)/);
    expect(changed.status).toBe(3);
    writeFileSync(logReal, log().replace(/\| at [0-9a-f]{40}, \d+ uncommitted, tree [0-9a-f]{12}[^|]*\|/, '|  |'));
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(the row names no commit\)/);
  });

  // Defect caught: a step whose command runs code the trace cannot name (an
  // npm script) read as proved for ever on a clean tree, whatever changed
  // since; while a question, which ran no code, is not re-asked for a commit.
  it('lapses a row whose command traces to no file on any change to the tree, and leaves an answered question standing', () => {
    const p01b = ['--target', 'production', '--from-step', 'p01b', '--to-step', 'p01b'];
    const p19a = ['--target', 'production', '--from-step', 'p19a', '--to-step', 'p19a'];
    sit(p01b);
    sit(p19a, ['yes']);
    expect(sit([...p01b, '--status']).out).toMatch(/p01b +RECORDED ok/);
    const head = git('rev-parse', 'HEAD');
    append('scripts/arming.sh', 'a change elsewhere in the tree');
    const changed = sit([...p01b, '--status']);
    expect(changed.out).toMatch(new RegExp(`p01b +LAPSED \\(the tree changed since ${head.slice(0, 8)}, and what the step runs is not traced\\)`));
    expect(changed.status).toBe(3);
    expect(sit([...p19a, '--status']).out).toMatch(/p19a +ATTESTED at/);
  });

  // Defect caught: the host rebuild drill's deploy refused on a new server,
  // which starts with almost no CPU allowance, with the site already down.
  it('never makes the host rebuild drill\'s deploy wait for CPU', () => {
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--from-step', 'p90g', '--to-step', 'p90g', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.stdout, r.stderr).toMatch(/deploy_to_aws\.sh --target production --despite-low-cpu$/m);
  });

  // Defect caught: a deploy recorded ok read as proving a release whose
  // application code, dependencies or migrations have changed since, because
  // the deploy row watched only the deploy scripts and the container build.
  it('lapses a deploy row when the application code it ships changes', () => {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'app.ts'), 'export {};\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'application code');
    const p90g = ['--target', 'production', '--from-step', 'p90g', '--to-step', 'p90g'];
    sit(p90g);
    expect(sit([...p90g, '--status']).out).toMatch(/p90g +RECORDED ok/);
    append('src/app.ts', 'an application change');
    expect(sit([...p90g, '--status']).out).toMatch(/p90g +LAPSED \(what it runs changed since [0-9a-f]{8}\)/);
  });

  // Defect caught: a new file a step's script picks up (a remote half the
  // trace names by glob) shipped untracked, and the row still read as proof,
  // because only edits to tracked files were compared.
  it('lapses a row when a file it runs is added and not yet committed', () => {
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    sit(p02a);
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    mkdirSync(join(root, 'scripts', 'internal'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'internal', 'check-versions-remote.sh'), '#!/usr/bin/env bash\n');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(what it runs changed since [0-9a-f]{8}\)/);
  });

  // Defect caught: a step whose script reads the Terraform configuration or
  // the schema read as still proved after either changed, because only code
  // was traced.
  it.each([
    ['terraform/production/values.tfvars'],
    ['database/schema.sql'],
  ])('lapses a row whose script reads %s when it changes, and not a row whose script does not', (file) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), 'v1\n');
    // check-versions reads the file; the snapshot check reads nothing of it.
    writeFileSync(join(root, 'scripts', 'check-versions.sh'), `${readFileSync(join(root, 'scripts', 'check-versions.sh'), 'utf-8')}: ${file}\n`);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'reads the file');
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    const p06d = ['--target', 'production', '--from-step', 'p06d', '--to-step', 'p06d'];
    sit(p02a);
    sit(p06d);
    append(file, 'the file changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(what it runs changed since [0-9a-f]{8}\)/);
    expect(sit([...p06d, '--status']).out).toMatch(/p06d +RECORDED ok/);
  });

  // Defect caught: a database-building deploy read as proved after the data
  // or loaders it loaded changed; or a code-only deploy lapsed by data it
  // never reads.
  it('lapses a full-data deploy row when the committed data changes, and not a code-only deploy row', () => {
    mkdirSync(join(root, 'legacy_data'), { recursive: true });
    writeFileSync(join(root, 'legacy_data', 'members.csv'), 'v1\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'data');
    const p04a = ['--target', 'production', '--from-step', 'p04a', '--to-step', 'p04a'];
    const p90g = ['--target', 'production', '--from-step', 'p90g', '--to-step', 'p90g'];
    sit(p04a);
    sit(p90g);
    append('legacy_data/members.csv', 'a data fix');
    expect(sit([...p04a, '--status']).out).toMatch(/p04a +LAPSED \(what it runs changed since [0-9a-f]{8}\)/);
    expect(sit([...p90g, '--status']).out).toMatch(/p90g +RECORDED ok/);
  });

  // Defect caught: every fix in the countdown forced the full test gate to run
  // again for a documentation edit no deploy ships.
  it('keeps a whole-tree row standing for a documentation change, and lapses it for any other', () => {
    const p01b = ['--target', 'production', '--from-step', 'p01b', '--to-step', 'p01b'];
    sit(p01b);
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'GUIDE.md'), 'v1\n');
    writeFileSync(join(root, 'NOTES.md'), 'v1\n');
    expect(sit([...p01b, '--status']).out).toMatch(/p01b +RECORDED ok/);
    writeFileSync(join(root, 'scripts', 'new-helper.sh'), '#!/usr/bin/env bash\n');
    expect(sit([...p01b, '--status']).out).toMatch(/p01b +LAPSED \(the tree changed since/);
  });

  // Defect caught: a last-minute fix certified by the release-candidate check
  // that ran on the freeze tag, never on the fix's own commit, because the
  // check's row lapsed only when its own scripts changed.
  it('lapses the release-candidate check for any change a deploy could ship, and not for documentation', () => {
    const p31 = ['--target', 'production', '--pass', '3', '--from-step', 'p3-1', '--to-step', 'p3-1'];
    sit(p31);
    expect(sit([...p31, '--status']).out).toMatch(/p3-1 +RECORDED ok/);
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'GUIDE.md'), 'v1\n');
    expect(sit([...p31, '--status']).out).toMatch(/p3-1 +RECORDED ok/);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'fix.ts'), 'v1\n');
    expect(sit([...p31, '--status']).out).toMatch(/p3-1 +LAPSED \(what it runs changed since [0-9a-f]{8}\)/);
  });

  // Defect caught: an application fix in the countdown sends the operator back
  // to a schema baseline read the fix could not change; or a schema change
  // leaves standing the baseline read made before it.
  it('lapses the schema baseline read for a schema change, and not for an application change', () => {
    mkdirSync(join(root, 'database'), { recursive: true });
    writeFileSync(join(root, 'database', 'schema.sql'), 'v1\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'schema');
    // The stand-in names the schema files as the real script does.
    writeFileSync(join(root, 'scripts', 'verify-release-candidate.sh'), `${readFileSync(join(root, 'scripts', 'verify-release-candidate.sh'), 'utf-8')}: HEAD:database/baseline-schema.sql\n`);
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'reads the schema');
    const p30z = ['--target', 'production', '--pass', '3', '--from-step', 'p3-0z', '--to-step', 'p3-0z'];
    sit(p30z);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'fix.ts'), 'v1\n');
    expect(sit([...p30z, '--status']).out).toMatch(/p3-0z +RECORDED ok/);
    append('database/schema.sql', 'a schema fix');
    expect(sit([...p30z, '--status']).out).toMatch(/p3-0z +LAPSED \(what it runs changed since [0-9a-f]{8}\)/);
  });

  // Defect caught: a mistyped question read as an answer about the wrong pass,
  // a stretch of it, or a revision that names nothing.
  it.each([
    ['staging, whose pass is never run again', ['--target', 'staging', '--lapsed-since', 'HEAD'], 2, /--lapsed-since asks whether a production pass/],
    ['no revision', ['--target', 'production', '--pass', '3', '--lapsed-since'], 2, /--lapsed-since requires a revision/],
    ['a stretch of the pass', ['--target', 'production', '--pass', '3', '--from-step', 'p3-1', '--lapsed-since', 'HEAD'], 2, /does not combine with --from-step/],
    ['a revision naming no commit', ['--target', 'production', '--pass', '3', '--lapsed-since', 'no-such-tag'], 1, /'no-such-tag' names no commit/],
  ] as const)('refuses --lapsed-since given %s', (_, args, status, said) => {
    const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', env: { ...process.env, ...env() }, input: '', ...SPAWN_GUARD });
    expect(r.status, r.stderr).toBe(status);
    expect(r.stderr + r.stdout).toMatch(said);
    expect(stepCalls()).toEqual([]);
  });

  // Defect caught: a change no recorded step reads (a CI workflow) let through
  // because every step that does read something still stood, so a change
  // nothing proved reached production; or documentation refused alike.
  it('fails --lapsed-since, with no terminal and running nothing, on a change no step of the pass reads, and not on documentation', () => {
    const base = git('rev-parse', 'HEAD');
    const listed = spawnSync('bash', [SCRIPT, '--target', 'production', '--pass', '2', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
    const okRows = [...listed.matchAll(/^ {2}(p2-\S+) +\S+ +(?:\[password on stdin\] )?(.*)$/gm)].map((m) =>
      `| 2026-12-01T00:00:00Z | 2026-12-01T00:01:00Z | production | ${m[1]} | ${m[2].replace(/\|/g, '\\|')} | ok | at ${base}, 0 uncommitted, tree 000000000000 |`);
    writeFileSync(logReal, `${LOG_HEAD}\n## 10. Production-readiness sitting, pass 2\n\n${okRows.join('\n')}\n`);
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'on: push\n');
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'GUIDE.md'), 'v1\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'workflow and docs');
    const r = spawnSync('bash', [SCRIPT, '--target', 'production', '--pass', '2', '--lapsed-since', base], { encoding: 'utf-8', env: { ...process.env, ...env() }, input: '', ...SPAWN_GUARD });
    const said = r.stderr + r.stdout;
    expect(r.status, said).toBe(1);
    expect(said).toContain(`.github/workflows/ci.yml changed since ${base}, and no step of pass 2 reads it`);
    expect(said).not.toContain('docs/GUIDE.md changed since');
    expect(stepCalls()).toEqual([]);
  });

  // Defect caught: the staging pass, which is never run again, read as pending
  // for ever once any code it ran changes; or a staging row that names no
  // known code read as standing.
  it('keeps a staging row standing when its code has changed since, saying so, but not one naming no commit', () => {
    const s01c = ['--target', 'staging', '--to-step', 's01c'];
    sit(s01c);
    const head = git('rev-parse', 'HEAD');
    append('scripts/terraform-apply-all.sh', 'the step\'s own script changed');
    const changed = sit([...s01c, '--status']);
    expect(changed.out).toMatch(new RegExp(`s01c +RECORDED ok at \\S+; code changed since ${head.slice(0, 8)}`));
    expect(changed.status, changed.out).toBe(0);
    writeFileSync(logReal, log().replace(/\| at [0-9a-f]{40}, \d+ uncommitted, tree [0-9a-f]{12}[^|]*\|/, '|  |'));
    const unknown = sit([...s01c, '--status']);
    expect(unknown.out).toMatch(/s01c +LAPSED \(the row names no commit\)/);
    expect(unknown.status).toBe(3);
  });

  // Defect caught: a staging row written in the whole-tree form beside an
  // uncommitted change since gone (a stray file a pasted line created) reads
  // as pending for ever, though the pass is never run again; or the same row
  // on production stands, where the strict rule must hold.
  it('keeps a staging row standing when the uncommitted change it ran beside is gone, saying so, and lapses it on production', () => {
    const asWholeTree = (step: string) => writeFileSync(logReal, log().replace(
      new RegExp(`(\\| ${step} \\|[^\\n]*\\| at [0-9a-f]{40}, )\\d+ uncommitted, tree [0-9a-f]{12}( \\(what it runs\\))?`),
      '$11 uncommitted, tree 000000000000'));
    const s01c = ['--target', 'staging', '--to-step', 's01c'];
    sit(s01c);
    asWholeTree('s01c');
    const staging = sit([...s01c, '--status']);
    expect(staging.out).toMatch(/s01c +RECORDED ok at \S+; it ran on 1 uncommitted change\(s\) the tree no longer holds/);
    expect(staging.status, staging.out).toBe(0);
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    sit(p02a);
    asWholeTree('p02a');
    const production = sit([...p02a, '--status']);
    expect(production.out).toMatch(/p02a +LAPSED \(it ran on 1 uncommitted change\(s\) the tree no longer holds\)/);
    expect(production.status).toBe(3);
  });

  // Defect caught: a row lapsed by a stray file outside what its step runs
  // (an operator's scratch folder changing), or one still standing once the
  // uncommitted code it ran inside what the step runs has changed.
  it('judges a row on the uncommitted changes in what its step runs, not on a stray file elsewhere', () => {
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    writeFileSync(join(root, 'stray.txt'), 'one\n');
    sit(p02a);
    expect(rows().at(-1)![6]).toMatch(/^at [0-9a-f]{40}, 0 uncommitted, tree [0-9a-f]{12} \(what it runs\)/);
    writeFileSync(join(root, 'stray.txt'), 'two\n');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    // An untracked half of the step's own script, present when it ran.
    const half = join(root, 'scripts', 'internal', 'check-versions-remote.sh');
    mkdirSync(dirname(half), { recursive: true });
    writeFileSync(half, 'echo one\n');
    sit(p02a);
    expect(rows().at(-1)![6]).toMatch(/^at [0-9a-f]{40}, 1 uncommitted, /);
    writeFileSync(join(root, 'stray.txt'), 'three\n');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    writeFileSync(half, 'echo two\n');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(it ran on 1 uncommitted change\(s\) the tree no longer holds\)/);
    // A row written before rows were scoped was fingerprinted over the whole
    // tree, and is still judged over the whole tree.
    writeFileSync(half, 'echo one\n');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    writeFileSync(logReal, log().replace(/ \(what it runs\)/g, ''));
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(it ran on 1 uncommitted change\(s\)/);
  });

  // Defect caught: a step run on an uncommitted edit is handed back to be run
  // again, at once or as soon as that same edit is committed; or it still
  // reads as done once the edit is changed or undone.
  it('keeps a row run on an uncommitted edit standing while that edit stands, committed or not', () => {
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    const script = join(root, 'scripts', 'check-versions.sh');
    const before = readFileSync(script, 'utf8');
    const edited = `${before}# an edit not yet committed\n`;
    writeFileSync(script, edited);
    sit(p02a);
    expect(rows().at(-1)![6]).toMatch(/^at [0-9a-f]{40}, 1 uncommitted, /);
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'the edit');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    writeFileSync(script, `${edited}# a further edit\n`);
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED/);
    writeFileSync(script, before);
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED/);
    writeFileSync(script, edited);
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
  });

  // Defect caught: committing a file that was new when a step ran reads as a
  // change to what the step ran; or a later edit to that file goes unseen.
  it('counts a file new when the step ran the same before and after it is committed', () => {
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    const half = join(root, 'scripts', 'internal', 'check-versions-remote.sh');
    mkdirSync(dirname(half), { recursive: true });
    writeFileSync(half, 'echo one\n');
    sit(p02a);
    git('add', '-A');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'the new half');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    writeFileSync(half, 'echo two\n');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED/);
  });

  // Defect caught: a script only mentioned in a comment counted as code the
  // step runs, so an edit to it sends finished steps back; or one named in
  // code, or in a shellcheck source line, no longer counted.
  it('does not count a script named only in a comment as code the step runs', () => {
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'check-versions.sh'),
      '#!/usr/bin/env bash\n# As mentioned-only.sh does.\n  # shellcheck source=lib/noted.sh\nbash "$(dirname "$0")/handed-off.sh"\nexit 0\n');
    for (const f of ['mentioned-only.sh', 'handed-off.sh', 'lib/noted.sh']) {
      writeFileSync(join(root, 'scripts', f), '#!/usr/bin/env bash\nexit 0\n');
    }
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'a mention');
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    sit(p02a);
    append('scripts/mentioned-only.sh', 'changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    append('scripts/lib/noted.sh', 'changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED/);
    sit(p02a);
    append('scripts/handed-off.sh', 'changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED/);
  });

  // Defect caught: a row lapsed by a change to a library its script never
  // uses, so every lib edit sends the whole pass back to be run again; or a
  // row standing after a change to a library its script sources, directly or
  // through another, or to a remote half the deploy ships.
  it('lapses a row for a change to what its script uses, traced through the libraries, and not for any other', () => {
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    mkdirSync(join(root, 'scripts', 'internal'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'lib', 'used.sh'), 'source "$(dirname "${BASH_SOURCE[0]}")/nested.sh"\n');
    writeFileSync(join(root, 'scripts', 'lib', 'nested.sh'), 'nested=1\n');
    writeFileSync(join(root, 'scripts', 'lib', 'unused.sh'), 'unused=1\n');
    // Scripts that source only what they name: the stand-in sources its
    // report library through a variable, which the trace rightly cannot follow.
    writeFileSync(join(root, 'scripts', 'check-versions.sh'), '#!/usr/bin/env bash\n# shellcheck source=lib/used.sh\nexit 0\n');
    writeFileSync(join(root, 'deploy_to_aws.sh'), '#!/usr/bin/env bash\nexit 0\n');
    writeFileSync(join(root, 'scripts', 'deploy-migrate.sh'), '#!/usr/bin/env bash\nexit 0\n');
    // The deploy hands its host half's tool-version reader to the host.
    writeFileSync(join(root, 'scripts', 'deploy-code.sh'), 'HOST_TOOL_VERSIONS_LIB="${SCRIPT_DIR}/internal/host-tool-versions-remote.sh"\n');
    writeFileSync(join(root, 'scripts', 'internal', 'host-tool-versions-remote.sh'), 'v=1\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'libraries');
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    const p91d = ['--target', 'production', '--from-step', 'p91d', '--to-step', 'p91d'];
    sit(p02a);
    sit(p91d);
    append('scripts/lib/unused.sh', 'a library nothing uses changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    expect(sit([...p91d, '--status']).out).toMatch(/p91d +RECORDED ok/);
    append('scripts/internal/host-tool-versions-remote.sh', 'the shipped half changed');
    expect(sit([...p91d, '--status']).out).toMatch(/p91d +LAPSED \(what it runs changed since/);
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    append('scripts/lib/nested.sh', 'a library the used one sources changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(what it runs changed since/);
  });

  // Defect caught: a production row standing after a change to a script its
  // own script hands the work to (the bootstrap's restore, deploy or agent
  // install), so the production sitting reads as proved code it never ran;
  // or a row lapsed by a change to a script nothing it runs names.
  it('lapses a row for a change to a script its script hands off to, and not for an unrelated one', () => {
    writeFileSync(join(root, 'scripts', 'check-versions.sh'), '#!/usr/bin/env bash\nbash "$(dirname "$0")/handed-off.sh"\nexit 0\n');
    writeFileSync(join(root, 'scripts', 'handed-off.sh'), '#!/usr/bin/env bash\nexit 0\n');
    writeFileSync(join(root, 'scripts', 'unrelated.sh'), '#!/usr/bin/env bash\nexit 0\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'a hand-off');
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    sit(p02a);
    append('scripts/unrelated.sh', 'a script nothing p02a runs names changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    append('scripts/handed-off.sh', 'the script p02a hands off to changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(what it runs changed since/);
  });

  // Defect caught: changing who may deploy sends every finished step, the
  // rebuild included, back to be run again, though no step's work changed; or
  // the check of those rules itself reads as proved after it changes.
  it('keeps a row standing when only the release rules it traces to change, and lapses the check of those rules', () => {
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'lib', 'production-release-gate.sh'), 'gate=1\n');
    writeFileSync(join(root, 'scripts', 'verify-production-release.sh'), '#!/usr/bin/env bash\n# shellcheck source=lib/production-release-gate.sh\nexit 0\n');
    writeFileSync(join(root, 'scripts', 'check-versions.sh'),
      '#!/usr/bin/env bash\n# shellcheck source=lib/production-release-gate.sh\nbash "$(dirname "$0")/verify-production-release.sh"\nexit 0\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'the release rules');
    const p01a = ['--target', 'production', '--from-step', 'p01a', '--to-step', 'p01a'];
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    sit(p01a);
    sit(p02a);
    append('scripts/lib/production-release-gate.sh', 'a rule changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    expect(sit([...p01a, '--status']).out).toMatch(/p01a +LAPSED \(what it runs changed since/);
    append('scripts/verify-production-release.sh', 'the check of the rules changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +RECORDED ok/);
    append('scripts/check-versions.sh', 'the step\'s own script changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(what it runs changed since/);
  });

  // Defect caught: a library that sources what no name in it spells, so the
  // trace cannot follow it, read as using nothing more, and a row standing
  // over a change to a library it may well load.
  it('watches every library when a traced file sources what it does not name', () => {
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'lib', 'used.sh'), 'for f in "$LIBS"; do\n  source "$f"\ndone\n');
    writeFileSync(join(root, 'scripts', 'lib', 'unnamed.sh'), 'unnamed=1\n');
    writeFileSync(join(root, 'scripts', 'check-versions.sh'), '#!/usr/bin/env bash\n# shellcheck source=lib/used.sh\nexit 0\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'libraries');
    const p02a = ['--target', 'production', '--from-step', 'p02a', '--to-step', 'p02a'];
    sit(p02a);
    append('scripts/lib/unnamed.sh', 'a library no file names changed');
    expect(sit([...p02a, '--status']).out).toMatch(/p02a +LAPSED \(what it runs changed since/);
  });

  // Defect caught: a heavy step refused for the host's health, which never
  // started, hiding the ok row of the run that did it, so the drill reads as
  // failed and what stands on it is skipped; or a step that only ever met
  // refusals read as done.
  it('keeps an earlier ok row in front of a later health refusal, and reads a refusal alone as failed', () => {
    const s11c = ['--target', 'staging', '--from-step', 's11c', '--to-step', 's11c'];
    expect(sit(s11c).status).toBe(0);
    writeRules([{ match: 'scripts/check-env-health.sh --target staging --allow-site-down*', codes: [1] }]);
    expect(sit(s11c).status).toBe(1);
    expect(rows().map((c) => [c[3], c[5]])).toEqual([['s11c', 'ok'], ['s11c', 'failed (health)']]);
    const s = sit([...s11c, '--status']);
    expect(s.out).toMatch(/s11c +RECORDED ok at /);
    expect(s.status, s.out).toBe(0);
    writeFileSync(logReal, LOG_HEAD);
    expect(sit(s11c).status).toBe(1);
    const alone = sit([...s11c, '--status']);
    expect(alone.out).toMatch(/s11c +FAILED \(HEALTH\) at /);
    expect(alone.status).toBe(3);
    // A step standing on one whose latest row is such a refusal still runs.
    const t = '2026-11-24T00:00:00Z';
    writeFileSync(logReal, `${LOG_HEAD}\n## 9. Production-readiness sitting\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n`
      + `| ${t} | ${t} | production | p90m | scripts/bootstrap-host.sh --target production --replace-instance | ok |  |\n`
      + `| ${t} | ${t} | production | p90m | scripts/check-env-health.sh --target production --allow-site-down | failed (health) |  |\n`);
    writeRules([]);
    const r = sit(['--target', 'production', '--from-step', 'p90n', '--to-step', 'p90n']);
    expect(r.status, r.out).toBe(0);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['p90n', expect.any(String), 'ok']);
  });

  // Defect caught: a switch read that passes whichever way the switch reads.
  // Defect caught: a staging switch read run without a profile, so it never
  // reads the parameter store and its proof can never pass, stopping every
  // staging pass at the arming reads; or a switch change run without one, so
  // the Stripe credentials are attested at the terminal rather than checked.
  it('passes the staging arming reads when the switch moves dark and back to armed', () => {
    const r = sit(['--target', 'staging', '--from-step', 's08a', '--to-step', 's08e']);
    expect(r.status, r.out).toBe(0);
    expect(rows().filter((row) => /^s08[ace]$/.test(row[3]) && row[5] === 'ok').map((row) => row[3])).toEqual(['s08a', 's08c', 's08e']);
  });

  // Defect caught: the first staging switch read recorded ok when the switch
  // could not be read at all, so the pass starts from a state nobody saw.
  it('fails the first staging arming read when the switch is unreadable', () => {
    writeRules([{ match: 'scripts/arming.sh --target staging --status --profile footbag-operator', stdout: 'tfvars (x.tfvars): payments_armed = armed\\nSSM  (/footbag/staging/app/payments_armed): <unreadable>' }]);
    const r = sit(['--target', 'staging', '--from-step', 's08a', '--to-step', 's08a']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s08a/);
  });

  // Defect caught: every staging drill of a restored database, and the drills
  // on production's fresh instance, recorded ok on a snapshot with no members.
  it('judges every restore drill on its members and its newest audit row', () => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const drills = [...text.matchAll(/^ {2}'([ps][0-9][^|']*)\|[^']*restore-db\.sh --target \w+ --drill[^']*'$/gm)];
    expect(drills.map((m) => m[1])).toEqual(['s11g', 's11m', 'p08a', 'p08b', 'p90j', 'p4-9a', 'p5-4a', 'p5-4b']);
    for (const m of drills) {
      expect(m[0], m[1]).toMatch(/\|(after=\S+ && )?stdout=\^  Members: \+\[1-9\]/);
      // The rollback snapshot is of a database just loaded, which may hold no
      // audit row yet.
      if (m[1] !== 'p4-9a') expect(m[0], m[1]).toMatch(/Newest audit: \+\[0-9\]\{4\}-/);
    }
  });

  // Defect caught: production's fresh instance recorded rebuilt without the
  // reads staging's gets (sshd hardened, the host values whole, the site served),
  // so a lesson proved on staging never reaches production.
  it('proves production\'s fresh instance hardened, wired and serving, as staging\'s is', () => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const ids = (re: RegExp) => [...text.matchAll(re)].map((m) => m[1]);
    const after = (first: string) => {
      const rows = [...text.matchAll(/^ {2}'([ps][0-9][^|']*)\|[^|]*\|([^|]*)\|[^|]*\|([^|']*)/gm)];
      const at = rows.findIndex((m) => m[1] === first);
      return rows.slice(at + 1, at + 4).map((m) => `${m[2]} ${m[3].replace(/--target \w+/, '--target <t>')}`);
    };
    expect(ids(/^ {2}'(s11[a-z])\|[^']*--restore-database'$/gm)).toEqual(['s11k']);
    expect(after('s11n')).toEqual([
      'cred scripts/harden-sshd.sh --target <t> --expect-hardened',
      'cred scripts/verify-host-env.sh --target <t>',
      'tty npm run test:deployed -- --target <t>',
    ]);
    // Production's browser check is handed the password, since it asks
    // production's host for its address; staging's reads its own file.
    expect(after('p90q')).toEqual([
      'cred scripts/harden-sshd.sh --target <t> --expect-hardened',
      'cred scripts/verify-host-env.sh --target <t>',
      'cred npm run test:deployed -- --target <t>',
    ]);
  });

  it('fails the staging arming reads on the wrong state', () => {
    writeRules([{ match: 'scripts/arming.sh --target staging --status --profile footbag-operator', stdout: 'tfvars (x.tfvars): payments_armed = armed\\nSSM  (/footbag/staging/app/payments_armed): armed' }]);
    const r = sit(['--target', 'staging', '--from-step', 's08a', '--to-step', 's08e']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s08c/);
  });

  // Defect caught: the denial check recorded ok while refusals rest only on
  // nothing granting the action.
  it('fails the dev-and-tester denial read without its no-findings line', () => {
    writeRules([{ match: 'scripts/verify-dev-tester-role-denials.sh *', stdout: '' }]);
    const r = sit(['--target', 'production', '--from-step', 'p07o', '--to-step', 'p07o']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT p07o/);
  });

  // Defect caught: a production host or workstation read run for the first
  // time on production, never proved on staging.
  it('runs every production host read on staging first', () => {
    const staging = spawnSync('bash', [SCRIPT, '--target', 'staging', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
    for (const cmd of [
      'scripts/check-versions.sh',
      // Applied on staging as at p02c, its re-run proving the pinned release
      // that production's status read (p05a) then reads.
      'scripts/step-amazon-linux.sh --target staging',
      'scripts/harden-sshd.sh --target staging --expect-hardened',
      'scripts/verify-host-env.sh --target staging',
      'scripts/verify-replication.sh --target staging',
      'npm run test:deployed -- --target staging',
      'scripts/verify-captcha-outage-alarm.sh --target staging',
    ]) expect(staging, cmd).toContain(cmd);
  });
});

describe('the fresh instance\'s first snapshot, and the alarm subscriptions before the drills', () => {
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  /** A log whose section holds one ok row for `id`, finished `minutesAgo` ago; returns that finish. */
  const finishedAgo = (target: string, id: string, minutesAgo: number): number => finishedAt(target, id, Date.now() - minutesAgo * 60_000);
  const finishedAt = (target: string, id: string, ms: number): number => {
    const at = Math.floor(ms / 1000) * 1000;
    writeFileSync(logReal, `${LOG_HEAD}\n## 9. Production-readiness sitting\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n`
      + `| ${iso(at)} | ${iso(at)} | ${target} | ${id} | scripts/bootstrap-host.sh --target ${target} --replace-instance | ok |  |\n`);
    return at;
  };
  const dry = (target: string) => spawnSync('bash', [SCRIPT, '--target', target, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
  const ids = (out: string) => [...out.matchAll(/^ {2}([ps]\d+[a-z0-9]*) /gm)].map((m) => m[1]);

  // Defect caught: the rebuilt instance's own snapshot never read, so a host
  // whose automatic snapshot is off passes the drills.
  it('reads the rebuilt instance\'s first snapshot after each environment\'s bucket drills', () => {
    for (const [target, before, id] of [['staging', 's13b', 's13c'], ['production', 'p90s', 'p90t']] as const) {
      const out = dry(target);
      expect(ids(out)[ids(out).indexOf(before) + 1], target).toBe(id);
      expect(out).toMatch(new RegExp(`^ {2}${id} +read +scripts/verify-host-snapshots\\.sh --target ${target} --require-taken$`, 'm'));
    }
  });

  // Defect caught: a step a day off held at the terminal for that day, or run
  // before its snapshot can exist; or the deferral read as done.
  it('defers a read due more than an hour off, recording when it is due, and ends pending', () => {
    // It is 13:30Z and the restore finished at 12:30Z: 14:45Z is 75 minutes off.
    const now = pinClock('13:30');
    finishedAt('staging', 's11j', now - 60 * 60_000);
    const r = sit(['--target', 'staging', '--from-step', 's13c', '--to-step', 's13c']);
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/VERDICT: PENDING: deferred s13c/);
    expect(r.out).toMatch(/Deferred: s13c .* --from-step s13c --to-step s13c\./);
    expect(firstCall(/verify-host-snapshots/)).toBe(-1);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['s13c', 'scripts/verify-host-snapshots.sh --target staging --require-taken', `deferred (not due until 14:45:00Z ${dateOnly(now)})`]);
    const s = sit(['--target', 'staging', '--from-step', 's13c', '--to-step', 's13c', '--status']);
    expect(s.out).toMatch(/s13c +DEFERRED \(not due until /);
    expect(s.status).toBe(3);
  });

  // Defect caught: a read due within the hour deferred, so the operator
  // leaves and resumes for a wait the terminal could have held.
  it('waits at the terminal for a read due within the hour', () => {
    finishedAt('staging', 's11j', pinClock('14:00') - 60 * 60_000);
    const r = sit(['--target', 'staging', '--from-step', 's13c', '--to-step', 's13c'], [], { wrap: 'timeout --preserve-status -s INT 3', env: { SITTING_POLL_SECS: '30' } });
    expect(r.out).toContain('s13c runs no sooner than 14:45:00Z (45 minutes after the first 14:00Z since s11j)');
    expect(r.status).toBe(130);
    expect(firstCall(/verify-host-snapshots/)).toBe(-1);
  });

  // Defect caught: a wait a day short or a day long at the clock's edges, or an
  // hour short when the step ended on the hour, so the read runs before its
  // snapshot, reconciliation or expiry can exist. The shipped function is
  // lifted whole.
  it.each([
    ['s1+25', '2026-11-24T10:20:30Z', '2026-11-24T10:45:30Z', '25 minutes after s1'],
    ['s1@14:00+45', '2026-11-24T13:59:59Z', '2026-11-24T14:45:00Z', '45 minutes after the first 14:00Z since s1'],
    ['s1@14:00+45', '2026-11-24T14:00:00Z', '2026-11-25T14:45:00Z', '45 minutes after the first 14:00Z since s1'],
    ['s1@00:00+15', '2026-12-31T20:00:00Z', '2027-01-01T00:15:00Z', '15 minutes after the first 00:00Z since s1'],
    ['s1^hour+125', '2026-11-24T10:59:59Z', '2026-11-24T12:05:00Z', '125 minutes after the top of the hour s1 finished in'],
    ['s1^hour+125', '2026-11-24T11:00:00Z', '2026-11-24T13:05:00Z', '125 minutes after the top of the hour s1 finished in'],
  ])('works out %j for a step finished at %s', (after, finished, due, said) => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const fn = text.slice(text.indexOf('wait_due() {'), text.indexOf('\n}\n', text.indexOf('wait_due() {')) + 3);
    expect(fn).toMatch(/^wait_due\(\) \{[\s\S]*\n\}\n$/);
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${fn}\nwait_due "$1" "$2"; printf '%s|%s' "$WAIT_DUE" "$WAIT_SAID"`, 'lifted', String(Date.parse(finished) / 1000), after], { encoding: 'utf-8', env: { ...process.env, TZ: 'America/New_York' }, ...SPAWN_GUARD });
    expect(r.stdout, r.stderr).toBe(`${Date.parse(due) / 1000}|${said}`);
  });

  // Defect caught: a wait put back to the padded one, or one naming a step
  // other than the one that starts its clock.
  it('waits the least each read needs', () => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const waits = Object.fromEntries([...text.matchAll(/^ {2}'([ps][0-9][^|']*)\|[^|]*\|[^|]*\|after=([^ |']+)/gm)].map((m) => [m[1], m[2]]));
    expect(waits).toMatchObject({
      s13c: 's11j@14:00+45', p90t: 'p90m@15:00+45', p90t1: 'p90m@00:00+15', p21f2: 'p21f^hour+125',
    });
  });

  /** A pass-4 log in which the first administrator's claim (p5-2c) finished `minutesAgo` ago, its token made an hour before. */
  const claimedAgo = (minutesAgo: number): void => {
    const at = iso(Date.now() - minutesAgo * 60_000);
    const before = iso(Date.now() - (minutesAgo + 60) * 60_000);
    writeFileSync(logReal, `${LOG_HEAD}\n## 12. Production-readiness sitting, pass 4\n\n| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|\n`
      + `| ${before} | ${before} | production | p5-2a | x | ok |  |\n| ${at} | ${at} | production | p5-2c | x | ok |  |\n`);
  };

  // Defect caught: the disaster-recovery drill run before a backup holding the
  // claim's audit row can have replicated, so it reads an older copy.
  it('holds a read that waits and matches output until its wait is over', () => {
    claimedAgo(10);
    const r = sit(['--target', 'production', '--pass', '4', '--from-step', 'p5-4b', '--to-step', 'p5-4b'], [], { wrap: 'timeout --foreground --preserve-status -s INT 3', env: { SITTING_POLL_SECS: '30' } });
    expect(r.out).toMatch(/p5-4b runs no sooner than \d{2}:\d{2}:\d{2}Z \(25 minutes after p5-2c\)/);
    expect(firstCall(/restore-db\.sh/)).toBe(-1);
  });

  // Defect caught: a wait in front of a stdout proof that drops the proof, so
  // a drill printing no members, or none of the named audit row, passes.
  it('judges a read that has waited by the stdout proof after the wait', () => {
    const read = ['--target', 'production', '--pass', '4', '--from-step', 'p5-4b', '--to-step', 'p5-4b'];
    claimedAgo(26);
    const passed = sit(read);
    expect(passed.status, passed.out).toBe(0);
    expect(firstCall(/^scripts\/restore-db\.sh --target production --drill --bucket footbag-production-db-snapshots-dr --audit-action admin\.bootstrap_grant --audit-since \d{4}-\d{2}-\d{2}T/)).toBeGreaterThan(-1);
    claimedAgo(26);
    writeRules([{ match: 'scripts/restore-db.sh * --drill*', stdout: '  RESTORE DRILL PASSED on host\\n  Members:       0\\n  Newest audit:  2026-11-24T10:00:00.000Z' }]);
    const failed = sit(read);
    expect(failed.status, failed.out).toBe(1);
    expect(rows().find((c) => c[3] === 'p5-4b')?.[5]).toMatch(/^failed \(its output did not match \^  Members/);
  });

  it('runs the read once it is due', () => {
    finishedAgo('production', 'p90m', 1561);
    const r = sit(['--target', 'production', '--from-step', 'p90t', '--to-step', 'p90t']);
    expect(r.status, r.out).toBe(0);
    expect(firstCall(/^scripts\/verify-host-snapshots\.sh --target production --require-taken$/)).toBeGreaterThan(-1);
  });

  // Defect caught: a run the replaced instance made, still in the restored
  // database, read as proof that the fresh one runs its jobs.
  it('counts only job runs the fresh instance made', () => {
    const replaced = iso(finishedAgo('production', 'p90m', 2940));
    const r = sit(['--target', 'production', '--from-step', 'p90t1', '--to-step', 'p90t1']);
    expect(r.status, r.out).toBe(0);
    expect(stepCalls().map((c) => c.call)).toEqual([`scripts/host-diagnostics.sh --target production job-runs SYS_Cleanup_Expired_Tokens --since ${replaced}`]);
  });

  // Defect caught: the production drills run without the subscriptions on
  // both alarm topics read first; or a click-confirmed subscription, which
  // receives mail, failing that read.
  it('reads the production alarm subscriptions before the drills, passing when they are confirmed by a click', () => {
    const out = dry('production');
    expect(ids(out)[ids(out).indexOf('p13d') - 1]).toBe('p13b');
    expect(out).toMatch(/^ {2}p13b +read\+mail +scripts\/reconfirm-alarm-subscriptions\.sh --target production --status$/m);
    writeRules([{ match: 'scripts/reconfirm-alarm-subscriptions.sh --target production --status', codes: [4] }]);
    const clicked = sit(['--target', 'production', '--from-step', 'p13b', '--to-step', 'p13b']);
    expect(clicked.status, clicked.out).toBe(0);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['p13b', 'scripts/reconfirm-alarm-subscriptions.sh --target production --status', 'ok']);
    writeRules([{ match: 'scripts/reconfirm-alarm-subscriptions.sh --target production --status', codes: [4, 1] }]);
    const failed = sit(['--target', 'production', '--from-step', 'p13b', '--to-step', 'p13b']);
    expect(failed.status).toBe(1);
    expect(failed.out).toMatch(/VERDICT: STOPPED AT p13b/);
  });
});

describe('the origin fence, firewall, replication, bulk-send, suppression, header and Turnstile steps', () => {
  const dry = (target: string, pass = '1') =>
    spawnSync('bash', [SCRIPT, '--target', target, '--pass', pass, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
  const ids = (out: string) => [...out.matchAll(/^ {2}([ps][0-9][^ ]*) /gm)].map((m) => m[1]);
  const line = (out: string, id: string) => out.split('\n').find((l) => l.startsWith(`  ${id} `)) ?? '';
  const after = (out: string, id: string, prev: string) => ids(out).indexOf(id) === ids(out).indexOf(prev) + 1;

  it('reads the origin fence right after the deployed check, and again once port 80 is closed', () => {
    // Read earlier, the fence would be judged against a release the pass has
    // not yet proved serves; read before the port closes in pass 2, it would
    // never see the final perimeter.
    const p1 = dry('production');
    expect(after(p1, 'p04c', 'p04b')).toBe(true);
    expect(line(p1, 'p04c')).toMatch(/scripts\/verify-origin-fence\.sh --target production$/);
    const p2 = dry('production', '2');
    expect(after(p2, 'p2-5j', 'p2-5h')).toBe(true);
    expect(line(p2, 'p2-5j')).toMatch(/scripts\/verify-origin-fence\.sh --target production$/);
    // The origin-verify secret is rotated only for cause, never as a step of
    // the pass, where it would refuse every request through CloudFront for a
    // minute or more.
    expect(line(p2, 'p2-5h')).toMatch(/provision-origin-tls\.sh --target production --force-renewal$/);
    expect(p2).not.toMatch(/rotate-origin-verify-secret/);
  });

  // Defect caught: the final fence read run with port 80 still open, and taken
  // as proof of a perimeter it never saw.
  it('holds the closing fence read until the port 80 close is done', () => {
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-1', '--to-step', 'p2-1']);
    const head = log().trimEnd();
    const ok = (id: string) => `| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | ${id} | x | ok |  |`;
    const before = ['p2-5a', 'p2-5b', 'p2-5c', 'p2-5d', 'p2-5e', 'p2-5f', 'p2-5h'];
    const fenceRead = /verify-origin-fence\.sh --target production/;
    writeFileSync(logReal, `${head}\n${before.map(ok).join('\n')}\n`);
    const r = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5j', '--to-step', 'p2-5j']);
    expect(r.status, r.out).toBe(3);
    expect(rows().filter((c) => c[3] === 'p2-5j').at(-1)?.[5]).toBe('skipped (needs p2-5g)');
    expect(firstCall(fenceRead)).toBe(-1);
    // Beside the hold: with port 80 closed, the read runs.
    writeFileSync(logReal, `${head}\n${[...before, 'p2-5g'].map(ok).join('\n')}\n`);
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5j', '--to-step', 'p2-5j']);
    expect(firstCall(fenceRead)).toBeGreaterThanOrEqual(0);
  });

  // Defect caught: the third-party origin name removed before the fence has
  // been read on the origin name in the same run, or left in the values file
  // with no row to remove it.
  it('removes the nip.io name right after the closing fence read, and only once that read passed in the same run', () => {
    const p2 = dry('production', '2');
    expect(after(p2, 'p2-5k', 'p2-5j')).toBe(true);
    expect(line(p2, 'p2-5k')).toMatch(/scripts\/production-cutover\.sh --target production --stage nip-io-removal$/);
    sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-1', '--to-step', 'p2-1']);
    const head = log().trimEnd();
    const ok = (id: string) => `| 2026-11-24T00:00:00Z | 2026-11-24T01:00:00Z | production | ${id} | x | ok |  |`;
    const removal = /production-cutover\.sh --target production --stage nip-io-removal/;
    writeFileSync(logReal, `${head}\n${['p2-5a', 'p2-5b', 'p2-5c', 'p2-5d', 'p2-5g', 'p2-5j'].map(ok).join('\n')}\n`);
    const held = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5k', '--to-step', 'p2-5k']);
    expect(held.status, held.out).toBe(3);
    expect(rows().filter((c) => c[3] === 'p2-5k').at(-1)?.[5]).toBe('skipped (needs p2-5j)');
    expect(firstCall(removal)).toBe(-1);
    // Beside the hold: with the fence read passing in this run, the removal runs.
    const ran = sit(['--target', 'production', '--pass', '2', '--from-step', 'p2-5j', '--to-step', 'p2-5k']);
    const fence = firstCall(/verify-origin-fence\.sh --target production/);
    expect(fence, ran.out).toBeGreaterThanOrEqual(0);
    expect(firstCall(removal), ran.out).toBeGreaterThan(fence);
  });

  it('gives the firewall reads no password on stdin, and hands the fence reads the one they ask for', () => {
    // A password fed to a script that does not read stdin is consumed by the
    // first prompt that does, and echoed on its failed comparison. The fence
    // read does take production's password, for its host read; withheld, it
    // asks again at the terminal mid-sitting.
    for (const [pass, id] of [['1', 'p05d1'], ['3', 'p3-3p1']] as const) {
      const l = line(dry('production', pass), id);
      expect(l, id).not.toBe('');
      expect(l, id).not.toMatch(/password on stdin/);
    }
    for (const [pass, id] of [['1', 'p04c'], ['2', 'p2-5j']] as const) {
      expect(line(dry('production', pass), id), id).toMatch(/\[password on stdin\] scripts\/verify-origin-fence\.sh/);
    }
  });

  it('holds the SSH firewall to the values file after the sshd check and again in pass 3', () => {
    // A browser-SSH loosening made in the console during the passes would
    // otherwise survive into launch unseen.
    const p1 = dry('production');
    expect(after(p1, 'p05d1', 'p05d')).toBe(true);
    expect(line(p1, 'p05d1')).toMatch(/authorize-operator-address\.sh --target production --verify-firewall$/);
    expect(after(dry('production', '3'), 'p3-3p1', 'p3-3p')).toBe(true);
  });

  it('reads every replicated object, not only the newest, on both environments', () => {
    // An object written before its rule carries no replication status and is
    // never copied; only the key-set read finds it.
    const p1 = dry('production');
    expect(after(p1, 'p07g1', 'p07g')).toBe(true);
    expect(line(p1, 'p07g1')).toMatch(/verify-replication\.sh --target production --inventory$/);
    const s = dry('staging');
    expect(after(s, 's02e1', 's02e')).toBe(true);
    expect(line(s, 's02e1')).toMatch(/verify-replication\.sh --target staging --inventory$/);
  });

  it('rehearses the bulk send on the success mailbox and proves suppression after the bounce feed is read', () => {
    // A bounce or complaint scenario feeds the platform's own bulk halt; and a
    // suppression proof before the feed is proved could fail for the feed's
    // reason rather than its own.
    const p1 = dry('production');
    expect(after(p1, 'p08h', 'p08f')).toBe(true);
    expect(after(p1, 'p08i', 'p08h')).toBe(true);
    expect(line(p1, 'p08h')).toMatch(/rehearse-bulk-send\.sh --target production --scenario success --count 50 --raw-probe$/);
    expect(line(p1, 'p08h')).not.toMatch(/password on stdin/);
    // The suppression proof opens two host sessions, so it takes the
    // credential on stdin as the outbox check does.
    expect(line(p1, 'p08i')).toMatch(/\[password on stdin\] scripts\/verify-prod-email\.sh --profile footbag-production-runtime --read-profile footbag-operator --suppression-proof$/);
  });

  it('reads DMARC alignment right after the mail apply, which publishes the policy it reads', () => {
    const p5 = dry('production', '5');
    expect(after(p5, 'p2-3d1', 'p4-2a')).toBe(true);
    expect(line(p5, 'p2-3d1')).toMatch(/--dmarc-alignment$/);
  });

  it('reads the security headers on preview after its checks, and never on www, which still reaches the legacy host', () => {
    const p2 = dry('production', '2');
    expect(after(p2, 'p2-7b1', 'p2-7b')).toBe(true);
    expect(line(p2, 'p2-7b1')).toMatch(/smoke-security\.sh --base-url https:\/\/preview\.footbag\.org$/);
    expect(p2).not.toMatch(/--base-url https:\/\/www\./);
  });

  it('adds the Turnstile hostnames by script, leaving no question about the dashboard', () => {
    // A hostname added by hand is remembered rather than read back; the
    // script reads the widget's list after writing it.
    const p2 = dry('production', '2');
    expect(line(p2, 'p2-2')).toMatch(/^ {2}p2-2 +idem +scripts\/provision-turnstile-key\.sh --target production hostnames --add preview\.footbag\.org$/);
    expect(after(p2, 'p2-9a', 'p2-9a0')).toBe(true);
    expect(line(p2, 'p2-9a0')).toMatch(/hostnames --add footbag\.org --add www\.footbag\.org$/);
    const asks = p2.split('\n').filter((l) => /^ {2}p\S+ +ask /.test(l));
    expect(asks.filter((l) => /Hostname management|added to the one (Turnstile )?widget/i.test(l))).toEqual([]);
  });
});

describe('the staging apply, deploy and gate steps, and the staging groups', () => {
  // Defect caught: a staging question whose answer a script can read, so a
  // person must sit through a run that otherwise needs nobody.
  it('asks nothing on staging, and proves a member\'s download and deletion with a script', () => {
    const out = dryArgs().stdout;
    expect(out).not.toMatch(/^ {2}s\S+ +ask /m);
    expect(out).toMatch(/^ {2}s09g +once +scripts\/verify-data-rights\.sh --target staging$/m);
  });

  // Defect caught: the release goes out with the one way back from losing every
  // administrator never walked, because no sitting step asks for it.
  it('walks the administrator recovery on staging and reads that its token is gone', () => {
    const out = dryArgs('--group', 'proofs').stdout;
    expect(out).toMatch(/^ {2}s09h +read\+act +scripts\/admin-bootstrap-token\.sh --target staging status$/m);
    expect(out).toMatch(/^ +act +Administrator recovery rehearsal .*"Staging rehearsal of the recovery"/m);
  });

  // Defect caught: the operator mints the token first and tells the person to
  // finish the wizard afterwards, while the claim refuses anyone mid-wizard.
  it('has the first administrator finish the wizard before the token is minted', () => {
    const plan = (pass: string) => spawnSync('bash', [SCRIPT, '--target', 'production', '--pass', pass, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
    const p4 = plan('4');
    const at = (text: string, needle: RegExp) => {
      const i = text.search(needle);
      expect(i, String(needle)).toBeGreaterThan(-1);
      return i;
    };
    const wizard = at(p4, /finish the sign-up wizard/);
    const minted = at(p4, /^ {2}p5-2a +once +scripts\/admin-bootstrap-token\.sh .*provision$/m);
    expect(wizard).toBeLessThan(minted);
    expect(at(p4, /^ {2}p5-2 +read\+act .*scripts\/host-diagnostics\.sh --target production onboarding --since /m)).toBeLessThan(minted);
    // Pass 3 reads the administrator pass 1 made: that account already holds the
    // person's record, so a second registration could never claim it.
    const p3 = plan('3');
    at(p3, /sign in as the administrator from pass 1/);
    expect(p3).not.toMatch(/bootstrap-claim|admin-bootstrap-token\.sh/);
    for (const out of [p3, p4]) expect(out).not.toMatch(/having claimed at/);
  });

  const dryArgs = (...args: string[]) => spawnSync('bash', [SCRIPT, '--target', 'staging', ...args, '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
  const ids = (out: string) => [...out.matchAll(/^ {2}(s\d+[a-z]?\d*) /gm)].map((m) => m[1]);
  // The drills sitting, written out by hand: every step that takes staging
  // down.
  const DRILLS = ['s05b', 's05c', 's05e', 's06', 's07d', 's10a',
    's11a', 's11b', 's11c', 's11d', 's11e', 's11g', 's11h', 's11i', 's11j', 's11k', 's11k1', 's11l', 's11m', 's11n',
    's11o', 's11p', 's11q', 's11w', 's13a', 's13b', 's13c', 's13d', 's13k', 's13l', 's13m', 's13n', 's13o',
    's13p', 's13q', 's13r', 's13s', 's13t', 's13u', 's13v'];

  // Defect caught: GuardDuty enabled before the trees it stands on are
  // applied; a listed step that prints fixed text and can never fail recorded
  // as proof; the release step only read on staging, so production applies a
  // step staging never ran; or the deploy and the burst gate left as steps run
  // by hand, before the code they prove is deployed.
  it('applies the trees, then GuardDuty, then deploys and turns the burst gate on, and applies the release step', () => {
    const r = dryArgs();
    expect(r.status, r.stderr).toBe(0);
    expect(ids(r.stdout).slice(0, 5)).toEqual(['s01c', 's01b', 's01d', 's01e', 's02']);
    expect(r.stdout).toMatch(/^ {2}s01c +idem +scripts\/terraform-apply-all\.sh --target staging$/m);
    expect(r.stdout).toMatch(/^ {2}s01d +once +deploy_to_aws\.sh --target staging$/m);
    expect(r.stdout).toMatch(/^ {2}s01e +idem +scripts\/set-terraform-gate\.sh --target staging --gate enable_burst_alarm --state on$/m);
    expect(r.stdout).toMatch(/^ {2}s02b +idem +\[password on stdin\] scripts\/step-amazon-linux\.sh --target staging$/m);
    expect(r.stdout).not.toMatch(/apply-account-baseline\.sh .*--dry-run/);
  });

  // Defect caught: the gate's refusal while its alarm's metric is not arriving
  // yet stopping the whole sitting as a failure, or recorded ok so the pass
  // reads done with the gate off; or a real gate error carried past.
  it('records the burst gate deferred when its metric is not arriving yet, carries on and ends pending, and stops on a real error', () => {
    writeRules([{ match: 'scripts/set-terraform-gate.sh --target staging --gate enable_burst_alarm --state on', codes: [3] }]);
    const r = sit(['--target', 'staging', '--from-step', 's01e', '--to-step', 's02']);
    expect(r.status, r.out).toBe(3);
    expect(r.out).toMatch(/VERDICT: PENDING: deferred s01e +\(exit 3\)/);
    expect(rows().map((c) => [c[3], c[5]])).toEqual([['s01e', 'deferred (its outcome cannot be proved yet)'], ['s02', 'ok']]);
    const s = sit(['--target', 'staging', '--from-step', 's01e', '--to-step', 's01e', '--status']);
    expect(s.status).toBe(3);
    expect(s.out).toMatch(/s01e +DEFERRED \(its outcome could not be proved yet at /);

    writeRules([{ match: 'scripts/set-terraform-gate.sh --target staging --gate enable_burst_alarm --state on', codes: [1] }]);
    const failed = sit(['--target', 'staging', '--from-step', 's01e', '--to-step', 's02']);
    expect(failed.status).toBe(1);
    expect(failed.out).toMatch(/VERDICT: STOPPED AT s01e/);
    expect(rows().at(-1)!.slice(3, 6)).toEqual(['s01e', expect.any(String), 'failed (exit 1)']);
  });

  // Defect caught: a staging step in no group, so neither sitting ever runs
  // it; one in both, so it runs twice; or a downtime step in the proofs
  // sitting, so the sitting promised to take no downtime takes some.
  it('puts every staging step in exactly one group, every downtime step in the drills', () => {
    const all = ids(dryArgs().stdout);
    const proofs = ids(dryArgs('--group', 'proofs').stdout);
    const drills = ids(dryArgs('--group', 'drills').stdout);
    expect(drills).toEqual(DRILLS);
    expect(proofs.filter((id) => drills.includes(id))).toEqual([]);
    expect(proofs).toEqual(all.filter((id) => !DRILLS.includes(id)));
    expect(proofs.length).toBeGreaterThan(20);
  });

  // Defect caught: the evidence drill given a fixed folder, which the export
  // refuses once it exists so every later sitting stops there, or one outside
  // the private checkout's ignored folder, where exported request logs could be
  // committed or left loose on the computer.
  it('gives the evidence drill a new folder in the private checkout, named for the run', () => {
    const r = sit(['--target', 'staging', '--from-step', 's13u', '--to-step', 's13u']);
    expect(r.status, r.out).toBe(0);
    const call = calls().find((c) => c.call.startsWith('scripts/preserve-host-evidence.sh'));
    expect(call, 'the evidence drill did not run').toBeDefined();
    const out = call!.call.match(/--out (\S+)$/)?.[1] ?? '';
    expect(out).toMatch(new RegExp(`^${root}/footbag_private_repo/readiness-evidence/staging-\\d{8}T\\d{6}Z$`));
  });

  // Defect caught: a group list naming a step the list lacks, holding one
  // step twice, or leaving one out, accepted, so a sitting silently skips or
  // repeats a step. The shipped check is lifted whole and run against a
  // fabricated list.
  it.each([
    ['a:p1 p2', 'b:p3', ''],
    ['a:p1 p9', 'b:p2 p3', "group a names 'p9', which is no step of the list"],
    ['a:p1 p2', 'b:p2 p3', "'p2' is in both the a and the b group"],
    ['a:p1', 'b:p3', "'p2' is in no group"],
  ])('the group check judges %j and %j', (first, second, bad) => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const fn = text.slice(text.indexOf('bad_group() {'), text.indexOf('\n}\n', text.indexOf('bad_group() {')) + 3);
    expect(fn).toMatch(/^bad_group\(\) \{[\s\S]*\n\}\n$/);
    const r = spawnSync('bash', ['-c', `${fn}\nSTEPS=('p1|read|tty|-|x' 'p2|read|tty|-|x' 'p3|read|tty|-|x')\nGROUPS_LIST=("$1" "$2")\nbad_group`, 'lifted', first, second], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(r.stdout).toBe(bad);
    expect(r.status).toBe(bad ? 1 : 0);
  });

  // Defect caught: a group run on production, whose passes must run in order;
  // a misspelled group running nothing and reading as done; a group cut by a
  // stretch so steps of it are silently left out; --changed choosing nothing
  // without a group to narrow; or a dry run reading the log after all.
  it.each([
    [['--target', 'production', '--group', 'proofs'], /--group is staging's alone/],
    [['--target', 'staging', '--group', 'proof'], /--group 'proof' is no group of the staging list \(proofs, drills\)/],
    [['--target', 'staging', '--group', 'proofs', '--from-step', 's02'], /does not combine with --from-step or --to-step; resume a group with --group proofs --changed/],
    [['--target', 'staging', '--group', 'drills', '--to-step', 's11k'], /does not combine with --from-step or --to-step/],
    [['--target', 'staging', '--changed'], /--changed narrows a group .* so it needs --group/],
  ])('refuses %j', (args, message) => {
    const r = spawnSync('bash', [SCRIPT, ...args, '--dry-run'], { encoding: 'utf-8', env: { ...process.env, ...env() }, ...SPAWN_GUARD });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(message);
    expect(calls()).toEqual([]);
  });

  it('refuses --changed in a dry run, which reads nothing, and lists a group dry', () => {
    const changed = spawnSync('bash', [SCRIPT, '--target', 'staging', '--group', 'proofs', '--changed', '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD });
    expect(changed.status).toBe(2);
    expect(changed.stderr).toMatch(/a dry run reads nothing/);
    const listed = dryArgs('--group', 'drills');
    expect(listed.status, listed.stderr).toBe(0);
  });

  // Defect caught: the proofs sitting running a step that takes staging down,
  // or skipping one of its own steps; or its report claiming the drills ran.
  it('runs the proofs group alone, in order, taking no downtime step', () => {
    const r = sit(['--target', 'staging', '--group', 'proofs'], YES(1));
    expect(r.status, r.out).toBe(0);
    expect(rows().map((c) => c[3])).toEqual(ids(dryArgs('--group', 'proofs').stdout));
    expect(firstCall(/restore-host|restore-db|incident-drill|deploy-migrate|--replace-instance|--restore-database/)).toBe(-1);
    expect(r.out).toMatch(/the staging steps outside the proofs group: not run \(--group\)/);
  });

  // Defect caught: a group run that stops naming steps of the other group as
  // not run, or handing the operator a resume that repeats the group's
  // one-time acts from its start or names a stretch the group refuses; or the
  // resume running again what already passed.
  it('stops inside a group naming only its own steps, and resumes it with --changed from the stop', () => {
    writeRules([{ match: 'scripts/send-test-alarm.sh --target staging --region us-west-2 --alarm *', codes: [1] }]);
    const r = sit(['--target', 'staging', '--group', 'proofs']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/VERDICT: STOPPED AT s04a/);
    expect(r.out).toMatch(/not run: s04b s04c s04d s04e s08a s08b/);
    expect(r.out).not.toMatch(/not run: [^\n]*s05b/);
    expect(r.out).toMatch(/--target staging --group proofs --changed/);
    expect(r.out).not.toMatch(/--from-step/);

    writeRules([]);
    const deploysBefore = calls().filter((c) => /^deploy_to_aws\.sh/.test(c.call)).length;
    const rowsBefore = rows().length;
    const resumed = sit(['--target', 'staging', '--group', 'proofs', '--changed'], YES(1));
    expect(resumed.status, resumed.out).toBe(0);
    const ran = rows().slice(rowsBefore).map((c) => c[3]);
    const proofs = ids(dryArgs('--group', 'proofs').stdout);
    expect(ran).toEqual(proofs.slice(proofs.indexOf('s04a')));
    expect(calls().filter((c) => /^deploy_to_aws\.sh/.test(c.call)).length).toBe(deploysBefore);
  });

  // Defect caught: --changed running every step again, so a re-sitting after
  // one script changed repeats the whole group; or missing the step whose own
  // script changed since its ok row; or re-asking what runs no traced code.
  it('runs again only the group steps whose code changed since their ok row', () => {
    expect(sit(['--target', 'staging', '--group', 'proofs'], YES(1)).status).toBe(0);
    append('scripts/terraform-apply-all.sh', 'the apply script changed');
    const status = sit(['--target', 'staging', '--group', 'proofs', '--changed', '--status']);
    expect(ids(status.out)).toEqual(['s01c']);
    const rowsBefore = rows().length;
    const r = sit(['--target', 'staging', '--group', 'proofs', '--changed']);
    expect(r.status, r.out).toBe(0);
    expect(rows().slice(rowsBefore).map((c) => c[3])).toEqual(['s01c']);
    expect(r.out).toMatch(/the proofs steps recorded ok and unchanged since: not run again \(--changed\)/);
  });

  // Defect caught: --changed taking up the durability comparison alone, which
  // has no digests saved in its run and can only fail again, rather than the
  // stretch from the save it is compared with.
  it('brings the stretch a step resumes from into --changed', () => {
    const same = 'DIGEST members rows=3 sha256=' + 'b'.repeat(64);
    writeRules([{ match: 'scripts/host-diagnostics.sh * table-digests', stdout: `${same}~DIGEST members rows=3 sha256=${'c'.repeat(64)}` }]);
    expect(sit(['--target', 'staging', '--from-step', 's05b', '--to-step', 's05e']).status).toBe(1);
    const s = sit(['--target', 'staging', '--group', 'drills', '--changed', '--status']);
    expect(ids(s.out).slice(0, 3)).toEqual(['s05b', 's05c', 's05e']);
  });
});

describe('the cutover passes', () => {
  const pass = (n: string, ...rest: string[]) => ['--target', 'production', '--pass', n, ...rest];
  const ids = () => rows().map((c) => c[3]);
  const result = (id: string) => rows().filter((c) => c[3] === id).at(-1)?.[5];
  const HEADER = '| Started (UTC) | Finished (UTC) | Target | Step | Command | Result | Notes |\n|---|---|---|---|---|---|---|';
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const AT = '2026-11-24T10:00:00Z';
  /** A log whose section for pass `n` holds ok rows for `done`, finished at `at`. */
  function logged(n: string, done: string[], at = AT): void {
    writeFileSync(logReal, `${LOG_HEAD}\n## ${Number(n) + 8}. Production-readiness sitting, pass ${n}\n\n${HEADER}\n${done.map((id) => `| ${at} | ${at} | production | ${id} | x | ok |  |`).join('\n')}\n`);
  }
  const LIVE: Rule = { match: 'scripts/production-live-marker.sh --status*', stdout: 'Marker /footbag/production/app/production_live currently reads: true' };
  const EMPTY_OUTBOX: Rule = { match: 'scripts/host-diagnostics.sh * outbox-pending', stdout: '[]' };
  const PAYMENTS_ARMED: Rule = {
    match: 'scripts/arming.sh --target production --status*',
    stdout: 'tfvars (x.tfvars): payments_armed = armed\\nSSM  (/footbag/production/app/payments_armed): armed',
  };
  const PAUSE = 'scripts/payments-pause.sh --target production --pause --reason paused-until-launch';
  const pauses = () => calls().filter((c) => c.call === PAUSE);

  // Defect caught: a copy of the whole archive, hours long, run while the site
  // is down behind the notice; or cutover day going ahead with the archive's
  // source never switched, or starting the switch and its copy that day.
  it('switches the archive\'s source before cutover day, which only reads that it is done', () => {
    const COPIES = /publish-archive|backup-legacy-mirror|backfill-replication|sync-archive|archive-source-switch(?!.*--dry-run)/;
    const dry = (n: string) => spawnSync('bash', [SCRIPT, ...pass(n), '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.split('\n');
    expect(['4', '5', '6'].flatMap((n) => dry(n).filter((l) => COPIES.test(l)))).toEqual([]);
    expect(dry('3').filter((l) => COPIES.test(l)).map((l) => l.trim().split(/\s+/)[0])).toEqual(['p3-6c']);

    const SWITCH = 'scripts/archive-source-switch.sh --target production --dry-run';
    const check = pass('4', '--from-step', 'p4-7', '--to-step', 'p4-7');
    writeRules([{ match: SWITCH, stdout: 'Dry run: every precondition holds; nothing changed.' }]);
    expect(sit(check).status).toBe(1);
    writeRules([{ match: SWITCH, stdout: 'The production archive bucket is already the source of truth; nothing to do.' }]);
    expect(sit(check).status).toBe(0);
  });

  // Defect caught: the load run before the accounts it refuses are read,
  // payments left open past it, or production made live before its rollback
  // snapshot exists and has been drilled.
  it('loads, pauses, snapshots, drills and only then goes live, recording it in its own section', () => {
    writeRules([LIVE]);
    const r = sit(pass('4', '--from-step', 'p4-7a', '--to-step', 'p4-10c'), YES(1));
    expect(r.status, r.out).toBe(0);
    expect(stepCalls().map((c) => [c.call.replace(/^scripts\//, ''), c.line])).toEqual([
      ['host-diagnostics.sh --target production login-capable', PASSWORD],
      ['verify-production-release.sh --ci-green', ''],
      ['deploy_to_aws.sh --target production --all-data -W --final-member-load', ''],
      [PAUSE.replace('scripts/', ''), PASSWORD],
      ['host-diagnostics.sh --target production tier-mapping', PASSWORD],
      ['verify-final-import.sh --target production', ''],
      ['npm run test:smoke -- --target production', ''],
      ['pre-cutover-checklist.sh --target production --skip-tests --skip-outbox --skip-dns-ttl', PASSWORD],
      ['restore-db.sh --target production --drill --pre-flip --bucket footbag-production-db-snapshots-dr', PASSWORD],
      ['verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator --outbox', PASSWORD],
      ['production-live-marker.sh --set live --dry-run --profile footbag-operator', ''],
      ['production-live-marker.sh --set live --profile footbag-operator', ''],
      ['production-live-marker.sh --status --profile footbag-operator', ''],
      // The site reads the marker as it starts, so without this the first
      // administrator's own record is kept as test data.
      ['restart-host.sh --target production', PASSWORD],
    ]);
    expect(log().indexOf('| p4-10a |')).toBeGreaterThan(log().indexOf('## 12. Production-readiness sitting, pass 4'));
  });

  // Defect caught: the notice put up and then held up for work that needs
  // neither the moved records nor the moved mail: the load, its drills, the
  // first administrator, the walk or the go decision.
  it('finishes the load and the go decision before the records move, and begins the notice with the switch', () => {
    const steps = (n: string) => spawnSync('bash', [SCRIPT, ...pass(n), '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout
      .split('\n').filter((l) => /^ {2}p\S/.test(l));
    const load = steps('4');
    const notice = steps('5');
    for (const work of [/--final-member-load/, /--pause --reason paused-until-launch/, /--drill --pre-flip/, /production-live-marker\.sh --set live --profile/, /admin-bootstrap-token\.sh .*provision/, /test:smoke/, /Certification\./]) {
      expect(load.filter((l) => work.test(l)), String(work)).toHaveLength(1);
      expect(notice.filter((l) => work.test(l)), String(work)).toEqual([]);
    }
    for (const moves of [/--stage record-switch/, /--stage mail-day/, /--stage ops-alert/]) {
      expect(load.filter((l) => moves.test(l)), String(moves)).toEqual([]);
      expect(notice.filter((l) => moves.test(l)), String(moves)).toHaveLength(1);
    }
    // Only reads of what would stop the window part way, then the go, stand
    // before the switch.
    const switched = notice.findIndex((l) => /--stage record-switch$/.test(l));
    expect(notice.slice(0, switched).map((l) => l.trim().split(/\s+/).slice(0, 2).join(' '))).toEqual([
      'p4-0 read', 'p4-0a read', 'p6-0a read', 'p6-0c read', 'p6-0d read', 'p6-0 ask',
    ]);
    // Defect caught: the queue checks, which nothing in the window stands on,
    // holding the notice up; or a queue's digests turned on before its address
    // is proved to take mail.
    expect(notice.filter((l) => /suppressed-destination|verify-queue-addresses|--inbox/.test(l))).toEqual([]);
    const launch = steps('6');
    const queues = launch.findIndex((l) => /verify-queue-addresses\.sh --target production$/.test(l));
    expect(queues).toBeGreaterThan(0);
    expect(queues).toBeLessThan(launch.findIndex((l) => /topic-routes$/.test(l)));
  });

  // Defect caught: the frozen release read before it is what staging and
  // production run, or the testers walking the release before it; or a second
  // full load, which would replace the database pass 4 replaces anyway.
  it('puts the frozen commit on staging and production before anything reads or walks it, and nothing before the freeze is said ready', () => {
    const ids = spawnSync('bash', [SCRIPT, ...pass('3'), '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
    const at = (re: RegExp) => { const m = re.exec(ids); expect(m, String(re)).not.toBeNull(); return m!.index; };
    expect(ids).not.toMatch(/--all-data|--final-member-load|--from-csv/);
    const rebuild = at(/deploy_to_aws\.sh --target production$/m);
    expect(at(/ {2}p3-0 +ask /)).toBeLessThan(at(/deploy_to_aws\.sh --target staging$/m));
    expect(at(/deploy_to_aws\.sh --target staging$/m)).toBeLessThan(at(/verify-release-candidate\.sh$/m));
    expect(at(/run_all_tests\.sh --zap --audit/)).toBeLessThan(at(/verify-release-candidate\.sh$/m));
    expect(at(/verify-release-candidate\.sh$/m)).toBeLessThan(rebuild);
    for (const read of [/ {2}p3-3-b /, /verify-archive-edge\.sh/, /verify-preview\.sh/, /verify-prelive-probes\.sh/, /The prompted checklist on preview/]) {
      expect(at(read), String(read)).toBeGreaterThan(rebuild);
    }

    sit(pass('3', '--from-step', 'p3-0a', '--to-step', 'p3-0a'));
    sit(pass('3', '--from-step', 'p3-3b', '--to-step', 'p3-3b'));
    expect([result('p3-0a'), result('p3-3b')]).toEqual(['skipped (needs p3-0 p3-0z)', 'skipped (needs p3-0 p3-1)']);
    expect(firstCall(/deploy_to_aws/)).toBe(-1);
  });

  // Defect caught: a commit without its frozen schema baseline deployed to
  // staging and put through the full test gate, the longest steps of the
  // pass, before the release-candidate check refuses it and both run again.
  it('reads the frozen schema baseline before the staging deploy, and deploys only once it passes', () => {
    const stretch = pass('3', '--from-step', 'p3-0', '--to-step', 'p3-0a');
    const baseline = 'scripts/verify-release-candidate.sh --baseline-only';
    const ids = spawnSync('bash', [SCRIPT, ...pass('3'), '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
    expect(ids.indexOf(baseline)).toBeGreaterThan(0);
    expect(ids.indexOf(baseline)).toBeLessThan(ids.indexOf('deploy_to_aws.sh --target staging'));

    writeRules([{ match: baseline, codes: [1] }]);
    const refused = sit(stretch, YES(1));
    expect(refused.status, refused.out).toBe(1);
    expect(result('p3-0z')).toMatch(/^failed/);
    expect(firstCall(/deploy_to_aws/)).toBe(-1);

    writeRules([]);
    const passed = sit(stretch, YES(1));
    expect(passed.status, passed.out).toBe(0);
    expect(result('p3-0z')).toBe('ok');
    expect(stepCalls().map((c) => c.call).slice(-2)).toEqual([baseline, 'deploy_to_aws.sh --target staging']);
  });

  // Defect caught: footbag.org moved to the notice before the load is live, by
  // a pass 5 started on its own, so the notice stays up for the whole load.
  it('does not move the records while production still reads pre-live', () => {
    writeRules([{ match: LIVE.match, stdout: LIVE.stdout!.replace('true', 'false') }]);
    const r = sit(pass('5', '--from-step', 'p4-0', '--to-step', 'p4-1'));
    expect(r.out).toMatch(/VERDICT: STOPPED AT p4-0a/);
    logged('5', ['p6-0']);
    sit(pass('5', '--from-step', 'p4-1', '--to-step', 'p4-1'));
    expect(result('p4-1')).toBe('skipped (needs p4-0a p6-0a p6-0c p6-0d)');
    expect(firstCall(/record-switch/)).toBe(-1);
    writeRules([LIVE]);
    expect(sit(pass('5', '--from-step', 'p4-0', '--to-step', 'p4-1'), YES(1)).status).toBe(0);
    expect(firstCall(/record-switch/)).toBeGreaterThan(-1);
  });

  // Defect caught: the members' real data loaded by code continuous
  // integration has not finished with, in one run or on a resume at the load.
  it('does not load the members until CI is green on the commit', () => {
    writeRules([{ match: 'scripts/verify-production-release.sh --ci-green', codes: [1] }]);
    const r = sit(pass('4', '--from-step', 'p4-7z', '--to-step', 'p4-8a'));
    expect(r.out).toMatch(/VERDICT: STOPPED AT p4-7z/);
    sit(pass('4', '--from-step', 'p4-8a', '--to-step', 'p4-8a'));
    expect(result('p4-8a')).toBe('skipped (needs p4-7z)');
    expect(firstCall(/final-member-load/)).toBe(-1);
  });

  // Defect caught: production made live on a resume, with no rollback drill
  // taken in that run, or with payments still open on the stub.
  it.each([
    ['drilled the rollback snapshot', ['p4-8b', 'p4-9', 'p4-9a'], /^skipped \(needs .*\bp4-9a\b/],
    ['taken the rollback snapshot', ['p4-8b'], /^skipped \(needs .*\bp4-9 /],
    ['paused payments', ['p4-9', 'p4-9a'], /^skipped \(needs .*\bp4-8b\b/],
    // Defect caught: bad member data made live by a resume past a check that
    // failed, after which the reload that would fix it is refused.
    ['passed its member tier check', ['p4-8b', 'p4-9'], /^skipped \(needs .*\bp4-8c\b/],
    ['passed its final import check', ['p4-8b', 'p4-9'], /^skipped \(needs .*\bp4-8d\b/],
    ['passed its smoke test', ['p4-8b', 'p4-9'], /^skipped \(needs .*\bp5-6\b/],
  ] as [string, string[], RegExp][])('does not go live in a run that has not %s', (_why, done, why) => {
    logged('4', done);
    sit(pass('4', '--from-step', 'p4-10a', '--to-step', 'p4-10a'));
    expect(result('p4-10a')).toMatch(why);
    expect(firstCall(/--set live/)).toBe(-1);
  });

  /** A pass 4 log holding exactly these rows: [step, finished at, result]. */
  function loggedRows(entries: Array<[string, string, string?]>): void {
    writeFileSync(logReal, `${LOG_HEAD}\n## 12. Production-readiness sitting, pass 4\n\n${HEADER}\n${entries.map(([id, at, res]) => `| ${at} | ${at} | production | ${id} | x | ${res ?? 'ok'} |  |`).join('\n')}\n`);
  }
  const AFTER = '2026-11-24T11:00:00Z';
  const LATER = '2026-11-24T12:00:00Z';
  const AFTER_LOAD = ['p4-8b', 'p4-9', 'p4-9a', 'p4-9b'];

  // Defect caught: production made live after the final load was run a second
  // time, on the payments pause and the rollback snapshot taken against the
  // database that load replaced, because an ok row counts whenever it was made.
  // A load that failed once its command started may already have replaced the
  // database, so it renews them too; one skipped before it started does not.
  it.each([
    ['ok', true],
    ['failed (exit 1)', true],
    ['interrupted', true],
    ['skipped (needs p4-7z)', false],
    ['interrupted (not started)', false],
    ['failed (health)', false],
  ] as [string, boolean][])('owes the steps after the load again once the load runs again (its row: %s)', (loadResult, owed) => {
    loggedRows([['p4-8a', AT], ...AFTER_LOAD.map((id): [string, string] => [id, AT]), ['p4-8a', AFTER, loadResult]]);
    sit(pass('4', '--from-step', 'p4-10a', '--to-step', 'p4-10a'));
    const goLive = result('p4-10a') ?? '';
    // The snapshot's drill (p4-9a) is a read, which going live needs taken in
    // its own run whatever the log holds, so only the two acts are judged here.
    for (const id of ['p4-8b', 'p4-9']) {
      expect(goLive, `${loadResult}: ${id}`).toMatch(owed ? new RegExp(`^skipped \\(needs .*\\b${id}\\b`) : new RegExp(`^(?!.*\\b${id}\\b)`));
    }
    expect(firstCall(/--set live/)).toBe(-1);
  });

  // Defect caught: a pause or snapshot taken again after the second load still
  // read as owed, so the site can never go live after a reload.
  it('counts the steps after the load once they have run again after it', () => {
    loggedRows([['p4-8a', AT], ['p4-8a', AFTER], ...AFTER_LOAD.map((id): [string, string] => [id, LATER])]);
    sit(pass('4', '--from-step', 'p4-10a', '--to-step', 'p4-10a'));
    expect(result('p4-10a') ?? '').toMatch(/^skipped \(needs /);
    expect(result('p4-10a') ?? '').not.toMatch(/\bp4-8b\b|\bp4-9\b(?!a)/);
  });

  // Defect caught: the status read shows the pre-cutover checklist and the
  // payments pause as done after a newer load, so the operator stops short.
  it('shows each step a newer load made owed again in --status', () => {
    loggedRows([...AFTER_LOAD.map((id): [string, string] => [id, AT]), ['p4-8a', AFTER]]);
    const r = sit(pass('4', '--status'));
    for (const id of AFTER_LOAD) expect(r.out).toMatch(new RegExp(`\\b${id} +OWED AGAIN \\(p4-8a ran again after it\\)`));
    expect(r.out).not.toMatch(/\bp4-8c +OWED AGAIN/);
  });

  // Defect caught: a marker read that passes on a production still reading
  // pre-live.
  it('stops when the marker does not read live after the flip', () => {
    const r = sit(pass('4', '--from-step', 'p4-10b', '--to-step', 'p4-10b'));
    expect(r.out).toMatch(/VERDICT: STOPPED AT p4-10b/);
  });

  // Defect caught: a load that fails after replacing the database, or a run
  // ended right after it, leaving payments open on a stub that grants tiers.
  it.each([
    ['the load fails', [{ match: 'deploy_to_aws.sh *', codes: [1] }], 1],
    ['the run ends at the load', [], 0],
  ] as [string, Rule[], number][])('pauses payments at once when %s', (_why, rules, status) => {
    writeRules(rules);
    const r = sit(pass('4', '--from-step', 'p4-7z', '--to-step', 'p4-8a'));
    expect(r.status, r.out).toBe(status);
    expect(pauses().map((c) => c.line)).toEqual([PASSWORD]);
    expect(result('p4-8b')).toBe('ok');
  });

  // Defect caught: a pause that could not be made reported as nothing owed,
  // or asked for a second time the moment it is declined.
  it('reports payments still open when the pause itself fails, without trying it again', () => {
    writeRules([{ match: 'scripts/payments-pause.sh *', codes: [1] }]);
    const r = sit(pass('4', '--from-step', 'p4-7z', '--to-step', 'p4-8b'));
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/payments are not paused after the final load/);
    expect(pauses()).toHaveLength(1);
  });

  // Defect caught: a pause already made run again at every later stop, or one
  // made before any load; a pause older than the newest load taken as enough.
  it('pauses only when no pause has followed the newest load', () => {
    const stop = () => {
      rmSync(stubLog, { force: true });
      sit(pass('4', '--from-step', 'p4-8d', '--to-step', 'p4-8d'));
      return pauses().length;
    };
    writeRules([{ match: 'scripts/verify-final-import.sh *', codes: [1] }]);
    expect(stop()).toBe(0);
    logged('4', ['p4-8a', 'p4-8b']);
    expect(stop()).toBe(0);
    logged('4', ['p4-8b', 'p4-8a']);
    writeFileSync(logReal, log().replace(`| ${AT} | ${AT} | production | p4-8a`, '| 2026-11-24T11:00:00Z | 2026-11-24T11:00:00Z | production | p4-8a'));
    expect(stop()).toBe(1);
  });

  // Defect caught: an interrupt after the load leaving payments open unsaid,
  // or prompting in a cleanup the next keystroke would answer.
  it('names the pause, without running it, when an interrupt ends a run after the load', () => {
    // The load holds on a pipe nobody writes, so the interrupt always lands
    // while it runs; its read gives up on its own so the run can end.
    const hold = join(dir, 'hold');
    expect(spawnSync('mkfifo', [hold], SPAWN_GUARD).status).toBe(0);
    writeFileSync(join(root, 'deploy_to_aws.sh'), `#!/usr/bin/env bash\nread -r -t 8 _ <> ${JSON.stringify(hold)}\n`);
    // In the foreground, so the production password prompt before it can read the terminal.
    const r = sit(pass('4', '--from-step', 'p4-7z', '--to-step', 'p4-8b'), [], { wrap: 'timeout --foreground --preserve-status -s INT 4' });
    expect(r.status, r.out).toBe(130);
    expect(result('p4-8a')).toBe('interrupted');
    // Production's password is typed, so the command names no file to redirect.
    expect(r.out).toContain(`payments are not paused after the final load; put it right now with bash ${PAUSE}`);
    expect(r.out).not.toContain('< <credential file>');
    expect(pauses()).toEqual([]);
  });

  const RETURN = 'scripts/production-cutover.sh --target production --stage window';
  const DEPLOY = 'deploy_to_aws.sh --target production';
  const returns = () => calls().filter((c) => c.call === RETURN).length;
  const deploys = () => calls().filter((c) => c.call === DEPLOY).length;

  // Defect caught: the rehearsal's deploy or its walk run with no rehearsal
  // begun, so the deploy reads a window-state host as the rehearsal and the
  // walk's row reads as proof of one.
  it('deploys and walks the rehearsal only once it has begun', () => {
    logged('2', ['p2-5k']);
    sit(pass('2', '--from-step', 'p2-9c', '--to-step', 'p2-9d'));
    expect([result('p2-9c'), result('p2-9d')]).toEqual(['skipped (needs p2-9b)', 'skipped (needs p2-9c)']);
    expect(deploys()).toBe(0);
  });

  // Defect caught: a failed walk or deploy in the rehearsal blocking the
  // return, which leaves production building links and mail against www.
  it('returns from a rehearsal whose own steps did not pass', () => {
    logged('2', ['p2-5k', 'p2-9b', 'p2-9c']);
    const r = sit(pass('2', '--from-step', 'p2-9e', '--to-step', 'p2-9e'));
    expect(r.status, r.out).toBe(0);
    expect(result('p2-9e')).toBe('ok');
    expect(returns()).toBe(1);
  });

  // Defect caught: a stop inside the rehearsal, or a run ended inside it,
  // leaving production in the rehearsal state with nothing said or done.
  it.each([
    ['the rehearsal\'s deploy fails', [{ match: 'deploy_to_aws.sh *', codes: [1, 0] }], ['p2-9c', 'p2-9g'], 1],
    ['the run ends with the rehearsal begun', [], ['p2-9b', 'p2-9b'], 0],
  ] as [string, Rule[], [string, string], number][])('returns production to the window state when %s', (_why, rules, [from, to], status) => {
    logged('2', from === 'p2-9c' ? ['p2-5k', 'p2-9b'] : ['p2-5k']);
    writeRules(rules);
    const r = sit(pass('2', '--from-step', from, '--to-step', to));
    expect(r.status, r.out).toBe(status);
    expect(returns()).toBe(1);
    // The return's deploy, which puts preview back on the host, follows it.
    expect(calls().findIndex((c) => c.call === RETURN)).toBeLessThan(calls().map((c) => c.call).lastIndexOf(DEPLOY));
    expect([result('p2-9e'), result('p2-9f')]).toEqual(['ok', 'ok']);
  });

  // Defect caught: a return already made run again at a later stop.
  it('does not return again once the rehearsal has been returned from', () => {
    logged('2', ['p2-5k', 'p2-9b', 'p2-9e', 'p2-9f']);
    writeRules([{ match: 'scripts/verify-host-env.sh *', codes: [1] }]);
    const r = sit(pass('2', '--from-step', 'p2-9g', '--to-step', 'p2-9g'));
    expect(r.out).toMatch(/VERDICT: STOPPED AT p2-9g/);
    expect(returns()).toBe(0);
    expect(deploys()).toBe(0);
  });

  // Defect caught: an earlier pass's drill, whose backup predates the final
  // load, taken as proof of a backup after it.
  it('drills backups after the marker only as ones holding this pass\'s administrator claim', () => {
    logged('4', ['p5-2a', 'p5-2c']);
    const r = sit(pass('4', '--from-step', 'p5-4a', '--to-step', 'p5-4b'));
    expect(r.status, r.out).toBe(0);
    const want = `--audit-action admin.bootstrap_grant --audit-since ${AT}`;
    expect(stepCalls().map((c) => c.call)).toEqual([
      `scripts/restore-db.sh --target production --drill ${want}`,
      `scripts/restore-db.sh --target production --drill --bucket footbag-production-db-snapshots-dr ${want}`,
    ]);
  });

  // Defect caught: the notice put on footbag.org, or anything after it, without
  // the go: declined, or reached by a resume past the question.
  it('opens no window on a declined go, nor from any step past an unanswered one', () => {
    writeRules([LIVE, EMPTY_OUTBOX]);
    const declined = sit(pass('5'), ['no']);
    expect(declined.out).toMatch(/VERDICT: STOPPED AT p6-0 /);
    expect(stepCalls().length).toBe(5);
    rmSync(stubLog, { force: true });
    const past = sit(pass('5', '--from-step', 'p4-1'));
    expect(past.status, past.out).toBe(3);
    expect(stepCalls()).toEqual([]);
    const held = rows().filter((c) => /^skipped/.test(c[5])).map((c) => c[3]);
    expect(held.length).toBeGreaterThan(12);
    expect(held).toContain('p6-2c');
  });

  // The window as the cutover log's own table holds it, every result empty.
  const RESULTS = [
    'Mail apply', '`scripts/verify-mail-records.sh --stage mail-day` passes', 'Outside tests, incl. a two-way one',
    '`admin@` receive-and-reply test', 'Certificate-address bounce test', 'Alarm subscriptions confirmed (both)',
    'Test alarm (`scripts/send-test-alarm.sh`) received by all three watchers',
  ];
  const withResultsTable = (results = RESULTS) => writeFileSync(logReal, `${LOG_HEAD}\n### 4a. Earlier\n\n| Reading | Value | When measured | Notes |\n|---|---|---|---|\n| Mail apply | | | an earlier table |\n\n### 4b. T-0\n\n| Reading | Value | When measured | Notes |\n|---|---|---|---|\n${results.map((r) => `| ${r} | | | keep me |`).join('\n')}\n`);
  /** The cells of each results row in section 4b. */
  const results = () => log().slice(log().indexOf('### 4b.')).split('\n')
    .filter((l) => l.startsWith('|')).map((l) => l.split('|').map((c) => c.trim()).slice(1, 5)).slice(2, 2 + RESULTS.length);
  const WINDOW = (from: string, to: string, answers: number) => sit(pass('5', '--from-step', from, '--to-step', to), YES(answers));

  // Defect caught: mail moved before Google takes it; mail paused before the
  // sender check, which needs it; the www move run before the pause, or before
  // the mail results are a yes; or the results asked for before the alarms
  // they judge were raised. The three questions answered are the go, Workspace
  // mail on, and the results: the window asks nothing about administrators.
  it('runs the window in order, and fills in the results the opening waits on', () => {
    writeRules([LIVE, EMPTY_OUTBOX]);
    withResultsTable();
    const r = sit(pass('5'), YES(3));
    expect(r.status, r.out).toBe(0);
    expect(stepCalls().map((c) => c.call.replace(/^scripts\//, '').trimEnd())).toEqual([
      'terraform-apply-all.sh --target production --check',
      'production-live-marker.sh --status --profile footbag-operator',
      'check-certificate-transparency.sh --domain footbag.org',
      // The launch deploy refuses on these rules, which would leave mail
      // paused half way through the window.
      'verify-production-release.sh --launch',
      'check-env-health.sh --target production --burst-only --min-burst 30',
      'production-cutover.sh --target production --stage record-switch',
      'verify-cutover-notice.sh --front-door --expect-notice',
      'mail-domain-cutover.sh --target production --stage mail-day --resolver 8.8.8.8',
      'verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator --dmarc-alignment',
      'verify-prod-email.sh --profile footbag-production-runtime --read-profile footbag-operator',
      'mail-domain-cutover.sh --target production --stage ops-alert --address ops-alert@footbag.org',
      'confirm-alarm-subscription.sh --target production',
      'send-test-alarm.sh --target production --alarm footbag-production-alerting-disabled',
      'send-test-alarm.sh --target production --region us-west-2 --alarm footbag-production-snapshots-hourly-replication-stopped',
      'host-diagnostics.sh --target production outbox-pending',
      'outbound-mail-pause.sh --target production --pause --reason launch-base-address-change',
      'production-cutover.sh --target production --stage launch',
      'deploy_to_aws.sh --target production --launch-release',
    ]);
    expect(results().map((c) => [c[0], /^(applied|pass)\b/.test(c[1]!), /^\d{4}-\d{2}-\d{2}T/.test(c[2]!), c[3]]))
      .toEqual(RESULTS.map((label) => [label, true, true, 'keep me']));
    expect(results()[0]![1]).toMatch(/^applied/);
    // The same label in an earlier section is another table's.
    expect(log()).toContain('| Mail apply | | | an earlier table |');
  });

  // Defect caught: a mail or alarm result written as passed though its step
  // failed, was declined or was put off, so the launch stage opens the site on
  // mail nobody proved.
  it.each([
    ['the mail apply fails', [{ match: 'scripts/mail-domain-cutover.sh *', codes: [1] }], 'p4-2a', 0],
    ['an alarm subscription is left pending', [{ match: 'scripts/confirm-alarm-subscription.sh *', codes: [3] }], 'p4-6a', 0],
    ['the outside results are not a yes', [], 'p4-3', -1],
  ] as [string, Rule[], string, number][])('leaves the result unwritten when %s', (_why, rules, id, answers) => {
    writeRules(rules);
    withResultsTable();
    const at = iso(Date.now() - 60_000);
    writeFileSync(logReal, `${log()}\n## 13. Production-readiness sitting, pass 5\n\n${HEADER}\n${['p6-0', 'p4-2', 'p4-2a', 'p4-6b', 'p4-6c'].filter((k) => k !== id).map((k) => `| ${at} | ${at} | production | ${k} | x | ok |  |`).join('\n')}\n`);
    const r = answers < 0 ? sit(pass('5', '--from-step', id, '--to-step', id), ['no']) : WINDOW(id, id, 0);
    expect(r.status).not.toBe(0);
    expect(rows().some((c) => c[3] === id && c[5] !== 'ok')).toBe(true);
    expect(results().map((c) => c[1])).toEqual(RESULTS.map(() => ''));
  });

  /** The results table with every result already passed, and pass 5's rows for `done`. */
  const heldWindow = (done: string[], later: string[] = []) => {
    withResultsTable();
    const at = iso(Date.now() - 60_000);
    const after = iso(Date.now() - 30_000);
    const row = (k: string, t: string) => `| ${t} | ${t} | production | ${k} | x | ok |  |`;
    writeFileSync(logReal, `${log().replaceAll('| | | keep me |', `| pass (earlier) | ${at} | keep me |`)}\n## 13. Production-readiness sitting, pass 5\n\n${HEADER}\n${[...done.map((k) => row(k, at)), ...later.map((k) => row(k, after))].join('\n')}\n`);
  };
  const holdCalls = () => stepCalls().map((c) => c.call.trimEnd()).filter((c) => HOLD_CALLS.includes(c));
  const HOLD_CALLS = [
    'scripts/outbound-mail-pause.sh --target production --pause --reason mail-hold',
    'scripts/mail-domain-cutover.sh --target production --stage revert --resolver 8.8.8.8',
  ];

  // Defect caught: a failed mail test after the mail apply leaves no safe way
  // back but a hand-run revert; the revert run before outbound mail is paused,
  // so the platform's mail to footbag.org addresses bounces off the legacy
  // host onto SES's suppression list; or the results still read passed after
  // the revert, so the opening would go ahead on mail nobody proved.
  it('offers the hold when the results are not a yes, and on a yes pauses mail, reverts it and marks every result pending', () => {
    heldWindow(['p6-0', 'p4-2', 'p4-2a', 'p4-6b', 'p4-6c']);
    const r = sit(pass('5', '--from-step', 'p4-3'), ['no', 'yes']);
    expect(r.status).toBe(1);
    expect(stepCalls().map((c) => c.call.trimEnd())).toEqual(HOLD_CALLS);
    expect([result('p5-h1'), result('p5-h2')]).toEqual(['ok', 'ok']);
    expect(results().map((c) => [/^pending/.test(c[1]!), c[3]])).toEqual(RESULTS.map(() => [true, 'keep me']));
    expect(r.out).toMatch(/--pass 5 --from-step p4-2(\s|$)/);
    expect(firstCall(/stage launch|deploy_to_aws/)).toBe(-1);
  });

  // Defect caught: the hold run without the operator's yes, when fixing
  // forward on Google was the better answer.
  it('fixes forward on a no to the hold: nothing paused or reverted, and the run resumes at the results', () => {
    heldWindow(['p6-0', 'p4-2', 'p4-2a', 'p4-6b', 'p4-6c']);
    const r = sit(pass('5', '--from-step', 'p4-3'), ['no', 'no']);
    expect(r.status).toBe(1);
    expect(stepCalls()).toEqual([]);
    expect(results().map((c) => c[1])).toEqual(RESULTS.map(() => 'pass (earlier)'));
    expect(r.out).toMatch(/--pass 5 --from-step p4-3(\s|$)/);
  });

  // Defect caught: a second hold offered for a mail apply already reverted,
  // pausing and reverting twice.
  it('does not offer the hold again for a mail apply it already reverted', () => {
    heldWindow(['p6-0', 'p4-2', 'p4-2a', 'p4-6b', 'p4-6c', 'p5-h1', 'p5-h2']);
    const r = sit(pass('5', '--from-step', 'p4-3'), ['no', 'yes']);
    expect(r.status).toBe(1);
    expect(stepCalls()).toEqual([]);
    expect(r.out).toMatch(/--pass 5 --from-step p4-2(\s|$)/);
  });

  // Defect caught: the hold offered only at the results question, so a mail
  // apply or alarm subscription that fails leaves mail broken under the notice
  // with no way back but a hand-run revert.
  it.each([
    ['p4-2a', 'scripts/mail-domain-cutover.sh *--stage mail-day*', 1, ['p6-0', 'p4-2']],
    ['p4-6a', 'scripts/confirm-alarm-subscription.sh *', 1, ['p6-0', 'p4-2', 'p4-2a']],
  ] as [string, string, number, string[]][])('offers the hold when %s stops after the mail apply began', (id, match, code, done) => {
    writeRules([{ match, codes: [code] }]);
    heldWindow(done);
    const r = sit(pass('5', '--from-step', id, '--to-step', id), ['yes']);
    expect(r.status).not.toBe(0);
    expect(holdCalls()).toEqual(HOLD_CALLS);
    expect(result('p5-h2')).toBe('ok');
  });

  // Defect caught: mail reverted to the legacy host when it never moved, or
  // after the host has moved onto www, where the revert no longer restores
  // working mail and preview's forms are gone.
  it.each([
    ['before the mail apply', 'p4-6a', [{ match: 'scripts/confirm-alarm-subscription.sh *', codes: [1] }], ['p6-0']],
    ['after the www move began', 'p6-1', [{ match: 'scripts/host-diagnostics.sh * outbox-pending', stdout: '[ { id: 1 } ]' }], ['p6-0', 'p4-2', 'p4-2a', 'p4-4', 'p4-3']],
  ] as [string, string, Rule[], string[]][])('offers no hold on a stop %s', (_why, id, rules, done) => {
    writeRules(rules);
    heldWindow(done);
    const r = sit(pass('5', '--from-step', id, '--to-step', id), YES(3));
    expect(r.status).not.toBe(0);
    expect(holdCalls()).toEqual([]);
    expect(results().map((c) => c[1])).toEqual(RESULTS.map(() => 'pass (earlier)'));
  });

  // Defect caught: a hold from an earlier mail apply taken as covering the
  // re-apply, so a second failure after the fix leaves mail broken with no
  // hold offered.
  it('offers the hold again when the mail apply ran again after an earlier hold', () => {
    heldWindow(['p6-0', 'p4-2', 'p5-h1', 'p5-h2'], ['p4-2a', 'p5-h3', 'p4-6b', 'p4-6c']);
    const r = sit(pass('5', '--from-step', 'p4-3'), ['no', 'yes']);
    expect(r.status).toBe(1);
    expect(holdCalls()).toEqual(HOLD_CALLS);
  });

  // Defect caught: a revert that failed reported as a hold, its results marked
  // pending and the resume sent past a mail apply that may be half undone.
  it('leaves the results and the resume point as they were when the revert fails', () => {
    writeRules([{ match: 'scripts/mail-domain-cutover.sh *--stage revert*', codes: [1] }]);
    heldWindow(['p6-0', 'p4-2', 'p4-2a', 'p4-6b', 'p4-6c']);
    const r = sit(pass('5', '--from-step', 'p4-3'), ['no', 'yes']);
    expect(r.status).toBe(1);
    expect(result('p5-h2')).toBe('failed');
    expect(results().map((c) => c[1])).toEqual(RESULTS.map(() => 'pass (earlier)'));
    expect(r.out).toMatch(/--pass 5 --from-step p4-3(\s|$)/);
  });

  // Defect caught: mail moved forward again after a hold while outbound mail
  // stays paused, so the drain before the www move waits on an outbox that
  // never empties and the platform's own mail goes nowhere.
  it('resumes outbound mail once the mail apply has run again after a hold', () => {
    writeRules([LIVE]);
    heldWindow(['p6-0', 'p4-2', 'p5-h1', 'p5-h2']);
    const r = WINDOW('p4-2a', 'p4-2a', 0);
    expect(r.status, r.out).toBe(0);
    expect(stepCalls().map((c) => c.call.trimEnd())).toEqual([
      'scripts/mail-domain-cutover.sh --target production --stage mail-day --resolver 8.8.8.8',
      'scripts/outbound-mail-pause.sh --target production --resume --reason mail-reapplied',
    ]);
    expect(result('p5-h3')).toBe('ok');
  });

  // Defect caught: a run reading as clean though the table lacks a row the
  // launch stage refuses without, found only with the notice up.
  it('says so when the cutover log has no row for a result it proved', () => {
    withResultsTable(RESULTS.slice(1));
    const at = iso(Date.now() - 60_000);
    writeFileSync(logReal, `${log()}\n## 13. Production-readiness sitting, pass 5\n\n${HEADER}\n${['p6-0', 'p4-2'].map((k) => `| ${at} | ${at} | production | ${k} | x | ok |  |`).join('\n')}\n`);
    // Defect caught: a later section's row of the same name filled in instead,
    // and the missing one left unsaid.
    const later = '| Mail apply | | | a later table |';
    writeFileSync(logReal, log().replace('## 13.', `### 4c. After\n\n| Reading | Value | When measured | Notes |\n|---|---|---|---|\n${later}\n\n## 13.`));
    const before = results();
    const r = WINDOW('p4-2a', 'p4-2a', 0);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/has no row "Mail apply"/);
    expect(results()[0]![1]).toMatch(/^pass/);
    expect(results().slice(1)).toEqual(before.slice(1));
    expect(log()).toContain(later);
  });

  // Defect caught: the test alarm recorded as received because it was sent,
  // so the site opens on watchers nobody has heard from.
  it('records no test-alarm result until a person says the watchers had it', () => {
    withResultsTable();
    const at = iso(Date.now() - 60_000);
    writeFileSync(logReal, `${log()}\n## 13. Production-readiness sitting, pass 5\n\n${HEADER}\n| ${at} | ${at} | production | p6-0 | x | ok |  |\n`);
    const r = WINDOW('p4-6b', 'p4-6c', 0);
    expect(r.status, r.out).toBe(0);
    expect([result('p4-6b'), result('p4-6c')]).toEqual(['ok', 'ok']);
    expect(results().map((c) => c[1])).toEqual(RESULTS.map(() => ''));
  });

  // Defect caught: the queues' digests turned on, by a resume past a failed
  // check, for addresses never proved to take mail.
  it('does not turn on area digests while a queue address is unproved', () => {
    logged('6', ['p6-2d']);
    writeRules([{ match: 'scripts/verify-queue-addresses.sh *', codes: [1] }]);
    expect(sit(pass('6', '--from-step', 'p4-3a', '--to-step', 'p4-3a')).status).toBe(1);
    sit(pass('6', '--from-step', 'p6-4a', '--to-step', 'p6-4a'), YES(1));
    expect(result('p6-4a')).toBe('skipped (needs p4-3a)');
    expect(firstCall(/topic-routes/)).toBe(-1);
  });

  // Defect caught: a step of the window run by a resume past the one it
  // stands on, so mail is moved to a Google that bounces it, or paused while
  // it is still needed.
  it.each([
    ['p4-2a', ['p6-0'], 'p4-2'],
    ['p6-1', ['p6-0', 'p4-2a', 'p4-4'], 'p4-3'],
    ['p6-1a', ['p6-0', 'p4-2a', 'p4-3'], 'p4-4 p6-1'],
    ['p6-2b', ['p6-0'], 'p6-1a'],
    ['p6-2c', ['p6-0'], 'p6-2b'],
    ['p4-3', ['p6-0', 'p4-2a'], 'p4-6b p4-6c'],
  ])('holds %s in a window resumed past what it stands on (%j done)', (id, done, needs) => {
    logged('5', done);
    const r = sit(pass('5', '--from-step', id, '--to-step', id), YES(1));
    expect(r.status, r.out).toBe(3);
    expect(result(id)).toBe(`skipped (needs ${needs})`);
    expect(stepCalls()).toEqual([]);
  });

  // Defect caught: anything that stands on the site being open run before the
  // opening, by a resume past it.
  it('runs nothing after an opening that has not been made', () => {
    const r = sit(pass('6', '--from-step', 'p6-3a'), YES(5));
    expect(r.status, r.out).toBe(3);
    expect(stepCalls()).toEqual([]);
    expect(rows().filter((c) => !/^skipped/.test(c[5]))).toEqual([]);
    expect(ids().length).toBeGreaterThan(15);
  });

  // Defect caught: mail left paused once the site is open, or payments resumed
  // before they are armed.
  it('opens the site, then the rest in order, and leaves the 48-hour close deferred', () => {
    writeRules([EMPTY_OUTBOX, PAYMENTS_ARMED]);
    const r = sit(pass('6'), YES(5));
    expect(r.status, r.out).toBe(3);
    expect(stepCalls().map((c) => c.call.replace(/^scripts\//, '').trimEnd())).toEqual([
      'production-cutover.sh --target production --stage launch',
      'verify-cutover-notice.sh --front-door --expect-live',
      'verify-host-env.sh --target production',
      'npm run test:smoke -- --target production',
      'outbound-mail-pause.sh --target production --resume --reason launch-complete',
      'verify-queue-addresses.sh --target production',
      'host-diagnostics.sh --target production topic-routes',
      'create-stripe-endpoint.sh --target production --mode live --verify --repair',
      'create-stripe-endpoint.sh --target production --mode live --verify',
      'arming.sh --target production --switch payments --state armed --profile footbag-operator',
      'payments-pause.sh --target production --resume --reason launch',
      'arming.sh --target production --status --profile footbag-operator',
      'apply-account-baseline.sh --enable-alternate-contacts',
    ]);
    expect(result('p6-7a')).toMatch(/^deferred \(not due until /);
    for (const id of ['p6-7b', 'p6-7c', 'p6-7d']) expect(result(id), id).toMatch(/^skipped/);
  });

  // Defect caught: mail paused over a queue still holding messages that carry
  // the old address.
  it('does not pause mail or launch while the outbox holds anything', () => {
    writeRules([{ match: 'scripts/host-diagnostics.sh * outbox-pending', stdout: '[ { id: 1 } ]' }]);
    logged('5', ['p6-0', 'p4-2a', 'p4-4', 'p4-3']);
    const r = sit(pass('5', '--from-step', 'p6-1'));
    expect(r.out).toMatch(/VERDICT: STOPPED AT p6-1 /);
    expect(firstCall(/outbound-mail-pause|stage launch$/)).toBe(-1);
  });

  // Defect caught: the release rules the launch deploy refuses on met only
  // after the notice is up and mail is paused.
  it.each([
    ['a release', 'scripts/verify-production-release.sh*', 1, 'p6-0c'],
    ['a server short of CPU', 'scripts/check-env-health.sh --target production --burst-only *', 4, 'p6-0d'],
  ])('finds %s the launch deploy would refuse before it opens the window', (_why, match, code, at) => {
    writeRules([LIVE, { match, codes: [code] }]);
    const r = sit(pass('5'), YES(1));
    expect(r.out).toContain(`VERDICT: STOPPED AT ${at} `);
    expect(firstCall(/record-switch|outbound-mail-pause/)).toBe(-1);
  });

  // Defect caught: the read before the go passing at a level the deploy behind
  // the notice then refuses.
  it('holds the server to more CPU before the notice than the deploy behind it needs', () => {
    const limit = (text: string) => Number(/--burst-only --min-burst (\d+)/.exec(text)![1]);
    const deploy = readFileSync(join(process.cwd(), 'deploy_to_aws.sh'), 'utf-8');
    const read = spawnSync('bash', [SCRIPT, ...pass('5'), '--dry-run'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout;
    expect(limit(read)).toBeGreaterThan(limit(deploy));
  });

  // Defect caught: the close never runnable once 48 hours have passed, or
  // passed with a guard that would still let a rebuild through.
  it.each([[3, 0], [0, 1]])('closes after 48 hours on a guard exit of %d with status %d', (guard, status) => {
    logged('6', ['p6-2d'], iso(Date.now() - 49 * 60 * 60_000));
    writeRules([{ match: 'scripts/cutover-marker-host.sh * --check-guard', codes: [guard] }]);
    const r = sit(pass('6', '--from-step', 'p6-7a'));
    expect(r.status, r.out).toBe(status);
    expect(result('p6-7c')).toBe('ok');
  });
});

describe('production\'s password reaches every step that asks the host', () => {
  const PRODUCTION_BROWSER_CHECK = 'npm run test:deployed -- --target production';
  const browserCalls = () => stepCalls().filter((c) => c.call.endsWith('run test:deployed -- --target production'));

  // Defect caught: the browser check, which asks production's host for its
  // address, run without the password, so it asks at the terminal again in
  // the middle of the pass, once per row.
  it('hands the browser check the password typed at the start, with the marker, asking once', () => {
    const r = sit(['--target', 'production', '--from-step', 'p04b', '--to-step', 'p04b']);
    expect(r.status, r.out).toBe(0);
    expect(browserCalls().map((c) => [c.tty, c.line, c.marker])).toEqual([[false, PASSWORD, '1']]);
    expect(r.out.split(PRODUCTION_PROMPT).length, r.out).toBe(2);
  });

  // The same, for every production row that runs the browser check, not only
  // the one driven above.
  it('runs every production browser check as a row handed the password', () => {
    const text = readFileSync(SCRIPT, 'utf-8');
    const found = [...text.matchAll(/^ {2}'(p[^|']*)\|[^|]*\|([^|]*)\|[^|]*\|([^|']*)/gm)]
      .filter((m) => m[3] === PRODUCTION_BROWSER_CHECK);
    expect(found.map((m) => m[1])).toEqual(['p04b', 'p21c0', 'p90g1', 'p90q3', 'p3-3b1']);
    for (const m of found) expect(m[2], m[1]).toBe('cred');
  });

  // Defect caught: a sitting started with the handoff marker and a pipe taking
  // whatever the pipe carried as production's password, so the password the
  // pass hands to every host step was never typed by the person running it.
  it('asks at the terminal even when started with the handoff marker and a piped password', () => {
    const r = sit(['--target', 'production', '--from-step', 'p04b', '--to-step', 'p04b'], [PASSWORD], {
      stdin: `< <(printf '%s\\n' piped-not-typed)`,
      env: { FOOTBAG_HOST_PASSWORD_HANDOFF: '1' },
    });
    expect(r.status, r.out).toBe(0);
    expect(r.out.split(PRODUCTION_PROMPT).length, r.out).toBe(2);
    expect(browserCalls().map((c) => c.line)).toEqual([PASSWORD]);
    expect(r.out).not.toContain('piped-not-typed');
  });
});
