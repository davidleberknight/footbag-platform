/**
 * Compose-file ↔ env.ts parity contract.
 *
 * Long-term contract: every committed docker-compose configuration that
 * launches the web or worker service must declare an environment block
 * which, after `${VAR}` / `${VAR:-default}` interpolation, yields a
 * process.env that `src/config/env.ts`'s `loadConfig()` accepts. The image
 * service must declare env values its in-process `parseIntEnv` accepts.
 *
 * Without this contract the compose stack ships configurations the runtime
 * rejects and the failure surfaces only at `docker compose up` time on a
 * developer machine or staging host.
 *
 * Specifically defends against: hardcoding `NODE_ENV=production` in a
 * service environment block while omitting prod-mode required vars
 * (JWT_SIGNER, SES_ADAPTER, IMAGE_PROCESSOR_URL, ...) -- the container
 * fails fast at module load because env.ts requires those when isProd.
 *
 * Scope: dev (`docker/docker-compose.yml` alone), staging
 * (`docker-compose.yml` + `docker-compose.prod.yml` with staging-shape
 * values), and production (same overlay pair with production-shape
 * values). Production differs from staging only in env-var values
 * (bucket names, profile names, KMS ARN, SES identity, sandbox flag,
 * IMAGE_MAX_CONCURRENT); the compose env block is identical for both
 * deployed tiers, so divergence is caught here at the fixture level.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';

type EnvSnapshot = Record<string, string | undefined>;

function snapshotEnv(): EnvSnapshot {
  return { ...process.env };
}

function restoreEnv(snap: EnvSnapshot): void {
  for (const k of Object.keys(process.env)) delete process.env[k];
  for (const [k, v] of Object.entries(snap)) {
    if (v !== undefined) process.env[k] = v;
  }
}

interface ComposeService {
  environment?: Record<string, string | number | boolean> | string[];
  restart?: string;
  deploy?: { resources?: { limits?: { memory?: string } } };
}

interface ComposeFile {
  services: Record<string, ComposeService>;
}

/**
 * Resolve compose `${VAR}`, `${VAR:-default}`, and `${VAR:?error}` interpolation
 * against a supplied source map. Mirrors Docker Compose's substitution rules
 * narrowly enough to cover the syntax used in this repo's compose files.
 *
 * `${VAR:?msg}` mirrors real compose behavior: if VAR is unset or empty the
 * test throws (real compose refuses to start the service), otherwise the
 * value is substituted in.
 */
function interpolate(value: string, source: Record<string, string>): string {
  return value.replace(
    /\$\{([A-Z_][A-Z0-9_]*)(?::([-?])([^}]*))?\}/g,
    (_, name, op, rest) => {
      const v = source[name];
      const present = v !== undefined && v !== '';
      if (op === '-') {
        return present ? v : (rest ?? '');
      }
      if (op === '?') {
        if (!present) {
          throw new Error(
            `Required compose variable ${name} is unset or empty (${rest})`,
          );
        }
        return v;
      }
      return present ? v : '';
    },
  );
}

/**
 * Build the synthetic container environment that compose would inject for
 * a given service. Only vars declared in `service.environment` end up in
 * the result, exactly as the running container would see it.
 */
function resolveServiceEnv(
  service: ComposeService,
  interpolationSrc: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!service.environment) return out;
  if (Array.isArray(service.environment)) {
    for (const entry of service.environment) {
      const eq = entry.indexOf('=');
      if (eq === -1) {
        const v = interpolationSrc[entry];
        if (v !== undefined) out[entry] = v;
      } else {
        const name = entry.slice(0, eq);
        const raw = entry.slice(eq + 1);
        out[name] = interpolate(raw, interpolationSrc);
      }
    }
  } else {
    for (const [name, raw] of Object.entries(service.environment)) {
      out[name] = interpolate(String(raw), interpolationSrc);
    }
  }
  return out;
}

function loadCompose(relPath: string): ComposeFile {
  const absPath = path.resolve(__dirname, '../..', relPath);
  return parseYaml(readFileSync(absPath, 'utf8')) as ComposeFile;
}

/**
 * Merge a base compose file with an overlay, mirroring `docker compose -f
 * base -f overlay` rules narrowly: services merged by name, environment
 * blocks merged key-by-key with overlay winning, restart/deploy fields
 * replaced wholesale by overlay.
 */
