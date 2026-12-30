/**
 * The curator's video upload (src/public/js/admin-curator-upload.js) sends the
 * video itself instead of letting the form post, so it must respect a form that
 * the hashtag box (src/public/js/tag-chips.js) has already stopped.
 */
// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const script = (name: string) => fs.readFileSync(path.resolve(__dirname, '../../src/public/js', name), 'utf8');

afterEach(() => { vi.unstubAllGlobals(); });

describe('admin-curator-upload.js with a refused hashtag', () => {
  // Defect caught: a curator's video is uploaded without a hashtag the box had
  // refused, while the page shows the refusal beside it.
  it('uploads nothing while the box refuses a hashtag, and uploads once it is corrected', () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', (url: string) => {
      fetched.push(String(url));
      return new Promise(() => { /* the upload itself is not under test */ });
    });
    // The box looks its hashtags up as they are added; nothing answers here.
    vi.stubGlobal('XMLHttpRequest', class {
      open(): void { /* unanswered */ }
      setRequestHeader(): void { /* unanswered */ }
      send(): void { /* unanswered */ }
    });
    document.body.innerHTML = `
      <form action="/admin/curator/upload" data-async-enabled>
        <input type="text" id="tags" name="tags" data-tag-chips data-tag-entry data-hashtag-kind="tags">
        <input type="radio" name="mediaType" value="video" checked>
        <div class="upload-tab-panel-video"><input type="file" name="mediaFile"></div>
        <input type="file" name="poster">
        <button type="submit">Upload</button>
      </form>`;
    const choose = (selector: string, file: File) =>
      Object.defineProperty(document.querySelector(selector)!, 'files', { value: [file] });
    choose('[name="mediaFile"]', new File(['v'], 'clip.mp4', { type: 'video/mp4' }));
    choose('[name="poster"]', new File(['p'], 'poster.jpg', { type: 'image/jpeg' }));
    for (const name of ['fold-token.js', 'tag-chips.js', 'admin-curator-upload.js']) {
      // eslint-disable-next-line no-new-func
      new Function(script(name))();
    }
    (window as unknown as { footbagFold: { useTable(m: Record<string, string>): void } }).footbagFold.useTable({});
    const box = document.getElementById('tags') as HTMLInputElement;
    const submit = () => document.querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    const uploads = () => fetched.filter((url) => url.startsWith('/admin/curator/upload/'));

    box.value = '#by_someone';
    submit();
    expect(uploads()).toEqual([]);

    box.value = '#golf';
    submit();
    expect(uploads()).toEqual(['/admin/curator/upload/sign']);
  });
});
