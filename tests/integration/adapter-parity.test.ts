/**
 * Dev↔staging adapter parity contract.
 *
 * The JwtSigningAdapter, SesAdapter, and MediaStorageAdapter interfaces are
 * the only seam between dev and staging. Both implementations must produce
 * observable outputs with identical structure so the service layer above is
 * free of environment-specific branching. These tests exercise both sides of
 * each seam with injected fake clients standing in for real AWS.
 *
 * Live-AWS parity for kms:Sign is covered in
 * tests/smoke/staging-readiness.test.ts, which is gated behind
 * RUN_STAGING_SMOKE=1 and excluded from the default npm test run. The live
 * SES send has no staging leg: on staging, email is the stub adapter and
 * nothing else, so real sending is first exercised on production by the
 * operator-run scripts/verify-prod-email.sh.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  GetPublicKeyCommand,
  SignCommand,
  type KMSClient,
} from '@aws-sdk/client-kms';
import { SendEmailCommand, SendRawEmailCommand, type SESClient } from '@aws-sdk/client-ses';
import {
  DeleteSuppressedDestinationCommand,
  NotFoundException,
  type SESv2Client,
} from '@aws-sdk/client-sesv2';
import {
  createLocalJwtAdapter,
  createKmsJwtAdapter,
} from '../../src/adapters/jwtSigningAdapter';
import { createCloudFrontSigningAdapter } from '../../src/adapters/cloudFrontSigningAdapter';
import {
  createStubSesAdapter,
  createLiveSesAdapter,
} from '../../src/adapters/sesAdapter';
import {
  createStubSafeBrowsingAdapter,
  createLiveSafeBrowsingAdapter,
} from '../../src/adapters/safeBrowsingAdapter';
import {
  createStubCaptchaAdapter,
  createLiveCaptchaAdapter,
  type CaptchaResult,
} from '../../src/adapters/captchaAdapter';
import { logger } from '../../src/config/logger';
import {
  createStubPaymentAdapter,
  createLivePaymentAdapter,
  PaymentProviderUnreachableError,
  SubscriptionAlreadyEndedError,
} from '../../src/adapters/paymentAdapter';
// Imported to construct the real Stripe error classes the adapter branches on;
// a hand-rolled look-alike would pass a test the running code would fail.
import Stripe from 'stripe';
import {
  createStubSecretsAdapter,
  createLiveSecretsAdapter,
  SecretNotConfiguredError,
} from '../../src/adapters/secretsAdapter';
import {
  GetParameterCommand,
  ParameterNotFound,
} from '@aws-sdk/client-ssm';
import {
  createStubHttpReachabilityAdapter,
  createLiveHttpReachabilityAdapter,
  createDisabledHttpReachabilityAdapter,
} from '../../src/adapters/httpReachabilityAdapter';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { Readable } from 'node:stream';
import {
  createLocalMediaStorageAdapter,
  createS3MediaStorageAdapter,
  type MediaStorageAdapter,
} from '../../src/adapters/mediaStorageAdapter';
import {
  createDatabaseOnlyCuratedAuthoringAdapter,
  createFileCuratedAuthoringAdapter,
  type CuratedAuthoringAdapter,
  type SaveItemKind,
  type TrickSaveFields,
} from '../../src/adapters/curatedAuthoringAdapter';
import {
  createHttpImageAdapter,
  ImageProcessingError,
} from '../../src/adapters/imageProcessingAdapter';
import {
  createHttpVideoTranscodingAdapter,
  VideoTranscodingError,
} from '../../src/adapters/videoTranscodingAdapter';
import sharp from 'sharp';
import { processAvatar } from '../../src/lib/imageProcessing';
import { spawnSync } from 'node:child_process';

import { SPAWN_GUARD } from '../fixtures/spawnGuard';
import { requireToolInCI } from '../fixtures/toolAvailability';
import { createDirectoryLedgerStore, createMemoryLedgerStore } from '../../src/adapters/stubPaymentLedgerStore';
import {
  detectVideoFormat,
  transcodeCuratorVideo,
} from '../../src/lib/videoProcessing';

const ffmpegAvailable = requireToolInCI('ffmpeg');

// Shared shared-secret used by the auth header on web↔image-worker IPC.
const TEST_INTERNAL_SECRET = 'test-internal-event-secret';

// Minimal MediaStorageAdapter test double for adapter-construction tests that
// don't exercise real presigning. Returns deterministic dummy URLs so the
// from-storage wire-shape test can assert what got sent to the worker.
function makeFakeMediaStorage(opts: {
  presignedGet?: (key: string, ttl: number) => Promise<string>;
  presignedPut?: (key: string, contentType: string, ttl: number) => Promise<string>;
} = {}): MediaStorageAdapter {
  return {
    put: async () => {},
    get: async () => Buffer.alloc(0),
    delete: async () => {},
    deleteMany: async () => {},
    constructURL: (key) => `/media-store/${key}`,
    exists: async () => false,
    headSize: async () => null,
    generatePresignedPutUrl: opts.presignedPut ?? (async (key) =>
      `https://fake-presign.example/${key}?put=1`),
    generatePresignedGetUrl: opts.presignedGet ?? (async (key) =>
      `https://fake-presign.example/${key}?get=1`),
  };
}

function makeFakeKmsClient(): KMSClient {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const fake = {
    send: async (cmd: unknown): Promise<unknown> => {
      if (cmd instanceof GetPublicKeyCommand) {
        return { PublicKey: new Uint8Array(publicKey) };
      }
      if (cmd instanceof SignCommand) {
        const message = Buffer.from(cmd.input.Message as Uint8Array);
        const sig = crypto.sign('sha256', message, privateKey);
        return { Signature: new Uint8Array(sig) };
      }
      throw new Error('unexpected KMS command');
    },
  };
  return fake as unknown as KMSClient;
}

function makeFakeSesClient(): {
  client: SESClient;
  captured: SendEmailCommand[];
  capturedRaw: SendRawEmailCommand[];
} {
  const captured: SendEmailCommand[] = [];
  const capturedRaw: SendRawEmailCommand[] = [];
  const fake = {
    send: async (cmd: unknown): Promise<unknown> => {
      if (cmd instanceof SendEmailCommand) {
        captured.push(cmd);
        return { MessageId: `fake-${captured.length}` };
      }
      // Bulk mail carrying unsubscribe headers goes out as raw MIME, which the
      // adapter builds itself. A fake that refused this command left the whole
      // wire format unexercised.
      if (cmd instanceof SendRawEmailCommand) {
        capturedRaw.push(cmd);
        return { MessageId: `fake-raw-${capturedRaw.length}` };
      }
      throw new Error('unexpected SES command');
    },
  };
  return { client: fake as unknown as SESClient, captured, capturedRaw };
}

/** The raw MIME the adapter handed SES, as text. */
function rawMessageOf(cmd: SendRawEmailCommand): string {
  const data = cmd.input.RawMessage?.Data;
  return Buffer.from(data as Uint8Array).toString('utf8');
}

interface CapturedFetchCall {
  url: string;
  init: RequestInit | undefined;
}

function makeFakeSafeBrowsingFetch(
  responseBody: object,
  status = 200,
): { fetch: typeof fetch; captured: CapturedFetchCall[] } {
  const captured: CapturedFetchCall[] = [];
  const fake: typeof fetch = async (input, init) => {
    captured.push({ url: String(input), init });
    return new Response(JSON.stringify(responseBody), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch: fake, captured };
}

function b64urlDecodeJson(seg: string): Record<string, unknown> {
  const pad = seg.length % 4 === 0 ? '' : '='.repeat(4 - (seg.length % 4));
  const base64 = seg.replace(/-/g, '+').replace(/_/g, '/') + pad;
  return JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
}

describe('adapter-parity: JwtSigningAdapter (Local vs. KMS wire format)', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-jwt-parity-'));
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  function makePair() {
    const local = createLocalJwtAdapter({
      keypairPath: path.join(tmpDir, 'keypair.pem'),
      kid: 'local-parity-kid',
    });
    const kms = createKmsJwtAdapter({
      keyId: 'arn:aws:kms:us-east-1:000000000000:key/parity-test',
      kmsClient: makeFakeKmsClient(),
    });
    return { local, kms };
  }

  it('both produce three dot-separated base64url segments', async () => {
    const { local, kms } = makePair();
    const claims = { sub: 'm-1', passwordVersion: 1 };
    const tokens = [await local.signJwt(claims), await kms.signJwt(claims)];
    for (const token of tokens) {
      const parts = token.split('.');
      expect(parts).toHaveLength(3);
      for (const seg of parts) {
        expect(seg).toMatch(/^[A-Za-z0-9_-]+$/);
      }
    }
  });

  it('the KMS adapter preloads its public key eagerly; the local adapter needs none', async () => {
    // The boot preload makes the first backend call before the server accepts
    // requests, so broken KMS wiring refuses the boot instead of failing
    // every login behind a healthy-looking container.
    const { local, kms } = makePair();
    expect(local.preloadPublicKey).toBeUndefined();
    await expect(kms.preloadPublicKey!()).resolves.toBeUndefined();
  });

  it('a failed KMS preload rejects, so the boot can refuse to start', async () => {
    const kms = createKmsJwtAdapter({
      keyId: 'arn:aws:kms:us-east-1:000000000000:key/parity-test',
      kmsClient: {
        send: async () => {
          throw new Error('kms unreachable');
        },
      } as never,
    });
    await expect(kms.preloadPublicKey!()).rejects.toThrow('kms unreachable');
  });

  it('both emit headers with alg=RS256, typ=JWT, non-empty kid', async () => {
    const { local, kms } = makePair();
    const claims = { sub: 'm-1', passwordVersion: 1 };
    for (const token of [await local.signJwt(claims), await kms.signJwt(claims)]) {
      const header = b64urlDecodeJson(token.split('.')[0]);
      expect(header.alg).toBe('RS256');
      expect(header.typ).toBe('JWT');
      expect(typeof header.kid).toBe('string');
      expect((header.kid as string).length).toBeGreaterThan(0);
    }
  });

  it('both embed sub, passwordVersion, iat, exp in the payload', async () => {
    const { local, kms } = makePair();
    const claims = { sub: 'm-99', passwordVersion: 42 };
    for (const token of [await local.signJwt(claims), await kms.signJwt(claims)]) {
      const payload = b64urlDecodeJson(token.split('.')[1]);
      expect(payload.sub).toBe('m-99');
      expect(payload.passwordVersion).toBe(42);
      expect(typeof payload.iat).toBe('number');
      expect(typeof payload.exp).toBe('number');
      expect(payload.exp as number).toBeGreaterThan(payload.iat as number);
    }
  });

  it('both round-trip their own signatures through verifyJwt', async () => {
    const { local, kms } = makePair();
    const claims = { sub: 'm-1', passwordVersion: 1 };
    const localClaims = await local.verifyJwt(await local.signJwt(claims));
    const kmsClaims = await kms.verifyJwt(await kms.signJwt(claims));
    expect(localClaims).not.toBeNull();
    expect(kmsClaims).not.toBeNull();
    expect(localClaims!.sub).toBe('m-1');
    expect(kmsClaims!.sub).toBe('m-1');
  });

  it('both reject tokens with mismatched signatures', async () => {
    const { local, kms } = makePair();
    const claims = { sub: 'm-1', passwordVersion: 1 };
    const localTok = await local.signJwt(claims);
    const kmsTok = await kms.signJwt(claims);
    // Swapping signatures across signers must fail: different keypairs.
    const [lh, lp] = localTok.split('.');
    const [, , ks] = kmsTok.split('.');
    const crossed = `${lh}.${lp}.${ks}`;
    expect(await local.verifyJwt(crossed)).toBeNull();
  });
});

describe('adapter-parity: SesAdapter (Stub vs. Live interface)', () => {
  it('both return { messageId, deliveredAt } on successful send', async () => {
    const stub = createStubSesAdapter();
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'noreply@footbag.org',
      sesClient: fakeSes.client,
    });

    const msg = { to: 'user@example.com', subject: 'Hi', bodyText: 'Body' };
    for (const result of [await stub.sendEmail(msg), await live.sendEmail(msg)]) {
      expect(typeof result.messageId).toBe('string');
      expect(result.messageId.length).toBeGreaterThan(0);
      expect(typeof result.deliveredAt).toBe('string');
      expect(Number.isNaN(new Date(result.deliveredAt).getTime())).toBe(false);
    }
  });

  it('a message carrying headers goes out as raw MIME, correctly framed', async () => {
    // Bulk mail carries the one-click unsubscribe headers, and SES will not
    // take those through the simple send call, so the adapter builds the MIME
    // itself. Nothing exercised that construction: joining the header lines
    // with a bare newline, or losing the blank line before the body, left every
    // other test green and would have broken the first real broadcast.
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'noreply@footbag.org',
      sesClient: fakeSes.client,
    });

    await live.sendEmail({
      to: 'user@example.com',
      subject: 'Season roundup',
      bodyText: 'Body line one.\nBody line two.',
      headers: {
        'List-Unsubscribe': '<https://example.test/email/unsubscribe?t=tok>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });

    expect(fakeSes.captured).toHaveLength(0);
    expect(fakeSes.capturedRaw).toHaveLength(1);
    const raw = rawMessageOf(fakeSes.capturedRaw[0]!);

    // Header lines are CRLF-separated, and exactly one blank line divides the
    // headers from the body. Both are what make it a message rather than text.
    const [headerBlock, ...bodyParts] = raw.split('\r\n\r\n');
    expect(Buffer.from(bodyParts.join('\r\n\r\n'), 'base64').toString('utf8')).toBe('Body line one.\nBody line two.');
    expect(headerBlock).not.toMatch(/[^\r]\n/);

    const headers = headerBlock!.split('\r\n');
    expect(headers).toContain('From: noreply@footbag.org');
    expect(headers).toContain('To: user@example.com');
    expect(headers).toContain('Subject: Season roundup');
    expect(headers).toContain('MIME-Version: 1.0');
    expect(headers).toContain('List-Unsubscribe: <https://example.test/email/unsubscribe?t=tok>');
    expect(headers).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
  });

  it('a non-ASCII subject travels as an encoded word rather than raw bytes', async () => {
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'noreply@footbag.org',
      sesClient: fakeSes.client,
    });

    await live.sendEmail({
      to: 'user@example.com',
      subject: 'Championnat de footbag à Genève',
      bodyText: 'Body',
      headers: { 'List-Unsubscribe': '<https://example.test/u>' },
    });

    const raw = rawMessageOf(fakeSes.capturedRaw[0]!);
    const subject = raw.split('\r\n').find((line) => line.startsWith('Subject: '));
    expect(subject).toMatch(/^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    // The encoding must round-trip, not merely look like an encoded word.
    const encoded = subject!.replace(/^Subject: =\?UTF-8\?B\?/, '').replace(/\?=$/, '');
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe('Championnat de footbag à Genève');
  });

  it('a newline in a header value cannot open a header of its own', async () => {
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'noreply@footbag.org',
      sesClient: fakeSes.client,
    });

    await live.sendEmail({
      to: 'user@example.com',
      subject: 'Roundup\r\nBcc: victim@example.test',
      bodyText: 'Body',
      headers: { 'List-Unsubscribe': '<https://example.test/u>' },
    });

    const raw = rawMessageOf(fakeSes.capturedRaw[0]!);
    const headerBlock = raw.split('\r\n\r\n')[0]!;
    expect(headerBlock.split('\r\n').some((line) => line.startsWith('Bcc:'))).toBe(false);
  });

  // Defect caught: a newsletter holding one long paragraph, or a long subject
  // in a non-Latin script, goes out with a line over the 1,000 characters the
  // mail provider accepts, so it may be refused or altered after the sender was
  // told it was sent; or a character is cut in half where a long subject folds.
  it('keeps every line of a raw message short, and the text whole', async () => {
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'noreply@footbag.org',
      sesClient: fakeSes.client,
    });
    // One paragraph with no line break, and a subject at the 300 characters a
    // broadcast allows, mixing three-byte and four-byte characters.
    const bodyText = `${'Footbag à Genève. '.repeat(90)}\n\nEnd.`;
    const subject = '足球🏆'.repeat(75);

    await live.sendEmail({
      to: 'user@example.com',
      subject,
      bodyText,
      headers: { 'List-Unsubscribe': '<https://example.test/u>' },
    });

    const raw = rawMessageOf(fakeSes.capturedRaw[0]!);
    const longest = Math.max(...raw.split('\r\n').map((line) => Buffer.byteLength(line)));
    expect(longest).toBeLessThanOrEqual(998);

    const [headerBlock, body] = raw.split('\r\n\r\n');
    expect(headerBlock).toContain('Content-Transfer-Encoding: base64');
    expect(Buffer.from(body!, 'base64').toString('utf8')).toBe(bodyText);

    // A folded header continues on lines that open with a space. Each encoded
    // word must decode on its own, because a mail reader decodes them one by one.
    const unfolded = headerBlock!.replace(/\r\n /g, ' ').split('\r\n').find((line) => line.startsWith('Subject: '))!;
    const words = unfolded.slice('Subject: '.length).split(' ');
    for (const word of words) expect(word.length, word).toBeLessThanOrEqual(75);
    const decoded = words.map((word) => Buffer.from(/^=\?UTF-8\?B\?(.+)\?=$/.exec(word)![1]!, 'base64').toString('utf8'));
    expect(decoded.join('')).toBe(subject);
    expect(decoded.join('')).not.toContain('\uFFFD');
  });

  it('a message with no headers still uses the simple send call', async () => {
    // The raw path is for what needs it; transactional mail must not silently
    // migrate onto a different SES action.
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'noreply@footbag.org',
      sesClient: fakeSes.client,
    });

    await live.sendEmail({ to: 'user@example.com', subject: 'Verify', bodyText: 'Body' });
    expect(fakeSes.capturedRaw).toHaveLength(0);
    expect(fakeSes.captured).toHaveLength(1);
  });

  it('both honor the optional per-message from override', async () => {
    const stub = createStubSesAdapter();
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'default@footbag.org',
      sesClient: fakeSes.client,
    });

    const msg = {
      to: 'u@example.com',
      subject: 'Hi',
      bodyText: 'B',
      from: 'override@footbag.org',
    };
    await stub.sendEmail(msg);
    await live.sendEmail(msg);

    expect(stub.sentMessages[0].from).toBe('override@footbag.org');
    expect(fakeSes.captured[0].input.Source).toBe('override@footbag.org');
  });

  /** One message sent as raw MIME and as a simple send, from one sender. */
  async function sendBothWays(from: string) {
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({ fromIdentity: 'default@footbag.org', sesClient: fakeSes.client });
    const msg = { to: 'u@example.com', subject: 'Hi', bodyText: 'B', from };
    await live.sendEmail({ ...msg, headers: { 'List-Unsubscribe': '<https://example.test/u>' } });
    await live.sendEmail(msg);
    const headerBlock = rawMessageOf(fakeSes.capturedRaw[0]!).split('\r\n\r\n')[0]!;
    const foldedFrom = /^From: (.*(?:\r\n .*)*)/.exec(headerBlock)![1]!;
    return {
      rawSource: fakeSes.capturedRaw[0]!.input.Source,
      headerNames: headerBlock.replace(/\r\n /g, ' ').split(/\r\n|\n/).map((line) => line.split(':')[0]),
      foldedFrom,
      headerFrom: foldedFrom.replace(/\r\n /g, ' '),
      simpleSource: fakeSes.captured[0]!.input.Source!,
    };
  }

  /** The words of an encoded sender name, each decoded on its own as a mail
   *  reader does, and the address that follows them. */
  function readEncodedSender(value: string): { name: string; address: string } {
    const parts = value.split(' ');
    const address = parts.pop()!;
    const name = parts.map((word) => {
      expect(word.length, word).toBeLessThanOrEqual(75);
      const encoded = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=$/.exec(word);
      expect(encoded, `not an encoded word: ${word}`).not.toBeNull();
      return Buffer.from(encoded![1]!, 'base64').toString('utf8');
    }).join('');
    return { name, address };
  }

  const HEADER_NAMES = [
    'From', 'To', 'Subject', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding', 'List-Unsubscribe',
  ];

  // Defect caught: a member's announcement reaches a subscriber with no name
  // beside the address, or the provider refuses the send because the envelope
  // sender, which the sending permission is limited by, is not a bare address.
  it('a sender name goes beside the address, and the raw envelope stays the bare address', async () => {
    const sent = await sendBothWays('Annie Author via IFPA Announcements <announce@footbag.org>');
    expect(sent.rawSource).toBe('announce@footbag.org');
    expect(sent.headerFrom).toBe('"Annie Author via IFPA Announcements" <announce@footbag.org>');
    expect(sent.simpleSource).toBe('"Annie Author via IFPA Announcements" <announce@footbag.org>');
  });

  // Defect caught: mail with no sender name, which is nearly all of it, starts
  // going out with its sender rewritten.
  it('a sender with no name is sent exactly as given, both ways', async () => {
    const sent = await sendBothWays('announce@footbag.org');
    expect(sent.rawSource).toBe('announce@footbag.org');
    expect(sent.foldedFrom).toBe('announce@footbag.org');
    expect(sent.simpleSource).toBe('announce@footbag.org');
  });

  // Defect caught: a member whose name is not plain English arrives garbled,
  // or a long one is cut inside a character or put on a line too long to send.
  it('a sender name that is not ASCII travels as encoded words that read back whole', async () => {
    for (const name of ['Zoë Müller via IFPA Announcements', `${'山田太郎🏆'.repeat(20)} via IFPA Announcements`]) {
      const sent = await sendBothWays(`${name} <announce@footbag.org>`);
      expect(sent.rawSource).toBe('announce@footbag.org');
      expect(readEncodedSender(sent.headerFrom)).toEqual({ name, address: '<announce@footbag.org>' });
      expect(Math.max(...sent.foldedFrom.split('\r\n').map((line) => line.length))).toBeLessThanOrEqual(76);
      expect(readEncodedSender(sent.simpleSource)).toEqual({ name, address: '<announce@footbag.org>' });
    }
  });

  // Defect caught: a member picks a name that closes its own quotes or names an
  // address, so the message claims to come from, or is sent as, another sender.
  it('punctuation in a sender name stays inside the name and never alters the address', async () => {
    const cases = [
      ['Al "Ace" O\\Neil', '"Al \\"Ace\\" O\\\\Neil" <announce@footbag.org>'],
      ['Eve <eve@example.test>, Bob', '"Eve <eve@example.test>, Bob" <announce@footbag.org>'],
      ['Eve" <eve@example.test>', '"Eve\\" <eve@example.test>" <announce@footbag.org>'],
    ] as const;
    for (const [name, expected] of cases) {
      const sent = await sendBothWays(`${name} <announce@footbag.org>`);
      expect(sent.rawSource, name).toBe('announce@footbag.org');
      expect(sent.headerFrom, name).toBe(expected);
      expect(sent.simpleSource, name).toBe(expected);
    }
  });

  // Defect caught: a line break in a member's name opens a header of its own,
  // so the message is copied to an address of the member's choosing.
  it('a line break in a sender name cannot open a header', async () => {
    for (const lineBreak of ['\r\n', '\n', '\r']) {
      const plain = await sendBothWays(`Eve${lineBreak}Bcc: victim@example.test <announce@footbag.org>`);
      expect(plain.rawSource).toBe('announce@footbag.org');
      expect(plain.headerNames).toEqual(HEADER_NAMES);
      expect(plain.foldedFrom).toBe('"Eve Bcc: victim@example.test" <announce@footbag.org>');
      expect(plain.simpleSource).toBe('"Eve Bcc: victim@example.test" <announce@footbag.org>');

      const accented = await sendBothWays(`Zoë${lineBreak}Bcc: victim@example.test <announce@footbag.org>`);
      expect(accented.headerNames).toEqual(HEADER_NAMES);
      expect(readEncodedSender(accented.headerFrom).name).toBe('Zoë Bcc: victim@example.test');
      expect(readEncodedSender(accented.simpleSource).name).toBe('Zoë Bcc: victim@example.test');
    }
  });

  // Defect caught: the captured message a developer reads names another sender
  // than the one the live provider would have been given.
  it('the stub records the sender with its name, as the message gave it', async () => {
    const stub = createStubSesAdapter();
    const from = 'Zoë Müller via IFPA Announcements <announce@footbag.org>';
    await stub.sendEmail({ to: 'u@example.com', subject: 'S', bodyText: 'B', from });
    expect(stub.sentMessages.map((m) => m.from)).toEqual([from]);
  });

  it('both apply the default sender when the message omits from', async () => {
    const stub = createStubSesAdapter();
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'default@footbag.org',
      sesClient: fakeSes.client,
    });

    const msg = { to: 'u@example.com', subject: 'S', bodyText: 'B' };
    await stub.sendEmail(msg);
    await live.sendEmail(msg);

    // Stub records the original msg (with no from). Live applies the default.
    expect(stub.sentMessages[0].from).toBeUndefined();
    expect(fakeSes.captured[0].input.Source).toBe('default@footbag.org');
  });

  it('captureCurrentMessageIndex: stub returns its buffer length, live returns null', async () => {
    const stub = createStubSesAdapter();
    const fakeSes = makeFakeSesClient();
    const live = createLiveSesAdapter({
      fromIdentity: 'default@footbag.org',
      sesClient: fakeSes.client,
    });

    // The simulated-email card relies on this asymmetry: the stub exposes a
    // monotonic index so a caller can scope the preview to "messages this turn",
    // while the live adapter has no in-memory buffer and returns null.
    expect(stub.captureCurrentMessageIndex()).toBe(0);
    await stub.sendEmail({ to: 'u@example.com', subject: 'S', bodyText: 'B' });
    expect(stub.captureCurrentMessageIndex()).toBe(1);
    expect(live.captureCurrentMessageIndex()).toBeNull();
  });

  // The provider drops every send to an address on its suppression list, so a
  // member resuming mail is stuck unless this call names exactly their address.
  // An address that is not listed answers not-found, which is the state asked
  // for; any other refusal must reach the caller, or a failed lift would be
  // reported to the member as mail resuming.
  function makeFakeSesv2Client(fail?: Error): {
    client: SESv2Client;
    captured: DeleteSuppressedDestinationCommand[];
  } {
    const captured: DeleteSuppressedDestinationCommand[] = [];
    const fake = {
      send: async (cmd: unknown): Promise<unknown> => {
        if (!(cmd instanceof DeleteSuppressedDestinationCommand)) {
          throw new Error('unexpected SESv2 command');
        }
        captured.push(cmd);
        if (fail) throw fail;
        return {};
      },
    };
    return { client: fake as unknown as SESv2Client, captured };
  }

  it('liftSuppression: live removes exactly the named address, stub records it', async () => {
    const stub = createStubSesAdapter();
    const fakeV2 = makeFakeSesv2Client();
    const live = createLiveSesAdapter({
      fromIdentity: 'default@footbag.org',
      sesClient: makeFakeSesClient().client,
      sesv2Client: fakeV2.client,
    });

    await stub.liftSuppression('member@example.com');
    await live.liftSuppression('member@example.com');

    expect(stub.liftedAddresses).toEqual(['member@example.com']);
    expect(fakeV2.captured.map((c) => c.input.EmailAddress)).toEqual(['member@example.com']);
  });

  it('liftSuppression: an address the provider does not list counts as lifted', async () => {
    const notListed = new NotFoundException({ message: 'not on the suppression list', $metadata: {} });
    const live = createLiveSesAdapter({
      fromIdentity: 'default@footbag.org',
      sesClient: makeFakeSesClient().client,
      sesv2Client: makeFakeSesv2Client(notListed).client,
    });

    await expect(live.liftSuppression('member@example.com')).resolves.toBeUndefined();
  });

  it('liftSuppression: any other provider refusal reaches the caller, on both implementations', async () => {
    const denied = new Error('AccessDenied');
    const stub = createStubSesAdapter();
    stub.failNextLift(denied);
    const live = createLiveSesAdapter({
      fromIdentity: 'default@footbag.org',
      sesClient: makeFakeSesClient().client,
      sesv2Client: makeFakeSesv2Client(denied).client,
    });

    await expect(stub.liftSuppression('member@example.com')).rejects.toBe(denied);
    await expect(live.liftSuppression('member@example.com')).rejects.toBe(denied);
    expect(stub.liftedAddresses).toEqual([]);
  });
});

