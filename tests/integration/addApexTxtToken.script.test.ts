/**
 * scripts/add-apex-txt-token.sh: publish a provider's verification token in the
 * footbag.org apex TXT set through the values file and a records-only apply,
 * then read it back from Route 53.
 *
 * What carries the risk: one record owns the whole apex TXT set, so a values
 * file that has drifted from the zone publishes its own list and silently drops
 * another provider's token; a token that is not what the provider matches is
 * published and never verifies; a stop or a declined confirmation leaves the
 * values file holding a token nothing applied, for the next routine apply to
 * publish unchecked; a run reports success that Route 53 does not bear out; and
 * the apply changes some other record in the zone while the run reads only the
 * apex. So the cases run the script against stand-ins for the Route 53 listing,
 * the values file and the apply, and judge it by the values file it leaves, what
 * it called, and its exit.
 *
 * Confirmations are answered through a pseudo-terminal, the same gate an
 * operator passes. Nothing real is reached.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, readFileSync, mkdirSync, chmodSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { spawnAtTerminal } from '../fixtures/ptySession';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const SCRIPT = join(process.cwd(), 'scripts/add-apex-txt-token.sh');

const ZONE_ID = 'Z0TESTZONE';
const LEGACY_SPF = 'v=spf1 a mx ip4:192.0.2.10 ip4:192.0.2.20 include:_spf.google.com ~all';
const WORKSPACE_TOKEN = `google-site-verification=${'W'.repeat(43)}`;
const SEARCH_TOKEN = `google-site-verification=${'S'.repeat(43)}`;
const POSTMASTER_TOKEN = 'postmaster-verification=pm-0123456789abcdef';

/**
 * The Route 53 listing, in the shape a real read returned: the production zone's
 * apex TXT set read with `list-resource-record-sets --start-record-name
 * footbag.org --start-record-type TXT --max-items 1 --output json` on
 * 2026-11-19. Each value is one or more quoted 255-octet chunks; a listing with
 * no apex TXT set answers the next set in the zone instead. Values here are
 * stand-ins in the captured shape.
 */
function listing(strings: string[] | null): string {
  const quoted = (s: string) => {
    const chunks: string[] = [];
    for (let i = 0; i < s.length; i += 255) chunks.push(s.slice(i, i + 255));
    // Route 53 escapes a quote or backslash inside a character-string.
    return chunks.map((c) => `"${c.replace(/[\\"]/g, (m) => `\\${m}`)}"`).join(' ');
  };
  const set =
    strings === null
      ? {
          Name: 'google._domainkey.footbag.org.',
          Type: 'TXT',
          TTL: 300,
          ResourceRecords: [{ Value: '"v=DKIM1; k=rsa; p=MIIB"' }],
        }
      : {
          Name: 'footbag.org.',
          Type: 'TXT',
          TTL: 600,
          ResourceRecords: strings.map((s) => ({ Value: quoted(s) })),
        };
  return JSON.stringify(
    {
      ResourceRecordSets: [set],
      IsTruncated: true,
      NextRecordName: 'google._domainkey.footbag.org.',
      NextRecordType: 'TXT',
      MaxItems: '1',
    },
    null,
    4,
  );
}

const list = (xs: string[]) => `[${xs.map((x) => `"${x}"`).join(', ')}]`;

/** A values file in the production file's shape, with the apex list on one line. */
function values(apex: string[]): string {
  return [
    'environment = "production"',
    '',
    `apex_txt_records = ${list(apex)}`,
    '',
    'enable_legacy_mirror_records = true',
    `legacy_apex_spf              = "${LEGACY_SPF}"`,
    'ses_enable_mail_records     = false',
    '',
  ].join('\n');
}

interface World {
  /** The apex TXT strings Route 53 holds before the run; null for no apex set. */
  live?: string[] | null;
  /** What Route 53 holds once the stand-in apply has run; unchanged when absent. */
  after?: string[] | null;
  applyFails?: boolean;
  /** The apply exits non-zero after Route 53 has taken the change. */
  applyFailsAfterChange?: boolean;
  awsFails?: boolean;
  /** The Route 53 read fails from this call on (1 is the first read). */
  awsFailsFromCall?: number;
  zoneIdFails?: boolean;
  /** The name servers a public resolver hands out for footbag.org. */
  delegatedTo?: string[];
  digFails?: boolean;
  /** What production's read-only plan would change; nothing when absent. */
  plan?: PlannedChange[];
  /** The read-only plan cannot run. */
  planFails?: boolean;
  /** The whole-zone listing cannot be read, from the first one on. */
  listingFails?: boolean;
  /** The whole-zone listing cannot be read once the stand-in apply has run. */
  listingFailsAfterApply?: boolean;
  /** Every record set but the apex TXT once the stand-in apply has run; REST when absent. */
  restAfter?: object[];
}

