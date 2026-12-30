// Canonical video-media shape consumed by the partials/video-facade.hbs
// click-to-play partial and by every service that surfaces a video tile.
//
// Producer-side: services build a VideoMedia from either hardcoded YouTube
// data (expandYouTubeVideo) or a DB row (expandVideoFromMediaItem). The shape
// is platform-aware: YouTube + Vimeo carry an iframe embed URL; S3 leaves
// videoEmbedUrl null because the click handler swaps in a native <video>.

import { startSecondsInVideoUrl } from '../lib/videoPlatforms';

export type VideoPlatform = 'youtube' | 'vimeo' | 's3';

export interface VideoMedia {
  videoPlatform: VideoPlatform;
  videoId: string;
  videoUrl: string;
  videoEmbedUrl: string | null;
  thumbnailUrl: string;
  videoTitle: string;
}

/** YouTube serves a picture of every video at an address made from its id. */
export function youTubeThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

export function expandYouTubeVideo(videoId: string, videoTitle: string): VideoMedia {
  const id = encodeURIComponent(videoId);
  return {
    videoPlatform: 'youtube',
    videoId,
    videoUrl: `https://www.youtube.com/watch?v=${id}`,
    videoEmbedUrl: `https://www.youtube-nocookie.com/embed/${id}?rel=0`,
    thumbnailUrl: youTubeThumbnailUrl(videoId),
    videoTitle,
  };
}

export interface VideoSourceRow {
  video_platform: VideoPlatform | string | null;
  video_id: string | null;
  video_url: string | null;
  thumbnail_url: string | null;
  caption?: string | null;
  // Required, so a caller whose query leaves the clip bounds out fails to compile
  // rather than playing every clip from the beginning.
  start_seconds: number | null | undefined;
  end_seconds: number | null | undefined;
}

export interface ExpandVideoOptions {
  constructURL?: (key: string) => string;
  videoTitle?: string;
}

// Where the embedded player starts and stops, null for the video's own beginning
// or end. The start a curator saved always wins, zero included, because it is the
// later and more deliberate choice; with none saved, the time in the address the
// curator pasted is the start. An end that is not after the start is dropped, or
// the player would stop before showing anything.
function clipBounds(row: VideoSourceRow): { start: number | null; end: number | null } {
  const start = (row.start_seconds ?? startSecondsInVideoUrl(row.video_url ?? '')) || null;
  const end = row.end_seconds && row.end_seconds > (start ?? 0) ? row.end_seconds : null;
  return { start, end };
}

// constructURL is required when video_platform is 's3'; omitting it throws.
// YouTube and Vimeo URLs are derived from video_id directly and need no callback.
export function expandVideoFromMediaItem(
  row: VideoSourceRow,
  options: ExpandVideoOptions = {},
): VideoMedia | null {
  if (!row.video_platform || !row.video_id) return null;
  const videoTitle = options.videoTitle ?? row.caption ?? '';
  const id = encodeURIComponent(row.video_id);
  const { start, end } = clipBounds(row);

  if (row.video_platform === 'youtube') {
    return {
      videoPlatform: 'youtube',
      videoId: row.video_id,
      videoUrl: row.video_url ?? `https://www.youtube.com/watch?v=${id}`,
      videoEmbedUrl: `https://www.youtube-nocookie.com/embed/${id}?rel=0`
        + (start ? `&start=${start}` : '') + (end ? `&end=${end}` : ''),
      thumbnailUrl: row.thumbnail_url ?? youTubeThumbnailUrl(row.video_id),
      videoTitle,
    };
  }
  if (row.video_platform === 'vimeo') {
    return {
      videoPlatform: 'vimeo',
      videoId: row.video_id,
      videoUrl: row.video_url ?? '',
      // Vimeo's player reads its start from the part after the #, and has no end.
      videoEmbedUrl: `https://player.vimeo.com/video/${id}` + (start ? `#t=${start}s` : ''),
      thumbnailUrl: row.thumbnail_url ?? '',
      videoTitle,
    };
  }
  if (row.video_platform === 's3') {
    if (!options.constructURL) {
      throw new Error('expandVideoFromMediaItem: constructURL required for s3 video');
    }
    return {
      videoPlatform: 's3',
      videoId: row.video_id,
      videoUrl: options.constructURL(row.video_id),
      videoEmbedUrl: null,
      thumbnailUrl: row.thumbnail_url ?? '',
      videoTitle,
    };
  }
  return null;
}
