// Video facade: click-to-play with a single-active-player invariant.
// On activation we replace the facade anchor with a YouTube/Vimeo iframe
// or a native <video>. Activating any other facade tears down the prior
// player first, so the page never holds more than one live decoder or
// embed iframe -- the resource ceiling that triggers tab freezes when
// galleries accumulate players.
//
// Progressive enhancement: every facade is a real <a href="..."> in the
// template, so without JS, click opens the platform watch page (or the
// raw .mp4 for s3) in a new tab. Modified clicks (cmd/ctrl/shift/alt,
// non-primary buttons) fall through to the anchor here too.
(function () {
  'use strict';

  // At most one player is active per page.
  //   host    : the live <iframe> or <video>
  //   restore : the original facade anchor, detached, ready to swap back
  var active = null;

  function buildIframe(src, title) {
    var iframe = document.createElement('iframe');
    iframe.setAttribute('src', src);
    iframe.setAttribute('title', title || 'Video player');
    iframe.setAttribute('frameborder', '0');
    iframe.setAttribute('allow', 'accelerometer; autoplay; encrypted-media; gyroscope; picture-in-picture; fullscreen');
    iframe.setAttribute('allowfullscreen', '');
    iframe.className = 'video-facade-iframe';
    return iframe;
  }

  // Autoplay is a query parameter, so it goes ahead of any # part: a Vimeo start
  // time lives there, and only as the last thing in the address.
  function withAutoplay(src) {
    if (src.indexOf('autoplay=') !== -1) return src;
    var hashAt = src.indexOf('#');
    var base = hashAt === -1 ? src : src.slice(0, hashAt);
    var hash = hashAt === -1 ? '' : src.slice(hashAt);
    return base + (base.indexOf('?') === -1 ? '?' : '&') + 'autoplay=1' + hash;
  }

  function buildVideo(src, masked, label) {
    var video = document.createElement('video');
    video.setAttribute('src', src);
    video.setAttribute('aria-label', label || 'Video player');
    video.setAttribute('controls', '');
    video.setAttribute('autoplay', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('preload', 'metadata');
    video.className = 'video-facade-video';
    // Corrected mosaic clips carry a burnt-in caption a mask covers. Native video
    // fullscreen would fullscreen only the bare <video> and drop the mask, so it
    // is suppressed here; the page provides a wrapper-fullscreen control instead.
    if (masked) {
      video.setAttribute('controlsList', 'nofullscreen nodownload');
      video.setAttribute('disablePictureInPicture', '');
    }
    return video;
  }

  function teardown() {
    if (!active) return;
    var node = active.host;
    var restore = active.restore;
    try {
      if (node.tagName === 'VIDEO') {
        // Release the decoder synchronously rather than waiting for GC.
        try { node.pause(); } catch (e) {}
        node.removeAttribute('src');
        try { node.load(); } catch (e) {}
      } else if (node.tagName === 'IFRAME') {
        // about:blank forces YouTube/Vimeo to release their player
        // resources; bare removal leaves them lingering and is a known
        // memory-leak path for embedded players.
        try { node.setAttribute('src', 'about:blank'); } catch (e) {}
      }
    } finally {
      if (node.parentNode) node.replaceWith(restore);
      active = null;
    }
  }

  function activate(facade) {
    var platform = facade.getAttribute('data-platform') || 'youtube';
    var label    = facade.getAttribute('aria-label') || 'Video player';
    var embedUrl = facade.getAttribute('data-embed-url');
    var ytId     = facade.getAttribute('data-youtube-id');
    var videoSrc = facade.getAttribute('data-video-src');

    var replacement;
    if (platform === 'youtube') {
      var ytSrc = embedUrl
        || (ytId ? 'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(ytId) + '?rel=0' : null);
      if (!ytSrc) return;
      replacement = buildIframe(withAutoplay(ytSrc), label);
    } else if (platform === 'vimeo') {
      if (!embedUrl) return;
      replacement = buildIframe(withAutoplay(embedUrl), label);
    } else if (platform === 's3') {
      if (!videoSrc) return;
      replacement = buildVideo(videoSrc, !!facade.closest('.caption-mask-frame'), label);
    } else {
      return;
    }

    teardown();
    active = { host: replacement, restore: facade };
    facade.replaceWith(replacement);
    try { replacement.focus(); } catch (e) {}
  }

  function onClick(e) {
    if (e.defaultPrevented) return;
    if (e.button !== 0) return;
    // Modified clicks open-in-new-tab / save-link; let the anchor work.
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var t = e.target;
    while (t && t.nodeType === 1 && !(t.classList && t.classList.contains('video-facade'))) {
      t = t.parentNode;
    }
    if (!t || t.nodeType !== 1) return;
    e.preventDefault();
    activate(t);
  }

  document.addEventListener('click', onClick);
  // Free decoder/iframe resources when the user navigates away. pagehide
  // is the bfcache-friendly counterpart to unload; both fire reliably.
  window.addEventListener('pagehide', teardown);
})();
