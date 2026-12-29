// Sidecar JSON file model for curator URL-reference media (YouTube,
// Vimeo, TikTok, Instagram). Distinct from the file-paired sidecar schema in
// `curatorSidecar.ts`: URL-ref sidecars are standalone (no source
// binary), and carry platform metadata used by the seeder
// (`scripts/seed_fh_curator.py::_seed_one_sidecar`) to populate
// `media_items` rows.
//
// The 94 existing sidecars in `/curated/freestyle_tricks/` are the
// canonical example shape and validation target. Admin URL-ref upload
// + edit operations always write the DB; only on a developer machine
// before go-live, where sidecar writes are enabled, do they also write
// these sidecars. The seeder regenerates DB rows from sidecars on each
// run, so before go-live /curated/ is the source of truth that lives in
// git. At go-live /curated/ and the seeder are retired: the persistent DB
// becomes the source of truth.

import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { isVideoLinkPlatform, parseVideoLink, type VideoLinkPlatform } from './videoPlatforms';

export interface UrlSidecarData {
  videoUrl: string;
  videoPlatform: VideoLinkPlatform;
  title: string | null;
  sourceId?: string | null;
  thumbnailUrl?: string | null;
  startSeconds?: number | null;
  endSeconds?: number | null;
  externalUrl?: string | null;
  tags: string[];
}

export class UrlSidecarValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UrlSidecarValidationError';
  }
}

export const VIMEO_THUMBNAIL_MESSAGE =
  'A Vimeo video needs a thumbnail address that starts with https://i.vimeocdn.com/.';

// The refusal for a Vimeo thumbnail address, or null when it can be shown. A
// Vimeo thumbnail cannot be worked out from the video id, so the address is
// required, and the pages' image policy loads Vimeo pictures from this one host
// over https, so any other address would save and then show a broken picture.
export function vimeoThumbnailRefusal(thumbnailUrl: string | null | undefined): string | null {
  return thumbnailUrl?.startsWith('https://i.vimeocdn.com/') ? null : VIMEO_THUMBNAIL_MESSAGE;
}

// At least as strict as the seeder's `_seed_one_sidecar` validation rules, so a
// sidecar written here is loadable by the seeder without any further fixups.
export function validateUrlSidecarData(data: UrlSidecarData): void {
  if (!data.videoUrl || typeof data.videoUrl !== 'string') {
    throw new UrlSidecarValidationError('videoUrl is required.');
  }
  if (!isVideoLinkPlatform(data.videoPlatform)) {
    throw new UrlSidecarValidationError(
      `videoPlatform must be "youtube", "vimeo", "tiktok" or "instagram": got ${JSON.stringify(data.videoPlatform)}.`,
    );
  }
  if (parseVideoLink(data.videoUrl)?.platform !== data.videoPlatform) {
    throw new UrlSidecarValidationError(
      `videoUrl is not a ${data.videoPlatform} video link: got ${JSON.stringify(data.videoUrl)}.`,
    );
  }

  // Platform-conditional thumbnailUrl rule (DD §6.8 + seeder enforcement).
  // YouTube derives its thumbnail from the video id; TikTok and Instagram
  // items show their platform name and carry none.
  if (data.videoPlatform !== 'vimeo') {
    if (data.thumbnailUrl != null && data.thumbnailUrl !== '') {
      throw new UrlSidecarValidationError(
        `thumbnailUrl must NOT appear in a ${data.videoPlatform} sidecar.`,
      );
    }
  } else {
    const refusal = vimeoThumbnailRefusal(data.thumbnailUrl);
    if (refusal) throw new UrlSidecarValidationError(refusal);
  }

  if (!Array.isArray(data.tags) || data.tags.length === 0) {
    throw new UrlSidecarValidationError('tags must be a non-empty array.');
  }
  for (const tag of data.tags) {
    if (typeof tag !== 'string' || !tag.startsWith('#')) {
      throw new UrlSidecarValidationError(`tag must start with '#': got ${JSON.stringify(tag)}.`);
    }
    if (tag !== tag.toLowerCase()) {
      throw new UrlSidecarValidationError(`tag must be lowercase: got ${JSON.stringify(tag)}.`);
    }
    if (tag === '#curated') {
      throw new UrlSidecarValidationError(
        '#curated must NOT appear in sidecar tags; the seeder auto-prepends it at write time.',
      );
    }
  }
}

// Filename pattern: `<primary_slug>_<sha1(videoUrl)[:8]>.meta.json`, the
// prefix a slug by the site's one rule (`around_the_world_037d1575.meta.json`).
// Same URL → same filename → re-uploads overwrite cleanly (idempotent).
export function deriveUrlSidecarFilename(primarySlug: string, videoUrl: string): string {
  if (!primarySlug || !/^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(primarySlug)) {
    throw new UrlSidecarValidationError(
      `Primary slug must be lowercase letters, digits or underscores: got ${JSON.stringify(primarySlug)}.`,
    );
  }
  const hash = createHash('sha1').update(videoUrl).digest('hex').slice(0, 8);
  return `${primarySlug}_${hash}.meta.json`;
}