function mergeCompose(base: ComposeFile, overlay: ComposeFile): ComposeFile {
  const out: ComposeFile = { services: { ...base.services } };
  for (const [name, ovlSvc] of Object.entries(overlay.services)) {
    const baseSvc = base.services[name] ?? {};
    const baseEnv = normalizeEnv(baseSvc.environment);
    const ovlEnv = normalizeEnv(ovlSvc.environment);
    const merged: ComposeService = {
      ...baseSvc,
      ...ovlSvc,
      environment: { ...baseEnv, ...ovlEnv },
    };
    out.services[name] = merged;
  }
  return out;
}

function normalizeEnv(
  env: ComposeService['environment'],
): Record<string, string> {
  if (!env) return {};
  if (Array.isArray(env)) {
    const obj: Record<string, string> = {};
    for (const entry of env) {
      const eq = entry.indexOf('=');
      if (eq === -1) obj[entry] = '';
      else obj[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return obj;
  }
  const obj: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) obj[k] = String(v);
  return obj;
}

/**
 * Dev interpolation fixture: provides values for every `${VAR}` referenced
 * by `docker/docker-compose.yml` alone. SESSION_SECRET must be 32+ chars
 * and not contain "changeme" so prod-mode guards accept it.
 */
const DEV_FIXTURE: Record<string, string> = {
  SESSION_SECRET: 'a'.repeat(48),
  // Dev compose pins NODE_ENV=production for prod-mode hardening parity;
  // env.ts requires PAYMENT_ADAPTER to be set explicitly under prod mode.
  // The stub is the only bootable value below production (env.ts refuses
  // the live payment SDK outside production).
  PAYMENT_ADAPTER: 'stub',
  // The compose file requires this explicitly (no fallback literal);
  // scripts/compose-dev.sh generates a per-run value at launch.
  INTERNAL_EVENT_SECRET: 'c'.repeat(48),
};

/**
 * Staging interpolation fixture: provides values for every `${VAR}` the
 * dev base + prod overlay reference together. Values are syntactically
 * valid for env.ts; they are not the real staging values (those live
 * in /srv/footbag/env on the host).
 */
const STAGING_FIXTURE: Record<string, string> = {
  ...DEV_FIXTURE,
  PUBLIC_BASE_URL: 'https://staging.example.com',
  X_ORIGIN_VERIFY_SECRET: 'stub-origin-verify-secret',
  // Staging chain is CloudFront -> nginx = 2 hops.
  TRUST_PROXY: '2',
  AWS_PROFILE: 'stub-staging-runtime',
  AWS_REGION: 'us-east-1',
  JWT_SIGNER: 'kms',
  JWT_KMS_KEY_ID: 'arn:aws:kms:us-east-1:000000000000:key/stub-key',
  // Staging uses the SES stub (live SES is production-only); a staging
  // env that set SES_ADAPTER=live would fail boot.
  SES_ADAPTER: 'stub',
  SES_FROM_IDENTITY: 'noreply@example.com',
  SAFE_BROWSING_ADAPTER: 'live',
  HTTP_REACHABILITY_ADAPTER: 'disabled',
  SECRETS_ADAPTER: 'live',
  FOOTBAG_ENV: 'staging',
  IMAGE_PROCESSOR_URL: 'http://image:4000',
  IMAGE_MAX_CONCURRENT: '1',
  MEDIA_STORAGE_ADAPTER: 'local',
  // Staging deploys the stub payment adapter; env.ts refuses the live SDK
  // below production, so the stub plus its generated signing secret is the
  // only bootable staging shape.
  PAYMENT_ADAPTER: 'stub',
  STRIPE_WEBHOOK_SECRET_STUB: 'whsec_stub_abababababababababababababababababababababababab',
  // Arming switches: mandatory under prod-mode boots (the deploy syncs them
  // from SSM); inert below production.
  PAYMENTS_ARMED: 'armed',
  EMAIL_SEND_ARMED: 'armed',
  // The link-protection switches are not inert below production, so each must
  // agree with the selector above: live screening is armed, and a reachability
  // adapter making no outbound probe is dark.
  URL_SCREENING_ARMED: 'armed',
  REACHABILITY_ARMED: 'dark',
  INTERNAL_EVENT_SECRET: 'a'.repeat(48),
  // Deployed hosts get this from Parameter Store via the deploy, and the prod
  // overlay requires it rather than defaulting, so the fixture supplies it.
  LOG_LEVEL: 'warn',
  // and must boot without the feedback-webhook key (env.ts requires it only
  // when SES_ADAPTER=live).
  // Match PRODUCTION_FIXTURE for the intra-docker URL vars. Without these,
  // the staging-side compose-overlay parity check silently uses the compose
  // `:-` defaults instead of exercising the env-explicit path; an
  // operator that sets these in /srv/footbag/env to invalid values would
  // not be caught by this test.
  WORKER_INTERNAL_URL: 'http://worker:3100',
  WEB_INTERNAL_URL: 'http://web:3000',
};

/**
 * Staging running the stub payment adapter, which is the shape staging
 * actually deploys. The stub's built-in signing secret is committed source, so
 * a reachable stub endpoint has to carry its own generated value; the compose
 * pair must pass that value through to both services.
 */
const STAGING_STUB_FIXTURE: Record<string, string> = {
  ...STAGING_FIXTURE,
  PAYMENT_ADAPTER: 'stub',
  STRIPE_WEBHOOK_SECRET_STUB: 'whsec_stub_abababababababababababababababababababababababab',
};

/**
 * Production interpolation fixture: same compose-overlay pair as staging,
 * with production-shape values. Sandbox-mode is off, IMAGE_MAX_CONCURRENT
 * is the production target, PhotoStorage adapter is `s3` with a
 * production bucket name (which exercises the env.ts `MEDIA_STORAGE_S3_BUCKET`
 * required-when-s3 guard the staging fixture skips). Values are stub-but-
 * shape-valid; real production values live in the host env file.
 */
const PRODUCTION_FIXTURE: Record<string, string> = {
  ...DEV_FIXTURE,
  PUBLIC_BASE_URL: 'https://footbag.org',
  X_ORIGIN_VERIFY_SECRET: 'stub-prod-origin-verify-secret',
  // Production chain: CloudFront -> nginx = 2 hops.
  TRUST_PROXY: '2',
  AWS_PROFILE: 'stub-production-runtime',
  AWS_REGION: 'us-east-1',
  JWT_SIGNER: 'kms',
  JWT_KMS_KEY_ID: 'arn:aws:kms:us-east-1:111111111111:key/stub-prod-key',
  SES_ADAPTER: 'live',
  SES_FROM_IDENTITY: 'noreply@footbag.org',
  SAFE_BROWSING_ADAPTER: 'live',
  HTTP_REACHABILITY_ADAPTER: 'disabled',
  SECRETS_ADAPTER: 'live',
  FOOTBAG_ENV: 'production',
  IMAGE_PROCESSOR_URL: 'http://image:4000',
  IMAGE_MAX_CONCURRENT: '2',
  MEDIA_STORAGE_ADAPTER: 's3',
  MEDIA_STORAGE_S3_BUCKET: 'footbag-production-media',
  CLOUDFRONT_DISTRIBUTION_ID: 'E2STUBPRODDIST',
  PAYMENT_ADAPTER: 'live',
  // env.ts requires STRIPE_WEBHOOK_SECRET when PAYMENT_ADAPTER=live.
  STRIPE_WEBHOOK_SECRET: 'whsec_live_realvalue',
  // Arming switches: both sides armed is the fully-live production shape
  // (armed requires the live adapter; dark would require the stub).
  PAYMENTS_ARMED: 'armed',
  EMAIL_SEND_ARMED: 'armed',
  // The link-protection switches each agree with their selector above: live
  // screening is armed, and a reachability adapter making no outbound probe
  // is dark.
  URL_SCREENING_ARMED: 'armed',
  REACHABILITY_ARMED: 'dark',
  // Production requires the real CAPTCHA (env.ts fails fast on the stub
  // under FOOTBAG_ENV=production); the compose file passes both values
  // through from the host env file.
  CAPTCHA_ADAPTER: 'live',
  TURNSTILE_SITE_KEY: '0xSTUBPRODSITEKEY',
  INTERNAL_EVENT_SECRET: 'a'.repeat(48),
  LOG_LEVEL: 'warn',
  WORKER_INTERNAL_URL: 'http://worker:3100',
  WEB_INTERNAL_URL: 'http://web:3000',
};

async function loadEnvWith(containerEnv: Record<string, string>): Promise<void> {
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, containerEnv);
  // env.ts evaluates loadConfig() at module load and exports a frozen
  // singleton; vi.resetModules() + dynamic import re-runs it.
  await import('../../src/config/env');
}

