/**
 * Admin curator video upload — direct-to-S3 with progress.
 *
 * Three-step flow (DD §6.8):
 *   1. POST /admin/curator/upload/sign  -> presigned PUT URLs + jobId
 *   2. PUT video and poster directly to S3 (XHR to capture progress)
 *   3. POST /admin/curator/upload/finalize  -> redirect to status page
 *
 * Photo and video link uploads use the multipart form path. This script
 * intercepts the form submit only when mediaType=video (the video-file tab).
 *
 * Loaded via <script src> (CSP allows 'self'); no inline event handlers.
 */
(function () {
  'use strict';

  function $(selector, root) {
    return (root || document).querySelector(selector);
  }

  function readableSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function setStatus(el, text, kind) {
    if (!el) return;
    el.textContent = text;
    el.dataset.kind = kind || 'info';
  }

  async function fetchJson(url, body) {
    var res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    var text = await res.text();
    var data;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (!res.ok) {
      var msg = (data && data.error) || ('HTTP ' + res.status);
      var err = new Error(msg);
      // Carried so a caller can tell a request that will never succeed on a
      // repeat (a rejected file, a job that is not the caller's) from one that
      // failed on something transient behind the server.
      err.status = res.status;
      err.fieldErrors = (data && data.fieldErrors) || {};
      throw err;
    }
    return data;
  }

  // The source bytes are already in storage by the time finalize runs, so a
  // failure here must never send the admin back to pick the file again. A
  // server-side fault is retried a few times; if it still cannot get through,
  // the job stays queued and the browser goes to its status page rather than
  // to the form, because the worker collects every job still awaiting
  // transcode when it next starts. Only a fault the server owns is retried: a
  // rejection of the upload itself repeats identically and is raised at once.
  async function finalizeWithRetry(jobId) {
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetchJson('/admin/curator/upload/finalize', { jobId: jobId });
      } catch (err) {
        if (!err || typeof err.status !== 'number' || err.status < 500) throw err;
        await new Promise(function (resolve) { setTimeout(resolve, 2000); });
      }
    }
    return {
      statusUrl: '/admin/curator/upload/jobs/' + encodeURIComponent(jobId),
      queued: true,
    };
  }

  function putWithProgress(url, file, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      xhr.setRequestHeader('Content-Type', file.type);
      if (xhr.upload && onProgress) {
        xhr.upload.addEventListener('progress', function (ev) {
          if (ev.lengthComputable) onProgress(ev.loaded, ev.total);
        });
      }
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(new Error('Storage PUT failed: HTTP ' + xhr.status));
      };
      xhr.onerror = function () { reject(new Error('Storage PUT network error')); };
      xhr.send(file);
    });
  }

  // The server refuses an oversized file either way; this only saves the
  // curator the transfer. The cap comes from the form so the page, the check
  // and the server all state one number, and a missing attribute simply
  // disables the check rather than inventing a limit of its own.
  function overTheLimit(form, file) {
    var limit = parseInt(form.getAttribute('data-video-max-bytes'), 10);
    if (!file || !isFinite(limit) || limit <= 0) return null;
    if (file.size <= limit) return null;
    return 'That video is ' + readableSize(file.size) + '. The maximum is ' +
      readableSize(limit) + '. Pick a smaller file.';
  }

  function init() {
    // Selected by the endpoint it posts to, which the markup always carries. A
    // selector the markup lacks returns here and the enhancement never runs; in
    // S3-adapter mode the synchronous video route answers 410 Gone, which makes
    // binary video upload impossible rather than merely unenhanced.
    var form = $('form[action="/admin/curator/upload"]');
    if (!form) return;
    var statusEl = $('[data-async-status]', form);
    var progressEl = $('[data-async-progress]', form);
    var submitBtn = $('button[type="submit"]', form);
    var tagsErrorEl = $('[data-async-tags-error]', form);

    // A refusal about the hashtags is shown under their field, not beside the
    // button; an empty text clears it.
    function showTagsError(text) {
      if (!tagsErrorEl) return;
      tagsErrorEl.textContent = text;
      tagsErrorEl.hidden = !text;
    }

    // Scoped to the video panel throughout: the photo panel carries an input of
    // the same name, so an unscoped lookup finds whichever the markup happens to
    // place first and reports the curator's chosen video as missing.
    var videoPanelInput = $('.upload-tab-panel-video input[name="mediaFile"]', form);

    // Told at the moment of choosing rather than at submit, so the curator is
    // not left waiting on an upload the page already knows will be refused.
    if (videoPanelInput) {
      videoPanelInput.addEventListener('change', function () {
        var tooBig = overTheLimit(form, videoPanelInput.files && videoPanelInput.files[0]);
        if (tooBig) setStatus(statusEl, tooBig, 'error');
        else setStatus(statusEl, '', 'info');
      });
    }

    form.addEventListener('submit', async function (event) {
      // The hashtag box has stopped the form over a hashtag it cannot take.
      if (event.defaultPrevented) return;
      // Ahead of the media-type gate below, so the multipart path is guarded
      // too: that is the path where an oversized file would otherwise be sent
      // in full before the server could answer.
      var chosen = videoPanelInput && videoPanelInput.files && videoPanelInput.files[0];
      var refusal = overTheLimit(form, chosen);
      if (refusal) {
        event.preventDefault();
        setStatus(statusEl, refusal, 'error');
        return;
      }

      var mediaTypeInput = form.querySelector('input[name="mediaType"]:checked');
      var mediaType = mediaTypeInput ? mediaTypeInput.value : '';
      // The async S3 PUT flow runs only when the form opts in via
      // data-async-enabled (set by the controller in S3-adapter mode). In
      // local-adapter mode the attribute is absent, video uploads submit
      // as standard multipart, and the service writes the source bytes
      // plus a sidecar to /curated/{category}/ on the server side.
      if (mediaType !== 'video' || !form.hasAttribute('data-async-enabled')) {
        return;
      }
      event.preventDefault();

      var posterInput = form.querySelector('input[name="poster"]');
      function fieldValue(name) {
        var el = form.querySelector('[name="' + name + '"]');
        return el ? el.value : '';
      }

      var videoFile = chosen;
      var posterFile = posterInput && posterInput.files && posterInput.files[0];

      if (!videoFile) {
        setStatus(statusEl, 'Pick a video file before uploading.', 'error');
        return;
      }
      if (!posterFile) {
        setStatus(statusEl, 'Pick a poster image before uploading.', 'error');
        return;
      }

      submitBtn && (submitBtn.disabled = true);
      showTagsError('');
      setStatus(statusEl, 'Requesting upload URLs…', 'info');
      if (progressEl) progressEl.value = 0;

      try {
        var sign = await fetchJson('/admin/curator/upload/sign', {
          videoFilename: videoFile.name,
          videoContentType: videoFile.type,
          videoSizeBytes: videoFile.size,
          posterContentType: posterFile.type,
          posterSizeBytes: posterFile.size,
          // The rest of the form travels with the request, so the item keeps its
          // external URL and a gallery named on the form is made before the
          // bytes are sent, as on every other tab.
          caption: fieldValue('fileCaption'),
          tags: fieldValue('tags'),
          externalUrl: fieldValue('externalUrl'),
          galleryName: fieldValue('galleryName'),
          gallerySlug: fieldValue('gallerySlug'),
          gallerySort: fieldValue('gallerySort'),
          galleryExcludeTags: fieldValue('galleryExcludeTags'),
          galleryPreview: fieldValue('galleryPreview'),
        });

        setStatus(statusEl, 'Uploading video (' + readableSize(videoFile.size) + ')…', 'info');
        var videoLoaded = 0;
        var posterLoaded = 0;
        var totalBytes = videoFile.size + posterFile.size;
        function refreshProgress() {
          if (!progressEl) return;
          progressEl.max = totalBytes;
          progressEl.value = videoLoaded + posterLoaded;
        }

        await Promise.all([
          putWithProgress(sign.videoUrl, videoFile, function (loaded) {
            videoLoaded = loaded;
            refreshProgress();
          }),
          putWithProgress(sign.posterUrl, posterFile, function (loaded) {
            posterLoaded = loaded;
            refreshProgress();
          }),
        ]);

        setStatus(statusEl, 'Upload complete; queueing transcode…', 'info');
        var fin = await finalizeWithRetry(sign.jobId);
        if (fin.queued) {
          setStatus(
            statusEl,
            'The media worker is not answering. Your video is uploaded and will transcode when the worker returns; opening its status page…',
            'info',
          );
        } else {
          setStatus(statusEl, 'Transcode queued. Redirecting to status page…', 'success');
        }
        window.location.assign(fin.statusUrl);
      } catch (err) {
        var tagsError = err && err.fieldErrors && err.fieldErrors.tags;
        if (tagsError && tagsErrorEl) {
          setStatus(statusEl, '', 'info');
          showTagsError(tagsError);
          // The alert can be far above the button that was pressed.
          tagsErrorEl.scrollIntoView({ block: 'center' });
        } else {
          setStatus(statusEl, 'Upload failed: ' + (err && err.message ? err.message : String(err)), 'error');
        }
        submitBtn && (submitBtn.disabled = false);
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
