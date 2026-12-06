/**
 * scripts/verify-zone-mirror.sh — the mirror answers what the legacy zone answers.
 *
 * The gate that releases the registrar change asks for every name verified as
 * served from the new nameservers against a committed capture of the old zone.
 * This script is that measurement, so what it must never do is report a match it
 * did not establish.
 *
 * Several cases pin normalisations that a working version got wrong, each of
 * which produced a false difference against a zone that was correct: comparing
 * one captured line against a whole served record set, so every multi-value set
 * read as a mismatch; comparing names case-sensitively, when DNS names are not
 * and the providers' spellings differ; and folding a lookup failure into the
 * answer, so a dropped packet was reported as the zone serving the wrong value.
 *
 * The rest pin the opposite and worse family, where the script reported a PASS it
 * had not earned. All three were reproduced against the real script before these
 * were written: pointed at a caching resolver it compared the legacy zone against
 * a capture of itself and scored better than the genuine run; given a capture in
 * another zone-file dialect it parsed zero records and passed; and folding case
 * over a text value it would have certified a mirror that lowercased the Google
 * site-verification token, which is the proof of ownership the Workspace recovery
 * path rests on.
 *
 * A comparison tool that turns a timeout into a difference is merely noisy. One
 * that turns a timeout, a wrong server, an unreadable capture or a destroyed
 * token into a match is the failure this whole gate exists to prevent.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const SCRIPT = join(process.cwd(), 'scripts/verify-zone-mirror.sh');

const TOKEN = 'google-site-verification=WPyKAx6yf5JX7FuFKbDx5FWSwm7EI2g9r9erW_SxOQI';

const CAPTURE = [
  'footbag.org.\t720\tIN\tSOA\tdns1.example.net. hostmaster.example.net. 1 2 3 4 5',
  'footbag.org.\t720\tIN\tNS\tdns1.example.net.',
  'footbag.org.\t86400\tIN\tMX\t10 mail1.footbag.org.',
  'footbag.org.\t86400\tIN\tMX\t20 mail2.example.net.',
  'footbag.org.\t720\tIN\tA\t198.51.100.10',
  `footbag.org.\t720\tIN\tTXT\t"${TOKEN}"`,
  'footbag.org.\t720\tIN\tSPF\t"v=spf1 a mx ~all"',
  'g.footbag.org.\t720\tIN\tMX\t10 ASPMX.L.GOOGLE.COM.',
  'www.footbag.org.\t720\tIN\tCNAME\tfootbag.org.',
  '',
].join('\n');

/** The record sets the mirror holds, as a listing answers: name then type. */
const MIRROR_LISTING = [
  'footbag.org.\tSOA',
  'footbag.org.\tNS',
  'footbag.org.\tMX',
  'footbag.org.\tA',
  'footbag.org.\tTXT',
  'g.footbag.org.\tMX',
  'www.footbag.org.\tA',
].join('\n');