describe('adapter-parity: SecretsAdapter (Stub vs. Live interface)', () => {
  // Fake SSM client driven by an in-memory map. Stands in for the AWS SDK
  // call path without mocking the @aws-sdk package itself.
  function makeFakeSsm(seed: Record<string, string>) {
    const captured: { Name?: string; WithDecryption?: boolean }[] = [];
    return {
      captured,
      async send(cmd: GetParameterCommand) {
        captured.push({
          Name: cmd.input.Name,
          WithDecryption: cmd.input.WithDecryption,
        });
        const name = cmd.input.Name ?? '';
        const value = seed[name];
        if (value === undefined) {
          throw new ParameterNotFound({
            $metadata: {},
            message: `Parameter ${name} not found.`,
          });
        }
        return { Parameter: { Value: value } };
      },
    };
  }

  it('both return the value when the key is present', async () => {
    const stub = createStubSecretsAdapter();
    stub.setSecret('safe_browsing_api_key', 'value-stub');
    const fakeSsm = makeFakeSsm({
      '/footbag/staging/secrets/safe_browsing_api_key': 'value-live',
    });
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });

    const stubVal = await stub.get('safe_browsing_api_key');
    const liveVal = await live.get('safe_browsing_api_key');
    expect(typeof stubVal).toBe('string');
    expect(typeof liveVal).toBe('string');
    expect(stubVal).toBe('value-stub');
    expect(liveVal).toBe('value-live');
  });

  it('both return undefined when the key is missing', async () => {
    const stub = createStubSecretsAdapter();
    const fakeSsm = makeFakeSsm({});
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });

    expect(await stub.get('missing')).toBeUndefined();
    expect(await live.get('missing')).toBeUndefined();
  });

  it('getRequired throws SecretNotConfiguredError on missing key (both)', async () => {
    const stub = createStubSecretsAdapter();
    const fakeSsm = makeFakeSsm({});
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });

    await expect(stub.getRequired('missing')).rejects.toBeInstanceOf(
      SecretNotConfiguredError,
    );
    await expect(live.getRequired('missing')).rejects.toBeInstanceOf(
      SecretNotConfiguredError,
    );
  });

  it('live adapter calls SSM GetParameter with WithDecryption=true and the prefix-derived name', async () => {
    const fakeSsm = makeFakeSsm({
      '/footbag/staging/secrets/some_key': 'value-x',
    });
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });
    await live.get('some_key');
    expect(fakeSsm.captured).toHaveLength(1);
    expect(fakeSsm.captured[0].Name).toBe(
      '/footbag/staging/secrets/some_key',
    );
    expect(fakeSsm.captured[0].WithDecryption).toBe(true);
  });

  it('live adapter caches results: a second get for the same key does not re-fetch from SSM', async () => {
    const fakeSsm = makeFakeSsm({
      '/footbag/staging/secrets/cached_key': 'value-once',
    });
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });
    const first = await live.get('cached_key');
    const second = await live.get('cached_key');
    expect(first).toBe('value-once');
    expect(second).toBe('value-once');
    expect(fakeSsm.captured).toHaveLength(1);
  });

  it('live adapter caches negative lookup: missing key is fetched once, then undefined returned from cache', async () => {
    const fakeSsm = makeFakeSsm({});
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });
    expect(await live.get('missing')).toBeUndefined();
    expect(await live.get('missing')).toBeUndefined();
    expect(fakeSsm.captured).toHaveLength(1);
  });

  // A rotated credential is invisible to a process that cached the old one.
  // Invalidation is what lets a caller the third party rejected go back to the
  // store instead of presenting the dead value until someone restarts it.
  it('live adapter re-fetches a key after invalidate', async () => {
    const seed: Record<string, string> = {
      '/footbag/staging/secrets/rotating_key': 'value-v1',
    };
    const fakeSsm = makeFakeSsm(seed);
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });

    expect(await live.get('rotating_key')).toBe('value-v1');
    seed['/footbag/staging/secrets/rotating_key'] = 'value-v2';
    // Still the cached value: the adapter has no way to know it went stale.
    expect(await live.get('rotating_key')).toBe('value-v1');

    live.invalidate('rotating_key');
    expect(await live.get('rotating_key')).toBe('value-v2');
    expect(fakeSsm.captured).toHaveLength(2);
  });

  it('live adapter re-fetches after invalidate when the key did not exist on the first read', async () => {
    const seed: Record<string, string> = {};
    const fakeSsm = makeFakeSsm(seed);
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });

    expect(await live.get('later_key')).toBeUndefined();
    seed['/footbag/staging/secrets/later_key'] = 'value-created';
    expect(await live.get('later_key')).toBeUndefined();

    live.invalidate('later_key');
    expect(await live.get('later_key')).toBe('value-created');
  });

  it('invalidate is available on every implementation and leaves a fresh read working', async () => {
    const stub = createStubSecretsAdapter();
    stub.setSecret('k', 'v');
    stub.invalidate('k');
    expect(await stub.get('k')).toBe('v');

    const fakeSsm = makeFakeSsm({ '/footbag/staging/secrets/k': 'v' });
    const live = createLiveSecretsAdapter({
      ssmClient: fakeSsm,
      ssmPrefix: '/footbag/staging',
    });
    expect(await live.get('k')).toBe('v');
    live.invalidate('k');
    expect(await live.get('k')).toBe('v');
  });

  it('stub failNext throws on the next get and clears after one use', async () => {
    const stub = createStubSecretsAdapter();
    stub.setSecret('k', 'v');
    stub.failNext(new Error('aws unavailable'));
    await expect(stub.get('k')).rejects.toThrow('aws unavailable');
    // Second call recovers.
    const after = await stub.get('k');
    expect(after).toBe('v');
  });
});

