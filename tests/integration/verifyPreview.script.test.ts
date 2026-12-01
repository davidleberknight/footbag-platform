/**
 * Integration tests for scripts/verify-preview.sh.
 *
 * The preview proof is what establishes, before launch, that the preview name
 * serves the platform and stays out of every search index, and that the
 * members-only archive refuses an unsigned request, and that the origin pin
 * admits a state-changing request only from the preview origin. A proof that
 * cannot fail would wave through a preview that search engines index, an
 * archive served to anyone, or a pin left on the wrong base address.
 *
 * curl and Terraform are replaced through the script's named seams. The
 * stand-in curl plays the edge: it answers each URL from a table with a status,
 * a header block written to the file the script names with -D, and a body
 * written to the file it names with -o. A POST is answered by the row keyed
 * "POST <url> <origin>", so the Origin header the script sent decides the
 * answer, or by a "POST <url> *" row that answers whatever the origin. What the script reads is contracted
 * rather than scraped: `-w '%{http_code}'` prints the bare three-digit status by
 * definition, and the claims read one named HTTP header and the body the app
 * builds.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir } from '../fixtures/scratchDir';
import { awsIdentityStubEnv } from '../fixtures/awsIdentityStub';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'verify-preview.sh');

const PREVIEW = 'https://preview.example.test';
const ARCHIVE = 'archive.example.test';
const CLOUDFRONT = 'https://dexample.cloudfront.example.test';
const PROBE = '/origin-pin-probe';

/** One edge answer: status, raw header block, body. */
type Answer = [code: string, headers: string, body: string];

/**
 * The edge as it should behave in the cutover window. Header names and values
 * are cased differently across rows, as real responses may be, so a
 * case-sensitive match fails the passing run.
 */
const CORRECT: Record<string, Answer> = {
  [`${PREVIEW}/`]: ['200', 'HTTP/2 200\r\nX-Robots-Tag: noindex, nofollow\r\n\r\n', '<html>platform</html>'],
  [`${PREVIEW}/robots.txt`]: ['200', 'HTTP/2 200\r\nx-robots-tag: noindex, nofollow\r\n\r\n', 'User-agent: *\r\nDisallow: /\r\n'],
  [`${PREVIEW}/sitemap.xml`]: ['200', 'HTTP/2 200\r\nX-ROBOTS-TAG: NOINDEX, NOFOLLOW\r\n\r\n', '<urlset/>'],
  [`${PREVIEW}/llms.txt`]: ['200', 'HTTP/2 200\r\nx-robots-tag: noindex, nofollow\r\n\r\n', '# footbag'],
  [`https://${ARCHIVE}/`]: ['403', 'HTTP/2 403\r\n\r\n', 'Sign in to read the archive'],
  // The pin holds the preview as its base address: the distribution's own
  // origin is refused through either name, and the preview origin reaches the
  // router, which has nothing at the probe path.
  [`POST ${PREVIEW}${PROBE} ${CLOUDFRONT}`]: ['403', '', 'Forbidden'],
  [`POST ${PREVIEW}${PROBE} ${PREVIEW}`]: ['404', '', 'Not found'],
  [`POST ${CLOUDFRONT}${PROBE} ${CLOUDFRONT}`]: ['403', '', 'Forbidden'],
};

let dir: string;