/**
 * Every record set in the zone but the apex TXT set, in the JSON shape
 * `list-resource-record-sets --hosted-zone-id <id> --output json` gives
 * (a contracted output: each set's Name, Type, and TTL with ResourceRecords or
 * an AliasTarget). Values are stand-ins.
 */
const REST: object[] = [
  { Name: 'footbag.org.', Type: 'A', TTL: 60, ResourceRecords: [{ Value: '192.0.2.10' }] },
  { Name: 'footbag.org.', Type: 'MX', TTL: 3600, ResourceRecords: [{ Value: '10 mail.footbag.org.' }] },
  {
    Name: 'preview.footbag.org.',
    Type: 'A',
    AliasTarget: { HostedZoneId: 'Z2FDTNDATAQYW2', DNSName: 'd1234abcdef8.cloudfront.net.', EvaluateTargetHealth: false },
  },
  {
    Name: '_7272d2cf040b2da56147db3cfc8c7370.preview.footbag.org.',
    Type: 'CNAME',
    TTL: 300,
    ResourceRecords: [{ Value: '_0a1b2c3d4e5f.acm-validations.aws.' }],
  },
];

interface PlannedChange {
  type: string;
  address: string;
  actions: string[];
}

/** The apex record, edited in place: what adding a token plans. */
const APEX_EDIT: PlannedChange = { type: 'aws_route53_record', address: 'aws_route53_record.apex_txt', actions: ['update'] };

/** The zone's own name servers, as Terraform reports them. */
const ZONE_NS = ['ns-203.awsdns-25.com', 'ns-1500.awsdns-59.org'];
/** Name servers other than the zone's, as a resolver hands them out. */
const OTHER_NS = ['dns1.llic.net.', 'dns2.llic.net.'];

let dir: string;
let calls: string;
let tfvars: string;

