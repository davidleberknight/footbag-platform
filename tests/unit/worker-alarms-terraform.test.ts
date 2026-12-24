/**
 * The two alarms that say the background worker needs somebody: the missed-run
 * alarm, which reads the scheduler's heartbeat line, and the application error
 * alarm, which every job failure raises.
 *
 * Each filter is run against the line the application really writes at the level
 * production keeps, because a filter that matches nothing leaves its alarm
 * silent and `terraform validate` cannot tell. Read from the HCL as text: the
 * suite has no initialized tree and no credential, by design.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { hclBlocks } from '../fixtures/hclBlocks';
import { REPO_ROOT } from '../fixtures/sourceTree';
import { createLogger, type Logger } from '../../src/config/logger';

const read = (...parts: string[]): string => readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

type LogLine = Record<string, unknown>;

/** The line the logger writes at production's level, or null where it drops it. */
function written(level: keyof Logger, msg: string, meta: Record<string, unknown>): LogLine | null {
  const out: string[] = [];
  const keep = (line: unknown): void => { out.push(String(line)); };
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(keep),
    vi.spyOn(console, 'error').mockImplementation(keep),
  ];
  try {
    createLogger('warn')[level](msg, meta);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return out.length === 0 ? null : JSON.parse(out.join('')) as LogLine;
}

function block(tree: string, type: string, name: string): string {
  const found = hclBlocks(read('terraform', tree, 'cloudwatch.tf'), 'resource')
    .filter((b) => b.type === type && b.name === name);
  expect(found, `${tree} ${type} ${name}`).toHaveLength(1);
  return found[0].body.replace(/^\s*#.*$/gm, '');
}

/** One setting as written, quotes and escapes undone; undefined where absent. */
function setting(body: string, key: string): string | undefined {
  const raw = new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`, 'm').exec(body)?.[1];
  return raw?.replace(/^"(.*)"$/, '$1').replaceAll('\\"', '"');
}

/** Whether a filter pattern matches a line. A term this cannot read throws. */
function matches(pattern: string, line: LogLine): boolean {
  const inner = /^\{ (.+) \}$/.exec(pattern)?.[1];
  if (inner === undefined) throw new Error(`unreadable filter pattern: ${pattern}`);
  return inner.split(' && ').every((term) => {
    const m = /^\(?\$\.(\w+) (=|!=) "([^"]*)"\)?$/.exec(term);
    if (!m) throw new Error(`unreadable filter term: ${term}`);
    return (line[m[1]] === m[3]) === (m[2] === '=');
  });
}

/** A filter and the alarm that watches what it publishes. */
function pair(tree: string, filterName: string, alarmName: string) {
  const filter = block(tree, 'aws_cloudwatch_log_metric_filter', filterName);
  const alarm = block(tree, 'aws_cloudwatch_metric_alarm', alarmName);
  const published = filter.slice(filter.indexOf('metric_transformation'));
  expect(setting(filter, 'log_group_name'), 'reads the application log').toBe('aws_cloudwatch_log_group.app.name');
  expect(setting(alarm, 'metric_name'), 'watches what the filter publishes').toBe(setting(published, 'name'));
  expect(setting(alarm, 'namespace')).toBe(setting(published, 'namespace'));
  expect(alarm, 'watches the undimensioned metric, unmuted').not.toMatch(/^\s*(dimensions|actions_enabled)\s*=/m);
  expect(setting(alarm, 'alarm_actions')).toBe('[aws_sns_topic.alarms.arn]');
  const threshold = Number(setting(alarm, 'threshold'));
  const comparison = setting(alarm, 'comparison_operator');
  const breaches: Record<string, (n: number) => boolean> = {
    GreaterThanThreshold: (n) => n > threshold,
    GreaterThanOrEqualToThreshold: (n) => n >= threshold,
  };
  expect(Object.keys(breaches)).toContain(comparison);
  return { pattern: setting(filter, 'pattern')!, published, alarm, breaches: breaches[comparison!] };
}

describe.each(['production', 'staging'])('%s worker alarms', (tree) => {
  // Defect caught: the worker dies, or a job stops running, and no alarm fires.
  it('raises the missed-run alarm on one overdue job, and when the heartbeat stops', () => {
    const call = /logger\.(\w+)\('([\w.]+)', \{ (\w+): overdueJobs\.length, overdueJobs \}\)/
      .exec(read('src', 'services', 'jobRegistry.ts'));
    expect(call, 'the scheduler writes its heartbeat line').not.toBeNull();
    const [, level, msg, countField] = call!;
    const line = written(level as keyof Logger, msg, { [countField]: 1, overdueJobs: ['SYS_Example'] });
    expect(line, 'production keeps the heartbeat line').not.toBeNull();

    const { pattern, published, alarm, breaches } = pair(tree, 'jobs_heartbeat', 'jobs_missed_run');
    expect(matches(pattern, line!)).toBe(true);
    expect(matches(pattern, { ...line, msg: 'another line' })).toBe(false);
    const counted = Number(line![setting(published, 'value')!.replace(/^\$\./, '')]);
    expect(counted).toBe(1);
    expect(setting(alarm, 'statistic')).toBe('Maximum');
    expect(breaches(counted)).toBe(true);
    expect(breaches(0)).toBe(false);

    // Three five-minute periods, so a normal restart never trips it.
    // Consecutive means all three breach; the provider's default is all of them.
    expect(setting(alarm, 'evaluation_periods')).toBe('3');
    expect(setting(alarm, 'datapoints_to_alarm') ?? '3', 'all three periods').toBe('3');
    expect(setting(alarm, 'period')).toBe('300');
    // Silence is the dead worker. A default value would fill it with zeros
    // whenever the web process logs, and the alarm would read all well.
    expect(setting(alarm, 'treat_missing_data')).toBe('breaching');
    expect(setting(published, 'default_value')).toBeUndefined();
  });

  // Defect caught: a job fails, or the site logs errors, and no alarm fires; or
  // production goes quiet about having no administrator, as staging does.
  it('raises the error alarm on one job failure logged at error', () => {
    const { pattern, published, alarm, breaches } = pair(tree, 'app_errors', 'app_errors');
    expect(matches(pattern, written('error', 'SYS_Example: failed', { errorClass: 'Error' })!)).toBe(true);
    expect(matches(pattern, written('warn', 'SYS_Example: slow', {})!)).toBe(false);
    expect(setting(published, 'value')).toBe('1');
    expect(setting(alarm, 'statistic')).toBe('Sum');
    expect(setting(alarm, 'evaluation_periods')).toBe('1');
    expect(breaches(1)).toBe(true);
    expect(breaches(0)).toBe(false);

    // Staging's routine rebuilds leave no administrator, so that one line is
    // expected there and only there.
    expect(matches(pattern, written('error', 'admin.none_left', {})!)).toBe(tree === 'production');
  });
});