describe('compose ↔ env.ts parity (dev: docker-compose.yml alone)', () => {
  let snap: EnvSnapshot;
  beforeEach(() => {
    snap = snapshotEnv();
    vi.resetModules();
  });
  afterEach(() => restoreEnv(snap));

  it('web service env loads', async () => {
    const compose = loadCompose('docker/docker-compose.yml');
    const env = resolveServiceEnv(compose.services.web, DEV_FIXTURE);
    await expect(loadEnvWith(env)).resolves.toBeUndefined();
  });

  // Development gets a usable default without any host wiring, but it is a
  // default rather than a literal, so a developer can still turn the verbosity
  // up or down from the project .env file.
  it('log level defaults to info with no source, and an override wins', () => {
    const compose = loadCompose('docker/docker-compose.yml');
    for (const service of ['web', 'worker', 'image'] as const) {
      expect(resolveServiceEnv(compose.services[service], DEV_FIXTURE).LOG_LEVEL).toBe('info');
      expect(
        resolveServiceEnv(compose.services[service], { ...DEV_FIXTURE, LOG_LEVEL: 'debug' }).LOG_LEVEL,
      ).toBe('debug');
    }
  });

  it('worker service env loads', async () => {
    const compose = loadCompose('docker/docker-compose.yml');
    // worker imports the same src/config/env.ts as web; dev compose runs it
    // under NODE_ENV=production, so it needs the same prod-mode passthroughs.
    // The worker binds no public port, but env.ts requires PORT, so the
    // worker environment block declares a benign one.
    const env = resolveServiceEnv(compose.services.worker, DEV_FIXTURE);
    await expect(loadEnvWith(env)).resolves.toBeUndefined();
  });

  it('image service env values are valid for imageWorker parsers', () => {
    const compose = loadCompose('docker/docker-compose.yml');
    const env = resolveServiceEnv(compose.services.image, DEV_FIXTURE);
    // imageWorker.ts's parseIntEnv requires positive integers within bounds.
    // IMAGE_PORT [1, 65535]; IMAGE_MAX_CONCURRENT [1, 16].
    expect(env.IMAGE_PORT).toMatch(/^\d+$/);
    const port = parseInt(env.IMAGE_PORT, 10);
    expect(port).toBeGreaterThanOrEqual(1);
    expect(port).toBeLessThanOrEqual(65535);
    expect(env.IMAGE_MAX_CONCURRENT).toMatch(/^\d+$/);
    const maxC = parseInt(env.IMAGE_MAX_CONCURRENT, 10);
    expect(maxC).toBeGreaterThanOrEqual(1);
    expect(maxC).toBeLessThanOrEqual(16);
  });
});