beforeAll(() => {
  dir = createScratchDir('verify-preview');
  const curl = join(dir, 'curl-stub.sh');
  writeFileSync(
    curl,
    [
      '#!/usr/bin/env bash',
      'out=/dev/null; dump=/dev/null; url=""; method=GET; origin=""',
      'while [[ $# -gt 0 ]]; do',
      '  case "$1" in',
      '    -sS|-s) shift ;;',
      '    --max-time|-w) shift 2 ;;',
      '    -o) out="$2"; shift 2 ;;',
      '    -D) dump="$2"; shift 2 ;;',
      '    -H) [[ "$2" == Origin:* ]] && origin="${2#Origin: }"; shift 2 ;;',
      '    --data-binary) method=POST; shift 2 ;;',
      '    *) url="$1"; shift ;;',
      '  esac',
      'done',
      'key="$url"; [[ "$method" == POST ]] && key="POST ${url} ${origin}"',
      'printf "%s\\n" "$key" >> "$STUB_LOG"',
      'while IFS=$\'\\t\' read -r u code headers body; do',
      '  [[ "$u" == "$key" || ( "$method" == POST && "$u" == "POST ${url} *" ) ]] || continue',
      '  printf "%b" "$headers" > "$dump"; printf "%b" "$body" > "$out"; printf "%s" "$code"; exit 0',
      'done < "$STUB_TABLE"',
      'echo "curl: (6) Could not resolve host: ${url}" >&2; printf "000"; exit 6',
    ].join('\n'),
  );
  chmodSync(curl, 0o755);

  writeFileSync(
    join(dir, 'terraform-stub.sh'),
    [
      '#!/usr/bin/env bash',
      // A read the case names fails the way Terraform reports an output it
      // cannot print, so the script's handling of a failed read is exercised.
      'if [[ "${@: -1}" == "${STUB_TF_FAIL:-}" ]]; then echo "Error: Output \\"${@: -1}\\" not found" >&2; exit 1; fi',
      'case "${@: -1}" in',
      '  preview_url) printf "%s" "$STUB_PREVIEW_URL" ;;',
      `  archive_domain) printf '%s' ${ARCHIVE} ;;`,
      '  cloudfront_domain) printf "%s" "$STUB_CLOUDFRONT_DOMAIN" ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join('\n'),
  );
  chmodSync(join(dir, 'terraform-stub.sh'), 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Each request as the stand-in keyed it: the URL, or "POST <url> <origin>". */
  urls: string[];
}

/** The closing report's list of errors, so a case asserts what it lists. */
function errors(stderr: string): string {
  const at = stderr.search(/^Errors \(\d+\):$/m);
  if (at === -1) return '';
  const rest = stderr.slice(at);
  const end = rest.slice(1).search(/^(Warnings|Proven:|Not proven:|No errors)/m);
  return end === -1 ? rest : rest.slice(0, end + 1);
}

/** Escapes a value for the stub's one-line table cells, read back with printf %b. */
const cell = (s: string) => s.replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t');

function run(
  opts: {
    args?: string[];
    edge?: Record<string, Answer>;
    previewUrl?: string;
    cloudfrontDomain?: string;
    /** A Terraform output whose read fails. */
    tfFail?: string;
  } = {},
): Run {
  const caseDir = createScratchDir('verify-preview-case');
  const log = join(caseDir, 'calls.log');
  const table = join(caseDir, 'table.tsv');
  const edge = opts.edge ?? CORRECT;
  writeFileSync(
    table,
    Object.entries(edge)
      .map(([u, [code, headers, body]]) => [u, code, cell(headers), cell(body)].join('\t'))
      .join('\n') + '\n',
  );
  const res = spawnSync('bash', [SCRIPT, ...(opts.args ?? ['--target', 'production'])], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: {
      ...process.env,
      ...awsIdentityStubEnv(caseDir),
      VERIFY_PREVIEW_CURL_BIN: join(dir, 'curl-stub.sh'),
      VERIFY_PREVIEW_TERRAFORM_BIN: join(dir, 'terraform-stub.sh'),
      STUB_LOG: log,
      STUB_TABLE: table,
      STUB_PREVIEW_URL: opts.previewUrl ?? PREVIEW,
      STUB_CLOUDFRONT_DOMAIN: opts.cloudfrontDomain ?? CLOUDFRONT.replace('https://', ''),
      STUB_TF_FAIL: opts.tfFail ?? '',
    },
    ...SPAWN_GUARD,
  });
  const urls = existsSync(log)
    ? readFileSync(log, 'utf-8')
        .split('\n')
        .filter((l) => l.length > 0)
    : [];
  rmSync(caseDir, { recursive: true, force: true });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', urls };
}

describe('verify-preview.sh proves the preview and archive claims or fails', () => {
  it('passes against an edge where preview serves the platform out of every index and the archive refuses', () => {
    // Defect caught: a proof that fails a healthy edge, so the operator learns to
    // ignore it, or one that never asks the edge, or a stubbed run that does
    // not say it proves nothing. The request list also catches a pin probe sent
    // without the named Origin header, which the edge refuses whatever the pin
    // holds, so its 403 would prove nothing.
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('FAIL');
    expect(r.stdout.match(/^ {2}PASS /gm)?.length).toBe(9);
    expect([...r.urls].sort()).toEqual(Object.keys(CORRECT).sort());
    expect(r.stderr).toContain('NOTE: using a stand-in for curl');
    expect(r.stderr).toContain('NOTE: using a stand-in for Terraform');
  });

  it('refuses a run with no target, and staging by name, before reading anything', () => {
    // Defect caught: a forgotten --target defaulting to some environment, or a
    // staging run that checks names staging does not have and reports a result.
    for (const args of [[], ['--target', 'staging']]) {
      const r = run({ args });
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.urls, args.join(' ')).toEqual([]);
      if (args.length) expect(errors(r.stderr)).toContain('no preview name');
      else expect(errors(r.stderr)).toContain("got ''");
    }
  });

  // Each row breaks one claim alone, so the run must fail on exactly that one.
  const broken: Array<[claim: string, defect: string, url: string, answer: Answer]> = [
    ['1 preview root answers 200', 'preview not serving the platform is reported as ready', `${PREVIEW}/`,
      ['503', 'HTTP/2 503\r\nx-robots-tag: noindex, nofollow\r\n\r\n', 'error']],
    ['2 preview root is noindex, nofollow', 'preview pages indexed because the host holds the canonical base address', `${PREVIEW}/`,
      ['200', 'HTTP/2 200\r\ncontent-type: text/html\r\n\r\n', '<html>platform</html>']],
    ['3 robots.txt disallows all, no sitemap', 'a robots.txt the edge does not serve read as disallowing', `${PREVIEW}/robots.txt`,
      ['404', 'HTTP/2 404\r\nx-robots-tag: noindex, nofollow\r\n\r\n', 'User-agent: *\nDisallow: /\n']],
    ['3 robots.txt disallows all, no sitemap', 'a robots.txt that disallows nothing served on preview', `${PREVIEW}/robots.txt`,
      ['200', 'HTTP/2 200\r\nx-robots-tag: noindex, nofollow\r\n\r\n', 'User-agent: *\nAllow: /\n']],
    ['3 robots.txt disallows all, no sitemap', 'a sitemap advertised to crawlers from a disallowed name', `${PREVIEW}/robots.txt`,
      ['200', 'HTTP/2 200\r\nx-robots-tag: noindex, nofollow\r\n\r\n', 'User-agent: *\nDisallow: /\nSitemap: https://preview.example.test/sitemap.xml\n']],
    ['4 sitemap.xml is noindex', 'the sitemap itself indexed', `${PREVIEW}/sitemap.xml`,
      ['200', 'HTTP/2 200\r\n\r\n', '<urlset/>']],
    ['4 llms.txt is noindex', 'the agent site map indexed', `${PREVIEW}/llms.txt`,
      ['200', 'HTTP/2 200\r\n\r\n', '# footbag']],
    ['5 archive refuses an unsigned request', 'the members-only archive served to anyone', `https://${ARCHIVE}/`,
      ['200', 'HTTP/2 200\r\n\r\n', '<h1>archive</h1>']],
    ['6 pin refuses the CloudFront origin', 'a host still pinned to the distribution name accepts posts from it', `POST ${PREVIEW}${PROBE} ${CLOUDFRONT}`,
      ['404', '', 'Not found']],
    ['6 pin admits the preview origin', 'every form on the preview refused because the pin holds another origin', `POST ${PREVIEW}${PROBE} ${PREVIEW}`,
      ['403', '', 'Forbidden']],
    ['6 pin admits the preview origin', 'a failing origin read as the pin admitting the preview', `POST ${PREVIEW}${PROBE} ${PREVIEW}`,
      ['502', '', 'Bad gateway']],
    ['6 pin refuses the CloudFront name', 'the distribution name accepting posts as if it were the site', `POST ${CLOUDFRONT}${PROBE} ${CLOUDFRONT}`,
      ['404', '', 'Not found']],
  ];
  it.each(broken)('fails on claim "%s" alone: %s', (claim, _defect, url, answer) => {
    const r = run({ edge: { ...CORRECT, [url]: answer } });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(`FAIL  ${claim}`);
    expect(r.stdout.match(/^ {2}FAIL /gm)?.length, r.stdout).toBe(1);
    // The operator reads the end of the run, so the failure is in its closing
    // report, not only in a row that scrolled past.
    expect(errors(r.stderr)).toContain(`claim ${claim}`);
    expect(r.stdout).not.toContain('PREVIEW PROOF PASSED');
  });

  it('fails when every POST is refused whatever its origin, since that 403 proves nothing about the pin', () => {
    // Defect caught: an edge or app refusing every POST (or a probe sending no
    // Origin, which the pin refuses whatever it holds) read as the pin
    // refusing the CloudFront origin, so a pin on the wrong address passes.
    const edge = { ...CORRECT };
    for (const key of Object.keys(edge)) if (key.startsWith('POST ')) delete edge[key];
    edge[`POST ${PREVIEW}${PROBE} *`] = ['403', '', 'Forbidden'];
    edge[`POST ${CLOUDFRONT}${PROBE} *`] = ['403', '', 'Forbidden'];
    const r = run({ edge });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout.match(/^ {2}FAIL /gm), r.stdout).toEqual(['  FAIL ']);
    expect(errors(r.stderr)).toContain('claim 6 pin admits the preview origin');
    expect(r.stdout).not.toContain('PREVIEW PROOF PASSED');
  });

  it('stops on a Terraform output it cannot read, listing Terraform\'s own message, and requests nothing', () => {
    // Defect caught: a failed read dropped and reported only as an empty value,
    // so the operator never sees why Terraform could not answer.
    for (const output of ['preview_url', 'archive_domain', 'cloudfront_domain']) {
      const r = run({ tfFail: output });
      expect(r.status, output).toBe(1);
      expect(errors(r.stderr), output).toContain(`could not read the Terraform output ${output}`);
      expect(errors(r.stderr), output).toContain(`Error: Output "${output}" not found`);
      expect(r.urls, output).toEqual([]);
    }
  });

  it('refuses an empty preview_url as no preview to check, and requests nothing', () => {
    // Defect caught: with the custom domain or the preview record off, requests
    // aimed at an empty base land on a bare path and a failure reads as a
    // broken edge instead of a preview that does not exist yet.
    const r = run({ previewUrl: '' });
    expect(r.status).toBe(1);
    expect(errors(r.stderr)).toContain('preview_url is empty');
    expect(errors(r.stderr)).toContain('no preview to check');
    expect(r.urls).toEqual([]);
  });

  it('refuses an empty cloudfront_domain as no distribution to probe, and requests nothing', () => {
    // Defect caught: the pin probes aimed at an empty name fail as a broken
    // pin when the distribution is simply not applied, or are skipped silently.
    const r = run({ cloudfrontDomain: '' });
    expect(r.status).toBe(1);
    expect(errors(r.stderr)).toContain('cloudfront_domain is empty');
    expect(r.urls).toEqual([]);
  });
});
