// Where an embedded video starts and stops. A curator's saved start wins; with
// none saved, the time written in the video's own address is the start. YouTube
// takes both bounds as embed parameters; Vimeo takes a start only, as a #t= part.
import { describe, expect, it } from 'vitest';
import { expandVideoFromMediaItem } from '../../src/services/videoMedia';

function embedUrl(
  platform: 'youtube' | 'vimeo',
  row: { url?: string | null; start?: number | null; end?: number | null } = {},
): string | null | undefined {
  return expandVideoFromMediaItem({
    video_platform: platform,
    video_id: platform === 'youtube' ? 'dQw4w9WgXcQ' : '143522157',
    video_url: row.url ?? null,
    thumbnail_url: null,
    start_seconds: row.start,
    end_seconds: row.end,
  })?.videoEmbedUrl;
}

const YT = 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0';
const VIMEO = 'https://player.vimeo.com/video/143522157';

describe('the clip times a curator saved', () => {
  // Defect caught: the player opens at the beginning of a long video, or runs on
  // past the clip, although the curator saved where the clip starts and ends.
  it('start and stop a YouTube player', () => {
    expect(embedUrl('youtube', { start: 12, end: 40 })).toBe(`${YT}&start=12&end=40`);
    expect(embedUrl('youtube', { start: 12 })).toBe(`${YT}&start=12`);
    expect(embedUrl('youtube', { end: 40 })).toBe(`${YT}&end=40`);
  });

  // Defect caught: a Vimeo clip opens at zero, or its address carries an end the
  // Vimeo player does not take.
  it('start a Vimeo player, which takes no end', () => {
    expect(embedUrl('vimeo', { start: 75, end: 90 })).toBe(`${VIMEO}#t=75s`);
    expect(embedUrl('vimeo', { end: 90 })).toBe(VIMEO);
  });

  // Defect caught: a video with no clip times gets an empty or zero parameter.
  it('add nothing when they are zero, empty or missing', () => {
    for (const none of [0, null, undefined]) {
      expect(embedUrl('youtube', { start: none, end: none }), String(none)).toBe(YT);
      expect(embedUrl('vimeo', { start: none, end: none }), String(none)).toBe(VIMEO);
    }
  });
});

describe('the time written in the video address', () => {
  // Defect caught: a curator who pasted a link to one moment of a video gets a
  // player that starts at zero.
  it.each([
    ['plain seconds', 'https://youtu.be/dQw4w9WgXcQ?t=103', 103],
    ['seconds with a unit', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=539s', 539],
    ['minutes and seconds', 'https://youtu.be/dQw4w9WgXcQ?t=1m43s', 103],
    ['hours, minutes and seconds', 'https://youtu.be/dQw4w9WgXcQ?t=1h2m3s', 3723],
    ['a start parameter', 'https://www.youtube.com/embed/dQw4w9WgXcQ?start=30', 30],
    ['a #t= part', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ#t=1m2s', 62],
  ])('starts the player there: %s', (_label, url, seconds) => {
    expect(embedUrl('youtube', { url })).toBe(`${YT}&start=${seconds}`);
  });

  it('starts a Vimeo player there', () => {
    expect(embedUrl('vimeo', { url: 'https://vimeo.com/143522157#t=1m2s' })).toBe(`${VIMEO}#t=62s`);
  });

  // Defect caught: an unreadable time breaks the player address or sends the
  // viewer to a moment nobody chose.
  it.each([
    ['zero', 'https://youtu.be/dQw4w9WgXcQ?t=0'],
    ['a word', 'https://youtu.be/dQw4w9WgXcQ?t=soon'],
    ['a clock time', 'https://youtu.be/dQw4w9WgXcQ?t=1:43'],
    ['an empty time', 'https://youtu.be/dQw4w9WgXcQ?t='],
    ['a negative time', 'https://youtu.be/dQw4w9WgXcQ?t=-5'],
    ['a fraction', 'https://youtu.be/dQw4w9WgXcQ?t=1.5'],
    ['a number too long to be a time', `https://youtu.be/dQw4w9WgXcQ?t=${'9'.repeat(30)}`],
    ['an address that is not one', 'youtu.be t=5'],
  ])('is ignored when it is %s', (_label, url) => {
    expect(embedUrl('youtube', { url })).toBe(YT);
  });

  // Defect caught: a curator corrects the start, or sets it to zero to play the
  // whole video, and the old address still decides.
  it('gives way to a saved start, including a saved zero', () => {
    const url = 'https://youtu.be/dQw4w9WgXcQ?t=103';
    expect(embedUrl('youtube', { url, start: 20 })).toBe(`${YT}&start=20`);
    expect(embedUrl('youtube', { url, start: 0 })).toBe(YT);
    expect(embedUrl('vimeo', { url: 'https://vimeo.com/143522157#t=62s', start: 0 })).toBe(VIMEO);
  });

  // Defect caught: a saved end earlier than the start in the address stops the
  // player before it shows anything.
  it('drops a saved end that is not after it', () => {
    expect(embedUrl('youtube', { url: 'https://youtu.be/dQw4w9WgXcQ?t=103', end: 60 })).toBe(`${YT}&start=103`);
  });
});
