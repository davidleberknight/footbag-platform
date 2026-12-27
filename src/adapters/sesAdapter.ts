/**
 * SesAdapter: interface + implementations + singleton getter for the
 * adapters layer. `LiveSesAdapter` sends via AWS
 * SES in production; `StubSesAdapter` records messages in memory for
 * dev/test. Services call the interface; the getter returns the
 * configured implementation based on `config.sesAdapter`.
 */
import { randomUUID } from 'node:crypto';
import { SESClient, SendEmailCommand, SendRawEmailCommand } from '@aws-sdk/client-ses';
import {
  SESv2Client,
  DeleteSuppressedDestinationCommand,
  NotFoundException,
} from '@aws-sdk/client-sesv2';
import { config } from '../config/env';
import { awsRequestHandler } from './awsHttpTimeouts';

/**
 * Assembles the RFC 5322 message for a send that carries custom headers. SES's
 * simple send call has no field for them, so a message needing the one-click
 * unsubscribe pair goes out as raw MIME instead. Kept to a single plain-text
 * part, matching the plain-text-only rule the rest of the send path follows:
 * an interpolated member-supplied value cannot inject a header when the body is
 * one text part and every header here is either built from values the platform
 * owns or escaped, as the sender's name and the subject are.
 *
 * The body goes out as base64 in short lines. SES takes no raw message with a
 * line over 1,000 characters, and a newsletter paragraph with no line break in
 * it is one line however long it is.
 */
function buildRawMessage(msg: SesMessage, sender: Sender): string {
  const headerLines = [
    `From: ${fromHeaderValue(sender)}`,
    // Guarded like the subject rather than trusted. Upstream validation should
    // already exclude a CRLF in an address, but this is the one place where a
    // stray one stops being bad data and becomes an injected header.
    `To: ${encodeHeaderValue(msg.to)}`,
    `Subject: ${encodeHeaderValue(msg.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    ...Object.entries(msg.headers ?? {}).map(([name, value]) => `${name}: ${value}`),
  ];
  const bodyLines = Buffer.from(msg.bodyText, 'utf8').toString('base64').match(/.{1,76}/g) ?? [];
  return `${headerLines.join('\r\n')}\r\n\r\n${bodyLines.join('\r\n')}`;
}

/** The most text one encoded word can carry: the mail standard caps a word at
 *  75 characters, its 12 characters of framing included. */
const ENCODED_WORD_MAX_BYTES = 45;

/**
 * A subject or a sender's name is member-visible text and may hold non-ASCII or
 * a newline. Encoded words make a newline in the value impossible to read as
 * the start of another header. A long value becomes several words on folded
 * lines, split only between characters, because a mail reader decodes each word
 * on its own.
 */
function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  const chunks: string[] = [];
  let chunk = '';
  for (const char of value) {
    if (Buffer.byteLength(chunk + char, 'utf8') > ENCODED_WORD_MAX_BYTES) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  chunks.push(chunk);
  return chunks.map((text) => `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`).join('\r\n ');
}

interface Sender {
  /** Null when the sender is a bare address. */
  name: string | null;
  address: string;
}

/**
 * Splits `Name <address>`. The address is whatever the last angle brackets
 * hold, so a name with brackets or an address of its own cannot become the
 * address the message is sent from. A control character in the name, a line
 * break above all, becomes a space.
 */
function parseSender(from: string): Sender {
  const named = /^(.*) <([^<>\s]+)>$/s.exec(from);
  if (!named) return { name: null, address: from };
  const name = named[1]!.replace(/[\x00-\x1F\x7F-\x9F\u2028\u2029]+/g, ' ').trim();
  return { name: name || null, address: named[2]! };
}

/**
 * The sender as the From header carries it. Quoting is what keeps punctuation
 * in a name from being read as an address or a second sender; a name outside
 * printable ASCII is encoded words instead, which are never quoted.
 */
function fromHeaderValue({ name, address }: Sender): string {
  if (name === null) return address;
  return /^[\x20-\x7E]*$/.test(name)
    ? `"${name.replace(/["\\]/g, '\\$&')}" <${address}>`
    : `${encodeHeaderValue(name)}\r\n <${address}>`;
}

export interface SesMessage {
  to: string;
  subject: string;
  bodyText: string;
  // A bare address, or `Name <address>` with the name as plain text: the live
  // adapter does the quoting and encoding, so a caller escapes nothing.
  from?: string;
  // The SES configuration set the send is attributed to. Transactional and
  // bulk mail run as separate streams so a complaint spike on one cannot
  // degrade the sending reputation of the other; the configuration set is
  // where SES keeps those metrics apart. Omitted while the sets are not yet
  // provisioned, in which case the send falls back to the account default.
  configurationSet?: string;
  // Headers the receiving mail client acts on rather than the reader: the
  // one-click unsubscribe pair on bulk mail, which the client renders as its
  // own control. A body link would train members to click links arriving in
  // mail, which the anti-phishing policy rules out, so the affordance lives in
  // the envelope instead. Present only on bulk sends.
  headers?: Record<string, string>;
}

export interface SesSendResult {
  messageId: string;
  deliveredAt: string;
}

export interface SesAdapter {
  sendEmail(msg: SesMessage): Promise<SesSendResult>;
  /**
   * Takes one address off the provider's account-level suppression list. The
   * provider silently drops every send to a listed address, verification and
   * password-reset mail included, so a member proving their address works
   * again could never receive the proof without this. An address that is not
   * listed is already in the state asked for, so that answer is success.
   */
  liftSuppression(address: string): Promise<void>;
  captureCurrentMessageIndex(): number | null;
}

interface StubSentMessage extends SesMessage {
  messageId: string;
  deliveredAt: string;
}

