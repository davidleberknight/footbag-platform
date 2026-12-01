/**
 * The monthly cost budget's notifications reach everyone on the watch.
 *
 * The budget is the one spend control that warns on a forecast, before the
 * money is spent, and it mails its subscribers directly rather than through an
 * alarm topic. A notification that lists only the account mailbox reaches one
 * person, while every other alarm that needs someone to act reaches the
 * operations alert group too.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hclBlocks } from '../fixtures/hclBlocks';

const budgetsTf = readFileSync(resolve(__dirname, '../../terraform/production/budgets.tf'), 'utf8');
const budget = hclBlocks(budgetsTf, 'resource').find((b) => b.type === 'aws_budgets_budget' && b.name === 'monthly_cost');

describe('monthly cost budget notifications', () => {
  // Defect caught: a forecast or actual overspend mailed only to the account
  // mailbox, so the operations alert group never hears of a runaway bill.
  it('send both the actual and the forecast notification to the account mailbox and the alert group', () => {
    expect(budget, 'aws_budgets_budget.monthly_cost').toBeDefined();
    const notifications = [...budget!.body.matchAll(/notification\s*\{([\s\S]*?)\n\s*\}/g)].map((m) => m[1]);
    const types = notifications.map((n) => /notification_type\s*=\s*"(\w+)"/.exec(n)?.[1]).sort();
    expect(types).toEqual(['ACTUAL', 'FORECASTED']);
    for (const n of notifications) {
      const subscribers = /subscriber_email_addresses\s*=\s*(.+)/.exec(n)?.[1] ?? '';
      expect(subscribers, n).toContain('var.alarm_email');
      expect(subscribers, n).toContain('var.ops_alert_email');
      // The group's address is empty until the group exists, and an empty
      // subscriber address is refused by the Budgets API.
      expect(subscribers, n).toMatch(/^compact\(/);
    }
  });
});
