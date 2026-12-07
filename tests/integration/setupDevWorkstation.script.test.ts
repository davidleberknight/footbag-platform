/**
 * scripts/setup-dev-workstation.sh — installing a developer workstation's tools.
 *
 * The script installs operating-system packages and downloads binaries, so the
 * installing path is never exercised for real here. Every case runs it inside a
 * throwaway repository, with the package manager, the downloader and every tool
 * it checks replaced by stand-ins on a PATH the case builds. What is pinned is the
 * decision surface:
 *
 *   - a pinned download that disagrees with the version the push gate reads is
 *     refused before anything happens;
 *   - --check reports and changes nothing;
 *   - without a terminal to confirm on, nothing is installed;
 *   - a download whose checksum does not match is refused before it is unpacked;
 *   - a machine that already has everything is told so, with no prompt at all,
 *     which is what makes running it again safe;
 *   - the dev-tester link is made only to a clone, never over something that is
 *     not a link, and a machine GitHub does not admit carries on without it;
 *   - a dpkg run an earlier upgrade left half done is finished before apt is
 *     asked for anything, and a run it cannot clear stops there;
 *   - the Docker engine is moved to its pin, and held there, only where Docker's
 *     own apt package is installed and offers the pinned build for the running
 *     Ubuntu release, and the run fails if the engine still answers off the pin.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const REPO = process.cwd();
// The Node pin, read from the committed file the script checks against, so a
// Node bump never leaves this suite's "every tool at its pin" machine behind.
const NODE_PIN = readFileSync(join(REPO, '.nvmrc'), 'utf8').trim().replace(/^v/, '');
// The workstation Docker pin, read the same way, so an engine bump never leaves
// the engine stand-ins answering at the previous version. DOCKER_PIN_BUILD is
// the epoch, version and package revision (5:29.10.0-1), DOCKER_PIN_ENGINE the
// version the engine itself reports (29.10.0).
const DOCKER_PIN_BUILD = (
  /^DOCKER_ENGINE_WORKSTATION=([^~\n]+)/m.exec(readFileSync(join(REPO, 'ops', 'tool-versions.env'), 'utf8')) ?? []
)[1] ?? '';
const DOCKER_PIN_ENGINE = DOCKER_PIN_BUILD.replace(/^\d+:/, '').replace(/-.*$/, '');
// The ffmpeg pin, read the same way, so a re-pin never leaves the ffmpeg and
// ffprobe stand-ins answering at the previous version. The pin is Alpine's
// package version with its revision; the tools report it without the revision.
const FFMPEG_PIN = (
  /^FFMPEG_VERSION=(\S+)/m.exec(readFileSync(join(REPO, 'ops', 'tool-versions.env'), 'utf8')) ?? []
)[1]?.replace(/-r\d+$/, '') ?? '';
// The machine's own jq, which the jq stand-in hands every call but --version to.
const REAL_JQ = (spawnSync('bash', ['-c', 'command -v jq'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout ?? '').trim();

/**
 * A venv interpreter that behaves like a working one: it reports the pinned
 * version, pip answers, and a dry-run install finds nothing to install.
 */
const HEALTHY_VENV_PYTHON = [
  '#!/bin/bash',
  'if [ "$1" = "-c" ]; then echo 3.12.12; exit 0; fi',
  'if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then exit 0; fi',
  'exit 0',
  '',
].join('\n');

let root: string;
let repo: string;
let stubs: string;
let home: string;
let aptLog: string;

function file(path: string, body: string, mode = 0o644) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  chmodSync(path, mode);
}

function stub(name: string, body: string) {
  file(join(stubs, name), `#!/bin/bash\n${body}\n`, 0o755);
}

/**
 * The lockfile and npm's record of what it installed, agreeing unless a case
 * says otherwise.
 */
function writeNpmState(installedVersion = '1.2.3') {
  const lock = (version: string) =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture' },
        'node_modules/left-pad': { version },
        'node_modules/@esbuild/darwin-arm64': { version: '0.1.0', optional: true },
      },
    });
  file(join(repo, 'package-lock.json'), lock('1.2.3'));
  file(join(repo, 'node_modules', '.package-lock.json'), lock(installedVersion));
}

/** Every tool at its pinned version, so the machine needs nothing. */
function stubCompleteMachine() {
  stub('python3.12', 'echo 3.12.12');
  // The version answer is the stand-in; everything else is the real node, which
  // the dependency check runs.
  stub('node', `[ "$1" = -v ] && { echo v${NODE_PIN}; exit 0; }\nexec ${process.execPath} "$@"`);
  stub('gitleaks', 'echo 8.24.3');
  stub('terraform', 'echo "Terraform v1.14.7"');
  // The engine answers at the pinned workstation version (the version part of
  // the apt pin), which the closing report compares.
  stub('docker', `[ "$1" = version ] && echo ${DOCKER_PIN_ENGINE}; exit 0`);
  stub('dpkg-query', 'printf "install ok installed"');
  // sqlite3, jq, age, ffmpeg and ffprobe answer with their pinned versions. jq
  // is otherwise the real one: the script reads the browser manifest with it.
  stub('sqlite3', 'echo "3.51.2 2026-01-09 17:27:48 stub"');
  stub('age', 'echo v1.1.1');
  stub('jq', `[ "$1" = --version ] && { echo jq-1.7.1; exit 0; }\nexec ${REAL_JQ} "$@"`);
  for (const tool of ['ffmpeg', 'ffprobe']) stub(tool, `echo "${tool} version ${FFMPEG_PIN} Copyright (c) 2000-2026"`);
  file(join(home, '.cache', 'ms-playwright', 'chromium-1234', 'INSTALLATION_COMPLETE'), '');
  writeNpmState();
  file(
    join(repo, 'node_modules', 'playwright-core', 'browsers.json'),
    JSON.stringify({ browsers: [{ name: 'chromium', revision: '1234' }, { name: 'firefox', revision: '9' }] }),
  );
  // Working environments: the pinned interpreter, pip present, requirements met.
  for (const bin of [
    join(repo, 'legacy_data', '.venv', 'bin', 'python'),
    join(repo, 'legacy_data', '.venv', 'bin', 'python3'),
    join(repo, 'scripts', '.venv', 'bin', 'python3'),
  ]) {
    file(bin, HEALTHY_VENV_PYTHON, 0o755);
  }
  spawnSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repo, ...SPAWN_GUARD });
}