function stub(name: string, body: string): string {
  const path = join(dir, 'bin', name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function world(w: World): NodeJS.ProcessEnv {
  const live = join(dir, 'live.json');
  const after = join(dir, 'after.json');
  writeFileSync(live, listing(w.live === undefined ? [LEGACY_SPF, WORKSPACE_TOKEN] : w.live));
  writeFileSync(after, readFileSync(live, 'utf-8'));
  if (w.after !== undefined) writeFileSync(after, listing(w.after));

  const rest = join(dir, 'rest.json');
  const restAfter = join(dir, 'rest-after.json');
  writeFileSync(rest, JSON.stringify(REST));
  writeFileSync(restAfter, JSON.stringify(w.restAfter ?? REST));
  const applied = join(dir, 'applied');
  const failFrom = w.awsFails ? 1 : (w.awsFailsFromCall ?? 0);
  const denied = 'echo "An error occurred (AccessDenied) when calling the ListResourceRecordSets operation" >&2; exit 254';
  const aws = stub(
    'aws',
    [
      `printf '%s\\n' "aws $*" >> ${JSON.stringify(calls)}`,
      // The whole-zone listing: every other record set, then the apex TXT set
      // as Route 53 holds it now, so the listing follows what the apply did.
      'if [[ " $* " != *" --start-record-type "* ]]; then',
      w.listingFails ? `  ${denied}` : '',
      w.listingFailsAfterApply ? `  if [[ -f ${JSON.stringify(applied)} ]]; then ${denied}; fi` : '',
      `  jq '{ResourceRecordSets: (.[0] + [.[1].ResourceRecordSets[] | select(.Name == "footbag.org." and .Type == "TXT")])}' -s ${JSON.stringify(rest)} ${JSON.stringify(live)}`,
      '  exit 0',
      'fi',
      `n=$(grep -c '^aws route53 .*--start-record-type' ${JSON.stringify(calls)})`,
      `if (( ${failFrom} > 0 && n >= ${failFrom} )); then`,
      '  echo "An error occurred (AccessDenied) when calling the ListResourceRecordSets operation" >&2; exit 254',
      'fi',
      `cat ${JSON.stringify(live)}`,
    ].join('\n'),
  );
  // The apply asks for its typed APPLY at the terminal, as the real wrapper does
  // on production, and changes nothing when it is not given.
  const apply = stub(
    'apply',
    [
      `printf '%s\\n' "apply $*" >> ${JSON.stringify(calls)}`,
      `printf "Type 'APPLY' to apply the plan shown above: " > /dev/tty`,
      'answer=""; read -r answer < /dev/tty || true',
      '[[ "$answer" == APPLY ]] || { echo "ERROR: Aborted before terraform apply. Nothing was changed." >&2; exit 1; }',
      `touch ${JSON.stringify(applied)}`,
      w.applyFails
        ? 'exit 1'
        : `cp ${JSON.stringify(after)} ${JSON.stringify(live)}; cp ${JSON.stringify(restAfter)} ${JSON.stringify(rest)}`,
      w.applyFailsAfterChange ? 'exit 1' : 'exit 0',
    ].join('\n'),
  );
  // The plan in the shape `terraform show -json` gives a saved plan; only the
  // fields the classification reads are filled.
  const planJson = JSON.stringify({
    format_version: '1.2',
    resource_changes: (w.plan ?? [APEX_EDIT]).map((c) => ({
      address: c.address,
      type: c.type,
      change: { actions: c.actions, before: null, after: null, after_unknown: {} },
    })),
  });
  const tf = stub(
    'terraform',
    [
      `printf '%s\\n' "terraform $*" >> ${JSON.stringify(calls)}`,
      'case " $* " in',
      w.zoneIdFails
        ? '  *" output -raw route53_zone_id "*) echo "Error: No outputs found." >&2; exit 1 ;;'
        : `  *" output -raw route53_zone_id "*) printf '%s' ${ZONE_ID}; exit 0 ;;`,
      `  *" output -json route53_name_servers "*) printf '%s' '${JSON.stringify(ZONE_NS)}'; exit 0 ;;`,
      w.planFails
        ? '  *" plan "*) echo "Error: No valid credential sources found" >&2; exit 1 ;;'
        : '  *" plan "*) for a in "$@"; do [[ "$a" == -out=* ]] && printf "saved-plan" > "${a#-out=}"; done; exit 0 ;;',
      `  *" show -json "*) cat <<'PLANJSON'\n${planJson}\nPLANJSON\n    exit 0 ;;`,
      'esac',
      'exit 1',
    ].join('\n'),
  );
  // `dig +short` answers one name server per line, each with its trailing dot.
  const dig = stub(
    'dig',
    [
      `printf '%s\\n' "dig $*" >> ${JSON.stringify(calls)}`,
      w.digFails
        ? 'echo ";; connection timed out; no servers could be reached" >&2; exit 9'
        : `printf '%s\\n' ${(w.delegatedTo ?? ZONE_NS.map((n) => `${n.toUpperCase()}.`)).map((n) => JSON.stringify(n)).join(' ')}`,
    ].join('\n'),
  );

  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    ...awsIdentityStubEnv(dir),
    HOME: home,
    TF_OUTPUT_BIN: tf,
    ADD_APEX_TXT_AWS_BIN: aws,
    ADD_APEX_TXT_DIG_BIN: dig,
    ADD_APEX_TXT_APPLY_CMD: apply,
    ADD_APEX_TXT_TFVARS: tfvars,
  };
}

/** One shell word, every byte passed through as given, control characters included. */
const shellWord = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;

/** Runs the script at a pseudo-terminal, typing `answers` at it. */
function run(w: World, args: string[], answers: string[] = ['APPLY']) {
  const env = world(w);
  const inner = ['bash', SCRIPT, ...args].map(shellWord).join(' ');
  const res = spawnAtTerminal(inner, { env, typed: answers.map((a) => `${a}\n`).join('') });
  return {
    status: res.status,
    // The pseudo-terminal ends lines with CR LF.
    out: `${res.stdout ?? ''}${res.stderr ?? ''}`.replace(/\r/g, ''),
    calls: existsSync(calls) ? readFileSync(calls, 'utf-8').trim().split('\n') : [],
    tfvars: existsSync(tfvars) ? readFileSync(tfvars, 'utf-8') : '',
  };
}

const search = (token = SEARCH_TOKEN) => ['--target', 'production', '--provider', 'search-console', '--token', token];
const postmaster = (token = POSTMASTER_TOKEN) => ['--target', 'production', '--provider', 'postmaster', '--token', token];
const both = () => [...search(), '--provider', 'postmaster', '--token', POSTMASTER_TOKEN];
const applies = (c: string[]) => c.filter((x) => x.startsWith('apply '));
/** The apex TXT reads; the whole-zone listing is counted apart. */
const routeReads = (c: string[]) => c.filter((x) => x.startsWith('aws route53 ') && x.includes('--start-record-type'));
const listingReads = (c: string[]) => c.filter((x) => x.startsWith('aws route53 ') && !x.includes('--start-record-type'));
const plans = (c: string[]) => c.filter((x) => /^terraform .* plan /.test(x));

beforeEach(() => {
  dir = createScratchDir('add-apex-txt-token');
  mkdirSync(join(dir, 'bin'), { recursive: true });
  calls = join(dir, 'calls');
  tfvars = join(dir, 'production.tfvars');
  writeFileSync(tfvars, values([WORKSPACE_TOKEN]));
});

afterEach(() => {
  removeScratch(dir);
});

describe('add-apex-txt-token.sh: arguments', () => {
  it('refuses any target but production, reading and changing nothing', () => {
    const r = run({}, ['--target', 'staging', '--provider', 'search-console', '--token', SEARCH_TOKEN]);
    // Defect caught: a run named for another environment goes on to read and
    // apply production's zone.
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
  });

  it('refuses a Search Console token without Google\'s prefix, and takes a Postmaster token without one', () => {
    const bare = run({}, search('S'.repeat(43)));
    // Defect caught: a string Google never matches is published and the
    // property never verifies, with nothing saying why.
    expect(bare.status).toBe(2);
    expect(bare.out).toMatch(/google-site-verification=<value>/);
    expect(bare.calls).toEqual([]);

    const pm = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, POSTMASTER_TOKEN] }, postmaster());
    // Defect caught: the prefix check is applied to every provider, so a
    // Postmaster token in its own format can never be published.
    expect(pm.status, pm.out).toBe(0);
  });

  it('refuses an unknown or missing provider, since the provider decides the token check', () => {
    const unknown = run({}, ['--target', 'production', '--provider', 'bing', '--token', POSTMASTER_TOKEN]);
    // Defect caught: a token for a provider the script has no rule for is
    // published unchecked, under a name nobody can trace later.
    expect(unknown.status).toBe(2);
    expect(unknown.out).toMatch(/--provider must be search-console or postmaster/);
    const missing = run({}, ['--target', 'production', '--token', POSTMASTER_TOKEN]);
    expect(missing.status).toBe(2);
    expect(missing.out).toMatch(/--provider is required/);
    expect(missing.calls).toEqual([]);
  });

  it('refuses an SPF string in any letter case, which would give the domain two SPF policies', () => {
    // SPF's version tag is matched without regard to case by receivers.
    for (const spf of ['v=spf1 include:example.com ~all', 'V=SPF1 include:example.com ~all']) {
      const r = run({}, postmaster(spf));
      // Defect caught: a second SPF string is published beside the record's own,
      // and receivers then treat the domain as having no SPF policy.
      expect(r.status, spf).toBe(2);
      expect(r.out, spf).toMatch(/SPF string/);
      expect(r.calls, spf).toEqual([]);
    }
  });

  it('refuses a token padded with spaces or carrying a control character', () => {
    const padded = run({}, postmaster(` ${POSTMASTER_TOKEN}`));
    // Defect caught: a pasted token with a stray space is published as a string
    // the provider never matches, and verification fails with no reason given.
    expect(padded.status).toBe(2);
    expect(padded.out).toMatch(/starts or ends with a space/);
    const control = run({}, postmaster(`${POSTMASTER_TOKEN}\u0007`));
    // Defect caught: a control character reaches the values file and the zone.
    expect(control.status).toBe(2);
    expect(control.out).toMatch(/--token carries a control character/);
    expect(control.calls).toEqual([]);
  });

  it('refuses a token carrying a quote, which would break out of its list', () => {
    const r = run({}, postmaster('pm-token" , "injected'));
    // Defect caught: the token closes its quote in the values file and writes
    // an extra string the operator never typed.
    expect(r.status).toBe(2);
    expect(r.calls).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
  });

  it('takes a token of exactly one TXT string and refuses one octet more', () => {
    // A TXT character-string holds at most 255 octets, the bound the script states.
    const longest = `pm=${'x'.repeat(252)}`;
    expect(longest).toHaveLength(255);
    const ok = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, longest] }, postmaster(longest));
    // Defect caught: a token at the limit is refused, or one past it is written
    // as a string Route 53 splits into chunks the provider never matches.
    expect(ok.status, ok.out).toBe(0);

    const tooLong = run({}, postmaster(`${longest}x`));
    expect(tooLong.status).toBe(2);
    expect(tooLong.out).toMatch(/at most 255/);
  });
});

