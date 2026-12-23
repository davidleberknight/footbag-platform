/**
 * Integration tests for the workstation-side AWS deploy bash chain.
 *
 * Coverage:
 *   - deploy_to_aws.sh wrapper preflight: --help short-circuit, missing
 *     credential file, missing SSH alias.
 *   - scripts/reset-local-db.sh preflight: missing canonical_input CSVs.
 *   - scripts/deploy-local-data.sh member-intake dispatch: --all-data previews
 *     by default, applies only with --apply-members; the AWS deploy path applies
 *     the intake on any --all-data deploy (the full migration load), and against
 *     production that load rides the typed DB-replace confirmation.
 *   - legacy_data/run_pipeline.sh: identity-lock CSV missing path.
 *   - freestyle/loaders/20_link_footbag_org_sources.py:
 *     graceful skip when scraped_footbag_moves.csv is absent.
 *
 * Strategy: spawn each script as a subprocess against a controlled env and
 * assert exit code + stderr/stdout content. No AWS contact; no host SSH.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { HAS_PTY_DRIVER, spawnAtTerminal } from '../fixtures/ptySession';
import { requireToolInCI } from '../fixtures/toolAvailability';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

// A small, consistent legacy delivery inside a temp root, so the real legacy chain
// check runs and passes there: the refresh manifest, an export members CSV, the
// published member CSV and the publish stamp whose checksums match them, and a
// stand-in for the database-free member audit that passes. A test that needs the
// check to refuse edits one of these after calling this.
function writeConsistentLegacyChain(tmpRoot: string): void {
  const sha = (b: string) => crypto.createHash('sha256').update(b).digest('hex');
  const priv = path.join(tmpRoot, 'footbag_private_repo');
  const exportMembers = 'MemberID\n1\n';
  const published = 'header\n';
  fs.mkdirSync(path.join(priv, 'legacy-export/members'), { recursive: true });
  fs.writeFileSync(path.join(priv, 'legacy-export/members/members.csv'), exportMembers);
  fs.writeFileSync(
    path.join(priv, 'legacy-export/REFRESH_MANIFEST.tsv'),
    `original_head\t${'a'.repeat(40)}\nlive_head\t${'b'.repeat(40)}\n` +
      'source\tsha256\tbytes\tdialect\tdump_completed\n' +
      `members/backups/latest.sql\t${'d'.repeat(64)}\t1\tmariadb\t2026-01-01\n`,
  );
  fs.mkdirSync(path.join(priv, 'legacy-publish'), { recursive: true });
  fs.writeFileSync(path.join(priv, 'legacy-publish/legacy_members.csv'), published);
  fs.writeFileSync(
    path.join(priv, 'legacy-publish/PUBLISH_STAMP.tsv'),
    `refresh_live_head\t${'b'.repeat(40)}\nmembers_dump_sha256\t${'d'.repeat(64)}\n` +
      `export_members_csv_sha256\t${sha(exportMembers)}\n` +
      `published_members_csv_sha256\t${sha(published)}\n`,
  );
  fs.mkdirSync(path.join(tmpRoot, 'legacy_data/scripts'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'legacy_data/scripts/check_legacy_chain.py'),
    path.join(tmpRoot, 'legacy_data/scripts/check_legacy_chain.py'),
  );
  fs.mkdirSync(path.join(tmpRoot, 'legacy_data/member_data_scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'legacy_data/member_data_scripts/audit_member_data.py'),
    'import sys\nsys.exit(0)\n',
  );
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; input?: string } = {},
) {
  return spawnSync(cmd, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
    input: opts.input,
    encoding: 'utf-8',
    ...SPAWN_GUARD,
  });
}

const HAS_DOCKER = requireToolInCI('docker', '--version');

// The wrapper refuses a rebuild without the maintainers' private checkout, and a
// developer or CI machine legitimately has none, so a test that needs to reach
// any later check runs the wrapper from a temp root carrying a stand-in.
// Copying the single file is enough: each of those assertions lands at the
// production gate or the credential check, and both sit above anything else the
// wrapper reads from the tree.
// The closing-report library and the deploy verdict the deploy scripts source,
// copied beside a staged script so it runs as it does in the checkout.
const REPORT_LIBS = ['closing-report.sh', 'closing-report-remote.sh', 'verdict-banner.sh', 'deploy-verdict.sh', 'tool-report.sh'];
function copyReportLibs(root: string): void {
  fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true });
  for (const lib of REPORT_LIBS) {
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'lib', lib), path.join(root, 'scripts', 'lib', lib));
  }
}

function scaffoldWrapperRoot(withPrivateCheckout = true): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-wrapper-'));
  fs.copyFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), path.join(tmpRoot, 'deploy_to_aws.sh'));
  copyReportLibs(tmpRoot);
  if (withPrivateCheckout) {
    fs.mkdirSync(path.join(tmpRoot, 'footbag_private_repo'));
    writeConsistentLegacyChain(tmpRoot);
  }
  return tmpRoot;
}

// ── deploy_to_aws.sh wrapper ──────────────────────────────────────────────────

describe('deploy_to_aws.sh wrapper', () => {
  it('--help exits 0 without checking AWS credentials or tools', () => {
    const r = run('bash', ['deploy_to_aws.sh', '--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Usage:/i);
  });

  it('-h exits 0 (short flag)', () => {
    const r = run('bash', ['deploy_to_aws.sh', '-h']);
    expect(r.status).toBe(0);
  });

  it('--help mentions the long forms of the new flag set', () => {
    const r = run('bash', ['deploy_to_aws.sh', '--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('--reuse-local-db');
    expect(r.stdout).toContain('--keep-staging-db');
    expect(r.stdout).toContain('--yes');
    expect(r.stdout).toContain('--no-s3-wipe');
    expect(r.stdout).toContain('--dry-run');
  });

  it('-r and -k are mutually exclusive (exits 2)', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '-r', '-k'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(2);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/conflicts with prior mode/);
  });

  it('unknown flag exits 2', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--bogus-flag'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(2);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/unknown flag/);
  });

  it('bare default -ny (dry-run + yes) is code-only and routes to deploy-code.sh', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '-ny'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/Deploy plan/);
    expect(combined).toMatch(/mode:\s+default/);
    expect(combined).toMatch(/rebuild local DB:\s+no/);
    expect(combined).toMatch(/replace staging:\s+no/);
    expect(combined).toMatch(/deploy-code\.sh/);
  });

  it('--from-csv -ny rebuilds + replaces and dispatches via deploy-local-data.sh', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--from-csv', '-ny'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/Deploy plan/);
    expect(combined).toMatch(/rebuild local DB:\s+yes/);
    expect(combined).toMatch(/replace staging:\s+yes/);
    expect(combined).toMatch(/deploy-local-data\.sh --from-csv/);
  });

  // A rebuild reseeds curated media and mints content-addressed storage keys, so
  // the bytes have to ship with the database that references them. Left
  // independent, an ordinary rebuild installs rows pointing at objects that were
  // never uploaded and the media 404s with nothing in the pipeline noticing.
  it('a database rebuild carries the media sync with it', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--from-csv', '-ny'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/rebuild local DB:\s+yes/);
    expect(combined).toMatch(/sync media:\s+yes/);
  });

  it('a code-only deploy leaves the media sync opt-in', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '-ny'], { input: 'fake-pw\n' });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/rebuild local DB:\s+no/);
    expect(combined).toMatch(/sync media:\s+no/);
  });

  // Defect caught: an operator asks for missing media to be uploaded, the
  // code-only deploy uploads nothing, and its success reads as the repair done.
  it('refuses a media upload on a code-only deploy, and carries it with a reused database', () => {
    const codeOnly = run('bash', ['scripts/deploy-to-aws.sh', '-mny'], { input: 'fake-pw\n' });
    expect(codeOnly.status).toBe(2);
    expect((codeOnly.stderr ?? '') + (codeOnly.stdout ?? '')).toContain('scripts/upload-curated-media.sh');
    const reused = run('bash', ['scripts/deploy-to-aws.sh', '-rmny'], { input: 'fake-pw\n' });
    expect(reused.status).toBe(0);
    expect((reused.stderr ?? '') + (reused.stdout ?? '')).toMatch(/SYNC_MEDIA=yes/);
  });

  it('--no-media opts out of the sync a rebuild would otherwise carry', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--from-csv', '--no-media', '-ny'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/rebuild local DB:\s+yes/);
    expect(combined).toMatch(/sync media:\s+no/);
  });

  it('-rny (reuse-local-db) skips the rebuild and threads SKIP_DB_REBUILD=yes', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '-rny'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/mode:\s+reuse/);
    expect(combined).toMatch(/rebuild local DB:\s+no/);
    expect(combined).toMatch(/SKIP_DB_REBUILD=yes/);
  });

  it('-kny (keep-staging-db) routes to deploy-code.sh with no DB ops', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '-kny'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/mode:\s+keep/);
    expect(combined).toMatch(/replace staging:\s+no/);
    expect(combined).toMatch(/deploy-code\.sh/);
  });

  it('-Wny (no-s3-wipe) sets KEEP_MEDIA=yes', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '-Wny'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/clean S3 sync:\s+no/);
    expect(combined).toMatch(/KEEP_MEDIA=yes/);
  });

  it('--from-csv enables the persona seed', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--from-csv', '-ny'], {
      input: 'fake-pw\n',
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    // The persona catalog is code, so it always seeds under a staging rebuild.
    expect(combined).toMatch(/seed personas:\s+yes/);
  });

  it.skipIf(!HAS_DOCKER)(
    '-k with no credential file on the machine exits 1 with a Recommendation',
    () => {
      // Which file the deploy needs follows the account the alias connects as,
      // so there is no variable to point at a missing path any more: the run
      // resolves one and finds it absent. Either that check or an earlier
      // ssh-alias or tool check stops the run, and both say what to do about
      // it, which is the contract here.
      const tmpRoot = scaffoldWrapperRoot();
      let r;
      try {
        r = run('bash', ['deploy_to_aws.sh', '-k', '--target', 'staging'], {
          cwd: tmpRoot,
        });
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
      expect(r.status).toBe(1);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).toMatch(/Recommendation:/);
    },
  );


  it.skipIf(!HAS_DOCKER)(
    'production --all-data (full migration load) trips the DB-replace confirmation (no TTY → refuses)',
    () => {
      // --all-data replaces the on-host database and applies the real member
      // intake, so against footbag-production it must ride the same typed
      // confirmation as any other DB-touching deploy. The test environment has
      // no TTY, so the gate refuses before any host contact.
      const tmpRoot = scaffoldWrapperRoot();
      try {
        const r = run('bash', ['deploy_to_aws.sh', '--all-data', '--target', 'production'], {
          cwd: tmpRoot,
        });
        expect(r.status).toBe(1);
        const combined = (r.stderr ?? '') + (r.stdout ?? '');
        expect(combined).toMatch(/PRODUCTION DB-TOUCHING DEPLOY/);
        expect(combined).toMatch(/requires interactive confirmation/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!HAS_DOCKER)(
    'production DB-replace refuses even when the acknowledgement is exported in the environment',
    () => {
      // Defect caught: an exported FOOTBAG_PROD_DB_REPLACE_ACK=1 skipping the
      // typed confirmation outright, on the one operation that destroys the live
      // database: a variable left in a profile, or inherited from a parent
      // process, standing in for a person typing. The wrapper clears the
      // variable on entry and sets it only after the word is typed, so it is a
      // handshake with the leaf
      // rather than something a shell can hold.
      //
      // Driven as a dry run, and the refusal is the passing outcome: with no
      // terminal attached the wrapper must stop here. If this ever regressed,
      // the only thing left between this test and a real production database
      // replacement would be whichever preflight happens to fail on the machine
      // running the suite, which is not a safety property at all.
      const tmpRoot = scaffoldWrapperRoot();
      try {
        const r = run('bash', ['deploy_to_aws.sh', '--all-data', '-n', '--target', 'production'], {
          cwd: tmpRoot,
          env: {
            FOOTBAG_PROD_DB_REPLACE_ACK: '1',
          },
        });
        const combined = (r.stderr ?? '') + (r.stdout ?? '');
        expect(r.status).not.toBe(0);
        expect(combined).toMatch(/requires interactive confirmation/);
        expect(combined).toMatch(/no non-interactive form of this confirmation/);
        expect(combined).not.toMatch(/skipping interactive confirmation/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!HAS_DOCKER)(
    'code-only against production still requires the typed confirmation, and says the database is untouched',
    () => {
      // Every production deploy needs a person at a terminal, whatever the mode:
      // a code-only deploy leaves member data alone but still replaces what the
      // public is served, so no automated caller gets to make that change
      // unattended. The database-replace warning must NOT appear, because nothing
      // here replaces the database, and an operator who is shown that warning on a
      // code-only deploy learns to read past it.
      //
      // Asserted in dry-run so the check stays inside the wrapper's own
      // decision logic. Driving a real deploy to observe the same thing makes
      // the result depend on whether the target host happens to be reachable
      // from the machine running the suite, which is a property of the machine
      // rather than of the code.
      const tmpRoot = scaffoldWrapperRoot();
      try {
        const r = run('bash', ['deploy_to_aws.sh', '-kny', '--target', 'production'], {
          cwd: tmpRoot,
          env: {
            // A code-only deploy compares the deployed schema against
            // database/schema.sql, and reads the deployed one by opening a
            // real SSH session to the target. A test must never contact a
            // live host, so the wrapper's own skip switch turns that probe
            // off. On a workstation whose ~/.ssh/config resolves the alias,
            // omitting this reaches the running production server.
            FOOTBAG_SKIP_SCHEMA_DRIFT_CHECK: '1',
          },
        });
        const combined = (r.stderr ?? '') + (r.stdout ?? '');
        // The gate runs before the wrapper resolves the deploy alias, so this
        // holds on any machine, with or without a 'footbag-production' stanza
        // in ~/.ssh/config. The deploy plan printed further downstream is
        // deliberately not asserted here: reaching it requires a configured
        // alias, which is a property of the machine rather than of the code.
        expect(combined).not.toMatch(/PRODUCTION DB-TOUCHING DEPLOY/);
        expect(combined).not.toMatch(/database will be REPLACED/);
        // Gated all the same, and refused because the suite has no terminal.
        expect(r.status).not.toBe(0);
        expect(combined).toMatch(/PRODUCTION DEPLOY/);
        expect(combined).toMatch(/the on-host database is left alone/);
        expect(combined).toMatch(/a production deploy requires interactive confirmation/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it('does not ask for the private checkout on a code-only or reuse deploy', () => {
    // A dev-and-tester has no private checkout and deploys staging code-only.
    // Neither mode runs the member intake, so neither reads the checkout, and
    // refusing them would lock every dev-and-tester out of the deploy they test.
    const tmpRoot = scaffoldWrapperRoot(false);
    try {
      for (const args of [['--target', 'staging'], ['-k', '--target', 'staging'], ['-r', '--target', 'staging']]) {
        const r = run('bash', ['deploy_to_aws.sh', ...args], { cwd: tmpRoot });
        const combined = (r.stderr ?? '') + (r.stdout ?? '');
        expect(combined, args.join(' ')).not.toMatch(/private checkout is not reachable/);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('still refuses a staging rebuild without the checkout', () => {
    // The rebuild runs the member intake whichever environment it targets.
    const tmpRoot = scaffoldWrapperRoot(false);
    try {
      const r = run('bash', ['deploy_to_aws.sh', '--from-csv', '--target', 'staging'], { cwd: tmpRoot });
      expect(r.status).toBe(1);
      expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(/private checkout is not reachable/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('refuses a rebuild without the maintainers private checkout', () => {
    // The member intake reads the published member CSV and the recorded account
    // rulings from that checkout. A build without the rulings is a different
    // database that looks identical afterwards: accounts a human ruled to be two
    // people are fused and one of them becomes unclaimable, and no error is raised,
    // so the deploy refuses rather than quietly producing the lesser build.
    const tmpRoot = scaffoldWrapperRoot(false);
    try {
      const r = run('bash', ['deploy_to_aws.sh', '--all-data', '--target', 'production'], {
        cwd: tmpRoot,
      });
      expect(r.status).toBe(1);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      // Names the symlink, because that is the thing the machine is missing.
      expect(combined).toMatch(/footbag_private_repo/);
      // And refuses ahead of the production gate: a missing symlink must not cost
      // an operator a typed confirmation or a typed host password first.
      expect(combined).not.toMatch(/PRODUCTION DEPLOY/);
      expect(combined).not.toMatch(/requires interactive confirmation/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('proceeds past that check to the production gate once the checkout is present', () => {
    // The pair to the test above: the refusal is about the checkout being absent,
    // not about anything else in the run, so with it present the same invocation
    // reaches the gate it is supposed to reach.
    const tmpRoot = scaffoldWrapperRoot();
    try {
      const r = run('bash', ['deploy_to_aws.sh', '--all-data', '--target', 'production'], {
        cwd: tmpRoot,
      });
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).not.toMatch(/footbag_private_repo/);
      expect(combined).toMatch(/PRODUCTION DB-TOUCHING DEPLOY/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Defect caught: a typo or near-miss environment name routing a deploy
  // somewhere nobody named. Refused before any preflight or host contact.
  it('refuses a --target that is not staging or production', () => {
    for (const bad of ['prod', 'footbag-production', 'live']) {
      const r = run('bash', ['deploy_to_aws.sh', '-k', '--target', bad]);
      expect(r.status, bad).toBe(2);
      expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(/--target must be 'staging' or 'production'/);
    }
  });

  // Defect caught: `--target=production` passing through unread while the run
  // goes to the staging default, the environment the operator did not name.
  it('reads the joined --target=production spelling as production', () => {
    const tmpRoot = scaffoldWrapperRoot();
    try {
      const r = run('bash', ['deploy_to_aws.sh', '--all-data', '--target=production'], { cwd: tmpRoot });
      expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(/PRODUCTION DB-TOUCHING DEPLOY/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Defect caught: a DEPLOY_TARGET left exported by an earlier session choosing
  // the environment with nothing on the command line saying so.
  it('refuses a DEPLOY_TARGET inherited from the shell rather than honouring it', () => {
    const r = run('bash', ['deploy_to_aws.sh', '-k'], {
      env: { DEPLOY_TARGET: 'footbag-production' },
    });
    expect(r.status).toBe(2);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/DEPLOY_TARGET is set in this shell/);
    expect(combined).not.toMatch(/PRODUCTION DEPLOY/);
  });

  // Defect caught: the orchestrator run directly, with DEPLOY_TARGET exported,
  // deployed production without the wrapper's typed confirmation, since the
  // leaves check only that a terminal is attached.
  it('refuses a real production run of the orchestrator that the wrapper did not start', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '-k'], {
      input: 'fake-pw\n',
      env: { DEPLOY_TARGET: 'footbag-production' },
    });
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(r.status, combined).toBe(1);
    expect(combined).toMatch(/runs only through deploy_to_aws\.sh/);
    // Refused before any leaf ran: the leaves' own terminal gate never spoke.
    expect(combined).not.toMatch(/production deploy requires a terminal/);
    // A dry run changes nothing, so it still reports what it would do.
    const dry = run('bash', ['scripts/deploy-to-aws.sh', '-kny'], {
      input: 'fake-pw\n',
      env: { DEPLOY_TARGET: 'footbag-production' },
    });
    expect((dry.stderr ?? '') + (dry.stdout ?? '')).not.toMatch(/runs only through deploy_to_aws\.sh/);
  });

  // Defect caught: a MIGRATION_SQL left exported in the shell reached the code
  // deploy, which applies it to the target's database with no migration file,
  // name or checksum saying so.
  it('refuses a MIGRATION_SQL inherited from the shell rather than carrying it to the deploy', () => {
    const r = run('bash', ['deploy_to_aws.sh', '-k'], {
      env: { MIGRATION_SQL: 'DROP TABLE members;' },
    });
    expect(r.status).toBe(2);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/MIGRATION_SQL is set in this shell/);
    expect(combined).not.toMatch(/PRODUCTION DEPLOY/);
  });

  // Defect caught: a bare deploy reaching production. Omitting --target is the
  // everyday staging deploy, so it must never trip the production gate.
  it('treats an omitted --target as staging, which never reaches the production gate', () => {
    const tmpRoot = scaffoldWrapperRoot();
    try {
      const r = run('bash', ['deploy_to_aws.sh', '--all-data'], { cwd: tmpRoot });
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).not.toMatch(/PRODUCTION/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

// ── the public-inputs rebuild ────────────────────────────────────────────────
//
// Contract: a dev-and-tester, who holds no private checkout, can still land a
// schema change on staging by rebuilding from the committed public inputs. The
// database that ships lacks everything the checkout supplies, so the run says so
// before it starts and again as the last thing it prints, and production never
// takes such a database.

describe('deploy --public-data rebuilds staging from public inputs only', () => {
  const MISSING = /MISSING everything the maintainers' private checkout supplies/;

  it('builds with the public-only local build, then replaces staging with media and personas', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--public-data', '-ny'], { input: 'fake-pw\n' });
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(r.status, combined).toBe(0);
    // The local build reads no private input; --from-csv would need the roster.
    expect(combined).toMatch(/deploy-local-data\.sh --db-only/);
    expect(combined).not.toMatch(/deploy-local-data\.sh --from-csv/);
    expect(combined).toMatch(/replace staging:\s+yes/);
    // A rebuild reseeds curated media, so the bytes ship with it.
    expect(combined).toMatch(/sync media:\s+yes/);
    expect(combined).toMatch(/seed personas:\s+yes/);
    // Said before anything runs, so nobody learns it only afterwards.
    expect(combined).toMatch(MISSING);
  });

  it('is refused for production by the orchestrator, for a direct invocation', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--public-data', '-ny'], {
      input: 'fake-pw\n',
      env: { DEPLOY_TARGET: 'footbag-production' },
    });
    expect(r.status).toBe(2);
    expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(/--public-data is staging only/);
  });

  it('cannot be combined with another rebuild source or with reuse', () => {
    for (const extra of ['--from-csv', '-r']) {
      const r = run('bash', ['scripts/deploy-to-aws.sh', '--public-data', extra, '-ny'], { input: 'fake-pw\n' });
      expect(r.status, extra).toBe(2);
      expect((r.stderr ?? '') + (r.stdout ?? ''), extra).toMatch(/mutually exclusive|conflict with -r/);
    }
  });

  it('runs on staging without the private checkout, which the wrapper still demands of --from-csv', () => {
    const tmpRoot = scaffoldWrapperRoot(false);
    try {
      const r = run('bash', ['deploy_to_aws.sh', '--public-data', '--target', 'staging'], { cwd: tmpRoot });
      expect((r.stderr ?? '') + (r.stdout ?? '')).not.toMatch(/private checkout is not reachable/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('is refused for production by the wrapper ahead of the typed gate', () => {
    const tmpRoot = scaffoldWrapperRoot(false);
    try {
      const r = run('bash', ['deploy_to_aws.sh', '--public-data', '--target', 'production'], { cwd: tmpRoot });
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status).toBe(1);
      expect(combined).toMatch(/--public-data is staging only/);
      expect(combined).not.toMatch(/PRODUCTION/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // The orchestrator, copied beside stub leaves, so the real run's final output
  // can be read without building a database or reaching a host.
  function stagedOrchestrator(rebuildExit: number): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-public-data-'));
    const scripts = path.join(root, 'scripts');
    fs.mkdirSync(scripts);
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'deploy-to-aws.sh'), path.join(scripts, 'deploy-to-aws.sh'));
    copyReportLibs(root);
    fs.writeFileSync(path.join(scripts, 'deploy-local-data.sh'), 'echo "local build $*"\n');
    fs.writeFileSync(path.join(scripts, 'deploy-rebuild.sh'), `cat >/dev/null\necho "rebuild leaf done"\nexit ${rebuildExit}\n`);
    return root;
  }

  it('ends a successful run with the warning, after the deploy step itself', () => {
    const root = stagedOrchestrator(0);
    try {
      const r = run('bash', [path.join(root, 'scripts', 'deploy-to-aws.sh'), '--public-data'], { input: 'fake-pw\n' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('rebuild leaf done');
      // The banner follows the deploy step, and the warning is listed in the
      // closing report, the last thing the run prints, so nothing the run prints
      // after the deploy can push it off the operator's screen.
      const stderr = r.stderr ?? '';
      const reportAt = stderr.indexOf('==== Closing report');
      expect(reportAt, stderr).toBeGreaterThan(-1);
      const banner = stderr.slice(0, reportAt);
      expect(banner).toMatch(/Staging now runs a database built from the committed public inputs only/);
      expect(banner).toMatch(MISSING);
      expect(banner).toMatch(/Only a maintainer's full rebuild \(--all-data\) restores them/);
      expect(stderr.slice(reportAt)).toMatch(/Warnings \(1\):\n {2}- staging now runs a database built from the committed public inputs only/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not claim staging changed when the deploy step failed, and keeps its exit status', () => {
    const root = stagedOrchestrator(7);
    try {
      const r = run('bash', [path.join(root, 'scripts', 'deploy-to-aws.sh'), '--public-data'], { input: 'fake-pw\n' });
      expect(r.status).toBe(7);
      expect(r.stderr ?? '').not.toMatch(/Staging now runs/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── deploy-local-data.sh member-intake dispatch ──────────────────────────────
//
// Contract: the member load writes real member data (emails, dates of birth),
// so it is opt-in. --all-data alone previews the intake (the runner gets
// --load --dry-run); only --all-data --apply-members runs the real load (the
// runner gets --load --apply). The AWS deploy path passes the opt-in on any
// --all-data deploy (the full migration load).

describe('a code deploy older than production\'s database is declared', () => {
  // Defect caught: the declaration accepted where it means nothing (staging, or
  // a deploy that replaces the database), teaching it as a habit; or, where it
  // applies, never handed to the code deploy, so an emergency rollback cannot
  // be shipped at all.
  it('is refused off production and on a deploy that replaces the database, and passed on to the code deploy', () => {
    const staging = run('bash', ['scripts/deploy-to-aws.sh', '--accept-older-release', '-ny'], { input: 'fake-pw\n' });
    expect(staging.status).toBe(1);
    expect((staging.stderr ?? '') + (staging.stdout ?? '')).toMatch(/--accept-older-release applies only to a production code deploy/);

    const reuse = run('bash', ['scripts/deploy-to-aws.sh', '--accept-older-release', '--all-data', '-ny'], {
      input: 'fake-pw\n', env: { DEPLOY_TARGET: 'footbag-production' },
    });
    expect(reuse.status).toBe(1);
    expect((reuse.stderr ?? '') + (reuse.stdout ?? '')).toMatch(/--accept-older-release applies only to a production code deploy/);

    const code = run('bash', ['scripts/deploy-to-aws.sh', '--accept-older-release', '-k', '-ny'], {
      input: 'fake-pw\n', env: { DEPLOY_TARGET: 'footbag-production' },
    });
    const out = (code.stderr ?? '') + (code.stdout ?? '');
    expect(out).not.toMatch(/--accept-older-release applies only/);
    expect(out).toMatch(/DRY RUN: would run: bash \S*deploy-code\.sh --accept-older-release$/m);
  });
});

describe('scripts/deploy-local-data.sh member-intake dispatch', () => {
  // The script runs only from an entry point; this stands in for ./run_dev.sh.
  const ENTRY = { FOOTBAG_DATA_BUILD_ENTRY: 'run_dev' };

  // Minimal repo scaffold so --all-data passes its preflights and reaches the
  // member-intake dispatch under --dry-run: the private checkout carrying the
  // published member CSV, the gitignored membership roster, and the committed
  // canonical_input CSVs the embedded --from-csv build checks for. --dry-run
  // makes every run_or_print step print instead of execute, so the assertion
  // reads which runner invocation WOULD run. A stub reset-local-db.sh records
  // whether the database would have been deleted.
  function scaffoldAllDataRoot(
    opts: { privateCheckout?: boolean; publishedCsv?: boolean } = {},
  ): string {
    const { privateCheckout = true, publishedCsv = true } = opts;
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-deploy-local-'));
    fs.mkdirSync(path.join(tmpRoot, 'scripts'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'scripts/deploy-local-data.sh'),
      path.join(tmpRoot, 'scripts/deploy-local-data.sh'),
    );
    // The closing-report library the build reports through.
    fs.cpSync(path.join(REPO_ROOT, 'scripts/lib'), path.join(tmpRoot, 'scripts/lib'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'scripts/reset-local-db.sh'),
      'touch "$(dirname "$0")/../SLATE_RAN"\n',
    );
    if (privateCheckout) {
      const publish = path.join(tmpRoot, 'footbag_private_repo/legacy-publish');
      fs.mkdirSync(publish, { recursive: true });
      if (publishedCsv) writeConsistentLegacyChain(tmpRoot);
    }
    const ci = path.join(tmpRoot, 'legacy_data/event_results/canonical_input');
    fs.mkdirSync(ci, { recursive: true });
    for (const f of [
      'events',
      'event_disciplines',
      'event_results',
      'event_result_participants',
      'persons',
    ]) {
      fs.writeFileSync(path.join(ci, `${f}.csv`), 'header\n');
    }
    const membership = path.join(tmpRoot, 'legacy_data/membership/inputs');
    fs.mkdirSync(membership, { recursive: true });
    fs.writeFileSync(path.join(membership, 'membership_input_normalized.csv'), 'header\n');
    return tmpRoot;
  }

  it('--all-data refuses before touching the database when the publish no longer matches the delivery', () => {
    // A build that loaded a member CSV from another delivery fails only after rows
    // are written; refused here, it costs nothing and names the publish to re-run.
    const tmpRoot = scaffoldAllDataRoot();
    try {
      fs.writeFileSync(
        path.join(tmpRoot, 'footbag_private_repo/legacy-publish/legacy_members.csv'),
        'header\nedited\n',
      );
      const r = run('bash', ['scripts/deploy-local-data.sh', '--all-data'], {
        cwd: tmpRoot,
        env: ENTRY,
      });
      expect(r.status).toBe(1);
      expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(/not the one the publish wrote/);
      expect(fs.existsSync(path.join(tmpRoot, 'SLATE_RAN'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('--all-data without --apply-members previews the member load (runner gets --load --dry-run)', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      const r = run('bash', ['scripts/deploy-local-data.sh', '--all-data', '--dry-run'], {
        cwd: tmpRoot,
        env: ENTRY,
      });
      expect(r.status).toBe(0);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).toMatch(/run_legacy_members\.sh --load --dry-run/);
      expect(combined).not.toMatch(/run_legacy_members\.sh --load --apply/);
      expect(combined).toMatch(/member data was NOT loaded/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('--all-data --apply-members runs the real member load (runner gets --load --apply)', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      const r = run(
        'bash',
        ['scripts/deploy-local-data.sh', '--all-data', '--apply-members', '--dry-run'],
        { cwd: tmpRoot, env: ENTRY },
      );
      expect(r.status).toBe(0);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).toMatch(/run_legacy_members\.sh --load --apply/);
      expect(combined).not.toMatch(/run_legacy_members\.sh --load --dry-run/);
      // A rebuild that is not the final load must not carry the cutover-only
      // completeness bar, or it stops on people nobody can rule on yet.
      expect(combined).not.toMatch(/--final-load/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('--all-data --apply-members --final-load hands the final-load mark to the runner', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      const r = run(
        'bash',
        ['scripts/deploy-local-data.sh', '--all-data', '--apply-members', '--final-load', '--dry-run'],
        { cwd: tmpRoot, env: ENTRY },
      );
      expect(r.status).toBe(0);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).toMatch(/run_legacy_members\.sh --load --apply --final-load/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('--final-load without an applied --all-data intake exits 2 (it would assert nothing)', () => {
    for (const args of [['--all-data'], ['--from-csv']]) {
      const r = run('bash', ['scripts/deploy-local-data.sh', ...args, '--final-load'], { env: ENTRY });
      expect(r.status, args.join(' ')).toBe(2);
      expect((r.stderr ?? '') + (r.stdout ?? ''), args.join(' ')).toMatch(
        /--final-load is only meaningful with --all-data --apply-members/,
      );
    }
  });

  it('--apply-members outside --all-data exits 2 (no other mode carries the member intake)', () => {
    const r = run('bash', ['scripts/deploy-local-data.sh', '--from-csv', '--apply-members'], {
      env: ENTRY,
    });
    expect(r.status).toBe(2);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/--apply-members is only meaningful with --all-data/);
  });

  it('--all-data --cutover-clubs exports CLUBS_SEED=no so the dev clubs seed skips', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      const r = run(
        'bash',
        ['scripts/deploy-local-data.sh', '--all-data', '--cutover-clubs', '--dry-run'],
        { cwd: tmpRoot, env: ENTRY },
      );
      expect(r.status).toBe(0);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).toMatch(/CLUBS_SEED=no/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // --all-data IS the cutover build, so it takes the cutover club set whether or
  // not the flag is typed. The recorded production command does not ask, so a
  // build that waits to be asked loads every seeded club, including the cohort
  // classified junk, whose descriptions the public club page renders. The club population at cutover is the pre-populate cohort,
  // and that is a property of the build rather than of an operator's memory.
  it('--all-data takes the cutover club set without being asked', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      const r = run('bash', ['scripts/deploy-local-data.sh', '--all-data', '--dry-run'], {
        cwd: tmpRoot,
        // A permissive value exported by the caller, which the build must not obey.
        env: { ...ENTRY, CLUBS_SEED: 'yes' },
      });
      expect(r.status).toBe(0);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).toMatch(/CLUBS_SEED=no/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('--cutover-clubs outside --all-data exits 2 (the cutover build is the --all-data path)', () => {
    const r = run('bash', ['scripts/deploy-local-data.sh', '--from-csv', '--cutover-clubs'], {
      env: ENTRY,
    });
    expect(r.status).toBe(2);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/--cutover-clubs is only meaningful with --all-data/);
  });

  it('deploy-to-aws.sh --all-data dispatches deploy-local-data.sh WITH --apply-members (staging)', () => {
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--all-data', '-ny'], {
      input: 'fake-pw\n',
      env: { DEPLOY_TARGET: 'footbag-staging' },
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/deploy-local-data\.sh --all-data --apply-members/);
  });

  it('deploy-to-aws.sh --all-data dispatches deploy-local-data.sh WITH --apply-members (production)', () => {
    // --all-data is the full migration load: the member intake is applied and
    // shipped to whichever target the deploy targets. The destructive production
    // database replace itself rides the wrapper's typed confirmation (covered in
    // the deploy_to_aws.sh wrapper suite), so a production member load is the
    // deliberate go-live cutover.
    const r = run('bash', ['scripts/deploy-to-aws.sh', '--all-data', '-ny'], {
      input: 'fake-pw\n',
      env: { DEPLOY_TARGET: 'footbag-production' },
    });
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/deploy-local-data\.sh --all-data --apply-members/);
    // A production rebuild before cutover is not the final load.
    expect(combined).not.toMatch(/--final-load/);
  });

  it('deploy-to-aws.sh --final-member-load on production --all-data dispatches the final load', () => {
    const tree = recordedTree();
    try {
      const r = finalLoad(tree.dir);
      expect(r.status, r.stderr).toBe(0);
      expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(/deploy-local-data\.sh --all-data --apply-members --final-load/);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  // Pass 3's steps, as the sitting lists them: the record the final load is
  // judged against holds one row for each.
  const pass3Steps: Array<[string, string]> = [...run('bash', ['scripts/production-readiness-sitting.sh', '--target', 'production', '--pass', '3', '--dry-run'])
    .stdout.matchAll(/^ {2}(p3-\S+) +\S+ +(?:\[password on stdin\] )?(.*)$/gm)].map((m) => [m[1], m[2]]);
  // Pass 3's record: every step ok, each row naming the commit it ran at.
  function recordPass3(dir: string, sha: string, except: Record<string, string | null> = {}): void {
    const rows = pass3Steps.filter(([id]) => except[id] !== null).map(([id, cmd]) =>
      `| 2027-01-03T00:00:00Z | 2027-01-03T00:01:00Z | production | ${id} | ${cmd.replace(/\|/g, '\\|')} | ${except[id] ?? 'ok'} | at ${sha}, 0 uncommitted, tree 000000000000 |`);
    fs.appendFileSync(path.join(dir, 'footbag_private_repo/cutover/CUTOVER_LOG.md'), `\n## 11. Production-readiness sitting, pass 3\n\n${rows.join('\n')}\n`);
  }
  // A throwaway repository: one commit, then one that changes data alone,
  // tagged, with its tag and SHA named in the cutover log. Pass 3 is not yet
  // recorded, so the tag is named but not certified.
  function certifiedTree(): { dir: string; git: (...args: string[]) => string; write: (rel: string, body: string) => void } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-final-load-'));
    const git = (...args: string[]) => {
      const res = run('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
      expect(res.status, res.stderr).toBe(0);
      return (res.stdout ?? '').trim();
    };
    const write = (rel: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    };
    git('init', '-q');
    // The private checkout is ignored, as it is in the real tree.
    write('.gitignore', 'footbag_private_repo/\n');
    for (const rel of ['src/app.ts', 'database/schema.sql', 'package.json', 'legacy_data/members.csv']) write(rel, 'v1\n');
    git('add', '-A');
    git('commit', '-qm', 'code');
    write('legacy_data/members.csv', 'v2\n');
    write('legacy_data/inputs/worlds.txt', 'v1\n');
    write('freestyle/inputs/tricks.csv', 'v1\n');
    write('freestyle/inputs/curator_content/terms.ts', 'v1\n');
    git('add', 'legacy_data', 'freestyle');
    git('commit', '-qm', 'data');
    git('tag', '-a', 'rc-1', '-m', 'candidate');
    write('footbag_private_repo/cutover/CUTOVER_LOG.md', `| T-0 | rc-1 at ${git('rev-parse', 'HEAD')} |\n`);
    return { dir, git, write };
  }
  /** A certified tree: pass 3, the release-candidate check included, recorded ok on its tagged commit. */
  function recordedTree(except: Record<string, string | null> = {}): ReturnType<typeof certifiedTree> {
    const t = certifiedTree();
    recordPass3(t.dir, t.git('rev-parse', 'HEAD'), except);
    return t;
  }
  const finalLoad = (tree: string) => run('bash', ['scripts/deploy-to-aws.sh', '--all-data', '--final-member-load', '-ny'], {
    input: 'fake-pw\n',
    env: { DEPLOY_TARGET: 'footbag-production', DEPLOY_TO_AWS_RC_ROOT: tree },
  });

  // Defect caught: a change nobody re-proved put on production with the one
  // load that cannot be run again, because it rode along with the last data.
  // Each change lapses the recorded steps that read it: the staging and
  // production deploys (p3-0a, p3-3b) for what they ship, and the full test
  // gate (p3-0b) and the release-candidate check (p3-1), which read the whole
  // tree, for every change at all.
  it.each([
    ['a source file committed since', (t: ReturnType<typeof certifiedTree>) => { t.write('src/app.ts', 'v2\n'); t.git('commit', '-qam', 'code'); }, ['p3-0a', 'p3-3b', 'p3-0b', 'p3-1']],
    ['the schema changed and not committed', (t: ReturnType<typeof certifiedTree>) => t.write('database/schema.sql', 'v2\n'), ['p3-0a', 'p3-3b', 'p3-0b', 'p3-1']],
    ['tsconfig.json, which ships in the image, added since', (t: ReturnType<typeof certifiedTree>) => { t.write('tsconfig.json', '{}\n'); t.git('add', 'tsconfig.json'); t.git('commit', '-qm', 'ts'); }, ['p3-0a', 'p3-3b', 'p3-0b', 'p3-1']],
    ['an IFPA rules file, which ships in the image, nothing has committed', (t: ReturnType<typeof certifiedTree>) => t.write('ifpa/rules/new.md', 'v1\n'), ['p3-0a', 'p3-3b', 'p3-0b', 'p3-1']],
    ['a script nothing has committed', (t: ReturnType<typeof certifiedTree>) => t.write('scripts/new.sh', 'v1\n'), ['p3-0b', 'p3-1']],
    ['a Terraform file committed since', (t: ReturnType<typeof certifiedTree>) => { t.write('terraform/production/main.tf', 'v1\n'); t.git('add', 'terraform'); t.git('commit', '-qm', 'tf'); }, ['p3-0b', 'p3-1']],
    ['a loader nothing has committed', (t: ReturnType<typeof certifiedTree>) => t.write('legacy_data/member_data_scripts/new.py', 'v1\n'), ['p3-0b', 'p3-1']],
    ['data committed since', (t: ReturnType<typeof certifiedTree>) => { t.write('legacy_data/members.csv', 'v3\n'); t.git('commit', '-qam', 'data'); }, ['p3-0b', 'p3-1']],
  ] as ReadonlyArray<readonly [string, (t: ReturnType<typeof certifiedTree>) => void, string[]]>)('refuses the final load when a change since pass 3 was recorded has not been re-proved: %s', (_, alter, lapsed) => {
    const tree = recordedTree();
    try {
      alter(tree);
      const r = finalLoad(tree.dir);
      const said = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, said).toBe(1);
      for (const id of lapsed) expect(said).toMatch(new RegExp(`step ${id}: LAPSED`));
      // A step that reads none of it still stands.
      expect(said).not.toMatch(/step p3-2t: /);
      expect(said).toMatch(/pass 3's record does not prove this tree/);
      expect(said).not.toMatch(/deploy-local-data\.sh --all-data/);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  // Defect caught: a load refused, and the countdown's fixes blocked, by
  // documentation no deploy ships and no step reads.
  it('runs the final load when only documentation changed since pass 3 was recorded', () => {
    const tree = recordedTree();
    try {
      tree.write('docs/GUIDE.md', 'v1\n');
      tree.write('README.md', 'v1\n');
      tree.git('add', 'docs', 'README.md');
      tree.git('commit', '-qm', 'docs');
      const r = finalLoad(tree.dir);
      expect(r.status, (r.stderr ?? '') + (r.stdout ?? '')).toBe(0);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  // Defect caught: the load run on a certification that never finished, or
  // one whose step failed, read as a record that proves the tree.
  it.each([
    ['a step never run', { 'p3-4j': null }, /step p3-4j: NOT RUN/],
    ['a step whose last row failed', { 'p3-3r': 'failed' }, /step p3-3r: NOT OK \(its last row reads: failed\)/],
  ] as const)('refuses the final load when pass 3 is not complete: %s', (_, except, said) => {
    const tree = recordedTree(except);
    try {
      const r = finalLoad(tree.dir);
      const out = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status).toBe(1);
      expect(out).toMatch(said);
      expect(out).not.toMatch(/deploy-local-data\.sh --all-data/);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  // Defect caught: a release nothing certified read as one nothing changed,
  // or a tag named by hand, with no release-candidate check passed on its
  // commit, read as certified. Each case alters an otherwise certified tree.
  const logPath = (t: ReturnType<typeof certifiedTree>) => path.join(t.dir, 'footbag_private_repo/cutover/CUTOVER_LOG.md');
  const editLog = (t: ReturnType<typeof certifiedTree>, edit: (log: string) => string) => fs.writeFileSync(logPath(t), edit(fs.readFileSync(logPath(t), 'utf8')));
  it.each([
    ['no tag', (t: ReturnType<typeof certifiedTree>) => { t.git('tag', '-d', 'rc-1'); }],
    ['no log', (t: ReturnType<typeof certifiedTree>) => fs.rmSync(path.join(t.dir, 'footbag_private_repo'), { recursive: true })],
    ['a log naming the tag with another SHA', (t: ReturnType<typeof certifiedTree>) => editLog(t, (log) => log.replace(/rc-1 at [0-9a-f]{40}/, `rc-1 at ${'0'.repeat(40)}`))],
    ['the tag named, with no release-candidate check recorded on its commit', (t: ReturnType<typeof certifiedTree>) => editLog(t, (log) => log.split('\n').filter((l) => !l.includes(' | p3-1 | ')).join('\n'))],
    ['the release-candidate check recorded failed on its commit', (t: ReturnType<typeof certifiedTree>) => editLog(t, (log) => log.replace(/( \| p3-1 \| [^|]+ \| )ok( \| )/, '$1failed (exit 1)$2'))],
  ])('refuses the final load when the certified release cannot be found: %s', (_, alter) => {
    const tree = recordedTree();
    try {
      alter(tree);
      const r = finalLoad(tree.dir);
      expect(r.status).toBe(1);
      expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(/no certified release could be found/);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  // Defect caught: a fix proved by re-running the steps it made stale still
  // refused, so the countdown's fixes could never reach the final load.
  it('runs the final load once the steps a fix made stale are recorded again on it', () => {
    const tree = recordedTree();
    try {
      tree.write('src/app.ts', 'v2\n');
      tree.git('commit', '-qam', 'fix');
      tree.git('tag', 'rc-2');
      const sha = tree.git('rev-parse', 'HEAD');
      fs.appendFileSync(path.join(tree.dir, 'footbag_private_repo/cutover/CUTOVER_LOG.md'), `| T-0 | rc-2 at ${sha} |\n`);
      // Only the staging and production deploys, the full test gate and the
      // release-candidate check on the fix's own tag read the application code.
      const stale = new Set(['p3-0a', 'p3-3b', 'p3-0b', 'p3-1']);
      recordPass3(tree.dir, sha, Object.fromEntries(pass3Steps.filter(([id]) => !stale.has(id)).map(([id]) => [id, null])));
      const r = finalLoad(tree.dir);
      expect(r.status, (r.stderr ?? '') + (r.stdout ?? '')).toBe(0);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  // Defect caught: a last-minute fix reaching the final load under a tag named
  // by hand, its deploys and test gate re-run but the release-candidate check
  // (tagged, CI finished green, staging running it) never run on it.
  it('refuses the final load when a fix re-proved its deploys and test gate but not the release-candidate check on its tag', () => {
    const tree = recordedTree();
    try {
      tree.write('src/app.ts', 'v2\n');
      tree.git('commit', '-qam', 'fix');
      tree.git('tag', 'rc-2');
      const sha = tree.git('rev-parse', 'HEAD');
      fs.appendFileSync(logPath(tree), `| T-0 | rc-2 at ${sha} |\n`);
      const rerun = new Set(['p3-0a', 'p3-3b', 'p3-0b']);
      recordPass3(tree.dir, sha, Object.fromEntries(pass3Steps.filter(([id]) => !rerun.has(id)).map(([id]) => [id, null])));
      const r = finalLoad(tree.dir);
      const said = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, said).toBe(1);
      expect(said).toMatch(/step p3-1: LAPSED/);
      expect(said).not.toMatch(/deploy-local-data\.sh --all-data/);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  it('deploy-to-aws.sh refuses --final-member-load anywhere but a production --all-data deploy', () => {
    const cases: Array<{ args: string[]; target: string }> = [
      { args: ['--all-data', '--final-member-load', '-ny'], target: 'footbag-staging' },
      { args: ['--final-member-load', '-ny'], target: 'footbag-production' },
    ];
    for (const { args, target } of cases) {
      const r = run('bash', ['scripts/deploy-to-aws.sh', ...args], {
        input: 'fake-pw\n',
        env: { DEPLOY_TARGET: target },
      });
      const label = `${target} ${args.join(' ')}`;
      expect(r.status, label).toBe(2);
      expect((r.stderr ?? '') + (r.stdout ?? ''), label).toMatch(
        /--final-member-load is only meaningful on a production --all-data deploy/,
      );
    }
  });

  it('deploy_to_aws.sh refuses --final-member-load off production ahead of the typed gate', () => {
    const tmpRoot = scaffoldWrapperRoot();
    try {
      for (const args of [
        ['--all-data', '--final-member-load', '--target', 'staging'],
        ['--final-member-load', '--target', 'production'],
      ]) {
        const r = run('bash', ['deploy_to_aws.sh', ...args], { cwd: tmpRoot });
        const combined = (r.stderr ?? '') + (r.stdout ?? '');
        expect(r.status, args.join(' ')).toBe(1);
        expect(combined, args.join(' ')).toMatch(/--final-member-load is only meaningful/);
        expect(combined, args.join(' ')).not.toMatch(/PRODUCTION/);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  const launch = (tree: string) => run('bash', ['scripts/deploy-to-aws.sh', '--launch-release', '-ny'], {
    input: 'fake-pw\n',
    env: { DEPLOY_TARGET: 'footbag-production', DEPLOY_TO_AWS_RC_ROOT: tree },
  });
  /** A fix after rc-1, tagged rc-2 and named in the log; certified (pass 3 recorded on it) unless told not to be. */
  function fixTagged(tree: ReturnType<typeof certifiedTree>, certify = true): string {
    tree.write('src/app.ts', 'v2\n');
    tree.git('commit', '-qam', 'fix');
    tree.git('tag', 'rc-2');
    const sha = tree.git('rev-parse', 'HEAD');
    fs.appendFileSync(logPath(tree), `| T-0 | rc-2 at ${sha} |\n`);
    if (certify) recordPass3(tree.dir, sha);
    return sha;
  }

  // Defect caught: the launch opens the site on an older release left checked
  // out after a later fix was certified, because the check looked only at tags
  // on HEAD's own history.
  it('refuses the launch deploy on an older tag once a later fix is certified', () => {
    const tree = recordedTree();
    try {
      fixTagged(tree);
      tree.git('checkout', '-q', 'rc-1');
      const r = launch(tree.dir);
      const said = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, said).toBe(1);
      expect(said).toMatch(/is not the last certified release-candidate tag rc-2/);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  // Defect caught: the launch refused on the very release it must ship, so
  // the site cannot open; or a tag named but never certified taken as the
  // release, in either direction.
  it('runs the launch deploy on the last certified tag, and a tag named but not certified does not count', () => {
    const certified = recordedTree();
    const named = recordedTree();
    try {
      fixTagged(certified);
      const atLast = launch(certified.dir);
      const saidLast = (atLast.stderr ?? '') + (atLast.stdout ?? '');
      expect(atLast.status, saidLast).toBe(0);
      expect(saidLast).toMatch(/HEAD is rc-2, the last certified tag/);

      fixTagged(named, false);
      const onUncertified = launch(named.dir);
      expect(onUncertified.status).toBe(1);
      expect((onUncertified.stderr ?? '') + (onUncertified.stdout ?? '')).toMatch(/is not the last certified release-candidate tag rc-1/);
      named.git('checkout', '-q', 'rc-1');
      const onCertified = launch(named.dir);
      expect(onCertified.status, (onCertified.stderr ?? '') + (onCertified.stdout ?? '')).toBe(0);
    } finally {
      fs.rmSync(certified.dir, { recursive: true, force: true });
      fs.rmSync(named.dir, { recursive: true, force: true });
    }
  });

  // Defect caught: the launch ships a release whose pass 3 record no longer
  // proves it, or with no certified release at all, because only the tag was
  // checked.
  it.each([
    ['a step whose last row failed', (t: ReturnType<typeof certifiedTree>) => editLog(t, (log) => log.replace(/( \| p3-3r \| [^|]+ \| )ok( \| )/, '$1failed$2')), /pass 3's record does not prove the launch release/],
    ['a change on top of the tag nothing re-proved', (t: ReturnType<typeof certifiedTree>) => t.write('src/app.ts', 'v9\n'), /pass 3's record does not prove the launch release/],
    ['no certified tag', (t: ReturnType<typeof certifiedTree>) => editLog(t, (log) => log.split('\n').filter((l) => !l.includes(' | p3-1 | ')).join('\n')), /certifies no release-candidate tag/],
    ['no log', (t: ReturnType<typeof certifiedTree>) => fs.rmSync(path.join(t.dir, 'footbag_private_repo'), { recursive: true }), /could not be read/],
  ] as const)('refuses the launch deploy: %s', (_, alter, said) => {
    const tree = recordedTree();
    try {
      alter(tree);
      const r = launch(tree.dir);
      expect(r.status).toBe(1);
      expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(said);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  it('deploy-to-aws.sh refuses --launch-release anywhere but a production code-only deploy', () => {
    const cases: Array<{ args: string[]; target: string }> = [
      { args: ['--launch-release', '-ny'], target: 'footbag-staging' },
      { args: ['--all-data', '--launch-release', '-ny'], target: 'footbag-production' },
      { args: ['-r', '--launch-release', '-ny'], target: 'footbag-production' },
    ];
    for (const { args, target } of cases) {
      const r = run('bash', ['scripts/deploy-to-aws.sh', ...args], { input: 'fake-pw\n', env: { DEPLOY_TARGET: target } });
      const label = `${target} ${args.join(' ')}`;
      expect(r.status, label).toBe(2);
      expect((r.stderr ?? '') + (r.stdout ?? ''), label).toMatch(/--launch-release is only meaningful on a production code-only deploy/);
    }
  });

  it('deploy_to_aws.sh refuses --launch-release off a production code-only deploy ahead of the typed gate', () => {
    const tmpRoot = scaffoldWrapperRoot();
    try {
      for (const args of [
        ['--launch-release', '--target', 'staging'],
        ['--all-data', '--launch-release', '--target', 'production'],
      ]) {
        const r = run('bash', ['deploy_to_aws.sh', ...args], { cwd: tmpRoot });
        const combined = (r.stderr ?? '') + (r.stdout ?? '');
        expect(r.status, args.join(' ')).toBe(1);
        expect(combined, args.join(' ')).toMatch(/--launch-release is only meaningful/);
        expect(combined, args.join(' ')).not.toMatch(/PRODUCTION/);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // The steps the build runs, standing in for the real ones: the pipeline pass,
  // the member-intake runner and the two read-only reports, each printing what
  // the case says.
  function stubBuildSteps(tmpRoot: string, reportExit = 0) {
    const write = (rel: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(tmpRoot, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, rel), body, { mode: 0o755 });
    };
    write('legacy_data/run_pipeline.sh', '#!/usr/bin/env bash\necho "pipeline $*"\n');
    write(
      'legacy_data/member_data_scripts/run_legacy_members.sh',
      'echo "runner $*"\necho "WARN: 3 membership-only persons held for review"\n',
    );
    write('legacy_data/member_data_scripts/crosscheck_member_profile_ids.py', 'print("crosscheck written")\n');
    write(
      'legacy_data/member_data_scripts/report_legacy_member_honors.py',
      `import sys\nprint("honors report: required input missing")\nsys.exit(${reportExit})\n`,
    );
  }

  function closingReport(stderr: string | null | undefined): string {
    const s = stderr ?? '';
    const at = s.indexOf('==== Closing report');
    return at < 0 ? '' : s.slice(at);
  }

  // Defect caught: the skipped enrichment scrolling past above a successful
  // finish with no report to carry it, or counted as a warning when --db-only
  // asked for exactly that, so a clean build never reads clean.
  it('--db-only lists the skipped enrichment as not built, not as a warning, and succeeds', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      const r = run('bash', ['scripts/deploy-local-data.sh', '--db-only'], { cwd: tmpRoot, env: ENTRY });
      expect(r.status, r.stderr ?? '').toBe(0);
      expect(fs.existsSync(path.join(tmpRoot, 'SLATE_RAN'))).toBe(true);
      expect(closingReport(r.stderr)).toMatch(/No errors or warnings\./);
      expect(closingReport(r.stderr)).toMatch(/Not proven:\n(?: {2}- .*\n)* {2}- the phase C\/D\/E\/F\/G enrichment tables: --db-only does not build them/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Defect caught: a warning the member intake printed was streamed and never
  // collected, so the build ended clean over members held back from the load.
  it('--all-data lists a warning the member intake printed, and still succeeds', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      stubBuildSteps(tmpRoot);
      const r = run('bash', ['scripts/deploy-local-data.sh', '--all-data'], { cwd: tmpRoot, env: ENTRY });
      expect(r.status, r.stderr ?? '').toBe(0);
      expect(r.stdout).toMatch(/runner --load --dry-run/);
      expect(closingReport(r.stderr)).toMatch(
        /- member intake preview: WARN: 3 membership-only persons held for review/,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // Defect caught: a data-review report that could not be written failed the
  // build with no line saying which one.
  it('--all-data fails, naming the report, when a data-review report cannot run', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      stubBuildSteps(tmpRoot, 2);
      const r = run('bash', ['scripts/deploy-local-data.sh', '--all-data'], { cwd: tmpRoot, env: ENTRY });
      expect(r.status).not.toBe(0);
      expect(closingReport(r.stderr)).toMatch(
        /- member honors report: exit 2: honors report: required input missing/,
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // A direct run skips what each entry point adds around the build, so it is
  // refused, and refused before anything touches the database.
  it('a direct invocation is refused before any step runs, naming the entry points', () => {
    const tmpRoot = scaffoldAllDataRoot();
    try {
      const r = run('bash', ['scripts/deploy-local-data.sh', '--all-data'], {
        cwd: tmpRoot,
        env: { FOOTBAG_DATA_BUILD_ENTRY: '' },
      });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/not run directly/);
      expect(r.stderr).toMatch(/\.\/run_dev\.sh/);
      expect(r.stderr).toMatch(/deploy_to_aws\.sh/);
      expect(fs.existsSync(path.join(tmpRoot, 'SLATE_RAN'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // A build without the private checkout is wrong in ways nothing afterwards
  // reports, so each mode that reads it refuses before the slate step deletes the
  // database it would have replaced.
  it.each(['--all-data', '--from-csv'])(
    '%s without the private checkout refuses before the database is touched',
    (mode) => {
      const tmpRoot = scaffoldAllDataRoot({ privateCheckout: false });
      try {
        const r = run('bash', ['scripts/deploy-local-data.sh', mode], {
          cwd: tmpRoot,
          env: ENTRY,
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/MISSING: footbag_private_repo/);
        expect(r.stderr).toMatch(/\.\/run_dev\.sh --reset/);
        expect(r.stderr).toMatch(/deploy_to_aws\.sh --public-data/);
        expect(fs.existsSync(path.join(tmpRoot, 'SLATE_RAN'))).toBe(false);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it('--all-data without the published member CSV refuses before the database is touched', () => {
    const tmpRoot = scaffoldAllDataRoot({ publishedCsv: false });
    try {
      const r = run('bash', ['scripts/deploy-local-data.sh', '--all-data'], {
        cwd: tmpRoot,
        env: ENTRY,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(
        /MISSING: footbag_private_repo\/legacy-publish\/legacy_members\.csv/,
      );
      expect(fs.existsSync(path.join(tmpRoot, 'SLATE_RAN'))).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // A fix to the source data can remove the person or proposal a recorded account
  // ruling was made about. Only the member load reads the rulings, so the local
  // rebuild runs the runner's read-only fit check after building, and a ruling
  // that no longer fits is reported then rather than at the next deploy. The
  // pipeline and the runner are stand-ins: the runner's own check is driven for
  // real in its script test.
  function scaffoldFromCsvRoot(fit: 'fit' | 'unfit' | 'absent'): string {
    const tmpRoot = scaffoldAllDataRoot();
    fs.writeFileSync(path.join(tmpRoot, 'legacy_data/run_pipeline.sh'), 'exit 0\n', { mode: 0o755 });
    const overrides = path.join(tmpRoot, 'footbag_private_repo/private_data/stage_a_overrides');
    if (fit !== 'absent') fs.mkdirSync(overrides, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'legacy_data/member_data_scripts/run_legacy_members.sh'),
      `printf '%s\\n' "$*" >> "$(dirname "$0")/RUNNER_ARGS"\n` +
        (fit === 'unfit'
          ? `echo "account rulings that no longer fit this delivery: person_link_holds.csv: duplicate_person master_person::gone1 (group_or_candidate_gone)" >&2\nexit 1\n`
          : `echo "run_legacy_members: every recorded account ruling fits this build."\nexit 0\n`),
    );
    return tmpRoot;
  }
  const runnerArgs = (tmpRoot: string) => {
    const f = path.join(tmpRoot, 'legacy_data/member_data_scripts/RUNNER_ARGS');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf-8').trim() : '';
  };

  it('--from-csv warns, naming the ruling, when a recorded account ruling no longer fits the rebuilt data', () => {
    // Defect: a data fix orphans a ruling and the local rebuild reports a clean
    // run, so the mismatch first appears as a failed --all-data deploy.
    const tmpRoot = scaffoldFromCsvRoot('unfit');
    try {
      const r = run('bash', ['scripts/deploy-local-data.sh', '--from-csv'], { cwd: tmpRoot, env: ENTRY });
      const out = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, out).toBe(0);
      expect(runnerArgs(tmpRoot)).toBe('--check-rulings');
      expect(out).toMatch(/WARNING: .*no longer all fit.*master_person::gone1/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('--from-csv records the fit as proven when every ruling fits', () => {
    // Defect: the check is skipped or its success is never stated, so a clean
    // report cannot be told apart from one that never looked.
    const tmpRoot = scaffoldFromCsvRoot('fit');
    try {
      const r = run('bash', ['scripts/deploy-local-data.sh', '--from-csv'], { cwd: tmpRoot, env: ENTRY });
      const out = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, out).toBe(0);
      expect(runnerArgs(tmpRoot)).toBe('--check-rulings');
      // The proven list, not the runner's own echo of its result.
      expect(out).toMatch(/Proven:\n(?:  - .*\n)*  - every recorded account ruling fits this build\n/);
      expect(out).not.toMatch(/WARNING:/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('--from-csv on a checkout without the rulings skips the check and says it did not run', () => {
    // Defect: a machine without the rulings fails every rebuild on a check it
    // cannot make, or reports a fit nothing checked.
    const tmpRoot = scaffoldFromCsvRoot('absent');
    try {
      const r = run('bash', ['scripts/deploy-local-data.sh', '--from-csv'], { cwd: tmpRoot, env: ENTRY });
      const out = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, out).toBe(0);
      expect(runnerArgs(tmpRoot)).toBe('');
      expect(out).toMatch(/recorded account rulings fit this build: this machine has no/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

// ── reset-local-db.sh preflight ───────────────────────────────────────────────

describe('scripts/reset-local-db.sh preflight', () => {
  it('exits 1 with "MISSING:" + "Recommendation:" when the committed canonical_input is absent', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-reset-local-db-'));
    try {
      // Minimal scaffold: the script, its cutover-guard dependency (a hard
      // dependency by design: the guard refuses to reset a post-cutover
      // database, so a copy without it must fail rather than skip the check),
      // and the schema. With canonical_input absent, the script falls through
      // to the preflight error path.
      fs.mkdirSync(path.join(tmpRoot, 'scripts/internal'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'scripts/lib'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'database'), { recursive: true });
      for (const rel of [
        'scripts/reset-local-db.sh',
        'scripts/internal/assert-db-pre-cutover.sh',
        'scripts/lib/db_cutover_guard.py',
        // The closing-report library the reset reports through.
        'scripts/lib/closing-report.sh',
        'scripts/lib/closing-report-remote.sh',
        'scripts/lib/verdict-banner.sh',
      ]) {
        fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(tmpRoot, rel));
      }
      fs.writeFileSync(path.join(tmpRoot, 'database/schema.sql'), '-- empty\n');

      // CURATOR_SEED=no skips the ffmpeg precondition; this test exercises the
      // canonical_input preflight, which runs before any curator seeding and
      // needs no transcoder, so the assertion holds on hosts without ffmpeg.
      const r = run('bash', ['scripts/reset-local-db.sh'], {
        cwd: tmpRoot,
        env: { CURATOR_SEED: 'no' },
      });
      expect(r.status).toBe(1);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).toMatch(/MISSING:/);
      expect(combined).toMatch(/Recommendation:/);
      expect(combined).toMatch(/from-csv/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

// ── run_pipeline.sh mode guard ────────────────────────────────────────────────

describe('legacy_data/run_pipeline.sh mode guard', () => {
  // The committed canonical CSVs are edited by hand and never regenerated, so
  // the only build mode is csv_only. A run with no mode, or naming any mode
  // but csv_only and venv, must stop before any work rather than pick a build
  // on the operator's behalf.
  it.each([[[]], [['full']], [['canonical_only']], [['enrichment_only']]])(
    'refuses %j with exit 2 and the usage line, before any stage runs',
    (args) => {
      const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-run-pipeline-'));
      const tmpRoot = path.join(repoRoot, 'legacy_data');
      try {
        fs.mkdirSync(tmpRoot, { recursive: true });
        fs.copyFileSync(
          path.join(REPO_ROOT, 'legacy_data/run_pipeline.sh'),
          path.join(tmpRoot, 'run_pipeline.sh'),
        );
        const r = run('bash', ['run_pipeline.sh', ...args], { cwd: tmpRoot });
        expect(r.status).toBe(2);
        expect(r.stderr).toMatch(/Usage: .*\{csv_only\|venv\}/);
        // Refused before the venv step: nothing was created beside the script.
        expect(fs.readdirSync(tmpRoot)).toEqual(['run_pipeline.sh']);
      } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
      }
    },
  );

  it('lets csv_only past the mode guard', () => {
    // The valid neighbour of the refusals above: csv_only goes on to the venv
    // step, so the stub venv below is what it meets next, and the run stops on
    // the missing canonical inputs rather than on the mode.
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-run-pipeline-'));
    const tmpRoot = path.join(repoRoot, 'legacy_data');
    try {
      fs.mkdirSync(path.join(tmpRoot, '.venv', 'bin'), { recursive: true });
      // The pipeline reuses a venv only when it works: its interpreter reports the
      // version .python-version pins, pip runs, and a dry-run install of the
      // hash-pinned requirements finds nothing to do. The stub answers all three,
      // and 'activate' is sourced, so an empty file suffices.
      fs.writeFileSync(path.join(tmpRoot, '.venv', 'bin', 'activate'), '');
      fs.writeFileSync(
        path.join(tmpRoot, '.venv', 'bin', 'python3'),
        '#!/bin/sh\nif [ "$1" = "-c" ]; then echo 3.12.12; fi\nexit 0\n',
        { mode: 0o755 },
      );
      fs.writeFileSync(path.join(repoRoot, '.python-version'), '3.12.12\n');
      fs.writeFileSync(path.join(tmpRoot, 'requirements.txt'), '');
      fs.mkdirSync(path.join(repoRoot, 'scripts', 'lib'), { recursive: true });
      fs.copyFileSync(
        path.join(REPO_ROOT, 'scripts/lib/python-env.sh'),
        path.join(repoRoot, 'scripts', 'lib', 'python-env.sh'),
      );
      fs.copyFileSync(
        path.join(REPO_ROOT, 'legacy_data/run_pipeline.sh'),
        path.join(tmpRoot, 'run_pipeline.sh'),
      );
      // Stub `python` so the cutover guard and the alias-registry preflight
      // (early in the script) pass. Place a no-op script earlier in PATH.
      const stubBin = path.join(tmpRoot, 'stub-bin');
      fs.mkdirSync(stubBin, { recursive: true });
      const stubPy = path.join(stubBin, 'python');
      fs.writeFileSync(stubPy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const r = run('bash', ['run_pipeline.sh', 'csv_only'], {
        cwd: tmpRoot,
        env: { PATH: `${stubBin}:${process.env.PATH ?? ''}` },
      });
      expect(r.status).toBe(1);
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(combined).not.toMatch(/Usage: /);
      expect(combined).toMatch(/MISSING: event_results\/canonical_input\/events\.csv/);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

// ── remote-half script source guards (static text scan) ──────────────────────
//
// Permanent contract: scripts/internal/deploy-{rebuild,code}-remote.sh refuse
// to write FOOTBAG_DEV_INITIAL_ADMIN_EMAILS into /srv/footbag/env when
// FOOTBAG_ENV is not 'development' or 'staging'. env.ts trips the same boot-
// fail-fast at container start, but the script-level guard is the first line
// of defense and prevents the value from ever landing on disk on a production
// host. Loss of the guard would let a workstation holding a non-empty
// allowlist accidentally seed admin emails on production.

describe('remote-half script production refusal guards', () => {
  // The guard itself, lifted out of each half and run: from the line that
  // defaults the value through the `fi` that closes the refusal. Everything
  // around it needs a root shell on the host, which is why the slice is what runs.
  function runGuard(relPath: string, env: Record<string, string>): { status: number | null; stderr: string } {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    const start = content.indexOf(': "${FOOTBAG_DEV_INITIAL_ADMIN_EMAILS=}"');
    const end = content.indexOf('\nfi\n', start);
    expect(start, `${relPath}: guard start`).toBeGreaterThan(-1);
    expect(end, `${relPath}: guard end`).toBeGreaterThan(start);
    const res = spawnSync('bash', ['-c', `set -euo pipefail\n${content.slice(start, end + 4)}\necho guard-passed`], {
      encoding: 'utf8',
      env: { ...process.env, FOOTBAG_ENV: '', FOOTBAG_DEV_INITIAL_ADMIN_EMAILS: '', ...env },
      ...SPAWN_GUARD,
    });
    return { status: res.status, stderr: res.stderr ?? '' };
  }

  it.each([
    'scripts/internal/deploy-rebuild-remote.sh',
    'scripts/internal/deploy-code-remote.sh',
  ])('%s refuses a non-empty admin allowlist unless the host is development or staging', (relPath) => {
    // Defect caught: a workstation holding a non-empty allowlist seeding admin
    // emails onto production, where first-admin is the single-use token path.
    for (const hostEnv of ['production', '', 'Staging']) {
      const r = runGuard(relPath, { FOOTBAG_ENV: hostEnv, FOOTBAG_DEV_INITIAL_ADMIN_EMAILS: 'a@example.org' });
      expect(r.status, `${relPath} FOOTBAG_ENV=${JSON.stringify(hostEnv)}`).toBe(1);
      expect(r.stderr).toMatch(/FOOTBAG_DEV_INITIAL_ADMIN_EMAILS is dev\/staging-only/);
    }
    // The same guard lets the two environments it serves through, and an empty
    // value through anywhere, because an empty list clears the host's line.
    for (const hostEnv of ['development', 'staging']) {
      expect(runGuard(relPath, { FOOTBAG_ENV: hostEnv, FOOTBAG_DEV_INITIAL_ADMIN_EMAILS: 'a@example.org' }).status).toBe(0);
    }
    expect(runGuard(relPath, { FOOTBAG_ENV: 'production' }).status).toBe(0);
  });
});

// ── no prompt in the wrapper defaults to the destructive answer ──────────────
//
// Permanent contract: no keystroke in the deploy wrapper can select a database
// replacement. A bare invocation states no intent about the database, so on
// schema drift it refuses and names the two explicit commands instead of
// offering a default. Every remaining prompt in the file defaults to no. The
// drift path itself needs a reachable host, so it cannot be executed in CI; what
// is checked here is that no yes-defaulting prompt exists to be reached.

describe('deploy wrapper has no yes-defaulting prompt (static-text)', () => {
  const wrapper = fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf8');

  it('offers no [Y/n] prompt anywhere', () => {
    expect(wrapper).not.toMatch(/\[Y\/n\]/);
  });

  it('never re-executes itself as a database rebuild', () => {
    expect(wrapper).not.toMatch(/exec bash "\$0" --from-csv/);
  });

  it('refuses a bare deploy on schema drift and names both explicit choices', () => {
    expect(wrapper).toMatch(/schema drift detected and this deploy states no intent/);
    expect(wrapper).toMatch(/deploy_to_aws\.sh -k\s+ship code only/);
    expect(wrapper).toMatch(/deploy_to_aws\.sh --from-csv rebuild and REPLACE/);
  });

  it('on production, the drift refusals offer only remedies production accepts', () => {
    // An operator sent to --from-csv, --public-data or a drift-skipping variable on
    // production is sent to a command that production refuses outright.
    const drift = wrapper.slice(
      wrapper.indexOf('differs from the DB schema deployed'),
      wrapper.indexOf('Pre-deploy summary'),
    );
    // The dry run's production message, and the production refusal that stands
    // ahead of every staging prompt and refusal.
    const prodBranches = [...drift.matchAll(
      /(?:el)?if \[\[ "\$DEPLOY_TARGET" == "footbag-production" \]\]; then\n([\s\S]*?)\n\s*(?:else|elif)\b/g,
    )].map((m) => m[1]);
    expect(prodBranches.length, 'drift messages with a production branch').toBe(2);
    for (const branch of prodBranches) {
      expect(branch).not.toMatch(/--from-csv|--public-data|FOOTBAG_(KEEP_DB_ACK_SCHEMA_DRIFT|SKIP_SCHEMA_DRIFT_CHECK)/);
      expect(branch).toMatch(/--target production/);
    }
  });

  it('a dry run reports schema drift ahead of every refusal, so it can show what a real run would meet', () => {
    expect(wrapper).toMatch(/-n\|--dry-run\)\s+DRY_RUN_ASKED=1/);
    const drift = wrapper.slice(wrapper.indexOf('differs from the DB schema deployed'));
    const dryBranch = drift.indexOf('(( DRY_RUN_ASKED ))');
    expect(dryBranch, 'no dry-run branch in the drift handling').toBeGreaterThan(-1);
    expect(dryBranch).toBeLessThan(drift.indexOf('states no intent for the database'));
    expect(dryBranch).toBeLessThan(drift.indexOf('no TTY to confirm'));
  });
});

// ── deploy provenance, both paths (static text scan) ─────────────────────────
//
// Permanent contract: every deploy records what it shipped to
// /srv/footbag/deployed-from, so "what is running" is a question with an answer
// afterwards rather than an inference. The rebuild path is covered as well as the
// code-only path: it is the one deploy that replaces the database and therefore
// the one after which the question is hardest to answer any other way.

describe('deploy provenance is recorded by both deploy paths (static-text)', () => {
  it.each([
    'scripts/deploy-code.sh',
    'scripts/deploy-rebuild.sh',
  ])('%s composes and forwards DEPLOY_PROVENANCE', (relPath) => {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    expect(content).toMatch(/DEPLOY_PROVENANCE="commit=\$DEPLOY_COMMIT dirty=\$DEPLOY_DIRTY_COUNT/);
    expect(content).toMatch(/printf 'DEPLOY_PROVENANCE=%q\\n'/);
  });

  it.each([
    'scripts/internal/deploy-code-remote.sh',
    'scripts/internal/deploy-rebuild-remote.sh',
  ])('%s writes it to the host, last and world-readable', (relPath) => {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    expect(content).toMatch(/mv "\$provenance_tmp" \/srv\/footbag\/deployed-from/);
    expect(content).toMatch(/chmod 644 "\$provenance_tmp"/);
  });
});

// The staging directory sits in the connecting account's home, so it is a
// different path for each connecting account. The half that fills it and the half that
// promotes it must therefore name one resolved value rather than each deciding
// for itself: root cannot expand the connecting account's `~`, and a literal names
// whichever account it was written for. When they disagree the deploy promotes
// whatever that other account last uploaded and reports success, so the
// deployer's own change is simply absent from a run that said it worked.
describe('the code deploy resolves one release directory and shares it (static-text)', () => {
  it('scripts/deploy-code.sh resolves the connecting account home and forwards it', () => {
    const content = fs.readFileSync(path.join(REPO_ROOT, 'scripts/deploy-code.sh'), 'utf8');
    expect(content).toMatch(/REMOTE_HOME="\$\(ssh /);
    expect(content).toMatch(/printf %s "\$HOME"/);
    expect(content).toMatch(/REMOTE_RELEASE_DIR="\$\{REMOTE_HOME\}\/footbag-release"/);
    expect(content).toMatch(/printf 'RELEASE_DIR=%q\\n'/);
    // Both the upload and the transfer name that value, never a bare tilde.
    expect(content).toMatch(/"\$REPO_ROOT\/" "\$REMOTE:\$REMOTE_RELEASE_DIR\//);
    expect(content).not.toMatch(/~\/footbag-release/);
  });

  it('scripts/internal/deploy-code-remote.sh takes the sent value rather than assuming', () => {
    const content = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'),
      'utf8',
    );
    // Required rather than defaulted. A default cannot tell a caller that never
    // sent the value from one that sent an empty one, so it answered a sender bug
    // by promoting a directory nobody named, with --delete, over the live install.
    expect(content).toMatch(/: "\$\{RELEASE_DIR:\?/);
  });
});

// ── wrapper-side production gate (static text scan) ──────────────────────────
//
// The remote-half refusal above is the backstop, and it fires late: by the time
// it runs, the release has been promoted and the host env file rewritten, so a
// production deploy from a workstation holding a non-empty allowlist aborts with
// the declared state and the running state disagreeing. Permanent contract: the
// wrappers stop reading the file at all when the target is production, so the
// value is never sent and the backstop is never reached in normal operation.
//
// The refusal lives in one shared library rather than in each wrapper, so the
// two cannot drift apart. That is what these assertions read: the library holds
// the production refusal and the path, and each wrapper reaches it by calling
// the library rather than resolving the file itself.

describe('deploy wrappers do not read the dev admin allowlist for production', () => {
  const LIB = 'scripts/lib/initial-admins.sh';

  /** The resolver, called as the wrappers call it, against a scaffold repository root. */
  function resolve(repoRoot: string, remote: string) {
    const res = spawnSync('bash', ['-c', `source "$1"; resolve_initial_admin_emails_csv "$2" "$3"`, '_', path.join(REPO_ROOT, LIB), repoRoot, remote], {
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  /** A scaffold root whose private checkout holds an allowlist at the documented path. */
  function scaffoldAllowlist(contents: string, mode = 0o600): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-admins-'));
    const dir = path.join(root, 'footbag_private_repo', 'private_data', 'operator-local');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'initial-admins.txt'), contents);
    fs.chmodSync(path.join(dir, 'initial-admins.txt'), mode);
    return root;
  }

  it('reads the allowlist from the private operations checkout for staging, parsed as the runtime parses it', () => {
    // Defect caught: the two sides deciding who becomes an administrator on
    // staging from different readings of the same file (a comment kept, a case
    // kept, a blank counted).
    const root = scaffoldAllowlist('Alice@Example.org  # founder\n\n  bob@example.org\n# nobody@example.org\n');
    try {
      const r = resolve(root, 'footbag-staging');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe('alice@example.org,bob@example.org');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('sends production nothing, without opening the file', () => {
    // Defect caught: a production deploy depending on whether one workstation
    // holds the file, refused by the host only after the release was promoted.
    // The file is unreadable here, so a read would surface as an error.
    const root = scaffoldAllowlist('alice@example.org\n', 0o000);
    try {
      const r = resolve(root, 'footbag-production');
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    'scripts/deploy-rebuild.sh',
    'scripts/deploy-code.sh',
  ])('%s reaches the allowlist only through the shared resolver', (relPath) => {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    expect(content).toMatch(/source "\$\{REPO_ROOT\}\/scripts\/lib\/initial-admins\.sh"/);
    expect(content).toMatch(
      /INITIAL_ADMIN_EMAILS_CSV="\$\(resolve_initial_admin_emails_csv "\$REPO_ROOT" "\$REMOTE"\)"/,
    );
    // A wrapper that resolves the file itself has reintroduced the copy this
    // library exists to remove, and with it the chance of the two diverging.
    expect(content).not.toMatch(/initial-admins\.txt/);
  });

  it('gives a machine without the private checkout no say in the list', () => {
    // A dev-and-tester deploys staging from a clone with no private checkout.
    // Read as the maintainers emptying the list, their deploy would clear the
    // staging bootstrap allow-list nobody asked them to touch.
    const lib = path.join(REPO_ROOT, 'scripts/lib/initial-admins.sh');
    const without = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-admins-'));
    const withCheckout = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-admins-'));
    try {
      fs.mkdirSync(path.join(withCheckout, 'footbag_private_repo'));
      const managed = (root: string) =>
        spawnSync('bash', ['-c', `source ${JSON.stringify(lib)}; initial_admin_list_managed ${JSON.stringify(root)}`], SPAWN_GUARD).status;
      expect(managed(without)).not.toBe(0);
      expect(managed(withCheckout)).toBe(0);
    } finally {
      fs.rmSync(without, { recursive: true, force: true });
      fs.rmSync(withCheckout, { recursive: true, force: true });
    }
    // Both paths that write the list onto a host: the code-only deploy, and the
    // one that ships a database (which a reuse deploy reaches without the checkout).
    for (const [wrapper, remoteHalf] of [
      ['scripts/deploy-code.sh', 'scripts/internal/deploy-code-remote.sh'],
      ['scripts/deploy-rebuild.sh', 'scripts/internal/deploy-rebuild-remote.sh'],
    ]) {
      const sender = fs.readFileSync(path.join(REPO_ROOT, wrapper), 'utf8');
      expect(sender, wrapper).toMatch(/initial_admin_list_managed "\$REPO_ROOT" && INITIAL_ADMIN_MANAGED="yes"/);
      expect(sender, wrapper).toMatch(/printf 'FOOTBAG_DEV_INITIAL_ADMIN_MANAGED=%q\\n' "\$INITIAL_ADMIN_MANAGED"/);
      // The host writes the line only when told the deploy has a say in it.
      const remote = fs.readFileSync(path.join(REPO_ROOT, remoteHalf), 'utf8');
      const guard = remote.indexOf('if [[ "$FOOTBAG_DEV_INITIAL_ADMIN_MANAGED" != "yes" ]]; then');
      const write = remote.indexOf("printf 'FOOTBAG_DEV_INITIAL_ADMIN_EMAILS=%s\\n'");
      expect(guard, remoteHalf).toBeGreaterThan(0);
      expect(write, remoteHalf).toBeGreaterThan(guard);
    }
  });
});

// ── stub webhook signing secret (static-text) ────────────────────────────────

describe('deploy-rebuild-remote.sh stub webhook signing secret', () => {
  // The stub adapter's built-in signing secret is committed source, so every
  // host that runs the stub gets its own generated value instead. Seeding it
  // must stay idempotent: regenerating it would start rejecting deliveries
  // already configured against the old one.
  it('seeds a generated STRIPE_WEBHOOK_SECRET_STUB once, only on non-production hosts', () => {
    const content = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/internal/deploy-rebuild-remote.sh'),
      'utf8',
    );
    expect(content).toMatch(/if\s*!\s*grep -q '\^STRIPE_WEBHOOK_SECRET_STUB=' "\$ENV_PATH"; then/);
    expect(content).toMatch(/whsec_stub_%s\\n' "\$\(openssl rand -hex 24\)"/);

    // The seed lives inside the same non-production block that seeds the stub
    // adapter itself; a production host is operator-configured.
    const guard = content.indexOf('if [[ "$FOOTBAG_ENV_VAL" != "production" ]]; then');
    const seed = content.indexOf('STRIPE_WEBHOOK_SECRET_STUB=whsec_stub_');
    expect(guard).toBeGreaterThan(-1);
    expect(seed).toBeGreaterThan(guard);
    expect(content.slice(guard, seed)).not.toMatch(/^fi$/m);
  });
});

// ── appending to the host env file ───────────────────────────────────────────

describe('the remote halves never append onto an unterminated last line', () => {
  // A host env file whose last line carries no newline turns the next appended
  // line into a continuation of it: one malformed variable, and the one that was
  // being seeded silently lost. The grep -v-based rewrites cannot hit this,
  // because grep terminates every line it emits. The cp-plus-append seeds and the
  // direct appends can, so each calls the helper first.
  const HALVES = [
    'scripts/internal/deploy-code-remote.sh',
    'scripts/internal/deploy-rebuild-remote.sh',
  ];

  it.each(HALVES)('%s defines the helper, since a remote half can source nothing', (relPath) => {
    // These bodies are cat'd down an ssh pipe and run as a standalone script, so
    // each carries its own copy rather than sharing one.
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    expect(content).toMatch(/^ensure_final_newline\(\) \{$/m);
  });

  it('calls it on every copy-then-append seed in either half', () => {
    // The guard against a vacuous pass is across the pair: a half may carry no
    // such seed at all, but if neither did this would assert nothing.
    let seeds = 0;
    for (const relPath of HALVES) {
      const lines = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').split('\n');
      const copySites = lines
        .map((line, i) => ({ line, i }))
        .filter(({ line }) => /^\s*cp "\$ENV_PATH" "\$env_tmp"$/.test(line));
      seeds += copySites.length;
      for (const { i } of copySites) {
        expect(lines[i + 1], `line ${i + 2} of ${relPath}`).toMatch(
          /^\s*ensure_final_newline "\$env_tmp"$/,
        );
      }
    }
    expect(seeds, 'the seeds this guards still exist').toBeGreaterThan(0);
  });

  it.each(HALVES)('%s calls it before every direct append to the live env file', (relPath) => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').split('\n');
    const appendSites = lines
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => /\s>>\s"\$ENV_PATH"$/.test(line));
    for (const { i } of appendSites) {
      expect(lines[i - 1], `line ${i} of ${relPath}`).toMatch(
        /^\s*ensure_final_newline "\$ENV_PATH"$/,
      );
    }
  });

  it.each(HALVES)('%s: the helper terminates a file that needs it and only that', (relPath) => {
    // Behavioural, against the real function text lifted out of the real file, so
    // this cannot pass against a helper that does nothing.
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    const start = content.indexOf('ensure_final_newline() {');
    const end = content.indexOf('\n}\n', start);
    expect(start, 'the helper was found').toBeGreaterThan(-1);
    const fn = content.slice(start, end + 3);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-newline-'));
    const unterminated = path.join(dir, 'unterminated');
    const terminated = path.join(dir, 'terminated');
    const empty = path.join(dir, 'empty');
    fs.writeFileSync(unterminated, 'A=1\nB=2');
    fs.writeFileSync(terminated, 'A=1\nB=2\n');
    fs.writeFileSync(empty, '');

    const res = run('bash', [
      '-c',
      [
        'set -euo pipefail',
        fn,
        `ensure_final_newline "${unterminated}"`,
        `printf 'C=3\\n' >> "${unterminated}"`,
        `ensure_final_newline "${terminated}"`,
        `ensure_final_newline "${empty}"`,
      ].join('\n'),
    ]);

    expect(res.status, res.stderr).toBe(0);
    // The appended line stands alone instead of becoming "B=2C=3".
    expect(fs.readFileSync(unterminated, 'utf8')).toBe('A=1\nB=2\nC=3\n');
    // An already-terminated file is left byte-identical: a blank line seeded into
    // an env file is harmless but means the helper is writing when it should not.
    expect(fs.readFileSync(terminated, 'utf8')).toBe('A=1\nB=2\n');
    expect(fs.readFileSync(empty, 'utf8')).toBe('');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ── the leaves work in their own checkout ────────────────────────────────────

describe('the deploy leaves resolve everything against their own checkout', () => {
  // Defect caught: a leaf run from anywhere but the repository root shipping a
  // tree that matches none of the anchored rsync includes, which the remote half
  // then promotes over the live install; or the database rebuild, the media
  // check, the Terraform read and the smoke checks resolving against the caller's
  // directory, so a run from a second checkout builds one database and ships
  // another.
  const LEAVES = ['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'];
  const source = (relPath: string) => fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

  it('the wrapper reaches its orchestrator by absolute path, so it runs from anywhere', () => {
    // The leaves anchor their own work, and the orchestrator anchors the leaves.
    // Defect caught: the entry point an operator types calling the orchestrator
    // as `scripts/deploy-to-aws.sh`, which runs only from the repository root.
    const wrapper = fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf8');
    expect(wrapper).toMatch(/^ORCHESTRATOR="\$\{SCRIPT_DIR\}\/scripts\/deploy-to-aws\.sh"$/m);
    const relativeCalls = wrapper
      .split('\n')
      .filter((line) => /exec bash scripts\//.test(line));
    expect(relativeCalls, relativeCalls.join('\n')).toEqual([]);
  });

  it('the wrapper prints usage when run from a directory that is not the checkout', () => {
    const res = spawnSync('bash', [path.join(REPO_ROOT, 'deploy_to_aws.sh'), '--help'], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      ...SPAWN_GUARD,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(/Usage: bash deploy_to_aws\.sh/);
  });

  it('the wrapper works in its own checkout, so its preflights read the tree it ships', () => {
    // Reaching the orchestrator by absolute path is only half of running from
    // anywhere: every preflight in the wrapper reads a bare `database/...` path,
    // and each one fails open rather than loudly. The workstation disk check
    // measured whatever filesystem the caller stood on, the database-lock check
    // found no database and passed, and both schema gates are conditioned on the
    // file being there, so the gate that refuses a code-only deploy onto a host
    // whose schema has drifted skipped in silence. A deploy from the home
    // directory shipped; the identical deploy from the repository root refused.
    const lines = fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf8').split('\n');
    const orchestratorAt = lines.findIndex((l) => /^ORCHESTRATOR=/.test(l));
    const cdAt = lines.findIndex((l) => /^cd "\$SCRIPT_DIR"$/.test(l));
    const firstTreeRead = lines.findIndex((l) => !/^\s*#/.test(l) && /database\//.test(l));
    expect(cdAt, 'the wrapper still moves into its own checkout').toBeGreaterThan(orchestratorAt);
    expect(firstTreeRead, 'the wrapper still reads the tree it ships').toBeGreaterThan(-1);
    expect(cdAt, 'it moves before the first path it reads').toBeLessThan(firstTreeRead);
  });

  it.each(LEAVES)('%s moves to the repository root before doing any work', (relPath) => {
    const lines = source(relPath).split('\n');
    const rootAt = lines.findIndex((l) => /^REPO_ROOT="\$\(cd "\$\{SCRIPT_DIR\}\/\.\." && pwd\)"$/.test(l));
    const cdAt = lines.findIndex((l) => /^cd "\$REPO_ROOT"$/.test(l));
    expect(rootAt, 'the repository root is still computed here').toBeGreaterThan(-1);
    expect(cdAt, 'the leaf still moves into it').toBeGreaterThan(rootAt);
  });

  it.each(LEAVES)('%s rsyncs the repository root, never the working directory', (relPath) => {
    const content = source(relPath);
    expect(content).toMatch(/"\$REPO_ROOT\/" "\$REMOTE:/);
    expect(content).not.toMatch(/^\s*"?\.\/"? "\$REMOTE:/m);
  });

  it.each(LEAVES)('%s runs no helper script by a working-directory-relative path', (relPath) => {
    // Usage text and operator hints legitimately show the command as an operator
    // types it from the repository root, so comments, echoed text and the bodies
    // of here-documents are all skipped and only executable lines are checked.
    const offenders: string[] = [];
    let heredocTerminator: string | null = null;
    for (const line of source(relPath).split('\n')) {
      if (heredocTerminator !== null) {
        if (line.trim() === heredocTerminator) heredocTerminator = null;
        continue;
      }
      const opener = line.match(/<<-?\s*'?([A-Za-z_][A-Za-z0-9_]*)'?\s*$/);
      if (opener) {
        heredocTerminator = opener[1];
        continue;
      }
      if (/^\s*#/.test(line) || /^\s*echo /.test(line)) continue;
      if (/(bash |-chdir=")(scripts|database|terraform)\//.test(line)) offenders.push(line);
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('the rebuild leaf builds and ships the same database file', () => {
    const content = source('scripts/deploy-rebuild.sh');
    expect(content).toMatch(/^LOCAL_DB="\$REPO_ROOT\/database\/footbag\.db"$/m);
    // The reset script defaults to ./database/footbag.db, so the rebuild hands it
    // the path it is about to ship rather than relying on where it is standing.
    expect(content).toMatch(/FOOTBAG_DB_PATH="\$LOCAL_DB" bash "\$REPO_ROOT\/scripts\/reset-local-db\.sh"/);
    expect(content).not.toMatch(/FOOTBAG_DB_PATH="database\/footbag\.db"/);
  });

  it('the media check gets the whole configuration the rebuild forces on it', () => {
    // The rebuild overrides the adapter to s3 and supplies the bucket, and that
    // mode also requires a region. The values file the check loads is a workstation
    // dev file with no reason to carry one, so without this the check could not boot
    // on a normal workstation, and the deploy reported the crash as absent media.
    const block = source('scripts/lib/media-integrity-gate.sh');
    const invocation = block.slice(block.indexOf('media_gate_run() {'));
    expect(invocation).toMatch(/MEDIA_STORAGE_ADAPTER="s3"/);
    expect(invocation).toMatch(/MEDIA_STORAGE_S3_BUCKET="\$MEDIA_BUCKET"/);
    // The s3 backend also refuses to boot without the distribution it clears
    // deleted files from.
    expect(invocation).toMatch(/CLOUDFRONT_DISTRIBUTION_ID="\$MEDIA_DISTRIBUTION_ID"/);
    expect(invocation).toMatch(/AWS_REGION="\$MEDIA_CHECK_REGION"/);
    // And a region it cannot resolve is a refusal before the check runs, not a
    // crash inside it.
    expect(block).toMatch(/if \[\[ -z "\$MEDIA_CHECK_REGION" \]\]; then/);
  });

  it('the rebuild reads the media check verdict from the exit code it documents', () => {
    // 1 means a comparison happened and objects were absent; anything else means no
    // comparison happened. Collapsing both into the first told the operator the rows
    // just shipped were broken, and sent them to re-run a media sync that was fine.
    const block = source('scripts/deploy-rebuild.sh');
    const branch = block.slice(block.indexOf('MEDIA_CHECK_STATUS=0'));
    expect(branch).toMatch(/\(\( MEDIA_CHECK_STATUS == 1 \)\)/);
    expect(branch).toMatch(/\(\( MEDIA_CHECK_STATUS != 0 \)\)/);
    expect(branch).toMatch(/could not run/);
    expect(branch).toMatch(/unknown rather than bad/);
  });
});

// ── reclaiming host disk ─────────────────────────────────────────────────────

describe('the deploy leaves reclaim host disk without risking the running release', () => {
  // `docker system prune -af` removes stopped containers first and then every
  // image no container references, so after a deploy that left the stack down it
  // takes the current release's images with it, and a transfer that then fails
  // mid-stream leaves the host with nothing to restart from.
  const LEAVES = ['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'];

  it.each(LEAVES)('%s prunes dangling images and the build cache only', (relPath) => {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    // Each step runs on the host as its own reported step.
    expect(content).toContain('-- journalctl --vacuum-size=1G');
    expect(content).toContain('-- docker image prune -f');
    expect(content).toContain('-- docker builder prune -af');
    const broad = content
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .filter((line) => /docker system prune/.test(line));
    expect(broad, broad.join('\n')).toEqual([]);
  });
});

// ── rewriting the host env file through a temp ───────────────────────────────

describe('the remote halves never promote a grep read error over the live env file', () => {
  // grep exits 1 when it kept no lines, which is a legitimate result for these
  // rewrites, and 2 on a read or write error, which is not. `|| true` swallows
  // both, so an I/O error mid-copy leaves a truncated temp that the following
  // `mv` installs as the host's whole configuration. One site in the code-only
  // half kept the `|| true` form after the other seventeen were corrected, which
  // is why this counts the sites rather than checking a sample.
  const HALVES = [
    'scripts/internal/deploy-code-remote.sh',
    'scripts/internal/deploy-rebuild-remote.sh',
  ];

  it.each(HALVES)('%s guards every grep -v rewrite that writes a file', (relPath) => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').split('\n');
    const rewrites = lines.filter(
      (line) => /^\s*grep -vE? /.test(line) && / > "\$(env_)?tmp"/.test(line),
    );
    expect(rewrites.length, 'the rewrites this guards still exist').toBeGreaterThan(10);
    for (const line of rewrites) {
      expect(line.trim(), `${relPath}: ${line.trim()}`).toMatch(/\|\| \[\[ \$\? -eq 1 \]\]$/);
      expect(line, `${relPath}: ${line.trim()}`).not.toContain('|| true');
    }
  });

  it('both halves carry the same number of them, since they are twins', () => {
    const count = (relPath: string) =>
      fs
        .readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
        .split('\n')
        .filter((line) => /^\s*grep -vE? /.test(line) && / > "\$(env_)?tmp"/.test(line)).length;
    expect(count(HALVES[0])).toBe(count(HALVES[1]));
  });
});

// ── log level from Parameter Store (static-text) ─────────────────────────────

describe('deploy-rebuild-remote.sh log-level sync', () => {
  // The log level decides which lines reach CloudWatch, so the declared value
  // has to be the value that runs. Sourcing it from Parameter Store at deploy
  // time is what makes a change to the declaration take effect, instead of the
  // host keeping whatever a past operator typed into its env file.
  const content = fs.readFileSync(
    path.join(REPO_ROOT, 'scripts/internal/deploy-rebuild-remote.sh'),
    'utf8',
  );

  it('fetches the log level from the environment app parameter, undecrypted', () => {
    expect(content).toMatch(
      /ssm_log_level_param="\/footbag\/\$\{FOOTBAG_ENV_VAL\}\/app\/log_level"/,
    );
    const fetchBlock = content.slice(
      content.indexOf('LOG_LEVEL_VAL=$('),
      content.indexOf('if [[ ! "$LOG_LEVEL_VAL"'),
    );
    expect(fetchBlock).toMatch(/aws ssm get-parameter/);
    expect(fetchBlock).toMatch(/--name "\$ssm_log_level_param"/);
    // A String parameter: asking for decryption of one that is not encrypted is
    // a different request shape and a different IAM requirement.
    expect(fetchBlock).not.toMatch(/--with-decryption/);
  });

  it('refuses a value the runtime would not understand', () => {
    expect(content).toMatch(/\^\(error\|warn\|info\|debug\)\$/);
  });

  it('writes the value into the host env file through the restricted-temp swap', () => {
    const writeBlock = content.slice(
      content.indexOf("grep -v '^LOG_LEVEL=' \"$ENV_PATH\""),
    );
    expect(writeBlock).toMatch(/printf 'LOG_LEVEL=%s\\n' "\$LOG_LEVEL_VAL" >> "\$env_tmp"/);
    expect(writeBlock).toMatch(/mv "\$env_tmp" "\$ENV_PATH"/);
    expect(writeBlock).toMatch(/chmod 600 "\$ENV_PATH"/);
  });

  it('no longer demands a hand-written log level on the host', () => {
    expect(content).not.toMatch(/require_env LOG_LEVEL/);
  });
});

describe('deploy-code-remote.sh log-level sync', () => {
  // The code-only half must carry the same sync: without it, a code-only
  // deploy after an SSM log-level change leaves the host at a stale level,
  // and production's warn floor decides whether the metric filters see
  // anything at all.
  const content = fs.readFileSync(
    path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'),
    'utf8',
  );

  it('fetches the log level from the environment app parameter, undecrypted', () => {
    expect(content).toMatch(
      /ssm_log_level_param="\/footbag\/\$\{FOOTBAG_ENV_VAL\}\/app\/log_level"/,
    );
    const fetchBlock = content.slice(
      content.indexOf('LOG_LEVEL_VAL=$('),
      content.indexOf('if [[ ! "$LOG_LEVEL_VAL"'),
    );
    expect(fetchBlock).toMatch(/aws ssm get-parameter/);
    expect(fetchBlock).toMatch(/--name "\$ssm_log_level_param"/);
    expect(fetchBlock).not.toMatch(/--with-decryption/);
  });

  it('refuses a value the runtime would not understand', () => {
    expect(content).toMatch(/\^\(error\|warn\|info\|debug\)\$/);
  });

  it('writes the value into the host env file through the restricted-temp swap', () => {
    const writeBlock = content.slice(
      content.indexOf("grep -v '^LOG_LEVEL=' \"$ENV_PATH\""),
    );
    expect(writeBlock).toMatch(/printf 'LOG_LEVEL=%s\\n' "\$LOG_LEVEL_VAL" >> "\$env_tmp"/);
    expect(writeBlock).toMatch(/mv "\$env_tmp" "\$ENV_PATH"/);
    expect(writeBlock).toMatch(/chmod 600 "\$ENV_PATH"/);
  });
});

describe('both remote halves verify the container AWS identity', () => {
  // Every defect the first production bring-up surfaced was a guard the code-only
  // path had and the full-refresh path did not. This check must not become the
  // next one: the full-refresh path is the one that runs on a freshly bootstrapped
  // host, which is exactly where the credential files are most likely unreadable.
  const halves = [
    'scripts/internal/deploy-code-remote.sh',
    'scripts/internal/deploy-rebuild-remote.sh',
  ].map((p) => ({
    file: p,
    content: fs.readFileSync(path.join(REPO_ROOT, p), 'utf8'),
  }));

  /**
   * The check, lifted out of the half and run against a stand-in `docker` that
   * answers the container's identity question with `arn`. The slice runs from
   * the expected-role line through the line that reports success.
   */
  function runIdentityCheck(content: string, arn: string): { status: number | null; stdout: string; stderr: string } {
    const start = content.indexOf('_expected_role="footbag-${FOOTBAG_ENV_VAL}-app-runtime"');
    const marker = 'Container AWS identity verified';
    const end = content.indexOf('\n', content.indexOf(marker, start));
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-docker-stub-'));
    fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash\ncat >/dev/null\nprintf '%s' ${JSON.stringify(arn)}\n`);
    fs.chmodSync(path.join(bin, 'docker'), 0o755);
    try {
      // The rebuild half reaches compose through a helper and dumps diagnostics
      // on failure; both are defined ahead of the slice as the half defines them.
      const preamble = [
        'set -euo pipefail',
        'FOOTBAG_ENV_VAL=staging',
        'compose_cmd() { docker compose "$@"; }',
        'dump_diagnostics() { :; }',
      ].join('\n');
      const res = spawnSync('bash', ['-c', `${preamble}\n${content.slice(start, end + 1)}`], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
        ...SPAWN_GUARD,
      });
      return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }

  it.each(halves)('$file asks its own container and refuses a mismatch', ({ content }) => {
    // Defect caught: a stack that boots and answers its readiness check while
    // running as the host provider's own role in a foreign account, reported as
    // a successful deploy. The role is the environment's own, and nothing else passes.
    const foreign = runIdentityCheck(content, 'arn:aws:sts::000000000000:assumed-role/some-provider-instance-role/i-0abc');
    expect(foreign.status).toBe(1);
    expect(foreign.stderr).toMatch(/does not resolve the expected AWS identity/);
    expect(foreign.stderr).toMatch(/Expected an assumed-role session for footbag-staging-app-runtime/);
    const wrongEnv = runIdentityCheck(content, 'arn:aws:sts::000000000000:assumed-role/footbag-production-app-runtime/web');
    expect(wrongEnv.status).toBe(1);
    const none = runIdentityCheck(content, '');
    expect(none.status).toBe(1);
    expect(none.stderr).toMatch(/resolved no identity at all/);
    const own = runIdentityCheck(content, 'arn:aws:sts::000000000000:assumed-role/footbag-staging-app-runtime/web');
    expect(own.status, own.stderr).toBe(0);
    expect(own.stdout).toMatch(/Container AWS identity verified: footbag-staging-app-runtime/);
  });

  it.each(halves)('$file waits with the shared readiness wait and stops a stack that never came up', ({ content }) => {
    // Defect caught: one half keeping a wait of its own, which drifts: polling
    // only web's readiness (a deploy reports live while the worker or the image
    // processor crash-loops), ending before the slowest healthcheck can judge
    // a container, or leaving a failing container restarting without limit.
    // The wait itself is driven in its own suite and the code half's tail in
    // the deploy migrate suite; this pins that both halves use it.
    expect(content).toMatch(/^if ! stack_wait_ready; then$/m);
    expect(content).not.toMatch(/_containers_healthy|_stack_healthy|for \(\( _i = 1; _i <= 45/);
    const failure = content.slice(content.indexOf('if ! stack_wait_ready; then'));
    expect(failure.slice(0, failure.indexOf('\nfi\n'))).toMatch(/stack_stop_failed|stop --timeout 30/);
  });

  it.each(halves)('$file runs the check after the readiness wait', ({ content }) => {
    // Asking a container that is not up yet fails the deploy for the wrong
    // reason, and the half most exposed to that is the one this parity case
    // exists to cover: it runs on a freshly bootstrapped host.
    expect(content.indexOf('if ! stack_wait_ready; then')).toBeGreaterThan(-1);
    expect(content.indexOf('if ! stack_wait_ready; then')).toBeLessThan(
      content.indexOf('_expected_role="footbag-${FOOTBAG_ENV_VAL}-app-runtime"'),
    );
  });

  it.each(halves)('$file is sent behind the readiness library on its stream', ({ file }) => {
    // Defect caught: a half calling the shared wait whose library is not on the
    // stream, so on the host the call is a missing command and the deploy
    // stops, after its restart, saying the stack did not become ready.
    const sender = fs.readFileSync(path.join(REPO_ROOT, 'scripts', file.includes('rebuild') ? 'deploy-rebuild.sh' : 'deploy-code.sh'), 'utf8');
    const stream = sender.split('\n').find((l) => /^\s*cat "\$REMOTE_REPORT_LIB" .*"\$REMOTE_HALF"$/.test(l)) ?? '';
    expect(stream).toMatch(/"\$READINESS_LIB" "\$REMOTE_HALF"$/);
    expect(sender).toMatch(/^READINESS_LIB="\$\{SCRIPT_DIR\}\/lib\/stack-readiness-remote\.sh"$/m);
  });
});

describe('deploy-code-remote.sh container AWS identity verification', () => {
  // The readiness poll proves the app answers, not that it answers as itself.
  // When the containers cannot read the mounted credential files the SDK falls
  // through to instance metadata and runs as the host provider's own role in a
  // foreign account: the stack boots, the deploy reports success, and the first
  // symptom is a permission denial naming an account nobody recognises.
  const content = fs.readFileSync(
    path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'),
    'utf8',
  );
  const block = content.slice(
    content.indexOf('_expected_role="footbag-${FOOTBAG_ENV_VAL}-app-runtime"'),
    content.indexOf('Container AWS identity verified'),
  );

  it('fails the deploy rather than warning', () => {
    expect(block).toMatch(/exit 1/);
  });
});

describe('Stripe webhook-secret sync from Parameter Store (both remote halves)', () => {
  // The webhook signing secrets reach the host env only through the deploy
  // sync, never by hand-paste. A placeholder value clears the env line; a
  // stub-prefixed value on production is refused outright.
  const halves = [
    'scripts/internal/deploy-rebuild-remote.sh',
    'scripts/internal/deploy-code-remote.sh',
  ].map((p) => ({
    file: p,
    content: fs.readFileSync(path.join(REPO_ROOT, p), 'utf8'),
  }));

  it.each(halves)('$file syncs both webhook secrets on production only', ({ content }) => {
    expect(content).toMatch(/sync_stripe_webhook_secret STRIPE_WEBHOOK_SECRET stripe_webhook_secret/);
    expect(content).toMatch(
      /sync_stripe_webhook_secret STRIPE_WEBHOOK_SECRET_PREVIOUS stripe_webhook_secret_previous/,
    );
    // The sync lives inside the production-only derivation block.
    const gate = content.indexOf('if [[ "$FOOTBAG_ENV_VAL" == "production" ]]; then');
    const sync = content.indexOf('sync_stripe_webhook_secret()');
    expect(gate).toBeGreaterThan(-1);
    expect(sync).toBeGreaterThan(gate);
  });

  it.each(halves)('$file refuses a stub-prefixed secret and clears a placeholder', ({ content }) => {
    expect(content).toMatch(/whsec_stub\* \]\]/);
    expect(content).toMatch(/TODO-\* \]\]; then value=""/);
  });

  // A failed Parameter Store read and a placeholder value are different facts.
  // Treating them alike leaves a stale signing secret on a host the same deploy
  // is arming, and reports success. Every other parameter read in these scripts
  // aborts on a failed call; this one must too, while the placeholder keeps its
  // deliberate leave-alone behaviour.
  it.each(halves)('$file aborts on a failed read rather than continuing', ({ content }) => {
    expect(content).toMatch(/if ! value=\$\(/);
    expect(content).toMatch(/ERROR: could not read \$param from Parameter Store/);
    expect(content).not.toMatch(/\) \|\| value=""/);
    // The placeholder branch must not claim to cover an unreadable value.
    expect(content).not.toMatch(/still the placeholder or unreadable/);
  });

  /**
   * Runs the sync function exactly as it appears in a remote half, lifted out of
   * the file and executed against a scratch env file. The host-only commands
   * are shadowed: `aws` answers from one file per parameter (an absent file is
   * a failed read), `chown` is a no-op, and `mktemp` lands in the scratch
   * directory rather than under /srv. Returns the env file afterwards.
   */
  function runSync(file: string, hostEnv: string, params: Record<string, string>) {
    const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const start = content.indexOf('  sync_stripe_webhook_secret() {');
    const end = content.indexOf('\n  }\n', start);
    expect(start, `${file}: sync function not found`).toBeGreaterThan(-1);
    const fn = content.slice(start, end + '\n  }\n'.length);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-webhook-sync-'));
    try {
      const envPath = path.join(dir, 'env');
      fs.writeFileSync(envPath, hostEnv);
      fs.mkdirSync(path.join(dir, 'params'));
      for (const [name, value] of Object.entries(params)) {
        fs.writeFileSync(path.join(dir, 'params', name), `${value}\n`);
      }
      const harness = [
        'set -euo pipefail',
        `ENV_PATH=${JSON.stringify(envPath)}`,
        'FOOTBAG_ENV_VAL=production AWS_PROFILE_VAL=stub AWS_REGION_VAL=us-east-1',
        `PARAM_DIR=${JSON.stringify(path.join(dir, 'params'))}`,
        'aws() { local n=""; while (($#)); do [[ "$1" == --name ]] && n="$2"; shift; done',
        '  local f="$PARAM_DIR/${n##*/}"; [[ -f "$f" ]] || return 255; cat "$f"; }',
        'chown() { :; }',
        `mktemp() { command mktemp ${JSON.stringify(path.join(dir, 'env.tmp.XXXXXX'))}; }`,
        fn,
        'sync_stripe_webhook_secret STRIPE_WEBHOOK_SECRET stripe_webhook_secret',
        'sync_stripe_webhook_secret STRIPE_WEBHOOK_SECRET_PREVIOUS stripe_webhook_secret_previous',
      ].join('\n');
      const res = spawnSync('bash', ['-c', harness], { encoding: 'utf8', ...SPAWN_GUARD });
      return { status: res.status, stdout: res.stdout, stderr: res.stderr, env: fs.readFileSync(envPath, 'utf8') };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const HOST_MID_ROTATION = [
    'FOOTBAG_ENV=production',
    'STRIPE_WEBHOOK_SECRET=whsec_current_in_service',
    'STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_outgoing_secret',
    'SESSION_SECRET=unrelated',
    '',
  ].join('\n');

  it.each(halves)(
    '$file clears a host previous secret once its parameter is back to the placeholder',
    ({ file }) => {
      // Defect caught: a completed rotation whose host push failed or was
      // declined left the outgoing secret on the host for good, because the
      // deploy read the placeholder as "leave the host alone".
      const res = runSync(file, HOST_MID_ROTATION, {
        stripe_webhook_secret: 'whsec_current_in_service',
        stripe_webhook_secret_previous: 'TODO-set-via-cli-after-apply',
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.env).not.toMatch(/^STRIPE_WEBHOOK_SECRET_PREVIOUS=/m);
      expect(res.env).toMatch(/^STRIPE_WEBHOOK_SECRET=whsec_current_in_service$/m);
      expect(res.env).toMatch(/^SESSION_SECRET=unrelated$/m);
      expect(res.stdout + res.stderr).not.toContain('whsec_outgoing_secret');
    },
  );

  it.each(halves)(
    '$file leaves the current secret alone while its parameter is the placeholder',
    ({ file }) => {
      // Defect caught: extending the clear to the current secret would strip an
      // activation-installed signing secret on the next deploy and fail every
      // live delivery.
      const res = runSync(file, HOST_MID_ROTATION, {
        stripe_webhook_secret: 'TODO-set-via-cli-after-apply',
        stripe_webhook_secret_previous: 'whsec_outgoing_secret',
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.env).toMatch(/^STRIPE_WEBHOOK_SECRET=whsec_current_in_service$/m);
      expect(res.env).toMatch(/^STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_outgoing_secret$/m);
    },
  );

  it.each(halves)('$file installs a real previous secret during an open window', ({ file }) => {
    const res = runSync(file, 'FOOTBAG_ENV=production\nSTRIPE_WEBHOOK_SECRET=whsec_old\n', {
      stripe_webhook_secret: 'whsec_new_secret',
      stripe_webhook_secret_previous: 'whsec_old',
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.env).toMatch(/^STRIPE_WEBHOOK_SECRET=whsec_new_secret$/m);
    expect(res.env).toMatch(/^STRIPE_WEBHOOK_SECRET_PREVIOUS=whsec_old$/m);
  });
});

describe('production database-replacement ack threading', () => {
  // The typed confirmation lives in the wrapper; the leaf refuses a production
  // run without the threaded ack, so a direct leaf invocation with piped stdin
  // cannot bypass the confirmation.
  it('the wrapper clears any inherited ack before it asks', () => {
    // Order is the whole property: clearing after the prompt, or not at all,
    // lets an exported value decide that the most destructive operation in the
    // tree needs no person present.
    const lines = fs
      .readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf8')
      .split('\n');
    const unsetAt = lines.findIndex((l) => /^\s*unset FOOTBAG_PROD_DB_REPLACE_ACK$/.test(l));
    const promptAt = lines.findIndex((l) => /Type 'APPLY' to confirm/.test(l));
    const exportAt = lines.findIndex((l) => /^\s*export FOOTBAG_PROD_DB_REPLACE_ACK=1$/.test(l));
    expect(unsetAt).toBeGreaterThan(-1);
    expect(promptAt).toBeGreaterThan(unsetAt);
    expect(exportAt).toBeGreaterThan(promptAt);
    // The code deploy's acknowledgement follows the same order. Defect caught:
    // a value exported in the operator's shell reaches deploy-code.sh and stands
    // in for the typed confirmation of a production release.
    const deployUnsetAt = lines.findIndex((l) => /^\s*unset FOOTBAG_PROD_DEPLOY_ACK$/.test(l));
    const deployExportAt = lines.findIndex((l) => /^\s*export FOOTBAG_PROD_DEPLOY_ACK=1$/.test(l));
    expect(deployUnsetAt).toBeGreaterThan(-1);
    expect(promptAt).toBeGreaterThan(deployUnsetAt);
    expect(deployExportAt).toBeGreaterThan(promptAt);
    // And nothing anywhere still offers the bypass as a recommendation.
    const wrapper = lines.join('\n');
    expect(wrapper).not.toMatch(/skipping interactive confirmation/);
    expect(wrapper).not.toMatch(/to bypass/);
  });

  it('the leaf refuses FOOTBAG_ENV=production without the ack', () => {
    const leaf = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/deploy-rebuild.sh'),
      'utf8',
    );
    expect(leaf).toMatch(
      /"\$FOOTBAG_ENV" == "production" && "\$\{FOOTBAG_PROD_DB_REPLACE_ACK:-\}" != "1"/,
    );
    expect(leaf).toMatch(/production database replacement requires the deploy_to_aws\.sh confirmation/);
  });
});

describe('production deploys type their host password instead of reading a file', () => {
  // Staging reads the sudo password from a file with nobody at the keyboard,
  // which is right: typing one on every staging deploy is friction with no
  // benefit. Production does not, because it holds member data and anyone who
  // can read that file could deploy it. The typed APPLY proves a person is
  // present; it does not prove WHICH person, and this is the difference.
  //
  // The typed path itself cannot be driven from here: it needs stdin, stdout and
  // stderr to all be terminals and this suite has none, which is the same reason
  // the gate above it is pinned statically. So these assert the shape, and the
  // behavioural proof is the refusal cases and a real production deploy.
  const wrapper = () => fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf8');
  const credentialLib = () =>
    fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/operator-credential.sh'), 'utf8');

  it('takes the production password from the shared acquisition, after the confirmation', () => {
    // The silent terminal read, the empty-answer refusal and the retired-file
    // refusal live in the shared acquisition, which its own suite drives at a
    // real terminal. What the wrapper must keep is calling it, and calling it
    // only after the typed APPLY, so a refused confirmation costs no password.
    const lines = wrapper().split('\n');
    const promptAt = lines.findIndex((l) => /Type 'APPLY' to confirm/.test(l));
    const acquireAt = lines.findIndex((l) => /operator_password_acquire footbag-production/.test(l));
    expect(promptAt, 'the confirmation prompt is still there').toBeGreaterThan(-1);
    expect(acquireAt, 'the wrapper takes the password from the shared acquisition').toBeGreaterThan(-1);
    expect(acquireAt, 'it is asked for after the confirmation, not before').toBeGreaterThan(promptAt);
    // -s matters as much as the device: a visible read puts the host password
    // into the scrollback of whatever terminal the deploy ran in.
    expect(credentialLib()).toMatch(/read -rs pass <\/dev\/tty/);
  });

  it('refuses to go on when the shared acquisition refuses, rather than handing onward', () => {
    // An empty answer, no terminal or the retired file still on disk each make
    // the acquisition fail; the wrapper must stop there, not hand an empty
    // value to the orchestrator.
    expect(wrapper()).toMatch(
      /if ! operator_password_acquire footbag-production; then\n\s*cr_error [^\n]*\n[^\n]*\n\s*exit 1\n\s*fi/);
  });

  it('hands the typed password to the orchestrator without an argv or a temp file', () => {
    // printf is a builtin, so nothing reaches any process's argv. Process
    // substitution is a pipe on every bash; a here-string (<<<) is the shorthand
    // this deliberately avoids, because its backing store depends on the version
    // and the payload size — bash before 5.1 wrote every here-document to a temp
    // file, and 5.1 still falls back to one above a threshold. A password is short
    // enough to get a pipe on a current bash, so this pins the construct rather
    // than the outcome: the guarantee should not rest on a version and a length.
    // The variable is unset once the orchestrator returns, so it does not
    // outlive the call.
    const source = wrapper();
    // The media answer the gate may have appended sits between the arguments and
    // the redirect; what this pins is that the password still arrives as the
    // process-substitution stdin and nowhere else.
    expect(source).toMatch(
      /^\s*bash "\$ORCHESTRATOR" "\$@" [^\n]*\\\n\s*< <\(printf '%s\\n' "\$_PROD_SUDO_PASS"\) \|\| _orchestrator_rc=\$\?\n\s*unset _PROD_SUDO_PASS$/m,
    );
    expect(source, 'the password is never exported').not.toMatch(/export _PROD_SUDO_PASS/);
    expect(source, 'no here-string carries the password').not.toMatch(/<<<.*_PROD_SUDO_PASS/);
  });

  it('leaves staging reading its credential file, with the mode check intact', () => {
    const source = wrapper();
    expect(source).toMatch(
      /^\s*bash "\$ORCHESTRATOR" "\$@" [^\n]*\\\n\s*< "\$OPERATOR_CREDENTIAL_FILE"/m);
    // The mode check moved into the shared rule rather than going away; this
    // pins that the deploy still runs it, since a wrong mode is silent and can
    // persist for months.
    expect(source).toMatch(/require_operator_credential "\$DEPLOY_TARGET" staging/);
  });

  it('picks the staging credential file by rule rather than by environment variable', () => {
    // The file follows the account the alias connects as: the shared account by
    // default, the named account for a run wrapped as that person. A file chosen
    // any other way pipes the wrong password, which fails at sudo on the host and
    // reads as a broken account when it is not one.
    const source = wrapper();
    expect(source).not.toMatch(/AWS_OPERATOR_FILE/);
    expect(source).not.toMatch(/HOME.*AWS\/AWS_OPERATOR/);
  });

  it('gives production no file to fall back to at all', () => {
    // Otherwise the gate is one environment variable away from gone, which is
    // the defect the inherited database-replacement ack already had.
    const source = wrapper();
    expect(source).toMatch(/if \(\( PROD_PASSWORD_TYPED == 0 \)\); then/);
    expect(source).toMatch(/Production has none: its host/);
  });
});

describe('deploy-rebuild-remote.sh guard handshake', () => {
  // The destructive remote half must never run without the guard chain the
  // caller prepends into the same shell stream; the production-live guard
  // sets the handshake as its last act.
  it('a direct invocation of the remote half refuses before touching anything', () => {
    const res = spawnSync(
      'bash',
      [path.join(REPO_ROOT, 'scripts/internal/deploy-rebuild-remote.sh')],
      { encoding: 'utf8', env: { ...process.env, PROD_LIVE_GUARD_RAN: '' }, ...SPAWN_GUARD },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('the deploy guards did not run in this shell');
  });
});

describe('arming-switch sync and production adapter derivation (both remote halves)', () => {
  // The arming switches declare whether a real-world side (payments, email)
  // is armed; every deploy makes the declared SSM value the running value,
  // and on production derives the adapters from it (armed -> live,
  // dark -> stub) so the host can never disagree with the declared state.
  // Both deploy halves carry the sync so an arming change rides either mode.
  const halves = [
    'scripts/internal/deploy-rebuild-remote.sh',
    'scripts/internal/deploy-code-remote.sh',
  ].map((p) => ({
    file: p,
    content: fs.readFileSync(path.join(REPO_ROOT, p), 'utf8'),
  }));

  it('fetches both switches from the environment app parameters, undecrypted and required', () => {
    for (const { file, content } of halves) {
      expect(content, file).toMatch(
        /ssm_payments_armed_param="\/footbag\/\$\{FOOTBAG_ENV_VAL\}\/app\/payments_armed"/,
      );
      expect(content, file).toMatch(
        /ssm_email_send_armed_param="\/footbag\/\$\{FOOTBAG_ENV_VAL\}\/app\/email_send_armed"/,
      );
      const paymentsBlock = content.slice(
        content.indexOf('PAYMENTS_ARMED_VAL=$('),
        content.indexOf('if [[ ! "$PAYMENTS_ARMED_VAL"'),
      );
      expect(paymentsBlock, file).toMatch(/aws ssm get-parameter/);
      expect(paymentsBlock, file).not.toMatch(/--with-decryption/);
      // Required-parameter shape: a fetch failure is a hard error pointing at
      // terraform apply, never a silent skip.
      expect(paymentsBlock, file).toMatch(/exit 1/);
    }
  });

  it('refuses a switch value the runtime would not understand', () => {
    for (const { file, content } of halves) {
      const matches = content.match(/\^\(armed\|dark\)\$/g) ?? [];
      expect(matches.length, file).toBeGreaterThanOrEqual(2);
    }
  });

  it('writes both switches into the host env file through the restricted-temp swap', () => {
    for (const { file, content } of halves) {
      expect(content, file).toMatch(/printf 'PAYMENTS_ARMED=%s\\n' "\$PAYMENTS_ARMED_VAL" >> "\$env_tmp"/);
      expect(content, file).toMatch(/printf 'EMAIL_SEND_ARMED=%s\\n' "\$EMAIL_SEND_ARMED_VAL" >> "\$env_tmp"/);
    }
  });

  it('derives the production adapters from the switches, production only', () => {
    for (const { file, content } of halves) {
      const deriveBlock = content.slice(
        content.indexOf('SES_ADAPTER_DERIVED='),
        content.indexOf('printf \'PAYMENT_ADAPTER=%s\\n\' "$PAYMENT_ADAPTER_DERIVED"'),
      );
      expect(deriveBlock.length, file).toBeGreaterThan(0);
      const gate = content.slice(0, content.indexOf('SES_ADAPTER_DERIVED='));
      expect(gate, file).toMatch(/FOOTBAG_ENV_VAL" == "production"/);
      expect(content, file).toMatch(/\[\[ "\$EMAIL_SEND_ARMED_VAL" == "armed" \]\] && SES_ADAPTER_DERIVED='live'/);
      expect(content, file).toMatch(/\[\[ "\$PAYMENTS_ARMED_VAL" == "armed" \]\] && PAYMENT_ADAPTER_DERIVED='live'/);
    }
  });

  it('seeds a host-unique stub webhook secret on a dark production payment side', () => {
    for (const { file, content } of halves) {
      const darkSeed = content.slice(content.indexOf("PAYMENT_ADAPTER_DERIVED\" == \"stub\""));
      expect(darkSeed, file).toMatch(/STRIPE_WEBHOOK_SECRET_STUB=whsec_stub_/);
      expect(darkSeed, file).toMatch(/openssl rand -hex 24/);
    }
  });

  it('reconciles the below-production payment adapter rather than seeding it once', () => {
    // Below production the value has exactly one correct setting: the application
    // refuses the live payment SDK there, so the stub is the only bootable value.
    // Seeding it only when absent would leave whoever last edited the host owning
    // it from then on, and a hand-set `live` would survive every later deploy
    // while being unbootable. The SES adapter immediately above it in both halves already
    // force-reconciles for the same reason, so this is the seed-versus-owner
    // mismatch inside a single block rather than a disagreement between scripts.
    for (const { file, content } of halves) {
      const block = content.slice(
        content.indexOf('FOOTBAG_ENV_VAL" != "production"'),
        content.indexOf('STRIPE_WEBHOOK_SECRET_STUB'),
      );
      expect(block.length, file).toBeGreaterThan(0);
      expect(block, file).toMatch(/grep -v '\^PAYMENT_ADAPTER=' "\$ENV_PATH"/);
      expect(block, file).not.toMatch(/if ! grep -q '\^PAYMENT_ADAPTER='/);
      // And this block's wording does not promise to preserve what it overwrites.
      // Scoped to the block: the stub webhook secret below it genuinely is kept
      // when already set, because regenerating one would reject deliveries that
      // are already configured against the old value.
      expect(block, file).not.toMatch(/preserved if already set/);
    }
  });
});

// ── script 20 graceful skip ───────────────────────────────────────────────────

describe('legacy_data script 20 graceful skip', () => {
  it('exits 0 with skip message when scraped CSV is absent', () => {
    const r = run('python3', [
      'freestyle/loaders/20_link_footbag_org_sources.py',
      '--scraped-csv',
      '/tmp/definitely-does-not-exist-scraped.csv',
      '--db',
      '/tmp/never-touched.db',
    ]);
    expect(r.status).toBe(0);
    const combined = (r.stderr ?? '') + (r.stdout ?? '');
    expect(combined).toMatch(/skip:/);
  });
});

describe('a production rebuild always carries its media, and only ever adds to the bucket', () => {
  // The rebuilt database names media by storage key, so the two are one artifact.
  // A choice to ship one without the other is a choice to break pictures.
  const wrapperSrc = fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf-8');
  const gate = wrapperSrc.slice(wrapperSrc.indexOf('# Media travels with the database'));
  const block = gate.slice(0, gate.indexOf("Type 'APPLY'"));

  it('selects the additive upload for a rebuild without asking, before the typed word', () => {
    // Defect caught: the operator is offered a way to ship the database without
    // its media, or the upload falls back to the deleting sync. Pinned as the
    // whole condition through to the assignment, so a disabled branch fails.
    expect(block).toMatch(/\n  if \(\( PROD_DB_TOUCHING == 1 \)\); then\n    PROD_MEDIA_ARGS=\(-W\)\n/);
    expect(wrapperSrc).toMatch(/if \(\( DB_REBUILD_INVOLVED == 1 \)\); then\n\s*PROD_DB_TOUCHING=1/);
    expect(wrapperSrc.match(/PROD_MEDIA_ARGS=\([^)]+\)/g)).toEqual(['PROD_MEDIA_ARGS=(-W)']);
    expect(block).not.toMatch(/\bread\b/);
  });

  it('adds no second password and no second confirmation phrase', () => {
    expect(wrapperSrc.match(/Type 'APPLY' to confirm/g) ?? []).toHaveLength(1);
    // The password prompt lives in the shared acquisition, which the wrapper
    // calls once; the library holds exactly one such prompt and the wrapper none
    // of its own.
    expect(wrapperSrc.match(/^[^#\n]*operator_password_acquire /gm) ?? []).toHaveLength(1);
    expect(wrapperSrc.match(/Host sudo password for/g) ?? []).toHaveLength(0);
    const credentialSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/lib/operator-credential.sh'), 'utf-8');
    expect(credentialSrc.match(/Host sudo password for/g) ?? []).toHaveLength(1);
  });

  it('refuses --no-media on production, at the entry point and for a direct call', () => {
    // Defect caught: a flag still ships a production database without its media.
    const tmpRoot = scaffoldWrapperRoot();
    try {
      const r = run('bash', ['deploy_to_aws.sh', '--all-data', '--no-media', '--target', 'production'], { cwd: tmpRoot });
      const said = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, said).toBe(2);
      expect(said).toMatch(/--no-media is not available on production/);
      expect(said).not.toMatch(/Type 'APPLY'/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    const direct = (flag: string, target: string) => {
      const r = run('bash', ['scripts/deploy-to-aws.sh', '--all-data', flag, '-ny'], {
        input: 'fake-pw\n', env: { DEPLOY_TARGET: target },
      });
      return { status: r.status, said: (r.stderr ?? '') + (r.stdout ?? '') };
    };
    const refused = direct('--no-media', 'footbag-production');
    expect(refused.status, refused.said).toBe(2);
    expect(refused.said).toMatch(/--no-media is not available on production/);
    // Staging keeps the opt-out, and production's own rebuild still runs.
    const staging = direct('--no-media', 'footbag-staging');
    expect(staging.status, staging.said).toBe(0);
    const production = direct('-W', 'footbag-production');
    expect(production.status, production.said).toBe(0);
    expect(production.said).toMatch(/sync media:\s+yes/);
  });

  it('appends the flag to the handoff rather than replacing what was typed', () => {
    const handoff = wrapperSrc.slice(wrapperSrc.indexOf('if (( PROD_PASSWORD_TYPED == 1 )); then'));
    expect(handoff).toMatch(
      /^\s*bash "\$ORCHESTRATOR" "\$@" "\$\{PROD_MEDIA_ARGS\[@\]\+"\$\{PROD_MEDIA_ARGS\[@\]\}"\}"/m);
    // And the array is declared outside the gate, so a staging run's handoff is
    // safe under `set -u` where the gate never fires.
    expect(wrapperSrc.indexOf('PROD_MEDIA_ARGS=()'))
      .toBeLessThan(wrapperSrc.indexOf('# Production hard-confirm gate'));
  });
});

describe('schema-drift guards can actually fire, and gate only what they should', () => {
  const wrapperSrc = fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf-8');

  it('the local drift check gates only the mode that ships a database it did not build', () => {
    // --from-csv, --db-only and --all-data all drop the file and
    // reapply schema.sql, so drift in the current file is what they are about to
    // fix. Gating them refused a deploy for not having done the thing it was
    // about to do, and sent the operator to run the rebuild by hand first.
    const gate = wrapperSrc.slice(wrapperSrc.indexOf('# Schema-drift preflight'));
    const condition = gate.slice(0, gate.indexOf('then'));
    expect(condition).toMatch(/MODE_REUSE == 1/);
    expect(condition).not.toMatch(/DB_REBUILD_INVOLVED/);
  });

  it('the local drift remedy never sends a maintainer to the CI-only loader', () => {
    // reset-local-db.sh is forbidden on a workstation holding the real
    // legacy_data tree; recommending it there is worse than not warning at all.
    const gate = wrapperSrc.slice(wrapperSrc.indexOf('database/footbag.db schema is out of sync'));
    const branch = gate.slice(0, gate.indexOf('exit 1'));
    expect(branch).not.toMatch(/reset-local-db\.sh/);
    expect(branch).toMatch(/deploy_to_aws\.sh --from-csv/);
    // The local rebuild goes through the entry point; the orchestrator it calls
    // refuses a direct run.
    expect(branch).toMatch(/\.\/run_dev\.sh --from-csv/);
    expect(branch).not.toMatch(/deploy-local-data\.sh/);
  });

  it('the host drift check reads the database through the container, not the host', () => {
    // /srv/footbag/env is root:root 0600 and the database is 0600 owned by
    // another account, so the previous plain-ssh read exited before reading
    // anything and the check reported "could not read" on every deploy. A guard
    // that cannot fire is worse than none: its silence reads as agreement.
    const check = wrapperSrc.slice(wrapperSrc.indexOf('# Code-only schema-sync'));
    const block = check.slice(0, check.indexOf('_expected_fp'));
    expect(block).not.toMatch(/grep -E "\^FOOTBAG_DB_PATH=" \/srv\/footbag\/env/);
    expect(check).toMatch(/docker exec -i "\$c" node/);
    expect(check).toMatch(/host-db-fingerprint\.js/);
  });

  it('the fingerprint body exists and reports failures rather than an empty result', () => {
    // An empty fingerprint compared against a real one reads as total drift; an
    // empty one on both sides would read as agreement. Neither may happen
    // silently, so every failure path exits non-zero with a reason.
    const js = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/internal/host-db-fingerprint.js'),
      'utf-8',
    );
    expect(js).toMatch(/FOOTBAG_DB_PATH is not set/);
    expect(js).toMatch(/better-sqlite3 unavailable/);
    expect(js).toMatch(/reported no tables/);
    expect(js).toMatch(/process\.exit\(9\)/);
    // Tables and columns only: indexes and triggers cannot cause the
    // missing-column crash this guards against.
    expect(js).toMatch(/m\.type = 'table'/);
  });
});

describe('the local image build satisfies every hard-required compose variable', () => {
  // `docker compose build` interpolates the whole file before it builds, so a
  // variable the base compose declares with ${VAR:?} aborts the build when
  // unset, even though none of these is ever baked into an image. Both deploy
  // halves build with the base compose only and must therefore supply every one
  // of them as a throwaway.
  //
  // This is not hypothetical: the halves supplied one of the two and missed the
  // other, so a deploy from a shell without that value in its environment failed
  // at the build step with a message about a runtime secret, which reads as a
  // misconfigured workstation rather than a missing placeholder.
  const read = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf-8');

  const required = [
    ...new Set(
      [...read('docker/docker-compose.yml').matchAll(/\$\{([A-Z_]+):\?/g)].map((m) => m[1]),
    ),
  ].sort();

  it('finds the hard-required set in the base compose', () => {
    expect(required.length, 'no ${VAR:?} found; the extractor has drifted').toBeGreaterThan(0);
  });

  it.each([
    'scripts/deploy-code.sh',
    'scripts/deploy-rebuild.sh',
  ])('%s supplies every one of them to the build', (file) => {
    const source = read(file);
    const buildAt = source.indexOf('docker compose \\');
    expect(buildAt, `${file} has no compose build invocation`).toBeGreaterThan(-1);
    // The assignments sit immediately before the command on the same statement.
    const preamble = source.slice(Math.max(0, buildAt - 600), buildAt);
    required.forEach((name) => {
      expect(preamble, `${file} does not set ${name} for the local build`).toContain(`${name}=`);
    });
  });
});

describe('both deploy halves sync the same Parameter Store set', () => {
  // The two halves are edited independently and had already drifted more than
  // once: the captcha reconcile existed only in the code half, the media bucket
  // only in the rebuild half, and the mail configuration-set sync only in the
  // code half. Nothing failed in any of those cases — a host simply came up
  // missing a value depending on which deploy stood it up. This pins the set of
  // parameters each half reads so the next divergence is a red test rather than
  // a host that behaves differently from its twin.
  const read = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf-8');

  function syncedParameters(file: string): string[] {
    const matches = read(file).matchAll(/\/footbag\/\$\{FOOTBAG_ENV_VAL\}\/([^"']+)/g);
    return [...new Set([...matches].map((m) => m[1]))].sort();
  }

  it('reads an identical list of parameter paths', () => {
    const code = syncedParameters('scripts/internal/deploy-code-remote.sh');
    const rebuild = syncedParameters('scripts/internal/deploy-rebuild-remote.sh');
    expect(code.length, 'the code half syncs no parameters at all').toBeGreaterThan(0);
    expect(rebuild).toEqual(code);
  });

  it('covers both link-protection switches', () => {
    const code = syncedParameters('scripts/internal/deploy-code-remote.sh');
    expect(code).toContain('app/url_screening_armed');
    expect(code).toContain('app/reachability_armed');
  });

  // The Terraform-published identifiers are no longer synced by a loop in each
  // half: both call the catalogue's one sync, with the same arguments, which the
  // host-values suite pins by driving it and by holding the catalogue to both
  // Terraform trees.
  it('both halves sync the published identifiers through the one catalogue call', () => {
    const call = 'host_values_sync_params "$ENV_PATH" "$FOOTBAG_ENV_VAL" "$AWS_PROFILE_VAL" "$AWS_REGION_VAL"';
    expect(read('scripts/internal/deploy-code-remote.sh')).toContain(call);
    expect(read('scripts/internal/deploy-rebuild-remote.sh')).toContain(call);
  });

  // The parameter list above is what each half READS. This is what each half
  // WRITES, which is the half of the claim that was unprotected: the
  // deploy-time ownership decision states that both halves carry the same set
  // of syncs and reconciliations "pinned by a test rather than by review", and
  // no test compared the env keys. A key added to one half and forgotten in the
  // other produces a host whose configuration depends on which deploy stood it
  // up, and nothing fails at the time.
  function writtenEnvKeys(file: string): string[] {
    const body = read(file);
    const keys = new Set<string>();
    // Two mechanisms write a key: a rewrite that filters the old line out, and
    // an append that emits the new one. Both are collected, because a key that
    // is only ever appended still belongs to the set.
    for (const m of body.matchAll(/grep -v\s+["']\^([A-Z_]{3,})=/g)) keys.add(m[1]);
    for (const m of body.matchAll(/(?:printf|echo)\s+["']\^?([A-Z_]{3,})=/g)) keys.add(m[1]);
    return [...keys].sort();
  }

  it('writes an identical set of host env keys', () => {
    const code = writtenEnvKeys('scripts/internal/deploy-code-remote.sh');
    const rebuild = writtenEnvKeys('scripts/internal/deploy-rebuild-remote.sh');
    expect(code.length, 'the code half writes no env keys at all').toBeGreaterThan(0);
    expect(rebuild, 'the two deploy halves write different host env keys').toEqual(code);
  });

});

describe('both deploy paths start from an empty upload directory', () => {
  // Both paths rsync into the same directory on the host, and an rsync is
  // incremental: it compares against whatever is already there. A path that
  // uploaded into a directory the previous deploy left behind would ship a tree
  // that is part this release and part the last one, and the mismatch surfaces
  // far downstream as a host preflight refusing for a file it believes it sent.
  // Both currently clear first. This pins that, and pins the ordering, because
  // a clear placed after the upload is worse than none at all.
  const read = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf-8');

  it.each(['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'])(
    '%s clears the upload directory before its rsync',
    (file) => {
      const source = read(file);
      // The two spell the destination differently (a literal path, and the
      // REMOTE_RELEASE_DIR variable holding the same path), so match the clear
      // itself rather than either spelling.
      const wipeAt = source.search(/rm -rf (~\/footbag-release|['"]?\$REMOTE_RELEASE_DIR)/);
      const rsyncAt = source.indexOf('rsync -av --delete');
      expect(wipeAt, `${file} never clears the upload directory`).toBeGreaterThan(-1);
      expect(rsyncAt, `${file} has no upload rsync`).toBeGreaterThan(-1);
      expect(wipeAt, `${file} clears the directory after uploading into it`).toBeLessThan(rsyncAt);
    },
  );

  // The upload deliberately carries almost none of scripts/, because operator
  // tooling has no business on a host. Three scripts are exceptions, and each is
  // invoked there by name: the backup script two systemd units call, the cutover
  // marker the cutover runbook runs on the host as root instead of handing an
  // operator the two writes to type, and the pre-cutover snapshot the rollback
  // artifact comes from. A script that never ships turns the step that calls it
  // into an instruction naming a path that is not there — which is exactly what
  // happened to the snapshot: its remote half errors "It ships with the deploy"
  // and no deploy shipped it, so the cutover's own snapshot step failed on every
  // host. Asserted against both halves, because pinning the list in one of a
  // pair is how the rebuild half's list drifted unnoticed in the first place.
  // The service unit's start check is one of them: the promote step syncs with
  // --delete, so a deploy that did not ship it would leave a unit whose
  // ExecStartPre names a missing script, and the site would not start.
  it.each(['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'])(
    '%s ships the scripts that run on the host',
    (file) => {
      const source = read(file);
      expect(source).toContain("--include='/scripts/backup-db.sh'");
      expect(source).toContain("--include='/scripts/cutover-marker.sh'");
      expect(source).toContain("--include='/scripts/take-pre-cutover-snapshot.sh'");
      expect(source).toContain("--include='/scripts/assert-no-erasure-replay-pending.sh'");
      // The container monitor's timer runs it every minute, and it sources the
      // report library, so a host missing any of these runs a monitor that
      // fails every minute and watches nothing.
      // The crash-loop breaker runs in the monitor's unit and before every start
      // of the main unit, so a host missing it cannot start the site.
      // The burst monitor's timer runs it every five minutes and it sources the
      // same report library; a host missing it publishes no burst reading, so
      // the burst-capacity alarm watches nothing.
      for (const f of ['container-monitor.sh', 'crash-loop-breaker.sh', 'burst-monitor.sh', 'lib/closing-report.sh', 'lib/closing-report-remote.sh', 'lib/verdict-banner.sh']) {
        expect(source, f).toContain(`--include='/scripts/${f}'`);
      }
      expect(source).toContain("--include='/scripts/lib/'");
    },
  );

  // Defect caught: a service unit installed on the host whose script the deploy
  // never uploads. Its timer reads active while every run fails with no such
  // file, so the job it schedules silently never happens.
  it.each(['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'])(
    '%s ships every script a host unit runs',
    (file) => {
      const source = read(file);
      const unitDir = path.join(REPO_ROOT, 'ops/systemd');
      const run: string[] = [];
      for (const unit of fs.readdirSync(unitDir)) {
        const text = fs.readFileSync(path.join(unitDir, unit), 'utf-8');
        for (const line of text.split('\n').filter((l) => l.startsWith('Exec'))) {
          for (const [script] of line.matchAll(/\bscripts\/[\w./-]+\.sh\b/g)) run.push(`${unit}: ${script}`);
        }
      }
      // The main unit's own scripts prove the reading above finds anything.
      expect(run).toContain('footbag.service: scripts/backup-db.sh');
      const unshipped = run.filter((entry) => !source.includes(`--include='/${entry.split(': ')[1]}'`));
      expect(unshipped).toEqual([]);
    },
  );

  // Defect caught: a deploy that ships the monitor's units but never installs or
  // enables them, leaving every host unwatched until someone runs a separate
  // install step nobody is reminded of.
  it.each(['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'])(
    '%s installs and enables the container monitor with the stack',
    (file) => {
      const source = read(file);
      expect(source).toContain('cp "$LIVE_DIR/ops/systemd/footbag-container-monitor.service" /etc/systemd/system/');
      expect(source).toContain('cp "$LIVE_DIR/ops/systemd/footbag-container-monitor.timer" /etc/systemd/system/');
      const copied = source.indexOf('footbag-container-monitor.timer" /etc/systemd/system/');
      const reload = source.indexOf('systemctl daemon-reload', copied);
      const enabled = source.indexOf('systemctl enable --now footbag-container-monitor.timer');
      expect(reload).toBeGreaterThan(copied);
      expect(enabled).toBeGreaterThan(reload);
    },
  );

  // Defect caught: a deploy that ships the burst monitor but never installs or
  // enables its timer, so no burst reading reaches CloudWatch and the gate that
  // arms the burst-capacity alarm can never pass.
  it.each(['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'])(
    '%s installs and enables the burst monitor with the stack',
    (file) => {
      const source = read(file);
      expect(source).toContain('footbag-burst-monitor.service');
      expect(source).toContain('cp "$LIVE_DIR/ops/systemd/footbag-burst-monitor.service" /etc/systemd/system/');
      expect(source).toContain('cp "$LIVE_DIR/ops/systemd/footbag-burst-monitor.timer" /etc/systemd/system/');
      const copied = source.indexOf('footbag-burst-monitor.timer" /etc/systemd/system/');
      const reload = source.indexOf('systemctl daemon-reload', copied);
      const enabled = source.indexOf('systemctl enable --now footbag-burst-monitor.timer');
      expect(copied).toBeGreaterThan(-1);
      expect(reload).toBeGreaterThan(copied);
      expect(enabled).toBeGreaterThan(reload);
    },
  );

  // Defect caught: a host left with no backups because enabling the timer was a
  // separate step nobody ran; a first backup that failed reported as a good
  // deploy; or backups started on a first install before the restore.
  describe.each(['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'])(
    '%s backup timer',
    (file) => {
      const runBackupBlock = (opts: { enabled: boolean; bucket: boolean; result?: string; firstInstall?: boolean }) => {
        const source = read(file);
        const start = source.indexOf('# The backup timer is restarted when it is enabled');
        expect(start).toBeGreaterThan(-1);
        const block = source.slice(start, source.indexOf('\n\n', start));
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-backup-enable-'));
        try {
          const log = path.join(dir, 'calls.log');
          const env = path.join(dir, 'env');
          fs.writeFileSync(env, opts.bucket ? 'FOOTBAG_ENV=staging\nBACKUP_S3_BUCKET=footbag-staging-snapshots\n' : 'FOOTBAG_ENV=staging\n');
          fs.writeFileSync(path.join(dir, 'systemctl'), [
            '#!/usr/bin/env bash',
            `echo "systemctl $*" >> ${JSON.stringify(log)}`,
            `[[ "$1" == is-enabled ]] && exit ${opts.enabled ? 0 : 1}`,
            `[[ "$1" == show ]] && echo ${JSON.stringify(opts.result ?? 'success')}`,
            'exit 0',
          ].join('\n'));
          fs.chmodSync(path.join(dir, 'systemctl'), 0o755);
          const reportLib = path.join(REPO_ROOT, 'scripts/lib/closing-report-remote.sh');
          const r = spawnSync('bash', ['-c', `set -euo pipefail\nsource ${JSON.stringify(reportLib)}\nENV_PATH=${JSON.stringify(env)}\nFIRST_INSTALL=${opts.firstInstall ? 1 : 0}\n${block}\necho BLOCK-DONE`], {
            encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD,
          });
          return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      };

      // Defect caught: a deploy that replaced the backup script reporting done
      // while the replacement cannot back up, so the gap shows only when the
      // staleness alarm fires.
      it('restarts a timer already enabled and proves one backup with what it installed', () => {
        const r = runBackupBlock({ enabled: true, bucket: true });
        expect(r.status, r.stderr).toBe(0);
        expect(r.calls).toMatch(/systemctl restart footbag-backup\.timer/);
        expect(r.calls).toMatch(/systemctl start footbag-backup\.service/);
        expect(r.calls).not.toMatch(/enable --now/);
        expect(r.stderr).not.toMatch(/ ERROR | WARN /);
      });

      it('reports a failed backup after the deploy as an error', () => {
        const r = runBackupBlock({ enabled: true, bucket: true, result: 'exit-code' });
        expect(r.stderr).toMatch(/ ERROR the backup after this deploy ended 'exit-code'/);
      });

      it('enables the timer and proves a first backup once the bucket is configured', () => {
        const r = runBackupBlock({ enabled: false, bucket: true });
        expect(r.status, r.stderr).toBe(0);
        expect(r.calls).toMatch(/systemctl enable --now footbag-backup\.timer/);
        expect(r.calls).toMatch(/systemctl start footbag-backup\.service/);
        expect(r.stderr).not.toMatch(/ ERROR | WARN /);
      });

      it('reports a failed first backup as an error', () => {
        const r = runBackupBlock({ enabled: false, bucket: true, result: 'exit-code' });
        expect(r.stderr).toMatch(/ ERROR the first backup ended 'exit-code'/);
      });

      it('warns, enabling nothing, while the host has no snapshots bucket', () => {
        const r = runBackupBlock({ enabled: false, bucket: false });
        expect(r.stderr).toMatch(/ WARN the backup timer is not enabled: BACKUP_S3_BUCKET is not set/);
        expect(r.calls).not.toMatch(/enable --now/);
      });

      it('leaves backups off on a first install, before the restore', () => {
        const r = runBackupBlock({ enabled: false, bucket: true, firstInstall: true });
        expect(r.calls).not.toMatch(/enable --now|start footbag-backup/);
        expect(r.stderr).not.toMatch(/ WARN /);
      });
    },
  );

  // Defect caught: the compressed swap device left in use after a deploy wrote
  // its suppression, with nothing telling the operator a reboot is still owed;
  // or a bootstrap's deploy warning about what the bootstrap's own reboot step
  // then removes, so a clean bootstrap reports a warning it has already fixed.
  it.each(['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'])(
    '%s warns while the compressed swap device is still in use, and only then',
    (file) => {
      const source = read(file);
      const start = source.indexOf('# The suppression waits for a boot');
      expect(start).toBeGreaterThan(-1);
      const block = source.slice(start, source.indexOf('\nfi\n', start) + 4);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-zram-'));
      try {
        const swaps = path.join(dir, 'swaps');
        const reportLib = path.join(REPO_ROOT, 'scripts/lib/closing-report-remote.sh');
        const run = (contents: string, env: string, rebootFollows = '0') => {
          fs.writeFileSync(swaps, contents);
          const r = spawnSync('bash', ['-c', `set -euo pipefail\nsource ${JSON.stringify(reportLib)}\nFOOTBAG_ENV=${env}\nREBOOT_FOLLOWS=${rebootFollows}\n${block.replace('/proc/swaps', swaps)}`], {
            encoding: 'utf8', ...SPAWN_GUARD,
          });
          return { stderr: r.stderr ?? '', stdout: r.stdout ?? '' };
        };
        const header = 'Filename\tType\tSize\tUsed\tPriority\n';
        const inUse = `${header}/dev/zram0 partition 1000 0 100\n/swapfile file 2000 0 -2\n`;
        expect(run(inUse, 'staging').stderr).toMatch(/ WARN the compressed in-RAM swap device is still in use/);
        expect(run(`${header}/swapfile file 2000 0 -2\n`, 'staging').stderr).not.toMatch(/ WARN /);
        expect(run(`${header}/dev/zram0 partition 1000 0 100\n`, 'production').stderr).not.toMatch(/ WARN /);
        const inBootstrap = run(inUse, 'staging', '1');
        expect(inBootstrap.stderr).not.toMatch(/ WARN /);
        expect(inBootstrap.stdout).toMatch(/still in use: the bootstrap's reboot step, which follows, removes it/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // Defect caught: the agent re-apply drifting between the two halves, so a
  // host deployed one way picks up a pin bump and a host deployed the other way
  // silently keeps the old agent. The code half's block is driven end to end in
  // the deploy migrate suite.
  it('both halves carry the same CloudWatch agent re-apply, and both deploys ship its installer', () => {
    const block = (file: string) => {
      const source = read(file);
      const start = source.indexOf('# The CloudWatch agent is re-applied from this release');
      const end = source.indexOf('# One container reading now', start);
      expect(start, file).toBeGreaterThan(-1);
      return source.slice(start, end);
    };
    expect(block('scripts/internal/deploy-rebuild-remote.sh')).toBe(block('scripts/internal/deploy-code-remote.sh'));
    for (const file of ['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh']) {
      expect(read(file), file).toContain("--include='/scripts/internal/install-cwagent-remote.sh'");
    }
  });
});

describe('the removed one-shot seeds stay removed', () => {
  // Each of these was a seed that fired only when its line was absent, which
  // made the value owned by whoever last edited the host from then on. They were
  // replaced by two real owners: the committed per-environment host config for
  // the constants, and derivation from an arming switch for the two protective
  // selectors. Re-adding one would restore dual ownership silently — the seed
  // and the new owner would both write, in an order nobody declared, and nothing
  // would fail. Only this test would.
  const read = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf-8');
  const HALVES = ['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'];
  const RETIRED = [
    'MEDIA_STORAGE_ADAPTER',
    'MEDIA_STORAGE_S3_BUCKET',
    'SECRETS_ADAPTER',
    'SAFE_BROWSING_ADAPTER',
    'HTTP_REACHABILITY_ADAPTER',
    'CAPTCHA_ADAPTER',
  ];

  it.each(HALVES)('%s seeds none of them on absence', (file) => {
    const source = read(file);
    RETIRED.forEach((name) => {
      // The seed shape is an absence test guarding a write. Deriving a value and
      // writing it unconditionally is fine and is what replaced these.
      const seedShape = new RegExp(`if ! grep -q ['"]\\^${name}=`);
      expect(source, `${file} re-introduced a one-shot seed for ${name}`).not.toMatch(seedShape);
    });
  });

  it.each(HALVES)('%s still writes the two derived selectors unconditionally', (file) => {
    const source = read(file);
    expect(source).toMatch(/printf 'SAFE_BROWSING_ADAPTER=%s\\n' "\$SAFE_BROWSING_ADAPTER_DERIVED"/);
    expect(source).toMatch(
      /printf 'HTTP_REACHABILITY_ADAPTER=%s\\n' "\$HTTP_REACHABILITY_ADAPTER_DERIVED"/,
    );
  });

  it.each(HALVES)('%s derives them outside any production-only gate', (file) => {
    // Payments and mail derive on production alone, because below it the stub
    // mandates apply whatever the switch says. These two decide in every
    // deployed environment, so a production gate around them would leave staging
    // holding whatever it happened to hold.
    const source = read(file);
    const deriveAt = source.indexOf('SAFE_BROWSING_ADAPTER_DERIVED=');
    expect(deriveAt).toBeGreaterThan(-1);
    const before = source.slice(0, deriveAt);
    const lastProdGate = before.lastIndexOf('FOOTBAG_ENV_VAL" == "production"');
    if (lastProdGate > -1) {
      // A production gate exists earlier in the file; it must have closed before
      // the derivation, otherwise the derivation sits inside it.
      expect(before.slice(lastProdGate)).toMatch(/^fi$/m);
    }
  });
});

describe('container-sizing allowlists agree across both deploys and the verifier', () => {
  // Three lists decide which committed sizing values reach a host, and they had
  // drifted: the rebuild deploy accepted eight keys where the code deploy
  // accepted eleven. A host stood up by a rebuild therefore never received
  // VIDEO_MAX_HEIGHT and encoded at full source height on an instance sized for
  // 720p, and the verifier checked the same eight and could not see it. Nothing
  // errored in any of the three.
  const readFile = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf-8');

  const EXPECTED = [
    'NGINX_MEMORY_LIMIT',
    'WEB_MEMORY_LIMIT',
    'WORKER_MEMORY_LIMIT',
    'IMAGE_MEMORY_LIMIT',
    'IMAGE_MAX_CONCURRENT',
    'VIDEO_X264_PRESET',
    'VIDEO_X264_THREADS',
    'VIDEO_X264_RC_LOOKAHEAD',
    'VIDEO_MAX_HEIGHT',
    'FFMPEG_TIMEOUT_SECONDS',
    'VIDEO_TRANSCODE_TIMEOUT_MS',
    'VIDEO_MIN_HOST_AVAILABLE_MB',
    'MEDIA_STORAGE_ADAPTER',
    'SECRETS_ADAPTER',
    'JWT_SIGNER',
    'CAPTCHA_ADAPTER',
    'TURNSTILE_SITE_KEY',
    'TRUST_PROXY',
    'FOOTBAG_DB_DIR',
    'FOOTBAG_DB_PATH',
    'AWS_REGION',
    'AWS_PROFILE',
  ];

  function allowlistRegex(file: string): string {
    const line = readFile(file)
      .split('\n')
      .find((l) => l.includes("local key_re='"));
    expect(line, `${file} has no key_re allowlist`).toBeDefined();
    return line as string;
  }

  it('both deploy halves seed exactly the same key set', () => {
    expect(allowlistRegex('scripts/internal/deploy-rebuild-remote.sh').trim()).toBe(
      allowlistRegex('scripts/internal/deploy-code-remote.sh').trim(),
    );
  });

  it('the deploy allowlist names every key the committed env files can set', () => {
    const re = allowlistRegex('scripts/internal/deploy-code-remote.sh');
    EXPECTED.forEach((key) => {
      // The memory limits and x264 knobs are matched by grouped alternations,
      // so check the distinctive part of each name.
      const needle = key.replace(/^(NGINX|WEB|WORKER|IMAGE)_MEMORY_LIMIT$/, '_MEMORY_LIMIT')
        .replace(/^VIDEO_X264_(.+)$/, '$1');
      expect(re, `${key} missing from the deploy allowlist`).toContain(needle);
    });
  });

  // The committed file carries two kinds of value, checked by the verifier in
  // two different ways: sizing keys go through its sizing array, while the
  // adapter selectors get their own assertions because each has one correct
  // value rather than a shape.
  const SELECTOR_KEYS = [
    'MEDIA_STORAGE_ADAPTER',
    'SECRETS_ADAPTER',
    'JWT_SIGNER',
    'CAPTCHA_ADAPTER',
    // The public captcha site key is not a selector, but it is checked the same
    // way and for the same reason: one correct value per environment rather
    // than a shape, and a production host that lacks it does not boot.
    'TURNSTILE_SITE_KEY',
  ];
  // The host constants are compared against the committed value one by one,
  // the way the selectors are, because each has one correct value.
  const HOST_CONSTANT_KEYS = ['TRUST_PROXY', 'FOOTBAG_DB_DIR', 'FOOTBAG_DB_PATH', 'AWS_REGION', 'AWS_PROFILE'];
  const SIZING_ONLY = EXPECTED.filter(
    (k) => !SELECTOR_KEYS.includes(k) && !HOST_CONSTANT_KEYS.includes(k),
  );

  it('the verifier checks every sizing key the deploys can seed', () => {
    const source = readFile('scripts/verify-host-env.sh');
    const block = source.slice(source.indexOf('SIZING_KEYS=('));
    const list = block.slice(0, block.indexOf(')'));
    SIZING_ONLY.forEach((key) => {
      expect(list, `${key} missing from the verifier's sizing checks`).toContain(key);
    });
  });

  it('the verifier checks every adapter selector and host constant the deploys reconcile', () => {
    const source = readFile('scripts/verify-host-env.sh');
    [...SELECTOR_KEYS, ...HOST_CONSTANT_KEYS].forEach((key) => {
      const reads = source.includes(`"${key}"`) || source.includes(`HOST_ENV[${key}]`);
      expect(reads, `${key} is reconciled onto hosts but the verifier never reads it`).toBe(true);
    });
  });

  it('every sizing key the committed staging env file sets is covered', () => {
    // The concrete case that exposed the drift.
    const staging = readFile('docker/env/staging.env');
    const setKeys = staging
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => l.split('=')[0]);
    const sizing = setKeys.filter((k) => EXPECTED.includes(k));
    expect(sizing).toContain('VIDEO_MAX_HEIGHT');
    const re = allowlistRegex('scripts/internal/deploy-rebuild-remote.sh');
    sizing.forEach((k) => {
      const needle = k.replace(/^(NGINX|WEB|WORKER|IMAGE)_MEMORY_LIMIT$/, '_MEMORY_LIMIT')
        .replace(/^VIDEO_X264_(.+)$/, '$1');
      expect(re, `${k} is set in docker/env/staging.env but a rebuild deploy drops it`).toContain(needle);
    });
  });
});

describe('both deploy halves leave a host able to survive on its own', () => {
  // These steps are what turn a bare instance into a host that keeps running:
  // a disk swap valve, the compressed-swap suppression that makes the valve
  // reachable, a unit enabled for boot, the backup units, and the log-shipping
  // driver the alarms read. Each lived in exactly one half, so which of the two
  // an operator happened to run first silently decided whether the host got
  // them. A rebuild-first host had no swap and came back empty from its first
  // reboot; a code-first host shipped no container logs at all.
  //
  // Pinned per half rather than as one shared block because the two remote
  // bodies arrive on the target shell's stdin and cannot source a library, so
  // duplication is the only mechanism available and a test is the only thing
  // that keeps the copies honest.
  const HALVES = [
    'scripts/internal/deploy-code-remote.sh',
    'scripts/internal/deploy-rebuild-remote.sh',
  ];
  const read = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf-8');

  it('takes the stack down when the service fails to start, before the final backup', () => {
    // Defect caught: a start that fails or times out leaves the containers it
    // started running under their restart policy, so one that cannot start is
    // restarted indefinitely, holding a small host's CPU and memory while the
    // service reads failed. systemd runs only the post-stop lines after a
    // failed start, so the stack must come down there.
    // systemd joins a line ending in a backslash with the next.
    const unit = read('ops/systemd/footbag.service').replace(/\\\n/g, ' ');
    const postStops = unit.match(/^ExecStopPost=.*$/gm) ?? [];
    const down = postStops.findIndex((l) => /docker compose .*\bdown\b/.test(l));
    const backup = postStops.findIndex((l) => l.includes('scripts/backup-db.sh'));
    expect(down, 'no post-stop line takes the stack down').toBeGreaterThan(-1);
    expect(backup).toBeGreaterThan(down);
    // Best-effort, so a failed down never wedges the stop and the backup runs.
    expect(postStops[down].startsWith('ExecStopPost=-')).toBe(true);
  });

  it('gives the stop phase time to take the stack down on a CPU-throttled host', () => {
    // Defect caught: systemd bounds the whole stop phase, post-stop lines
    // included, by TimeoutStopSec. On a small host whose CPU burst allowance is
    // spent, the post-stop take-down was killed at a 60-second limit with the
    // containers still up, so a failed start left its restart loop running and
    // the site down. Five minutes covers a throttled take-down and the final
    // backup; the limit must also exceed every down grace the stop path asks
    // for, or systemd kills a take-down that is still inside its own grace.
    const unit = read('ops/systemd/footbag.service').replace(/\\\n/g, ' ');
    const limit = /^TimeoutStopSec=(\d+)s$/m.exec(unit);
    expect(limit, 'TimeoutStopSec must be set in whole seconds').not.toBeNull();
    const limitSeconds = Number(limit![1]);
    const graces = [...unit.matchAll(/^ExecStop(?:Post)?=.*\bdown --timeout (\d+)/gm)].map((m) => Number(m[1]));
    expect(graces.length, 'no stop-path take-down found').toBeGreaterThan(0);
    const totalGrace = graces.reduce((a, b) => a + b, 0);
    expect(limitSeconds).toBeGreaterThanOrEqual(300);
    expect(limitSeconds).toBeGreaterThan(totalGrace);
  });

  it.each(HALVES)('%s provisions the disk swapfile', (file) => {
    const source = read(file);
    expect(source).toContain('mkswap /swapfile');
    expect(source).toContain('swapon /swapfile');
    expect(source).toContain('/swapfile none swap sw 0 0');
    expect(source).toContain('vm.swappiness=10');
  });

  // Defect caught: a host short of disk has the swapfile written over its last
  // free space after the release is already in place, so the deploy dies there
  // and leaves the running site on a full disk.
  it.each(HALVES)('%s makes the swapfile only where the disk keeps room for the site', (file) => {
    const source = read(file);
    const start = source.indexOf('ensure_swapfile() {');
    const fn = source.slice(start, source.indexOf('\n}\n', start) + 3);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-swap-'));
    try {
      fs.mkdirSync(path.join(dir, 'etc', 'sysctl.d'), { recursive: true });
      const swapfile = path.join(dir, 'swapfile');
      const body = fn.replaceAll('/etc/', `${dir}/etc/`).replaceAll('/swapfile', swapfile);
      const run = (freeMb: number, allocates = true) => {
        fs.rmSync(swapfile, { force: true });
        fs.writeFileSync(path.join(dir, 'etc', 'fstab'), '');
        const r = spawnSync('bash', ['-c', [
          'set -euo pipefail',
          `source ${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/closing-report-remote.sh'))}`,
          'FOOTBAG_ENV=production',
          'swapon() { [[ "$1" == --show* ]] || echo SWAP-ON; }; mkswap() { :; }; sysctl() { :; }',
          `df() { printf 'Filesystem 1048576-blocks Used Available Capacity Mounted\\n/dev/root 20000 1 ${freeMb} 1%% /\\n'; }`,
          `fallocate() { echo partial > ${JSON.stringify(swapfile)}; return ${allocates ? 0 : 1}; }`,
          'dd() { return 1; }',
          body,
          'ensure_swapfile',
          'echo DEPLOY-GOES-ON',
        ].join('\n')], { encoding: 'utf8', ...SPAWN_GUARD });
        return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', made: fs.existsSync(swapfile), fstab: fs.readFileSync(path.join(dir, 'etc', 'fstab'), 'utf8') };
      };

      // Two gigabytes for the file and five hundred megabytes for the site.
      const roomy = run(2548);
      expect(roomy.status, roomy.stderr).toBe(0);
      expect(roomy.stdout).toContain('SWAP-ON');
      expect(roomy.fstab).toContain('none swap sw 0 0');

      for (const short of [run(2547), run(9000, false)]) {
        expect(short.status, short.stderr).toBe(0);
        expect(short.stdout).toContain('DEPLOY-GOES-ON');
        expect(short.stdout).not.toContain('SWAP-ON');
        expect(short.stderr).toMatch(/ WARN .*swap/);
        expect(short.made, 'a partial swapfile was left on the disk').toBe(false);
        expect(short.fstab).toBe('');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(HALVES)('%s suppresses the compressed in-RAM swap below production', (file) => {
    const source = read(file);
    expect(source).toContain('/etc/systemd/zram-generator.conf');
    // Suppression must stay scoped: production has the memory to spare and
    // keeps the vendor default, so an unguarded version would change a host
    // this was never measured against.
    expect(source).toMatch(/ensure_zram_disabled\(\)\s*\{\s*\n\s*if \[\[ "\$FOOTBAG_ENV" == "production" \]\]/);
  });

  it.each(HALVES)('%s enables the service for boot, not merely starts it', (file) => {
    expect(read(file)).toContain('systemctl is-enabled --quiet footbag || systemctl enable footbag');
  });

  it.each(HALVES)('%s reinstalls the backup units without enabling the timer', (file) => {
    const source = read(file);
    expect(source).toContain('ops/systemd/footbag-backup.service');
    expect(source).toContain('ops/systemd/footbag-backup.timer');
    // First-time enablement is a separate deliberate operator procedure. A
    // deploy that switched backups on would make the timer's existence depend
    // on when someone last deployed.
    expect(source).toContain('systemctl is-enabled --quiet footbag-backup.timer');
    expect(source).not.toMatch(/systemctl enable footbag-backup\.timer/);
  });

  it.each(HALVES)('%s reinstalls every service unit the release ships', (file) => {
    // Defect caught: a changed unit that no deploy copies, so the host keeps
    // running the old one until someone remembers to install it by hand.
    const source = read(file);
    const units = fs.readdirSync(path.join(REPO_ROOT, 'ops/systemd')).filter((f) => /\.(service|timer)$/.test(f));
    expect(units).toContain('footbag-restore-test.timer');
    const notCopied = units.filter((u) => !source.includes(`cp "$LIVE_DIR/ops/systemd/${u}" /etc/systemd/system/`));
    expect(notCopied).toEqual([]);
  });

  it.each(HALVES)('%s installs the container log-shipping driver', (file) => {
    const source = read(file);
    expect(source).toContain('/etc/systemd/system/docker.service.d/awslogs.conf');
    expect(source).toContain('-logs-publisher');
    expect(source).toContain('AWS_SDK_LOAD_CONFIG=1');
  });

  it.each(HALVES)('%s never leaves the credentials directory unreadable to the containers', (file) => {
    // Defect caught: a host's first deploy, adding the log-shipping profile,
    // resets /root/.aws to root-only; the containers then cannot read their
    // credentials, fall back to the instance's own AWS identity, and the web
    // container refuses to start because its signing key is not found there.
    const source = read(file);
    const creates = source.match(/^\s*install -d [^\n]*\/root\/\.aws\s*$/gm) ?? [];
    expect(creates.length, `${file} creates /root/.aws nowhere`).toBeGreaterThan(0);
    for (const line of creates) {
      expect(line, file).toMatch(/-m 0750 -o root -g "\$AWSCREDS_GROUP"/);
    }
    expect(source).not.toMatch(/chmod 07[0-4]0 \/root\/\.aws\b/);
  });

  it.each(HALVES)('%s does all of it before restarting the service', (file) => {
    const source = read(file);
    // Searched past the exit trap's definition: the trap can start the service
    // on an abnormal exit, but defining it starts nothing.
    const trapAt = source.indexOf('\ntrap cleanup_env_tempfiles EXIT\n');
    const from = trapAt > -1 ? trapAt : 0;
    const rel = source.slice(from).search(/systemctl (restart|start) footbag\b(?!-)/);
    const restartAt = rel > -1 ? from + rel : -1;
    expect(restartAt, `${file} never restarts the service`).toBeGreaterThan(-1);
    // Ordering is the half of this that a presence check cannot see. Containers
    // are budgeted against the sizing seed on the assumption the swap valve is
    // already there, and the log driver can only attach to a container at
    // creation, so a step that lands after the restart is a step that does not
    // take effect until the next deploy.
    const mustPrecede = [
      'mkswap /swapfile',
      '/etc/systemd/zram-generator.conf',
      'systemctl is-enabled --quiet footbag || systemctl enable footbag',
      '/etc/systemd/system/docker.service.d/awslogs.conf',
    ];
    mustPrecede.forEach((needle) => {
      const at = source.indexOf(needle);
      expect(at, `${file} is missing: ${needle}`).toBeGreaterThan(-1);
      expect(at, `${file} does "${needle}" after the service restart`).toBeLessThan(restartAt);
    });
  });

  it.each(HALVES)('%s sweeps its env-file temp copies on every exit path', (file) => {
    const source = read(file);
    // Each half stages dozens of full copies of the host env file through a
    // temp file and relies on the following rename to remove it. An
    // interruption between the two leaves a complete copy of the session
    // signing key, the worker channel secret and the origin-verify secret on
    // the host, which nothing else looks for or cleans up.
    expect(source).toMatch(/^trap '?cleanup_env_tempfiles[;' ].*EXIT$/m);
    expect(source).toContain('/srv/footbag/.env.tmp.*');
    expect(source).toContain('/srv/footbag/.deployed-from.tmp.*');
  });

  it.each(HALVES)('%s overwrites those copies rather than unlinking them', (file) => {
    const source = read(file);
    // What a stranded copy holds is the host's entire secret set, and removing
    // the name alone leaves the blocks readable to anyone who later reaches the
    // disk or an image of it. The plain removal stays as the fallback so the
    // sweep still runs on a host without the tool.
    expect(source).toMatch(/shred -u \/srv\/footbag\//);
    expect(source).toMatch(/rm -f \/srv\/footbag\//);
  });
});

// ── what the host env file must already carry, and what it must not ──────────
//
// Permanent contract: a deploy refuses on a value the running stack cannot start
// without and that no deploy step writes, and refuses on nothing else. Both
// halves rewrite most of the env file themselves, so a preflight demanding a
// value the same run is about to write refuses a first-ever deploy for no
// reason at all. The remote halves need a reachable host, so what is checked
// here is the shape of the checks rather than their behaviour.

describe('deploy remote-half env preflights ask for the right values (static-text)', () => {
  const read = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf-8');
  const CODE = 'scripts/internal/deploy-code-remote.sh';
  const REBUILD = 'scripts/internal/deploy-rebuild-remote.sh';

  it('neither half demands the canonical origin in advance, because the same run syncs it', () => {
    // A first-ever deploy onto a bare host has no PUBLIC_BASE_URL line; the
    // parameter sync writes it from Terraform and refuses there if Terraform has
    // not published it. A check ahead of the sync refuses that host for a value
    // the run was about to write.
    expect(read(CODE)).not.toMatch(/grep -qE '\^PUBLIC_BASE_URL=/);
    expect(read(REBUILD)).not.toMatch(/require_env PUBLIC_BASE_URL/);
  });

  it('neither half demands the runtime mode, which compose sets literally', () => {
    // Every compose service writes that value as a literal rather than
    // interpolating it, so no line in the host env file feeds it and a host
    // without one starts perfectly well.
    expect(read(CODE)).not.toMatch(/require_env NODE_ENV/);
    expect(read(REBUILD)).not.toMatch(/require_env NODE_ENV/);
  });

  it('the rebuild half asks for the mail sender only once the adapter is live', () => {
    const source = read(REBUILD);
    // Asking unconditionally is wrong: compose defaults the sender to empty and
    // only the live adapter reads it, so demanding it up front refuses a
    // first-ever deploy of any environment running the stub, which is every
    // environment below production and production itself while mail is dark.
    expect(source).not.toMatch(/require_env SES_FROM_IDENTITY/);
    expect(source).toMatch(
      /\[\[\s*"\$SES_ADAPTER_DERIVED"\s*==\s*"live"\s*\]\]\s*&&\s*!\s*grep -qE '\^SES_FROM_IDENTITY=\.\+'/,
    );
  });
});

// ── the record of what is running survives a failed deploy ───────────────────
//
// Permanent contract: the host always carries a record of which release is on
// it. The promote step deletes anything in the live directory the release tree
// does not contain, and the new record is written at the end of a successful
// run, so without an exclusion a run that fails in between leaves the host with
// no record at all, which is exactly when someone needs to read one.

describe('deploy promote preserves the provenance record (static-text)', () => {
  const read = (p: string) => fs.readFileSync(path.join(REPO_ROOT, p), 'utf-8');
  const HALVES = ['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh'];

  it.each(HALVES)('%s excludes it from the promote delete pass', (file) => {
    expect(read(file)).toMatch(/--exclude=\/deployed-from/);
  });

  it.each(HALVES)('%s still writes the new record after that promote', (file) => {
    const source = read(file);
    const promote = source.indexOf('--exclude=/deployed-from');
    const write = source.indexOf('mv "$provenance_tmp" /srv/footbag/deployed-from');
    expect(promote).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(promote);
  });
});

// ── the wrapper's own connection is pinned like every other ──────────────────
//
// Permanent contract: no script in this tree opens a connection to a deployed
// host on trust. The wrapper's schema probe is the one connection it makes
// itself, and it decides whether a code-only deploy is allowed to proceed onto
// the host, so a substituted host answering it is a substituted host steering
// the gate. Trust-on-first-connect would also write that host into the
// operator's own known_hosts on the way past, where it would vouch for itself
// on every later run.
//
// Driven by lifting the probe out and running it, because a connection is what
// is under test: a source assertion would pass on a script that named the
// options and never passed them.

describe('deploy_to_aws.sh schema probe pins the host key', () => {
  const WRAPPER = fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf-8');

  function sliceProbe(): string {
    const start = WRAPPER.indexOf('  source "${SCRIPT_DIR}/scripts/lib/ssh-known-hosts.sh"');
    const end = WRAPPER.indexOf('  if [[ -z "$_expected_fp" ]]; then');
    expect(start, 'the pinned probe was not found in the wrapper').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return WRAPPER.slice(start, end);
  }

  /** Runs the probe with a pin the test owns, or with none. */
  function runProbe(withPin: boolean) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-probe-'));
    const argvLog = path.join(dir, 'ssh-argv');
    const pin = path.join(dir, 'known_hosts');
    if (withPin) {
      fs.writeFileSync(pin, '[203.0.113.7]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA\n');
      fs.chmodSync(pin, 0o600);
    }
    const harness = path.join(dir, 'probe.sh');
    fs.writeFileSync(
      harness,
      [
        'set -euo pipefail',
        `SCRIPT_DIR=${JSON.stringify(REPO_ROOT)}`,
        'DEPLOY_TARGET="footbag-staging"',
        // Records what the probe actually passed, and drains the piped body so
        // the real redirection is exercised rather than short-circuited.
        `ssh() { printf '%s\\n' "$*" > ${JSON.stringify(argvLog)}; cat > /dev/null; echo "stub-fp"; }`,
        sliceProbe(),
        'echo "PROBE_RAN host_fp=${_host_fp}"',
      ].join('\n') + '\n',
    );
    const r = spawnSync('bash', [harness], {
      cwd: REPO_ROOT,
      env: { ...process.env, FOOTBAG_KNOWN_HOSTS: pin },
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    const argv = fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf-8') : '';
    fs.rmSync(dir, { recursive: true, force: true });
    return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', argv, pin };
  }

  it('verifies the host against the pin instead of learning it', () => {
    const r = runProbe(true);
    expect(r.stdout).toMatch(/PROBE_RAN/);
    expect(r.argv).toMatch(/StrictHostKeyChecking=yes/);
    expect(r.argv).toMatch(new RegExp(`UserKnownHostsFile=${r.pin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });

  it('refuses rather than connecting when there is no pin to verify against', () => {
    // The deploy this preflight leads into requires the same pin and refuses
    // without it, so nothing that works today is stopped by refusing here. What
    // is stopped is opening the connection first and asking afterwards.
    const r = runProbe(false);
    expect(r.status).toBe(1);
    expect(r.argv).toBe('');
    expect(r.stderr).toMatch(/pinned host-key file not found/);
    expect(r.stdout).not.toMatch(/PROBE_RAN/);
  });
});

// ── the schema-drift check fails closed ──────────────────────────────────────
//
// Permanent contract: a code-only deploy goes ahead only when the schema it was
// built for is shown to match the database it lands on. A read that fails is
// refused, never taken to match; a dry run reports it instead. With no running
// web container, which a fix or rollback deploy may be the cure for, the
// comparison is handed to the host half, which reads the database as root.
//
// Driven by lifting the check out of the wrapper and the host half and running
// each, with ssh and the host stubbed, against the real schema.sql.

describe('the schema-drift check fails closed', () => {
  const WRAPPER = fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf-8');
  const HALF = fs.readFileSync(path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'), 'utf-8');
  const QUERY = "SELECT m.name || '|' || p.name FROM sqlite_schema m JOIN pragma_table_info(m.name) p WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%' ORDER BY 1;";

  /** A database built from the real schema.sql, and its table-and-column fingerprint, as a matching host holds them. */
  function builtSchema(dir: string): { db: string; fp: string } {
    const db = path.join(dir, 'footbag.db');
    expect(spawnSync('sqlite3', [db], { input: fs.readFileSync(path.join(REPO_ROOT, 'database/schema.sql')), ...SPAWN_GUARD }).status).toBe(0);
    const fp = spawnSync('sqlite3', [db, QUERY], { encoding: 'utf-8', ...SPAWN_GUARD }).stdout.trim();
    expect(fp.split('\n').length, 'the schema holds tables').toBeGreaterThan(10);
    return { db, fp };
  }

  function slice(src: string, from: string, to: string): string {
    const start = src.indexOf(from);
    const end = src.indexOf(to, start);
    expect(start, `${from} not found`).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return src.slice(start, end);
  }

  /** Runs the wrapper's check with ssh answering as the case says: what it prints and how it exits. */
  function wrapperCheck(sshBody: string, dryRun = false, target = 'footbag-staging') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-drift-'));
    try {
      const pin = path.join(dir, 'known_hosts');
      fs.writeFileSync(pin, '[203.0.113.7]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA\n');
      fs.chmodSync(pin, 0o600);
      const harness = path.join(dir, 'check.sh');
      fs.writeFileSync(harness, [
        'set -euo pipefail',
        `source ${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/closing-report.sh'))}`,
        `SCRIPT_DIR=${JSON.stringify(REPO_ROOT)}`,
        `DEPLOY_TARGET="${target}"; MODE_CODE_ONLY=1; HAS_MODE=1`,
        `DRY_RUN_ASKED=${dryRun ? 1 : 0}`,
        `ssh() { cat > /dev/null; ${sshBody}; }`,
        slice(WRAPPER, '# schema_unread <why>', '# Pre-deploy summary'),
        'echo "CHECK_PASSED handed=${FOOTBAG_SCHEMA_FP_ON_HOST:-none}"',
      ].join('\n') + '\n');
      const r = spawnSync('bash', [harness], {
        cwd: REPO_ROOT, env: { ...process.env, FOOTBAG_KNOWN_HOSTS: pin }, encoding: 'utf-8', ...SPAWN_GUARD,
      });
      return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Defect caught: a code-only deploy ships onto a database whose schema
  // nobody read, because a failed read was taken as no news.
  it.each([
    ['ssh cannot connect', 'echo "ssh: connect to host port 22: Connection refused" >&2; return 255', /could not be read \(exit 255: ssh: connect to host port 22: Connection refused\)/],
    ['the database cannot be opened in the container', 'echo "cannot open /srv/footbag/db/footbag.db: unable to open database file" >&2; return 9', /could not be read \(exit 9: cannot open/],
    ['the host returns nothing', 'return 0', /the host returned an empty schema/],
  ])('refuses when the deployed schema cannot be read: %s', (_, body, said) => {
    const r = wrapperCheck(body);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toMatch(said);
    expect(r.stdout).not.toMatch(/CHECK_PASSED/);
  });

  // Defect caught: the check refuses a host whose schema matches, so no
  // code-only fix can ever ship; or a dry run refuses what it should only show.
  it('goes ahead on a matching schema, and a dry run reports an unread one without refusing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-drift-fp-'));
    try {
      const { fp } = builtSchema(dir);
      fs.writeFileSync(path.join(dir, 'fp'), `${fp}\n`);
      const match = wrapperCheck(`cat ${JSON.stringify(path.join(dir, 'fp'))}`);
      expect(match.status, match.stderr).toBe(0);
      expect(match.stdout).toMatch(/CHECK_PASSED handed=none/);

      // Defect caught: a rollback across an additive migration, onto a
      // database with a column the older release does not know, is held up
      // as drift on production, where that is exactly what a rollback meets.
      fs.writeFileSync(path.join(dir, 'fp-more'), `${fp}\nmembers|added_later\n`);
      const rollback = wrapperCheck(`cat ${JSON.stringify(path.join(dir, 'fp-more'))}`, false, 'footbag-production');
      expect(rollback.status, rollback.stderr).toBe(0);
      expect(rollback.stdout).toMatch(/CHECK_PASSED/);
      expect(rollback.stderr).toMatch(/holds every table and column this release needs/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const dry = wrapperCheck('return 255', true);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stderr).toMatch(/Dry run: reported, not refused/);
  });

  // Defect caught: on production, a code-only deploy onto a database lacking
  // tables or columns the release needs asks the operator to type APPLY, then
  // spends the build, the image export and the transfer before the host half
  // refuses it anyway (it refuses any missing row on production, which the host
  // half case below pins). The operator is offered a way past the drift that
  // does not exist, instead of being sent to the migration path.
  it('on production, refuses a database lacking what the release needs at the workstation, without a prompt', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-drift-fp-'));
    try {
      const { fp } = builtSchema(dir);
      const lacking = fp.split('\n').filter((row) => row !== 'members|id').join('\n');
      expect(lacking, 'members|id was in the fingerprint').not.toBe(fp);
      fs.writeFileSync(path.join(dir, 'fp-less'), `${lacking}\n`);
      const ssh = `cat ${JSON.stringify(path.join(dir, 'fp-less'))}`;

      const r = wrapperCheck(ssh, false, 'footbag-production');
      expect(r.status, r.stderr).toBe(1);
      expect(r.stdout).not.toMatch(/CHECK_PASSED/);
      expect(r.stderr).not.toMatch(/Type APPLY/);
      expect(r.stderr).toMatch(/the release needs, the database lacks: members\|id/);
      expect(r.stderr).toMatch(/scripts\/deploy-migrate\.sh/);
      expect(r.stderr).toMatch(/Nothing was deployed/);

      // A dry run still shows the drift a real run would meet, without refusing.
      const dry = wrapperCheck(ssh, true, 'footbag-production');
      expect(dry.status, dry.stderr).toBe(0);
      expect(dry.stderr).toMatch(/Dry run: reported, not refused/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Defect caught: a stopped or crash-looping site cannot take the fix or
  // rollback that would cure it, because the check needs the container the
  // outage took down; or the hand-off carries a comparison nobody made.
  it('hands the comparison to the host half when no web container is running', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-drift-fp-'));
    try {
      const { fp } = builtSchema(dir);
      const r = wrapperCheck('return 20');
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe(`CHECK_PASSED handed=${fp}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // A restarting container is not a running one, so it is handed off too.
    expect(WRAPPER).toMatch(/docker ps --filter "name=web" --filter "status=running"/);
  });

  /** Runs the host half's check as root would, against a database the case supplies, on staging or production. */
  function hostCheck(dbDir: string, expected: string, env_ = 'staging') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-drift-half-'));
    try {
      const env = path.join(dir, 'env');
      fs.writeFileSync(env, `FOOTBAG_ENV=${env_}\nFOOTBAG_DB_DIR=${dbDir}\n`);
      // Carried in a file, as the deploy carries it %q-quoted, so its newlines arrive intact.
      fs.writeFileSync(path.join(dir, 'expected'), expected);
      const harness = path.join(dir, 'half.sh');
      fs.writeFileSync(harness, [
        'set -euo pipefail',
        `ENV_PATH=${JSON.stringify(env)}`,
        `EXPECTED_SCHEMA_FP="$(cat ${JSON.stringify(path.join(dir, 'expected'))})"`,
        slice(HALF, 'read_env() {', '# Matches the rebuild half'),
        slice(HALF, '# The schema-drift check, taken here', '# Once production is live, the release\'s frozen schema baseline'),
        'echo PROMOTE',
      ].join('\n') + '\n');
      const r = spawnSync('bash', [harness], { encoding: 'utf-8', ...SPAWN_GUARD });
      return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Defect caught: the host half promotes code onto a database it could not
  // read, or onto one whose schema the code does not match; or refuses the
  // matching one a recovery deploy needs.
  it('the host half promotes only onto a database it read and found matching', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-drift-db-'));
    try {
      const { db, fp } = builtSchema(dir);
      const match = hostCheck(dir, fp);
      expect(match.status, match.stderr).toBe(0);
      expect(match.stdout).toMatch(/PROMOTE/);

      const drift = hostCheck(dir, `${fp}\nnew_table|id`);
      expect(drift.status).toBe(1);
      expect(drift.stderr).toMatch(/differs from the schema of .*Nothing was promoted|Nothing was promoted/s);
      expect(drift.stdout).not.toMatch(/PROMOTE/);

      // Production runs a release older than an additive migration, as a
      // rollback does: the database has more than the release knows, and lacks
      // nothing it needs. Staging, where the remedy is a rebuild, refuses it.
      const older = fp.split('\n').filter((row) => !row.startsWith('members|')).join('\n');
      expect(older, 'the members table was in the fingerprint').not.toBe(fp);
      const rollback = hostCheck(dir, older, 'production');
      expect(rollback.status, rollback.stderr).toBe(0);
      expect(rollback.stdout).toMatch(/PROMOTE/);
      expect(hostCheck(dir, older, 'staging').status).toBe(1);
      const prodDrift = hostCheck(dir, `${fp}\nnew_table|id`, 'production');
      expect(prodDrift.status).toBe(1);
      expect(prodDrift.stderr).toMatch(/the release needs, the database lacks: new_table\|id/);

      fs.rmSync(db);
      const unread = hostCheck(dir, fp);
      expect(unread.status).toBe(1);
      expect(unread.stderr).toMatch(/could not read the schema of/);
      expect(unread.stdout).not.toMatch(/PROMOTE/);

      // A database that opens but holds no table reads as no schema at all,
      // never as one with nothing missing.
      expect(spawnSync('sqlite3', [db, 'CREATE TABLE gone (a); DROP TABLE gone;'], SPAWN_GUARD).status).toBe(0);
      const empty = hostCheck(dir, fp, 'production');
      expect(empty.status).toBe(1);
      expect(empty.stderr).toMatch(/could not read the schema of/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Runs the host half's baseline check on production, with the marker and the ledger the case supplies. */
  function baselineCheck(c: { live: string | null; row: string | null; sum: string }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-baseline-half-'));
    try {
      const db = path.join(dir, 'footbag.db');
      // null: no ledger table; '': a ledger with no baseline row; else the row's checksum.
      const ledger = c.row === null
        ? 'CREATE TABLE other (id TEXT);'
        : 'CREATE TABLE schema_migrations (filename TEXT PRIMARY KEY, checksum TEXT);'
          + (c.row === '' ? '' : ` INSERT INTO schema_migrations VALUES ('baseline:schema.sql', '${c.row}');`);
      expect(spawnSync('sqlite3', [db, ledger], SPAWN_GUARD).status).toBe(0);
      const env = path.join(dir, 'env');
      fs.writeFileSync(env, `FOOTBAG_ENV=production\nAWS_PROFILE=p\nAWS_REGION=r\nFOOTBAG_DB_DIR=${dir}\n`);
      const marker = c.live === null
        ? 'echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; return 254'
        : `echo ${c.live}`;
      const harness = path.join(dir, 'half.sh');
      fs.writeFileSync(harness, [
        'set -euo pipefail',
        `ENV_PATH=${JSON.stringify(env)}`,
        `RELEASE_BASELINE_SUM=${JSON.stringify(c.sum)}`,
        `aws() { ${marker}; }`,
        slice(HALF, 'read_env() {', '# Matches the rebuild half'),
        slice(HALF, '# Once production is live, the release\'s frozen schema baseline', '# On production, the release\'s committed migrations'),
        'echo PROMOTE',
      ].join('\n') + '\n');
      const r = spawnSync('bash', [harness], { encoding: 'utf-8', ...SPAWN_GUARD });
      return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Defect caught: a baseline edited after go-live lets a schema change past
  // CI with no migration, and the host promotes code built for it; or the
  // check blocks every deploy before launch, or the release production runs.
  it('once production is live, promotes only a release whose baseline is the one the database was built from', () => {
    const SUM = 'a'.repeat(64);
    const ok = baselineCheck({ live: 'true', row: SUM, sum: SUM });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/PROMOTE/);

    const preLive = baselineCheck({ live: 'false', row: SUM, sum: 'b'.repeat(64) });
    expect(preLive.status, preLive.stderr).toBe(0);

    for (const [label, c, said] of [
      ['an edited baseline', { live: 'true', row: SUM, sum: 'b'.repeat(64) }, /is not the schema/],
      ['no baseline in the release', { live: 'true', row: SUM, sum: '' }, /carries no database\/baseline-schema\.sql/],
      ['a ledger with no table', { live: 'true', row: null, sum: SUM }, /could not read the baseline row/],
      ['a ledger with no baseline row', { live: 'true', row: '', sum: SUM }, /\(no baseline row\)/],
      ['an unreadable marker', { live: null, row: SUM, sum: SUM }, /could not read the production-live marker \(An error occurred \(AccessDeniedException\)/],
    ] as const) {
      const r = baselineCheck(c);
      expect(r.status, label).toBe(1);
      expect(r.stderr, label).toMatch(said);
      expect(r.stdout, label).not.toMatch(/PROMOTE/);
    }
  });

  // Defect caught: the hand-off never reaches the host, so a stopped site's
  // deploy ships with no check at all; or a migrating deploy, which expects
  // drift, is refused by it.
  it('the code deploy sends the host half the comparison: always on production, on staging only when handed', () => {
    const leaf = fs.readFileSync(path.join(REPO_ROOT, 'scripts/deploy-code.sh'), 'utf-8');
    const block = slice(leaf, "# What the release says about the database's schema", '# Travels only with a pre-live one-off');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-drift-leaf-'));
    try {
      const { fp } = builtSchema(dir);
      const sent = (remote: string, first: number, migration: string, handed: string) => {
        const r = spawnSync('bash', ['-c', [
          'set -euo pipefail',
          `SCRIPT_DIR=${JSON.stringify(path.join(REPO_ROOT, 'scripts'))}; REPO_ROOT=${JSON.stringify(REPO_ROOT)}`,
          `REMOTE=${remote}; FIRST_INSTALL=${first}; MIGRATION_SQL=${JSON.stringify(migration)}`,
          `FOOTBAG_SCHEMA_FP_ON_HOST=${JSON.stringify(handed)}`,
          'cr_die() { echo "DIED $*" >&2; exit 1; }',
          block,
          'printf "%s" "$EXPECTED_SCHEMA_FP"',
        ].join('\n')], { encoding: 'utf-8', ...SPAWN_GUARD });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout;
      };
      // A deploy started from any script, onto a running or a stopped stack, is checked on the host.
      expect(sent('footbag-production', 0, '', '')).toBe(fp);
      expect(sent('footbag-production', 0, '', 'not-this')).toBe(fp);
      expect(sent('footbag-staging', 0, '', 'handed|fp')).toBe('handed|fp');
      expect(sent('footbag-staging', 0, '', '')).toBe('');
      // A migrating deploy expects the difference; a first install has no database.
      expect(sent('footbag-production', 0, 'ALTER TABLE t ADD COLUMN c TEXT;', '')).toBe('');
      expect(sent('footbag-production', 1, '', '')).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // A value carried in from the operator's shell never stands for the check.
    expect(WRAPPER).toMatch(/^unset FOOTBAG_SCHEMA_FP_ON_HOST$/m);
  });
});

// A production deploy replaces what the public is served, so it stops for a
// person every time, in every mode. The leaf that replaces the database enforced
// that and the leaf that ships code only did not, which left the whole gate one
// direct invocation wide: a scheduled job, a continuous-integration runner or an
// agent session could redirect a credential file into the code leaf and deploy
// production with nothing typed anywhere.
//
// A terminal is the test rather than a word or a variable, and that distinction
// is the contract being pinned here. An acknowledgement variable records that a
// word was typed somewhere, once, by somebody, and an operator's shell can hold
// and export it; nothing a caller can export produces a terminal. Staging is
// deliberately outside this: it is fed a credential file with nobody present, by
// design, and its data is disposable.
describe('a production deploy refuses to run unattended', () => {
  // spawnSync gives the child pipes for all three descriptors, which is exactly
  // the shape a scheduler or an agent session has, so these runs are the real
  // unattended case rather than a simulation of one.
  const LEAVES: Array<[string, string]> = [
    ['scripts/deploy-code.sh', 'deploy_to_aws.sh -k'],
    ['scripts/deploy-rebuild.sh', 'deploy_to_aws.sh'],
  ];

  it.each(LEAVES)('%s refuses a production target with no terminal', (leaf) => {
    const r = run('bash', [leaf], {
      env: { DEPLOY_TARGET: 'footbag-production' },
      input: 'unused-password\n',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/production deploy requires a terminal/);
    // Refused before anything is attempted against the host: no connection, no
    // upload, no promotion. The point of the gate is that nothing happens.
    expect(r.stdout).not.toMatch(/Deploy target/);
    expect(r.stderr).not.toMatch(/Deploy target/);
  });

  it.each(LEAVES)('%s reads a password line that has no trailing newline and goes on', (leaf) => {
    // Defect caught: a credential file saved without a final newline, which a
    // staging deploy feeds straight in, ending the leaf at the password read
    // with no message at all. The production gate is the first thing after the
    // read that says anything, so reaching it proves the read let the run on.
    const r = run('bash', [leaf], {
      env: { DEPLOY_TARGET: 'footbag-production' },
      input: 'unused-password',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/production deploy requires a terminal/);
  });

  it.each(LEAVES)('%s reads a blank but complete password line and goes on', (leaf) => {
    // Defect caught: the intake judging a line by its content rather than by
    // whether a whole line arrived, so a credential file whose first line is
    // blank ends the leaf at the read with no message at all. A complete line
    // is passed on and the checks after it say what is wrong; the production
    // gate is the first of them, so reaching it proves the read let the run on.
    const r = run('bash', [leaf], {
      env: { DEPLOY_TARGET: 'footbag-production' },
      input: '\n',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/production deploy requires a terminal/);
  });

  it.each(LEAVES)('%s ends at the read when no password arrives at all', (leaf) => {
    // Defect caught: an intake loosened to accept anything, so a run handed an
    // empty stream goes on toward the host with no password to give sudo.
    const r = run('bash', [leaf], {
      env: { DEPLOY_TARGET: 'footbag-production' },
      input: '',
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).not.toMatch(/production deploy requires a terminal/);
  });

  it.each(LEAVES)('%s refuses before it reports any other missing precondition', (leaf) => {
    // Ordering is part of the contract. Behind the host-key pin check, a caller
    // with no business running production would be told its pin file was missing,
    // which names the wrong problem and invites someone to go and fix it.
    const r = run('bash', [leaf], {
      env: { DEPLOY_TARGET: 'footbag-production' },
      input: 'unused-password\n',
    });
    expect(r.stderr).not.toMatch(/pinned host-key file not found/);
  });

  it('the database-replace acknowledgement does not satisfy it', () => {
    // Defect caught: the ack is an ordinary environment variable, so a shell
    // that exports it and invokes the leaf directly would get through.
    const r = run('bash', ['scripts/deploy-rebuild.sh'], {
      env: { DEPLOY_TARGET: 'footbag-production', FOOTBAG_PROD_DB_REPLACE_ACK: '1' },
      input: 'unused-password\n',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/production deploy requires a terminal/);
  });

  it.each(LEAVES)('%s gates on production alone, leaving staging unattended by design', (leaf) => {
    // Defect caught: the gate widened to every target, so the scheduled and
    // agent-driven staging deploys the design relies on stop. The same unattended
    // shape as above, against staging: it is refused for some later reason (no
    // credential file on this isolated machine), never for the missing terminal.
    // No host is reached: the shared isolation puts a refusing ssh first on PATH.
    const r = run('bash', [leaf], {
      env: { DEPLOY_TARGET: 'footbag-staging' },
      input: 'unused-password\n',
    });
    expect(r.status).toBe(1);
    expect(r.stderr).not.toMatch(/production deploy requires a terminal/);
  });
});

// A terminal says a person is present, not that the person answered the typed
// confirmation. Run at a terminal with a password piped in, the code leaf would
// replace what the public is served with nothing typed anywhere. So it also
// requires the acknowledgement the entry points set only after their typed APPLY.
describe.skipIf(!HAS_PTY_DRIVER)('a production code deploy requires the typed confirmation, not only a terminal', () => {
  const ACK_REFUSAL = /production deploy requires the deploy_to_aws\.sh confirmation/;

  it('refuses a direct run at a terminal without the acknowledgement', () => {
    // Defect caught: an operator at a terminal redirects the production
    // credential file into the leaf and ships a release with no typed APPLY.
    const r = spawnAtTerminal("printf 'unused-password\\n' | bash scripts/deploy-code.sh", {
      cwd: REPO_ROOT,
      env: { ...process.env, DEPLOY_TARGET: 'footbag-production', FOOTBAG_PROD_DEPLOY_ACK: '' },
    });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(ACK_REFUSAL);
    // The terminal half passed: this is the acknowledgement refusing, not the terminal.
    expect(r.stdout).not.toMatch(/production deploy requires a terminal/);
    // Refused before any other precondition or any contact with a host.
    expect(r.stdout).not.toMatch(/pinned host-key file not found|Deploy target/);
  });

  it('lets a run carrying the acknowledgement past this gate', () => {
    // Defect caught: the gate refuses the sanctioned path too, so no production
    // deploy can ship. It stops later, on this isolated machine, for another reason.
    const r = spawnAtTerminal("printf 'unused-password\\n' | bash scripts/deploy-code.sh", {
      cwd: REPO_ROOT,
      env: { ...process.env, DEPLOY_TARGET: 'footbag-production', FOOTBAG_PROD_DEPLOY_ACK: '1' },
    });
    expect(r.status, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout).not.toMatch(ACK_REFUSAL);
    expect(r.stdout).not.toMatch(/production deploy requires a terminal/);
  });

  it('leaves staging without the acknowledgement, by design', () => {
    // Defect caught: the gate widened to staging, stopping the unattended
    // staging deploys the design relies on.
    const r = spawnAtTerminal("printf 'unused-password\\n' | bash scripts/deploy-code.sh", {
      cwd: REPO_ROOT,
      env: { ...process.env, DEPLOY_TARGET: 'footbag-staging', FOOTBAG_PROD_DEPLOY_ACK: '' },
    });
    expect(r.stdout).not.toMatch(ACK_REFUSAL);
  });
});

// The code deploy promotes with `rsync --delete`, so anything on the host that is
// host state rather than release content has to be excluded or the delete pass
// removes it: the uploaded tree does not carry it, which makes it extraneous.
// The live database was missing from that list while the caller's own header
// promised it was always preserved, and the loss is silent, because the stack
// restarts, answers its readiness check and reports success against nothing.
describe('the code deploy protects host state at least as well as the rebuild deploy', () => {
  const excludesOf = (relPath: string): string[] => {
    const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    return [...content.matchAll(/--exclude=(\/[A-Za-z0-9._-]+)/g)].map((m) => m[1]);
  };

  it('excludes the live database and its write-ahead sidecars', () => {
    const excludes = excludesOf('scripts/internal/deploy-code-remote.sh');
    expect(excludes).toContain('/footbag.db');
    expect(excludes).toContain('/footbag.db-wal');
    expect(excludes).toContain('/footbag.db-shm');
  });

  // Defect caught: the pre-cutover rollback snapshot, written beside the
  // release so it outlives the next deploy, is deleted by that deploy's
  // promote, and a cutover rollback finds no local artifact.
  it('excludes the directory the pre-cutover snapshot is written to, in both halves', () => {
    const snapshotScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts/internal/take-pre-cutover-snapshot-remote.sh'), 'utf8');
    const snapshotDir = /FOOTBAG_SNAPSHOT_DIR="\$\{FOOTBAG_SNAPSHOT_DIR:-(\/srv\/footbag\/[A-Za-z0-9._-]+)\}"/.exec(snapshotScript)?.[1];
    expect(snapshotDir, 'the snapshot script names its directory under /srv/footbag').toBeDefined();
    const excluded = `/${path.basename(snapshotDir as string)}`;
    for (const half of ['scripts/internal/deploy-code-remote.sh', 'scripts/internal/deploy-rebuild-remote.sh']) {
      expect(excludesOf(half), `${half} must exclude ${excluded}`).toContain(excluded);
    }
  });

  it('excludes everything the rebuild half excludes, so the two cannot drift apart', () => {
    const codeExcludes = new Set(excludesOf('scripts/internal/deploy-code-remote.sh'));
    const rebuildExcludes = excludesOf('scripts/internal/deploy-rebuild-remote.sh');
    expect(rebuildExcludes.length).toBeGreaterThan(0);
    for (const e of rebuildExcludes) {
      expect(codeExcludes.has(e), `code deploy must also exclude ${e}`).toBe(true);
    }
  });

  it('takes the database directory from the mounted key, never from the host DB path', () => {
    // The container opens a fixed filename inside the directory the compose files
    // mount, so that key is what decides the directory. Deriving one from the
    // host-side database path instead is wrong twice over: on a host still on the
    // older layout it names a file the container does not open, and its parent is
    // the live install itself, which would turn the recursive ownership fix below
    // into a handover of the promoted code, the compose files, the systemd unit
    // source and the root-invoked backup script to the container account.
    const content = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'),
      'utf8',
    );
    expect(content).not.toMatch(/read_env FOOTBAG_DB_PATH/);
    expect(content).toMatch(/_db_dir_from_env="\$\(read_env FOOTBAG_DB_DIR\)"/);
    expect(content).toMatch(/_mig_db_dir="\$\(read_env FOOTBAG_DB_DIR\)"/);
  });

  it('refuses a database directory that would widen the recursive chown', () => {
    // A recursive chown runs in one direction and has no undo, so a value that
    // resolves to the live install or the filesystem root stops the deploy rather
    // than being applied and discovered afterwards.
    const content = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'),
      'utf8',
    );
    expect(content).toMatch(/case "\$_db_dir_from_env" in\n\s*"\$LIVE_DIR"\|\/\|""\)/);
  });

  // Defect caught: a code-only deploy, which leaves the stack running, handing
  // the live database and media to root, so the running app loses write access
  // to its own database until the ownership step further on puts it back, or
  // for good if the run stops between the two.
  it('gives the promoted release to root and leaves the database and media as they are', () => {
    const content = fs.readFileSync(path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'), 'utf8');
    const start = content.indexOf('find "$LIVE_DIR" \\( -path "$LIVE_DIR/db"');
    expect(start, 'the release sweep').toBeGreaterThan(-1);
    const sweep = content.slice(start, content.indexOf('{} +', start) + 4);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-release-sweep-'));
    try {
      const live = path.join(dir, 'live');
      for (const d of ['db', 'media/photos', 'scripts']) fs.mkdirSync(path.join(live, d), { recursive: true });
      for (const f of ['db/footbag.db', 'db/footbag.db-wal', 'media/photos/a.jpg', 'scripts/backup-db.sh', 'footbag.db']) fs.writeFileSync(path.join(live, f), '');
      const log = path.join(dir, 'chown.log');
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'chown'), `#!/usr/bin/env bash\nshift 2\nprintf '%s\\n' "$@" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
      const r = spawnSync('bash', ['-c', `set -euo pipefail\nLIVE_DIR=${JSON.stringify(live)}\n${sweep}`], {
        encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD,
      });
      expect(r.status, r.stderr).toBe(0);
      const owned = fs.readFileSync(log, 'utf8').trim().split('\n').map((p) => path.relative(live, p) || '.');
      expect(owned).toEqual(expect.arrayContaining(['.', 'scripts', 'scripts/backup-db.sh']));
      for (const kept of ['db', 'db/footbag.db', 'db/footbag.db-wal', 'media', 'media/photos/a.jpg', 'footbag.db']) {
        expect(owned, kept).not.toContain(kept);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires the release directory to be sent rather than defaulting to one', () => {
    // A default cannot tell a caller that never sent the value from one that sent
    // an empty one, so it answered a sender bug by promoting a directory nobody
    // named, with --delete, over the live install.
    const content = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'),
      'utf8',
    );
    expect(content).toMatch(/: "\$\{RELEASE_DIR:\?/);
    expect(content).not.toMatch(/RELEASE_DIR="\$\{RELEASE_DIR:-/);
  });

  it('checks the release tree and the committed config before promoting, not after', () => {
    // Once the live tree has been replaced there is no state in which refusing is
    // still cheap, so every check that can refuse belongs above the rsync.
    const content = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'),
      'utf8',
    );
    const applyAt = content.indexOf('seed_committed_host_config apply "$RELEASE_DIR"');
    const requireAt = content.indexOf('require_path "release dir"');
    const promoteAt = content.indexOf('rsync -a --delete');
    expect(applyAt).toBeGreaterThan(-1);
    expect(requireAt).toBeGreaterThan(-1);
    expect(promoteAt).toBeGreaterThan(-1);
    expect(applyAt).toBeLessThan(promoteAt);
    expect(requireAt).toBeLessThan(promoteAt);
  });
});

describe('both deploy halves own the host constants from the committed config', () => {
  const HALVES = [
    'scripts/internal/deploy-code-remote.sh',
    'scripts/internal/deploy-rebuild-remote.sh',
  ];
  const executable = (file: string): string =>
    fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .join('\n');

  // Defect caught: a host built from nothing is refused for an AWS profile or
  // database path nobody set, or the deploy writes the host from a tree it has
  // not yet proven is this run's. The committed config must land after the
  // release stamp check and before the first read of any host constant.
  it.each(HALVES)('%s applies the committed config from the proven release tree before reading a host constant', (file) => {
    const code = executable(file);
    const stampAt = code.indexOf('does not carry this run\'s release stamp');
    const applyAt = code.indexOf('seed_committed_host_config apply "$RELEASE_DIR"');
    const reads = [/(read|require)_env AWS_PROFILE/, /(read|require)_env AWS_REGION/, /(read|require)_env FOOTBAG_DB_(PATH|DIR)/]
      .map((re) => code.search(re))
      .filter((i) => i > -1);
    expect(reads.length, `${file} reads no host constant, so this order proves nothing`).toBeGreaterThan(0);
    expect(stampAt).toBeGreaterThan(-1);
    expect(applyAt).toBeGreaterThan(stampAt);
    expect(Math.min(...reads)).toBeGreaterThan(applyAt);
  });

  // Defect caught: a second, later apply reads the committed file from the live
  // tree, or a seed that fires only on absence comes back as a second owner of
  // a value the committed config already sets.
  it.each(HALVES)('%s applies the committed config once and seeds no host constant on absence', (file) => {
    const code = executable(file);
    expect(code.match(/^[ \t]*seed_committed_host_config[ \t]+\S.*$/gm)).toEqual([
      'seed_committed_host_config apply "$RELEASE_DIR"',
    ]);
    expect(code).not.toMatch(/grep -q '\^(FOOTBAG_DB_DIR|FOOTBAG_DB_PATH|AWS_PROFILE|AWS_REGION|TRUST_PROXY)=/);
  });

  // Defect caught: the committed file stops listing a host constant, the
  // reconcile clears it from the host, and the deploy fails far from the cause.
  it.each(HALVES)('%s refuses a committed config that omits a host constant', (file) => {
    const code = executable(file);
    expect(code).toContain(
      'for required in TRUST_PROXY FOOTBAG_DB_DIR FOOTBAG_DB_PATH AWS_REGION AWS_PROFILE; do',
    );
  });

  it('the code half creates a missing database directory for the container account before handing it over', () => {
    // Defect caught: on a host built from nothing, compose creates the
    // bind-mount source itself, owned by root, and the unprivileged container
    // exits at startup on a database it cannot open while the unit reports active.
    const code = executable('scripts/internal/deploy-code-remote.sh');
    const createAt = code.indexOf('install -d -o "$APP_UID" -g "$APP_UID" -m 750 "$_db_dir_from_env"');
    const chownAt = code.indexOf('chown -R "$APP_UID":"$APP_UID" "$_d"');
    expect(createAt).toBeGreaterThan(-1);
    expect(code.slice(code.lastIndexOf('\n', createAt - 40), createAt)).toMatch(/if \[\[ ! -d "\$_db_dir_from_env" \]\]; then/);
    expect(chownAt).toBeGreaterThan(createAt);
  });

  it('the rebuild half still clears the database left beside the install by the old layout', () => {
    // Defect caught: retiring the layout migration also retired its cleanup, so
    // a stale copy of member data stays on a host that predates the move.
    expect(executable('scripts/internal/deploy-rebuild-remote.sh')).toContain(
      'rm -f /srv/footbag/footbag.db /srv/footbag/footbag.db-wal /srv/footbag/footbag.db-shm',
    );
  });

  // Defect caught: the committed value and the deploy's check part ways, so
  // every deploy to that environment refuses before it starts.
  it.each(['staging', 'production'])('the committed %s config holds the values the deploy accepts', (target) => {
    const values = Object.fromEntries(
      fs.readFileSync(path.join(REPO_ROOT, `docker/env/${target}.env`), 'utf8')
        .split('\n')
        .filter((l) => /^[A-Z_]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    expect(values.TRUST_PROXY).toMatch(/^[0-9]+$/);
    expect(values.FOOTBAG_DB_DIR).toBe('/srv/footbag/db');
    expect(values.FOOTBAG_DB_PATH).toBe(`${values.FOOTBAG_DB_DIR}/footbag.db`);
    expect(values.AWS_REGION).toMatch(/^[a-z]{2}-[a-z]+-[0-9]$/);
    expect(values.AWS_PROFILE).toBe(`footbag-${target}-runtime`);
  });
});

// Both guards are streamed into the same root shell by one `cat`, and each sets
// its own handshake as its last act. One handshake covering two guards is not a
// check on the guard that does not set it: dropping the post-cutover guard from
// that list is the refactor mistake the handshake exists to catch, and a single
// shared flag would have left it satisfied by the guard that remained.
describe('the destructive remote half requires every guard that ran ahead of it', () => {
  const GUARDS = [
    'scripts/internal/deploy-rebuild-cutover-guard.sh',
    'scripts/internal/deploy-rebuild-production-live-guard.sh',
  ];
  const REMOTE = 'scripts/internal/deploy-rebuild-remote.sh';

  /** The handshake names the remote half demands, read from its own checks. */
  function demandedHandshakes(): string[] {
    const content = fs.readFileSync(path.join(REPO_ROOT, REMOTE), 'utf8');
    return [...content.matchAll(/\$\{([A-Z_]+_GUARD_RAN):-\}" != "1"/g)].map((m) => m[1]);
  }

  it('every handshake the remote half demands is the last act of exactly one guard', () => {
    // Two lists held together by nothing: the names the remote half checks and
    // the names the guards set. One is derived from the other here, so a guard
    // dropped from the stream, or a renamed handshake, fails rather than passing
    // on the handshake that remained.
    const demanded = demandedHandshakes();
    expect(demanded).toHaveLength(GUARDS.length);
    const set = GUARDS.map((g) => {
      const content = fs.readFileSync(path.join(REPO_ROOT, g), 'utf8');
      const lastLine = content.trimEnd().split('\n').pop() ?? '';
      const m = lastLine.match(/^([A-Z_]+_GUARD_RAN)=1$/);
      expect(m, `${g}: last line sets a handshake`).not.toBeNull();
      return m![1];
    });
    expect([...set].sort()).toEqual([...demanded].sort());
  });

  it('the remote half refuses unless every handshake is present', () => {
    // Defect caught: one handshake standing for both guards, so a stream that
    // lost one guard still runs the destructive half on a post-cutover host.
    const demanded = demandedHandshakes();
    for (const missing of demanded) {
      const env: Record<string, string> = {};
      for (const name of demanded) env[name] = name === missing ? '' : '1';
      const res = spawnSync('bash', [path.join(REPO_ROOT, REMOTE)], {
        encoding: 'utf8', env: { ...process.env, ...env }, ...SPAWN_GUARD,
      });
      expect(res.status, missing).toBe(1);
      expect(res.stderr, missing).toContain('the deploy guards did not run in this shell');
    }
    // With every handshake present it gets past them, to the next refusal.
    const env: Record<string, string> = {};
    for (const name of demanded) env[name] = '1';
    const res = spawnSync('bash', [path.join(REPO_ROOT, REMOTE)], {
      encoding: 'utf8', env: { ...process.env, ...env }, ...SPAWN_GUARD,
    });
    expect(res.stderr).not.toContain('the deploy guards did not run in this shell');
  });

  it('every streamed guard ends in a newline, so no line merges at a file boundary', () => {
    for (const relPath of [
      'scripts/internal/deploy-rebuild-cutover-guard.sh',
      'scripts/internal/deploy-rebuild-production-live-guard.sh',
    ]) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      expect(content.endsWith('\n'), `${relPath} must end with a newline`).toBe(true);
    }
  });
});

describe('production has two modes: code-only, and a database built in the run by --all-data', () => {
  const REFUSED: Array<[string[], RegExp]> = [
    [['--from-csv'], /--from-csv alone is not a production mode/],
    [['-r'], /-r\/--reuse-local-db is not a production mode/],
  ];

  // Defect caught: production is rebuilt without the member intake, or from an
  // existing local database that may carry test
  // personas or development settings, because the wrapper let the mode through.
  it('refuses every other mode in the wrapper, ahead of the typed gate', () => {
    for (const [args, message] of REFUSED) {
      const tmpRoot = scaffoldWrapperRoot();
      try {
        const r = run('bash', ['deploy_to_aws.sh', ...args, '--target', 'production'], { cwd: tmpRoot });
        const combined = (r.stderr ?? '') + (r.stdout ?? '');
        expect(r.status, `${args.join(' ')}: ${combined}`).toBe(1);
        expect(combined, args.join(' ')).toMatch(message);
        expect(combined, args.join(' ')).not.toMatch(/Type 'APPLY'/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  });

  // Defect caught: a direct invocation of the orchestrator skips the wrapper and
  // reaches a mode, or the test personas, the wrapper would refuse.
  it('refuses every other mode, and the persona flags, in the orchestrator for a direct invocation', () => {
    const cases: Array<[string[], RegExp]> = [
      ...REFUSED,
      [['--seed-test-personas'], /the test personas never reach production/],
      [['--refresh-test-personas'], /the test personas never reach production/],
    ];
    for (const [args, message] of cases) {
      const r = run('bash', ['scripts/deploy-to-aws.sh', ...args, '-ny'], {
        input: 'fake-pw\n',
        env: { DEPLOY_TARGET: 'footbag-production' },
      });
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, `${args.join(' ')}: ${combined}`).toBe(2);
      expect(combined, args.join(' ')).toMatch(message);
    }
  });

  // Defect caught: a persona refresh asked for by name where it cannot apply is
  // quietly dropped, or refused as a failed deploy rather than a command line
  // that names two things that do not go together.
  it('refuses a named persona refresh where it cannot apply, as a refused command line', () => {
    const cases: Array<[string[], RegExp]> = [
      [['--no-personas'], /--refresh-test-personas conflicts with --no-personas/],
      [['--seed-test-personas'], /--refresh-test-personas would rebuild the personas the requested seed only adds to/],
      [['--from-csv'], /--refresh-test-personas is for code-only deploys; a DB rebuild/],
      [['-r'], /--refresh-test-personas is for code-only deploys; -r\/--reuse-local-db/],
    ];
    for (const [args, message] of cases) {
      const r = run('bash', ['scripts/deploy-to-aws.sh', '--refresh-test-personas', ...args, '-ny'], { input: 'fake-pw\n' });
      const combined = (r.stderr ?? '') + (r.stdout ?? '');
      expect(r.status, `${args.join(' ')}: ${combined}`).toBe(2);
      expect(combined, args.join(' ')).toMatch(message);
    }
  });

  // Defect caught: a persona seed or rebuild reaching a production host because
  // a sender sent the flag, with only the workstation's allowlist and an import
  // guard between it and production's members; the host itself must refuse.
  it.each([
    ['scripts/internal/deploy-code-remote.sh', 'SEED_TEST_PERSONAS'],
    ['scripts/internal/deploy-code-remote.sh', 'REFRESH_TEST_PERSONAS'],
    ['scripts/internal/deploy-rebuild-remote.sh', 'SEED_TEST_PERSONAS'],
  ])('%s refuses %s on any host but staging, from the host\'s own environment', (file, flag) => {
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    const start = source.indexOf(`if [[ "\${${flag}:-no}" == "yes" ]]; then`);
    expect(start, `${file} has a ${flag} block`).toBeGreaterThan(-1);
    const block = source.slice(start, source.indexOf('\nfi\n', start) + 4);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-persona-host-'));
    try {
      const log = path.join(dir, 'calls.log');
      const drive = (env: string) => spawnSync('bash', ['-c', [
        'set -uo pipefail',
        `source ${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/closing-report-remote.sh'))}`,
        `docker() { echo "docker $*" >> ${JSON.stringify(log)}; return 0; }`,
        'compose_cmd() { docker compose "$@"; }',
        `${flag}=yes`, `FOOTBAG_ENV_VAL=${env}`, 'ENV_PATH=/dev/null', `LIVE_DIR=${JSON.stringify(dir)}`,
        block, 'echo BLOCK-DONE',
      ].join('\n')], { encoding: 'utf8', ...SPAWN_GUARD });
      const prod = drive('production');
      expect(prod.status).toBe(1);
      expect(prod.stderr).toMatch(/ ERROR refusing the persona/);
      expect(fs.existsSync(log), 'nothing ran on production').toBe(false);
      const staging = drive('staging');
      expect(staging.stderr).not.toMatch(/refusing the persona/);
      expect(fs.readFileSync(log, 'utf8')).toMatch(/docker compose/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Defect caught: the refusals reach staging, which may use any mode.
  it('leaves staging free to use those modes', () => {
    for (const [args, message] of REFUSED) {
      const r = run('bash', ['scripts/deploy-to-aws.sh', ...args, '-ny'], { input: 'fake-pw\n' });
      expect((r.stderr ?? '') + (r.stdout ?? ''), args.join(' ')).not.toMatch(message);
    }
  });
});

describe('deploy-code --first-install: the release installed without starting it', () => {
  // A live production rebuilt onto a fresh instance gets its database back by
  // restore, whose erasure replay runs in a container of the release and must
  // finish before the site serves. The first install puts the release, the
  // images and the unit in place and stops there.
  const content = fs.readFileSync(path.join(REPO_ROOT, 'scripts/internal/deploy-code-remote.sh'), 'utf8');

  /** A slice of the remote half, run against stand-in host tools and an env file. */
  function runSlice(from: string, to: string, env: Record<string, string>, opts: { serviceActive?: boolean } = {}) {
    const start = content.indexOf(from);
    const end = content.indexOf(to, start);
    expect(start, from).toBeGreaterThan(-1);
    expect(end, to).toBeGreaterThan(start);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-first-install-'));
    try {
      const log = path.join(dir, 'calls.log');
      fs.writeFileSync(path.join(dir, 'systemctl'),
        `#!/usr/bin/env bash\necho "systemctl $*" >> ${JSON.stringify(log)}\n[[ "$1" == is-active ]] && exit ${opts.serviceActive ? 0 : 3}\n[[ "$1" == is-enabled ]] && exit 1\nexit 0\n`);
      fs.chmodSync(path.join(dir, 'systemctl'), 0o755);
      const envFile = path.join(dir, 'env');
      fs.writeFileSync(envFile, `FOOTBAG_DB_DIR=${path.join(dir, 'db')}\n`);
      fs.mkdirSync(path.join(dir, 'db'));
      const preamble = [
        'set -euo pipefail',
        `ENV_PATH=${JSON.stringify(envFile)}`,
        `LIVE_DIR=${JSON.stringify(dir)}`,
        'read_env() { awk -F= -v k="$1" \'$1==k {sub(/^[^=]*=/,""); print}\' "$ENV_PATH" | tail -1; }',
      ].join('\n');
      const r = spawnSync('bash', ['-c', `${preamble}\n${content.slice(start, end)}\necho REACHED-END`], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}`, ...env },
        ...SPAWN_GUARD,
      });
      return {
        status: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''),
        calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', dbDir: path.join(dir, 'db'),
      };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const GUARD = ['FIRST_INSTALL="${FIRST_INSTALL:-0}"', '# MEDIA_STORAGE_ADAPTER, SECRETS_ADAPTER'] as const;

  it('refuses a host that holds a database or a running service, and lets an empty one through', () => {
    // Defect caught: the mode stands in for a code deploy, leaving new code on
    // disk under a stack still running the old, or installs over a database.
    const empty = runSlice(...GUARD, { FIRST_INSTALL: '1' });
    expect(empty.status, empty.out).toBe(0);
    expect(empty.out).toMatch(/REACHED-END/);

    const running = runSlice(...GUARD, { FIRST_INSTALL: '1' }, { serviceActive: true });
    expect(running.status).toBe(1);
    expect(running.out).toMatch(/found footbag\.service running/);

    const withDb = (() => {
      const start = content.indexOf(GUARD[0]);
      const end = content.indexOf(GUARD[1], start);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-first-install-db-'));
      try {
        fs.writeFileSync(path.join(dir, 'footbag.db'), '');
        fs.writeFileSync(path.join(dir, 'env'), `FOOTBAG_DB_DIR=${dir}\n`);
        const r = spawnSync('bash', ['-c', [
          'set -euo pipefail', `ENV_PATH=${JSON.stringify(path.join(dir, 'env'))}`,
          'read_env() { awk -F= -v k="$1" \'$1==k {sub(/^[^=]*=/,""); print}\' "$ENV_PATH" | tail -1; }',
          content.slice(start, end),
        ].join('\n')], { encoding: 'utf8', env: { ...process.env, FIRST_INSTALL: '1' }, ...SPAWN_GUARD });
        return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })();
    expect(withDb.status).toBe(1);
    expect(withDb.out).toMatch(/found a database/);
  });

  it('leaves the unit disabled and the stack unstarted, where an ordinary deploy enables and restarts it', () => {
    // Defect caught: the unit is enabled or started on a host with no database,
    // so a reboot or the install itself starts the site on an empty database
    // before the restore's erasure replay has run.
    const from = 'if [[ "$FIRST_INSTALL" != "1" ]]; then\n  systemctl is-enabled';
    const to = 'echo "== Restarting service (compose up via systemctl, --no-build)..."';
    // The slice spans the log-driver setup, which reaches AWS; it is cut out and
    // the enable block and the early exit are run on their own.
    const enable = content.slice(content.indexOf(from), content.indexOf('fi', content.indexOf(from)) + 2);
    const tail = content.slice(content.indexOf('# A first install ends here'), content.indexOf(to));
    const runParts = (first: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-first-install-unit-'));
      try {
        const log = path.join(dir, 'calls.log');
        fs.writeFileSync(path.join(dir, 'systemctl'), `#!/usr/bin/env bash\necho "systemctl $*" >> ${JSON.stringify(log)}\n[[ "$1" == is-enabled ]] && exit 1\nexit 0\n`);
        fs.chmodSync(path.join(dir, 'systemctl'), 0o755);
        // The report library the half's caller sends ahead of it on the stream.
        const reportLib = path.join(REPO_ROOT, 'scripts/lib/closing-report-remote.sh');
        const r = spawnSync('bash', ['-c', `set -euo pipefail\nsource ${JSON.stringify(reportLib)}\nFIRST_INSTALL=${first}\n${enable}\n${tail}\necho REACHED-RESTART`], {
          encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD,
        });
        return { status: r.status, out: r.stdout ?? '', calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const first = runParts('1');
    expect(first.status).toBe(0);
    expect(first.calls).not.toMatch(/systemctl enable footbag/);
    expect(first.out).not.toMatch(/REACHED-RESTART/);
    const ordinary = runParts('0');
    expect(ordinary.calls).toMatch(/systemctl enable footbag/);
    expect(ordinary.out).toMatch(/REACHED-RESTART/);
  });

  it('enables the container monitor on a first install too', () => {
    // Defect caught: a first install left the monitor timer off, and a
    // bootstrap that died before the next deploy left a fresh host whose
    // failed start and restart loop no container alarm could see. The monitor
    // needs no database: with the stack not yet started it sends only its
    // heartbeat, so enabling it early raises nothing.
    const from = '# The container monitor has no prerequisite of its own';
    const to = '# The backup timer is restarted when it is enabled';
    const block = content.slice(content.indexOf(from), content.indexOf(to));
    expect(block.length, 'monitor enable block not found').toBeGreaterThan(from.length);
    for (const first of ['1', '0']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-first-install-monitor-'));
      try {
        const log = path.join(dir, 'calls.log');
        fs.writeFileSync(path.join(dir, 'systemctl'), `#!/usr/bin/env bash\necho "systemctl $*" >> ${JSON.stringify(log)}\nexit 0\n`);
        fs.chmodSync(path.join(dir, 'systemctl'), 0o755);
        const r = spawnSync('bash', ['-c', `set -euo pipefail\nFIRST_INSTALL=${first}\n${block}`], {
          encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` }, ...SPAWN_GUARD,
        });
        expect(r.status, r.stderr).toBe(0);
        const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
        expect(calls, `FIRST_INSTALL=${first}`).toMatch(/systemctl enable --now footbag-container-monitor\.timer/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('refuses a first install carrying a migration, before anything is read', () => {
    const r = run('bash', ['scripts/deploy-code.sh', '--first-install', '--target', 'production'], {
      input: 'fake-pw\n', env: { MIGRATION_SQL: 'SELECT 1;' },
    });
    expect(r.status).toBe(2);
    expect((r.stderr ?? '') + (r.stdout ?? '')).toMatch(/carries no migration/);
  });

  it('ends after the remote half without the smoke check or the env verification, which an ordinary deploy runs', () => {
    // Defect caught: a first install smoke-checks a site that is deliberately
    // not serving and fails, or an ordinary deploy stops before verifying.
    const leaf = fs.readFileSync(path.join(REPO_ROOT, 'scripts/deploy-code.sh'), 'utf8');
    const start = leaf.indexOf('if (( FIRST_INSTALL )); then\n  echo ""');
    const end = leaf.indexOf('# ── Step 5: Smoke check');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const reportLib = path.join(REPO_ROOT, 'scripts/lib/closing-report.sh');
    const runLeaf = (first: string) => spawnSync('bash', ['-c',
      `set -euo pipefail\nsource ${JSON.stringify(reportLib)}\nFIRST_INSTALL=${first}\nREMOTE=footbag-production\nFOOTBAG_ENV=production\n${leaf.slice(start, end)}\necho REACHED-SMOKE`,
    ], { encoding: 'utf8', ...SPAWN_GUARD });
    const first = runLeaf('1');
    expect(first.status).toBe(0);
    expect(first.stdout).toMatch(/restore-db\.sh --target production --onto-empty/);
    expect(first.stdout).not.toMatch(/REACHED-SMOKE/);
    expect(runLeaf('0').stdout).toMatch(/REACHED-SMOKE/);
  });

  it('names its host with --target, and refuses a DEPLOY_TARGET naming another', () => {
    // Defect caught: the first install reaches whichever host an exported
    // DEPLOY_TARGET names rather than the one its caller asked for.
    const bare = run('bash', ['scripts/deploy-code.sh', '--first-install'], { input: 'fake-pw\n' });
    expect(bare.status).toBe(2);
    expect((bare.stderr ?? '')).toMatch(/takes exactly --target/);
    const other = run('bash', ['scripts/deploy-code.sh', '--first-install', '--target', 'production'], {
      input: 'fake-pw\n', env: { DEPLOY_TARGET: 'footbag-staging' },
    });
    expect(other.status).toBe(2);
    expect((other.stderr ?? '')).toMatch(/DEPLOY_TARGET names 'footbag-staging', but --target names production/);
  });
});

describe('a prompt that confirms a change takes the typed word, a question takes yes or no', () => {
  const wrapperSrc = fs.readFileSync(path.join(REPO_ROOT, 'deploy_to_aws.sh'), 'utf-8');

  // Defect caught: a stray "y" stops the operator's processes, or ships code
  // onto a database whose schema it does not match.
  it('confirms stopping the lock holders and a code-only deploy onto drift with APPLY', () => {
    const lockGate = wrapperSrc.slice(wrapperSrc.indexOf('_do_kill=0'), wrapperSrc.indexOf('if (( _do_kill == 1 ))'));
    // The shared helper is loaded on each path just before it is called; without
    // it the prompt is a command-not-found, which no answer can confirm.
    expect(lockGate).toMatch(/load_confirm\s+confirm_from_tty "[^"]*" APPLY && _do_kill=1/);
    expect(lockGate).not.toMatch(/\[Yy\]/);
    const driftGate = wrapperSrc.slice(wrapperSrc.indexOf('Explicit -k: operator deliberately chose code-only'));
    expect(driftGate.slice(0, driftGate.indexOf('exit 1'))).toMatch(/load_confirm\s+if ! confirm_from_tty "[^"]*" APPLY; then/);
  });

  // Defect caught: a y/N confirmation added where a typed word belongs.
  it('asks no y/N question', () => {
    expect(wrapperSrc.match(/printf "[^"]*\[y\/N\] "/gi) ?? []).toEqual([]);
  });
});

describe.each(['scripts/deploy-code.sh', 'scripts/deploy-rebuild.sh'])('%s leaves the previous images in place when the host half refuses', (leaf) => {
  const IMAGES = ['docker-web', 'docker-worker', 'docker-image'];
  // Image ids are sha256 digests; the previous release's and this run's differ.
  const PREVIOUS: Record<string, string> = {
    'docker-web': `sha256:${'a'.repeat(64)}`,
    'docker-worker': `sha256:${'b'.repeat(64)}`,
    'docker-image': `sha256:${'c'.repeat(64)}`,
  };
  const LOADED: Record<string, string> = {
    'docker-web': `sha256:${'d'.repeat(64)}`,
    'docker-worker': `sha256:${'e'.repeat(64)}`,
    'docker-image': `sha256:${'f'.repeat(64)}`,
  };

  /** The lines of the shipped file from the one starting `first` to the one starting `last`, inclusive. */
  function lift(rel: string, first: string, last: string): string {
    const lines = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split('\n');
    const start = lines.findIndex((l) => l.startsWith(first));
    expect(start, `${rel}: no line starts with ${first}`).toBeGreaterThan(-1);
    const end = lines.findIndex((l, i) => i > start && l.startsWith(last));
    expect(end, `${rel}: no line after ${first} starts with ${last}`).toBeGreaterThan(start);
    return lines.slice(start, end + 1).join('\n');
  }

  /**
   * The shipped image send, then the shipped host-half stretch, against a host
   * stood in for by an ssh function: a session behind sudo has its password
   * line taken, and every command runs with a stand-in docker that keeps each
   * :latest tag in a file. The host half prints the promotion mark when
   * `promoted`, and exits `halfExit`.
   */
  function deploy(opts: { promoted: boolean; halfExit: number; tagFails?: boolean }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-image-restore-'));
    try {
      const bin = path.join(dir, 'bin');
      const tags = path.join(dir, 'tags');
      fs.mkdirSync(bin);
      fs.mkdirSync(tags);
      for (const image of IMAGES) fs.writeFileSync(path.join(tags, image), `${PREVIOUS[image]}\n`);
      const calls = path.join(dir, 'docker-calls');
      fs.writeFileSync(path.join(bin, 'docker'), [
        '#!/usr/bin/env bash',
        `echo "docker $*" >> ${JSON.stringify(calls)}`,
        'case "$1 $2" in',
        '  "save -o") head -c 4096 /dev/zero > "$3" ;;',
        `  "image ls") n="\${@: -1}"; n="\${n%:latest}"; [[ -f ${JSON.stringify(tags)}/"$n" ]] && cat ${JSON.stringify(tags)}/"$n"; exit 0 ;;`,
        `  "load -i") ${IMAGES.map((i) => `echo ${LOADED[i]} > ${JSON.stringify(path.join(tags, i))}`).join('; ')} ;;`,
        `  "tag "*) ${opts.tagFails ? 'echo "Error response from daemon: fixture refuses" >&2; exit 1' : `n="\${3%:latest}"; echo "$2" > ${JSON.stringify(tags)}/"$n"`} ;;`,
        'esac',
        '',
      ].join('\n'));
      fs.writeFileSync(path.join(bin, 'rsync'), '#!/usr/bin/env bash\nexit 0\n');
      for (const tool of ['docker', 'rsync']) fs.chmodSync(path.join(bin, tool), 0o755);
      const half = path.join(dir, 'half.sh');
      fs.writeFileSync(half, [opts.promoted ? 'echo "---FOOTBAG-RELEASE--- PROMOTING"' : '', `exit ${opts.halfExit}`, ''].join('\n'));
      const harness = path.join(dir, 'harness.sh');
      fs.writeFileSync(harness, [
        'set -eo pipefail',
        `export PATH=${JSON.stringify(bin)}:"$PATH"`,
        `export TMPDIR=${JSON.stringify(dir)}`,
        `source ${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/closing-report.sh'))}`,
        `source ${JSON.stringify(path.join(REPO_ROOT, 'scripts/lib/image-transfer.sh'))}`,
        'REMOTE=footbag-staging; REMOTE_HOME=/home/footbag; SSH_OPTS=(); SUDO_PASS=fixture-password',
        'ssh() {',
        '  local cmd="${@: -1}" pass',
        `  [[ "$cmd" == "df -Pk "* ]] && { printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/root 20000000 100 9999999 1%% /\\n'; return 0; }`,
        `  if [[ "$cmd" == 'sudo -k -S -p "" '* ]]; then IFS= read -r pass; cmd="\${cmd#sudo -k -S -p \\"\\" }"; fi`,
        '  bash -c "$cmd"',
        '}',
        'for lib in REMOTE_REPORT_LIB ONE_OFF_GUARD LOCK_LIB PRUNE_LIB DNF_PARSER_LIB HOST_TOOL_VERSIONS_LIB HOST_VALUES_LIB RELEASE_LEDGER_LIB MIGRATION_PREFLIGHT_LIB REDACTION_LIB READINESS_LIB CUTOVER_GUARD PROD_LIVE_GUARD; do printf -v "$lib" %s /dev/null; done',
        `REMOTE_HALF=${JSON.stringify(half)}`,
        'MIGRATION_ONE_OFF=0; FIRST_INSTALL=0',
        'send_images_to_host',
        lift(leaf, "REMOTE_HALF_ERRORS='", 'cr_fact release-live'),
        'cr_finish',
      ].join('\n') + '\n');
      const res = spawnSync('bash', [harness], { encoding: 'utf8', ...SPAWN_GUARD });
      const latest = Object.fromEntries(IMAGES.map((i) => [i, fs.readFileSync(path.join(tags, i), 'utf8').trim()]));
      const dockerCalls = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
      return { status: res.status, stderr: res.stderr ?? '', latest, dockerCalls };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // Defect caught: a deploy the host half refuses before promoting leaves the
  // refused release's images tagged :latest, so the next restart of the service
  // brings up code the deploy said it did not ship.
  it('points :latest back at the previous images after a refusal before promotion', () => {
    const r = deploy({ promoted: false, halfExit: 1 });
    expect(r.status).toBe(1);
    expect(r.dockerCalls).toMatch(/^docker load -i /m);
    expect(r.latest, r.stderr).toEqual(PREVIOUS);
  });

  // Defect caught: the previous images put back under a release the host half
  // already promoted, whether that run then succeeded or failed later, so the
  // promoted tree runs on the images it replaced.
  it('leaves this release\'s images in place once the host half has promoted it', () => {
    for (const halfExit of [0, 1]) {
      const r = deploy({ promoted: true, halfExit });
      expect(r.status, r.stderr).toBe(halfExit);
      expect(r.latest, `host half exit ${halfExit}`).toEqual(LOADED);
      expect(r.dockerCalls, `host half exit ${halfExit}`).not.toMatch(/^docker tag /m);
    }
  });

  // Defect caught: a put-back that fails reported as nothing, so the operator
  // reads a refused deploy that changed nothing while the next restart runs the
  // refused release.
  it('reports a put-back that fails as an error naming the way back', () => {
    const r = deploy({ promoted: false, halfExit: 1, tagFails: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Errors \(\d+\):[\s\S]*could not put back the images footbag-staging ran before this deploy[\s\S]*deploy the release that was live again/);
  });
});