export interface StubSesAdapter extends SesAdapter {
  readonly sentMessages: readonly StubSentMessage[];
  readonly liftedAddresses: readonly string[];
  clear(): void;
  failNext(error: Error): void;
  failNextLift(error: Error): void;
}

export function createLiveSesAdapter(opts: {
  region?: string;
  fromIdentity: string;
  sesClient?: SESClient;
  sesv2Client?: SESv2Client;
}): SesAdapter {
  const client =
    opts.sesClient ??
    new SESClient({ ...(opts.region ? { region: opts.region } : {}), requestHandler: awsRequestHandler() });
  // The suppression list exists only in the provider's second API generation;
  // the send calls stay on the first, which the sending stack is built on.
  const v2 =
    opts.sesv2Client ??
    new SESv2Client({ ...(opts.region ? { region: opts.region } : {}), requestHandler: awsRequestHandler() });
  const defaultFrom = opts.fromIdentity;
  return {
    async liftSuppression(address) {
      try {
        await v2.send(new DeleteSuppressedDestinationCommand({ EmailAddress: address }));
      } catch (err) {
        if (err instanceof NotFoundException) return;
        throw err;
      }
    },
    async sendEmail(msg) {
      const sender = parseSender(msg.from ?? defaultFrom);
      // A message carrying custom headers goes out as raw MIME, because the
      // simple send call has nowhere to put them. Everything else keeps the
      // simple call, which needs no message assembly of ours. The raw envelope
      // sender is the bare address, because the sending permission is limited
      // by address and the name is already in the message's own From header.
      // The simple call has no header of its own, so its sender carries the
      // name, on one line because it is a value and not a header to fold.
      const res = msg.headers && Object.keys(msg.headers).length > 0
        ? await client.send(new SendRawEmailCommand({
          Source: sender.address,
          Destinations: [msg.to],
          RawMessage: { Data: Buffer.from(buildRawMessage(msg, sender), 'utf8') },
          ConfigurationSetName: msg.configurationSet,
        }))
        : await client.send(new SendEmailCommand({
          Source: fromHeaderValue(sender).replace(/\r\n /g, ' '),
          Destination: { ToAddresses: [msg.to] },
          Message: {
            Subject: { Data: msg.subject, Charset: 'UTF-8' },
            Body: { Text: { Data: msg.bodyText, Charset: 'UTF-8' } },
          },
          ConfigurationSetName: msg.configurationSet,
        }));
      if (!res.MessageId) {
        throw new Error('SES SendEmail returned no MessageId');
      }
      return {
        messageId: res.MessageId,
        deliveredAt: new Date().toISOString(),
      };
    },
    captureCurrentMessageIndex() {
      return null;
    },
  };
}

export function createStubSesAdapter(): StubSesAdapter {
  const sent: StubSentMessage[] = [];
  const lifted: string[] = [];
  let pendingError: Error | null = null;
  let pendingLiftError: Error | null = null;
  return {
    get sentMessages() {
      return sent;
    },
    get liftedAddresses() {
      return lifted;
    },
    clear() {
      sent.length = 0;
      lifted.length = 0;
      pendingError = null;
      pendingLiftError = null;
    },
    failNext(error: Error) {
      pendingError = error;
    },
    failNextLift(error: Error) {
      pendingLiftError = error;
    },
    async liftSuppression(address) {
      if (pendingLiftError) {
        const err = pendingLiftError;
        pendingLiftError = null;
        throw err;
      }
      lifted.push(address);
    },
    async sendEmail(msg) {
      if (pendingError) {
        const err = pendingError;
        pendingError = null;
        throw err;
      }
      const record: StubSentMessage = {
        ...msg,
        messageId: `stub-${randomUUID()}`,
        deliveredAt: new Date().toISOString(),
      };
      sent.push(record);
      return { messageId: record.messageId, deliveredAt: record.deliveredAt };
    },
    captureCurrentMessageIndex() {
      return sent.length;
    },
  };
}

let singleton: SesAdapter | null = null;
let stubSingleton: StubSesAdapter | null = null;

export function getSesAdapter(): SesAdapter {
  if (singleton) return singleton;
  if (config.sesAdapter === 'live') {
    // The Vitest runner must never resolve the live sender through the
    // application path: a test that reached this branch could deliver real
    // mail to a real mailbox. Staging's email is the stub adapter; the live
    // sender is reached only in production, through this accessor, and by the
    // operator's production verification script, which sends to the mailbox
    // simulator.
    if (config.isTestRunner) {
      throw new Error(
        'getSesAdapter() refuses SES_ADAPTER=live under the Vitest runner; a test must use the stub adapter or inject a double',
      );
    }
    if (!config.sesFromIdentity) {
      throw new Error('SES_FROM_IDENTITY is required when SES_ADAPTER=live');
    }
    singleton = createLiveSesAdapter({
      region: config.awsRegion,
      fromIdentity: config.sesFromIdentity,
    });
  } else {
    stubSingleton = createStubSesAdapter();
    singleton = stubSingleton;
  }
  return singleton;
}

/** Exposes the in-memory stub adapter for test inspection. Null unless SES_ADAPTER=stub. */
export function getStubSesAdapterForTests(): StubSesAdapter | null {
  return stubSingleton;
}

/**
 * Installs a double in place of the resolved adapter. A suite that must run
 * with SES_ADAPTER=live for the config-gated rendering (the simulated-email
 * card hides under the live adapter) injects a double here, because the
 * accessor refuses to construct the real live sender under the test runner.
 */
export function setSesAdapterForTests(adapter: SesAdapter): void {
  singleton = adapter;
}

export function resetSesAdapterForTests(): void {
  singleton = null;
  stubSingleton = null;
}