describe('add-apex-txt-token.sh: only once footbag.org is delegated to the zone', () => {
  it('refuses while a resolver hands out other name servers, reading and changing nothing', () => {
    const r = run({ delegatedTo: OTHER_NS }, search());
    // Defect caught: a token is published in a zone the world does not read,
    // so the provider's own check never finds it and the run reports success.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/not yet delegated to the Route 53 zone/);
    expect(r.out).toMatch(/dns1\.llic\.net/);
    expect(routeReads(r.calls)).toEqual([]);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
  });

  it('refuses when a resolver hands out only some of the zone\'s name servers', () => {
    const r = run({ delegatedTo: [`${ZONE_NS[0]}.`] }, search());
    // Defect caught: an overlap is read as delegated, so a half-done
    // registrar change lets the token through before the move has landed.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/not yet delegated/);
    expect(applies(r.calls)).toEqual([]);
  });

  it('refuses when the resolver cannot be asked, rather than taking silence as delegated', () => {
    const r = run({ digFails: true }, search());
    // Defect caught: a failed lookup reads as an empty answer that is never
    // compared, and the run goes on before the move.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/could not ask 8\.8\.8\.8 who serves footbag\.org/);
    expect(routeReads(r.calls)).toEqual([]);
  });
});

describe('add-apex-txt-token.sh: the values file must match Route 53', () => {
  it('refuses when Route 53 serves a string the values file does not list, changing nothing', () => {
    const r = run({ live: [LEGACY_SPF, WORKSPACE_TOKEN, 'other-provider=abc'] }, search());
    // Defect caught: the apply publishes the values file's list and drops a
    // token the zone serves, withdrawing that provider's proof of ownership.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/disagree about the apex TXT strings/);
    expect(r.out).toMatch(/other-provider=abc/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
  });

  it('refuses when Route 53 already serves the token but the values file does not list it', () => {
    const r = run({ live: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN] }, search());
    // Defect caught: the run reports nothing to do while the values file still
    // omits the token, so the next apply removes it from the zone.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/disagree about the apex TXT strings/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
  });

  it('refuses, changing nothing, when Route 53 serves a string carrying a quote', () => {
    writeFileSync(tfvars, values([WORKSPACE_TOKEN, 'odd"value']));
    const r = run({ live: [LEGACY_SPF, WORKSPACE_TOKEN, 'odd"value'] }, search());
    // Defect caught: a served string breaks out of its quotes in the rewritten
    // list, and the values file no longer parses, or parses as something else.
    // The values file cannot carry such a string as Route 53 does, so the two
    // never agree and the drift refusal is the guard that stops it.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/disagree about the apex TXT strings/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, 'odd"value']));
  });

  it('refuses when there is no values file, rather than creating an empty one', () => {
    rmSync(tfvars);
    const r = run({}, search());
    // Defect caught: a new values file with only the token is written and
    // applied, dropping every string the zone serves.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/does not exist/);
    expect(existsSync(tfvars)).toBe(false);
    expect(applies(r.calls)).toEqual([]);
  });

  it('stops before reading Route 53 when the zone id cannot be read', () => {
    const r = run({ zoneIdFails: true }, search());
    // Defect caught: the listing runs against an empty zone id, and its error
    // hides that the tree's outputs are unreadable.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/could not read route53_zone_id/);
    expect(routeReads(r.calls)).toEqual([]);
  });

  it('reads a string Route 53 stores in several chunks as the one string the values file lists', () => {
    const long = `dkim-like=${'k'.repeat(300)}`;
    writeFileSync(tfvars, values([WORKSPACE_TOKEN, long]));
    const r = run({ live: [LEGACY_SPF, WORKSPACE_TOKEN, long], after: [LEGACY_SPF, WORKSPACE_TOKEN, long, SEARCH_TOKEN] }, search());
    // Defect caught: a string longer than one chunk reads as a different string,
    // so every run against a zone holding one is refused as drift.
    expect(r.status, r.out).toBe(0);
    expect(r.tfvars).toContain(`"${long}"`);
  });

  it('refuses when Route 53 holds no apex TXT set, rather than reading the next set as the apex', () => {
    const r = run({ live: null }, search());
    // Defect caught: the listing's next set (a DKIM key) is taken for the apex,
    // and the run writes a list built from the wrong name.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/holds no TXT set at footbag\.org/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
  });

  it('stops with the CLI\'s own words when Route 53 cannot be read', () => {
    const r = run({ awsFails: true }, search());
    // Defect caught: a failed read is taken as an empty zone, so the run either
    // refuses for the wrong reason or writes a list that drops every string.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/could not read the apex TXT set from Route 53/);
    expect(r.out).toMatch(/AccessDenied/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
  });
});

describe('add-apex-txt-token.sh --status: the Search Console token kept in the zone', () => {
  const status = ['--target', 'production', '--provider', 'search-console', '--status'];

  it('passes when the zone serves the token and the values file lists exactly what it serves, writing and applying nothing', () => {
    // Defect caught: the sitting asks whether Search Console still shows the
    // domain verified, when the zone can be read.
    writeFileSync(tfvars, values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
    const r = run({ live: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN] }, status, []);
    expect(r.status, r.out).toBe(0);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
  });

  it('fails when the zone serves no Google site-verification string', () => {
    // Defect caught: a token dropped from the zone, which unverifies the
    // domain at Google's next check, reads as kept.
    writeFileSync(tfvars, values([POSTMASTER_TOKEN]));
    const r = run({ live: [LEGACY_SPF, POSTMASTER_TOKEN] }, status, []);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/serves no Google site-verification token/);
  });

  it('fails when the values file no longer lists a token the zone serves', () => {
    // Defect caught: the next routine apply would remove the token, and the
    // check passed it the day before.
    const r = run({ live: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN] }, status, []);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/values file and the zone disagree/);
    expect(applies(r.calls)).toEqual([]);
  });

  it.each([
    ['a token', [...status, '--token', SEARCH_TOKEN]],
    ['another provider', ['--target', 'production', '--provider', 'postmaster', '--status']],
  ])('refuses --status given %s', (_label, args) => {
    // Defect caught: a status read taken to write, or to vouch for a token it
    // cannot tell apart in the zone.
    const r = run({}, args, []);
    expect(r.status).toBe(2);
    expect(routeReads(r.calls)).toEqual([]);
  });
});

