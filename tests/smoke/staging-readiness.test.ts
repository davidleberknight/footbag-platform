/**
 * Staging AWS wiring readiness probe.
 *
 * Long-term, opt-in smoke suite. Exercises the full assumed-role chain
 * against real staging AWS: sts:GetCallerIdentity resolution,
 * kms:GetPublicKey via both ARN and alias, and a kms:Sign round-trip.
 * The contract asserted here is permanent: the host's runtime identity
 * reaches AWS, and the JWT signing key is present and usable for RS256
 * under either ARN or alias addressing.
 *
 * It sends no email. On staging, email is the adapter stub and nothing
 * else, and the staging runtime role holds no send permission; real
 * sending is first exercised on production, by its own go-live check.
 *
 * Run with: npm run test:smoke -- --target staging (which uses scripts/test-smoke.sh to read
 * JWT_KMS_KEY_ID from terraform output, hardcode AWS_PROFILE/AWS_REGION,
 * and gate behind RUN_STAGING_SMOKE=1).
 *
 * Failure modes (each has a distinct cause):
 *   - sts:GetCallerIdentity fails or returns the source IAM user instead of
 *     the assumed role: source-profile IAM user, trust policy, or
 *     /root/.aws config/credentials is misconfigured.
 *   - kms:GetPublicKey or kms:Sign returns AccessDenied: runtime role
 *     lacks kms:Sign / kms:GetPublicKey on the key ARN.
 *   - kms:GetPublicKey returns NotFoundException: JWT_KMS_KEY_ID points at a
 *     key in the wrong region, or the key was deleted/disabled.
 *   - kms:GetPublicKey via alias fails: the alias 'alias/footbag-staging-jwt'
 *     was deleted or repointed. Production code paths that address the key
 *     by alias would break before any ARN-based path notices.
 *
 * Excluded from the default `npm test` suite via the test:smoke script's
 * --exclude pattern, so dev and CI never accidentally reach AWS.
 */
import { describe, it, expect } from 'vitest';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { KMSClient, GetPublicKeyCommand } from '@aws-sdk/client-kms';
import { createKmsJwtAdapter } from '../../src/adapters/jwtSigningAdapter';

// It names staging's runtime role and key alias, so it is meaningful only
// against staging: a production-targeted smoke run skips it rather than
// failing on staging names.
const RUN =
  process.env.RUN_STAGING_SMOKE === '1' &&
  (process.env.SMOKE_TARGET_ENV ?? 'staging') !== 'production';
const region = process.env.AWS_REGION ?? 'us-east-1';
const keyArn = process.env.JWT_KMS_KEY_ID;
const keyAlias = 'alias/footbag-staging-jwt';

describe.skipIf(!RUN)(
  'staging AWS wiring: assumed-role chain + KMS signing',
  () => {
    it('sts:GetCallerIdentity resolves to the assumed runtime role', async () => {
      const client = new STSClient({ region });
      const res = await client.send(new GetCallerIdentityCommand({}));
      expect(res.Arn).toBeDefined();
      expect(res.Arn).toMatch(
        /^arn:aws:sts::\d+:assumed-role\/footbag-staging-app-runtime\//,
      );
    }, 15_000);

    it('kms:GetPublicKey returns an RSA-2048 SIGN_VERIFY key with RS256 support', async () => {
      expect(keyArn).toBeDefined();
      const client = new KMSClient({ region });
      const res = await client.send(new GetPublicKeyCommand({ KeyId: keyArn }));
      expect(res.PublicKey).toBeDefined();
      expect(res.KeySpec).toBe('RSA_2048');
      expect(res.KeyUsage).toBe('SIGN_VERIFY');
      expect(res.SigningAlgorithms).toContain('RSASSA_PKCS1_V1_5_SHA_256');
    }, 15_000);

    it('kms:GetPublicKey resolves via the alias', async () => {
      const client = new KMSClient({ region });
      const res = await client.send(
        new GetPublicKeyCommand({ KeyId: keyAlias }),
      );
      expect(res.KeySpec).toBe('RSA_2048');
      expect(res.KeyUsage).toBe('SIGN_VERIFY');
      expect(res.KeyId).toBe(keyArn);
    }, 15_000);

    it('KmsJwtAdapter round-trips sign + verify against real KMS', async () => {
      expect(keyArn).toBeDefined();
      const adapter = createKmsJwtAdapter({ keyId: keyArn!, region });
      const token = await adapter.signJwt(
        { sub: 'staging-readiness-sub', passwordVersion: 0 },
        60,
      );
      const claims = await adapter.verifyJwt(token);
      expect(claims).not.toBeNull();
      expect(claims!.sub).toBe('staging-readiness-sub');
      const headerSeg = token.split('.')[0];
      const pad =
        headerSeg.length % 4 === 0
          ? ''
          : '='.repeat(4 - (headerSeg.length % 4));
      const header = JSON.parse(
        Buffer.from(
          headerSeg.replace(/-/g, '+').replace(/_/g, '/') + pad,
          'base64',
        ).toString('utf8'),
      );
      expect(header.alg).toBe('RS256');
      expect(header.kid).toBe(keyArn);
    }, 20_000);
  },
);
