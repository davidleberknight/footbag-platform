/**
 * scripts/outbound-mail-pause.sh, the fast stop for all outbound mail, driven
 * end to end through a stand-in ssh client against a database built from the
 * real schema. The case set is shared by the three runtime levers; see the
 * harness.
 */
import BetterSqlite3 from 'better-sqlite3';
import { describe, it, expect } from 'vitest';

import { insertSystemConfig } from '../fixtures/factories';
import { describePauseLever, pauseLeverHarness } from '../fixtures/pauseLeverHarness';
import { createScratchDir } from '../fixtures/scratchDir';
import { requireToolInCI } from '../fixtures/toolAvailability';

describePauseLever(
  {
    script: 'scripts/outbound-mail-pause.sh',
    configKey: 'email_outbox_paused',
    label: 'outbound-mail-pause',
    pausedLine: 'outbound mail on staging: PAUSED',
    clearLine: 'outbound mail on staging: DRAINING',
  },
  createScratchDir,
);

// The root-side body runs the sqlite3 CLI, as it does on a host.
describe.skipIf(!requireToolInCI('sqlite3', '-version'))('a clear outbound-mail switch while bulk mail is held', () => {
  it('says bulk mail may still be held, before the resume and in the report', () => {
    // Defect caught: an operator who resumes mail with the bulk-send pause
    // still on is told everything queued is going out, and leaves an
    // announcement sitting in the queue.
    const h = pauseLeverHarness(
      createScratchDir('outbound-mail-bulk-held'),
      'scripts/outbound-mail-pause.sh',
      'email_outbox_paused',
    );
    try {
      const db = new BetterSqlite3(h.hostDbPath());
      try {
        insertSystemConfig(db, { config_key: 'bulk_send_paused', value_json: '1', reason_text: 'wrong list' });
      } finally {
        db.close();
      }
      const res = h.run(['--target', 'staging', '--resume', '--reason', 'template corrected', '--yes']);
      expect(res.status, res.stderr).toBe(0);
      const [before, report] = res.stdout.split('outbound mail on staging: DRAINING');
      for (const said of [before, report]) {
        expect(said).toMatch(/bulk-send\s+pause/);
        expect(said).toMatch(/bounce\s+and\s+complaint\s+halt/);
      }
      expect(res.stdout).not.toMatch(/sending normally/);
    } finally {
      h.dispose();
    }
  });
});