describe('add-apex-txt-token.sh: writing, applying and reading back', () => {
  it('adds the token beside every string already served, applies records only, and proves it from Route 53', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN] }, search());
    // Defect caught: the token replaces the list rather than joining it, the
    // apply is not limited to record changes, or success is claimed without a
    // read-back.
    expect(r.status, r.out).toBe(0);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
    expect(applies(r.calls)).toEqual(['apply --target production --dns-records-only']);
    expect(routeReads(r.calls)).toHaveLength(2);
    // The read-back comes after the apply.
    expect(r.calls.lastIndexOf(routeReads(r.calls)[1])).toBeGreaterThan(r.calls.indexOf(applies(r.calls)[0]));
    expect(r.calls.at(-2)).toMatch(/^aws route53 list-resource-record-sets --hosted-zone-id Z0TESTZONE /);
    expect(r.out).toMatch(/PASS: Route 53 serves the search-console token/);
  });

  it('changes nothing on a repeat run, asking for no confirmation', () => {
    writeFileSync(tfvars, values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
    const r = run({ live: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN] }, search(), []);
    // Defect caught: a re-run adds the token twice or asks to apply a plan that
    // carries nothing, teaching the operator to type through the prompt.
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/already serves every token given/);
    expect(applies(r.calls)).toEqual([]);
    expect(plans(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
  });

  it('asks for one APPLY in the whole run, the apply\'s, after the plan', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN, POSTMASTER_TOKEN] }, both());
    // Defect caught: the operator types APPLY for the values file and again for
    // the apply, for one change, and learns to type through prompts.
    expect(r.status, r.out).toBe(0);
    expect(r.out.match(/Type 'APPLY'/g)).toHaveLength(1);
    // The values-file change is still shown before the file is written.
    expect(r.out.indexOf(`+apex_txt_records = `)).toBeLessThan(r.out.indexOf("Type 'APPLY'"));
  });

  it('leaves the values file byte for byte as it was when the apply\'s APPLY is declined', () => {
    const before = values([WORKSPACE_TOKEN]);
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN] }, search(), ['no']);
    // Defect caught: the values file, written before the one confirmation, keeps
    // a token nobody confirmed, for the next routine apply to publish unchecked.
    expect(r.status).toBe(1);
    expect(r.tfvars).toBe(before);
    expect(r.out.match(/Type 'APPLY'/g)).toHaveLength(1);
    expect(r.out).toMatch(/so the values file was restored and no token was published/);
  });

  it('restores the values file when the apply fails and Route 53 is unchanged', () => {
    const r = run({ applyFails: true }, search());
    // Defect caught: a refused or failed apply leaves the token in the values
    // file, so the next routine apply publishes it unchecked and every later run
    // of this script refuses as drift.
    expect(r.status).toBe(1);
    expect(applies(r.calls)).toHaveLength(1);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
    expect(r.out).toMatch(/so the values file was restored and no token was published/);
  });

  it('keeps the values file when the apply failed after Route 53 changed, and says so', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN], applyFailsAfterChange: true }, both());
    // Defect caught: a partial apply is undone in the values file while Route 53
    // already serves part of it, so the file no longer records what the zone
    // serves and the next apply withdraws a published token.
    expect(r.status).toBe(1);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN, POSTMASTER_TOKEN]));
    expect(r.out).toMatch(/the apply did not complete \(exit 1\), and Route 53 does not serve every token; the values file keeps them/);
  });

  it('fails when the apply completes but Route 53 does not serve the token', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN] }, search());
    // Defect caught: the run trusts the apply's exit and reports a token
    // published that Route 53 does not hold.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/FAIL: the apply completed but Route 53 does not serve every token/);
    expect(r.out).not.toMatch(/PASS/);
  });

  it('fails when Route 53 serves only a string that contains the token', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, `${SEARCH_TOKEN}-old`] }, search());
    // Defect caught: a near-match passes the read-back, so a token the provider
    // never matches is reported as published.
    expect(r.status).toBe(1);
    expect(r.out).not.toMatch(/PASS/);
  });

  it('fails when the read-back cannot reach Route 53, rather than reporting the token served', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN], awsFailsFromCall: 2 }, search());
    // Defect caught: an unreadable answer is taken as success, so a run proves
    // nothing yet reports the token published.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/could not read the apex TXT set back/);
    expect(r.out).not.toMatch(/PASS/);
  });

  it('passes with a warning when the apply exits non-zero but Route 53 serves the token', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN], applyFailsAfterChange: true }, search());
    // Defect caught: the apply's non-zero exit is dropped from the closing
    // report, so a problem it hit after publishing is never read.
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/the apply ended with exit 1, but Route 53 serves the token/);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
  });

  it('finishes a run stopped between the write and the apply, applying without writing again', () => {
    writeFileSync(tfvars, values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN] }, search());
    // Defect caught: the half-done state is refused as drift, so the operator
    // has to edit the values file by hand to get out of it.
    expect(r.status, r.out).toBe(0);
    expect(applies(r.calls)).toEqual(['apply --target production --dns-records-only']);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
  });
});

