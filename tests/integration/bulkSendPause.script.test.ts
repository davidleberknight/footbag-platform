/**
 * scripts/bulk-send-pause.sh, the stop for a bulk send going wrong, driven end
 * to end through a stand-in ssh client against a database built from the real
 * schema. The case set is shared by the three runtime levers; see the harness.
 */
import { describePauseLever } from '../fixtures/pauseLeverHarness';
import { createScratchDir } from '../fixtures/scratchDir';

describePauseLever(
  {
    script: 'scripts/bulk-send-pause.sh',
    configKey: 'bulk_send_paused',
    label: 'bulk-send-pause',
    pausedLine: 'bulk sending on staging: STOPPED',
    // The switch is one of the things that can hold bulk mail, so a clear one
    // names the others and never says mail is going out.
    clearLine: 'bulk sending on staging: NOT PAUSED\n'
      + '  This switch is not holding bulk mail. The automatic bounce and complaint halt',
    clearMustNotSay: [/RELEASING/, /is releasing bulk mail/],
  },
  createScratchDir,
);