describe('compose ↔ env.ts parity (staging: base + prod overlay)', () => {
  let snap: EnvSnapshot;
  beforeEach(() => {
    snap = snapshotEnv();
    vi.resetModules();
  });
  afterEach(() => restoreEnv(snap));

  it('web service env loads under staging fixture', async () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const env = resolveServiceEnv(merged.services.web, STAGING_FIXTURE);
    await expect(loadEnvWith(env)).resolves.toBeUndefined();
  });

  it('worker service env loads under staging fixture', async () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const env = resolveServiceEnv(merged.services.worker, STAGING_FIXTURE);
    await expect(loadEnvWith(env)).resolves.toBeUndefined();
  });

  it('image service env values remain valid under overlay', () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const env = resolveServiceEnv(merged.services.image, STAGING_FIXTURE);
    expect(env.IMAGE_PORT).toMatch(/^\d+$/);
    expect(env.IMAGE_MAX_CONCURRENT).toMatch(/^\d+$/);
  });

  it('web and worker load under the stub adapter when the host supplies a stub signing secret', async () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    for (const service of ['web', 'worker'] as const) {
      vi.resetModules();
      const env = resolveServiceEnv(merged.services[service], STAGING_STUB_FIXTURE);
      expect(env.STRIPE_WEBHOOK_SECRET_STUB).toBe('whsec_stub_abababababababababababababababababababababababab');
      await expect(loadEnvWith(env)).resolves.toBeUndefined();
    }
  });

  // The log level decides which lines reach CloudWatch at all, so a host that
  // silently runs at the dev default either starves the metric filters the
  // alarms count or floods the pipeline. Deployed hosts get the value from
  // Parameter Store; the overlay refuses to start without it rather than
  // falling back.
  it('every deployed service takes the log level from the host env, and refuses to start without it', async () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const fixtureWithout = { ...STAGING_FIXTURE };
    delete fixtureWithout.LOG_LEVEL;

    for (const service of ['web', 'worker', 'image'] as const) {
      expect(resolveServiceEnv(merged.services[service], STAGING_FIXTURE).LOG_LEVEL).toBe('warn');
      expect(() => resolveServiceEnv(merged.services[service], fixtureWithout)).toThrow(
        /Required compose variable LOG_LEVEL/,
      );
    }
  });

  it('config reads the host log level rather than a compose literal', async () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const env = resolveServiceEnv(merged.services.web, STAGING_FIXTURE);
    await loadEnvWith(env);
    const { config } = await import('../../src/config/env');
    expect(config.logLevel).toBe('warn');
  });

  it('web refuses to boot under the stub adapter with no stub signing secret', async () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const fixture = { ...STAGING_STUB_FIXTURE };
    delete fixture.STRIPE_WEBHOOK_SECRET_STUB;
    const env = resolveServiceEnv(merged.services.web, fixture);
    await expect(loadEnvWith(env)).rejects.toThrow(/STRIPE_WEBHOOK_SECRET_STUB is required/);
  });
});