describe('adapter-parity: CaptchaAdapter (Stub vs. Live interface)', () => {
  // One scripted siteverify reply per attempt; the last repeats once the script
  // runs out. 'network' throws as fetch does when the host is unreachable.
  type SiteverifyStep = { status?: number; body?: unknown; raw?: string } | 'network';

  function scriptedSiteverify(steps: SiteverifyStep[]) {
    const captured: CapturedFetchCall[] = [];
    let attempt = 0;
    const fake: typeof fetch = async (input, init) => {
      captured.push({ url: String(input), init });
      const step = steps[Math.min(attempt++, steps.length - 1)];
      if (step === 'network') throw new TypeError('fetch failed');
      return new Response(step.raw ?? JSON.stringify(step.body ?? {}), {
        status: step.status ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    return { fetch: fake, captured };
  }

  function liveAdapter(fetchClient: typeof fetch, secret: string | null = 'test-secret') {
    const secrets = createStubSecretsAdapter();
    if (secret !== null) secrets.setSecret('turnstile_secret_key', secret);
    return createLiveCaptchaAdapter({ secrets, fetchClient });
  }

  function idempotencyKeys(captured: CapturedFetchCall[]): string[] {
    return captured.map((c) => new URLSearchParams(String(c.init?.body)).get('idempotency_key') ?? '');
  }

  let warn: MockInstance<typeof logger.warn>;
  beforeEach(() => {
    warn = vi.spyOn(logger, 'warn');
  });
  afterEach(() => {
    warn.mockRestore();
  });

  function unavailableWarnings(): unknown[] {
    return warn.mock.calls.filter((call) => call[0] === 'captcha.unavailable');
  }

  it('both pass a token that verifies', async () => {
    const stub = createStubCaptchaAdapter();
    const live = liveAdapter(scriptedSiteverify([{ body: { success: true } }]).fetch);
    for (const result of [await stub.verify('any-token'), await live.verify('any-token')]) {
      expect(result).toEqual<CaptchaResult>({ outcome: 'passed' });
    }
  });

  it('both reject a bad token, so the visitor is asked to solve the challenge again', async () => {
    // A rejected token must never read as an outage: the visitor would be told
    // to come back later for a challenge they can simply retry now.
    const stub = createStubCaptchaAdapter();
    stub.addFailToken('bad-token');
    expect(await stub.verify('bad-token')).toEqual<CaptchaResult>({ outcome: 'rejected' });
    for (const code of ['invalid-input-response', 'timeout-or-duplicate', 'missing-input-response']) {
      const siteverify = scriptedSiteverify([{ body: { success: false, 'error-codes': [code] } }]);
      const result = await liveAdapter(siteverify.fetch).verify('bad-token');
      expect(result, `error code ${code}`).toEqual<CaptchaResult>({ outcome: 'rejected' });
      expect(siteverify.captured, `error code ${code} is not retried`).toHaveLength(1);
    }
    expect(unavailableWarnings()).toHaveLength(0);
  });

  it('both refuse a blank answer, the live one without calling Cloudflare', async () => {
    // A stub that passed a blank answer would let a form that never rendered the
    // challenge work everywhere below production and fail on its first live submit.
    const stub = createStubCaptchaAdapter();
    const siteverify = scriptedSiteverify([{ body: { success: true } }]);
    const live = liveAdapter(siteverify.fetch);
    expect(await stub.verify('')).toEqual<CaptchaResult>({ outcome: 'rejected' });
    expect(await live.verify('')).toEqual<CaptchaResult>({ outcome: 'rejected' });
    expect(siteverify.captured).toHaveLength(0);
  });

  it('both answer unavailable, and log it for the alarm, when the verifier cannot answer', async () => {
    // Without the warning the outage alarm never fires and visitors are refused
    // silently; without the retries one dropped packet refuses a visitor.
    const stub = createStubCaptchaAdapter();
    stub.addUnavailableToken('outage-token');
    const stubResult = await stub.verify('outage-token');
    const siteverify = scriptedSiteverify([{ body: { success: false, 'error-codes': ['internal-error'] } }]);
    const liveResult = await liveAdapter(siteverify.fetch).verify('tok');
    for (const result of [stubResult, liveResult]) {
      expect(result.outcome).toBe('unavailable');
    }
    expect(siteverify.captured).toHaveLength(3);
    expect(unavailableWarnings()).toHaveLength(2);
  });

  it('live retries a transient failure with one idempotency key, and passes once Cloudflare answers', async () => {
    // A fresh key per retry would make Cloudflare refuse a token its first,
    // unanswered attempt already spent, turning a blip into a failed challenge.
    const siteverify = scriptedSiteverify(['network', { status: 502 }, { body: { success: true } }]);
    const result = await liveAdapter(siteverify.fetch).verify('tok');
    expect(result).toEqual<CaptchaResult>({ outcome: 'passed' });
    const keys = idempotencyKeys(siteverify.captured);
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Set(keys).size).toBe(1);
    expect(unavailableWarnings()).toHaveLength(0);
  });

  it('live answers unavailable, without retrying, when Cloudflare refuses the request itself', async () => {
    // A rotated or wrong secret refuses every token; reporting it as a failed
    // challenge would leave every visitor retrying a challenge that cannot pass.
    const cases: { step: SiteverifyStep; label: string }[] = [
      { step: { body: { success: false, 'error-codes': ['invalid-input-secret'] } }, label: 'secret refused' },
      { step: { body: { success: false, 'error-codes': ['bad-request'] } }, label: 'malformed request' },
      { step: { body: { success: false } }, label: 'no error code' },
      { step: { status: 403 }, label: 'client error status' },
      { step: { raw: '<html>not json</html>' }, label: 'unreadable reply' },
    ];
    for (const { step, label } of cases) {
      const siteverify = scriptedSiteverify([step]);
      const result = await liveAdapter(siteverify.fetch).verify('tok');
      expect(result.outcome, label).toBe('unavailable');
      expect(siteverify.captured, `${label} is not retried`).toHaveLength(1);
    }
  });

  it('live answers unavailable, and never throws, when its secret cannot be read', async () => {
    // A throw here escaped the sign-in handlers and exited the web process.
    for (const secret of [null, 'TODO-replace-me']) {
      const siteverify = scriptedSiteverify([{ body: { success: true } }]);
      const result = await liveAdapter(siteverify.fetch, secret).verify('tok');
      expect(result, `secret ${secret ?? 'absent'}`).toEqual<CaptchaResult>({ outcome: 'unavailable', cause: 'secret' });
      expect(siteverify.captured).toHaveLength(0);
    }
  });

  it('live answers unavailable when Cloudflare does not reply within the budget', async () => {
    // A hung verifier would otherwise hold the visitor's request open indefinitely.
    vi.useFakeTimers();
    try {
      let calls = 0;
      const hanging: typeof fetch = (_input, init) => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      };
      const pending = liveAdapter(hanging).verify('tok');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toEqual<CaptchaResult>({ outcome: 'unavailable', cause: 'timeout' });
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('live preload refuses an absent or placeholder secret and accepts a real one', async () => {
    // The boot preload is what stops a production container starting with a
    // secret that would refuse every sign-in form.
    const fetchClient = scriptedSiteverify([{ body: { success: true } }]).fetch;
    await expect(liveAdapter(fetchClient, null).preloadSecret?.()).rejects.toThrow(/not configured/);
    await expect(liveAdapter(fetchClient, 'TODO-replace-me').preloadSecret?.()).rejects.toThrow(/placeholder/);
    await expect(liveAdapter(fetchClient, 'test-secret').preloadSecret?.()).resolves.toBeUndefined();
    expect(createStubCaptchaAdapter().preloadSecret).toBeUndefined();
  });

  it('live adapter posts the token, secret, address and idempotency key to the Turnstile siteverify endpoint', async () => {
    const siteverify = scriptedSiteverify([{ body: { success: true } }]);
    await liveAdapter(siteverify.fetch).verify('tok-123', '1.2.3.4');
    expect(siteverify.captured).toHaveLength(1);
    const call = siteverify.captured[0];
    expect(call.url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(call.init?.method).toBe('POST');
    const body = new URLSearchParams(String(call.init?.body));
    expect(body.get('response')).toBe('tok-123');
    expect(body.get('secret')).toBe('test-secret');
    expect(body.get('remoteip')).toBe('1.2.3.4');
    expect(body.get('idempotency_key')).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('adapter-parity: SafeBrowsingAdapter (Stub vs. Live interface)', () => {
  it('both return { safe: true, threatTypes: [] } when the URL is not flagged', async () => {
    const stub = createStubSafeBrowsingAdapter();
    const fakeFetch = makeFakeSafeBrowsingFetch({}); // empty matches array
    const secretsForLive = createStubSecretsAdapter();
    secretsForLive.setSecret('safe_browsing_api_key', 'test-key');
    const live = createLiveSafeBrowsingAdapter({
      secrets: secretsForLive,
      fetchClient: fakeFetch.fetch,
    });

    for (const result of [
      await stub.lookup('https://example.com/'),
      await live.lookup('https://example.com/'),
    ]) {
      expect(result.safe).toBe(true);
      expect(result.threatTypes).toEqual([]);
    }
  });

  it('both return { safe: false, threatTypes } when a match is reported', async () => {
    const stub = createStubSafeBrowsingAdapter();
    stub.addThreat('https://malware.example/', 'MALWARE');
    const fakeFetch = makeFakeSafeBrowsingFetch({
      matches: [{ threatType: 'MALWARE', threat: { url: 'https://malware.example/' } }],
    });
    const secretsForLive = createStubSecretsAdapter();
    secretsForLive.setSecret('safe_browsing_api_key', 'test-key');
    const live = createLiveSafeBrowsingAdapter({
      secrets: secretsForLive,
      fetchClient: fakeFetch.fetch,
    });

    const stubResult = await stub.lookup('https://malware.example/');
    const liveResult = await live.lookup('https://malware.example/');

    for (const result of [stubResult, liveResult]) {
      expect(result.safe).toBe(false);
      expect(result.threatTypes.length).toBeGreaterThan(0);
      expect(result.threatTypes).toContain('MALWARE');
    }
  });

  it('live adapter posts the threatMatches:find request shape Google v4 expects', async () => {
    const fakeFetch = makeFakeSafeBrowsingFetch({});
    const secretsForLive = createStubSecretsAdapter();
    secretsForLive.setSecret('safe_browsing_api_key', 'test-key');
    const live = createLiveSafeBrowsingAdapter({
      secrets: secretsForLive,
      fetchClient: fakeFetch.fetch,
    });

    await live.lookup('https://example.com/path');

    expect(fakeFetch.captured).toHaveLength(1);
    const call = fakeFetch.captured[0];
    expect(call.url).toContain('safebrowsing.googleapis.com/v4/threatMatches:find');
    expect(call.url).toContain('key=test-key');
    expect(call.init?.method).toBe('POST');
    const body = JSON.parse(String(call.init?.body));
    expect(body).toHaveProperty('client.clientId');
    expect(body.threatInfo.threatTypes).toContain('MALWARE');
    expect(body.threatInfo.threatEntries[0].url).toBe('https://example.com/path');
  });

  it('live adapter throws on non-2xx HTTP responses (no silent safe-mark)', async () => {
    const fakeFetch = makeFakeSafeBrowsingFetch({ error: 'rate limited' }, 429);
    const secretsForLive = createStubSecretsAdapter();
    secretsForLive.setSecret('safe_browsing_api_key', 'test-key');
    const live = createLiveSafeBrowsingAdapter({
      secrets: secretsForLive,
      fetchClient: fakeFetch.fetch,
    });
    await expect(live.lookup('https://example.com/')).rejects.toThrow(/HTTP 429/);
  });

  it('stub failNext throws on the next call and clears after one use', async () => {
    const stub = createStubSafeBrowsingAdapter();
    stub.failNext(new Error('boom'));
    await expect(stub.lookup('https://example.com/')).rejects.toThrow('boom');
    // Second call recovers.
    const after = await stub.lookup('https://example.com/');
    expect(after.safe).toBe(true);
  });

  it('factory createStubSafeBrowsingAdapter starts with an empty deny list', async () => {
    // Tests that inspect a clean stub state (no addThreat calls) get the
    // empty default. Only the singleton-from-config path applies the dev
    // seed; mixing seeded + unseeded would break test determinism.
    const stub = createStubSafeBrowsingAdapter();
    const result = await stub.lookup(
      'http://malware.testing.google.test/testing/malware/',
    );
    expect(result.safe).toBe(true);
    expect(result.threatTypes).toEqual([]);
  });

  it('singleton getSafeBrowsingAdapter() pre-seeds the canonical Google malware test URL when SAFE_BROWSING_ADAPTER=stub', async () => {
    // The stub-mode singleton seeds the canonical malware test URL so a
    // dev with no API key still sees the rejection UX from a clean
    // ./run_dev.sh checkout. Tests must reset the singleton because
    // setup-env.ts also dispatches via the same getter.
    const { getSafeBrowsingAdapter, resetSafeBrowsingAdapterForTests } =
      await import('../../src/adapters/safeBrowsingAdapter');
    resetSafeBrowsingAdapterForTests();
    try {
      const adapter = getSafeBrowsingAdapter();
      const malwareResult = await adapter.lookup(
        'http://malware.testing.google.test/testing/malware/',
      );
      expect(malwareResult.safe).toBe(false);
      expect(malwareResult.threatTypes).toContain('MALWARE');
      // Other URLs still pass through the stub unchanged.
      const benignResult = await adapter.lookup('https://example.com/');
      expect(benignResult.safe).toBe(true);
    } finally {
      resetSafeBrowsingAdapterForTests();
    }
  });
});

describe('adapter-parity: HttpReachabilityAdapter (Stub vs. Live vs. Disabled)', () => {
  it('stub and live both return reachable=true for a 2xx response', async () => {
    const stub = createStubHttpReachabilityAdapter();
    const fakeFetch = (async () =>
      ({ status: 200, ok: true, headers: new Headers(), url: 'https://example.com/' }) as Response) as unknown as typeof fetch;
    const live = createLiveHttpReachabilityAdapter({
      fetchClient: fakeFetch,
      lookup: async () => ({ address: '8.8.8.8', family: 4 }),
    });

    const stubResult = await stub.check('https://example.com/');
    const liveResult = await live.check('https://example.com/');

    for (const result of [stubResult, liveResult]) {
      expect(result.reachable).toBe(true);
    }
  });

  it('stub and live both return reachable=true with status on 4xx (warn-but-allow)', async () => {
    const stub = createStubHttpReachabilityAdapter();
    stub.setReachable('https://example.com/', 404);
    const fakeFetch = (async () =>
      ({ status: 404, ok: false, headers: new Headers(), url: 'https://example.com/' }) as Response) as unknown as typeof fetch;
    const live = createLiveHttpReachabilityAdapter({
      fetchClient: fakeFetch,
      lookup: async () => ({ address: '8.8.8.8', family: 4 }),
    });

    const stubResult = await stub.check('https://example.com/');
    const liveResult = await live.check('https://example.com/');

    for (const result of [stubResult, liveResult]) {
      expect(result.reachable).toBe(true);
      expect(result.status).toBe(404);
    }
  });

  it('stub and live both return reachable=false on transport failure', async () => {
    const stub = createStubHttpReachabilityAdapter();
    stub.setUnreachable('https://example.com/', 'connection refused');
    const fakeFetch = (async () => {
      throw new Error('connection refused');
    }) as unknown as typeof fetch;
    const live = createLiveHttpReachabilityAdapter({
      fetchClient: fakeFetch,
      lookup: async () => ({ address: '8.8.8.8', family: 4 }),
    });

    const stubResult = await stub.check('https://example.com/');
    const liveResult = await live.check('https://example.com/');

    for (const result of [stubResult, liveResult]) {
      expect(result.reachable).toBe(false);
      expect(result.error).toBeDefined();
    }
  });

  it('live adapter issues HEAD with manual redirect (does not auto-follow)', async () => {
    const captured: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      captured.push(`${init?.method ?? 'GET'} ${url} redirect=${init?.redirect}`);
      return { status: 200, ok: true, headers: new Headers(), url } as Response;
    }) as unknown as typeof fetch;
    const live = createLiveHttpReachabilityAdapter({
      fetchClient: fakeFetch,
      lookup: async () => ({ address: '8.8.8.8', family: 4 }),
    });
    await live.check('https://example.com/');
    expect(captured[0]).toMatch(/^HEAD .* redirect=manual$/);
  });

  it('disabled adapter satisfies the same interface and returns reachable=true unconditionally', async () => {
    const disabled = createDisabledHttpReachabilityAdapter();
    const result = await disabled.check('https://anything.example/');
    expect(result.reachable).toBe(true);
  });

  it('stub failNext throws on the next call and clears after one use', async () => {
    const stub = createStubHttpReachabilityAdapter();
    stub.failNext(new Error('boom'));
    await expect(stub.check('https://example.com/')).rejects.toThrow('boom');
    const after = await stub.check('https://example.com/');
    expect(after.reachable).toBe(true);
  });
});

describe('adapter-parity: CuratedAuthoringAdapter contract', () => {
  let tmpDir: string;
  let backends: readonly (readonly [string, CuratedAuthoringAdapter])[];
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-authoring-parity-'));
    backends = [
      ['file', createFileCuratedAuthoringAdapter({ rootDir: tmpDir })],
      ['database-only', createDatabaseOnlyCuratedAuthoringAdapter()],
    ];
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('both backends return a receipt that can be undone', () => {
    for (const [name, adapter] of backends) {
      const receipt = adapter.saveTrickFields('parity_trick', { description: 'x' });
      expect(() => receipt.undo(), name).not.toThrow();
    }
  });

  // Defect: a backend declares a capability it does not have, so a service asks
  // a curator for a category that is never written, or confirms a save as
  // committed to the authoring tree when only the database changed.
  it('each backend declares writesAuthoringFiles exactly when a save lands in a file', () => {
    for (const [name, adapter] of backends) {
      const target = path.join(tmpDir, `${name}-capability.json`);
      adapter.writeAuthoringFile(() => target, '{}\n');
      expect(adapter.writesAuthoringFiles, name).toBe(fs.existsSync(target));
    }
    expect(backends.map(([, a]) => a.writesAuthoringFiles)).toEqual([true, false]);
  });

  it('both backends refuse a slug that could leave the folder and a field no save may carry', () => {
    // Defect: only a developer machine notices, so a bad caller passes on a host.
    const unknownField = { loaded_at: 'x' } as unknown as TrickSaveFields;
    for (const [name, adapter] of backends) {
      expect(() => adapter.saveTrickFields('../escape', { description: 'x' }), name).toThrow(/invalid trick slug/);
      expect(() => adapter.saveTrickFields('parity_trick', unknownField), name).toThrow(/not a trick field/);
    }
    expect(fs.existsSync(path.join(tmpDir, 'tricks'))).toBe(false);
  });

  it('both backends refuse a bad record key and an unknown record kind', () => {
    const unknownKind = 'tips' as unknown as SaveItemKind;
    for (const [name, adapter] of backends) {
      expect(() => adapter.saveItem('aliases', '../escape', { removed: true }), name).toThrow(/invalid item key/);
      expect(() => adapter.saveItem(unknownKind, 'parity', { removed: true }), name).toThrow(/unknown item kind/);
      expect(() => adapter.saveItem('aliases', 'parity', { removed: true }).undo(), name).not.toThrow();
    }
    expect(fs.existsSync(path.join(tmpDir, 'aliases', 'parity.json'))).toBe(false);
  });

  it('the file backend undoes a first save by removing the file and a later save by restoring it', () => {
    const [, adapter] = backends[0]!;
    const filePath = path.join(tmpDir, 'tricks', 'parity_trick.json');
    const first = adapter.saveTrickFields('parity_trick', { description: 'first' });
    first.undo();
    expect(fs.existsSync(filePath)).toBe(false);
    adapter.saveTrickFields('parity_trick', { description: 'first' });
    const held = fs.readFileSync(filePath, 'utf8');
    const second = adapter.saveTrickFields('parity_trick', { description: 'second' });
    second.undo();
    expect(fs.readFileSync(filePath, 'utf8')).toBe(held);
  });

  // Defect: a deployed host, which has no authoring tree, resolves a path in the
  // curated media tree and fails the save or writes into the container.
  it('the database-only backend never asks for a curated media path', () => {
    const [, adapter] = backends[1]!;
    const locate = (): string => { throw new Error('asked for a path'); };
    expect(() => adapter.writeAuthoringFile(locate, 'x').undo()).not.toThrow();
    expect(() => adapter.removeAuthoringFile(locate).undo()).not.toThrow();
  });

  // Defect: a refused save leaves the bytes it wrote over, or loses the file it
  // removed, so the next rebuild loads the wrong item or drops one.
  it('the file backend puts back the exact bytes a curated media write replaced or a removal took', () => {
    const [, adapter] = backends[0]!;
    const filePath = path.join(tmpDir, 'curated', 'photos', 'parity.jpg');
    const original = Buffer.from([0xff, 0xd8, 0x00, 0x01]);
    adapter.writeAuthoringFile(() => filePath, original);
    adapter.writeAuthoringFile(() => filePath, Buffer.from([0x02])).undo();
    expect(fs.readFileSync(filePath).equals(original)).toBe(true);
    adapter.removeAuthoringFile(() => filePath).undo();
    expect(fs.readFileSync(filePath).equals(original)).toBe(true);
    const fresh = path.join(tmpDir, 'curated', 'photos', 'fresh.jpg');
    adapter.writeAuthoringFile(() => fresh, original).undo();
    expect(fs.existsSync(fresh)).toBe(false);
    expect(() => adapter.removeAuthoringFile(() => fresh).undo()).not.toThrow();
    expect(fs.existsSync(fresh)).toBe(false);
  });
});

describe('adapter-parity: MediaStorageAdapter contract', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-photo-parity-'));
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('local adapter satisfies put/exists/delete/constructURL', async () => {
    const adapter: MediaStorageAdapter = createLocalMediaStorageAdapter({
      baseDir: tmpDir,
    });
    const key = 'avatars/parity-test.bin';
    expect(await adapter.exists(key)).toBe(false);
    await adapter.put(key, Buffer.from('parity-data'));
    expect(await adapter.exists(key)).toBe(true);
    expect(adapter.constructURL(key)).toContain(key);
    await adapter.delete(key);
    expect(await adapter.exists(key)).toBe(false);
  });

  it('delete is idempotent for a missing key', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir: tmpDir });
    await expect(adapter.delete('never/written.bin')).resolves.toBeUndefined();
  });

  // Defect caught: the local backend's batch delete leaves a file behind, so
  // development shows a deleted member's photo that production would not.
  it('local deleteMany removes every key, skipping missing ones', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir: tmpDir });
    await adapter.put('m-1/a.jpg', Buffer.from('a'));
    await adapter.put('m-1/b.jpg', Buffer.from('b'));
    await adapter.deleteMany(['m-1/a.jpg', 'm-1/never.jpg', 'm-1/b.jpg']);
    expect(await adapter.exists('m-1/a.jpg')).toBe(false);
    expect(await adapter.exists('m-1/b.jpg')).toBe(false);
  });

  it('local adapter get round-trips bytes written via put', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir: tmpDir });
    const key = 'pending/job1/source.mp4';
    const payload = Buffer.from('fake-mp4-bytes');
    await adapter.put(key, payload);
    const fetched = await adapter.get(key);
    expect(fetched.equals(payload)).toBe(true);
  });

  it('local generatePresignedPutUrl returns a stub URL with content-type and TTL', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir: tmpDir });
    const url = await adapter.generatePresignedPutUrl(
      'pending/job1/source.mp4',
      'video/mp4',
      900,
    );
    expect(url).toContain('/_local-presigned-put/pending/job1/source.mp4');
    expect(url).toContain('X-Amz-Algorithm=LOCAL-STUB');
    expect(url).toContain('X-Amz-Expires=900');
    expect(url).toContain('Content-Type=video%2Fmp4');
  });

  it('local headSize returns stored byte count, and null for a missing key (parity with S3 HeadObject ContentLength)', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir: tmpDir });
    const key = 'pending/job1/source.mp4';
    expect(await adapter.headSize(key)).toBeNull();
    await adapter.put(key, Buffer.from('twelve-bytes'));
    expect(await adapter.headSize(key)).toBe(12);
  });
});

// Composite two-lane local adapter: baseDir = runtime upload lane (read+write),
// fallbackDir = curated lane (read-only). Models dev parity with the single
// prod S3 bucket while keeping curated and upload bytes in separate dirs.
describe('local adapter: composite curated fallback lane', () => {
  let baseDir: string;
  let curatedDir: string;
  beforeEach(() => {
    baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-lane-base-'));
    curatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-lane-curated-'));
  });
  afterEach(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(curatedDir, { recursive: true, force: true });
  });

  it('get falls back to the curated lane when the key is absent from baseDir', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir, fallbackDir: curatedDir });
    const key = 'member_fh/detached/abc-display.jpg';
    fs.mkdirSync(path.join(curatedDir, path.dirname(key)), { recursive: true });
    fs.writeFileSync(path.join(curatedDir, key), Buffer.from('curated-bytes'));
    const fetched = await adapter.get(key);
    expect(fetched.equals(Buffer.from('curated-bytes'))).toBe(true);
  });

  it('exists is true for a key in either lane', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir, fallbackDir: curatedDir });
    await adapter.put('avatars/m1/thumb.jpg', Buffer.from('upload'));
    fs.mkdirSync(path.join(curatedDir, 'member_fh/detached'), { recursive: true });
    fs.writeFileSync(path.join(curatedDir, 'member_fh/detached/x.jpg'), Buffer.from('c'));
    expect(await adapter.exists('avatars/m1/thumb.jpg')).toBe(true);
    expect(await adapter.exists('member_fh/detached/x.jpg')).toBe(true);
  });

  it('get of a key in neither lane rejects (parity with S3 NoSuchKey)', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir, fallbackDir: curatedDir });
    await expect(adapter.get('nope/missing.jpg')).rejects.toThrow();
  });

  it('put writes only to baseDir, never the curated lane', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir, fallbackDir: curatedDir });
    const key = 'avatars/m1/display.jpg';
    await adapter.put(key, Buffer.from('upload'));
    expect(fs.existsSync(path.join(baseDir, key))).toBe(true);
    expect(fs.existsSync(path.join(curatedDir, key))).toBe(false);
  });

  it('delete removes from baseDir only and leaves the curated lane intact', async () => {
    const adapter = createLocalMediaStorageAdapter({ baseDir, fallbackDir: curatedDir });
    const key = 'shared/same-name.jpg';
    await adapter.put(key, Buffer.from('upload'));
    fs.mkdirSync(path.join(curatedDir, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(curatedDir, key), Buffer.from('curated'));
    await adapter.delete(key);
    expect(fs.existsSync(path.join(baseDir, key))).toBe(false);
    expect(fs.existsSync(path.join(curatedDir, key))).toBe(true);
  });
});

