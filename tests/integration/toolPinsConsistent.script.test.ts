/**
 * The pins in the tool version list agree with each other.
 *
 * A pin moved by hand rather than through the bump script can leave a version
 * that disagrees with its own download address or image tag: the list claims
 * one release while every machine installs another. The gate refuses that, a
 * malformed digest, and an address or image with no version to hold it
 * against. Driven here against a stand-in tree, and once against the real list.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createScratchDir } from '../fixtures/scratchDir';
import { SPAWN_GUARD } from '../fixtures/spawnGuard';

const GATE = join(process.cwd(), 'scripts/ci/check_tool_pins_consistent.sh');
const D1 = 'e8bbcefea8015156e04e2a325cde37a0b2fb761728bda548e2fe3b8ad7c18c96';
const D2 = '790fd66d1697395d8693d1acaa1ea702406a20f109b6fc7bac8db623eca6c06c';

/** One of every shape the real list holds, all agreeing. */
const AGREEING = [
  '# the list',
  'TERRAFORM_VERSION=1.14.7',
  'TERRAFORM_URL=https://releases.hashicorp.com/terraform/1.14.7/terraform_1.14.7_linux_amd64.zip',
  `TERRAFORM_SHA256=${D1}`,
  'SQLITE_VERSION=3.51.2',
  'SQLITE_SOURCE_URL=https://sqlite.org/2026/sqlite-amalgamation-3510200.zip',
  `SQLITE_SOURCE_SHA3_256=${D1}`,
  'AGE_VERSION=REPLACE_WITH_VERSION',
  'AGE_URL=REPLACE_WITH_URL',
  'AGE_SHA256=REPLACE_WITH_SHA256',
  'TRIVY_VERSION=0.76.1',
  `TRIVY_IMAGE=aquasec/trivy:0.76.1@sha256:${D2}`,
  'AMAZON_LINUX_RELEASE=2023.12.20261120',
  `AMAZONLINUX_IMAGE=amazonlinux:2023.12.20261120.0@sha256:${D2}`,
  '',
].join('\n');

let root: string;

function list(body: string): void {
  mkdirSync(join(root, 'ops'), { recursive: true });
  writeFileSync(join(root, 'ops', 'tool-versions.env'), body);
}

function gate(env: NodeJS.ProcessEnv = { CHECK_TOOL_PINS_ROOT: root }) {
  const res = spawnSync('bash', [GATE], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    ...SPAWN_GUARD,
  });
  return { status: res.status ?? -1, stderr: res.stderr ?? '', stdout: res.stdout ?? '' };
}

beforeEach(() => {
  root = createScratchDir('tool-pins');
  list(AGREEING);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('the tool pins agree with each other', () => {
  it('passes a list whose every address, digest and image agrees with its version', () => {
    // Defect caught: a gate that refuses a correct list, including sqlite's
    // encoded address, the Amazon Linux tag and a placeholder, so it gets
    // switched off.
    const res = gate();
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('[tool-pins] pass (3 download addresses and 2 images');
  });

  it('passes the committed list', () => {
    // Defect caught: the repository's own pins disagree, so every machine
    // installs a release other than the one the list names.
    const res = gate({ CHECK_TOOL_PINS_ROOT: '' });
    expect(res.status, res.stderr).toBe(0);
  });

  it('refuses a version moved without its download address', () => {
    // Defect caught: the list says 1.14.8 while every machine downloads 1.14.7.
    list(AGREEING.replace('TERRAFORM_VERSION=1.14.7', 'TERRAFORM_VERSION=1.14.8'));
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/TERRAFORM_URL does not name TERRAFORM_VERSION '1\.14\.8'/);
  });

  it('refuses a sqlite version its encoded address does not carry', () => {
    // Defect caught: the encoded form hides a sqlite bump that left the
    // address on the old release.
    list(AGREEING.replace('SQLITE_VERSION=3.51.2', 'SQLITE_VERSION=3.51.3'));
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/SQLITE_SOURCE_URL does not name SQLITE_VERSION '3\.51\.3'/);
  });

  it('refuses an image whose tag is not its version', () => {
    // Defect caught: the scanner image runs a release other than the one the
    // list names.
    list(AGREEING.replace('TRIVY_VERSION=0.76.1', 'TRIVY_VERSION=0.77.0'));
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/TRIVY_IMAGE's tag '0\.76\.1' is not 0\.77\.0/);
  });

  it('refuses an Amazon Linux image tag that is not the pinned release', () => {
    // Defect caught: the hosts step to one release while the image the tests
    // build from is another.
    list(AGREEING.replace('AMAZON_LINUX_RELEASE=2023.12.20261120', 'AMAZON_LINUX_RELEASE=2023.12.20261204'));
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/AMAZONLINUX_IMAGE's tag '2023\.12\.20261120\.0' is not 2023\.12\.20261204\.0/);
  });

  it('refuses an image with no digest', () => {
    // Defect caught: an image pinned by tag alone, which the registry can move.
    list(AGREEING.replace(`TRIVY_IMAGE=aquasec/trivy:0.76.1@sha256:${D2}`, 'TRIVY_IMAGE=aquasec/trivy:0.76.1'));
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/TRIVY_IMAGE is not name:tag@sha256/);
  });

  it('refuses a digest that is not 64 hex characters', () => {
    // Defect caught: a digest pasted short or in upper case, which no download
    // can ever match, found only when an install refuses on a host.
    list(AGREEING.replace(`TERRAFORM_SHA256=${D1}`, `TERRAFORM_SHA256=${D1.slice(0, 63)}`));
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/TERRAFORM_SHA256 is not 64 lower-case hex/);
  });

  it('refuses an address with no digest', () => {
    // Defect caught: a download fetched with nothing to verify it against.
    list(AGREEING.replace(`TERRAFORM_SHA256=${D1}\n`, ''));
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/TERRAFORM_URL has no digest/);
  });

  it('refuses an address or image with no version to hold it against', () => {
    // Defect caught: a pin added without a version key, so this gate never
    // covers it.
    list(`${AGREEING}JQ_URL=https://github.com/jqlang/jq/releases/download/jq-1.7.1/jq-linux-amd64\nJQ_SHA256=${D1}\nZAP_IMAGE=zaproxy/zap:2.16.0@sha256:${D2}\n`);
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/JQ_URL has no JQ_VERSION/);
    expect(res.stderr).toMatch(/ZAP_IMAGE has no version/);
  });

  it('refuses a missing list', () => {
    // Defect caught: a moved or renamed list read as nothing to check.
    rmSync(join(root, 'ops'), { recursive: true, force: true });
    const res = gate();
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/ops\/tool-versions\.env is missing/);
  });
});