describe('compose ↔ env.ts parity (production: base + prod overlay)', () => {
  let snap: EnvSnapshot;
  beforeEach(() => {
    snap = snapshotEnv();
    vi.resetModules();
  });
  afterEach(() => restoreEnv(snap));

  it('web service env loads under production fixture', async () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const env = resolveServiceEnv(merged.services.web, PRODUCTION_FIXTURE);
    await expect(loadEnvWith(env)).resolves.toBeUndefined();
  });

  it('worker service env loads under production fixture', async () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const env = resolveServiceEnv(merged.services.worker, PRODUCTION_FIXTURE);
    await expect(loadEnvWith(env)).resolves.toBeUndefined();
  });

  it('image service env values remain valid under production fixture', () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const env = resolveServiceEnv(merged.services.image, PRODUCTION_FIXTURE);
    expect(env.IMAGE_PORT).toMatch(/^\d+$/);
    expect(env.IMAGE_MAX_CONCURRENT).toMatch(/^\d+$/);
  });

  it('MEDIA_STORAGE_S3_BUCKET is present when adapter=s3', () => {
    // env.ts rejects MEDIA_STORAGE_ADAPTER=s3 without a non-empty
    // MEDIA_STORAGE_S3_BUCKET. Production uses the s3 adapter; the fixture
    // and merged compose env must carry the bucket name for the merged env
    // to load, otherwise the web/worker tests above would fail-fast.
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    const env = resolveServiceEnv(merged.services.web, PRODUCTION_FIXTURE);
    expect(env.MEDIA_STORAGE_ADAPTER).toBe('s3');
    expect(env.MEDIA_STORAGE_S3_BUCKET).toBe('footbag-production-media');
    // Defect: the compose file drops the distribution id, the s3 backend refuses
    // to boot, and the site does not start after a deploy.
    expect(env.CLOUDFRONT_DISTRIBUTION_ID).toBe('E2STUBPRODDIST');
  });
});

describe('compose cross-service consistency', () => {
  it('image IMAGE_PORT agrees with web IMAGE_PROCESSOR_URL port (dev)', () => {
    const compose = loadCompose('docker/docker-compose.yml');
    const webEnv = resolveServiceEnv(compose.services.web, DEV_FIXTURE);
    const imageEnv = resolveServiceEnv(compose.services.image, DEV_FIXTURE);
    const url = new URL(webEnv.IMAGE_PROCESSOR_URL);
    // url.port can be empty for default ports; compose explicitly sets one.
    expect(url.port).toBe(imageEnv.IMAGE_PORT);
    // Web reaches image by service name on the docker network.
    expect(url.hostname).toBe('image');
  });
});