const PARITY_DISTRIBUTION = 'E2PARITYDIST01';

interface FakeCloudFrontState {
  client: CloudFrontClient;
  invalidations: CreateInvalidationCommand[];
}

function makeFakeCloudFrontClient(opts: { fail?: Error } = {}): FakeCloudFrontState {
  const invalidations: CreateInvalidationCommand[] = [];
  const fake = {
    send: async (cmd: unknown): Promise<unknown> => {
      if (cmd instanceof CreateInvalidationCommand) {
        if (opts.fail) throw opts.fail;
        invalidations.push(cmd);
        return { Invalidation: { Id: 'I-PARITY', Status: 'InProgress' } };
      }
      throw new Error('unexpected CloudFront command');
    },
  };
  return { client: fake as unknown as CloudFrontClient, invalidations };
}

interface FakeS3State {
  client: S3Client;
  puts: PutObjectCommand[];
  gets: GetObjectCommand[];
  deletes: DeleteObjectCommand[];
  heads: HeadObjectCommand[];
  store: Map<string, Buffer>;
}

function makeFakeS3Client(): FakeS3State {
  const puts: PutObjectCommand[] = [];
  const gets: GetObjectCommand[] = [];
  const deletes: DeleteObjectCommand[] = [];
  const heads: HeadObjectCommand[] = [];
  const store = new Map<string, Buffer>();
  const fake = {
    send: async (cmd: unknown): Promise<unknown> => {
      if (cmd instanceof PutObjectCommand) {
        puts.push(cmd);
        const body = cmd.input.Body as Buffer | Uint8Array;
        store.set(
          `${cmd.input.Bucket}/${cmd.input.Key}`,
          Buffer.isBuffer(body) ? body : Buffer.from(body),
        );
        return {};
      }
      if (cmd instanceof GetObjectCommand) {
        gets.push(cmd);
        const lookupKey = `${cmd.input.Bucket}/${cmd.input.Key}`;
        const data = store.get(lookupKey);
        if (!data) {
          const err = new Error('NoSuchKey');
          err.name = 'NoSuchKey';
          throw err;
        }
        return { Body: Readable.from([data]) };
      }
      if (cmd instanceof DeleteObjectCommand) {
        deletes.push(cmd);
        store.delete(`${cmd.input.Bucket}/${cmd.input.Key}`);
        return {};
      }
      if (cmd instanceof HeadObjectCommand) {
        heads.push(cmd);
        const lookupKey = `${cmd.input.Bucket}/${cmd.input.Key}`;
        const stored = store.get(lookupKey);
        if (stored) return { ContentLength: stored.length };
        const err = new Error('Not Found');
        err.name = 'NotFound';
        throw err;
      }
      throw new Error('unexpected S3 command');
    },
  };
  return {
    client: fake as unknown as S3Client,
    puts,
    gets,
    deletes,
    heads,
    store,
  };
}

describe('adapter-parity: MediaStorageAdapter S3 contract', () => {
  it('s3 adapter satisfies put/exists/delete/constructURL round-trip', async () => {
    const fake = makeFakeS3Client();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
      cloudFrontClient: makeFakeCloudFrontClient().client,
    });
    const key = 'avatars/m-1/thumb.jpg';
    expect(await adapter.exists(key)).toBe(false);
    await adapter.put(key, Buffer.from('round-trip-bytes'));
    expect(await adapter.exists(key)).toBe(true);
    expect(adapter.constructURL(key)).toBe('/media-store/avatars/m-1/thumb.jpg');
    await adapter.delete(key);
    expect(await adapter.exists(key)).toBe(false);
  });

  it('s3 delete is idempotent for a missing key', async () => {
    const fake = makeFakeS3Client();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
      cloudFrontClient: makeFakeCloudFrontClient().client,
    });
    await expect(adapter.delete('never/written.bin')).resolves.toBeUndefined();
    expect(fake.deletes).toHaveLength(1);
  });

  // Defect caught: a deleted photo keeps serving from the CDN for up to a year,
  // because uploads are cached immutable and nothing clears the edge copy; or
  // each file is cleared in its own request and an account with several photos
  // trips the CDN's one-wildcard-a-second limit and fails to delete.
  it('s3 deleteMany deletes every object, then clears all of them from the edge in one request', async () => {
    const fake = makeFakeS3Client();
    const cdn = makeFakeCloudFrontClient();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
      cloudFrontClient: cdn.client,
    });
    const keys = ['m-1/gallery/p1-thumb.jpg', 'm-1/gallery/p1-display.jpg'];
    for (const key of keys) await adapter.put(key, Buffer.from('bytes'));

    await adapter.deleteMany(keys);

    for (const key of keys) expect(await adapter.exists(key), key).toBe(false);
    expect(cdn.invalidations).toHaveLength(1);
    const batch = cdn.invalidations[0].input;
    expect(batch.DistributionId).toBe(PARITY_DISTRIBUTION);
    // The cache key carries the ?v= token, so only a trailing wildcard reaches
    // every cached copy; the stripped form is what the cache sees after the
    // viewer-request function removes the prefix. One item's files are cleared
    // through what they share, which no other item's files start with.
    expect(batch.InvalidationBatch?.Paths?.Items).toEqual([
      '/media-store/m-1/gallery/p1-*', '/m-1/gallery/p1-*',
    ]);
    expect(batch.InvalidationBatch?.Paths?.Quantity).toBe(2);
  });

  // Defect caught: an account's clear names two wildcard paths per file, so a
  // member with many photos goes over the CDN's limit and cannot be deleted;
  // or files with no folder in common are cleared by one path matching the
  // whole site.
  it('s3 deleteMany clears one folder with one pair of paths, and unrelated keys one by one', async () => {
    const cdn = makeFakeCloudFrontClient();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: makeFakeS3Client().client,
      distributionId: PARITY_DISTRIBUTION,
      cloudFrontClient: cdn.client,
    });
    const album = ['a1', 'b2', 'c3'].flatMap((id) => [`m-1/detached/${id}-thumb.jpg`, `m-1/detached/${id}-display.jpg`]);
    await adapter.deleteMany(album);
    await adapter.deleteMany(['m-1/detached/a1-thumb.jpg']);
    await adapter.deleteMany(['x.jpg', 'y.jpg']);
    expect(cdn.invalidations.map((c) => c.input.InvalidationBatch?.Paths?.Items)).toEqual([
      ['/media-store/m-1/detached/*', '/m-1/detached/*'],
      ['/media-store/m-1/detached/a1-thumb.jpg*', '/m-1/detached/a1-thumb.jpg*'],
      ['/media-store/x.jpg*', '/x.jpg*', '/media-store/y.jpg*', '/y.jpg*'],
    ]);
  });

  // Defect caught: two deletions reuse one caller reference, CloudFront treats
  // the second as the first, and the second file is never cleared.
  it('s3 deleteMany gives every clear its own caller reference', async () => {
    const cdn = makeFakeCloudFrontClient();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: makeFakeS3Client().client,
      distributionId: PARITY_DISTRIBUTION,
      cloudFrontClient: cdn.client,
    });
    await adapter.delete('a.jpg');
    await adapter.delete('b.jpg');
    const refs = cdn.invalidations.map((c) => c.input.InvalidationBatch?.CallerReference);
    expect(refs).toHaveLength(2);
    expect(new Set(refs).size).toBe(2);
  });

  // Defect caught: the edge clear fails, the delete reports success, and the
  // account deletion that relies on it marks the account deleted while its
  // photos keep serving.
  it('s3 deleteMany rejects when the edge clear fails', async () => {
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: makeFakeS3Client().client,
      distributionId: PARITY_DISTRIBUTION,
      cloudFrontClient: makeFakeCloudFrontClient({ fail: new Error('TooManyInvalidationsInProgress') }).client,
    });
    await expect(adapter.deleteMany(['a.jpg'])).rejects.toThrow('TooManyInvalidationsInProgress');
  });

  // Defect caught: an act with nothing to delete still sends an empty clear,
  // which CloudFront refuses, so deleting an account with no photos fails.
  it('s3 deleteMany of no keys sends nothing (parity with local)', async () => {
    const fake = makeFakeS3Client();
    const cdn = makeFakeCloudFrontClient();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
      cloudFrontClient: cdn.client,
    });
    const local = createLocalMediaStorageAdapter({ baseDir: '/tmp' });
    await expect(adapter.deleteMany([])).resolves.toBeUndefined();
    await expect(local.deleteMany([])).resolves.toBeUndefined();
    expect(fake.deletes).toHaveLength(0);
    expect(cdn.invalidations).toHaveLength(0);
  });

  it('s3 put sends Cache-Control: immutable + ContentType: image/jpeg', async () => {
    const fake = makeFakeS3Client();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
    });
    await adapter.put('avatars/m-2/display.jpg', Buffer.from('bytes'));
    expect(fake.puts).toHaveLength(1);
    const input = fake.puts[0].input;
    expect(input.Bucket).toBe('parity-bucket');
    expect(input.Key).toBe('avatars/m-2/display.jpg');
    expect(input.ContentType).toBe('image/jpeg');
    expect(input.CacheControl).toBe('public, max-age=31536000, immutable');
  });

  it('s3 put stores an explicit contentType (video bytes are not mislabeled image/jpeg)', async () => {
    const fake = makeFakeS3Client();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
    });
    await adapter.put(
      'member_fh/detached/abc-video.mp4',
      Buffer.from('mp4-bytes'),
      'video/mp4',
    );
    expect(fake.puts).toHaveLength(1);
    expect(fake.puts[0].input.ContentType).toBe('video/mp4');
  });

  it('s3 headSize returns ContentLength, and null on NotFound (parity with local)', async () => {
    const fake = makeFakeS3Client();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
    });
    const key = 'pending/job1/source.mp4';
    expect(await adapter.headSize(key)).toBeNull();
    await adapter.put(key, Buffer.from('twelve-bytes'));
    expect(await adapter.headSize(key)).toBe(12);
  });

  it('s3 exists returns false on NotFound', async () => {
    const fake = makeFakeS3Client();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
    });
    expect(await adapter.exists('avatars/missing.jpg')).toBe(false);
    expect(fake.heads).toHaveLength(1);
  });

  it('s3 exists rethrows non-NotFound errors', async () => {
    const accessDeniedClient = {
      send: async () => {
        const err = new Error('Access Denied');
        err.name = 'AccessDenied';
        throw err;
      },
    } as unknown as S3Client;
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: accessDeniedClient,
      distributionId: PARITY_DISTRIBUTION,
    });
    await expect(adapter.exists('avatars/x.jpg')).rejects.toMatchObject({
      name: 'AccessDenied',
    });
  });

  it('s3 constructURL returns /media-store/{key} (parity with local)', () => {
    const localAdapter = createLocalMediaStorageAdapter({ baseDir: '/tmp' });
    const s3Adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: makeFakeS3Client().client,
      distributionId: PARITY_DISTRIBUTION,
    });
    const key = 'avatars/m-3/thumb.jpg';
    expect(localAdapter.constructURL(key)).toBe('/media-store/avatars/m-3/thumb.jpg');
    expect(s3Adapter.constructURL(key)).toBe('/media-store/avatars/m-3/thumb.jpg');
  });

  it('s3 get streams body to a Buffer matching what put stored', async () => {
    const fake = makeFakeS3Client();
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: fake.client,
      distributionId: PARITY_DISTRIBUTION,
    });
    const payload = Buffer.from('source-mp4-bytes');
    await adapter.put('pending/job1/source.mp4', payload);
    const fetched = await adapter.get('pending/job1/source.mp4');
    expect(fetched.equals(payload)).toBe(true);
    expect(fake.gets).toHaveLength(1);
    expect(fake.gets[0].input.Bucket).toBe('parity-bucket');
    expect(fake.gets[0].input.Key).toBe('pending/job1/source.mp4');
  });

  it('s3 generatePresignedPutUrl emits a SigV4 query string with bound ContentType and TTL', async () => {
    // Real S3Client with fake credentials; getSignedUrl signs locally without
    // calling AWS. The fake `send`-only client used elsewhere can't satisfy
    // the SDK's credential resolver, so the presign path uses a real client.
    // requestChecksumCalculation: 'WHEN_REQUIRED' matches the production
    // adapter's client construction; default 'WHEN_SUPPORTED' would inject
    // x-amz-checksum-crc32 of an empty body, which the browser cannot match.
    const realClient = new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'TESTONLYFAKEKEYID', secretAccessKey: 'fakesecret' },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
    const adapter = createS3MediaStorageAdapter({
      bucket: 'parity-bucket',
      s3Client: realClient,
      distributionId: PARITY_DISTRIBUTION,
    });
    const url = await adapter.generatePresignedPutUrl(
      'pending/job1/source.mp4',
      'video/mp4',
      900,
    );
    expect(url).toMatch(/^https:\/\/parity-bucket\.s3\.us-east-1\.amazonaws\.com\/pending\/job1\/source\.mp4\?/);
    expect(url).toContain('X-Amz-Algorithm=AWS4-HMAC-SHA256');
    expect(url).toContain('X-Amz-Expires=900');
    // ContentType binding via signableHeaders: shows up in X-Amz-SignedHeaders.
    expect(url).toMatch(/X-Amz-SignedHeaders=[^&]*content-type/);
    // No SDK auto-checksum should appear: it would block browser uploads.
    expect(url).not.toContain('x-amz-checksum-crc32');
    expect(url).not.toContain('x-amz-sdk-checksum-algorithm');
  });
});

