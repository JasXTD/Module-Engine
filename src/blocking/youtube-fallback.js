/* Isolated-world fallback for positively marked YouTube video ads. */
(() => {
  'use strict';
  const PLAYER = '.html5-video-player';
  const AD_PLAYER = PLAYER + ':is(.ad-showing,.ad-interrupting)';
  const SKIP = '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern';
  const EVENTS = ['loadedmetadata', 'durationchange', 'loadeddata', 'playing', 'timeupdate', 'progress', 'emptied'];

  function create({ document: doc = document, onSkipped = () => {} } = {}) {
    const win = doc.defaultView, saved = new Map();
    const { closest, querySelector } = win.Element.prototype;
    let enabled = false, observer;
    const marked = player => player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'));

    function observe() {
      // Change the filter in place so queued player mutations survive. The
      // browser need not deliver every progress animation outside an ad.
      observer.observe(doc, { subtree: true, childList: true, attributes: true,
        attributeFilter: saved.size ? ['class', 'hidden', 'disabled', 'aria-disabled', 'style'] : ['class'] });
    }

    function restore(video, confirmed = false) {
      const state = saved.get(video);
      if (!state) return;
      saved.delete(video);
      if (enabled && !saved.size) observe();
      // Media setters can throw during teardown. Restore each owned change
      // independently and leave newer player/user values intact.
      try { if (state.rateChanged && video.playbackRate === 16) video.playbackRate = state.rate; } catch {}
      try { if (state.muteChanged && video.muted) video.muted = state.muted; } catch {}
      if (confirmed && state.acted) onSkipped();
    }

    function inspect(video) {
      const player = video.closest(PLAYER);
      if (!enabled || !video.isConnected || !marked(player)) {
        restore(video, enabled && video.isConnected && Boolean(player) && !marked(player));
        return;
      }
      let state = saved.get(video);
      if (!state) {
        if (saved.size >= 32) return;
        state = { muted: video.muted, rate: video.playbackRate, buttons: new WeakSet(), acted: false };
        saved.set(video, state);
        if (saved.size === 1) observe();
        try { if (!video.muted) { video.muted = true; state.muteChanged = video.muted; } } catch {}
        try { if (video.playbackRate !== 16) { video.playbackRate = 16; state.rateChanged = video.playbackRate === 16; } } catch {}
      }
      // Prefer an actual usable skip control. Hidden or disabled controls cannot
      // establish a skip, and clicking must not also seek a newly resumed video.
      for (const button of player.querySelectorAll(SKIP)) {
        const style = win.getComputedStyle(button);
        if (button.disabled || button.getAttribute('aria-disabled') === 'true' || !button.getClientRects().length ||
            style.visibility === 'hidden' || style.visibility === 'collapse' || style.display === 'none') continue;
        if (!state.buttons.has(button)) {
          state.buttons.add(button);
          try { button.click(); state.acted = true; } catch { state.buttons.delete(button); }
        }
        return;
      }
      // Never seek a live/unknown-length stream or outside an available range.
      // A later progress/duration event retries once the media is seekable.
      try {
        const duration = video.duration, ranges = video.seekable;
        if (Number.isFinite(duration) && duration > 0 && ranges.length &&
            ranges.end(ranges.length - 1) >= duration - 0.1 && video.currentTime < duration - 0.1) {
          video.currentTime = duration;
          state.acted = video.currentTime >= duration - 0.1;
        }
      } catch { /* A rejected seek must not strand the restore state or observer. */ }
    }

    function scan() {
      // Always revisit owned media, even if new preview players move it beyond
      // the discovery budget. This also releases detached/reclassified videos.
      const videos = new Set(saved.keys());
      const candidates = doc.querySelectorAll(AD_PLAYER + ' video');
      for (let i = 0; i < candidates.length && i < 32; i++) videos.add(candidates[i]);
      for (const video of videos) inspect(video);
    }
    function media(event) {
      if (event.target instanceof win.HTMLVideoElement) inspect(event.target);
    }
    function relevant(record) {
      // Until we own media, only a class change or the insertion of a
      // player/video can start an ad. Ignore progress styles and time text
      // before walking up the player tree. Keep observing late skip controls.
      if (record.type === 'attributes') {
        if (!saved.size) return record.attributeName === 'class' && closest.call(record.target, AD_PLAYER);
        return closest.call(record.target, PLAYER) || record.attributeName === 'class' &&
          Array.from(saved.keys()).some(video => record.target.contains(video));
      }
      if (saved.size && (record.removedNodes.length || record.target.nodeType === 1 && closest.call(record.target, PLAYER))) return true;
      // A newly mounted player cannot need intervention until it has media.
      for (const node of record.addedNodes) {
        if (node.nodeType === 1 && (node.localName === 'video' || querySelector.call(node, 'video'))) return true;
      }
      return false;
    }
    function setEnabled(value) {
      const next = value === true;
      if (next === enabled) return;
      enabled = next;
      if (enabled) {
        observer = new win.MutationObserver(records => { if (records.some(relevant)) scan(); });
        observe();
        for (const type of EVENTS) doc.addEventListener(type, media, true);
        scan();
      } else {
        observer?.disconnect(); observer = null;
        for (const type of EVENTS) doc.removeEventListener(type, media, true);
        for (const video of saved.keys()) restore(video);
      }
    }
    return Object.freeze({ setEnabled });
  }
  globalThis.BlockAdsYouTube = Object.freeze({ create });
})();
