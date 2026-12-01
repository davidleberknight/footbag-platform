/**
 * The gate that keeps the staging and production Terraform trees at parity:
 * every resource, replication rule and policy statement one tree has and the
 * other lacks is asserted, with its reason, in the tree that lacks it.
 *
 * Staging is where every change is rehearsed before production meets it, so a
 * difference nobody asserted is a change production meets unrehearsed. Every
 * case runs the real gate inside a throwaway repository holding two small
 * trees and a small src/, so a refused tree never has to exist here; the last
 * case runs it against this repository.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';

const GATE = join(process.cwd(), 'scripts/ci/check_terraform_parity.sh');

const PROVIDERS = (project = 'footbag-platform') => `provider "aws" {
  default_tags {
    tags = {
      Project = "${project}"
    }
  }
}
`;

const SES_PARAMS = `resource "aws_ssm_parameter" "app_ses_configuration_set_transactional" {
  name  = "\${local.ssm_prefix}/app/ses_configuration_set_transactional"
  value = "x"
}
resource "aws_ssm_parameter" "app_ses_configuration_set_bulk" {
  name  = "\${local.ssm_prefix}/app/ses_configuration_set_bulk"
  value = "x"
}
`;

const BASE = `resource "aws_s3_bucket" "media" {
  bucket = "media"
}
`;

type Tree = Record<string, string>;

interface Fixture {
  staging?: Tree;
  production?: Tree;
  src?: string;
}

/** Each tree gets providers.tf, ssm.tf and main.tf unless the case overrides them. */
function tree(extra: Tree = {}): Tree {
  return { 'providers.tf': PROVIDERS(), 'ssm.tf': SES_PARAMS, 'main.tf': BASE, ...extra };
}

