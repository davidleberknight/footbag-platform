/**
 * The webhook delivery alarm must fire on one unsettled payment.
 *
 * The site takes a few payments a day, and the provider spaces its retries out,
 * so the failures a mismatched signing secret causes arrive over hours. A window
 * of minutes never holds enough of them, and `terraform validate` cannot tell.
 *
 * Read from the HCL as text: the suite has no initialized tree and no
 * credential, by design.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { hclBlocks } from '../fixtures/hclBlocks';

const HOUR = 3600;

/**
 * One event refused every time: the first attempt and three retries over a few
 * hours, the provider's published sandbox schedule. Its live schedule is longer
 * and publishes no intervals.
 */
const ONE_PAYMENT_REFUSED = [0, 1 * HOUR, 3 * HOUR, 6 * HOUR];

/**
 * A healthy recurring signup whose invoice events all arrive before the
 * subscription they belong to: each is refused once, then succeeds.
 */
const SIGNUP_OUT_OF_ORDER = [0, 1, 2];

function webhookBlock(tree: string, type: string): string {
  const source = readFileSync(resolve(__dirname, `../../terraform/${tree}/cloudwatch.tf`), 'utf-8');
  const block = hclBlocks(source, 'resource').find((b) => b.type === type && b.name === 'webhook_delivery_failures');
  expect(block, `${tree} webhook ${type}`).toBeDefined();
  return block!.body.replace(/^\s*#.*$/gm, '');
}

function alarm(tree: string): { windowSeconds: number; fires: (sum: number) => boolean } {
  const body = webhookBlock(tree, 'aws_cloudwatch_metric_alarm');
  const value = (key: string): string => {
    const m = new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\s]+)"?`, 'm').exec(body);
    expect(m, `${tree} ${key}`).not.toBeNull();
    return m![1]!;
  };
  expect(value('statistic')).toBe('Sum');
  expect(value('comparison_operator')).toBe('GreaterThanThreshold');
  expect(value('evaluation_periods')).toBe('1');
  const threshold = Number(value('threshold'));
  return { windowSeconds: Number(value('period')), fires: (sum) => sum > threshold };
}

/** The most failures any one window of the alarm's length holds. */
function mostInOneWindow(failures: number[], windowSeconds: number): number {
  return Math.max(...failures.map(
    (start) => failures.filter((t) => t >= start && t < start + windowSeconds).length,
  ));
}

describe.each(['production', 'staging'])('%s webhook delivery alarm', (tree) => {
  it('fires when every delivery of a single payment is refused', () => {
    const { windowSeconds, fires } = alarm(tree);
    expect(fires(mostInOneWindow(ONE_PAYMENT_REFUSED, windowSeconds))).toBe(true);
  });

  it('stays quiet for one signup whose events arrive out of order', () => {
    const { windowSeconds, fires } = alarm(tree);
    expect(fires(mostInOneWindow(SIGNUP_OUT_OF_ORDER, windowSeconds))).toBe(false);
  });

  it('counts every refused delivery the application logs, whatever its reason', () => {
    // Defect caught: a filter that reads another log group, or that matches one
    // reason or level only, so a mismatched signing secret refuses every
    // payment notice and the count stays at zero.
    const filter = webhookBlock(tree, 'aws_cloudwatch_log_metric_filter');
    expect(filter).toMatch(/^\s*log_group_name\s*=\s*aws_cloudwatch_log_group\.app\.name\s*$/m);
    expect(filter).toMatch(/^\s*pattern\s*=\s*"\{ \$\.msg = \\"webhook\.delivery_failed\\" \}"\s*$/m);
    expect(filter).toMatch(/^\s*value\s*=\s*"1"\s*$/m);
  });

  it('watches the metric that count is published to, and is always on', () => {
    // Defect caught: an alarm over a metric nothing publishes, one that a
    // switch or a muted action keeps silent, or one that never says it cleared.
    const watching = webhookBlock(tree, 'aws_cloudwatch_metric_alarm');
    const filter = webhookBlock(tree, 'aws_cloudwatch_log_metric_filter');
    const setting = (body: string, key: string): string | undefined =>
      new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`, 'm').exec(body)?.[1];
    const transformation = filter.slice(filter.indexOf('metric_transformation'));
    expect(setting(watching, 'metric_name')).toBe('"WebhookDeliveryFailures"');
    expect(setting(transformation, 'name')).toBe('"WebhookDeliveryFailures"');
    expect(setting(watching, 'namespace')).toBe('"Footbag/${var.environment}"');
    expect(setting(transformation, 'namespace')).toBe('"Footbag/${var.environment}"');
    expect(watching).not.toMatch(/^\s*(dimensions|count|for_each|actions_enabled)\s*=/m);
    expect(setting(watching, 'treat_missing_data')).toBe('"notBreaching"');
    expect(setting(watching, 'alarm_actions')).toBe('[aws_sns_topic.alarms.arn]');
    expect(setting(watching, 'ok_actions')).toBe('[aws_sns_topic.alarms.arn]');
  });

  // Past a day CloudWatch evaluates once an hour instead of every minute.
  it('looks back no more than a day', () => {
    expect(alarm(tree).windowSeconds).toBeLessThanOrEqual(24 * HOUR);
  });
});
