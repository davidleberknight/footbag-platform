/**
 * The gate that keeps every Terraform values-file rewrite on tfvars_replace.
 *
 * A redirection through the values-file link truncates the operator's live
 * settings before the new content arrives, so a run stopped mid-write leaves
 * the file cut short. The gate refuses the shape so a new script cannot bring
 * it back. Every case runs the real gate inside a throwaway repository; the
 * last runs it against this repository.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { createScratchDir, removeScratch } from '../fixtures/scratchDir';

const GATE = join(process.cwd(), 'scripts/ci/check_values_file_writes.sh');

function inFixtureRepo(files: Record<string, string>) {
  const root = createScratchDir('values-file-writes-gate');
  try {
    spawnSync('git', ['init', '-q', root], { encoding: 'utf8', ...SPAWN_GUARD });
    for (const [name, body] of Object.entries(files)) {
      const full = join(root, name);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, body);
    }
    const res = spawnSync('bash', [GATE], { cwd: root, encoding: 'utf8', ...SPAWN_GUARD });
    return { exitCode: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  } finally {
    removeScratch(root);
  }
}

const script = (...lines: string[]) => ['#!/usr/bin/env bash', ...lines, ''].join('\n');

describe('values-file write gate', () => {
  it.each([
    ['printf into the path', script(`printf '%s\\n' "$NEW_CONTENT" > "$TFVARS_PATH"`)],
    ['cat of a temp copy into the path', script('cat "$TFVARS_TMP" > "$TFVARS_PATH"')],
    ['an append', script(`printf 'x = 1\\n' >> "$TFVARS_PATH"`)],
    ['a braced variable', script('cat "$tmp" > "${TFVARS_PATH}"')],
    ['the bare TFVARS name', script(`printf '%s\\n' "$X" > "$TFVARS"`)],
    ['the VALUES_FILE name', script('cat "$WORK/new.tfvars" > "$VALUES_FILE"')],
    ['an unquoted target', script('cat "$t" > $TFVARS_PATH')],
  ])('refuses %s', (_label, body) => {
    // Defect caught: a script that truncates the operator's live values file
    // reaching a workstation without the gate saying so.
    const res = inFixtureRepo({ 'scripts/a.sh': body });
    expect(res.exitCode, res.stdout).toBe(1);
    expect(res.stderr).toContain('scripts/a.sh:2:');
  });

  it.each([
    ['the helper', script(`printf '%s\\n' "$NEW_CONTENT" | tfvars_replace "$TFVARS_PATH"`)],
    ['a temp copy written', script('awk 1 "$TFVARS_PATH" > "$TFVARS_TMP"')],
    ['a backup taken', script('cat "$TFVARS_PATH" > "$TFVARS_BACKUP"')],
    ['a comment naming the old form', script('# never cat "$x" > "$TFVARS_PATH"')],
  ])('accepts %s', (_label, body) => {
    // Defect caught: a gate that refuses the safe forms gets switched off.
    const res = inFixtureRepo({ 'scripts/a.sh': body });
    expect(res.exitCode, res.stderr).toBe(0);
  });

  it('fails an empty scope rather than passing it', () => {
    // Defect caught: a moved scripts directory turning the gate into a silent pass.
    const res = inFixtureRepo({ 'other/a.sh': script('true') });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/matched no shell scripts/);
  });

  it('passes on this repository', () => {
    // Defect caught: a values-file write in the tree that truncates the live file.
    const res = spawnSync('bash', [GATE], { encoding: 'utf8', ...SPAWN_GUARD });
    expect(res.status, res.stderr).toBe(0);
  });
});