function stub(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`, 'utf-8');
  chmodSync(path, 0o755);
  return path;
}

type Opts = {
  capture?: string;
  listing?: string;
  awsBody?: string;
  args?: string[];
  /** Appended to the default arguments, which name the harness's own capture. */
  extraArgs?: string[];
};

function run(
  digBody: string,
  opts: Opts = {},
): { exitCode: number; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'footbag-test-zonemirror-'));
  try {
    const capture = join(dir, 'footbag.org.zone');
    writeFileSync(capture, opts.capture ?? CAPTURE, 'utf-8');
    const dig = stub(dir, 'dig', digBody);
    const aws = stub(
      dir,
      'aws',
      opts.awsBody ?? `cat <<'EOF'\n${opts.listing ?? MIRROR_LISTING}\nEOF`,
    );
    const args = opts.args ?? [
      '--capture',
      capture,
      '--nameserver',
      'ns-1.example.net',
      '--zone-id',
      'Z0TEST',
      ...(opts.extraArgs ?? []),
    ];
    const r = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf-8',
      env: { ...process.env, FOOTBAG_DIG_BIN: dig, FOOTBAG_AWS_BIN: aws },
      ...SPAWN_GUARD,
    });
    return { exitCode: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Answers every name correctly, in the spelling a real server uses: lower case
 *  for names, whole record set per query, tab-separated, behind the comment
 *  header dig prints when +comments is asked for. The aa flag is what marks the
 *  answer authoritative, and the script refuses a server that does not set it. */
const FAITHFUL = `
name="\${@: -2:1}"; type="\${@: -1}"
echo ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1"
echo ";; flags: qr aa rd; QUERY: 1, ANSWER: 1, AUTHORITY: 0"
case "\$name \$type" in
  "footbag.org. SOA") echo -e "footbag.org.\\t900\\tIN\\tSOA\\tns-1.example.net. a.example.net. 1 2 3 4 5" ;;
  "footbag.org. MX") echo -e "footbag.org.\\t60\\tIN\\tMX\\t10 mail1.footbag.org.\\nfootbag.org.\\t60\\tIN\\tMX\\t20 mail2.example.net." ;;
  "footbag.org. A") echo -e "footbag.org.\\t60\\tIN\\tA\\t198.51.100.10" ;;
  "footbag.org. TXT") echo -e "footbag.org.\\t60\\tIN\\tTXT\\t\\"${TOKEN}\\"" ;;
  "g.footbag.org. MX") echo -e "g.footbag.org.\\t60\\tIN\\tMX\\t10 AsPmx.L.Google.CoM." ;;
  "www.footbag.org. CNAME") echo "" ;;
  "www.footbag.org. A") echo -e "www.footbag.org.\\t60\\tIN\\tA\\t198.51.100.10" ;;
  "footbag.org. CAA") echo -e "footbag.org.\\t300\\tIN\\tCAA\\t0 issue \\"amazon.com\\"\\nfootbag.org.\\t300\\tIN\\tCAA\\t0 issuewild \\";\\"" ;;
  *) echo "" ;;