describe('add-apex-txt-token.sh: several providers in one sitting', () => {
  it('writes every token in one values-file change and publishes them in one apply, proving each', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN, POSTMASTER_TOKEN] }, both());
    // Defect caught: the second provider needs a second sitting, two more typed
    // words and a second apply, or one token is written and the other dropped.
    expect(r.status, r.out).toBe(0);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN, POSTMASTER_TOKEN]));
    expect(applies(r.calls)).toEqual(['apply --target production --dns-records-only']);
    expect(r.out.match(/Type 'APPLY'/g)).toHaveLength(1);
    expect(r.out).toMatch(/PASS: Route 53 serves the search-console token/);
    expect(r.out).toMatch(/PASS: Route 53 serves the postmaster token/);
  });

  it('fails, naming the provider, when Route 53 serves only some of the tokens', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN] }, both());
    // Defect caught: one token's PASS stands for the whole run, and the other
    // provider's verification never succeeds with nothing saying why.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/FAIL: Route 53 does not serve the postmaster token/);
    expect(r.out).not.toMatch(/is unchanged by this run/);
  });

  it('finishes a stopped run that wrote one token when the next run names both, writing only the other', () => {
    // A run for Search Console alone wrote its token and stopped before the apply.
    writeFileSync(tfvars, values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN, POSTMASTER_TOKEN] }, both());
    // Defect caught: the half-done state reads as drift and is refused, or the
    // token already in the file is written a second time.
    expect(r.status, r.out).toBe(0);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN, POSTMASTER_TOKEN]));
    expect(applies(r.calls)).toHaveLength(1);
  });

  it('refuses a provider named twice and a provider without its token, reading nothing', () => {
    const twice = run({}, [...search(), '--provider', 'search-console', '--token', `google-site-verification=${'T'.repeat(43)}`]);
    // Defect caught: two tokens for one provider are both published, and which
    // one the provider was shown is left to chance.
    expect(twice.status).toBe(2);
    expect(twice.out).toMatch(/--provider search-console is given twice/);
    const unpaired = run({}, [...search(), '--provider', 'postmaster']);
    // Defect caught: a provider with no token is silently dropped, and the
    // operator believes it was published.
    expect(unpaired.status).toBe(2);
    expect(unpaired.out).toMatch(/one --token for each --provider/);
    expect(twice.calls).toEqual([]);
    expect(unpaired.calls).toEqual([]);
  });

  it('checks every token, refusing the run when any one is malformed', () => {
    const r = run({}, [...search(), '--provider', 'postmaster', '--token', 'v=spf1 include:example.com ~all']);
    // Defect caught: only the first token is checked, so a bad second one is
    // published beside a good one.
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/SPF string/);
    expect(r.calls).toEqual([]);
  });
});