// Deterministic `media_items.id` for a URL-reference row, keyed on
// (videoPlatform, videoUrl). MUST stay identical to the Python seeder's
// `_url_ref_media_id` (scripts/seed_fh_curator.py): `media_<sha1("{platform}|{url}")[:24]>`.
// This formula is the cross-tool idempotency contract: the admin upload path
// and the pre-go-live seeder derive the same id from the same (platform, url),
// so a standalone seeder run upserts the same row instead of creating a
// duplicate. A unit test pins it against the seeder's output.
export function urlRefMediaId(videoPlatform: string, videoUrl: string): string {
  const hash = createHash('sha1').update(`${videoPlatform}|${videoUrl}`).digest('hex').slice(0, 24);
  return `media_${hash}`;
}

// Two-space JSON with trailing newline, matching the existing sidecar
// formatting so file diffs in git stay clean. Field order mirrors the
// sidecars on disk: videoUrl, videoPlatform, title, sourceId,
// thumbnailUrl, startSeconds, endSeconds, tags.
//
// What a clip is for is a tag, not a field here. It is the only
// categorisation a member sees, so it lives where a member can see it,
// and a clip may differ from others sharing its source.
export function formatUrlSidecarJson(data: UrlSidecarData): string {
  const ordered: Record<string, unknown> = {
    videoUrl: data.videoUrl,
    videoPlatform: data.videoPlatform,
  };
  if (data.title != null) ordered.title = data.title;
  if (data.sourceId != null) ordered.sourceId = data.sourceId;
  if (data.thumbnailUrl != null && data.videoPlatform === 'vimeo') {
    ordered.thumbnailUrl = data.thumbnailUrl;
  }
  if (data.startSeconds != null) ordered.startSeconds = data.startSeconds;
  if (data.endSeconds != null) ordered.endSeconds = data.endSeconds;
  if (data.externalUrl != null) ordered.externalUrl = data.externalUrl;
  ordered.tags = data.tags;
  return JSON.stringify(ordered, null, 2) + '\n';
}

export interface WriteUrlSidecarResult {
  filePath: string;
  filename: string;
  overwritten: boolean;
}

// Atomic write: temp file + rename. The directory must already exist
// (caller is responsible for ensuring `/curated/{category}/` is real,
// since category names are operator-controlled).
export async function writeUrlSidecarFile(
  baseDir: string,
  filename: string,
  json: string,
): Promise<WriteUrlSidecarResult> {
  const filePath = path.join(baseDir, filename);
  let overwritten = false;
  try {
    await fs.access(filePath);
    overwritten = true;
  } catch {
    // file does not exist; that's fine
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmpPath, json, { encoding: 'utf-8' });
  await fs.rename(tmpPath, filePath);
  return { filePath, filename, overwritten };
}

// Reads a sidecar JSON file and validates it against the same rules
// the seeder enforces. Throws UrlSidecarValidationError on schema
// violation (caller is expected to map this to ValidationError at the
// service boundary so the controller renders 422). Reads via fs/promises;
// any I/O error (ENOENT, permission denied) propagates as-is.
export async function readUrlSidecarFile(filePath: string): Promise<UrlSidecarData> {
  const raw = await fs.readFile(filePath, { encoding: 'utf-8' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new UrlSidecarValidationError(
      `${path.basename(filePath)}: malformed JSON: ${(err as Error).message}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UrlSidecarValidationError(
      `${path.basename(filePath)}: sidecar must be a JSON object.`,
    );
  }
  const data = parsed as UrlSidecarData;
  validateUrlSidecarData(data);
  return data;
}

// Unlink a sidecar file. ENOENT-tolerant so callers can use it as part
// of best-effort cleanup after a DB delete commits.
export async function deleteUrlSidecarFile(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    throw err;
  }
}

// Locates the sidecar file that produced a given media_items row, by
// matching the row's (video_platform, video_url) against sidecars on
// disk. Returns null for rows that are not URL-ref-backed (photo, s3
// video) or when no sidecar can be located.
//
// Resolution strategy: the seeder's filename rule is
// `<primarySlug>_<sha1(videoUrl)[:8]>.meta.json` (see
// deriveUrlSidecarFilename). Glob `<curatedRootDir>/<category>/*_<hash8>.meta.json`
// across all categories, parse each candidate, and return the first
// whose videoUrl + videoPlatform match the row. The verify step
// defends against the slim risk of an 8-char hash collision and
// against stale files left behind by manual edits.
export async function resolveSidecarForRow(
  curatedRootDir: string,
  row: { video_platform: string | null; video_url: string | null },
): Promise<string | null> {
  if (!isVideoLinkPlatform(row.video_platform)) return null;
  if (!row.video_url) return null;
  const hash8 = createHash('sha1').update(row.video_url).digest('hex').slice(0, 8);

  let categories: string[];
  try {
    const entries = await fs.readdir(curatedRootDir, { withFileTypes: true });
    categories = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return null;
  }

  for (const category of categories) {
    const dir = path.join(curatedRootDir, category);
    let files: string[];
    try {
      files = await fs.readdir(dir);
    } catch {
      continue;
    }
    const candidates = files.filter(
      (f) => f.endsWith(`_${hash8}.meta.json`),
    );
    for (const filename of candidates) {
      const filePath = path.join(dir, filename);
      try {
        const data = await readUrlSidecarFile(filePath);
        if (data.videoUrl === row.video_url && data.videoPlatform === row.video_platform) {
          return filePath;
        }
      } catch {
        // malformed candidate; skip and keep searching
      }
    }
  }

  return null;
}