esac`;

describe('verify-zone-mirror.sh', () => {
  it('passes a mirror that serves every captured value', () => {
    const r = run(FAITHFUL);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/\[zone-mirror\] pass/);
    expect(r.stdout).toMatch(/differing: 0/);
  });

  // The count is not the artifact. A capture that silently lost ten names still
  // reports a pass, with the total moving and nothing naming what went, so the
  // report names every set it verified rather than summing them.
  it('names every record set it verified rather than only counting them', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).toMatch(/IDENTICAL footbag\.org\. MX/);
    expect(r.stdout).toMatch(/IDENTICAL footbag\.org\. A/);
    expect(r.stdout).toMatch(/IDENTICAL g\.footbag\.org\. MX/);
  });

  // Both numbers appear because they differ, and the gate's figure is the first.
  it('states the name count and the name-and-type count separately', () => {
    const r = run(FAITHFUL);
    // Three names, six sets: the apex carries NS, MX, A and TXT between them.
    // The two numbers differing is the whole reason both are printed.
    expect(r.stdout).toMatch(/names compared: +3/);
    expect(r.stdout).toMatch(/name\+type sets: +6/);
  });

  it('records the capture by content as well as by path', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).toMatch(/capture sha: +[0-9a-f]{64}/);
  });

  // A record set is one answer. Comparing a captured line against the whole set
  // reports every multi-value name as a difference.
  it('compares a multi-value record set as a set rather than line by line', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).not.toMatch(/DIFFERS {3}footbag\.org\. MX/);
  });

  // Order is not meaning: a server may answer a set in any order.
  it('compares a record set irrespective of the order it is answered in', () => {
    const reversed = FAITHFUL.replace(
      '"footbag.org. MX") echo -e "footbag.org.\\t60\\tIN\\tMX\\t10 mail1.footbag.org.\\nfootbag.org.\\t60\\tIN\\tMX\\t20 mail2.example.net." ;;',
      '"footbag.org. MX") echo -e "footbag.org.\\t60\\tIN\\tMX\\t20 mail2.example.net.\\nfootbag.org.\\t60\\tIN\\tMX\\t10 mail1.footbag.org." ;;',
    );
    const r = run(reversed);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
  });

  // DNS names are case-insensitive and the capture carries the provider's
  // upper-case spelling.
  it('does not report a difference on letter case in a name-valued record', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).not.toMatch(/DIFFERS {3}g\.footbag\.org\./);
  });

  // The other half of that, and the one that matters. Case folding applied to
  // every value would certify a mirror that destroyed the Google
  // site-verification token by lowercasing it.
  it('does report a difference when a text value changes case', () => {
    const lowered = FAITHFUL.replace(TOKEN, TOKEN.toLowerCase());
    const r = run(lowered);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toMatch(/DIFFERS {3}footbag\.org\. TXT/);
  });

  // A value over 255 bytes is split into several character strings on the wire,
  // and Route 53 requires the split. The pieces join with nothing between them.
  it('treats a text value split into character strings as the same value', () => {
    const head = TOKEN.slice(0, 20);
    const tail = TOKEN.slice(20);
    const split = FAITHFUL.replace(
      `\\"${TOKEN}\\"`,
      `\\"${head}\\" \\"${tail}\\"`,
    );
    const r = run(split);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/DIFFERS {3}footbag\.org\. TXT/);
  });

  // A long text record is written across lines in parentheses. A parser that
  // splits on newlines drops the continuation, so the key material is never
  // compared and the first line alone reports a difference against a mirror that
  // is right.
  it('reads a capture whose text record is wrapped across lines', () => {
    const wrapped = CAPTURE.replace(
      `footbag.org.\t720\tIN\tTXT\t"${TOKEN}"`,
      `footbag.org.\t720\tIN\tTXT\t( "${TOKEN.slice(0, 20)}"\n\t"${TOKEN.slice(20)}" )`,
    );
    const r = run(FAITHFUL, { capture: wrapped });
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/IDENTICAL footbag\.org\. TXT/);
  });

  // After the move, provider verification tokens are added to the apex text
  // record and the legacy capture never carries them. Each such string is
  // listed by the caller; only a listed addition is excused.
  describe('apex text strings added after the capture', () => {
    const ADDED = 'google-site-verification=Zq0addedAfterTheMoveToken000000000000000000';
    const withAdded = FAITHFUL.replace(
      `IN\\tTXT\\t\\"${TOKEN}\\""`,
      `IN\\tTXT\\t\\"${TOKEN}\\"\\nfootbag.org.\\t60\\tIN\\tTXT\\t\\"${ADDED}\\""`,
    );

    it('the stand-in really serves the added string', () => {
      // Guards the cases below: a replacement that matched nothing would make
      // every one of them pass against an unchanged answer.
      expect(withAdded).not.toBe(FAITHFUL);
      expect(withAdded).toContain(ADDED);
    });

    it('accepts a served addition the caller listed, and names it as expected', () => {
      // Defect caught: once the Search Console and Postmaster tokens are in,
      // every re-sync fails its own check and the mirror can no longer be
      // proved, though it answers exactly what was intended.
      const r = run(withAdded, { extraArgs: ['--allow-apex-txt', ADDED] });
      expect(r.exitCode, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/EXPECTED {2}footbag\.org\. TXT .*1 listed addition/);
      expect(r.stdout).not.toMatch(/DIFFERS/);
    });

    it('still fails on an addition nobody listed', () => {
      // Defect caught: an allowance that excuses any extra apex string, so a
      // string nobody put there passes as a planned token.
      const r = run(withAdded, { extraArgs: ['--allow-apex-txt', `${ADDED}x`] });
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout).toMatch(/DIFFERS {3}footbag\.org\. TXT/);
    });

    it('still fails when a captured string goes missing, even one the caller listed', () => {
      // Defect caught: listing the values file's strings, which also carry the
      // legacy token, excuses that token's loss, which withdraws the proof of
      // ownership Workspace recovery rests on.
      const lost = FAITHFUL.replace(`\\"${TOKEN}\\"`, `\\"${ADDED}\\"`);
      expect(lost).not.toBe(FAITHFUL);
      const r = run(lost, { extraArgs: ['--allow-apex-txt', ADDED, '--allow-apex-txt', TOKEN] });
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout).toMatch(/DIFFERS {3}footbag\.org\. TXT/);
    });

    it('refuses an empty allowance rather than treating it as nothing to allow', () => {
      const r = run(FAITHFUL, { extraArgs: ['--allow-apex-txt', ''] });
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toMatch(/--allow-apex-txt requires/);
    });
  });

  it('reports a genuine difference and fails', () => {
    const wrong = FAITHFUL.replace('198.51.100.10', '203.0.113.99');
    const r = run(wrong);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toMatch(/DIFFERS {3}footbag\.org\. A/);
    expect(r.stderr).toMatch(/answer differently/);
  });

  // The case this gate exists for: a lookup that did not complete must never be
  // compared as an answer, in either direction.
  it('treats a timed-out lookup as unreadable rather than as a difference', () => {
    const timeout = FAITHFUL.replace(
      '"footbag.org. A") echo -e "footbag.org.\\t60\\tIN\\tA\\t198.51.100.10" ;;',
      '"footbag.org. A") echo ";; communications error to 203.0.113.1#53: timed out" ;;',
    );
    const r = run(timeout);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toMatch(/UNREADABLE footbag\.org\. A/);
    expect(r.stdout).toMatch(/unreadable: 1/);
    expect(r.stdout).not.toMatch(/DIFFERS {3}footbag\.org\. A/);
    expect(r.stderr).toMatch(/not a match/);
  });

  // A refusal exits zero with an empty answer section, which is exactly what a
  // name holding nothing looks like. Only the status tells them apart.
  it('treats a refusal with an empty answer as unreadable, not as an absence', () => {
    const refused = FAITHFUL.replace(
      'status: NOERROR',
      '$( [ "${@: -1}" = "A" ] && echo "status: REFUSED" || echo "status: NOERROR" )',
    );
    const r = run(refused);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toMatch(/UNREADABLE footbag\.org\. A/);
    expect(r.stdout).toMatch(/status REFUSED/);
  });

  // Output that is all comment lines matched nothing, and a no-match grep under
  // pipefail killed the run inside a command substitution: exit 1, no report at
  // all, nothing for an operator to act on in a cutover window.
  it('still prints its report when an answer is nothing but comments', () => {
    const commentsOnly = FAITHFUL.replace(
      '"footbag.org. A") echo -e "footbag.org.\\t60\\tIN\\tA\\t198.51.100.10" ;;',
      '"footbag.org. A") echo ";; Truncated, retrying in TCP mode." ;;',
    );
    const r = run(commentsOnly);
    expect(r.stdout).toMatch(/Zone mirror comparison/);
    expect(r.stdout).toMatch(/identical:/);
  });

  it('recognises the zone advertising its own nameservers as expected', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).toMatch(/EXPECTED {2}footbag\.org\. NS/);
  });

  it('recognises that www answers only its own type in the mirror', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).toMatch(/EXPECTED {2}www\.footbag\.org\. CNAME/);
  });

  // Defect caught: the www departure excused every www type but an address, so
  // a mail route the legacy webmaster added at www and the mirror never carried
  // passed as an expected departure, and mail to @www would stop at the move.
  it('excuses only the canonical name at www, and still compares any other www type', () => {
    const capture = CAPTURE + 'www.footbag.org.\t720\tIN\tMX\t10 mail1.footbag.org.\n';
    const r = run(FAITHFUL, { capture });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toMatch(/EXPECTED {2}www\.footbag\.org\. CNAME/);
    expect(r.stdout).toMatch(/DIFFERS {3}www\.footbag\.org\. MX/);
  });

  // The capture carries www as a canonical name and no address, so nothing
  // driven from the capture alone ever asks the mirror for www's address, and
  // the departure branch marks the mismatch expected whether the mirror serves
  // an alias or serves nothing. www is in the served set; it gets asked.
  it('checks that www answers the apex\'s own address in the mirror', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).toMatch(/CHECKED {3}www\.footbag\.org\. answers the apex's own addresses/);
  });

  // Defect caught: a www alias pointed at the wrong target still answers an
  // address, so a check that asks only "is there one" certifies a mirror that
  // sends every visitor to www somewhere the legacy site is not.
  it('fails when www answers an address other than the apex\'s', () => {
    const elsewhere = FAITHFUL.replace(
      '"www.footbag.org. A") echo -e "www.footbag.org.\\t60\\tIN\\tA\\t198.51.100.10" ;;',
      '"www.footbag.org. A") echo -e "www.footbag.org.\\t60\\tIN\\tA\\t203.0.113.99" ;;',
    );
    const r = run(elsewhere);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toMatch(/DIFFERS {3}www\.footbag\.org\. A\/AAAA/);
    expect(r.stdout).toMatch(/www answers A 203\.0\.113\.99/);
    expect(r.stdout).toMatch(/the apex answers A 198\.51\.100\.10/);
  });

  it('fails when the mirror answers no address for www', () => {
    const noWww = FAITHFUL.replace(
      '"www.footbag.org. A") echo -e "www.footbag.org.\\t60\\tIN\\tA\\t198.51.100.10" ;;',
      '"www.footbag.org. A") echo "" ;;',
    );
    const r = run(noWww);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toMatch(/DIFFERS {3}www\.footbag\.org\. A\/AAAA/);
    expect(r.stdout).toMatch(/has not actually happened/);
  });

  // The legacy zone has no certificate-authorisation record, so nothing in the
  // capture asks for the apex one, so a mirror that never applied it can pass.
  // It must be served before the registrar is touched, so its absence fails.
  it('fails when the apex certificate-authorisation record is not served', () => {
    const noCaa = FAITHFUL.replace(/\n {2}"footbag\.org\. CAA"\)[^\n]*/, '');
    const r = run(noCaa);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toMatch(/DIFFERS {3}footbag\.org\. CAA/);
  });

  it('confirms the apex certificate-authorisation record permits only Amazon', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).toMatch(/CHECKED {3}footbag\.org\. CAA permits only Amazon/);
  });

  it('fails a certificate-authorisation record that also permits another authority, or a lookalike name', () => {
    // Defect caught: the check matched the declared values as substrings, so an
    // extra permitted authority, or amazon.com.x, passed as "only Amazon".
    const caaLine = /\n {2}"footbag\.org\. CAA"\)[^\n]*/;
    const extra = FAITHFUL.replace(caaLine,
      '\n  "footbag.org. CAA") echo -e "footbag.org.\\t300\\tIN\\tCAA\\t0 issue \\"amazon.com\\"\\nfootbag.org.\\t300\\tIN\\tCAA\\t0 issue \\"letsencrypt.org\\"\\nfootbag.org.\\t300\\tIN\\tCAA\\t0 issuewild \\";\\"" ;;');
    const lookalike = FAITHFUL.replace(caaLine,
      '\n  "footbag.org. CAA") echo -e "footbag.org.\\t300\\tIN\\tCAA\\t0 issue \\"amazon.com.x\\"\\nfootbag.org.\\t300\\tIN\\tCAA\\t0 issue \\"amazon.com\\"\\nfootbag.org.\\t300\\tIN\\tCAA\\t0 issuewild \\";\\"" ;;');
    for (const [label, stub] of [['extra', extra], ['lookalike', lookalike]] as const) {
      expect(stub, label).not.toBe(FAITHFUL);
      const r = run(stub);
      expect(r.exitCode, label).not.toBe(0);
      expect(r.stdout, label).toMatch(/DIFFERS {3}footbag\.org\. CAA/);
    }
  });

  // Reproduced against the real script before this was written: pointed at a
  // public resolver it compared the LEGACY zone against a capture of itself,
  // scored better than the genuine run because even the www departure
  // disappears, and printed a pass. The aa flag is what distinguishes the two.
  it('refuses a nameserver that does not answer authoritatively', () => {
    const resolver = FAITHFUL.replace('qr aa rd', 'qr rd ra');
    const r = run(resolver);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/did not answer authoritatively/);
    expect(r.stderr).toMatch(/answers from cache/);
  });

  // A capture in another dialect parsed to zero records and printed pass, with
  // every count at zero. Nothing in the report said the file had not been read.
  it('refuses a capture it cannot parse rather than comparing nothing', () => {
    const relative = ['$ORIGIN footbag.org.', '$TTL 720', '@\tIN\tA\t198.51.100.10', 'www\tIN\tCNAME\t@', ''].join('\n');
    const r = run(FAITHFUL, { capture: relative });
    expect(r.exitCode).toBe(2);
    // Either refusal is the right one: a capture whose lines all fail to parse
    // reaches the zero-records branch first, and one with some of each reaches
    // the shortfall branch. What must never happen is a pass over a file that
    // was not read.
    expect(r.stderr).toMatch(/did not parse|parsed no records at all/);
    expect(r.stdout).not.toMatch(/\[zone-mirror\] pass/);
  });

  // The first parsed row is the apex only because the committed capture
  // happens to lead with the apex nameserver set.
  it('takes the apex from the start-of-authority record, not the first line', () => {
    const sorted = [
      'a-alias.footbag.org.\t720\tIN\tCNAME\tfootbag.org.',
      ...CAPTURE.trimEnd().split('\n'),
      '',
    ].join('\n');
    const r = run(FAITHFUL, { capture: sorted });
    // The apex departure is still recognised at footbag.org rather than at the
    // alias that now comes first.
    expect(r.stdout).toMatch(/EXPECTED {2}footbag\.org\. NS/);
  });

  // The direction a walk of the capture cannot see. The production tree declares
  // names that appear in no capture of the legacy zone, and several are on at
  // the moment this gate fires.
  it('fails on a name the mirror serves that the capture does not carry', () => {
    const extra = `${MIRROR_LISTING}\npreview.footbag.org.\tA`;
    const r = run(FAITHFUL, { listing: extra });
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toMatch(/MIRROR-ONLY preview\.footbag\.org\. A/);
    expect(r.stderr).toMatch(/capture does not carry/);
  });

  describe('names a caller lists as served before its own change', () => {
    const extra = `${MIRROR_LISTING}\npreview.footbag.org.\tA\norigin.footbag.org.\tA`;

    it('excuses a listed name served beyond the capture, naming it as expected', () => {
      // Defect caught: after the move every zone change reads FAILED for the
      // preview and origin names the legacy zone never had, so a real failure
      // hides among them.
      const r = run(FAITHFUL, {
        listing: extra,
        extraArgs: ['--allow-served', 'preview.footbag.org. A', '--allow-served', 'Origin.Footbag.org a'],
      });
      expect(r.exitCode, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/EXPECTED {2}preview\.footbag\.org\. A {2}served before the caller's change/);
      expect(r.stdout).toMatch(/EXPECTED {2}origin\.footbag\.org\. A {2}served before the caller's change/);
      expect(r.stdout).toMatch(/served here only: 0/);
    });

    it('still fails on a name served beyond the capture that the caller did not list', () => {
      // Defect caught: an allowance that excuses every extra name, so a record the
      // caller's own change added passes unseen.
      const r = run(FAITHFUL, { listing: extra, extraArgs: ['--allow-served', 'preview.footbag.org. A'] });
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout).toMatch(/MIRROR-ONLY origin\.footbag\.org\. A/);
      expect(r.stdout).toMatch(/served here only: 1/);
    });

    it('still fails a captured name that answers differently, even one the caller listed', () => {
      // Defect caught: the allowance reaching the capture-side comparison, so a
      // broken captured record is excused because it is also served.
      const wrong = FAITHFUL.replace('IN\\tA\\t198.51.100.10" ;;', 'IN\\tA\\t198.51.100.99" ;;');
      expect(wrong).not.toBe(FAITHFUL);
      const r = run(wrong, { extraArgs: ['--allow-served', 'footbag.org. A'] });
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout).toMatch(/DIFFERS {3}footbag\.org\. A/);
    });

    it('refuses an allowance that is not a name and a type', () => {
      // Defect caught: a malformed entry that matches nothing, leaving the caller
      // believing it excused a name.
      for (const bad of ['', 'preview.footbag.org.', 'preview.footbag.org. A extra']) {
        const r = run(FAITHFUL, { extraArgs: ['--allow-served', bad] });
        expect(r.exitCode, `allowance '${bad}'`).toBe(2);
        expect(r.stderr).toMatch(/--allow-served requires/);
      }
    });
  });

  it('says plainly when nothing is served that the capture lacks', () => {
    const r = run(FAITHFUL);
    expect(r.stdout).toMatch(/No name is served that the capture does not carry/);
  });

  // A child delegation is the one thing the closed-namespace decision forbids,
  // and a regression that widened the nameserver departure to every name would
  // make this script blind to it.
  it('compares a child nameserver record rather than excusing it as the apex set', () => {
    const child = CAPTURE.replace(
      'g.footbag.org.\t720\tIN\tMX\t10 ASPMX.L.GOOGLE.COM.',
      'sub.footbag.org.\t720\tIN\tNS\tns.elsewhere.example.',
    );
    const r = run(FAITHFUL, { capture: child });
    expect(r.stdout).toMatch(/DIFFERS {3}sub\.footbag\.org\. NS/);
    expect(r.stdout).not.toMatch(/EXPECTED {2}sub\.footbag\.org\. NS/);
  });

  it('refuses without a capture rather than choosing one', () => {
    const r = spawnSync('bash', [SCRIPT, '--nameserver', 'ns-1.example.net'], {
      encoding: 'utf-8',
      ...SPAWN_GUARD,
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--capture is required/);
  });

  it('refuses without a hosted zone, because one direction is not the measurement', () => {
    const dir = mkdtempSync(join(tmpdir(), 'footbag-test-zonemirror-'));
    try {
      const capture = join(dir, 'footbag.org.zone');
      writeFileSync(capture, CAPTURE, 'utf-8');
      const r = spawnSync(
        'bash',
        [SCRIPT, '--capture', capture, '--nameserver', 'ns-1.example.net'],
        { encoding: 'utf-8', ...SPAWN_GUARD },
      );
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--zone-id is required/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the record sets cannot be listed', () => {
    const r = run(FAITHFUL, { awsBody: 'exit 255' });
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toMatch(/could not list the record sets/);
  });

  it('says on stderr when it is running against a stand-in', () => {
    const r = run(FAITHFUL);
    expect(r.stderr).toMatch(/stand-in for dig; this run proves nothing/);
    expect(r.stderr).toMatch(/stand-in for the AWS CLI; this run proves nothing/);
  });

  // Route 53 answers NXDOMAIN at _domainkey, the empty name above the Workspace
  // signing key. A receiver whose resolver trusted that answer for the names
  // beneath it would fail every signature, so the key must also be proved
  // through public resolvers, and a resolver that cannot return it fails the run.
  describe('the signing key beneath an empty non-terminal', () => {
    const KEY_A = 'v=DKIM1; k=rsa; p=FIXTUREKEYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const KEY_B = 'FIXTUREKEYBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
    const CAPTURE_DKIM =
      CAPTURE + `google._domainkey.footbag.org.\t3600\tIN\tTXT\t"${KEY_A}${KEY_B}"\n`;
    const LISTING_DKIM = MIRROR_LISTING + '\ngoogle._domainkey.footbag.org.\tTXT';

    /** The faithful authoritative server, plus the signing key, NXDOMAIN at the
     *  empty name above it as Route 53 answers, and two public resolvers whose
     *  answers each case chooses. The key arrives split into two character
     *  strings, as a 2048-bit key always does on the wire. */
    /** `moved` names the public resolvers whose caches already hand out the
     *  Route 53 delegation; true means all three, false none. */
    function withResolvers(google: string, cloudflare: string, moved: boolean | string[] = true): string {
      const onRoute53 = moved === true ? ['8.8.8.8', '1.1.1.1', '9.9.9.9'] : moved === false ? [] : moved;
      const movedCase = onRoute53.length > 0 ? `${onRoute53.join('|')}) delegation=ns-203.awsdns-25.com. ;;` : '';
      return `
server=""; for a in "$@"; do case "$a" in @*) server="\${a#@}" ;; esac; done
name="\${@: -2:1}"; type="\${@: -1}"
case "$server" in
  8.8.8.8|1.1.1.1|9.9.9.9)
    if [[ "$type" == NS ]]; then
      delegation=dns1.llic.net.
      case "$server" in ${movedCase} esac
      echo ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1"
      echo ";; flags: qr rd ra; QUERY: 1, ANSWER: 1, AUTHORITY: 0"
      echo -e "footbag.org.\\t300\\tIN\\tNS\\t$delegation"
      exit 0
    fi ;;
esac
answer_key() {
  echo ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1"
  echo ";; flags: qr rd ra; QUERY: 1, ANSWER: 1, AUTHORITY: 0"
  echo -e "google._domainkey.footbag.org.\\t300\\tIN\\tTXT\\t\\"$1\\" \\"$2\\""
}
nx() {
  echo ";; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN, id: 1"
  echo ";; flags: qr rd ra; QUERY: 1, ANSWER: 0, AUTHORITY: 1"
}
case "$server" in
  8.8.8.8|9.9.9.9) ${google}; exit 0 ;;
  1.1.1.1) ${cloudflare}; exit 0 ;;
esac
case "$name $type" in
  "_domainkey.footbag.org. TXT")
    echo ";; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN, id: 1"
    echo ";; flags: qr aa rd; QUERY: 1, ANSWER: 0, AUTHORITY: 1"
    exit 0 ;;
  "google._domainkey.footbag.org. TXT")
    echo ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1"
    echo ";; flags: qr aa rd; QUERY: 1, ANSWER: 1, AUTHORITY: 0"
    echo -e "google._domainkey.footbag.org.\\t3600\\tIN\\tTXT\\t\\"${KEY_A}\\" \\"${KEY_B}\\""
    exit 0 ;;
esac
${FAITHFUL}`;
    }

    const GOOD = `answer_key '${KEY_A}' '${KEY_B}'`;

    it('passes when both public resolvers return the captured key', () => {
      const r = run(withResolvers(GOOD, GOOD), { capture: CAPTURE_DKIM, listing: LISTING_DKIM });
      expect(r.exitCode, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/EXPECTED {2}_domainkey\.footbag\.org\. {2}Route 53 answers NXDOMAIN/);
      expect(r.stdout).toMatch(/CHECKED {3}google\._domainkey\.footbag\.org\. TXT through 8\.8\.8\.8/);
      expect(r.stdout).toMatch(/CHECKED {3}google\._domainkey\.footbag\.org\. TXT through 1\.1\.1\.1/);
      expect(r.stdout).toMatch(/CHECKED {3}google\._domainkey\.footbag\.org\. TXT through 9\.9\.9\.9/);
    });

    it('before the move, reports the public-resolver read as unproved rather than checked', () => {
      // Defect caught: while the resolvers still read the legacy zone, the read
      // compared that zone with its own capture and printed CHECKED, a proof of
      // nothing about Route 53.
      const r = run(withResolvers(GOOD, GOOD, false), { capture: CAPTURE_DKIM, listing: LISTING_DKIM });
      expect(r.exitCode, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/UNPROVED {2}google\._domainkey\.footbag\.org\. TXT through 8\.8\.8\.8/);
      expect(r.stdout).toMatch(/this resolver still reads the legacy zone/);
      expect(r.stdout).not.toMatch(/CHECKED {3}google\._domainkey\.footbag\.org\. TXT through/);
      expect(r.stdout).toMatch(/3 public-resolver read\(s\) UNPROVED: re-run after convergence plus 25 hours/);
    });

    it('judges each resolver by its own delegation, and never prints a bare pass while any read is unproved', () => {
      // Defect caught: the move was judged from Google's resolver alone, so a
      // Cloudflare or Quad9 cache still on the legacy zone compared that zone
      // with its own capture, printed CHECKED, and the run ended on a bare pass
      // that proved nothing about the key Route 53 serves to those receivers.
      const r = run(withResolvers(GOOD, GOOD, ['8.8.8.8']), { capture: CAPTURE_DKIM, listing: LISTING_DKIM });
      expect(r.exitCode, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/CHECKED {3}google\._domainkey\.footbag\.org\. TXT through 8\.8\.8\.8/);
      expect(r.stdout).toMatch(/UNPROVED {2}google\._domainkey\.footbag\.org\. TXT through 1\.1\.1\.1/);
      expect(r.stdout).toMatch(/UNPROVED {2}google\._domainkey\.footbag\.org\. TXT through 9\.9\.9\.9/);
      expect(r.stdout).toMatch(/\[zone-mirror\] pass \(.*\), 2 public-resolver read\(s\) UNPROVED/);
    });

    it('prints the bare pass once every resolver reads Route 53', () => {
      const r = run(withResolvers(GOOD, GOOD), { capture: CAPTURE_DKIM, listing: LISTING_DKIM });
      expect(r.exitCode, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/\[zone-mirror\] pass \([^)]*\)\n?$/);
      expect(r.stdout).not.toMatch(/UNPROVED/);
    });

    it('fails when a public resolver answers NXDOMAIN for the key', () => {
      const r = run(withResolvers(GOOD, 'nx'), { capture: CAPTURE_DKIM, listing: LISTING_DKIM });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toMatch(/DIFFERS {3}google\._domainkey\.footbag\.org\. TXT through 1\.1\.1\.1/);
      // The status itself is named, so a resolver that answers nothing is never
      // read as one that answers a different key.
      expect(r.stdout).toMatch(/status NXDOMAIN: a receiver using that resolver gets no answer/);
    });

    it('fails when a public resolver returns a different key', () => {
      const r = run(withResolvers(`answer_key '${KEY_A}' 'stale'`, GOOD), {
        capture: CAPTURE_DKIM,
        listing: LISTING_DKIM,
      });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toMatch(/DIFFERS {3}google\._domainkey\.footbag\.org\. TXT through 8\.8\.8\.8/);
    });
  });
});
