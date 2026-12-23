/**
 * MediaStorageAdapter: interface + implementations + singleton getter for the
 * adapters layer. Abstracts media storage between environments. Staging and
 * production use S3 (`createS3MediaStorageAdapter`); development uses the
 * local filesystem (`createLocalMediaStorageAdapter`) with identical key
 * structure. Both implementations return relative `/media-store/{key}` URLs
 * from `constructURL`. The CloudFront
 * `/media-store/*` cache behavior routes to the S3 bucket via OAC (with a
 * viewer-request function stripping the prefix so S3 sees the bare key).
 * Deleting an object also clears it from that edge cache.
 * Services call the interface; the getter returns the configured
 * implementation based on `config.mediaStorageAdapter`.
 *
 * The `/media-store/` URL prefix is dedicated to binary storage and is
 * disjoint from the `/media` user-facing app section (routes `/media`,
 * `/media/:galleryId`, `/media/browse`). Handles photos, system-account
 * video bytes, and posters; the caller passes each object's content type so
 * it is stored and served under the correct MIME (defaulting to `image/jpeg`
 * for the photo path). Per DD §1.5.
 */
import { mkdir, writeFile, unlink, access, readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { randomUUID } from 'node:crypto';
import { config } from '../config/env';
import { awsRequestHandler } from './awsHttpTimeouts';

export interface MediaStorageAdapter {
  /**
   * Write data to the given storage key, creating directories as needed.
   * `contentType` is the object's MIME type, set on the stored object so the
   * CDN serves it correctly; it defaults to `image/jpeg` for the common photo
   * path, and callers writing other media (video bytes) pass the real type.
   */
  put(key: string, data: Buffer, contentType?: string): Promise<void>;

  /** Read the object at the given storage key into a Buffer. Throws if missing. */
  get(key: string): Promise<Buffer>;

  /**
   * Delete the object at the given storage key and clear it from the edge
   * cache. No-op for a key that does not exist. Same contract as `deleteMany`
   * with one key.
   */
  delete(key: string): Promise<void>;

  /**
   * Delete every object at the given keys, then clear all of them from the
   * edge cache in one request. Uploads are served `immutable` for a year, so a
   * deleted file would otherwise keep serving from the CDN long after the
   * object is gone. One request per act rather than one per file, because the
   * CDN accepts only about one wildcard clear a second. Resolves only once
   * every object is deleted and the clear is accepted; any failure rejects, and
   * a retry is safe because both steps are idempotent.
   */
  deleteMany(keys: readonly string[]): Promise<void>;

  /** Return a URL suitable for use in templates (e.g. `/media-store/{key}` or a CloudFront URL). */
  constructURL(key: string): string;

  /** Check whether an object exists at the given storage key. */
  exists(key: string): Promise<boolean>;

  /**
   * Return the stored object's size in bytes, or null when the key does not
   * exist. The presigned PUT cannot bind a size, so server-side gates (e.g.
   * the curator finalize step) use this to enforce per-type maxima against
   * the bytes actually uploaded rather than the client-reported hint.
   */
  headSize(key: string): Promise<number | null>;

  /**
   * Return a time-bounded signed URL the browser can use to PUT bytes directly
   * to storage. Used by the admin curator video upload flow so large source
   * bytes never traverse nginx or CloudFront. The browser's PUT must send a
   * `Content-Type` header matching the value passed here, since the signature
   * binds it.
   */
  generatePresignedPutUrl(
    key: string,
    contentType: string,
    expirationSeconds: number,
  ): Promise<string>;

  /**
   * Return a time-bounded signed URL that grants read access to a single object.
   * Used by the curator video transcode flow: the web container generates this
   * URL and hands it to the image-processor container, which fetches the source
   * bytes anonymously and re-uploads the transcoded result via a separate
   * presigned PUT URL. Keeps the image container free of AWS credentials.
   */
  generatePresignedGetUrl(
    key: string,
    expirationSeconds: number,
  ): Promise<string>;
}

export function createLocalMediaStorageAdapter(opts: {
  baseDir: string;
  // Read-only second lane checked on get/exists, never written by put() and
  // never touched by delete(). Lets dev serve curated media, which is built into a
  // separate dir from runtime uploads, without mixing the two lanes on disk.
  fallbackDir?: string;
}): MediaStorageAdapter {
  const { baseDir, fallbackDir } = opts;
  const adapter: MediaStorageAdapter = {
    async put(key: string, data: Buffer): Promise<void> {
      const filePath = path.join(baseDir, key);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, data);
    },
    async get(key: string): Promise<Buffer> {
      try {
        return await readFile(path.join(baseDir, key));
      } catch (err: unknown) {
        if (fallbackDir && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          return readFile(path.join(fallbackDir, key));
        }
        throw err;
      }
    },
    async delete(key: string): Promise<void> {
      // Write lane only. fallbackDir is the read-only curated lane (mirrors the
      // single S3 bucket on the read path); deleting from it here would let a
      // runtime delete reach curated bytes, which prod's single-namespace S3
      // delete never does. Keys are disjoint, so this also can't strand a
      // shadowed file.
      const filePath = path.join(baseDir, key);
      try {
        await unlink(filePath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    },
    // Development serves media straight from disk with no edge cache in front,
    // so deleting the files is the whole of the contract here.
    async deleteMany(keys: readonly string[]): Promise<void> {
      for (const key of keys) await adapter.delete(key);
    },
    constructURL(key: string): string {
      return `/media-store/${key}`;
    },
    async exists(key: string): Promise<boolean> {
      for (const dir of fallbackDir ? [baseDir, fallbackDir] : [baseDir]) {
        try {
          await access(path.join(dir, key));
          return true;
        } catch {
          // not in this lane; try the next
        }
      }
      return false;
    },
    async headSize(key: string): Promise<number | null> {
      for (const dir of fallbackDir ? [baseDir, fallbackDir] : [baseDir]) {
        try {
          return (await stat(path.join(dir, key))).size;
        } catch {
          // not in this lane; try the next
        }
      }
      return null;
    },
    // The async sign + S3 PUT + finalize curator video flow (DD §6.8) runs
    // only in S3-adapter mode. In local-adapter mode the admin upload form
    // omits its data-async-enabled opt-in, video uploads submit as standard
    // multipart, and the service writes a /curated/{category}/ sidecar pair
    // (DD §1.13). This stub URL is never PUT to at runtime in local mode;
    // it exists solely so the interface is satisfied for tests that assert
    // the call site without a real S3 client.
    async generatePresignedPutUrl(
      key: string,
      contentType: string,
      expirationSeconds: number,
    ): Promise<string> {
      const params = new URLSearchParams({
        'X-Amz-Algorithm': 'LOCAL-STUB',
        'X-Amz-Expires': String(expirationSeconds),
        'Content-Type': contentType,
      });
      return `/_local-presigned-put/${key}?${params.toString()}`;
    },
    // Mirrors generatePresignedPutUrl for the GET case. The image container's
    // /process/video-from-storage route rejects non-http URLs, so this stub is
    // never actually fetched at runtime in local-adapter mode. Exists to
    // satisfy the interface and to keep tests that assert the call site
    // independent of whether an S3 client is present.
    async generatePresignedGetUrl(
      key: string,
      expirationSeconds: number,
    ): Promise<string> {
      const params = new URLSearchParams({
        'X-Amz-Algorithm': 'LOCAL-STUB',
        'X-Amz-Expires': String(expirationSeconds),
      });
      return `/_local-presigned-get/${key}?${params.toString()}`;
    },
  };
  return adapter;
}

/**
 * The edge-cache paths that clear every stored key starting with `prefix`; a
 * whole key is its own prefix. The `/media-store/*` cache key includes the
 * query string and every emitted URL carries a `?v=` token, so a trailing
 * wildcard is the only way to reach every cached variant. The cache behaviour's
 * viewer-request function strips the `/media-store/` prefix, so the stripped
 * form is cleared as well.
 */
function edgePathsForPrefix(prefix: string): string[] {
  const encoded = encodeURI(prefix);
  return [`/media-store/${encoded}*`, `/${encoded}*`];
}

/**
 * The edge-cache paths that clear all of these keys. The CDN limits how many
 * wildcard paths may be in progress at once, so keys under one folder share
 * one pair of paths however many there are: one item's files share that item's
 * id, and a whole account's files share the member's folder. Keys with no
 * folder in common get a pair each, since a shared path would clear the site.
 */
function edgePathsForKeys(keys: readonly string[]): string[] {
  let shared = keys[0];
  for (const key of keys) {
    while (!key.startsWith(shared)) shared = shared.slice(0, -1);
  }
  return shared.includes('/') ? edgePathsForPrefix(shared) : keys.flatMap(edgePathsForPrefix);
}

export function createS3MediaStorageAdapter(opts: {
  bucket: string;
  /** The CloudFront distribution that serves the bucket at `/media-store/*`. */
  distributionId: string;
  region?: string;
  s3Client?: S3Client;
  cloudFrontClient?: CloudFrontClient;
}): MediaStorageAdapter {
  // requestChecksumCalculation: 'WHEN_REQUIRED' suppresses the SDK's default
  // CRC32 of an empty body for presigned PUT URLs. Default 'WHEN_SUPPORTED'
  // adds x-amz-checksum-crc32=AAAAAA== to the signed query string and forces
  // S3 to expect that exact checksum from the upload body. Browser PUTs of
  // arbitrary file bytes can't hit that, and the upload would fail with
  // checksum mismatch. Our normal put() call doesn't depend on auto-checksum
  // either; bucket integrity is covered by S3's stored ETag.
  const client =
    opts.s3Client ??
    new S3Client({
      ...(opts.region ? { region: opts.region } : {}),
      requestChecksumCalculation: 'WHEN_REQUIRED',
      requestHandler: awsRequestHandler(),
    });
  const bucket = opts.bucket;
  const distributionId = opts.distributionId;
  const cloudFront =
    opts.cloudFrontClient ??
    new CloudFrontClient({
      ...(opts.region ? { region: opts.region } : {}),
      requestHandler: awsRequestHandler(),
    });
  const adapter: MediaStorageAdapter = {
    async put(key: string, data: Buffer, contentType = 'image/jpeg'): Promise<void> {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: data,
          ContentType: contentType,
          CacheControl: 'public, max-age=31536000, immutable',
        }),
      );
    },
    async get(key: string): Promise<Buffer> {
      const res = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
      );
      const stream = res.Body as Readable;
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    },
    async delete(key: string): Promise<void> {
      await adapter.deleteMany([key]);
    },
    async deleteMany(keys: readonly string[]): Promise<void> {
      if (keys.length === 0) return;
      // S3 DeleteObject is idempotent: it returns success whether or not the
      // key existed. No special-case for a missing key.
      for (const key of keys) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      }
      const items = edgePathsForKeys(keys);
      await cloudFront.send(
        new CreateInvalidationCommand({
          DistributionId: distributionId,
          InvalidationBatch: {
            // Unique per request: CloudFront treats a repeated reference as
            // the same invalidation and would not clear the cache again.
            CallerReference: randomUUID(),
            Paths: { Quantity: items.length, Items: items },
          },
        }),
      );
    },
    constructURL(key: string): string {
      return `/media-store/${key}`;
    },
    async exists(key: string): Promise<boolean> {
      try {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (err: unknown) {
        if ((err as { name?: string }).name === 'NotFound') return false;
        throw err;
      }
    },
    async headSize(key: string): Promise<number | null> {
      try {
        const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return res.ContentLength ?? null;
      } catch (err: unknown) {
        if ((err as { name?: string }).name === 'NotFound') return null;
        throw err;
      }
    },
    async generatePresignedPutUrl(
      key: string,
      contentType: string,
      expirationSeconds: number,
    ): Promise<string> {
      // Bind Content-Type into the signed canonical request. Without this,
      // the SDK signs only the host header and a malicious uploader could
      // PUT arbitrary content types under the signed key. Browser must send
      // a matching Content-Type or S3 rejects the upload with SignatureMismatch.
      // Size is not bound; the /finalize HEAD enforces the per-type max before
      // the worker is asked to process the object.
      const command = new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentType: contentType,
      });
      return getSignedUrl(client, command, {
        expiresIn: expirationSeconds,
        signableHeaders: new Set(['content-type']),
      });
    },
    async generatePresignedGetUrl(
      key: string,
      expirationSeconds: number,
    ): Promise<string> {
      // No Content-Type binding for GET (S3 returns the stored object's type).
      // Used to hand the image container a read-only, time-bounded view of a
      // single object so the container can run without any AWS credentials.
      const command = new GetObjectCommand({ Bucket: bucket, Key: key });
      return getSignedUrl(client, command, { expiresIn: expirationSeconds });
    },
  };
  return adapter;
}

let singleton: MediaStorageAdapter | null = null;

export function getMediaStorageAdapter(): MediaStorageAdapter {
  if (singleton) return singleton;
  if (config.mediaStorageAdapter === 's3') {
    singleton = createS3MediaStorageAdapter({
      bucket: config.mediaStorageS3Bucket as string,
      distributionId: config.cloudFrontDistributionId as string,
      region: config.awsRegion,
    });
  } else {
    singleton = createLocalMediaStorageAdapter({
      baseDir: config.mediaDir,
      fallbackDir: config.curatedMediaDir,
    });
  }
  return singleton;
}

export function setMediaStorageAdapterForTests(adapter: MediaStorageAdapter): void {
  singleton = adapter;
}

export function resetMediaStorageAdapterForTests(): void {
  singleton = null;
}
