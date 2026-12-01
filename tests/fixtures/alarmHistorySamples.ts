/**
 * CloudWatch alarm history as `cloudwatch describe-alarm-history --output json`
 * returns it, for the tests of the code that proves alarm notices from it.
 *
 * `alarm-history-action.sample.json` holds two real Action items captured on
 * 2026-11-30 from production's footbag-production-break-glass-host-access alarm
 * (history type Action): its raise and its return to OK on 2026-11-26, each
 * published to the alarm topic. `alarm-history-state.sample.json` holds the two
 * StateUpdate items for the same changes. In both the account id is replaced by
 * the documentation placeholder 111122223333, matched as the literal id so the
 * 13-digit epoch-millisecond `stateUpdateTimestamp` is untouched. They show
 * `HistoryData` as a JSON string, `stateUpdateTimestamp` as epoch milliseconds,
 * `Timestamp` with a local offset, and the new state inside `publishedMessage`,
 * a JSON string whose `default` member is itself a JSON string.
 *
 * Every other item here is SYNTHETIC: built from one of those captures by
 * changing only the fields under test. The failed Action item's shape (an
 * `actionState` other than Succeeded, with the history summary saying the action
 * failed) is from AWS's documentation, not a capture; the code treats any state
 * but Succeeded as a failure, so the exact word does not decide the outcome.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface AlarmHistoryItem {
  AlarmName: string;
  AlarmType: string;
  Timestamp: string;
  HistoryItemType: string;
  HistorySummary: string;
  HistoryData: string;
}
interface HistoryFile { AlarmHistoryItems: AlarmHistoryItem[] }

const read = (name: string): HistoryFile => JSON.parse(readFileSync(join(__dirname, name), 'utf-8')) as HistoryFile;

export const CAPTURED_ACTIONS: HistoryFile = read('alarm-history-action.sample.json');
export const CAPTURED_STATES: HistoryFile = read('alarm-history-state.sample.json');
export const SAMPLE_ACCOUNT = '111122223333';
export const SAMPLE_ALARM = 'footbag-production-break-glass-host-access';
export const SAMPLE_TOPIC = `arn:aws:sns:us-east-1:${SAMPLE_ACCOUNT}:footbag-production-alarms`;
/** The raise in the capture: 2026-11-26T04:29:09.926Z. */
export const SAMPLE_RAISE_MS = 1795667349926;
/** The return to OK in the capture: 2026-11-26T04:34:09.919Z. */
export const SAMPLE_CLEAR_MS = 1795667649919;

function capturedAction(state: 'ALARM' | 'OK'): AlarmHistoryItem {
  const item = CAPTURED_ACTIONS.AlarmHistoryItems.find((i) => {
    const d = JSON.parse(i.HistoryData);
    return JSON.parse(JSON.parse(d.publishedMessage).default).NewStateValue === state;
  });
  if (!item) throw new Error(`the captured sample holds no ${state} Action item`);
  return item;
}

/**
 * An Action item made from the captured one for that state, with the change
 * time, the topic and the action state replaced, and the alarm renamed.
 */
export function actionItem(o: {
  alarm?: string; state: 'ALARM' | 'OK'; ms: number; topic?: string; actionState?: string; type?: string;
}): AlarmHistoryItem {
  const base = capturedAction(o.state);
  const d = JSON.parse(base.HistoryData);
  const topic = o.topic ?? SAMPLE_TOPIC;
  d.stateUpdateTimestamp = o.ms;
  d.notificationResource = topic;
  if (o.actionState) d.actionState = o.actionState;
  const alarm = o.alarm ?? SAMPLE_ALARM;
  return {
    ...base,
    AlarmName: alarm,
    AlarmType: o.type ?? base.AlarmType,
    // The item's own time trails the change by a fraction of a second.
    Timestamp: new Date(o.ms + 40).toISOString(),
    HistorySummary: o.actionState && o.actionState !== 'Succeeded'
      ? `Failed to execute action ${topic}`
      : `Successfully executed action ${topic}`,
    HistoryData: JSON.stringify(d),
  };
}

/** A StateUpdate item made from the captured one for that new state. */
export function stateItem(o: { alarm?: string; state: 'ALARM' | 'OK'; at: string }): AlarmHistoryItem {
  const base = CAPTURED_STATES.AlarmHistoryItems.find(
    (i) => JSON.parse(i.HistoryData).newState.stateValue === o.state,
  );
  if (!base) throw new Error(`the captured sample holds no change to ${o.state}`);
  return { ...base, AlarmName: o.alarm ?? SAMPLE_ALARM, Timestamp: o.at };
}

export const history = (items: AlarmHistoryItem[]): string => JSON.stringify({ AlarmHistoryItems: items });