describe('adapter-parity: ImageProcessingAdapter contract', () => {
  async function makeJpeg(width = 256, height = 256): Promise<Buffer> {
    return sharp({
      create: { width, height, channels: 3, background: { r: 100, g: 150, b: 200 } },
    })
      .jpeg()
      .toBuffer();
  }

  function makeProcessingFakeFetch(): {
    fetchImpl: typeof fetch;
    calls: Array<{ url: string; method: string; contentType: string; bodyLen: number }>;
  } {
    const calls: Array<{ url: string; method: string; contentType: string; bodyLen: number }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const contentType = headers['Content-Type'] ?? headers['content-type'] ?? '';
      const body = init?.body as Buffer | Uint8Array;
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      calls.push({ url, method, contentType, bodyLen: buf.length });
      const processed = await processAvatar(buf);
      return new Response(
        JSON.stringify({
          thumb: processed.thumb.toString('base64'),
          display: processed.display.toString('base64'),
          widthPx: processed.widthPx,
          heightPx: processed.heightPx,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    return { fetchImpl, calls };
  }

  it('round-trips real JPEG bytes through the HTTP boundary', async () => {
    const { fetchImpl, calls } = makeProcessingFakeFetch();
    const adapter = createHttpImageAdapter({ internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    const jpeg = await makeJpeg(320, 240);

    const result = await adapter.processAvatar(jpeg);

    expect(result.widthPx).toBe(320);
    expect(result.heightPx).toBe(240);
    expect(Buffer.isBuffer(result.thumb)).toBe(true);
    expect(Buffer.isBuffer(result.display)).toBe(true);
    expect(result.thumb.length).toBeGreaterThan(0);
    expect(result.display.length).toBeGreaterThan(0);

    // Decode the returned thumb back through Sharp and confirm dimensions.
    const thumbMeta = await sharp(result.thumb).metadata();
    expect(thumbMeta.width).toBe(300);
    expect(thumbMeta.height).toBe(300);
    expect(thumbMeta.format).toBe('jpeg');

    const displayMeta = await sharp(result.display).metadata();
    expect(displayMeta.format).toBe('jpeg');
    expect(displayMeta.width).toBeLessThanOrEqual(800);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://fake/process/avatar');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].contentType).toBe('application/octet-stream');
    expect(calls[0].bodyLen).toBe(jpeg.length);
  });

  it('strips a trailing slash from baseUrl', async () => {
    const { fetchImpl, calls } = makeProcessingFakeFetch();
    const adapter = createHttpImageAdapter({ internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake/', fetchImpl });
    await adapter.processAvatar(await makeJpeg());
    expect(calls[0].url).toBe('http://fake/process/avatar');
  });

  it('throws ImageProcessingError on 400 with image-type message', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'unrecognized image type' }), { status: 400 });
    const adapter = createHttpImageAdapter({ internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.processAvatar(Buffer.from('not-an-image'))).rejects.toMatchObject({
      name: 'ImageProcessingError',
      status: 400,
    });
    await expect(adapter.processAvatar(Buffer.from('not-an-image'))).rejects.toThrow(
      /image type/,
    );
  });

  it('throws ImageProcessingError on 503', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'busy' }), { status: 503 });
    const adapter = createHttpImageAdapter({ internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.processAvatar(await makeJpeg())).rejects.toMatchObject({
      name: 'ImageProcessingError',
      status: 503,
    });
  });

  it('throws on timeout', async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    const adapter = createHttpImageAdapter({
      internalSecret: TEST_INTERNAL_SECRET,
      baseUrl: 'http://fake',
      fetchImpl,
      timeoutMs: 50,
    });
    const err = await adapter.processAvatar(await makeJpeg()).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(ImageProcessingError);
    expect((err as Error).message).toMatch(/timed out/);
  });

  it('wraps fetch transport errors as ImageProcessingError', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const adapter = createHttpImageAdapter({ internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.processAvatar(await makeJpeg())).rejects.toMatchObject({
      name: 'ImageProcessingError',
    });
    await expect(adapter.processAvatar(await makeJpeg())).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('adapter-parity: VideoTranscodingAdapter contract', () => {
  function makeTinyMp4(): Buffer {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-video-parity-'));
    const outPath = path.join(tmpDir, 'tiny.mp4');
    try {
      const r = spawnSync(
        'ffmpeg',
        [
          '-f', 'lavfi',
          '-i', 'color=c=blue:s=64x64:d=0.2:r=10',
          '-c:v', 'libx264',
          '-pix_fmt', 'yuv420p',
          '-y',
          outPath,
        ],
        { stdio: 'ignore', ...SPAWN_GUARD },
      );
      if (r.status !== 0) throw new Error('ffmpeg synth failed');
      return fs.readFileSync(outPath);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  function makeTranscodingFakeFetch(): {
    fetchImpl: typeof fetch;
    calls: Array<{ url: string; method: string; contentType: string; bodyLen: number }>;
  } {
    const calls: Array<{ url: string; method: string; contentType: string; bodyLen: number }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const contentType = headers['Content-Type'] ?? headers['content-type'] ?? '';
      const body = init?.body as Buffer | Uint8Array;
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      calls.push({ url, method, contentType, bodyLen: buf.length });
      // Run the real ffmpeg pipeline inline so the bytes round-tripping
      // through the adapter are real mp4. Mirrors the Sharp parity test.
      const result = await transcodeCuratorVideo(buf);
      return new Response(
        JSON.stringify({
          bytes: result.bytes.toString('base64'),
          outputFormat: result.outputFormat,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    return { fetchImpl, calls };
  }

  it.skipIf(!ffmpegAvailable)(
    'round-trips real mp4 bytes through the HTTP boundary',
    async () => {
      const { fetchImpl, calls } = makeTranscodingFakeFetch();
      const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
      const mp4 = makeTinyMp4();

      const result = await adapter.transcode(mp4);

      expect(Buffer.isBuffer(result.bytes)).toBe(true);
      expect(result.bytes.length).toBeGreaterThan(0);
      expect(result.outputFormat).toBe('mp4');
      expect(detectVideoFormat(result.bytes)).toBe('mp4');

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('http://fake/process/video');
      expect(calls[0].method).toBe('POST');
      expect(calls[0].contentType).toBe('application/octet-stream');
      expect(calls[0].bodyLen).toBe(mp4.length);
    },
  );

  it.skipIf(!ffmpegAvailable)(
    'strips a trailing slash from baseUrl',
    async () => {
      const { fetchImpl, calls } = makeTranscodingFakeFetch();
      const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake/', fetchImpl });
      await adapter.transcode(makeTinyMp4());
      expect(calls[0].url).toBe('http://fake/process/video');
    },
  );

  it('throws VideoTranscodingError on 400 with rejected-video message', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'unrecognized video format' }), { status: 400 });
    const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.transcode(Buffer.from('not-a-video'))).rejects.toMatchObject({
      name: 'VideoTranscodingError',
      status: 400,
    });
    await expect(adapter.transcode(Buffer.from('not-a-video'))).rejects.toThrow(/rejected video/);
  });

  it('throws VideoTranscodingError on 503', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'busy' }), { status: 503 });
    const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.transcode(Buffer.from('payload'))).rejects.toMatchObject({
      name: 'VideoTranscodingError',
      status: 503,
    });
  });

  it('throws on timeout', async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    const adapter = createHttpVideoTranscodingAdapter({
      mediaStorage: makeFakeMediaStorage(),
      internalSecret: TEST_INTERNAL_SECRET,
      baseUrl: 'http://fake',
      fetchImpl,
      timeoutMs: 50,
    });
    const err = await adapter.transcode(Buffer.from('payload')).then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(VideoTranscodingError);
    expect((err as Error).message).toMatch(/timed out/);
  });

  it('wraps fetch transport errors as VideoTranscodingError', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.transcode(Buffer.from('payload'))).rejects.toMatchObject({
      name: 'VideoTranscodingError',
    });
    await expect(adapter.transcode(Buffer.from('payload'))).rejects.toThrow(/ECONNREFUSED/);
  });

  // ── transcodeFromStorage method ────────────────────────────────────────
  // The from-storage variant presigns the S3 GET (source) + PUT (output) on
  // the web side and ships opaque URLs to the image worker. Bytes never
  // traverse the dispatching process; the image worker holds no AWS creds.
  // SEC-D02 / SEC-A17.

  it('transcodeFromStorage: presigns sourceKey/outputKey, POSTs URLs + auth header', async () => {
    const calls: Array<{ url: string; method: string; contentType: string; secret: string; body: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const contentType = headers['Content-Type'] ?? headers['content-type'] ?? '';
      const secret = headers['x-internal-secret'] ?? headers['X-Internal-Secret'] ?? '';
      const body = typeof init?.body === 'string' ? init.body : '';
      calls.push({ url, method, contentType, secret, body });
      return new Response(
        JSON.stringify({
          ok: true,
          outputKey: 'system_member/detached/media_xxx-video.mp4',
          outputFormat: 'mp4',
          outputBytes: 12345,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    // Capture the keys the adapter tries to presign so we can assert it
    // forwarded the caller's keys to the storage adapter (vs. some other
    // value being injected upstream).
    const presignedKeys: { gets: string[]; puts: Array<{ key: string; ct: string }> } = {
      gets: [],
      puts: [],
    };
    const mediaStorage = makeFakeMediaStorage({
      presignedGet: async (key) => {
        presignedKeys.gets.push(key);
        return `https://fake-presign.example/${key}?get=1`;
      },
      presignedPut: async (key, ct) => {
        presignedKeys.puts.push({ key, ct });
        return `https://fake-presign.example/${key}?put=1`;
      },
    });
    const adapter = createHttpVideoTranscodingAdapter({
      mediaStorage,
      internalSecret: TEST_INTERNAL_SECRET,
      baseUrl: 'http://fake',
      fetchImpl,
    });
    const result = await adapter.transcodeFromStorage(
      'pending/job-x/source.mp4',
      'system_member/detached/media_xxx-video.mp4',
    );
    expect(result.outputKey).toBe('system_member/detached/media_xxx-video.mp4');
    expect(result.outputFormat).toBe('mp4');
    expect(result.outputBytes).toBe(12345);

    // Caller's keys reached the storage adapter for presigning.
    expect(presignedKeys.gets).toEqual(['pending/job-x/source.mp4']);
    expect(presignedKeys.puts).toEqual([
      { key: 'system_member/detached/media_xxx-video.mp4', ct: 'video/mp4' },
    ]);

    // Worker received URLs + auth header, not the raw keys.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://fake/process/video-from-storage');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].contentType).toBe('application/json');
    expect(calls[0].secret).toBe(TEST_INTERNAL_SECRET);
    const parsed = JSON.parse(calls[0].body) as {
      sourceUrl?: string;
      putUrl?: string;
      putContentType?: string;
      sourceKey?: string;
      outputKey?: string;
    };
    expect(parsed.sourceUrl).toBe('https://fake-presign.example/pending/job-x/source.mp4?get=1');
    expect(parsed.putUrl).toBe('https://fake-presign.example/system_member/detached/media_xxx-video.mp4?put=1');
    expect(parsed.putContentType).toBe('video/mp4');
    expect(parsed.outputKey).toBe('system_member/detached/media_xxx-video.mp4');
    // Old wire shape must NOT be present (regression guard for SEC-A17).
    expect(parsed.sourceKey).toBeUndefined();
  });

  it('transcodeFromStorage + transcode: every image-worker call carries x-internal-secret', async () => {
    const seenSecrets: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenSecrets.push(headers['x-internal-secret'] ?? '');
      return new Response(
        JSON.stringify({
          ok: true,
          outputKey: 'k',
          outputFormat: 'mp4',
          outputBytes: 0,
          bytes: '',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };
    const adapter = createHttpVideoTranscodingAdapter({
      mediaStorage: makeFakeMediaStorage(),
      internalSecret: TEST_INTERNAL_SECRET,
      baseUrl: 'http://fake',
      fetchImpl,
    });
    await adapter.transcode(Buffer.from('payload')).catch(() => {});
    await adapter.transcodeFromStorage('a', 'b').catch(() => {});
    expect(seenSecrets).toHaveLength(2);
    for (const s of seenSecrets) {
      expect(s).toBe(TEST_INTERNAL_SECRET);
    }
  });

  it('transcodeFromStorage: throws VideoTranscodingError on 400 with rejected-job message', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'unrecognized video format' }), { status: 400 });
    const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.transcodeFromStorage('a', 'b')).rejects.toMatchObject({
      name: 'VideoTranscodingError',
      status: 400,
    });
    await expect(adapter.transcodeFromStorage('a', 'b')).rejects.toThrow(/rejected job/);
  });

  it('transcodeFromStorage: throws VideoTranscodingError on 413 (oversized source)', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'source object exceeds videoMaxBytes' }), { status: 413 });
    const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.transcodeFromStorage('a', 'b')).rejects.toMatchObject({
      name: 'VideoTranscodingError',
      status: 413,
    });
  });

  it('transcodeFromStorage: throws VideoTranscodingError on 502 (s3 get failed)', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 's3 get failed: NoSuchKey' }), { status: 502 });
    const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.transcodeFromStorage('a', 'b')).rejects.toMatchObject({
      name: 'VideoTranscodingError',
      status: 502,
    });
  });

  it('transcodeFromStorage: wraps fetch transport errors', async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const adapter = createHttpVideoTranscodingAdapter({ mediaStorage: makeFakeMediaStorage(), internalSecret: TEST_INTERNAL_SECRET, baseUrl: 'http://fake', fetchImpl });
    await expect(adapter.transcodeFromStorage('a', 'b')).rejects.toThrow(/ECONNREFUSED/);
  });

  it('transcodeFromStorage: throws on timeout', async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    const adapter = createHttpVideoTranscodingAdapter({
      mediaStorage: makeFakeMediaStorage(),
      internalSecret: TEST_INTERNAL_SECRET,
      baseUrl: 'http://fake',
      fetchImpl,
      timeoutMs: 50,
    });
    await expect(adapter.transcodeFromStorage('a', 'b')).rejects.toThrow(/timed out/);
  });
});