describe('add-apex-txt-token.sh: nothing pending in production but DNS records', () => {
  it('refuses before writing or asking anything when production holds a change that is not a record', () => {
    const r = run(
      { plan: [APEX_EDIT, { type: 'aws_cloudwatch_metric_alarm', address: 'aws_cloudwatch_metric_alarm.disk', actions: ['create'] }] },
      search(),
      [],
    );
    // Defect caught: the operator types APPLY for the values file, then the
    // apply refuses the backlog, and the run unwinds with no command to clear it.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/create {2}aws_cloudwatch_metric_alarm\.disk/);
    expect(r.out).toMatch(
      /production has unapplied changes besides DNS records; run bash scripts\/terraform-apply-all\.sh --target production first\. Nothing has changed\./,
    );
    expect(r.out).not.toMatch(/Type 'APPLY'/);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
    expect(applies(r.calls)).toEqual([]);
    // Read-only: no state lock taken.
    expect(plans(r.calls)).toHaveLength(1);
    expect(plans(r.calls)[0]).toMatch(/ -lock=false /);
  });

  it('refuses a plan that would replace a record, which the records-only apply refuses too', () => {
    const r = run({ plan: [{ ...APEX_EDIT, actions: ['delete', 'create'] }] }, search(), []);
    // Defect caught: a replacement, which takes the apex out of the zone for a
    // moment, slips past the check and is refused only after the confirmations.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/replaces or removes a DNS record/);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
    expect(applies(r.calls)).toEqual([]);
  });

  it('refuses, with terraform\'s own words, when the plan cannot run', () => {
    const r = run({ planFails: true }, search(), []);
    // Defect caught: a failed plan reads as an empty one, and the run writes and
    // applies against a tree it never read.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/No valid credential sources found/);
    expect(r.out).toMatch(/could not plan terraform\/production/);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN]));
    expect(applies(r.calls)).toEqual([]);
  });
});