describe('docker-compose.prod.yml structural invariants', () => {
  it('every service restarts unless-stopped, with no retry cap', () => {
    // A service on `on-failure:N` stays down after its Nth crash, leaving
    // that part of the site dead until an operator starts it by hand; one
    // on `always` comes back after an operator deliberately stopped it.
    // Every service must recover from any number of crashes or OOM kills.
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    for (const name of ['nginx', 'web', 'worker', 'image']) {
      expect(overlay.services[name]?.restart, `${name} restart policy`).toBe('unless-stopped');
    }
  });

  it('every service ships its log to its CloudWatch group, each on a stream of its own', () => {
    // Defect caught: a container whose log stays on the host, where no alarm
    // reads it and it is lost with the instance; or two containers writing one
    // stream, so an operator cannot tell which of them failed.
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const shipsTo = (group: string, stream: string) => ({
      driver: 'awslogs',
      options: {
        'awslogs-region': '${AWS_REGION}',
        'awslogs-group': `/footbag/\${FOOTBAG_ENV}/${group}`,
        'awslogs-create-group': 'false',
        'awslogs-stream': stream,
      },
    });
    const logging = Object.fromEntries(
      Object.entries(overlay.services).map(([name, service]) => [name, (service as { logging?: unknown }).logging]),
    );
    expect(logging).toEqual({
      nginx: shipsTo('nginx', 'nginx'),
      web: shipsTo('app', 'web'),
      worker: shipsTo('app', 'worker'),
      image: shipsTo('app', 'image'),
    });
  });

  // Long-term contract: the image container holds NO AWS credentials. The
  // from-storage video transcode route receives presigned GET + PUT URLs
  // from the web container and uses fetch() against those opaque URLs.
  // Eliminates SEC-D02 (untrusted ffmpeg/Sharp runtime holding source-profile
  // keys); structurally moots SEC-A17 (no S3 path semantics in the worker).
  it('image service has no /root/.aws bind mount in prod (SEC-D02)', () => {
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const volumes = (overlay.services.image as { volumes?: string[] }).volumes ?? [];
    for (const v of volumes) {
      expect(v).not.toMatch(/\/root\/\.aws/);
    }
  });

  it('image service does not receive AWS_PROFILE or MEDIA_STORAGE_S3_BUCKET in prod (SEC-D02)', () => {
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const env = normalizeEnv(overlay.services.image.environment);
    // Bare existence of the keys is what compose injects — even with empty
    // values they're set in the container env. Both must be absent.
    expect(env.AWS_PROFILE).toBeUndefined();
    expect(env.MEDIA_STORAGE_S3_BUCKET).toBeUndefined();
    expect(env.AWS_REGION).toBeUndefined();
  });

  // Long-term contract: every container that calls or serves /process/* on
  // the image worker has INTERNAL_EVENT_SECRET plumbed through, matching the
  // INTERNAL_EVENT_SECRET seam already in use between web and worker. The
  // image worker enforces x-internal-secret on /process/* (SEC-A12); web
  // and worker callers must therefore have the secret available to set it.
  it('INTERNAL_EVENT_SECRET is plumbed to image service in prod (SEC-A12)', () => {
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const env = normalizeEnv(overlay.services.image.environment);
    expect(env.INTERNAL_EVENT_SECRET).toBeDefined();
    expect(env.INTERNAL_EVENT_SECRET).toContain('INTERNAL_EVENT_SECRET');
  });

  it('INTERNAL_EVENT_SECRET resolves on image, web, and worker under staging fixture', () => {
    const base = loadCompose('docker/docker-compose.yml');
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const merged = mergeCompose(base, overlay);
    for (const svc of ['web', 'worker', 'image'] as const) {
      const env = resolveServiceEnv(merged.services[svc], STAGING_FIXTURE);
      expect(env.INTERNAL_EVENT_SECRET, `${svc}.INTERNAL_EVENT_SECRET`).toBe(
        STAGING_FIXTURE.INTERNAL_EVENT_SECRET,
      );
    }
  });

  it('memory limits are env-var-driven with nano_3_0 defaults', () => {
    // Memory limits are env-driven so the same overlay sizes correctly for
    // staging (nano_3_0, 512M host) and production (medium_3_0, 4GB host). The
    // defaults are small-host sizing, so a host that seeds nothing still boots;
    // the deploy seeds the per-environment values from the committed
    // docker/env/<environment>.env into /srv/footbag/env, and staging clamps
    // tighter than a default where its own tuning found it could.
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    expect(overlay.services.nginx.deploy?.resources?.limits?.memory).toBe('${NGINX_MEMORY_LIMIT:-64M}');
    expect(overlay.services.web.deploy?.resources?.limits?.memory).toBe('${WEB_MEMORY_LIMIT:-192M}');
    expect(overlay.services.worker.deploy?.resources?.limits?.memory).toBe('${WORKER_MEMORY_LIMIT:-96M}');
    expect(overlay.services.image.deploy?.resources?.limits?.memory).toBe('${IMAGE_MEMORY_LIMIT:-256M}');
  });

  it('image service env forwards the transcode admission floor', () => {
    // The floor is read at the image worker's entry point; without this
    // forwarding an operator override in /srv/footbag/env would silently
    // never reach the process and the gate would run at its built-in default.
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const env = normalizeEnv(overlay.services.image.environment);
    expect(env.VIDEO_MIN_HOST_AVAILABLE_MB).toBe('${VIDEO_MIN_HOST_AVAILABLE_MB:-}');
  });

  it('image service env forwards the same memory-limit expression the cgroup limit uses', () => {
    // The image worker names this value in the refusal a curator sees when an
    // encode is killed by the container's memory ceiling. Compose cannot share
    // one definition between an environment entry and a deploy limit, so the
    // two literals are pinned equal here: if they drift, the refusal names a
    // ceiling that is not the one being enforced.
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const env = normalizeEnv(overlay.services.image.environment);
    expect(env.IMAGE_MEMORY_LIMIT).toBe(
      overlay.services.image.deploy?.resources?.limits?.memory,
    );
  });
});