let counter = 0;
function gate(f: Fixture) {
  const root = join(createScratchDir('terraform-parity-gate'), `repo-${counter++}`);
  mkdirSync(root, { recursive: true });
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
    for (const [name, files] of [['staging', f.staging ?? tree()], ['production', f.production ?? tree()]] as const) {
      mkdirSync(join(root, 'terraform', name), { recursive: true });
      for (const [file, body] of Object.entries(files)) writeFileSync(join(root, 'terraform', name, file), body);
    }
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'app.ts'), f.src ?? "logger.warn('jobs.heartbeat', {});\n");
    const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
    return { status: res.status, out: `${res.stdout}${res.stderr}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const ALARM = `resource "aws_cloudwatch_metric_alarm" "root_account_used" {
  alarm_name = "root"
}
`;

describe('resources', () => {
  it('passes two trees with the same resources', () => {
    const r = gate({});
    expect(r.status, r.out).toBe(0);
  });

  it('refuses a production-only resource no staging line asserts, naming it', () => {
    // Production would carry an alarm staging never rehearsed, and nobody said why.
    const r = gate({ production: tree({ 'alarms.tf': ALARM }) });
    expect(r.status).toBe(1);
    expect(r.out).toContain('aws_cloudwatch_metric_alarm.root_account_used');
  });

  it('accepts the resource asserted by name or by type', () => {
    for (const line of [
      '# Parity: production only: aws_cloudwatch_metric_alarm.root_account_used\n',
      '# Parity: production only: aws_cloudwatch_metric_alarm.*\n',
    ]) {
      const r = gate({ staging: tree({ 'note.tf': line }), production: tree({ 'alarms.tf': ALARM }) });
      expect(r.status, `${line} ${r.out}`).toBe(0);
    }
  });

  it('refuses a staging-only resource unless production asserts it', () => {
    // The check runs both ways: staging growing something production lacks is
    // a rehearsal of a change production will never get.
    const extra = 'resource "aws_s3_bucket" "scratch" {\n  bucket = "s"\n}\n';
    expect(gate({ staging: tree({ 'x.tf': extra }) }).status).toBe(1);
    const ok = gate({
      staging: tree({ 'x.tf': extra }),
      production: tree({ 'note.tf': '# Parity: staging only: aws_s3_bucket.scratch\n' }),
    });
    expect(ok.status, ok.out).toBe(0);
  });

  it('does not count a commented-out resource or statement as present', () => {
    // A reference shape kept in comments (staging's route53.tf) declares
    // nothing, and a comment quoting a statement grants nothing.
    const blockComment = gate({
      staging: tree({ 'ref.tf': `/*\n${ALARM}*/\n` }),
      production: tree({ 'alarms.tf': ALARM }),
    });
    expect(blockComment.status).toBe(1);
    const policy = (extra: string) => `resource "aws_iam_role_policy" "app" {
  policy = jsonencode({
    Statement = [
      { Sid = "ReadParams", Effect = "Allow", Action = ["x:Y"], Resource = "*" },
${extra}
    ]
  })
}
`;
    const quoted = gate({
      staging: tree({ 'p.tf': policy('      # Sid = "OutboundEmail" is production\'s alone') }),
      production: tree({ 'p.tf': policy('      { Sid = "OutboundEmail", Effect = "Allow", Action = ["x:Y"], Resource = "*" }') }),
    });
    expect(quoted.status).toBe(1);
  });
});

describe('assertion lines', () => {
  it('refuses a line naming something that is not one-sided', () => {
    // An assertion that outlived its divergence would hide the next one.
    const r = gate({ staging: tree({ 'note.tf': '# Parity: production only: aws_s3_bucket.media\n' }) });
    expect(r.status).toBe(1);
    expect(r.out).toContain("'aws_s3_bucket.media'");
  });

  it('names the line the stale assertion is on, past blank lines above it', () => {
    // A location that points at the blank line above sends the reader to the
    // wrong place in a long file.
    const r = gate({ staging: tree({ 'note.tf': '\n\n# Parity: production only: aws_s3_bucket.media\n' }) });
    expect(r.status).toBe(1);
    expect(r.out).toContain('terraform/staging/note.tf:3:');
  });

  it('refuses a line in the staging tree that says staging only', () => {
    // The direction is part of the claim: a staging line asserts what production alone has.
    const r = gate({
      staging: tree({ 'note.tf': '# Parity: staging only: aws_cloudwatch_metric_alarm.root_account_used\n' }),
      production: tree({ 'alarms.tf': ALARM }),
    });
    expect(r.status).toBe(1);
  });
});

describe('replication rules and policy statements', () => {
  const replication = (ids: string[]) => `resource "aws_s3_bucket_replication_configuration" "snapshots" {
  role = "r"
${ids.map((id) => `  rule {\n    id     = "${id}"\n    status = "Enabled"\n    destination {\n      bucket = "b"\n    }\n  }`).join('\n')}
}
`;

  it('refuses a replication rule one tree has, and accepts it asserted', () => {
    // Production replicating a tier staging never replicates is a backup path nobody rehearsed.
    const production = tree({ 'r.tf': replication(['routine', 'hourly']) });
    expect(gate({ staging: tree({ 'r.tf': replication(['routine']) }), production }).status).toBe(1);
    const ok = gate({
      staging: tree({ 'r.tf': `${replication(['routine'])}# Parity: production only: rule hourly\n` }),
      production,
    });
    expect(ok.status, ok.out).toBe(0);
  });

  const policy = (sids: string[]) => `resource "aws_iam_role_policy" "app" {
  policy = jsonencode({
    Statement = [
${sids.map((s) => `      { Sid = "${s}", Effect = "Allow", Action = ["x:Y"], Resource = "*" }`).join(',\n')}
    ]
  })
}
`;

  it('refuses a policy statement one tree adds to a shared policy, and accepts it asserted', () => {
    // A send grant added to production's copy of a policy both trees hold shows
    // as no new resource at all; only the statement differs.
    const production = tree({ 'p.tf': policy(['ReadParams', 'OutboundEmail']) });
    expect(gate({ staging: tree({ 'p.tf': policy(['ReadParams']) }), production }).status).toBe(1);
    const ok = gate({
      staging: tree({ 'p.tf': `${policy(['ReadParams'])}# Parity: production only: Sid OutboundEmail\n` }),
      production,
    });
    expect(ok.status, ok.out).toBe(0);
  });

  it('reads a Sid in a JSON heredoc, and is not thrown by braces and hashes inside it', () => {
    // A heredoc's content is not HCL: a "#" or a brace in it must neither hide
    // the statement nor end the block early.
    const heredoc = `resource "aws_iam_role_policy" "app" {
  policy = <<EOF
{"Statement": [{"Sid": "OutboundEmail", "Effect": "Allow", "Resource": "#{not-a-comment}"}]}
EOF
}
`;
    expect(gate({ production: tree({ 'p.tf': heredoc }) }).status).toBe(1);
    // The heredoc ends at its terminator: a statement only quoted in a comment
    // after it, in the tree lacking the statement, still grants nothing.
    const quotedAfter = gate({
      staging: tree({ 'p.tf': `${heredoc.replace('"Sid": "OutboundEmail", ', '')}# Sid = "OutboundEmail" is production's alone\n` }),
      production: tree({ 'p.tf': heredoc }),
    });
    expect(quotedAfter.status).toBe(1);
  });
});