function run(args: string[], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [join(repo, 'scripts', 'setup-dev-workstation.sh'), ...args], {
    encoding: 'utf-8',
    input: '',
    env: {
      ...process.env,
      PATH: `${stubs}:${process.env.PATH ?? ''}`,
      HOME: home,
      NVM_DIR: join(home, '.nvm'),
      SETUP_DEV_BIN_DIR: join(home, 'bin'),
      SETUP_DEV_PYTHON_ROOT: join(home, 'python'),
      SETUP_DEV_APT: join(root, 'apt'),
      SETUP_DEV_DPKG_QUERY: join(stubs, 'dpkg-query'),
      SETUP_DEV_FETCH: join(root, 'fetch'),
      SETUP_DEV_DIST_PACKAGES: join(root, 'dist-packages'),
      SETUP_DEV_SYSTEM_PYTHON3: join(root, 'system-python3'),
      SETUP_DEV_ALTERNATIVES: join(root, 'alternatives'),
      SETUP_DEV_DPKG: join(root, 'dpkg'),
      SETUP_DEV_DPKG_UPDATES: join(root, 'dpkg-updates'),
      ...env,
    },
    ...SPAWN_GUARD,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** The closing report the run ends with, or nothing when it printed none. */
function closingReport(stderr: string): string {
  const at = stderr.indexOf('==== Closing report');
  return at < 0 ? '' : stderr.slice(at);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'footbag-test-setupdev-'));
  repo = join(root, 'repo');
  stubs = join(root, 'stubs');
  home = join(root, 'home');
  aptLog = join(root, 'apt.log');
  mkdirSync(stubs, { recursive: true });
  mkdirSync(home, { recursive: true });
  // apt records what it was asked for; the downloader hands back the wrong bytes.
  file(join(root, 'apt'), `#!/bin/bash\necho "$@" >> ${aptLog}\n`, 0o755);
  file(join(root, 'fetch'), '#!/bin/bash\necho not-the-pinned-file > "$1"\n', 0o755);
  // dpkg's directory of pending status records, empty as on a machine whose
  // last dpkg run finished, and a dpkg that records its calls in apt's log, so
  // the order of the two is visible, and clears the records it was asked to
  // finish.
  mkdirSync(join(root, 'dpkg-updates'), { recursive: true });
  file(
    join(root, 'dpkg'),
    `#!/bin/bash\necho "dpkg $@" >> ${aptLog}\nrm -f ${join(root, 'dpkg-updates')}/[0-9]*\n`,
    0o755,
  );
  // A system python3 that loads apt's module once the alternative has been set.
  // The alternatives stand-in lists what alt-registered holds, and records every
  // other call.
  mkdirSync(join(root, 'dist-packages'), { recursive: true });
  file(join(root, 'system-python3'), `#!/bin/bash\n[ -e ${join(root, 'alt-set')} ]\n`, 0o755);
  file(
    join(root, 'alternatives'),
    [
      '#!/bin/bash',
      `if [ "$1" = --list ]; then cat ${join(root, 'alt-registered')} 2>/dev/null; exit 0; fi`,
      `echo "$@" >> ${join(root, 'alternatives.log')}`,
      `[ "$1" = --set ] && touch ${join(root, 'alt-set')}`,
      'exit 0',
      '',
    ].join('\n'),
    0o755,
  );
  for (const rel of ['scripts/setup-dev-workstation.sh', '.github/workflows/ci.yml', '.nvmrc', 'ops/tool-versions.env']) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    copyFileSync(join(REPO, rel), join(repo, rel));
  }
  // The shared libraries it sources, which source others of their own.
  spawnSync('cp', ['-r', join(REPO, 'scripts', 'lib'), join(repo, 'scripts', 'lib')], SPAWN_GUARD);
  file(join(repo, '.python-version'), '3.12.12\n');
  file(join(repo, 'legacy_data', 'run_pipeline.sh'), 'exit 0\n');
  file(join(repo, 'scripts', 'install-git-hooks.sh'), 'exit 0\n');
  spawnSync('git', ['init', '-q', repo], SPAWN_GUARD);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('setup-dev-workstation.sh — the pins must agree', () => {
  it('refuses when .python-version names a version it does not install', () => {
    file(join(repo, '.python-version'), '3.11.9\n');
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('.python-version says 3.11.9; this script installs 3.12.12.');
    expect(r.stderr).toContain('Nothing changed.');
  });

  // Defect caught: a download whose checksum in the tool-version list is still a
  // placeholder was fetched and installed anyway, so the workstation ran
  // whatever the publisher's address served that day. The same run with the
  // committed list is the positive control: --check gets past the pins.
  it('refuses a placeholder checksum in the tool-version list before installing anything', () => {
    const list = join(repo, 'ops', 'tool-versions.env');
    const pinned = run(['--check']);
    file(list, readFileSync(list, 'utf8').replace(/^TERRAFORM_SHA256=.*$/m, 'TERRAFORM_SHA256=REPLACE_WITH_SHA256'));

    const r = run(['--check']);

    expect(pinned.stderr).not.toContain('still a placeholder');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/TERRAFORM_SHA256 .* still a placeholder/);
    expect(existsSync(aptLog) ? readFileSync(aptLog, 'utf8').trim() : '').toBe('');
  });

  it('refuses an unknown argument rather than ignoring it', () => {
    const r = run(['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown argument '--nope'");
  });
});

describe('setup-dev-workstation.sh — what it will not do unasked', () => {
  it('reports the plan under --check and installs nothing', () => {
    stubCompleteMachine();
    stub('python3.12', 'echo 3.12.3');
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('python: install CPython 3.12.12');
    expect(existsSync(join(home, 'python'))).toBe(false);
    expect(existsSync(aptLog)).toBe(false);
  });

  it('installs nothing without a terminal to confirm on', () => {
    stubCompleteMachine();
    stub('dpkg-query', 'exit 1');
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Not confirmed; nothing has been changed.');
    expect(existsSync(aptLog)).toBe(false);
  });

  it('refuses a download whose checksum does not match, before unpacking it', () => {
    stubCompleteMachine();
    stub('python3.12', 'echo 3.12.3');
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('does not match its pinned checksum. Nothing from it was installed.');
    expect(existsSync(join(home, 'python', '3.12.12', 'python'))).toBe(false);
    expect(existsSync(join(home, 'bin', 'python3.12'))).toBe(false);
  });

  it('still installs when apt update reports an error, and says so', () => {
    stubCompleteMachine();
    stub('dpkg-query', '[ "$3" = rsync ] && exit 1; printf "install ok installed"');
    file(
      join(root, 'apt'),
      `#!/bin/bash\necho "$@" >> ${aptLog}\n[ "$1" = update ] && exit 100\nexit 0\n`,
      0o755,
    );
    const r = run(['--yes']);
    expect(r.stderr).toContain('apt update reported errors (above); installing from the package lists apt has.');
    expect(readFileSync(aptLog, 'utf-8')).toContain('install -y rsync');
    // Defect caught: the apt warning scrolled past above "Setup complete", with
    // nothing at the end of the run to say the package lists may be stale.
    expect(r.status, r.stderr).toBe(0);
    expect(closingReport(r.stderr)).toMatch(/Warnings \(\d+\):[^]*\n {2}- apt update reported errors/);
  });

  it('asks apt only for the packages that are missing', () => {
    stubCompleteMachine();
    stub('dpkg-query', '[ "$3" = rsync ] && exit 1; printf "install ok installed"');
    stub('python3.12', 'echo 3.12.3');
    run(['--yes']);
    const calls = readFileSync(aptLog, 'utf-8');
    expect(calls).toContain('install -y rsync');
    expect(calls).not.toContain('ffmpeg');
  });
});

describe('setup-dev-workstation.sh — the system python3 apt depends on', () => {
  function aptBuiltFor310() {
    writeFileSync(join(root, 'dist-packages', 'apt_pkg.cpython-310-x86_64-linux-gnu.so'), '');
    // Ubuntu's own interpreter, beside the system python3 as it is in /usr/bin.
    file(join(root, 'python3.10'), '#!/bin/bash\nexit 0\n', 0o755);
  }

  it('leaves the system python3 alone when apt can load its module', () => {
    stubCompleteMachine();
    aptBuiltFor310();
    writeFileSync(join(root, 'alt-set'), '');
    const r = run(['--check']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('system python3');
  });

  it('plans pointing python3 back at the interpreter apt was built for', () => {
    stubCompleteMachine();
    aptBuiltFor310();
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("system python3: point it back at Ubuntu's own python3.10");
  });

  it('sets the alternative to that interpreter and proves apt can load its module', () => {
    stubCompleteMachine();
    aptBuiltFor310();
    writeFileSync(join(root, 'alt-registered'), `${join(root, 'python3.10')}\n`);
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(join(root, 'alternatives.log'), 'utf-8');
    expect(calls).toContain(`--set python3 ${join(root, 'python3.10')}`);
    expect(calls).not.toContain('--install');
  });

  it('registers that interpreter first when python3 was repointed outside the alternatives system', () => {
    // --set only chooses among registered alternatives, so on its own it fails
    // on exactly the machine that needs the repair.
    stubCompleteMachine();
    aptBuiltFor310();
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(join(root, 'alternatives.log'), 'utf-8').trim().split('\n');
    expect(calls).toEqual([
      `--install ${join(root, 'system-python3')} python3 ${join(root, 'python3.10')} 1`,
      `--set python3 ${join(root, 'python3.10')}`,
    ]);
  });

  it('refuses, changing nothing, when the interpreter apt was built for is not installed', () => {
    stubCompleteMachine();
    aptBuiltFor310();
    rmSync(join(root, 'python3.10'));
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("apt's module is built for");
    expect(r.stderr).toContain('which is not installed');
    expect(existsSync(join(root, 'alternatives.log'))).toBe(false);
  });

  it('does nothing on a machine whose apt has no Python module', () => {
    stubCompleteMachine();
    const r = run(['--check']);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(root, 'alternatives.log'))).toBe(false);
  });
});