describe('FOOTBAG_DEV_* placement (dev/staging admin allowlist scope)', () => {
  // Long-term contract: FOOTBAG_DEV_INITIAL_ADMIN_EMAILS is the dev/staging
  // admin allowlist consumed at registration time by src/dev-bootstrap/runtime.ts.
  // The worker and image containers have no consumer (no registration
  // surface, no auth surface). Plumbing the var into worker/image would be
  // misleading at best and a regression risk at worst — env.ts trips a
  // boot-fail-fast if the var is set with FOOTBAG_ENV=production, so an
  // accidental copy into a service container that doesn't consume it
  // narrows nothing and adds a foot-gun. This test pins the asymmetry.
  it('FOOTBAG_DEV_INITIAL_ADMIN_EMAILS is declared on web only in docker-compose.yml', () => {
    const base = loadCompose('docker/docker-compose.yml');
    const webEnv = normalizeEnv(base.services.web.environment);
    const workerEnv = normalizeEnv(base.services.worker.environment);
    const imageEnv = normalizeEnv(base.services.image.environment);
    expect(webEnv).toHaveProperty('FOOTBAG_DEV_INITIAL_ADMIN_EMAILS');
    expect(workerEnv).not.toHaveProperty('FOOTBAG_DEV_INITIAL_ADMIN_EMAILS');
    expect(imageEnv).not.toHaveProperty('FOOTBAG_DEV_INITIAL_ADMIN_EMAILS');
  });

  it('FOOTBAG_DEV_INITIAL_ADMIN_EMAILS is declared on web only in docker-compose.prod.yml', () => {
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const webEnv = normalizeEnv(overlay.services.web.environment);
    const workerEnv = normalizeEnv(overlay.services.worker.environment);
    const imageEnv = normalizeEnv(overlay.services.image.environment);
    expect(webEnv).toHaveProperty('FOOTBAG_DEV_INITIAL_ADMIN_EMAILS');
    expect(workerEnv).not.toHaveProperty('FOOTBAG_DEV_INITIAL_ADMIN_EMAILS');
    expect(imageEnv).not.toHaveProperty('FOOTBAG_DEV_INITIAL_ADMIN_EMAILS');
  });
});

/**
 * Committed per-environment sizing files against the overlay's fallbacks.
 *
 * Long-term contract: the ceiling a deployed container actually runs under comes
 * from the committed `docker/env/<environment>.env`, which the deploy seeds into
 * the host's runtime env, and the overlay's `${VAR:-default}` expressions are the
 * staging sizing used only where that file omits a key. The two halves are
 * restated by hand wherever the deployment is described, and nothing compares
 * them, so a retune that moves one and not the other ships unnoticed.
 */

