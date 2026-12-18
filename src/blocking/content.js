/**
 * Module Engine — Cosmetic Filter & Malvertising Overlay Blocker
 * Hides leftover ad containers, sponsored widgets, and deceptive ad overlays.
 * Respects per-site whitelist and global toggle immediately.
 */

(() => {
  const api = typeof browser !== "undefined" ? browser : chrome;
  let evaluation = 0;
  let pageSuspended = false;
  let popupGuardRequested = false;
  let popupGuardRequesting = false;
  // Scriptlet filters start once per document, from its first answered request.
  let scriptletsAsked = false;
  let scriptletsAsking = false;
  const proceduralShield = BlockAdsProcedural.create({
    document,
    isAlive: () => { try { return Boolean(api.runtime.id); } catch { return false; } },
    onProblem: (kind, error) => {
      if (kind === 'error') console.error('[Module Engine] Advanced page hiding failed:', error);
      else if (kind === 'limit') console.warn('[Module Engine] Advanced page hiding stopped for this frame.',
        error.message, 'CSS and network filtering remain active.');
      else console.warn('[Module Engine] Advanced page hiding: Some filters are unsupported by this browser.');
      try {
        api.runtime.sendMessage({ type: 'LOG_EVENT', event: `procedural-filter-${kind}`,
          ...(kind === 'limit' ? { budget: error.budget } : {}) }).catch(() => {});
      } catch {}
    }
  });
  const redditPolicies = BlockAdsReddit.policiesFor({ document });
  const buttonShield = BlockAdsButtons.create({ document,
    isAlive: () => { try { return Boolean(api.runtime.id); } catch { return false; } },
    onProblem: error => console.warn('[Module Engine] Button protection stopped:', error.message)
  });
  const overlayShield = BlockAdsOverlays.create({ document,
    isAlive: () => { try { return Boolean(api.runtime.id); } catch { return false; } },
    onProblem: error => console.warn('[Module Engine] Prompt repair stopped:', error.message)
  });

  // Site-specific selectors apply only on their own site, so another site's
  // similarly named content is safe.
  const hostname = location.hostname.toLowerCase().replace(/\.$/, "");
  const onSite = domain => hostname === domain || hostname.endsWith(`.${domain}`);
  const onYouTube = onSite("youtube.com") || onSite("youtube-nocookie.com");

  // Fandom keeps these empty wrappers after its ad requests are blocked.
  const FANDOM_CSS = ".fandom-ad-wrapper { display: none !important; }";

  // YouTube serves these slots from its own hosts, so network rules leave them.
  const YOUTUBE_CSS = `
    #masthead-ad,
    #player-ads,
    ytd-ad-slot-renderer,
    ytd-rich-item-renderer:has(ytd-ad-slot-renderer),
    ytd-reel-video-renderer:has(ytd-ad-slot-renderer),
    ytd-in-feed-ad-layout-renderer,
    ytd-banner-promo-renderer,
    ytd-video-masthead-ad-v3-renderer,
    ytd-primetime-promo-renderer,
    ytd-display-ad-renderer,
    ytd-companion-slot-renderer,
    ytd-action-companion-ad-renderer,
    ytd-promoted-sparkles-web-renderer,
    ytd-promoted-sparkles-text-search-renderer,
    ytd-promoted-video-renderer,
    ytd-search-pyv-renderer,
    ytd-player-legacy-desktop-watch-ads-renderer,
    ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"],
    .ytp-ad-overlay-container,
    .ytp-ad-overlay-slot,
    ad-slot-renderer,
    ytm-promoted-sparkles-web-renderer,
    ytm-promoted-video-renderer,
    ytm-companion-ad-renderer,
    ytm-rich-item-renderer:has(ad-slot-renderer) {
      display: none !important;
    }
  `;
  const SITE_COSMETIC_CSS = onSite("fandom.com") ? FANDOM_CSS : onYouTube ? YOUTUBE_CSS : "";

  const COSMETIC_CSS = `
    /* Google & Programmatic Ad Containers */
    ins.adsbygoogle,
    [id^="div-gpt-ad"],
    [id^="google_ads_iframe"],
    [id^="google_ads_frame"],
    [data-google-query-id],
    [data-ad-slot],
    [data-ad-client],
    iframe[src*="doubleclick.net"],
    iframe[src*="googlesyndication.com"],
    iframe[src*="adnxs.com"],
    iframe[src*="criteo.com"],
    iframe[src*="amazon-adsystem.com"],
    iframe[src*="exoclick.com"],
    iframe[src*="propellerads.com"],
    iframe[src*="adsterra.com"],

    /* Sponsored Content & Chumbox Widgets */
    [id^="taboola-"],
    .trc_rbox_container,
    .OUTBRAIN,
    [data-widget-id^="outbrain"],
    [id^="mgid_"],
    [class*="mgid-widget"],
    .rc-wc,
    [id^="rc-widget-"],
    .zergnet-widget,

    /* Common Ad Placeholder Classes & Deceptive Malvertising Links */
    .ad-slot,
    .ad-leaderboard,
    .ad-sky,
    .pub_300x250,
    .pub_300x250m,
    .pub_728x90,
    .text-ad,
    .textAd,
    .text_ad,
    .text_ads,
    a[href*="propellerads.com"],
    a[href*="popads.net"],
    a[href*="adsterra.com"],
    a[href*="hilltopads.net"],
    a[href*="clickadu.com"],
    a[href*="adf.ly"] {
      display: none !important;
      visibility: hidden !important;
      height: 0 !important;
      min-height: 0 !important;
      max-height: 0 !important;
      overflow: hidden !important;
      pointer-events: none !important;
    }
  `;

  // Community list rules for this site, plus any generic selectors the bundled
  // stylesheets do not cover here. The builder already refused braces and
  // comments; a selector this browser cannot parse would void the whole rule, so
  // each is parsed first (querySelector also accepts "a, b" selector lists).
  // The result is cached: the same list arrives on every settings refresh.
  const probe = document.createDocumentFragment();
  let lastSelectors = null;
  let lastCss = "";
  function siteListCss(selectors) {
    const list = Array.isArray(selectors) ? selectors : [];
    const key = list.join("\n");
    if (key === lastSelectors) return lastCss;
    const valid = list.filter(selector => {
      try { probe.querySelector(selector); return typeof selector === "string"; } catch { return false; }
    });
    lastSelectors = key;
    lastCss = valid.length ? `\n${BlockAdsCosmetic.hidingCss(valid)}` : "";
    return lastCss;
  }

  // Bundled generic hiding arrives as registered stylesheets. Their companion
  // script runs after this one, so the first request is sent before this frame
  // knows whether they are here; all document-start scripts have run by
  // DOMContentLoaded, whose request states it. The sheets cannot be removed from
  // a loaded page, so a root attribute revokes them when a pause, switch or
  // exception now excludes this frame, and the reply then carries the generic
  // selectors that still apply. Only the document root controls this switch.
  const GENERIC_OFF = BlockAdsCosmetic.GENERIC_OFF_ATTRIBUTE;
  let staticSheets = globalThis.BlockAdsGenericStatic === true;
  let domReady = document.readyState !== "loading";
  let staticKnown = staticSheets || domReady;
  let staticAllowed = true;
  let staticAssumed = null;
  let watchedRoot;
  const rootObserver = new MutationObserver(syncRoot);
  function syncRoot() {
    const root = document.documentElement;
    if (pageSuspended || !root) return;
    if (staticSheets && root !== watchedRoot) {
      rootObserver.disconnect();
      rootObserver.observe(root, { attributes: true, attributeFilter: [GENERIC_OFF] });
      watchedRoot = root;
    }
    const revoked = staticSheets && !staticAllowed;
    if (revoked !== root.hasAttribute(GENERIC_OFF)) {
      if (revoked) root.setAttribute(GENERIC_OFF, "");
      else root.removeAttribute(GENERIC_OFF);
    }
  }
  function syncStaticSheets() {
    syncRoot();
    // A reply judged for the other case lacks, or repeats, the sheets' selectors.
    // Before DOMContentLoaded, its request corrects that; afterwards, ask once.
    if (domReady && staticKnown && staticAssumed !== null && staticAssumed !== staticSheets) {
      staticAssumed = null;
      void evaluateAndApply();
    }
  }
  globalThis.BlockAdsCosmeticShield = Object.freeze({
    staticReady() { staticSheets = staticKnown = true; syncStaticSheets(); },
    themeRemoved() { overlayShield.flush(); }
  });

  let shieldStyle = null, siblingObserver = null;
  function stopSiblingWatch() {
    siblingObserver?.disconnect();
    siblingObserver = null;
  }

  // One ID lookup per pending rule per mutation batch, without walking added
  // subtrees. Once a trigger appears the original CSS handles changes itself.
  function watchSiblings(style, pending) {
    const observer = new MutationObserver(() => {
      if (siblingObserver !== observer) return;
      if (!style.isConnected || style.ownerDocument !== document || !api.runtime.id) { stopSiblingWatch(); return; }
      const ready = [];
      for (const [selector, id] of pending) if (document.getElementById(id)) {
        pending.delete(selector);
        ready.push(selector);
      }
      if (!pending.size) stopSiblingWatch();
      if (ready.length) style.append("\n" + BlockAdsCosmetic.hidingCss(ready));
    });
    observer.observe(document, { subtree: true, childList: true, attributeFilter: ["id"] });
    siblingObserver = observer;
  }

  function applyCosmeticShield(state) {
    stopSiblingWatch();
    // Only update the element created in this isolated world.
    const existing = shieldStyle?.isConnected && shieldStyle.ownerDocument === document ? shieldStyle : null;
    if (!state.enabled) {
      existing?.remove();
      shieldStyle = null;
      return;
    }
    const exceptions = new Set(state.exceptions || []);
    // These bundled CSS blocks contain only a selector list and one declaration
    // block. Split the lists so site exceptions also cover our built-in selectors.
    const selectorsOf = css => css.replace(/\/\*[\s\S]*?\*\//g, "").split("{")[0].split(",").map(s => s.trim()).filter(Boolean);
    const base = state.disableGeneric ? [] : selectorsOf(COSMETIC_CSS).filter(selector => !exceptions.has(selector));
    // Retain the built-in visibility/size/pointer protections as well as display.
    // A site's own display rule must not undo the existing extra safeguards.
    const baseCss = base.length ? base.join(",\n") + COSMETIC_CSS.slice(COSMETIC_CSS.indexOf("{")) : "";
    const selectors = [...selectorsOf(SITE_COSMETIC_CSS), ...state.siteSelectors || [], ...state.genericSelectors || []];
    const pending = new Map();
    // In quirks mode CSS IDs can be case insensitive, unlike getElementById.
    // Beyond the watch budget let the browser match the remaining rules directly.
    const watch = document.compatMode === "CSS1Compat" && document.contentType === "text/html";
    const css = baseCss + siteListCss([...new Set(selectors)].filter(selector => {
      if (exceptions.has(selector)) return false;
      const id = watch && pending.size < 8 && BlockAdsCosmetic.siblingId(selector);
      if (!id || document.getElementById(id)) return true;
      pending.set(selector, id);
      return false;
    }));
    const style = existing || document.createElement("style");
    if (style.textContent !== css) style.textContent = css;
    if (!existing) {
      (document.head || document.documentElement)?.appendChild(style);
      shieldStyle = style;
    }
    if (pending.size && style.isConnected) watchSiblings(style, pending);
  }

  const youtubeFallback = onYouTube ? BlockAdsYouTube.create({ document, onSkipped: () => {
    // Report only after an attempted skip/seek is followed by the ad state ending.
    try { api.runtime.sendMessage({ type: 'LOG_EVENT', event: 'youtube-ad-skipped' }).catch(() => {}); } catch {}
  } }) : null;

  async function evaluateAndApply() {
    if (pageSuspended || document.prerendering) return;
    const version = ++evaluation;
    const installPopupGuard = !popupGuardRequested && !popupGuardRequesting;
    if (installPopupGuard) popupGuardRequesting = true;
    const installScriptlets = !scriptletsAsked && !scriptletsAsking;
    if (installScriptlets) scriptletsAsking = true;
    try {
      const state = await ModuleEnginePageRequests.settings({
        type: "GET_COSMETIC_STATE", installPopupGuard, ...(installScriptlets ? { installScriptlets: true } : {}),
        staticGeneric: staticSheets || (staticKnown ? false : null)
      });
      if (state?.cancelled || state?.deferred || pageSuspended) return;
      if (state?.popupGuard) popupGuardRequested = true;
      if (installScriptlets && state?.scriptletsDecided === true) scriptletsAsked = true;
      if (version !== evaluation) return;
      if (!state?.ok) throw new Error(state?.error || "No cosmetic filtering state returned.");
      youtubeFallback?.setEnabled(Boolean(state.ads));
      applyCosmeticShield(state);
      buttonShield.setEnabled(state.deceptiveButtons, state.maximumProtection);
      overlayShield.setRules([
        ...(state.enabled && !state.disableAll ? redditPolicies : []),
        state.notificationPrompts ? BlockAdsPrompts.notification : null,
        state.installPrompts ? BlockAdsPrompts.install : null
      ].filter(Boolean), state.maximumProtection && (state.notificationPrompts || state.installPrompts),
        state.maximumProtection && state.deceptiveButtons);
      proceduralShield.setRules(state.enabled && !state.disableAll && state.procedural !== false ? state.proceduralRules || [] : []);
      setAdSignScanning(Boolean(state.flag));
      staticAllowed = Boolean(state.enabled && state.genericStatic);
      staticAssumed = typeof state.staticAssumed === "boolean" ? state.staticAssumed : null;
      syncStaticSheets();
    } catch (error) {
      // Existing tabs may retain an invalidated context after extension reload.
      // Leave their current style intact and make the unavailable refresh visible.
      if (!pageSuspended) console.warn("[Module Engine] Cosmetic settings unavailable; reload this page:", error.message);
    } finally {
      if (installPopupGuard) popupGuardRequesting = false;
      if (installScriptlets) scriptletsAsking = false;
    }
  }

  // Flagging: report ad-looking page elements that were not hidden or blocked.
  // Runs once per page, in the top frame, a few seconds after load. The background
  // keeps only third-party addresses and decides nothing is blocked.
  const AD_SIZES = [[300, 250], [336, 280], [728, 90], [970, 90], [970, 250], [160, 600], [120, 600],
    [300, 600], [320, 50], [320, 100], [300, 50], [468, 60], [250, 250], [200, 200]];
  const AD_LABEL = /^(ad|ads|advertisement|sponsored|promoted|广告|廣告|赞助|贊助|推广|推廣)$/i;
  let flagScanDone = false;
  function scanForAdSigns() {
    if (flagScanDone || window !== window.top || !document.body) return;
    flagScanDone = true;
    const items = [];
    for (const frame of document.querySelectorAll("iframe[src]")) {
      const { width, height } = frame.getBoundingClientRect();
      if (AD_SIZES.some(([w, h]) => Math.abs(width - w) <= 2 && Math.abs(height - h) <= 2)) items.push({ url: frame.src, reason: "ad-size-frame" });
    }
    let checked = 0;
    for (const element of document.body.querySelectorAll("span, div, p, small, a, b, i, em, strong, label, ins")) {
      if (++checked > 3000 || items.length >= 20) break;
      if (element.childElementCount || !AD_LABEL.test(element.textContent.trim())) continue;
      // The labelled ad is usually a frame, link or image within a few levels.
      let box = element.parentElement;
      for (let depth = 0; box && depth < 3; depth++, box = box.parentElement) {
        const target = box.querySelector("iframe[src], a[href^='http'], img[src^='http']");
        if (target) { items.push({ url: target.src || target.href, reason: "ad-label" }); break; }
      }
    }
    if (items.length) {
      try { api.runtime.sendMessage({ type: "FLAG_CANDIDATES", items: items.slice(0, 20) }).catch(() => {}); } catch {}
    }
  }
  let flagScanScheduled = false;
  let flagScanTimer = null;
  let flagScanLoadListener = null;
  function armAdSignScan() {
    flagScanLoadListener = null;
    flagScanTimer = setTimeout(() => {
      flagScanTimer = null;
      flagScanScheduled = false;
      scanForAdSigns();
    }, 3000);
  }
  function scheduleAdSignScan() {
    // Settings are re-evaluated several times per page; schedule the scan once.
    if (flagScanDone || flagScanScheduled) return;
    flagScanScheduled = true;
    if (document.readyState === "complete") armAdSignScan();
    else {
      flagScanLoadListener = armAdSignScan;
      window.addEventListener("load", flagScanLoadListener, { once: true });
    }
  }
  function cancelAdSignScan() {
    if (flagScanTimer !== null) clearTimeout(flagScanTimer);
    if (flagScanLoadListener) window.removeEventListener("load", flagScanLoadListener);
    flagScanTimer = null;
    flagScanLoadListener = null;
    flagScanScheduled = false;
  }
  function setAdSignScanning(enabled) {
    if (enabled) scheduleAdSignScan();
    else cancelAdSignScan();
  }

  if (document.prerendering) document.addEventListener("prerenderingchange", event => {
    if (event.isTrusted && !document.prerendering) void evaluateAndApply();
  });
  evaluateAndApply();
  // Ask again once the document has parsed. A frame's document-start request can
  // see stale tab details (Firefox may still report the tab's blank or previous
  // URL), which the top page's pauses, prompt exceptions and the cross-origin
  // pop-up guard depend on. This also retries a failed request.
  document.addEventListener("DOMContentLoaded", () => {
    domReady = staticKnown = true;
    void evaluateAndApply();
  }, { once: true });
  function suspend() {
    pageSuspended = true;
    evaluation++;
    rootObserver.disconnect();
    watchedRoot = null;
    stopSiblingWatch();
    youtubeFallback?.setEnabled(false);
    proceduralShield.clear();
    overlayShield.clear();
    buttonShield.clear();
  }
  // Gecko can interrupt pagehide handlers as a tab closes. On Firefox 162+
  // release owned changes before a document swap instead. Pending requests
  // still cancel on pagehide, including frame removal without navigation.
  const leaveEvent = ModuleEnginePageRequests.cancelsOnPageHide && typeof PageSwapEvent === 'function' ? 'pageswap' : 'pagehide';
  window.addEventListener(leaveEvent, event => {
    if (event.isTrusted) suspend();
  });
  window.addEventListener('pageshow', event => {
    if (!event.isTrusted) return;
    // A child restored with its parent may not have navigated itself.
    if (event.persisted && !pageSuspended) suspend();
    pageSuspended = false;
    void evaluateAndApply();
  });

  api.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === api.runtime.id && message?.type === "PAGE_SETTINGS_CHANGED" && message.cosmetic) void evaluateAndApply();
  });
})();