describe('setup-dev-workstation.sh — a dpkg run that stopped part way', () => {
  // The numbered records dpkg leaves while it works, which apt reads to refuse
  // every install with "dpkg was interrupted" (seen on a workstation whose
  // unattended kernel upgrade was cut off by a shutdown).
  function interrupted() {
    for (const n of ['0000', '0001']) writeFileSync(join(root, 'dpkg-updates', n), 'Package: linux-generic\n');
  }

  it('plans finishing it under --check, and runs nothing', () => {
    // Defect caught: the plan went straight to apt, which then refused with an
    // error the closing report did not explain.
    stubCompleteMachine();
    interrupted();
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("dpkg: finish the package changes an earlier run left half done (dpkg --configure -a, then apt's repair)");
    expect(existsSync(aptLog)).toBe(false);
  });

  it('finishes it before asking apt for anything', () => {
    // Defect caught: apt ran first and failed, so the fix never got its turn.
    stubCompleteMachine();
    interrupted();
    stub('dpkg-query', '[ "$3" = rsync ] && exit 1; printf "install ok installed"');
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(aptLog, 'utf-8').trim().split('\n');
    expect(calls[0]).toBe('dpkg --configure -a');
    expect(calls).toContain('install -y rsync');
  });

  it('stops, installing nothing else, when finishing it does not clear it', () => {
    // Defect caught: the run carried on into apt, which refused again, and the
    // closing report blamed the install rather than the unfinished dpkg run.
    stubCompleteMachine();
    interrupted();
    stub('dpkg-query', '[ "$3" = rsync ] && exit 1; printf "install ok installed"');
    file(join(root, 'dpkg'), `#!/bin/bash\necho "dpkg $@" >> ${aptLog}\n`, 0o755);
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toMatch(/\n {2}- dpkg --configure -a ran, and \S+ still shows an interrupted run/);
    expect(readFileSync(aptLog, 'utf-8').trim()).toBe('dpkg --configure -a');
  });

  /**
   * dpkg's own listing as the script queries it, captured 2026-11-13 from an
   * Ubuntu 24.04 workstation after dpkg --configure -a left a kernel upgrade
   * part done: the status abbreviation padded to three letters, then the name.
   * Every other package reads as installed, and the listing is clean once a
   * repair has run (the apt stand-in leaves a marker).
   */
  function halfInstalled() {
    const repaired = join(root, 'repaired');
    stub(
      'dpkg-query',
      [
        `case "$2" in *Status-Abbrev*) [ -e ${repaired} ] || printf 'iU |linux-generic\\niHR|linux-headers-6.8.0-146\\n'; exit 0 ;; esac`,
        '[ "$3" = rsync ] && exit 1',
        'printf "install ok installed"',
      ].join('\n'),
    );
    file(
      join(root, 'apt'),
      `#!/bin/bash\necho "$@" >> ${aptLog}\n[ "$1 $2" = "install -f" ] && touch ${repaired}\nexit 0\n`,
      0o755,
    );
  }

  it('plans apt\'s repair for packages left half installed, naming them', () => {
    // Defect caught: with no interrupted run on record, the half-installed
    // packages went unnoticed and the apt install that followed refused.
    stubCompleteMachine();
    halfInstalled();
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("then apt's repair for linux-generic linux-headers-6.8.0-146");
  });

  it('runs apt\'s repair before the install, and carries on once nothing is left half installed', () => {
    // Defect caught: dpkg's non-zero exit over the waiting package ended the
    // run before apt's repair, the step that clears it, had its turn.
    stubCompleteMachine();
    interrupted();
    halfInstalled();
    file(join(root, 'dpkg'), `#!/bin/bash\necho "dpkg $@" >> ${aptLog}\nrm -f ${join(root, 'dpkg-updates')}/[0-9]*\nexit 1\n`, 0o755);
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(aptLog, 'utf-8').trim().split('\n');
    expect(calls.slice(0, 2)).toEqual(['dpkg --configure -a', 'install -f -y']);
    expect(calls).toContain('install -y rsync');
  });

  it('stops, naming them, when packages are still half installed after the repair', () => {
    // Defect caught: the run went on to apt, which refused, and nothing named
    // the packages that needed attention.
    stubCompleteMachine();
    halfInstalled();
    file(join(root, 'apt'), `#!/bin/bash\necho "$@" >> ${aptLog}\nexit 100\n`, 0o755);
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toContain(
      "- these packages are still half installed after dpkg --configure -a and apt's repair: linux-generic linux-headers-6.8.0-146.",
    );
    expect(readFileSync(aptLog, 'utf-8').trim()).toBe('install -f -y');
  });

  it('leaves a finished dpkg run alone', () => {
    stubCompleteMachine();
    const r = run(['--check']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('dpkg: finish');
  });
});

describe('setup-dev-workstation.sh — Python environments judged by whether they work', () => {
  it('plans a repair for a seeder environment whose interpreter is another Python', () => {
    // The failure that taught this: a venv built from a bare python3 follows that
    // link, so repointing the system python3 turns it into a different
    // interpreter over the old one's packages while every file still exists.
    stubCompleteMachine();
    file(
      join(repo, 'scripts', '.venv', 'bin', 'python3'),
      // Everything else answers as a working environment would, so the version
      // alone decides this case.
      '#!/bin/bash\nif [ "$1" = "-c" ]; then echo 3.10.12; exit 0; fi\nexit 0\n',
      0o755,
    );
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('python env: build or repair the seeder environment');
  });

  it('plans a repair for a legacy environment whose pip is gone', () => {
    stubCompleteMachine();
    const broken = '#!/bin/bash\nif [ "$1" = "-c" ]; then echo 3.12.12; exit 0; fi\nexit 1\n';
    file(join(repo, 'legacy_data', '.venv', 'bin', 'python'), broken, 0o755);
    file(join(repo, 'legacy_data', '.venv', 'bin', 'python3'), broken, 0o755);
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('python env: build or repair the legacy pipeline environment');
  });

  it('plans a repair when an environment does not yet satisfy its pinned requirements', () => {
    stubCompleteMachine();
    file(
      join(repo, 'scripts', '.venv', 'bin', 'python3'),
      '#!/bin/bash\nif [ "$1" = "-c" ]; then echo 3.12.12; exit 0; fi\n' +
        'case "$*" in *--dry-run*) echo "Would install numpy-2.4.3" ;; esac\nexit 0\n',
      0o755,
    );
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('python env: build or repair the seeder environment');
  });
});

describe('setup-dev-workstation.sh — the AWS CLI', () => {
  it('leaves the AWS CLI alone unless --aws is given', () => {
    stubCompleteMachine();
    stub('aws', 'echo "aws-cli/2.10.0 Python/3.11"');
    const r = run(['--check']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('aws: install');
  });

  it('plans the pinned AWS CLI under --aws when the installed one differs', () => {
    stubCompleteMachine();
    stub('aws', 'echo "aws-cli/2.10.0 Python/3.11"');
    const r = run(['--check', '--aws']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('aws: install AWS CLI 2.34.8');
  });

  it('accepts the pinned AWS CLI under --aws', () => {
    stubCompleteMachine();
    stub('aws', 'echo "aws-cli/2.34.8 Python/3.13.11 Linux/6 exe/x86_64"');
    const r = run(['--check', '--aws']);
    expect(r.status, r.stderr).toBe(0);
  });

  it('refuses an installer whose checksum does not match, before unpacking it', () => {
    stubCompleteMachine();
    stub('aws', 'exit 1');
    const r = run(['--yes', '--aws']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('awscli-exe-linux-x86_64-2.34.8.zip does not match its pinned checksum');
    expect(existsSync(join(home, '.local', 'aws-cli'))).toBe(false);
  });
});

describe('setup-dev-workstation.sh — npm dependencies and the browser, judged by outcome', () => {
  it('plans npm ci when an installed package is not at the version the lockfile pins', () => {
    // node_modules exists, which is all the old check asked.
    stubCompleteMachine();
    writeNpmState('1.2.2');
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('npm: install dependencies from the lockfile (npm ci)');
  });

  it('plans npm ci when npm has no record of an install', () => {
    stubCompleteMachine();
    rmSync(join(repo, 'node_modules', '.package-lock.json'));
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('npm: install dependencies from the lockfile (npm ci)');
  });

  it('does not require an optional package built for another platform', () => {
    // The fixture lockfile names one that npm never installs here.
    stubCompleteMachine();
    const r = run(['--check']);
    expect(r.status, r.stderr).toBe(0);
  });

  it('plans the browser when its folder exists but the download never completed', () => {
    stubCompleteMachine();
    rmSync(join(home, '.cache', 'ms-playwright', 'chromium-1234', 'INSTALLATION_COMPLETE'));
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('playwright: install Chromium with its system libraries');
  });

  it('looks for the browser where PLAYWRIGHT_BROWSERS_PATH puts it', () => {
    stubCompleteMachine();
    const elsewhere = join(root, 'browsers');
    const moved = run(['--check'], { PLAYWRIGHT_BROWSERS_PATH: elsewhere });
    expect(moved.status).toBe(1);
    expect(moved.stdout).toContain('playwright: install Chromium');
    file(join(elsewhere, 'chromium-1234', 'INSTALLATION_COMPLETE'), '');
    const found = run(['--check'], { PLAYWRIGHT_BROWSERS_PATH: elsewhere });
    expect(found.status, found.stderr).toBe(0);
  });
});

describe('setup-dev-workstation.sh — the verdict is the outcome, not the steps run', () => {
  it('fails, naming what is missing, when an install step ran and did not deliver', () => {
    // npm ci "succeeds" and changes nothing, so the dependencies are still wrong.
    stubCompleteMachine();
    writeNpmState('1.2.2');
    stub('npm', 'exit 0');
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("still missing: npm dependencies at the lockfile's versions");
    expect(r.stderr).toContain('Setup incomplete: the items above are still missing.');
    // Defect caught: what was still missing sat above the end of the run, and
    // the closing report did not name it.
    expect(closingReport(r.stderr)).toMatch(/Errors \(\d+\):[^]*\n {2}- still missing: npm dependencies at the lockfile's versions/);
  });

  it('plans activating the git hooks when they are not active', () => {
    stubCompleteMachine();
    spawnSync('git', ['config', '--unset', 'core.hooksPath'], { cwd: repo, ...SPAWN_GUARD });
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("git: activate the repository's hooks");
  });
});

describe('setup-dev-workstation.sh — a machine that has everything', () => {
  it('says there is nothing to do, without asking for a confirmation', () => {
    stubCompleteMachine();
    const r = run(['--check']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Nothing to do: every tool is installed at its pinned version.');
  });

  it('finds the cached browser by the revision the pinned Playwright names', () => {
    stubCompleteMachine();
    rmSync(join(home, '.cache', 'ms-playwright', 'chromium-1234'), { recursive: true });
    mkdirSync(join(home, '.cache', 'ms-playwright', 'chromium-1200'), { recursive: true });
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('playwright: install Chromium with its system libraries');
  });
});

describe('setup-dev-workstation.sh — the named key pair a dev-and-tester is onboarded with', () => {
  const ACCOUNT = 'jane_doe';
  const namedKey = () => join(home, '.ssh', `id_ed25519_${ACCOUNT}`);
  const fingerprint = (pub: string) =>
    (spawnSync('ssh-keygen', ['-l', '-f', pub], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout ?? '').split(' ')[1];

  /**
   * A machine with every tool, the pinned AWS CLI, an ssh-keygen that refuses
   * to create a key unless told to make it with no passphrase (the real one
   * would stop at a prompt a joiner should never see), and a downloader that
   * answers the address lookup.
   */
  function awsMachine() {
    stubCompleteMachine();
    stub('aws', 'echo "aws-cli/2.34.8 Python/3.13.11 Linux/6 exe/x86_64"');
    const real = (spawnSync('bash', ['-c', 'command -v ssh-keygen'], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout ?? '').trim();
    stub(
      'ssh-keygen',
      [
        'prev=; empty=0',
        'for a in "$@"; do [[ "$prev" == -N && -z "$a" ]] && empty=1; prev=$a; done',
        'if [[ " $* " == *" -t "* && $empty == 0 ]]; then echo "stub: would ask for a passphrase" >&2; exit 1; fi',
        `exec ${real} "$@"`,
      ].join('\n'),
    );
    file(
      join(root, 'fetch'),
      '#!/bin/bash\n[[ "$2" == *checkip* ]] && { echo 203.0.113.7 > "$1"; exit 0; }\necho not-the-pinned-file > "$1"\n',
      0o755,
    );
  }

  function makePair() {
    mkdirSync(join(home, '.ssh'), { recursive: true });
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', namedKey()], SPAWN_GUARD);
    return fingerprint(`${namedKey()}.pub`);
  }

  it('refuses a named key without the AWS CLI it goes with', () => {
    const r = run(['--check', '--account', ACCOUNT]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--account goes with --aws');
  });

  it('refuses a name the onboarding would refuse, so no key is made under the wrong spelling', () => {
    const r = run(['--check', '--aws', '--account', 'Jane']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('is not a usable account name');
  });

  it('says why it stops on a pair ssh-keygen cannot read, rather than exiting silently', () => {
    // The read is a pipeline under pipefail. Defect caught: its failure ends
    // the run through errexit with no message at all.
    awsMachine();
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(namedKey(), 'not a key\n');
    writeFileSync(`${namedKey()}.pub`, 'not a public key\n');
    const r = run(['--check', '--aws', '--account', ACCOUNT]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`ssh-keygen cannot read ~/.ssh/id_ed25519_${ACCOUNT}.pub`);
  });

  it('plans the pair under --check and creates nothing', () => {
    awsMachine();
    const r = run(['--check', '--aws', '--account', ACCOUNT]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`ssh key: create ~/.ssh/id_ed25519_${ACCOUNT}`);
    expect(existsSync(namedKey())).toBe(false);
  });

  it('creates the pair where the acceptance looks, and prints what the holder needs', () => {
    awsMachine();
    const r = run(['--yes', '--aws', '--account', ACCOUNT]);
    expect(r.status, r.stderr).toBe(0);
    const sha = fingerprint(`${namedKey()}.pub`);
    expect(sha).toMatch(/^SHA256:/);
    expect(r.stdout).toContain(`fingerprint:  ${sha}`);
    expect(r.stdout).toContain(`public key:   ${readFileSync(`${namedKey()}.pub`, 'utf-8').trim()}`);
    expect(r.stdout).toContain('address:      203.0.113.7/32');
  });

  it('tells the joiner to send the fingerprint apart from the key it vouches for', () => {
    // Sent with the key, the fingerprint proves nothing: whoever could alter
    // the key in transit alters the fingerprint to match, and the holder's
    // check then passes on a key that is not the joiner's.
    awsMachine();
    const r = run(['--yes', '--aws', '--account', ACCOUNT]);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split('\n');
    const keyAt = lines.findIndex((l) => l.startsWith('  public key:'));
    const apartAt = lines.findIndex((l) => /different channel/.test(l));
    const fpAt = lines.findIndex((l) => l.startsWith('  fingerprint:'));
    expect(keyAt).toBeGreaterThan(-1);
    expect(apartAt, 'no instruction to send the fingerprint separately').toBeGreaterThan(keyAt);
    expect(fpAt, 'the fingerprint is listed with the key, not after the separate-channel line').toBeGreaterThan(apartAt);
  });

  it('keeps an existing pair, which an onboarding may already be sealed to', () => {
    awsMachine();
    const sha = makePair();
    const r = run(['--yes', '--aws', '--account', ACCOUNT]);
    expect(r.status, r.stderr).toBe(0);
    expect(fingerprint(`${namedKey()}.pub`)).toBe(sha);
    expect(r.stdout).toContain(`fingerprint:  ${sha}`);
  });

  it('says an existing pair has a passphrase, and how to remove it, keeping the pair', () => {
    // A kept pair with a passphrase makes onboarding and every deploy ask for
    // it, though the staging key is meant to have none.
    awsMachine();
    mkdirSync(join(home, '.ssh'), { recursive: true });
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'a-fixture-passphrase', '-f', namedKey()], SPAWN_GUARD);
    const sha = fingerprint(`${namedKey()}.pub`);
    const r = run(['--yes', '--aws', '--account', ACCOUNT]);
    expect(r.status, r.stderr).toBe(0);
    expect(fingerprint(`${namedKey()}.pub`)).toBe(sha);
    expect(r.stdout).toMatch(/NOTE: your existing key \S+ has a passphrase/);
    expect(r.stdout).toContain(`ssh-keygen -p -f ~/.ssh/id_ed25519_${ACCOUNT} -N ''`);
  });

  it('says nothing about a passphrase when the pair has none', () => {
    awsMachine();
    makePair();
    const r = run(['--yes', '--aws', '--account', ACCOUNT]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/has a passphrase/);
  });

  it('replaces only the pair named by fingerprint, once, setting the old one aside', () => {
    awsMachine();
    const old = makePair();
    const first = run(['--yes', '--aws', '--account', ACCOUNT, '--replace-key', old]);
    expect(first.status, first.stderr).toBe(0);
    const fresh = fingerprint(`${namedKey()}.pub`);
    expect(fresh).not.toBe(old);
    const retired = readdirSync(join(home, '.ssh')).filter((f) => f.startsWith(`retired_${ACCOUNT}_`));
    expect(retired.some((f) => f.endsWith('.pub') && fingerprint(join(home, '.ssh', f)) === old)).toBe(true);
    // A re-run with the same flag finds a different pair there and keeps it.
    const second = run(['--yes', '--aws', '--account', ACCOUNT, '--replace-key', old]);
    expect(second.status, second.stderr).toBe(0);
    expect(fingerprint(`${namedKey()}.pub`)).toBe(fresh);
    expect(second.stdout).toContain('already replaced, so it is kept');
  });

  describe('--replace-key retired', () => {
    const awsSays = (output: string) => {
      const path = join(root, 'aws-identity');
      file(path, `#!/bin/bash\necho ${JSON.stringify(output)} >&2\n[[ ${JSON.stringify(output)} == arn:* ]] && { echo ${JSON.stringify(output)}; exit 0; }\nexit 255\n`, 0o755);
      return { SETUP_DEV_AWS_BIN: path };
    };
    const retiredFiles = () => readdirSync(join(home, '.ssh')).filter((f) => f.startsWith(`retired_${ACCOUNT}_`));

    it('sets aside the pair the acceptance marker names, marker and all, and makes a fresh one', () => {
      awsMachine();
      const old = makePair();
      writeFileSync(`${namedKey()}.onboarded`, `${old}\n`);
      const r = run(['--yes', '--aws', '--account', ACCOUNT, '--replace-key', 'retired']);
      expect(r.status, r.stderr).toBe(0);
      expect(fingerprint(`${namedKey()}.pub`)).not.toBe(old);
      expect(existsSync(`${namedKey()}.onboarded`), 'the marker goes with its pair').toBe(false);
      expect(retiredFiles().some((f) => f.endsWith('.onboarded'))).toBe(true);
    });

    it('keeps a pair the marker does not name, which no onboarding accepted', () => {
      awsMachine();
      const current = makePair();
      writeFileSync(`${namedKey()}.onboarded`, 'SHA256:somebodyElsesAcceptedPairFingerprint0000000\n');
      const r = run(['--yes', '--aws', '--account', ACCOUNT, '--replace-key', 'retired']);
      expect(r.status, r.stderr).toBe(0);
      expect(fingerprint(`${namedKey()}.pub`)).toBe(current);
      expect(r.stdout).toMatch(/not the one accepted/);
    });

    it('asks for the profile when there is no marker, rather than guessing', () => {
      awsMachine();
      makePair();
      const r = run(['--yes', '--aws', '--account', ACCOUNT, '--replace-key', 'retired']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--replace-key retired --profile jane_doe/);
    });

    it('sets the pair aside without a marker once AWS refuses its key as invalid', () => {
      awsMachine();
      const old = makePair();
      const r = run(['--yes', '--aws', '--account', ACCOUNT, '--replace-key', 'retired', '--profile', ACCOUNT],
        awsSays('An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation: The security token included in the request is invalid.'));
      expect(r.status, r.stderr).toBe(0);
      expect(fingerprint(`${namedKey()}.pub`)).not.toBe(old);
      expect(r.stdout).toMatch(/identity is retired/);
    });

    it('keeps the pair when its identity still works, since it is not retired', () => {
      awsMachine();
      const current = makePair();
      const r = run(['--yes', '--aws', '--account', ACCOUNT, '--replace-key', 'retired', '--profile', ACCOUNT],
        awsSays('arn:aws:iam::000000000000:user/footbag-dev-testers/jane_doe'));
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/still works/);
      expect(fingerprint(`${namedKey()}.pub`)).toBe(current);
    });

    it('keeps the pair when the proof cannot be made, a network failure included', () => {
      awsMachine();
      const current = makePair();
      const r = run(['--yes', '--aws', '--account', ACCOUNT, '--replace-key', 'retired', '--profile', ACCOUNT],
        awsSays('Could not connect to the endpoint URL: "https://sts.amazonaws.com/"'));
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/Only AWS refusing the key as invalid counts/);
      expect(fingerprint(`${namedKey()}.pub`)).toBe(current);
    });

    it('refuses a profile other than the account\'s own', () => {
      const r = run(['--check', '--aws', '--account', ACCOUNT, '--replace-key', 'retired', '--profile', 'footbag-operator']);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/names the account's own profile/);
    });
  });

  it('refuses half a pair before anything is installed', () => {
    awsMachine();
    makePair();
    rmSync(namedKey());
    const r = run(['--yes', '--aws', '--account', ACCOUNT]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('only one half of a key pair');
    expect(existsSync(`${namedKey()}.pub`)).toBe(true);
    expect(existsSync(namedKey())).toBe(false);
  });

  it('fails rather than printing a guessed address when it cannot read one', () => {
    awsMachine();
    file(join(root, 'fetch'), '#!/bin/bash\nexit 22\n', 0o755);
    const r = run(['--yes', '--aws', '--account', ACCOUNT]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('could not read the address this machine connects from');
    expect(r.stdout).toContain('address:      unknown');
  });
});

describe('setup-dev-workstation.sh — the link to the dev-tester clone', () => {
  const link = () => join(repo, 'footbag_dev_tester_repo');
  const sibling = () => join(root, 'footbag-dev-tester');
  const gitLog = () => join(root, 'github-git.log');

  /** A clone of the dev-tester repository beside the checkout. */
  function makeSibling() {
    spawnSync('git', ['init', '-q', sibling()], SPAWN_GUARD);
    spawnSync('git', ['-C', sibling(), 'remote', 'add', 'origin', 'git@github.com:acme/footbag-dev-tester.git'], SPAWN_GUARD);
  }

  /**
   * The git that reaches GitHub: ls-remote answers with the status a case
   * chooses, and clone makes a real repository at the destination.
   */
  function githubGit(lsRemoteStatus: number) {
    file(
      join(root, 'github-git'),
      [
        '#!/bin/bash',
        `echo "$@" >> ${gitLog()}`,
        `[ "$1" = ls-remote ] && exit ${lsRemoteStatus}`,
        'if [ "$1" = clone ]; then git init -q "$4" && git -C "$4" remote add origin "$3"; exit $?; fi',
        'exit 1',
        '',
      ].join('\n'),
      0o755,
    );
    return { SETUP_DEV_GIT: join(root, 'github-git') };
  }

  const setOrigin = (url: string) =>
    spawnSync('git', ['-C', repo, 'remote', 'add', 'origin', url], SPAWN_GUARD);

  it('plans the link to a clone already beside the checkout under --check, and makes nothing', () => {
    stubCompleteMachine();
    makeSibling();
    const r = run(['--check']);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('bug intake: link footbag_dev_tester_repo to ../footbag-dev-tester');
    expect(existsSync(link())).toBe(false);
  });

  it('links to the clone beside the checkout by a relative path', () => {
    stubCompleteMachine();
    makeSibling();
    const r = run(['--yes']);
    expect(r.status, r.stderr).toBe(0);
    expect(readlinkSync(link())).toBe('../footbag-dev-tester');
  });

  it('keeps a link that already resolves, wherever it points', () => {
    stubCompleteMachine();
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, link());
    makeSibling();
    const r = run(['--check']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('bug intake:');
    expect(readlinkSync(link())).toBe(elsewhere);
  });

  it('refuses something other than a link in its place, before anything is installed', () => {
    stubCompleteMachine();
    stub('dpkg-query', 'exit 1');
    makeSibling();
    file(join(link(), 'notes.txt'), 'mine');
    const r = run(['--yes']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('footbag_dev_tester_repo exists and is not a link');
    expect(readFileSync(join(link(), 'notes.txt'), 'utf-8')).toBe('mine');
    expect(existsSync(aptLog)).toBe(false);
  });

  it('plans a clone from the owner in an https origin when GitHub admits this machine', () => {
    stubCompleteMachine();
    setOrigin('https://github.com/acme/footbag-platform.git');
    const r = run(['--check'], githubGit(0));
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('bug intake: clone git@github.com:acme/footbag-dev-tester.git');
    expect(r.stderr).toContain('SYNTHETIC: SETUP_DEV_GIT is set');
    expect(readFileSync(gitLog(), 'utf-8')).not.toContain('clone');
  });

  it('clones beside the checkout from the owner in an ssh origin, then links it', () => {
    stubCompleteMachine();
    setOrigin('git@github.com:acme/footbag-platform.git');
    const r = run(['--yes'], githubGit(0));
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(gitLog(), 'utf-8')).toContain(`clone -q git@github.com:acme/footbag-dev-tester.git ${sibling()}`);
    expect(existsSync(join(sibling(), '.git'))).toBe(true);
    expect(readlinkSync(link())).toBe('../footbag-dev-tester');
  });

  it('carries on without the link when GitHub does not admit this machine, saying why', () => {
    stubCompleteMachine();
    setOrigin('git@github.com:acme/footbag-platform.git');
    const r = run(['--check'], githubGit(128));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('GitHub did not admit this machine to git@github.com:acme/footbag-dev-tester.git');
    expect(r.stdout).not.toContain('bug intake:');
    // Defect caught: the unlinked bug intake was a line in the plan and nothing
    // at the end of the run, so a dev-and-tester never learned to re-run.
    expect(closingReport(r.stderr)).toMatch(/\n {2}- Bug intake is not linked: GitHub did not admit this machine/);
  });
});

describe('setup-dev-workstation.sh — the Docker engine at the workstation pin', () => {
  // Captured 2026-11-13 from `apt-cache madison docker-ce` on an Ubuntu 24.04.4
  // workstation with Docker's apt repository configured (two of its lines). The
  // script finds the pinned build by its version column in this listing. The
  // second line's version is the pin's, so the listing offers the pinned build
  // whatever the pin is.
  const NOBLE_BUILD = `${DOCKER_PIN_BUILD}~ubuntu.24.04~noble`;
  const MADISON_SAMPLE = [
    ' docker-ce | 5:29.7.2-1~ubuntu.24.04~noble | https://download.docker.com/linux/ubuntu noble/stable amd64 Packages',
    ` docker-ce | ${NOBLE_BUILD} | https://download.docker.com/linux/ubuntu noble/stable amd64 Packages`,
  ].join('\n');
  const engineState = () => join(root, 'engine-version');
  const aptMarkLog = () => join(root, 'apt-mark.log');
  const aptCalls = () => (existsSync(aptLog) ? readFileSync(aptLog, 'utf-8') : '');

  /**
   * A complete machine except the engine: Docker's apt package at 29.7.2 on
   * Ubuntu 24.04, an engine that reports whatever the last docker-ce install
   * left, and an apt that leaves the pinned version behind when it is asked
   * for it (unless a case says the install does not deliver).
   */
  function engineOffPin(
    opts: { delivers?: boolean; madison?: string; osRelease?: string; dockerCe?: boolean; held?: boolean } = {},
  ) {
    stubCompleteMachine();
    stub('docker', `[ "$1" = version ] && { cat ${engineState()} 2>/dev/null || echo 29.7.2; }\nexit 0`);
    // dpkg-query's Status field reads "hold ok installed" once a package is held,
    // which is the state this script's own install leaves docker-ce in.
    const wanted = opts.held ? 'hold' : 'install';
    stub(
      'dpkg-query',
      opts.dockerCe === false
        ? '[ "$3" = docker-ce ] && exit 1; printf "install ok installed"'
        : `[ "$3" = docker-ce ] && { printf "${wanted} ok installed|5:29.7.2-1~ubuntu.24.04~noble"; exit 0; }; printf "install ok installed"`,
    );
    file(
      join(root, 'apt'),
      [
        '#!/bin/bash',
        `echo "$@" >> ${aptLog}`,
        opts.delivers === false ? '' : `[[ " $* " == *" docker-ce=${NOBLE_BUILD} "* ]] && echo ${DOCKER_PIN_ENGINE} > ${engineState()}`,
        'exit 0',
        '',
      ].join('\n'),
      0o755,
    );
    file(join(root, 'apt-cache'), `#!/bin/bash\ncat <<'LIST'\n${opts.madison ?? MADISON_SAMPLE}\nLIST\n`, 0o755);
    file(join(root, 'apt-mark'), `#!/bin/bash\necho "$@" >> ${aptMarkLog()}\n`, 0o755);
    file(
      join(root, 'os-release'),
      opts.osRelease ?? 'NAME="Ubuntu"\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nID=ubuntu\nID_LIKE=debian\n',
    );
    return {
      SETUP_DEV_APT_CACHE: join(root, 'apt-cache'),
      SETUP_DEV_APT_MARK: join(root, 'apt-mark'),
      SETUP_DEV_OS_RELEASE: join(root, 'os-release'),
    };
  }

  it('plans the pinned build for the running Ubuntu release under --check, installing nothing', () => {
    // Defect caught: the plan named the pin's own release (jammy) on a noble
    // machine, a package apt cannot find, or the engine was left for the
    // developer to downgrade by hand.
    const seams = engineOffPin();
    const r = run(['--check'], seams);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      `docker: install engine ${DOCKER_PIN_ENGINE} (docker-ce and docker-ce-cli ${NOBLE_BUILD}, replacing 5:29.7.2-1~ubuntu.24.04~noble)`,
    );
    expect(r.stdout).not.toContain('jammy');
    expect(r.stderr).toContain('SYNTHETIC: SETUP_DEV_APT_CACHE is set');
    expect(existsSync(aptLog)).toBe(false);
    expect(existsSync(aptMarkLog())).toBe(false);
  });

  it('moves both packages to that build and holds them, then proves the engine answers at the pin', () => {
    // Defect caught: apt refused the install as a downgrade, or left the
    // packages unheld so the next apt upgrade moved the engine off the pin again.
    const seams = engineOffPin();
    const r = run(['--yes'], seams);
    expect(r.status, r.stderr).toBe(0);
    expect(aptCalls()).toContain(
      `install -y --allow-downgrades --allow-change-held-packages docker-ce=${NOBLE_BUILD} docker-ce-cli=${NOBLE_BUILD}`,
    );
    expect(readFileSync(aptMarkLog(), 'utf-8').trim()).toBe('hold docker-ce docker-ce-cli');
    expect(closingReport(r.stderr)).not.toMatch(/Docker is not ready/);
  });

  it('moves a held docker-ce to a new pin, the state its own earlier install left', () => {
    // Defect caught: once this script had held the engine, a later pin bump
    // reported Docker's apt package as not installed and left the engine off the
    // pin for good, so every deploy refused the workstation.
    const seams = engineOffPin({ held: true });
    const r = run(['--yes'], seams);
    expect(r.status, r.stderr).toBe(0);
    expect(aptCalls()).toContain(
      `install -y --allow-downgrades --allow-change-held-packages docker-ce=${NOBLE_BUILD} docker-ce-cli=${NOBLE_BUILD}`,
    );
    expect(closingReport(r.stderr)).not.toMatch(/Docker is not ready/);
  });

  it('fails, naming the engine, when the install ran and the engine still answers at the old version', () => {
    // Defect caught: the run reported "Setup complete" because apt exited 0,
    // while run_dev.sh would still refuse the engine.
    const seams = engineOffPin({ delivers: false });
    const r = run(['--yes'], seams);
    expect(r.status).toBe(1);
    expect(closingReport(r.stderr)).toMatch(/\n {2}- still not at the pin: the docker engine \(the docker engine is 29\.7\.2;/);
  });

  it("leaves an engine that is not Docker's apt package alone, and says so at the end", () => {
    // Defect caught: the script tried to install docker-ce over Docker Desktop
    // or the distribution's docker.io, which needs Docker's repository first.
    const seams = engineOffPin({ dockerCe: false });
    const r = run(['--yes'], seams);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('docker: install engine');
    expect(aptCalls()).not.toContain('docker-ce');
    expect(closingReport(r.stderr)).toMatch(
      /\n {2}- Docker is not ready and this script cannot fix it: Docker's own apt package \(docker-ce\) is not installed/,
    );
  });

  it("installs nothing when Docker's repository does not offer the pinned build for this release", () => {
    // Defect caught: apt was asked for a version it does not have, failing the
    // run part way instead of saying up front what is missing.
    const seams = engineOffPin({ madison: MADISON_SAMPLE.split('\n')[0] });
    const r = run(['--yes'], seams);
    expect(r.status, r.stderr).toBe(0);
    expect(aptCalls()).not.toContain('docker-ce');
    expect(closingReport(r.stderr)).toContain(`offers no docker-ce ${NOBLE_BUILD} for this release`);
  });

  it('names no build on a system that is not Ubuntu, and installs nothing', () => {
    // Defect caught: a package version was composed from an empty or foreign
    // release name and handed to apt.
    const seams = engineOffPin({
      osRelease: 'NAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\nID=debian\n',
    });
    const r = run(['--yes'], seams);
    expect(r.status, r.stderr).toBe(0);
    expect(aptCalls()).not.toContain('docker-ce');
    expect(closingReport(r.stderr)).toContain('not an Ubuntu release the script can name a Docker build for');
  });
});