/** Parse a committed `KEY=value` env file. Blank lines and comments are skipped. */
function loadEnvFile(relPath: string): Record<string, string> {
  const absPath = path.resolve(__dirname, '../..', relPath);
  const out: Record<string, string> = {};
  for (const rawLine of readFileSync(absPath, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** A docker memory size (`512M`, `2G`) as a number of megabytes. */
function megabytes(size: string): number {
  const match = /^(\d+)([MG])?$/.exec(size.trim());
  if (!match) throw new Error(`unparseable memory size: ${size}`);
  return Number(match[1]) * (match[2] === 'G' ? 1024 : 1);
}

/** The literal a `${VAR:-default}` compose expression falls back to. */
function composeDefault(expr: string | undefined): string | undefined {
  const match = /^\$\{[A-Z_][A-Z0-9_]*:-([^}]*)\}$/.exec(expr ?? '');
  return match ? match[1] : undefined;
}

// The allocation the 4GB production host is designed around: 1,920M of ceilings
// against 4GB of RAM, so every limit can be held at once with the host's own
// headroom intact. Pinned as literals because the same four numbers are restated
// by hand wherever the deployment is described, and this is the only check that
// they still match what ships. A failure means one of exactly two things: the
// deployment was retuned, and every statement of the allocation has to move with
// it, or the committed file drifted and the file is the wrong half.
const PRODUCTION_MEMORY_LIMITS: Record<string, string> = {
  NGINX_MEMORY_LIMIT: '128M',
  WEB_MEMORY_LIMIT: '512M',
  WORKER_MEMORY_LIMIT: '384M',
  IMAGE_MEMORY_LIMIT: '896M',
};

const MEMORY_LIMIT_BY_SERVICE: Record<string, string> = {
  nginx: 'NGINX_MEMORY_LIMIT',
  web: 'WEB_MEMORY_LIMIT',
  worker: 'WORKER_MEMORY_LIMIT',
  image: 'IMAGE_MEMORY_LIMIT',
};

describe('committed per-environment sizing files', () => {
  it('production carries the four memory ceilings the 4GB host is sized for', () => {
    const prod = loadEnvFile('docker/env/production.env');
    for (const [key, expected] of Object.entries(PRODUCTION_MEMORY_LIMITS)) {
      expect(prod[key], `production ${key}`).toBe(expected);
    }
  });

  it('no overlay fallback is tighter than the value staging runs', () => {
    // The fallbacks exist so the small host boots with no overrides at all, and
    // staging is free to clamp tighter than one, which it does. What it must
    // never do is need more: a staging value above its fallback means any host
    // that omits the key runs a ceiling smaller than the one staging proved it
    // needs, and the container dies on a size nobody chose.
    const overlay = loadCompose('docker/docker-compose.prod.yml');
    const staging = loadEnvFile('docker/env/staging.env');
    for (const [service, key] of Object.entries(MEMORY_LIMIT_BY_SERVICE)) {
      const fallback = composeDefault(
        overlay.services[service].deploy?.resources?.limits?.memory,
      );
      expect(fallback, `${service} limit declares a fallback`).toBeDefined();
      if (staging[key] === undefined) continue;
      expect(
        megabytes(staging[key]),
        `staging ${key} (${staging[key]}) within its fallback (${fallback})`,
      ).toBeLessThanOrEqual(megabytes(fallback as string));
    }
  });

  it('production overrides the encoder preset only; staging clamps all three', () => {
    // Both hosts have two vCPUs, so production overrides the preset: at x264's
    // own default the encoder cannot finish a file at the accepted size limit
    // inside its time budget. It overrides nothing else, because thread count
    // and lookahead depth are memory-and-parallelism clamps the 4GB host does
    // not need, while the 512M staging host needs all three.
    const prod = loadEnvFile('docker/env/production.env');
    const staging = loadEnvFile('docker/env/staging.env');
    expect(prod.VIDEO_X264_PRESET, 'production preset override').toBeTruthy();
    expect(prod.VIDEO_X264_THREADS, 'production thread override').toBeUndefined();
    expect(prod.VIDEO_X264_RC_LOOKAHEAD, 'production lookahead override').toBeUndefined();
    expect(staging.VIDEO_X264_PRESET, 'staging preset clamp').toBeTruthy();
    expect(staging.VIDEO_X264_THREADS, 'staging thread clamp').toBeTruthy();
    expect(staging.VIDEO_X264_RC_LOOKAHEAD, 'staging lookahead clamp').toBeTruthy();
  });
});