describe('the named checks', () => {
  it('refuses default_tags whose Project differs between the trees, or is missing', () => {
    // Cost and resource searches by Project would split one platform in two.
    expect(gate({ staging: tree({ 'providers.tf': PROVIDERS('footbag-staging') }) }).status).toBe(1);
    expect(gate({ staging: tree({ 'providers.tf': 'provider "aws" {}\n' }) }).status).toBe(1);
  });

  it('refuses a tree that does not publish both SES configuration-set parameters', () => {
    // The application would send with no configuration set, so no reputation metric or feedback routing.
    const r = gate({ staging: tree({ 'ssm.tf': SES_PARAMS.split('resource').slice(0, 2).join('resource') }) });
    expect(r.status).toBe(1);
    expect(r.out).toContain('bulk');
  });

  const filter = (msg: string, lead = '') => `${lead}resource "aws_cloudwatch_log_metric_filter" "beat" {
  name    = "beat"
  pattern = "{ $.msg = \\"${msg}\\" }"
}
`;
  const asserted = '# Parity: production only: aws_cloudwatch_log_metric_filter.beat\n';

  it('refuses a production metric filter on a message the code logs below warn', () => {
    // Production runs at warn, so the metric would never see a datapoint and
    // its alarm would never fire.
    const r = gate({
      staging: tree({ 'note.tf': asserted }),
      production: tree({ 'f.tf': filter('jobs.beat') }),
      src: "logger.info('jobs.beat', {});\n",
    });
    expect(r.status).toBe(1);
    expect(r.out).toContain("'jobs.beat'");
  });

  it('accepts it logged at warn, or with the below-level reason above it', () => {
    const atWarn = gate({
      staging: tree({ 'note.tf': asserted }),
      production: tree({ 'f.tf': filter('jobs.beat') }),
      src: "logger.warn('jobs.beat', {});\n",
    });
    expect(atWarn.status, atWarn.out).toBe(0);
    const marked = gate({
      staging: tree({ 'note.tf': asserted }),
      production: tree({ 'f.tf': filter('jobs.beat', '# Below production log level: only depths above the threshold matter.\n\n') }),
      src: "logger.info('jobs.beat', {});\n",
    });
    expect(marked.status, marked.out).toBe(0);
  });
});

