/**
 * Reads an amount a person typed in US dollars into whole cents. The caller
 * already knows the text came from a dollar field: the unit is never worked out
 * from how the text looks. It returns what is wrong rather than a guess, since
 * charging a different amount from the one typed is worse than asking again.
 */
export type TypedAmount =
  | { status: 'ok'; cents: number }
  | { status: 'empty' }
  | { status: 'not_a_number' }
  | { status: 'finer_than_a_cent' };

// Commas are accepted only as thousands groups, so a decimal comma is refused
// instead of being dropped and read as an amount a hundred times larger.
const DOLLARS = /^(\d+|[1-9]\d{0,2}(?:,\d{3})+)?(?:\.(\d+))?$/;

export function parseTypedDollars(raw: string): TypedAmount {
  const text = raw.trim().replace(/^\$/, '');
  if (text === '') return { status: 'empty' };
  const match = DOLLARS.exec(text);
  if (!match) return { status: 'not_a_number' };
  const [, dollars, cents = ''] = match;
  if (cents.length > 2) return { status: 'finer_than_a_cent' };
  if (dollars === undefined) return { status: 'not_a_number' };
  return { status: 'ok', cents: Number(dollars.replace(/,/g, '')) * 100 + Number(cents.padEnd(2, '0')) };
}

// The provider states an amount in the currency's smallest unit. Most
// currencies have a hundred to the whole; these are the ones that do not.
const NO_DECIMALS = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA',
  'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);
const THREE_DECIMALS = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

function smallestUnitText(amount: number, code: string): string {
  if (NO_DECIMALS.has(code)) return String(amount);
  if (THREE_DECIMALS.has(code)) return (amount / 1000).toFixed(3);
  return (amount / 100).toFixed(2);
}

/**
 * A payment's amount for a person to read: what they were charged in their own
 * currency beside the price, or the price alone when they paid in it. A yearly
 * charge never records a conversion, so its price says there may have been one
 * rather than claiming the price was what the card paid.
 */
export function describeCharge(
  priceDisplay: string,
  charge: { chargedAmount: number | null; chargedCurrency: string | null; isYearlyCharge: boolean },
): string {
  if (charge.chargedAmount !== null && charge.chargedCurrency !== null) {
    const code = charge.chargedCurrency.toUpperCase();
    return `${smallestUnitText(charge.chargedAmount, code)} ${code} (${priceDisplay})`;
  }
  return charge.isYearlyCharge
    ? `${priceDisplay} (converted if another currency was chosen at checkout)`
    : priceDisplay;
}