describe('add-apex-txt-token.sh: the rest of the zone is unchanged by the run', () => {
  it('lists the whole zone once before anything is written and once after the apply, and passes when they agree', () => {
    // Route 53 may list the same record sets in another order; only content counts.
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN], restAfter: [...REST].reverse() }, search());
    // Defect caught: the run proves the token served but never looks at the
    // rest of the zone, or takes its baseline after the apply, so a record the
    // apply changed is part of what it is compared against.
    expect(r.status, r.out).toBe(0);
    const listings = listingReads(r.calls);
    expect(listings).toHaveLength(2);
    for (const l of listings) expect(l).toMatch(/^aws route53 list-resource-record-sets --hosted-zone-id Z0TESTZONE --output json$/);
    const applyAt = r.calls.indexOf(applies(r.calls)[0]);
    expect(r.calls.indexOf(listings[0])).toBeLessThan(applyAt);
    expect(r.calls.lastIndexOf(listings[1])).toBeGreaterThan(applyAt);
    expect(r.out).toMatch(/every record set in Z0TESTZONE other than the apex TXT set is unchanged by this run/);
  });

  it('fails, naming the record set, when the zone changed anywhere but the apex TXT set, though the token is served', () => {
    const [apexA, mx, preview, validation] = REST as Array<Record<string, unknown>>;
    const changed: Array<[string, object[], RegExp]> = [
      ['a record set removed', [apexA!, mx!, validation!], /-.*preview\.footbag\.org/],
      ['a record set added', [...REST, { Name: 'new.footbag.org.', Type: 'A', TTL: 300, ResourceRecords: [{ Value: '192.0.2.99' }] }], /\+.*new\.footbag\.org/],
      ['a lifetime changed', [{ ...apexA!, TTL: 300 }, mx!, preview!, validation!], /\+.*"TTL":300/],
    ];
    for (const [label, restAfter, shown] of changed) {
      const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN], restAfter }, search());
      // Defect caught: an apply that also removed, added or altered another
      // record reads DONE because the apex token is there.
      expect(r.status, label).toBe(1);
      expect(r.out, label).toMatch(/PASS: Route 53 serves the search-console token/);
      expect(r.out, label).toMatch(/the zone changed outside the apex TXT set while this run applied/);
      expect(r.out, label).toMatch(shown);
    }
  });

  it('fails when the apex TXT set lost a string it served before, though the token is served', () => {
    const r = run({ after: [LEGACY_SPF, SEARCH_TOKEN] }, search());
    // Defect caught: the apply publishes the token and drops another
    // provider's, withdrawing that provider's proof of ownership, and the run
    // reads DONE because its own token is there.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/PASS: Route 53 serves the search-console token/);
    expect(r.out).toMatch(/apex TXT set does not hold exactly what it held before this run plus the tokens/);
  });

  it('refuses, writing and applying nothing, when the zone cannot be listed before the write', () => {
    const before = readFileSync(tfvars, 'utf-8');
    const r = run({ listingFails: true }, search());
    // Defect caught: a failed listing read as an empty zone, so the token is
    // published with no baseline to judge the apply against.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/could not list the record sets/);
    expect(r.out).toMatch(/AccessDenied/);
    expect(applies(r.calls)).toEqual([]);
    expect(r.tfvars).toBe(before);
  });

  it('fails, keeping the published token, when the zone cannot be listed after the apply', () => {
    const r = run({ after: [LEGACY_SPF, WORKSPACE_TOKEN, SEARCH_TOKEN], listingFailsAfterApply: true }, search());
    // Defect caught: an unreadable listing after the apply is taken as "nothing
    // else changed", or the values file is rolled back under a published token.
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/could not list the record sets of Z0TESTZONE after the apply/);
    expect(r.out).not.toMatch(/is unchanged by this run/);
    expect(r.tfvars).toBe(values([WORKSPACE_TOKEN, SEARCH_TOKEN]));
  });
});