// A block both trees declare can still differ inside: an alarm action, a count
// condition, a lifecycle guard. Naming only the resource address let those
// differences through, so production met a change staging never rehearsed.
describe('block bodies', () => {
  const bucket = (name: string, extra = '') => `resource "aws_s3_bucket" "media" {\n  bucket = "${name}"\n${extra}}\n`;

  it('refuses an attribute that differs in a resource both trees declare, naming it', () => {
    const r = gate({ production: tree({ 'main.tf': bucket('media-prod') }) });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/aws_s3_bucket\.media bucket differs between/);
  });

  it('accepts the difference named with its reason, from either tree', () => {
    const line = '# Parity: differs: aws_s3_bucket.media bucket: each environment names its own bucket\n';
    const inProduction = gate({ production: tree({ 'main.tf': line + bucket('media-prod') }) });
    expect(inProduction.status, inProduction.out).toBe(0);
    const inStaging = gate({
      staging: tree({ 'main.tf': line + BASE }),
      production: tree({ 'main.tf': bucket('media-prod') }),
    });
    expect(inStaging.status, inStaging.out).toBe(0);
  });

  it('refuses a differs line that gives no reason', () => {
    const r = gate({
      production: tree({ 'main.tf': '# Parity: differs: aws_s3_bucket.media bucket:\n' + bucket('media-prod') }),
    });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/with a reason/);
  });

  it('refuses a differs line naming an attribute that does not differ', () => {
    const r = gate({
      production: tree({ 'main.tf': '# Parity: differs: aws_s3_bucket.media bucket: stale\n' + BASE }),
    });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/names 'aws_s3_bucket\.media bucket', which does not differ/);
  });

  it('sets aside whitespace and comments, which change nothing', () => {
    const r = gate({
      production: tree({ 'main.tf': 'resource "aws_s3_bucket" "media" {\n  # why\n  bucket    =   "media"   # note\n}\n' }),
    });
    expect(r.status, r.out).toBe(0);
  });

  it('refuses a nested block or an attribute only one tree carries', () => {
    const guarded = gate({
      production: tree({ 'main.tf': bucket('media', '  lifecycle {\n    prevent_destroy = true\n  }\n') }),
    });
    expect(guarded.status).toBe(1);
    expect(guarded.out).toMatch(/aws_s3_bucket\.media lifecycle differs/);
    const counted = gate({ production: tree({ 'main.tf': bucket('media', '  count = 1\n') }) });
    expect(counted.status).toBe(1);
    expect(counted.out).toMatch(/aws_s3_bucket\.media count differs/);
  });

  it('compares variables, outputs and locals keys too', () => {
    const v = (d: string) => `variable "armed" {\n  default = ${d}\n}\noutput "url" {\n  value = "${d}"\n}\nlocals {\n  depth = ${d}\n}\n`;
    const r = gate({ staging: tree({ 'v.tf': v('false') }), production: tree({ 'v.tf': v('true') }) });
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/variable\.armed default differs/);
    expect(r.out).toMatch(/output\.url value differs/);
    expect(r.out).toMatch(/local\.depth value differs/);
  });

  it('treats the environment name as the one designed variation, and nothing else', () => {
    // Each tree names its own environment in literals; flagging that buries the
    // real drift under a line per resource, and accepting more hides it.
    const named = (env: string, tail = '') => `resource "aws_s3_bucket" "media" {\n  bucket = "footbag-${env}-media${tail}"\n}\n`;
    const same = gate({ staging: tree({ 'main.tf': named('staging') }), production: tree({ 'main.tf': named('production') }) });
    expect(same.status, same.out).toBe(0);
    const drift = gate({ staging: tree({ 'main.tf': named('staging') }), production: tree({ 'main.tf': named('production', '-2') }) });
    expect(drift.status).toBe(1);
    expect(drift.out).toMatch(/aws_s3_bucket\.media bucket differs/);
  });

  it('accepts a type-wide differs line for every resource of that type', () => {
    const alarm = (n: string, ns: string) => `resource "aws_cloudwatch_metric_alarm" "${n}" {\n  namespace = "${ns}"\n}\n`;
    const r = gate({
      staging: tree({ 'a.tf': alarm('cpu', 'CWAgent') + alarm('disk', 'CWAgent') }),
      production: tree({
        'a.tf': '# Parity: differs: aws_cloudwatch_metric_alarm.* namespace: the agent namespace\n' + alarm('cpu', 'CWAgent/production') + alarm('disk', 'CWAgent/production'),
      }),
    });
    expect(r.status, r.out).toBe(0);
  });
});

describe('this repository', () => {
  it('passes the real trees', () => {
    // The fixtures above stand for the real parse; the real trees hold it to it.
    const res = spawnSync('bash', [GATE], { cwd: process.cwd(), encoding: 'utf8', ...SPAWN_GUARD });
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
  });
});
