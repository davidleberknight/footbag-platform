/**
 * Money read from a person and shown to one. An amount typed in US dollars is
 * read into whole cents: a plain number, a leading dollar sign and proper
 * thousands groups are read exactly; anything else is refused rather than
 * guessed. A payment's amount is shown as what was charged beside its price.
 */
import { describe, it, expect } from 'vitest';
import { describeCharge, parseTypedDollars } from '../../src/lib/money';

describe('describeCharge', () => {
  const charged = (chargedAmount: number, chargedCurrency: string) =>
    describeCharge('$25.00 USD', { chargedAmount, chargedCurrency, isYearlyCharge: false });

  // Defect caught: someone charged in their own currency is shown a figure they
  // were not charged, or one a hundred or ten times too large or small.
  it('shows the amount charged in its own currency, with the decimals that currency has', () => {
    expect(charged(2341, 'EUR')).toBe('23.41 EUR ($25.00 USD)');
    expect(charged(2341, 'eur')).toBe('23.41 EUR ($25.00 USD)');
    expect(charged(3914, 'JPY')).toBe('3914 JPY ($25.00 USD)');
    expect(charged(7675, 'KWD')).toBe('7.675 KWD ($25.00 USD)');
    expect(charged(320_000, 'ISK')).toBe('3200.00 ISK ($25.00 USD)');
  });

  // Defect caught: a dollar payment claims a conversion, or a yearly charge
  // claims dollars were taken from someone charged in another currency.
  it('shows the price alone, and says a yearly charge may have been converted', () => {
    const none = { chargedAmount: null, chargedCurrency: null };
    expect(describeCharge('$25.00 USD', { ...none, isYearlyCharge: false })).toBe('$25.00 USD');
    expect(describeCharge('$25.00 USD', { ...none, isYearlyCharge: true }))
      .toBe('$25.00 USD (converted if another currency was chosen at checkout)');
  });
});

describe('parseTypedDollars', () => {
  // Defect caught: a typed amount is charged as a different one.
  it('reads whole dollars, cents, a dollar sign and thousands groups exactly', () => {
    for (const [typed, cents] of [
      ['150', 15_000], ['25', 2_500], ['42.5', 4_250], ['42.50', 4_250], [' $25 ', 2_500],
      ['0.29', 29], ['1,250', 125_000], ['$1,250.05', 125_005], ['12,345,678', 1_234_567_800],
    ] as const) {
      expect(parseTypedDollars(typed), typed).toEqual({ status: 'ok', cents });
    }
  });

  // Defect caught: a decimal comma or stray text is dropped and the rest read
  // as a larger amount.
  it('refuses a misplaced comma and anything that is not a number', () => {
    for (const typed of ['150,00', '12,50', '10,5', '1,00', '1,2500', '1250,000', '0,500', ',500', '1,250,00', '1.250,00', 'abc', '2e3', '-25', '25.', '25 dollars']) {
      expect(parseTypedDollars(typed), typed).toEqual({ status: 'not_a_number' });
    }
  });

  it('tells an empty field and an amount finer than a cent apart', () => {
    for (const typed of ['', '  ', '$']) expect(parseTypedDollars(typed), typed).toEqual({ status: 'empty' });
    for (const typed of ['42.505', '1,250.001', '.001']) {
      expect(parseTypedDollars(typed), typed).toEqual({ status: 'finer_than_a_cent' });
    }
  });
});