describe('adapter-parity: PaymentAdapter (Stub vs. Live interface)', () => {
  // Fake Stripe client driven by captured params. Stands in for the Stripe
  // SDK call path without mocking the stripe package itself.
  function makeFakeStripe(sessionOverrides: Partial<{
    id: string;
    url: string | null;
    payment_intent: string | { id: string } | null;
  }> = {}) {
    const captured: {
      sessions: import('../../src/adapters/paymentAdapter').StripeCheckoutSessionCreateParams[];
      subscriptionUpdates: { id: string; params: { cancel_at_period_end: boolean } }[];
      listCalls: { endpoint: string; params: import('../../src/adapters/paymentAdapter').StripeListParams }[];
      intentPageIndex: number;
      sessionOptions: (import('../../src/adapters/paymentAdapter').StripeRequestOptions | undefined)[];
      retrievedSessions: string[];
      expiredSessions: string[];
      deletedCustomers: string[];
      retrievedSubscriptions: string[];
      subscriptionCancels: string[];
    } = {
      sessions: [], subscriptionUpdates: [], listCalls: [], intentPageIndex: 0,
      sessionOptions: [], retrievedSessions: [], expiredSessions: [], deletedCustomers: [],
      retrievedSubscriptions: [], subscriptionCancels: [],
    };
    const client: import('../../src/adapters/paymentAdapter').StripeClientLike = {
      checkout: {
        sessions: {
          async create(params, options) {
            captured.sessions.push(params);
            captured.sessionOptions.push(options);
            return {
              id: sessionOverrides.id ?? 'cs_fake_123',
              url: sessionOverrides.url === undefined ? 'https://checkout.stripe.example/cs_fake_123' : sessionOverrides.url,
              payment_intent: sessionOverrides.payment_intent === undefined ? 'pi_fake_123' : sessionOverrides.payment_intent,
              livemode: false,
            };
          },
          async retrieve(id) {
            captured.retrievedSessions.push(id);
            if (id === 'cs_open_1' || id === 'cs_race_1') {
              return { id, url: `https://checkout.stripe.example/${id}`, status: 'open', payment_intent: null, livemode: false };
            }
            if (id === 'cs_paid_1') {
              return { id, url: null, status: 'complete', payment_intent: 'pi_paid_1', livemode: false };
            }
            return { id, url: null, status: 'expired', payment_intent: null, livemode: false };
          },
          async expire(id) {
            captured.expiredSessions.push(id);
            // The buyer finished paying between the read and the expire.
            if (id === 'cs_race_1') {
              return { id, url: null, status: 'complete', payment_intent: 'pi_race_1', livemode: false };
            }
            return { id, url: null, status: 'expired', payment_intent: null, livemode: false };
          },
        },
      },
      refunds: {
        async list(params) {
          captured.listCalls.push({ endpoint: 'refunds', params });
          return { data: ledger.refunds, has_more: false };
        },
      },
      subscriptions: {
        async update(id, params) {
          captured.subscriptionUpdates.push({ id, params });
          return {};
        },
        async cancel(id) {
          captured.subscriptionCancels.push(id);
          return {};
        },
        async retrieve(id) {
          captured.retrievedSubscriptions.push(id);
          const held = ledger.subscriptions.find((s) => s.id === id)
            ?? ledger.testClockSubscriptions.find((s) => s.id === id);
          if (held) return held;
          // The provider's documented answer for a subscription it does not hold.
          if (id.startsWith('sub_missing')) {
            throw new Stripe.errors.StripeInvalidRequestError({
              message: `No such subscription: '${id}'`, code: 'resource_missing', type: 'invalid_request_error',
            });
          }
          return { id, status: 'active', created: 1700000300 };
        },
        async list(params) {
          captured.listCalls.push({ endpoint: 'subscriptions', params });
          return { data: ledger.subscriptions, has_more: false };
        },
      },
      paymentIntents: {
        async list(params) {
          captured.listCalls.push({ endpoint: 'paymentIntents', params });
          // Two pages, so the drain loop is exercised rather than assumed.
          const page = ledger.intentPages[captured.intentPageIndex] ?? [];
          captured.intentPageIndex += 1;
          return { data: page, has_more: captured.intentPageIndex < ledger.intentPages.length };
        },
      },
      invoices: {
        async list(params) {
          captured.listCalls.push({ endpoint: 'invoices', params });
          return { data: ledger.invoices, has_more: false };
        },
      },
      customers: {
        async del(id) {
          captured.deletedCustomers.push(id);
          return { id, deleted: true };
        },
      },
    };
    return { client, captured };
  }

  // Provider-side records the live adapter's list methods read.
  const ledger = {
    refunds: [
      {
        id: 're_a',
        payment_intent: 'pi_a',
        amount: 2500,
        currency: 'usd',
        status: 'succeeded',
        created: 1700000200,
      },
    ],
    intentPages: [
      [{ id: 'pi_a', amount: 2500, currency: 'usd', status: 'succeeded', created: 1700000000 }],
      [{ id: 'pi_b', amount: 1000, currency: 'usd', status: 'canceled', created: 1700000100 }],
    ],
    subscriptions: [
      {
        id: 'sub_a',
        customer: 'cus_a',
        status: 'active',
        created: 1700000300,
        items: { data: [{ price: { unit_amount: 2500, currency: 'usd' } }] },
      },
    ],
    // Attached to a test clock: the provider leaves these out of an unfiltered
    // subscription list, and a read by id still finds them.
    testClockSubscriptions: [
      {
        id: 'sub_clock',
        customer: { id: 'cus_clock' },
        status: 'past_due',
        created: 1700000400,
        items: { data: [{ price: { unit_amount: 1500, currency: 'eur' } }] },
      },
    ],
    invoices: [
      {
        id: 'in_a',
        // The subscription an invoice belongs to hangs off its parent. Emitting
        // it the way the provider actually does is what makes this fake able to
        // falsify the adapter's read instead of agreeing with it.
        parent: {
          type: 'subscription_details',
          subscription_details: { subscription: 'sub_a' },
        },
        amount_paid: 2500,
        currency: 'usd',
        status: 'paid',
        created: 1700000200,
      },
    ],
  };

  const LEDGER_WINDOW = {
    createdAfter: '2023-11-01T00:00:00.000Z',
    createdBefore: '2023-12-01T00:00:00.000Z',
  };

  function makeLive(sessionOverrides: Parameters<typeof makeFakeStripe>[0] = {}) {
    const { client, captured } = makeFakeStripe(sessionOverrides);
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    let factoryCalls = 0;
    const adapter = createLivePaymentAdapter({
      secrets,
      stripeFactory: (apiKey) => {
        factoryCalls += 1;
        expect(apiKey).toBe('sk_test_parity_fake');
        return client;
      },
    });
    return { adapter, captured, secrets, factoryCalls: () => factoryCalls };
  }

  const ONE_TIME_OPTS = {
    memberId: 'm-parity-1',
    paymentId: 'pay-parity-1',
    amountCents: 2500,
    currency: 'USD',
    descriptor: 'IFPA Membership (Tier 1)',
    paymentType: 'membership' as const,
    purchasedTierStatus: 'tier1' as const,
    successUrl: 'https://footbag.org/payments/success?session_id={CHECKOUT_SESSION_ID}',
    cancelUrl: 'https://footbag.org/payments/cancel?session_id={CHECKOUT_SESSION_ID}',
    metadata: { tier: 'tier1' },
  };

  it('both return { sessionId, paymentIntentId, redirectUrl } from createCheckoutSession', async () => {
    const stub = createStubPaymentAdapter();
    const { adapter: live } = makeLive();
    for (const result of [
      await stub.createCheckoutSession(ONE_TIME_OPTS),
      await live.createCheckoutSession(ONE_TIME_OPTS),
    ]) {
      expect(typeof result.sessionId).toBe('string');
      expect(result.sessionId.length).toBeGreaterThan(0);
      expect(typeof result.redirectUrl).toBe('string');
      expect(result.paymentIntentId === null || typeof result.paymentIntentId === 'string').toBe(true);
    }
  });

  // Design intent: test-mode keys only outside production, separate live and
  // test keys per environment. Enforced rather than left to operator care,
  // because the failure is silent in both directions: a live key in a rehearsal
  // charges real cards, and a test key in production collects nothing while
  // every dashboard reads healthy.
  it('refuses a live key outside production, including the restricted-key form', async () => {
    const { assertKeyMatchesEnvironment } = await import('../../src/adapters/paymentAdapter');
    for (const env of ['staging', 'development', undefined] as const) {
      expect(() => assertKeyMatchesEnvironment('sk_live_abc123', env)).toThrow(/live-mode/i);
      expect(() => assertKeyMatchesEnvironment('rk_live_abc123', env)).toThrow(/live-mode/i);
    }
  });

  it('refuses a test key in production, where it would silently collect no money', async () => {
    const { assertKeyMatchesEnvironment } = await import('../../src/adapters/paymentAdapter');
    expect(() => assertKeyMatchesEnvironment('sk_test_abc123', 'production')).toThrow(/test-mode/i);
    expect(() => assertKeyMatchesEnvironment('rk_test_abc123', 'production')).toThrow(/test-mode/i);
  });

  it('accepts each key in the environment it belongs to', () => {
    return import('../../src/adapters/paymentAdapter').then(({ assertKeyMatchesEnvironment }) => {
      expect(() => assertKeyMatchesEnvironment('sk_test_abc123', 'staging')).not.toThrow();
      expect(() => assertKeyMatchesEnvironment('sk_test_abc123', 'development')).not.toThrow();
      expect(() => assertKeyMatchesEnvironment('sk_live_abc123', 'production')).not.toThrow();
      expect(() => assertKeyMatchesEnvironment('rk_live_abc123', 'production')).not.toThrow();
    });
  });

  // Pre-cutover production runs its Stripe test-mode exercise before real
  // members arrive, so a test key is tolerated in production exactly while
  // the caller proves the production-live marker reads pre-live. The default
  // is the strict refusal, so a caller that skips the proof fails closed.
  it('accepts a test key in production only with an explicit pre-live proof', async () => {
    const { assertKeyMatchesEnvironment } = await import('../../src/adapters/paymentAdapter');
    expect(() => assertKeyMatchesEnvironment('sk_test_abc123', 'production', true)).not.toThrow();
    expect(() => assertKeyMatchesEnvironment('rk_test_abc123', 'production', true)).not.toThrow();
    expect(() => assertKeyMatchesEnvironment('sk_test_abc123', 'production', false)).toThrow(/test-mode/i);
    expect(() => assertKeyMatchesEnvironment('sk_test_abc123', 'production')).toThrow(/test-mode/i);
  });

  it('the pre-live proof never widens the other rules', async () => {
    const { assertKeyMatchesEnvironment } = await import('../../src/adapters/paymentAdapter');
    expect(() => assertKeyMatchesEnvironment('sk_live_abc123', 'production', true)).not.toThrow();
    expect(() => assertKeyMatchesEnvironment('sk_live_abc123', 'staging', true)).toThrow(/live-mode/i);
    expect(() => assertKeyMatchesEnvironment('sk_live_abc123', 'development', true)).toThrow(/live-mode/i);
  });

  it('verification accepts either secret while a rotation is in flight, and rejects anything else', async () => {
    // Stripe signs every delivery with both the old and the new secret for the
    // length of a secret roll. Accepting only one means a rotation fails every
    // delivery until the deploy lands, which is an outage rather than a routine
    // credential change.
    const { verifyStripeWebhook, signStripeWebhook } = await import('../../src/adapters/stripeWebhook');
    const { WebhookSignatureError } = await import('../../src/adapters/stripeWebhook');
    const current = 'whsec_stub_current_00000000000000000';
    const previous = 'whsec_stub_previous_0000000000000000';
    const body = JSON.stringify({ id: 'evt_roll', type: 'ping', created: 1700000000, data: { object: {} } });

    expect(
      verifyStripeWebhook(body, signStripeWebhook(body, current), current, previous).id,
    ).toBe('evt_roll');
    expect(
      verifyStripeWebhook(body, signStripeWebhook(body, previous), current, previous).id,
    ).toBe('evt_roll');

    // A third secret is still refused, so the overlap widens the window, not the trust.
    expect(() =>
      verifyStripeWebhook(body, signStripeWebhook(body, 'whsec_stub_other_000000000000000000'), current, previous),
    ).toThrow(WebhookSignatureError);

    // And with no rotation in progress, only the current secret is accepted.
    expect(() =>
      verifyStripeWebhook(body, signStripeWebhook(body, previous), current),
    ).toThrow(WebhookSignatureError);
  });

  // Reconciliation and the webhook mode check decide by the key's mode. The
  // live adapter loads its key lazily, so a resolve that reported without
  // loading would answer 'unknown' on a worker's first run and every row would
  // be compared regardless of mode.
  it('resolveCredentialMode loads the key on the live side and reports the same modes as the stub', async () => {
    const { adapter: live, factoryCalls } = makeLive();
    expect(live.loadedCredentialMode()).toBe('unknown');
    expect(await live.resolveCredentialMode()).toBe('test');
    expect(factoryCalls()).toBe(1);
    expect(live.loadedCredentialMode()).toBe('test');

    const stub = createStubPaymentAdapter();
    expect(await stub.resolveCredentialMode()).toBe(stub.loadedCredentialMode());
    stub.setLoadedCredentialModeForTests('live');
    expect(await stub.resolveCredentialMode()).toBe('live');
  });

  // The test-mode client expires and re-reads the key. If that read fails, a
  // mode reported as unknown would let a webhook of the other mode through the
  // mismatch check at exactly the moment a key swap is half-applied, so the
  // last key held keeps deciding until a new one is built.
  it('live keeps reporting the last key mode when a refresh after expiry fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { client } = makeFakeStripe();
      const backing = createStubSecretsAdapter();
      backing.setSecret('stripe_secret_key', 'sk_test_parity_fake');
      let failReads = false;
      const live = createLivePaymentAdapter({
        secrets: {
          get: (k: string) => backing.get(k),
          getRequired: (k: string) => {
            if (failReads) return Promise.reject(new Error('parameter store unavailable'));
            return backing.getRequired(k);
          },
          getAbsolute: (n: string) => backing.getAbsolute(n),
          deleteAbsolute: (n: string) => backing.deleteAbsolute(n),
          invalidate: (k: string) => backing.invalidate(k),
        },
        stripeFactory: () => client,
      });
      expect(await live.resolveCredentialMode()).toBe('test');

      vi.setSystemTime(Date.now() + 61_000);
      failReads = true;
      await expect(live.resolveCredentialMode()).rejects.toThrow(/parameter store unavailable/);
      expect(live.loadedCredentialMode()).toBe('test');
    } finally {
      vi.useRealTimers();
    }
  });

  it('both return the same ledger-summary shapes from the reconciliation reads', async () => {
    const stub = createStubPaymentAdapter();
    const { adapter: live } = makeLive();

    // The stub's ledgers are seeded before comparing. Without this the stub half
    // of every loop below iterates an empty array, so only `Array.isArray` is
    // ever asserted about it and the test's own name is half untrue: a stub
    // returning wrongly-shaped summaries would pass. An empty collection
    // satisfies any assertion about its elements, which is the quietest way for
    // a test to assert nothing.
    stub.setLedgerPaymentIntent({
      id: 'pi_stub_parity', amountCents: 2500, currency: 'USD', status: 'succeeded',
      createdAt: '2023-11-15T12:00:00.000Z', platformPaymentId: 'pay_stub_parity',
    });
    stub.setLedgerSubscription({
      id: 'sub_stub_parity', customerId: 'cus_stub_parity', status: 'active',
      amountCents: 2500, currency: 'USD', createdAt: '2023-11-15T12:00:00.000Z',
    });
    stub.setLedgerInvoice({
      id: 'in_stub_parity', subscriptionId: 'sub_stub_parity', amountPaidCents: 2500,
      currency: 'USD', status: 'paid', createdAt: '2023-11-15T12:00:00.000Z',
    });

    for (const intents of [
      await stub.listPaymentIntents(LEDGER_WINDOW),
      await live.listPaymentIntents(LEDGER_WINDOW),
    ]) {
      // Proves the loop body below actually runs for both sides, which is the
      // guard against this test quietly becoming vacuous again.
      expect(intents.length).toBeGreaterThan(0);
      intents.forEach((i) => {
        expect(typeof i.id).toBe('string');
        expect(Number.isInteger(i.amountCents)).toBe(true);
        expect(i.currency).toBe(i.currency.toUpperCase());
        expect(typeof i.status).toBe('string');
        expect(i.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      });
    }

    for (const subs of [await stub.listSubscriptions(), await live.listSubscriptions()]) {
      expect(subs.length).toBeGreaterThan(0);
      subs.forEach((s) => {
        expect(typeof s.id).toBe('string');
        expect(typeof s.status).toBe('string');
        expect(s.customerId === null || typeof s.customerId === 'string').toBe(true);
        expect(s.amountCents === null || Number.isInteger(s.amountCents)).toBe(true);
        // When the provider created it, so the comparison can leave a
        // subscription minutes old for a later run on either implementation.
        expect(s.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      });
    }

    for (const invoices of [
      await stub.listInvoices(LEDGER_WINDOW),
      await live.listInvoices(LEDGER_WINDOW),
    ]) {
      expect(invoices.length).toBeGreaterThan(0);
      invoices.forEach((inv) => {
        expect(typeof inv.id).toBe('string');
        expect(Number.isInteger(inv.amountPaidCents)).toBe(true);
        expect(inv.currency).toBe(inv.currency.toUpperCase());
        expect(inv.subscriptionId === null || typeof inv.subscriptionId === 'string').toBe(true);
      });
    }
  });

  it('live listPaymentIntents drains every page, because a partial read would report a whole ledger as missing', async () => {
    const { adapter, captured } = makeLive();
    const intents = await adapter.listPaymentIntents(LEDGER_WINDOW);
    expect(intents.map((i) => i.id)).toEqual(['pi_a', 'pi_b']);
    const intentCalls = captured.listCalls.filter((c) => c.endpoint === 'paymentIntents');
    expect(intentCalls).toHaveLength(2);
    expect(intentCalls[1].params.starting_after).toBe('pi_a');
  });

  it('live listInvoices reports the subscription each invoice belongs to', async () => {
    // A renewal invoice that reconciles with no subscription looks like an
    // orphan charge to the nightly pass, so the linkage is the whole point of
    // reading invoices at all.
    const { adapter } = makeLive();
    const invoices = await adapter.listInvoices(LEDGER_WINDOW);
    expect(invoices).toHaveLength(1);
    expect(invoices[0].id).toBe('in_a');
    expect(invoices[0].subscriptionId).toBe('sub_a');
  });

  it('live ledger reads bound the window in provider epoch seconds', async () => {
    const { adapter, captured } = makeLive();
    await adapter.listInvoices(LEDGER_WINDOW);
    const call = captured.listCalls.find((c) => c.endpoint === 'invoices')!;
    expect(call.params.created).toEqual({
      gte: Math.floor(Date.parse(LEDGER_WINDOW.createdAfter) / 1000),
      lt: Math.floor(Date.parse(LEDGER_WINDOW.createdBefore) / 1000),
    });
  });

  it('live listSubscriptions sends no window, because current subscription state is not time-bounded', async () => {
    const { adapter, captured } = makeLive();
    await adapter.listSubscriptions();
    const call = captured.listCalls.find((c) => c.endpoint === 'subscriptions')!;
    expect(call.params.created).toBeUndefined();
  });

  // Defect caught: the provider lists only subscriptions that have not ended
  // unless asked for all of them, so a canceled subscription never reached the
  // comparison. Its customer then dropped out of the set the intent pass reads,
  // and the one missed final renewal was reported twice.
  it('live listSubscriptions asks for every status, canceled ones included', async () => {
    const { adapter, captured } = makeLive();
    await adapter.listSubscriptions();
    const call = captured.listCalls.find((c) => c.endpoint === 'subscriptions')!;
    expect(call.params.status).toBe('all');
  });

  it('live listSubscriptions reports when the provider created each one', async () => {
    const { adapter } = makeLive();
    const subs = await adapter.listSubscriptions();
    expect(subs.map((s) => s.createdAt)).toEqual([new Date(1700000300 * 1000).toISOString()]);
  });

  // Defect caught: a subscription on a test clock, which the provider's
  // unfiltered list leaves out, is reported missing at the provider every
  // night, or the stub lists it where the provider would not, so the gap the
  // read-back closes is never exercised below production.
  it('both implementations find a test-clock subscription by id that their list leaves out, and answer null for one the provider does not hold', async () => {
    const stub = createStubPaymentAdapter();
    stub.setLedgerSubscription(
      { id: 'sub_clock', customerId: 'cus_clock', status: 'past_due', amountCents: 1500, currency: 'EUR',
        createdAt: new Date(1700000400 * 1000).toISOString() },
      { onTestClock: true },
    );
    const { adapter: live, captured } = makeLive();

    const expected = {
      id: 'sub_clock', customerId: 'cus_clock', status: 'past_due', amountCents: 1500, currency: 'EUR',
      createdAt: new Date(1700000400 * 1000).toISOString(),
    };
    for (const [name, adapter] of [['stub', stub], ['live', live]] as const) {
      expect((await adapter.listSubscriptions()).map((s) => s.id), name).not.toContain('sub_clock');
      expect(await adapter.retrieveSubscription('sub_clock'), name).toEqual(expected);
      expect(await adapter.retrieveSubscription('sub_missing_1'), name).toBeNull();
    }
    expect(captured.retrievedSubscriptions).toEqual(['sub_clock', 'sub_missing_1']);

    // Attaching it to no clock puts it back in the stub's list, as a
    // subscription created without one is listed at the provider.
    stub.setLedgerSubscription({
      id: 'sub_clock', customerId: 'cus_clock', status: 'past_due', amountCents: 1500, currency: 'EUR',
    });
    expect((await stub.listSubscriptions()).map((s) => s.id)).toContain('sub_clock');
  });

  // Defect caught: a provider outage during the read-back is answered as "no
  // such subscription", so the nightly pass reports a live donation missing at
  // the provider, or as found, so a genuinely missing one goes unreported.
  it('live retrieveSubscription passes any refusal but "no such subscription" through, and the stub can fail on demand', async () => {
    const { client } = makeFakeStripe();
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    const outage = new Stripe.errors.StripeAPIError({ message: 'An unknown error occurred', type: 'api_error' });
    const codedOther = new Stripe.errors.StripeInvalidRequestError({
      message: 'Invalid id', code: 'parameter_invalid_empty', type: 'invalid_request_error',
    });
    for (const refusal of [outage, codedOther]) {
      const live = createLivePaymentAdapter({
        secrets,
        stripeFactory: () => ({
          ...client,
          subscriptions: { ...client.subscriptions, async retrieve() { throw refusal; } },
        }),
      });
      await expect(live.retrieveSubscription('sub_x'), refusal.message).rejects.toBe(refusal);
    }

    const stub = createStubPaymentAdapter();
    stub.setLedgerSubscription({
      id: 'sub_y', customerId: 'cus_y', status: 'active', amountCents: 2500, currency: 'USD',
    });
    const unreachable = new Error('provider unreachable');
    stub.failNextSubscriptionRetrieve(unreachable);
    await expect(stub.retrieveSubscription('sub_y')).rejects.toBe(unreachable);
    // One failure only: the next read answers from the ledger again.
    expect((await stub.retrieveSubscription('sub_y'))?.id).toBe('sub_y');
  });

  // A cancel asked of a subscription that has already ended, or that the
  // provider no longer holds, is not a failure of the cancel: the subscription
  // is ended either way. Both implementations name that case with one typed
  // error so the caller can treat it as already done rather than as an outage.
  it('both implementations raise the already-ended error for a subscription that has already ended', async () => {
    const stub = createStubPaymentAdapter();
    stub.setLedgerSubscription({
      id: 'sub_stub_ended', customerId: 'cus_e', status: 'canceled', amountCents: 2500, currency: 'USD',
    });
    await expect(stub.cancelSubscriptionAtPeriodEnd('sub_stub_ended'))
      .rejects.toBeInstanceOf(SubscriptionAlreadyEndedError);
    // One still running, and one the simulation never held, cancel quietly.
    stub.setLedgerSubscription({
      id: 'sub_stub_running', customerId: 'cus_r', status: 'active', amountCents: 2500, currency: 'USD',
    });
    await expect(stub.cancelSubscriptionAtPeriodEnd('sub_stub_running')).resolves.toBeUndefined();
    await expect(stub.cancelSubscriptionAtPeriodEnd('sub_stub_unknown')).resolves.toBeUndefined();

    // The provider's refusal of an update to a canceled subscription carries no
    // code and wording it does not publish, so the adapter reads the
    // subscription back and its status decides; the refusal here is codeless
    // and its message is deliberately not the provider's.
    for (const [refusal, readBackStatus] of [
      [new Stripe.errors.StripeInvalidRequestError({
        message: 'No such subscription: sub_gone', code: 'resource_missing', type: 'invalid_request_error',
      }), 'active'],
      [new Stripe.errors.StripeInvalidRequestError({
        message: 'refused', type: 'invalid_request_error',
      }), 'canceled'],
    ] as const) {
      const { client } = makeFakeStripe();
      const secrets = createStubSecretsAdapter();
      secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
      const live = createLivePaymentAdapter({
        secrets,
        stripeFactory: () => ({
          ...client,
          subscriptions: {
            ...client.subscriptions,
            async update() { throw refusal; },
            async retrieve() { return { id: 'sub_gone', status: readBackStatus, created: 1700000300 }; },
          },
        }),
      });
      const err = await live.cancelSubscriptionAtPeriodEnd('sub_gone').catch((e: unknown) => e);
      expect(err, refusal.message).toBeInstanceOf(SubscriptionAlreadyEndedError);
      expect((err as InstanceType<typeof SubscriptionAlreadyEndedError>).stripeSubscriptionId).toBe('sub_gone');
    }
  });

  it('live cancelSubscriptionAtPeriodEnd passes any other refusal through unchanged', async () => {
    const { client } = makeFakeStripe();
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    const other = new Stripe.errors.StripeInvalidRequestError({
      message: 'Invalid cancel_at_period_end', code: 'parameter_invalid_empty', type: 'invalid_request_error',
    });
    const live = createLivePaymentAdapter({
      secrets,
      stripeFactory: () => ({
        ...client,
        subscriptions: { ...client.subscriptions, async update() { throw other; } },
      }),
    });
    await expect(live.cancelSubscriptionAtPeriodEnd('sub_x')).rejects.toBe(other);

    // A codeless refusal for a subscription that is still running is not
    // "already ended": the member must see the failure, not a false notice.
    const codeless = new Stripe.errors.StripeInvalidRequestError({
      message: 'A canceled subscription can only update its cancellation_details and metadata.',
      type: 'invalid_request_error',
    });
    const running = createLivePaymentAdapter({
      secrets,
      stripeFactory: () => ({
        ...client,
        subscriptions: { ...client.subscriptions, async update() { throw codeless; } },
      }),
    });
    await expect(running.cancelSubscriptionAtPeriodEnd('sub_running')).rejects.toBe(codeless);

    // A read-back that itself fails must not replace the provider's refusal
    // with an unrelated error, or the member and the logs lose the real cause.
    const unreadable = createLivePaymentAdapter({
      secrets,
      stripeFactory: () => ({
        ...client,
        subscriptions: {
          ...client.subscriptions,
          async update() { throw codeless; },
          async retrieve() { throw new Error('read-back unavailable'); },
        },
      }),
    });
    await expect(unreadable.cancelSubscriptionAtPeriodEnd('sub_unreadable')).rejects.toBe(codeless);
  });

  // Defect caught: a gift that must end at once is only scheduled to end, so
  // the provider goes on retrying the card; or one that has already ended, or
  // a real refusal, is reported to the member as the other.
  it('both implementations end a subscription at once, and name one that has already ended', async () => {
    const stub = createStubPaymentAdapter();
    stub.setLedgerSubscription({
      id: 'sub_stub_overdue', customerId: 'cus_o', status: 'past_due', amountCents: 2500, currency: 'USD',
    });
    await expect(stub.cancelSubscriptionNow('sub_stub_overdue')).resolves.toBeUndefined();
    expect((await stub.retrieveSubscription('sub_stub_overdue'))?.status).toBe('canceled');
    await expect(stub.cancelSubscriptionNow('sub_stub_overdue'))
      .rejects.toBeInstanceOf(SubscriptionAlreadyEndedError);
    await expect(stub.cancelSubscriptionNow('sub_stub_unknown')).resolves.toBeUndefined();

    const { adapter: live, captured } = makeLive();
    await expect(live.cancelSubscriptionNow('sub_live_overdue')).resolves.toBeUndefined();
    expect(captured.subscriptionCancels).toEqual(['sub_live_overdue']);
    expect(captured.subscriptionUpdates).toEqual([]);

    const liveRefusing = (refusal: Error, readBackStatus: string) => {
      const { client } = makeFakeStripe();
      const secrets = createStubSecretsAdapter();
      secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
      return createLivePaymentAdapter({
        secrets,
        stripeFactory: () => ({
          ...client,
          subscriptions: {
            ...client.subscriptions,
            async cancel() { throw refusal; },
            async retrieve(id: string) { return { id, status: readBackStatus, created: 1700000300 }; },
          },
        }),
      });
    };
    const missing = new Stripe.errors.StripeInvalidRequestError({
      message: 'No such subscription: sub_gone', code: 'resource_missing', type: 'invalid_request_error',
    });
    const codeless = new Stripe.errors.StripeInvalidRequestError({ message: 'refused', type: 'invalid_request_error' });
    await expect(liveRefusing(missing, 'active').cancelSubscriptionNow('sub_gone'))
      .rejects.toBeInstanceOf(SubscriptionAlreadyEndedError);
    await expect(liveRefusing(codeless, 'canceled').cancelSubscriptionNow('sub_gone'))
      .rejects.toBeInstanceOf(SubscriptionAlreadyEndedError);
    await expect(liveRefusing(codeless, 'past_due').cancelSubscriptionNow('sub_running')).rejects.toBe(codeless);
  });

  // Defect caught: an erasure replay after a backup restore asks the provider to
  // delete a customer it already deleted, the provider's not-found answer is
  // taken as a failure, and the restored site stays down; or the stub answers
  // differently from the provider, so the replay path is never exercised.
  it('both implementations delete a customer, and answer already_gone for one the provider no longer holds', async () => {
    const stub = createStubPaymentAdapter();
    expect(await stub.deleteCustomer('cus_stub_1')).toEqual({ status: 'deleted' });
    expect(stub.isCustomerDeleted('cus_stub_1')).toBe(true);
    expect(await stub.deleteCustomer('cus_stub_1')).toEqual({ status: 'already_gone' });

    const { client, captured } = makeFakeStripe();
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    const live = createLivePaymentAdapter({ secrets, stripeFactory: () => client });
    expect(await live.deleteCustomer('cus_live_1')).toEqual({ status: 'deleted' });
    expect(captured.deletedCustomers).toEqual(['cus_live_1']);

    const missing = new Stripe.errors.StripeInvalidRequestError({
      message: 'No such customer: cus_gone', code: 'resource_missing', type: 'invalid_request_error',
    });
    const gone = createLivePaymentAdapter({
      secrets,
      stripeFactory: () => ({ ...client, customers: { async del() { throw missing; } } }),
    });
    expect(await gone.deleteCustomer('cus_gone')).toEqual({ status: 'already_gone' });
  });

  // Defect caught: an outage at the provider is read as "already deleted", the
  // purge records the customer gone, and their card details stay at the provider.
  it('live deleteCustomer passes any other refusal through, and the stub can fail on demand', async () => {
    const { client } = makeFakeStripe();
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    const other = new Stripe.errors.StripeAPIError({ message: 'An unknown error occurred', type: 'api_error' });
    const live = createLivePaymentAdapter({
      secrets,
      stripeFactory: () => ({ ...client, customers: { async del() { throw other; } } }),
    });
    await expect(live.deleteCustomer('cus_x')).rejects.toBe(other);

    const stub = createStubPaymentAdapter();
    const outage = new Error('provider unreachable');
    stub.failNextCustomerDelete(outage);
    await expect(stub.deleteCustomer('cus_y')).rejects.toBe(outage);
    expect(stub.isCustomerDeleted('cus_y')).toBe(false);
    expect(await stub.deleteCustomer('cus_y')).toEqual({ status: 'deleted' });
  });

  it('sends an idempotency key on both create calls, so a retry cannot mint a duplicate', async () => {
    // A retried create without a key opens a second checkout session, or worse a
    // second subscription, and the member ends up donating twice.
    const { adapter, captured } = makeLive();
    await adapter.createCheckoutSession(ONE_TIME_OPTS);
    await adapter.createSubscriptionCheckoutSession({
      memberId: 'm-parity-1',
      paymentId: 'rds-parity-1',
      amountCents: 2500,
      currency: 'USD',
      comment: null,
      successUrl: 'https://footbag.org/payments/success',
      cancelUrl: 'https://footbag.org/payments/cancel',
    });

    expect(captured.sessionOptions).toHaveLength(2);
    captured.sessionOptions.forEach((o) => {
      expect(typeof o?.idempotencyKey).toBe('string');
      expect(o!.idempotencyKey!.length).toBeGreaterThan(0);
    });
    // Derived from the platform-side id, which is stable across a retry of the
    // same logical operation and distinct between the two flows.
    expect(captured.sessionOptions[0]!.idempotencyKey).toContain('pay-parity-1');
    expect(captured.sessionOptions[1]!.idempotencyKey).toContain('rds-parity-1');
    expect(captured.sessionOptions[0]!.idempotencyKey)
      .not.toBe(captured.sessionOptions[1]!.idempotencyKey);
  });

  it('reuses the member existing Stripe customer for a repeat recurring donation', async () => {
    // Checkout mints a fresh Customer whenever none is passed, which would split
    // a repeat donor's payment history across duplicate customer records.
    const { adapter, captured } = makeLive();
    await adapter.createSubscriptionCheckoutSession({
      memberId: 'm-parity-1',
      paymentId: 'rds-parity-2',
      amountCents: 2500,
      currency: 'USD',
      comment: null,
      stripeCustomerId: 'cus_existing_donor',
      successUrl: 'https://footbag.org/payments/success',
      cancelUrl: 'https://footbag.org/payments/cancel',
    });
    expect(captured.sessions[0].customer).toBe('cus_existing_donor');
  });

  it('omits the customer for a first-time donor, letting the provider create one', async () => {
    const { adapter, captured } = makeLive();
    await adapter.createSubscriptionCheckoutSession({
      memberId: 'm-parity-1',
      paymentId: 'rds-parity-3',
      amountCents: 2500,
      currency: 'USD',
      comment: null,
      stripeCustomerId: null,
      successUrl: 'https://footbag.org/payments/success',
      cancelUrl: 'https://footbag.org/payments/cancel',
    });
    expect(captured.sessions[0].customer).toBeUndefined();
  });

  it('live createCheckoutSession sends payment mode, amount, lowercased currency, and the absolute URLs', async () => {
    const { adapter, captured } = makeLive();
    await adapter.createCheckoutSession(ONE_TIME_OPTS);
    const params = captured.sessions[0];
    expect(params.mode).toBe('payment');
    expect(params.client_reference_id).toBe('pay-parity-1');
    expect(params.line_items).toHaveLength(1);
    expect(params.line_items[0].quantity).toBe(1);
    expect(params.line_items[0].price_data.unit_amount).toBe(2500);
    expect(params.line_items[0].price_data.currency).toBe('usd');
    expect(params.line_items[0].price_data.product_data.name).toBe('IFPA Membership (Tier 1)');
    expect(params.success_url).toBe(ONE_TIME_OPTS.successUrl);
    expect(params.cancel_url).toBe(ONE_TIME_OPTS.cancelUrl);
  });

  // Same reasoning as the recurring path: a one-time checkout that mints a new
  // Customer every time splits a repeat payer's provider-side history across
  // duplicates, which is what an administrator reads when a donor asks about a
  // past payment.
  it('reuses the member existing Stripe customer for a one-time checkout', async () => {
    const { adapter, captured } = makeLive();
    await adapter.createCheckoutSession({ ...ONE_TIME_OPTS, stripeCustomerId: 'cus_existing_payer' });
    expect(captured.sessions[0].customer).toBe('cus_existing_payer');
  });

  it('omits the customer on a one-time checkout for a member who has none', async () => {
    const { adapter, captured } = makeLive();
    await adapter.createCheckoutSession({ ...ONE_TIME_OPTS, stripeCustomerId: null });
    expect(captured.sessions[0].customer).toBeUndefined();
  });

  it('stub records the customer a one-time checkout was given', async () => {
    const stub = createStubPaymentAdapter();
    const withCustomer = await stub.createCheckoutSession({
      ...ONE_TIME_OPTS,
      stripeCustomerId: 'cus_existing_payer',
    });
    expect(stub.sessions.get(withCustomer.sessionId)?.stripeCustomerId).toBe('cus_existing_payer');

    const without = await stub.createCheckoutSession({ ...ONE_TIME_OPTS, paymentId: 'pay-parity-9' });
    expect(stub.sessions.get(without.sessionId)?.stripeCustomerId).toBeNull();
  });

  // Defect caught: a buyer whose card is declined finds the simulated checkout
  // closed, where the provider keeps it open to try another card.
  it('stub keeps a one-time checkout open after a decline, and closes a declined recurring one', async () => {
    const stub = createStubPaymentAdapter();
    const oneTime = await stub.createCheckoutSession(ONE_TIME_OPTS);
    const recurring = await stub.createSubscriptionCheckoutSession({
      memberId: 'm-parity-1', paymentId: 'rds-parity-6', amountCents: 2500, currency: 'USD', comment: null,
      successUrl: 'https://footbag.org/payments/success', cancelUrl: 'https://footbag.org/payments/cancel',
    });
    for (const { sessionId } of [oneTime, recurring]) {
      stub.overrideSessionOutcome(sessionId, 'failure');
      stub.buildSignedStubWebhookEvent(sessionId);
    }
    expect(await stub.openCheckoutUrl(oneTime.sessionId)).toBe(oneTime.redirectUrl);
    expect(await stub.openCheckoutUrl(recurring.sessionId)).toBeNull();
  });

  // Defect caught: below production a repeat donor gets a second customer
  // record on every yearly gift, so customer reuse is never exercised there.
  it('stub reuses the customer a recurring checkout was given, and makes one when there is none', async () => {
    const stub = createStubPaymentAdapter();
    const opts = {
      memberId: 'm-parity-1', paymentId: 'rds-parity-4', amountCents: 2500, currency: 'USD', comment: null,
      successUrl: 'https://footbag.org/payments/success', cancelUrl: 'https://footbag.org/payments/cancel',
    };
    const given = await stub.createSubscriptionCheckoutSession({ ...opts, stripeCustomerId: 'cus_existing_donor' });
    expect(stub.sessions.get(given.sessionId)?.stripeCustomerId).toBe('cus_existing_donor');

    const fresh = await stub.createSubscriptionCheckoutSession({ ...opts, paymentId: 'rds-parity-5', stripeCustomerId: null });
    expect(stub.sessions.get(fresh.sessionId)?.stripeCustomerId).toMatch(/^cus_stub_/);
  });

  it('live createCheckoutSession stamps paymentId/memberId into session AND payment_intent metadata', async () => {
    const { adapter, captured } = makeLive();
    await adapter.createCheckoutSession(ONE_TIME_OPTS);
    const params = captured.sessions[0];
    expect(params.metadata.paymentId).toBe('pay-parity-1');
    expect(params.metadata.memberId).toBe('m-parity-1');
    expect(params.metadata.tier).toBe('tier1');
    expect(params.payment_intent_data?.metadata.paymentId).toBe('pay-parity-1');
    expect(params.payment_intent_data?.metadata.memberId).toBe('m-parity-1');
  });

  // Stripe rejects an over-long product name or metadata value outright, and a
  // donation note is member-supplied free text that reaches both. Capping at the
  // adapter boundary is what keeps a long note from failing the checkout.
  it('caps the one-time product name, leaving a short one untouched', async () => {
    const { adapter, captured } = makeLive();
    await adapter.createCheckoutSession({ ...ONE_TIME_OPTS, descriptor: 'D'.repeat(300) });
    expect(captured.sessions[0].line_items[0].price_data.product_data.name).toHaveLength(250);

    await adapter.createCheckoutSession(ONE_TIME_OPTS);
    expect(captured.sessions[1].line_items[0].price_data.product_data.name)
      .toBe('IFPA Membership (Tier 1)');
  });

  it('caps a metadata value by bytes without splitting a character, live and stub alike', async () => {
    // 200 three-byte characters is 600 bytes: well inside any character-based
    // reading of the limit and well outside the byte-based one Stripe applies.
    const comment = 'ま'.repeat(200);
    const opts = {
      memberId: 'm-parity-1',
      paymentId: 'rds-parity-trunc',
      amountCents: 2500,
      currency: 'USD',
      comment,
      successUrl: 'https://footbag.org/payments/success',
      cancelUrl: 'https://footbag.org/payments/cancel',
    };
    const { adapter, captured } = makeLive();
    await adapter.createSubscriptionCheckoutSession(opts);
    const stub = createStubPaymentAdapter();
    const stubResult = await stub.createSubscriptionCheckoutSession(opts);

    const liveComment = captured.sessions[0].metadata.comment;
    const stubComment = stub.sessions.get(stubResult.sessionId)!.metadata.comment;
    expect(liveComment).toBe(stubComment);
    expect(Buffer.byteLength(liveComment, 'utf8')).toBeLessThanOrEqual(500);
    expect(liveComment).not.toContain('�');
    // Every kept character is whole, so the text is still a prefix of the note.
    expect(comment.startsWith(liveComment)).toBe(true);
    // The mirrored copy the provider puts on the Subscription is the same object.
    expect(captured.sessions[0].subscription_data?.metadata).toEqual(captured.sessions[0].metadata);
  });

  it('leaves a short ASCII metadata value byte-identical', async () => {
    const { adapter, captured } = makeLive();
    await adapter.createSubscriptionCheckoutSession({
      memberId: 'm-parity-1',
      paymentId: 'rds-parity-short',
      amountCents: 2500,
      currency: 'USD',
      comment: 'For the Hall of Fame fund',
      successUrl: 'https://footbag.org/payments/success',
      cancelUrl: 'https://footbag.org/payments/cancel',
    });
    expect(captured.sessions[0].metadata.comment).toBe('For the Hall of Fame fund');
  });

  it('live createCheckoutSession tolerates a deferred PaymentIntent (null) and unwraps object form', async () => {
    const { adapter: nullIntent } = makeLive({ payment_intent: null });
    expect((await nullIntent.createCheckoutSession(ONE_TIME_OPTS)).paymentIntentId).toBeNull();

    const { adapter: objIntent } = makeLive({ payment_intent: { id: 'pi_obj_9' } });
    expect((await objIntent.createCheckoutSession(ONE_TIME_OPTS)).paymentIntentId).toBe('pi_obj_9');
  });

  it('live createCheckoutSession rejects a session without a redirect URL', async () => {
    const { adapter } = makeLive({ url: null });
    await expect(adapter.createCheckoutSession(ONE_TIME_OPTS)).rejects.toThrow(/no redirect URL/);
  });

  it('live subscription checkout sends subscription mode with yearly recurring price and metadata mirror', async () => {
    const { adapter, captured } = makeLive();
    const result = await adapter.createSubscriptionCheckoutSession({
      memberId: 'm-parity-2',
      paymentId: 'pay-parity-2',
      amountCents: 5000,
      currency: 'USD',
      comment: 'HoF Fund',
      successUrl: 'https://footbag.org/payments/success?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://footbag.org/payments/cancel?session_id={CHECKOUT_SESSION_ID}',
    });
    const params = captured.sessions[0];
    expect(params.mode).toBe('subscription');
    expect(params.line_items[0].price_data.recurring).toEqual({ interval: 'year' });
    expect(params.subscription_data?.metadata.paymentId).toBe('pay-parity-2');
    expect(params.metadata.comment).toBe('HoF Fund');
    expect(result.paymentIntentId).toBeNull();
  });

  it('live cancelSubscriptionAtPeriodEnd updates the subscription with cancel_at_period_end=true', async () => {
    const { adapter, captured } = makeLive();
    await adapter.cancelSubscriptionAtPeriodEnd('sub_live_42');
    expect(captured.subscriptionUpdates).toEqual([
      { id: 'sub_live_42', params: { cancel_at_period_end: true } },
    ]);
  });

  it('live listRefunds maps the provider refund into the ledger summary shape', async () => {
    // Read because a refund marks nothing else: it never moves the payment
    // intent off succeeded, so without this list a refunded payment and an
    // unrefunded one are the same record to every other comparison.
    const { adapter } = makeLive();
    const refunds = await adapter.listRefunds({
      createdAfter: '2023-11-14T00:00:00.000Z',
      createdBefore: '2023-11-16T00:00:00.000Z',
    });
    expect(refunds).toEqual([
      {
        id: 're_a',
        paymentIntentId: 'pi_a',
        amountCents: 2500,
        currency: 'USD',
        status: 'succeeded',
        createdAt: new Date(1700000200 * 1000).toISOString(),
      },
    ]);
  });

  it('openCheckoutUrl returns the address of a checkout the buyer can still complete, and null once it is not', async () => {
    const { adapter: live, captured } = makeLive();
    expect(await live.openCheckoutUrl('cs_open_1')).toBe('https://checkout.stripe.example/cs_open_1');
    expect(await live.openCheckoutUrl('cs_expired_1')).toBeNull();
    expect(captured.retrievedSessions).toEqual(['cs_open_1', 'cs_expired_1']);

    // The stub answers with the same shape: an address for a session it opened,
    // null for one it never did.
    const stub = createStubPaymentAdapter();
    const opened = await stub.createCheckoutSession(ONE_TIME_OPTS);
    const stubUrl = await stub.openCheckoutUrl(opened.sessionId);
    expect(typeof stubUrl).toBe('string');
    expect(stubUrl).toBe(opened.redirectUrl);
    expect(await stub.openCheckoutUrl('cs_never_opened')).toBeNull();
  });

  // Defect caught: a provider that never answered is indistinguishable from one
  // that refused, so a repeated submit spends a second full time limit asking
  // it to close the same checkout.
  it('live openCheckoutUrl names a provider that did not answer, and passes a refusal through unchanged', async () => {
    const { client } = makeFakeStripe();
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    const liveThrowing = (err: Error) => createLivePaymentAdapter({
      secrets,
      stripeFactory: () => ({
        ...client,
        checkout: { ...client.checkout, sessions: { ...client.checkout.sessions, async retrieve() { throw err; } } },
      }),
    });
    const timeout = new Stripe.errors.StripeConnectionError({
      message: 'Request aborted due to timeout being reached (10000ms)', type: 'api_error',
    });
    await expect(liveThrowing(timeout).openCheckoutUrl('cs_open_1'))
      .rejects.toBeInstanceOf(PaymentProviderUnreachableError);
    const refusal = new Stripe.errors.StripeAPIError({ message: 'An unknown error occurred', type: 'api_error' });
    await expect(liveThrowing(refusal).openCheckoutUrl('cs_open_1')).rejects.toBe(refusal);
  });

  // Defect caught: an outage at the provider while a checkout is being opened
  // reaches the buyer as a fault of the site; or a fault of the request is
  // dressed up as an outage and never looked into.
  it('live checkout creates name a provider that did not answer, and pass a refusal through unchanged', async () => {
    const { client } = makeFakeStripe();
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    const liveThrowing = (err: Error) => createLivePaymentAdapter({
      secrets,
      stripeFactory: () => ({
        ...client,
        checkout: { ...client.checkout, sessions: { ...client.checkout.sessions, async create() { throw err; } } },
      }),
    });
    const timeout = new Stripe.errors.StripeConnectionError({
      message: 'Request aborted due to timeout being reached (10000ms)', type: 'api_error',
    });
    const refusal = new Stripe.errors.StripeAPIError({ message: 'An unknown error occurred', type: 'api_error' });
    const creates: Array<[string, (a: ReturnType<typeof liveThrowing>) => Promise<unknown>]> = [
      ['one-time', (a) => a.createCheckoutSession(ONE_TIME_OPTS)],
      ['recurring', (a) => a.createSubscriptionCheckoutSession({ ...ONE_TIME_OPTS, comment: null })],
    ];
    for (const [name, create] of creates) {
      const unanswered = await create(liveThrowing(timeout)).catch((e: unknown) => e);
      expect(unanswered, name).toBeInstanceOf(PaymentProviderUnreachableError);
      expect((unanswered as Error).cause, name).toBe(timeout);
      await expect(create(liveThrowing(refusal)), name).rejects.toBe(refusal);
    }
  });

  // Defect caught: a donor cancelling a yearly gift during an outage at the
  // provider is shown a fault of the site instead of being told to try again.
  it('live subscription cancels name a provider that did not answer, and pass a refusal through unchanged', async () => {
    const { client } = makeFakeStripe();
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    const liveThrowing = (err: Error) => createLivePaymentAdapter({
      secrets,
      stripeFactory: () => ({
        ...client,
        subscriptions: {
          ...client.subscriptions, async update() { throw err; }, async cancel() { throw err; },
        },
      }),
    });
    const timeout = new Stripe.errors.StripeConnectionError({
      message: 'Request aborted due to timeout being reached (10000ms)', type: 'api_error',
    });
    const refusal = new Stripe.errors.StripeAPIError({ message: 'An unknown error occurred', type: 'api_error' });
    for (const cancel of ['cancelSubscriptionAtPeriodEnd', 'cancelSubscriptionNow'] as const) {
      const unanswered = await liveThrowing(timeout)[cancel]('sub_a').catch((e: unknown) => e);
      expect(unanswered, cancel).toBeInstanceOf(PaymentProviderUnreachableError);
      expect((unanswered as Error).cause, cancel).toBe(timeout);
      await expect(liveThrowing(refusal)[cancel]('sub_a'), cancel).rejects.toBe(refusal);
    }
  });

  // Defect caught: an abandoned checkout is reported closed while the provider
  // still holds it open, so a second session can be paid alongside it; or a
  // checkout the buyer paid for is expired and reported closed, so the payment
  // it settles can no longer be applied.
  it('closeCheckoutSession expires an open session, reports an expired one closed, and leaves a paid one', async () => {
    const { adapter: live, captured } = makeLive();
    expect(await live.closeCheckoutSession('cs_open_1')).toBe(true);
    expect(await live.closeCheckoutSession('cs_expired_1')).toBe(true);
    expect(await live.closeCheckoutSession('cs_paid_1')).toBe(false);
    // Open when read, paid by the time the expire landed: not closed.
    expect(await live.closeCheckoutSession('cs_race_1')).toBe(false);
    expect(captured.expiredSessions).toEqual(['cs_open_1', 'cs_race_1']);

    // The stub answers with the same shape: a session it opened closes, and
    // the address it served is gone afterwards; one it never opened does not.
    const stub = createStubPaymentAdapter();
    const opened = await stub.createCheckoutSession(ONE_TIME_OPTS);
    expect(await stub.closeCheckoutSession(opened.sessionId)).toBe(true);
    expect(await stub.openCheckoutUrl(opened.sessionId)).toBeNull();
    expect(await stub.closeCheckoutSession('cs_never_opened')).toBe(false);
  });

  it('both checkout modes pin the payment methods and ask for local currency, so neither rests on the provider dashboard', async () => {
    // Without the request for local currency the buyer can pay only in dollars
    // whenever the account setting is off, and nothing here would show it. A method that settles days after the buyer finishes the checkout has no
    // path through this platform: it fulfils on the payment intent's settlement
    // event, and such a payment would sit pending with reconciliation agreeing.
    const { adapter, captured } = makeLive();
    await adapter.createCheckoutSession(ONE_TIME_OPTS);
    await adapter.createSubscriptionCheckoutSession({
      memberId: 'm-parity-1',
      paymentId: 'pay-parity-9',
      amountCents: 2500,
      currency: 'USD',
      comment: null,
      successUrl: 'https://footbag.org/payments/success?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://footbag.org/payments/cancel?session_id={CHECKOUT_SESSION_ID}',
    });
    expect(captured.sessions.map((params) => params.mode)).toEqual(['payment', 'subscription']);
    for (const params of captured.sessions) {
      expect(params.payment_method_types).toEqual(['card']);
      expect(params.adaptive_pricing).toEqual({ enabled: true });
    }
  });

  it('bounds the checkout session lifetime, and keeps it stable across a retry under the same idempotency key', async () => {
    // The pending row a checkout holds is what blocks a member's next membership
    // purchase, so the session cannot be left to the provider's day-long
    // default. The expiry is anchored to the clock hour rather than the moment
    // of the call: it travels under an idempotency key, and the provider rejects
    // a reused key whose body changed, which a wall-clock expiry would do on
    // every retry.
    const { adapter, captured } = makeLive();
    await adapter.createCheckoutSession(ONE_TIME_OPTS);
    await adapter.createCheckoutSession(ONE_TIME_OPTS);
    const [first, second] = captured.sessions;
    expect(first.expires_at).toBe(second.expires_at);

    const nowSeconds = Math.floor(Date.now() / 1000);
    const lifetime = (first.expires_at ?? 0) - nowSeconds;
    // The provider's own bounds are 30 minutes to 24 hours; the bucketing puts
    // this between one and two hours.
    expect(lifetime).toBeGreaterThan(30 * 60);
    expect(lifetime).toBeLessThanOrEqual(2 * 60 * 60);
  });

  it('live adapter resolves the API key once and reuses the client', async () => {
    const live = makeLive();
    await live.adapter.createCheckoutSession(ONE_TIME_OPTS);
    await live.adapter.createCheckoutSession(ONE_TIME_OPTS);
    expect(live.factoryCalls()).toBe(1);
  });

  it('live adapter refuses a missing API key and names the script that stores it', async () => {
    const secrets = createStubSecretsAdapter();
    const adapter = createLivePaymentAdapter({
      secrets,
      stripeFactory: () => {
        throw new Error('factory must not be reached without a key');
      },
    });
    await expect(adapter.createCheckoutSession(ONE_TIME_OPTS)).rejects.toThrow(
      /Stripe API key not configured.*activate-payments\.sh/s,
    );
  });

  it('live adapter refuses the TODO bootstrap placeholder key', async () => {
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('stripe_secret_key', 'TODO-set-via-cli-after-apply');
    const adapter = createLivePaymentAdapter({
      secrets,
      stripeFactory: () => {
        throw new Error('factory must not be reached with the placeholder');
      },
    });
    await expect(adapter.createCheckoutSession(ONE_TIME_OPTS)).rejects.toThrow(
      /bootstrap placeholder/,
    );
  });

  // Both the API key and the client built from it are held for the life of the
  // process. When an operator rotates the key at Stripe, every later call
  // presents a dead credential until someone restarts the service; Stripe
  // saying "this key is not valid" is the one signal that the held value went
  // stale, so it has to reach back through the cache.
  function makeLiveRejectingOnce(error: Error) {
    const { client } = makeFakeStripe();
    const backing = createStubSecretsAdapter();
    backing.setSecret('stripe_secret_key', 'sk_test_parity_fake');
    let secretReads = 0;
    const invalidated: string[] = [];
    const secrets = {
      get: (k: string) => backing.get(k),
      getRequired: (k: string) => {
        secretReads += 1;
        return backing.getRequired(k);
      },
      getAbsolute: (n: string) => backing.getAbsolute(n),
      deleteAbsolute: (n: string) => backing.deleteAbsolute(n),
      invalidate: (k: string) => {
        invalidated.push(k);
        backing.invalidate(k);
      },
    };
    let thrown = false;
    const failingOnce: import('../../src/adapters/paymentAdapter').StripeClientLike = {
      ...client,
      checkout: {
        sessions: {
          async create(params, options) {
            if (!thrown) {
              thrown = true;
              throw error;
            }
            return client.checkout.sessions.create(params, options);
          },
          retrieve: (id) => client.checkout.sessions.retrieve(id),
          expire: (id) => client.checkout.sessions.expire(id),
        },
      },
    };
    let factoryCalls = 0;
    const adapter = createLivePaymentAdapter({
      secrets,
      stripeFactory: () => {
        factoryCalls += 1;
        return failingOnce;
      },
    });
    return {
      adapter,
      factoryCalls: () => factoryCalls,
      secretReads: () => secretReads,
      invalidated,
    };
  }

  it('live adapter rebuilds the client and re-reads the key after a Stripe authentication failure', async () => {
    const live = makeLiveRejectingOnce(
      new Stripe.errors.StripeAuthenticationError({ message: 'Invalid API Key provided' }),
    );

    // The call that met the dead key still fails; recovery is the next one.
    await expect(live.adapter.createCheckoutSession(ONE_TIME_OPTS)).rejects.toThrow(
      /Invalid API Key/,
    );
    expect(live.invalidated).toEqual(['stripe_secret_key']);

    const result = await live.adapter.createCheckoutSession(ONE_TIME_OPTS);
    expect(result.sessionId).toBe('cs_fake_123');
    expect(live.factoryCalls()).toBe(2);
    expect(live.secretReads()).toBe(2);
  });

  // A restricted key whose permissions were narrowed at the provider is
  // refused with a permission error rather than an authentication one. The
  // operator's remedy is the same, a replacement key in the parameter store,
  // and it takes effect only if the held key is let go.
  it('live adapter rebuilds the client and re-reads the key after a Stripe permission failure', async () => {
    const live = makeLiveRejectingOnce(
      new Stripe.errors.StripePermissionError({ message: 'The provided key does not have the required permissions' }),
    );

    await expect(live.adapter.createCheckoutSession(ONE_TIME_OPTS)).rejects.toThrow(
      /required permissions/,
    );
    expect(live.invalidated).toEqual(['stripe_secret_key']);

    const result = await live.adapter.createCheckoutSession(ONE_TIME_OPTS);
    expect(result.sessionId).toBe('cs_fake_123');
    expect(live.factoryCalls()).toBe(2);
    expect(live.secretReads()).toBe(2);
  });

  it('live adapter keeps its client and key after a failure that is not about authentication', async () => {
    const live = makeLiveRejectingOnce(
      new Stripe.errors.StripeInvalidRequestError({ message: 'No such price' }),
    );

    await expect(live.adapter.createCheckoutSession(ONE_TIME_OPTS)).rejects.toThrow(
      /No such price/,
    );
    expect(live.invalidated).toEqual([]);

    await live.adapter.createCheckoutSession(ONE_TIME_OPTS);
    expect(live.factoryCalls()).toBe(1);
    expect(live.secretReads()).toBe(1);
  });

  // The simulated provider must not invent metadata the real one never sends.
  // A key present only in the stub is a key a handler can come to depend on
  // while every test passes and production supplies nothing.
  it('stub events carry only the metadata the platform itself set', async () => {
    const stub = createStubPaymentAdapter();

    const oneTime = await stub.createCheckoutSession(ONE_TIME_OPTS);
    const completion = stub.buildSignedStubWebhookEvent(oneTime.sessionId);
    const completionMeta = (JSON.parse(completion.rawBody) as {
      data: { object: { metadata: Record<string, string> } };
    }).data.object.metadata;
    expect(completionMeta).toEqual({
      tier: 'tier1',
      paymentId: ONE_TIME_OPTS.paymentId,
    });

    const sub = await stub.createSubscriptionCheckoutSession({
      memberId: 'm-parity-1',
      paymentId: 'rds-parity-meta',
      amountCents: 2500,
      currency: 'USD',
      comment: 'For the fund',
      metadata: { subscriptionRecordId: 'rds-parity-meta', memberId: 'm-parity-1' },
      successUrl: 'https://footbag.org/payments/success',
      cancelUrl: 'https://footbag.org/payments/cancel',
    });
    const renewal = stub.buildSignedStubSubscriptionEvent(sub.sessionId, 'invoice_succeeded');
    const renewalObject = (JSON.parse(renewal.rawBody) as {
      data: {
        object: {
          metadata?: Record<string, string>;
          parent?: { subscription_details?: { metadata?: Record<string, string> } };
        };
      };
    }).data.object;

    // Where the provider actually surfaces a subscription's metadata on an
    // invoice: under the invoice's parent, alongside the subscription id. The
    // handlers read it there to tell an invoice raised against one of this
    // platform's subscriptions from one raised against a subscription created in
    // the provider's console.
    expect(renewalObject.parent?.subscription_details?.metadata).toEqual({
      subscriptionRecordId: 'rds-parity-meta',
      memberId: 'm-parity-1',
      comment: 'For the fund',
      paymentId: 'rds-parity-meta',
    });

    // And NOT on the invoice object itself. The provider does not copy
    // subscription metadata onto its invoices, so a stub that emitted it there
    // would be inventing a field production never sends — the same class of
    // fiction that let a handler read a retired subscription field and pass its
    // whole suite while every renewal would have failed against real Stripe.
    expect(renewalObject.metadata).toBeUndefined();
  });

  it('live constructWebhookEvent refuses to run without STRIPE_WEBHOOK_SECRET configured', () => {
    // This test file boots without STRIPE_WEBHOOK_SECRET, so the config
    // value is deterministically unset here; the live adapter must treat
    // that as a configuration invariant violation, never verify against an
    // empty secret. (The signature verify/map path itself is shared with
    // the stub adapter and covered by the webhook signature tests.)
    const { adapter } = makeLive();
    expect(() => adapter.constructWebhookEvent('{}', 't=1,v1=deadbeef')).toThrow(
      /STRIPE_WEBHOOK_SECRET is not configured/,
    );
  });
});

