/**
 * What is withheld from every log line, and how a caught error is described on
 * one. Loads no configuration, so the image worker, which carries none of the
 * application's, withholds the same values.
 */

// Value shapes that are never written. The account-token shape is 32 random
// bytes in base64url: 43 characters standing alone, mixing upper and lower
// case. Record ids (a prefix plus a UUID), slugs and hex hashes are all one
// case or another length, so they are left intact.
//
// The address and signed-token searches match a whole run of characters and make
// the part that identifies it optional, so a run that is neither is passed over
// once. Required instead, the search would retry from every character of the
// run, and one long unbroken value would hold the process for seconds.
type Replacement = string | ((match: string, identifyingTail?: string) => string);
const REDACTIONS: Array<[RegExp, Replacement]> = [
  [
    /[A-Za-z0-9._%+-]+(@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})?/g,
    (match, tail) => (tail ? '[redacted-email]' : match),
  ],
  [
    /eyJ[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)?/g,
    (match, tail) => (tail ? '[redacted]' : match),
  ],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]+|\bwhsec_[A-Za-z0-9]+/g, '[redacted]'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted]'],
  [
    /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]{0,42}[A-Z])(?=[A-Za-z0-9_-]{0,42}[a-z])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
    '[redacted]',
  ],
];

// Metadata keys whose whole value is withheld, matched case-insensitively
// anywhere in the key (so `newPassword` and `Set-Cookie` are covered).
const SECRET_KEY = /pass(?:word|wd)|secret|cookie|authorization|signature/i;

export function redactString(text: string): string {
  let out = text;
  for (const [pattern, replacement] of REDACTIONS) {
    out = typeof replacement === 'string' ? out.replace(pattern, replacement) : out.replace(pattern, replacement);
  }
  return out;
}

export function redact(value: unknown): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value instanceof Error) return redactString(`${value.name}: ${value.message}`);
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? '[redacted]' : redact(inner);
    }
    return out;
  }
  return value;
}

export interface DescribedError {
  error: string;
  errorClass: string;
  errorCode?: string;
  stack?: string;
}

/**
 * The fields a line carries for an error nobody expected: enough to find where
 * it came from. The code is the error's own or, where a library wrapped the
 * real failure, its cause's. The logger redacts them like any other value.
 */
export function describeError(err: unknown): DescribedError {
  if (!(err instanceof Error)) return { error: String(err), errorClass: typeof err };
  const code = (err as { code?: unknown }).code ?? (err.cause as { code?: unknown } | null | undefined)?.code;
  return {
    error: err.message,
    errorClass: err.name,
    ...(typeof code === 'string' ? { errorCode: code } : {}),
    ...(err.stack ? { stack: err.stack } : {}),
  };
}