describe('adapter-parity: the stub payment provider is one ledger every process reads', () => {
  // Real Stripe is one ledger that the web process (checkout, webhooks), the
  // worker (the nightly comparison, checkout expiry) and the testkit all read.
  // Each adapter instance below stands for one of those processes: it holds no
  // provider record of its own, only its own handle on the shared ledger.
  let dir: string;
  let ledgerDir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'footbag-test-stub-ledger-'));
    ledgerDir = path.join(dir, 'stub-payment-provider');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const WINDOW = { createdAfter: '2000-01-01T00:00:00.000Z', createdBefore: '2999-01-01T00:00:00.000Z' };
  const OPTS = {
    memberId: 'm-ledger-1',
    paymentId: 'pay-ledger-1',
    amountCents: 4200,
    currency: 'EUR',
    descriptor: 'IFPA Donation',
    paymentType: 'donation' as const,
    successUrl: 'https://footbag.org/payments/success?session_id={CHECKOUT_SESSION_ID}',
    cancelUrl: 'https://footbag.org/payments/cancel?session_id={CHECKOUT_SESSION_ID}',
    metadata: {},
  };

  it('a checkout paid in one process is held by the provider for another, so the nightly comparison never reports it missing', async () => {
    const web = createStubPaymentAdapter({ ledgerDir });
    const worker = createStubPaymentAdapter({ ledgerDir });

    const { sessionId, paymentIntentId } = await web.createCheckoutSession(OPTS);
    web.buildSignedStubWebhookEvent(sessionId);

    const held = await worker.listPaymentIntents(WINDOW);
    expect(held.map((i) => [i.id, i.amountCents, i.currency, i.status, i.platformPaymentId]))
      .toEqual([[paymentIntentId, 4200, 'EUR', 'succeeded', 'pay-ledger-1']]);
    // Paid at the provider: the worker's checkout expiry finds it standing and
    // cannot close it, and the session is no longer payable.
    expect(await worker.closeCheckoutSession(sessionId)).toBe(false);
    expect(await worker.openCheckoutUrl(sessionId)).toBeNull();
    expect(worker.sessions.get(sessionId)?.paymentId).toBe('pay-ledger-1');
  });

  it('a checkout the worker closes is closed for the web process, so it can no longer be paid there', async () => {
    const web = createStubPaymentAdapter({ ledgerDir });
    const worker = createStubPaymentAdapter({ ledgerDir });

    const { sessionId } = await web.createCheckoutSession(OPTS);
    expect(await worker.closeCheckoutSession(sessionId)).toBe(true);

    expect(web.isSessionClosed(sessionId)).toBe(true);
    expect(await web.openCheckoutUrl(sessionId)).toBeNull();
  });

  it('the ledger outlives the process that wrote it, as the provider outlives a restart', async () => {
    const before = createStubPaymentAdapter({ ledgerDir });
    const { sessionId, paymentIntentId } = await before.createCheckoutSession(OPTS);
    before.buildSignedStubWebhookEvent(sessionId);
    await before.deleteCustomer('cus_ledger_1');

    const after = createStubPaymentAdapter({ ledgerDir });
    expect((await after.listPaymentIntents(WINDOW)).map((i) => i.id)).toEqual([paymentIntentId]);
    expect(after.isCustomerDeleted('cus_ledger_1')).toBe(true);
    expect([...after.sessions.keys()]).toEqual([sessionId]);
  });

  // Defect caught: the test-clock attachment lives only with the process that
  // set it, so the worker's nightly comparison lists a subscription the
  // provider would leave out, and the read-back path never runs on a stack.
  it('a subscription attached to a test clock in one process is left out of the list another process reads, and still found by id', async () => {
    const testkit = createStubPaymentAdapter({ ledgerDir });
    const worker = createStubPaymentAdapter({ ledgerDir });
    testkit.setLedgerSubscription(
      { id: 'sub_ledger_clock', customerId: 'cus_ledger_clock', status: 'active', amountCents: 4200, currency: 'EUR' },
      { onTestClock: true },
    );
    testkit.setLedgerSubscription(
      { id: 'sub_ledger_plain', customerId: 'cus_ledger_plain', status: 'active', amountCents: 4200, currency: 'EUR' },
    );

    expect((await worker.listSubscriptions()).map((s) => s.id)).toEqual(['sub_ledger_plain']);
    expect((await worker.retrieveSubscription('sub_ledger_clock'))?.customerId).toBe('cus_ledger_clock');
  });

  it('an outcome a test sets stays with the process that set it', async () => {
    // The next-outcome, next-failure and reported-mode controls are a test's
    // instruments, not provider state: one process setting a decline must not
    // decline another process's checkout.
    const web = createStubPaymentAdapter({ ledgerDir });
    const other = createStubPaymentAdapter({ ledgerDir });
    other.setNextOutcome('failure');

    const { sessionId } = await web.createCheckoutSession(OPTS);
    expect(web.sessions.get(sessionId)?.outcome).toBe('success');
  });

  it('the shared store and the test runner\'s store list records alike, a record keeping its place when it is rewritten', () => {
    // Defect: a provider record that changes status (paid, refunded) moves in
    // the shared store's listing but not in the runner's, so the stand-in on a
    // running stack answers a list read differently from the one the suite tested.
    const stores = { directory: createDirectoryLedgerStore(ledgerDir), memory: createMemoryLedgerStore() };
    for (const [name, store] of Object.entries(stores)) {
      const intents = store.table<{ status: string }>('intents');
      intents.set('pi_first', { status: 'requires_payment' });
      intents.set('pi_second', { status: 'requires_payment' });
      intents.set('pi_third', { status: 'requires_payment' });
      intents.set('pi_first', { status: 'succeeded' });
      // ordering-is-the-contract: the order each record was first written.
      expect(intents.ids(), name).toEqual(['pi_first', 'pi_second', 'pi_third']);
      expect(intents.values().map((v) => v.status), name).toEqual(['succeeded', 'requires_payment', 'requires_payment']);
    }
  });

  it('records written within one millisecond keep the order they were written in, however many there are', () => {
    // Defect: a burst of provider writes (a persona seed, a busy checkout
    // minute) lists back out of order, so the stand-in reorders its own history.
    const frozen = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2031, 2, 4, 12));
    try {
      const intents = createDirectoryLedgerStore(ledgerDir).table<number>('intents');
      // Enough writes that any per-millisecond counter of under a thousand places wraps.
      const written = Array.from({ length: 1200 }, (_, i) => `pi_burst_${String(i).padStart(4, '0')}`);
      written.forEach((id, i) => intents.set(id, i));
      // ordering-is-the-contract: the order each record was first written.
      const listed = intents.ids();
      const firstOutOfPlace = listed.findIndex((id, i) => id !== written[i]);
      expect(firstOutOfPlace, `first record out of place: ${listed[firstOutOfPlace]}`).toBe(-1);
    } finally {
      frozen.mockRestore();
    }
  });
});

describe('adapter-parity: operator remedies in missing-secret errors', () => {
  type Secrets = ReturnType<typeof createStubSecretsAdapter>;
  const callers: Array<[string, string, (secrets: Secrets) => Promise<unknown>]> = [
    ['payments', 'stripe_secret_key', (secrets) =>
      createLivePaymentAdapter({
        secrets,
        stripeFactory: () => {
          throw new Error('factory must not be reached without a key');
        },
      }).createCheckoutSession({
        memberId: 'm-remedy-1',
        paymentId: 'pay-remedy-1',
        amountCents: 2500,
        currency: 'USD',
        descriptor: 'IFPA Membership (Tier 1)',
        paymentType: 'membership',
        purchasedTierStatus: 'tier1',
        successUrl: 'https://footbag.org/payments/success',
        cancelUrl: 'https://footbag.org/payments/cancel',
        metadata: { tier: 'tier1' },
      })],
    ['captcha', 'turnstile_secret_key', (secrets) =>
      createLiveCaptchaAdapter({ secrets }).preloadSecret!()],
    ['URL screening', 'safe_browsing_api_key', (secrets) =>
      createLiveSafeBrowsingAdapter({ secrets }).lookup('https://example.com/')],
  ];

  // An operator follows these messages while a feature is down, so each names
  // a script that exists and parses the flags shown, never a raw AWS write.
  function expectRunnableRemedy(message: string): void {
    expect(message).not.toMatch(/aws ssm|put-parameter/);
    const commands = message.match(/scripts\/[\w-]+\.sh[^,;.]*/g) ?? [];
    expect(commands, message).not.toHaveLength(0);
    for (const command of commands) {
      const [script] = command.split(' ');
      const source = fs.readFileSync(path.resolve(__dirname, '../..', script), 'utf-8');
      const unparsed = (command.match(/--[a-z][a-z-]*/g) ?? []).filter(
        (flag) => !source.split('\n').some((line) => line.trim().startsWith(`${flag})`)),
      );
      expect(unparsed, `flags ${script} does not parse`).toEqual([]);
    }
  }

  async function refusalMessage(run: Promise<unknown>): Promise<string> {
    const outcome = await run.then(() => null, (err: unknown) => err);
    expect(outcome).toBeInstanceOf(Error);
    return (outcome as Error).message;
  }

  it.each(callers)('%s names a runnable script for a missing and for a placeholder secret', async (_name, key, call) => {
    const missing = await refusalMessage(call(createStubSecretsAdapter()));
    expect(missing).toContain(key);
    expectRunnableRemedy(missing);

    const secrets = createStubSecretsAdapter();
    secrets.setSecret(key, 'TODO-set-via-cli-after-apply');
    const placeholder = await refusalMessage(call(secrets));
    expect(placeholder).toMatch(/placeholder/);
    expectRunnableRemedy(placeholder);
  });

  it('the shared missing-secret error names a runnable script', () => {
    expectRunnableRemedy(new SecretNotConfiguredError('some_secret').message);
  });
});

describe('adapter-parity: CloudFrontSigningAdapter (SSM-sourced vs. local-file key)', () => {
  // Both backends share one signing implementation; the seam is where the
  // private key comes from (a SecureString read at boot vs. a local PEM
  // file). Parity holds when the same key yields byte-identical output
  // through either sourcing path.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  it('a secrets-adapter-sourced key and a file-sourced key sign identically', async () => {
    const secrets = createStubSecretsAdapter();
    secrets.setSecret('archive_signing_private_key', privateKey);
    const ssmSourced = createCloudFrontSigningAdapter({
      privateKeyPem: await secrets.getRequired('archive_signing_private_key'),
      keyPairId: 'KPARITY',
    });

    const keyFile = path.join(os.tmpdir(), `footbag-test-cf-parity-${process.pid}.pem`);
    fs.writeFileSync(keyFile, privateKey, { mode: 0o600 });
    try {
      const fileSourced = createCloudFrontSigningAdapter({
        privateKeyPem: fs.readFileSync(keyFile, 'utf8'),
        keyPairId: 'KPARITY',
      });

      const resource = 'https://archive.example.test/*';
      const expires = 1800000000;
      const a = ssmSourced.signArchiveCookies(resource, expires);
      const b = fileSourced.signArchiveCookies(resource, expires);
      expect(a).toEqual(b);

      // Either output verifies against the shared public key.
      const cookieSafeToBuffer = (v: string): Buffer =>
        Buffer.from(v.replace(/-/g, '+').replace(/_/g, '=').replace(/~/g, '/'), 'base64');
      expect(
        crypto.verify(
          'sha1',
          cookieSafeToBuffer(a.policy),
          publicKey,
          cookieSafeToBuffer(a.signature),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(keyFile, { force: true });
    }
  });
});
