/* Installed on demand in the top document's isolated world. The website
 * never gets an extension command channel or a reference to a model. */
(() => {
  'use strict';
  if (globalThis.ModuleEngineTranslator) return;
  const { open, translate, translatePassage, maxInput, describe, TranslationError } = ModuleEngineTranslation;
  const excluded = 'input,textarea,select,button,form,[contenteditable],[role="textbox"],script,style,noscript,template,pre,code,kbd,samp,svg,math,canvas,iframe,[hidden],[inert],[aria-hidden="true"],[translate="no" i],.notranslate';
  const blocks = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,dd,dt,td,th,figcaption';
  const inline = 'a,abbr,b,cite,em,i,mark,s,small,span,strong,sub,sup,u';
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  const originals = new Map();
  let listeners, panel, operation, picking = false, first = null, down = null, privateRange;
  let options = {};
  let follow = false, pendingPage, observer, refreshTimer;
  let idleModel, idleTimer;
  let viewport;
  const margin = 256;
  let notifications = true, notificationRevision = 0;
  const changed = new Set();

  // Removing a progress or completion notice must not abort the job, touch
  // the undo map or dismiss a selection, error or download consent prompt.
  function removePanel() {
    panel?.host.remove();
    panel = null;
  }

  function onPreferenceChange(message, sender) {
    if (sender.id !== chrome.runtime.id || message?.type !== 'TRANSLATOR_SETTINGS_CHANGED') return;
    if (typeof message.notifications === 'boolean') {
      notificationRevision++;
      notifications = message.notifications;
      if (!notifications && panel?.notice) removePanel();
    }
    if (options.serverId && (message.serverChanged || message.sitesChanged)) void recheckServer(message);
  }

  async function recheckServer(change) {
    const current = options;
    const { serverId, from, to } = current;
    const reply = await chrome.runtime.sendMessage({ type:'GET_TRANSLATOR_SETTINGS', serverId, from, to }).catch(() => null);
    if (!listeners || options !== current) return;
    if (!reply?.serverValid) { disable(); return; }
    if (change.sitesChanged && (follow || (originals.size && change.wasAutomatic)) && !reply.autoValid) {
      stopFollowing();
      dismiss();
      restore();
    }
  }

  function releaseIdleModel() {
    clearTimeout(idleTimer);
    idleModel?.session.destroy();
    idleModel = null;
  }

  function keepPageModel(model) {
    // Deduplicate the entire batch, but retain only a small set of recent
    // passages between views. The cache expires with its on-device session.
    const { results } = model;
    for (const [text, value] of results) {
      if (text.length + value.length > 1024) results.delete(text);
    }
    const oldest = results.keys();
    while (results.size > 256) results.delete(oldest.next().value);
    idleModel = model;
    idleTimer = setTimeout(releaseIdleModel, 30000);
  }

  function stopFollowing(notify = false) {
    releaseIdleModel();
    observer?.disconnect();
    observer = null;
    viewport?.disconnect();
    viewport = null;
    clearTimeout(refreshTimer);
    refreshTimer = null;
    changed.clear();
    if (follow && notify && globalThis.chrome?.runtime?.id) {
      chrome.runtime.sendMessage({ type:'TRANSLATOR_STOP' }).catch(() => null).then(reply => {
        if (!reply?.ok) console.warn('[Module Engine] Could not turn off automatic translation for this tab.');
      });
    }
    follow = false;
  }

  function scheduleRefresh() {
    if (!follow || !changed.size || refreshTimer || operation || picking || panel?.output.textContent) return;
    // Coalesce a view's render burst.
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (!follow || !changed.size || operation || picking || panel?.output.textContent || !alive()) return;
      const roots = changed.has(document.body) ? [document.body] : [...changed];
      changed.clear();
      void start(null, roots);
    }, 250);
  }

  function queueChange(node) {
    if (changed.size >= 256) {
      changed.clear();
      changed.add(document.body);
    } else if (!changed.has(document.body)) changed.add(node);
  }

  function watchPage() {
    if (observer) return;
    observer = new MutationObserver(records => {
      for (const record of records) {
        const nodes = record.type === 'characterData' ? [record.target] : record.addedNodes;
        for (const node of nodes) {
          if (node.nodeType === 3) {
            if (node.data === originals.get(node)?.after || !/\p{L}/u.test(node.data)) continue;
          } else if (node.nodeType !== 1 || node === panel?.host) continue;
          queueChange(node);
        }
      }
      scheduleRefresh();
    });
    observer.observe(document.documentElement, { childList:true, characterData:true, subtree:true });
  }

  function nearby(rect) {
    return rect.bottom >= -margin && rect.top <= innerHeight + margin &&
      rect.right >= -margin && rect.left <= innerWidth + margin;
  }

  function watchViewport() {
    if (viewport) return;
    // Only oversized pages defer distant passages. The browser reports when
    // they approach the viewport, without rescanning the DOM on every scroll.
    viewport = new IntersectionObserver((entries, source) => {
      if (source !== viewport) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        source.unobserve(entry.target);
        queueChange(entry.target);
      }
      scheduleRefresh();
    }, { rootMargin:margin + 'px' });
  }

  function restore(edits = originals) {
    for (const [node, { before, after, parent }] of edits) {
      // A framework or editor may have reused the same node in the meantime.
      if (node.ownerDocument === document && node.parentElement === parent && node.data === after &&
          !parent.isContentEditable && !parent.closest('form,button,[role="textbox"]')) node.data = before;
      originals.delete(node);
    }
  }

  function dismiss(cancel = false) {
    privateRange?.(null);
    privateRange = null;
    picking = false;
    first = down = null;
    if (pendingPage) {
      if (cancel) stopFollowing(true);
      restore();
      pendingPage = null;
    }
    operation?.abort();
    operation = null;
    removePanel();
    scheduleRefresh();
  }

  function disable() {
    stopFollowing();
    if (globalThis.chrome?.runtime?.id) {
      chrome.runtime.onMessage.removeListener(onPreferenceChange);
      chrome.runtime.onConnect.removeListener(readForExtension);
    }
    listeners?.abort();
    listeners = null;
    options = {};
    dismiss();
    restore();
  }

  function alive() {
    if (!listeners) return false;
    if (globalThis.chrome?.runtime?.id) return true;
    disable();
    return false;
  }

  function show(notice = false) {
    if (notice && !notifications) {
      removePanel();
      return;
    }
    if (panel) {
      panel.notice = notice;
      return;
    }
    const host = document.createElement('div');
    host.setAttribute('translate', 'no');
    host.style.setProperty('all', 'initial', 'important');
    const shadow = host.attachShadow({ mode: 'closed' });
    // Static markup only. Render user text and model output as text nodes.
    shadow.innerHTML = '<style>' +
      '*{box-sizing:border-box} [hidden]{display:none!important}' +
      'section{position:fixed;inset:auto 16px 16px auto;margin:0;width:min(370px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;' +
      'color-scheme:dark;color:#edf0f3;background:#15181d;border:1px solid #414853;border-radius:14px;box-shadow:0 10px 42px #0005;' +
      'padding:12px 15px 15px;font:14px/1.5 system-ui,sans-serif;text-align:left;direction:ltr}' +
      'header{display:flex;gap:8px;align-items:center;color:#c8f23a;font-size:12px;font-weight:600}' +
      'header:before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}' +
      'button{font:600 12px system-ui;cursor:pointer;padding:7px 12px;border:1px solid #464d59;border-radius:7px;color:#edf0f3;background:#22272f}' +
      'button:hover{background:#343b45}button:focus-visible{outline:2px solid #c8f23a;outline-offset:2px}' +
      '#close{margin-left:auto;padding:0;width:27px;height:27px;font-size:18px}' +
      '#status{margin:7px 0 0;color:#c1c8d0;font-size:13px;overflow-wrap:anywhere}' +
      '#text{white-space:pre-wrap;overflow-wrap:anywhere;max-height:45vh;overflow:auto;margin:10px 0 0;user-select:text;font-size:16px}' +
      '#action{margin-top:12px;background:#c8f23a;color:#161a08;border:0}' +
      '</style><section popover="manual" aria-label="Module Engine Translator" lang="en">' +
      '<header>Module Engine · Translator<button id="close" aria-label="Close or cancel">×</button></header>' +
      '<div role="status"><p id="status"></p><p id="text" dir="auto" hidden></p></div>' +
      '<button id="action" hidden></button></section>';
    const get = id => shadow.getElementById(id);
    panel = { host, notice, status: message => { get('status').textContent = message; }, output: get('text'), action: get('action') };
    get('close').addEventListener('click', event => { if (event.isTrusted) dismiss(true); });
    document.documentElement.append(host);
    shadow.querySelector('section').showPopover();
  }

  function offer(label, callback) {
    const button = panel.action;
    button.textContent = label;
    button.hidden = false;
    button.onclick = event => {
      if (!event.isTrusted || !alive()) return;
      button.hidden = true;
      button.onclick = null;
      callback();
    };
  }

  function selection() {
    const current = document.getSelection();
    if (!current || current.isCollapsed || current.rangeCount !== 1 || !document.body) return null;
    const range = current.getRangeAt(0);
    if (!document.body.contains(range.commonAncestorContainer)) return null;
    for (const node of [range.startContainer, range.endContainer]) {
      const el = node.nodeType === 1 ? node : node.parentElement;
      if (!el || el.closest(excluded)) return null;
    }
    return range.cloneRange();
  }

  // Scan a snapshot on explicit request. Ignore editable, hidden and protected
  // subtrees, keep formatting nodes intact, and yield on long documents.
  function* textNodes(range, roots) {
    for (const root of roots || [document.body]) {
      if (!root || !document.body?.contains(root)) continue;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      if (range) walker.currentNode = range.startContainer;
      if (walker.currentNode.nodeType === 3) yield walker.currentNode;
      for (let node; (node = walker.nextNode());) yield node;
    }
  }

  async function collect(range, signal, { roots, rescanning, snapshot, once } = {}) {
    const parts = [];
    const seen = roots && new Set();
    let count = 0, length = 0, previousBlock, sample = '', limited = false;
    if (roots) {
      for (const [node, edit] of originals) {
        if (!node.isConnected || node.data !== edit.after) originals.delete(node);
        else length += edit.before.length;
      }
    }
    for (const node of textNodes(range, roots)) {
      // Finish a one-time snapshot before the site can insert more nodes.
      // Continuous translation can yield and revisit later edits.
      if (++count % 512 === 0 && !once) {
        await new Promise(resolve => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
      if (count > 100000) {
        if (range) throw new TranslationError('This page is too large. Select a shorter passage.');
        limited = true;
        break;
      }
      if (range && range.comparePoint(node, 0) > 0) break;
      if (seen) {
        if (seen.has(node) || originals.get(node)?.after === node.data) continue;
        seen.add(node);
      }
      const el = node.parentElement;
      if (!el || !node.isConnected || el.closest(excluded) || (range && !range.intersectsNode(node))) continue;
      const text = range ? node.data.slice(node === range.startContainer ? range.startOffset : 0,
        node === range.endContainer ? range.endOffset : undefined) : node.data;
      if (!text || (!snapshot && !range && !/\p{L}/u.test(text))) continue;
      if (el.checkVisibility ? !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : !el.getClientRects().length) continue;
      if (range || snapshot) {
        length += text.length;
        if (snapshot && !range && (length > 300000 || parts.length >= 5000)) { limited = true; break; }
        if (range && length > 24000) throw new TranslationError('Select a shorter passage of up to 24,000 characters.');
        if (parts.length >= 5000) throw new TranslationError('This selection has too many separate pieces of text. Select a shorter passage.');
        const block = el.closest(blocks + ',div,section,article');
        if (!text.trim()) {
          if (parts.length && previousBlock === block) parts.push(' ');
          continue;
        }
        parts.push((parts.length && block !== previousBlock ? '\n\n' : '') + text.replace(/\s+/g, ' '));
        previousBlock = block;
      } else {
        const rect = el.getBoundingClientRect();
        if (viewport && !nearby(rect)) {
          viewport.observe(el);
          continue;
        }
        if (length + text.length > 300000 || parts.length + originals.size >= 5000) {
          if (once) { limited = true; break; }
          // Rebuild around the reader even if they started at the very end.
          // Reclaim distant undo entries only when the budget fills up.
          if (!rescanning && (!viewport || originals.size)) {
            watchViewport();
            // Read positions before writing any text to avoid repeated layouts.
            restore([...originals].filter(([, edit]) => !nearby(edit.parent.getBoundingClientRect())));
            return collect(null, signal, { roots:[document.body], rescanning:true });
          }
          limited = true;
          continue;
        }
        length += text.length;
        const visible = rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
        parts.push({ node, parent: el, before: text, visible });
        if (sample.length < 3000) sample += text.slice(0, 3000) + ' ';
      }
    }
    if (range || snapshot) {
      sample = parts.join('').trim();
      if (!/\p{L}/u.test(sample)) throw new TranslationError('No readable text found. Select ordinary page text.');
    }
    return { parts, sample, limited };
  }

  // A worker-opened port is pinned to this document. Only the popup can
  // request it. The private reader has a separate, input-only channel.
  function readForExtension(port) {
    if (port.name === 'ME_TRANSLATE_ONCE') {
      if (port.sender?.id !== chrome.runtime.id || port.sender.tab || window !== window.top) {
        port.disconnect();
        return;
      }
      function begin({ origin, serverId, from, to }) {
        port.onMessage.removeListener(begin);
        if (!alive() || follow || operation || picking || origin !== location.origin ||
            options.engine !== 'server' || !serverId || options.serverId !== serverId ||
            options.from !== from || options.to !== to) {
          port.disconnect();
          return;
        }
        void start(null, undefined, port);
      }
      port.onMessage.addListener(begin);
      return;
    }
    if (port.name !== 'ME_TRANSLATION_READER') return;
    if (port.sender?.id !== chrome.runtime.id || port.sender.url !== chrome.runtime.getURL('src/ui/translator/reader.html')) {
      port.disconnect();
      return;
    }
    const controller = new AbortController();
    let started = false, pick;
    port.onDisconnect.addListener(() => {
      controller.abort();
      if (pick && privateRange === pick) dismiss();
    });
    port.onMessage.addListener(async ({ mode, origin, serverId, from, to }) => {
      if (started || !alive() || options.engine !== 'server' || !serverId || options.serverId !== serverId ||
          origin !== location.origin || options.from !== from || options.to !== to || picking || operation ||
          !['selection','range','page'].includes(mode)) {
        port.disconnect();
        return;
      }
      started = true;
      const original = options;
      let reply;
      try {
        let range = mode === 'selection' ? selection() : null;
        if (mode === 'range') {
          dismiss();
          picking = true;
          show();
          panel.status('Click the first paragraph (A). Press Escape to cancel.');
          range = await new Promise(resolve => { privateRange = pick = resolve; });
          if (!range) {
            if (!controller.signal.aborted) port.postMessage({ cancelled:true });
            return;
          }
        }
        if (!range && mode !== 'page') throw new TranslationError('Select readable page text and try again.');
        const { sample, limited } = await collect(range, controller.signal, { snapshot:true });
        reply = original === options ? { text:sample, limited } : { cancelled:true };
      } catch (error) { reply = { error:describe(error) }; }
      if (!controller.signal.aborted) port.postMessage(reply);
    });
  }

  function isInline(el) {
    return el?.nodeType === 1 && el.matches(inline) && !el.matches('[lang],[dir],[role]') &&
      getComputedStyle(el).display === 'inline';
  }

  // Only cross the edges of consecutive inline elements. A break, skipped
  // subtree, different paragraph or language boundary ends the passage.
  function inlineGap(left, right) {
    while (!left.nextSibling) {
      left = left.parentElement;
      if (!isInline(left)) return null;
    }
    let next = left.nextSibling, gap = '';
    if (next.nodeType === 3 && next !== right && !next.data.trim()) {
      gap = ' ';
      next = next.nextSibling;
    }
    while (isInline(next)) next = next.firstChild;
    return next === right ? gap : null;
  }

  function passages(parts) {
    const groups = [];
    let group;
    for (const part of parts) {
      const previous = group?.parts.at(-1);
      let gap = null;
      // Allow four characters for each numbered boundary and one for a gap.
      if (previous && group.parts.length < 16 && group.length + part.before.length + 5 <= maxInput &&
          !/[.!?。！？]\s*$/u.test(previous.before) && !/[⟦⟧]/u.test(previous.before) && !/[⟦⟧]/u.test(part.before)) {
        gap = inlineGap(previous.node, part.node);
      }
      if (gap === null) {
        group = { parts:[], texts:[], length:0, visible:false };
        groups.push(group);
      }
      part.gap = gap;
      group.parts.push(part);
      group.texts.push((gap || '') + part.before);
      group.length += part.before.length + (gap === null ? 0 : 5);
      group.visible ||= part.visible;
    }
    return groups.sort((a, b) => b.visible - a.visible);
  }

  function applyPassage(group, values) {
    if (!alive()) return;
    // Never commit half of an outdated sentence. Only continuous mode
    // may queue edited text for a later pass.
    if (group.parts.some(({ node, parent, before, gap }, i) => node.data !== before || node.parentElement !== parent ||
        !document.body?.contains(node) || parent.closest(excluded) ||
        (i && inlineGap(group.parts[i - 1].node, node) !== gap))) {
      if (follow) {
        // Put the surviving nodes back together in original reading order.
        for (const { node } of group.parts) {
          changed.delete(node);
          if (node.isConnected) queueChange(node);
        }
      }
      return;
    }
    for (const [i, { node, parent, before }] of group.parts.entries()) {
      const after = before.replace(before.trim(), () => values[i]);
      if (before === after) continue;
      originals.set(node, { before, after, parent });
      node.data = after;
    }
  }

  // The worker owns chunking and retries for the fixed input. This document
  // keeps the original nodes for incremental display, cancellation and undo.
  function translateSnapshot(groups, port, { signal, status }) {
    let sent = false, index = 0;
    const cancelled = new TranslationError('Translation stopped. Open Module Engine to try again.');
    let visibility;
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      signal.addEventListener('abort', () => reject(signal.reason), { once:true });
      port.onDisconnect.addListener(() => { void chrome.runtime.lastError; reject(cancelled); });
      port.onMessage.addListener(({ values, error, rateLimited }) => {
        if (signal.aborted || index >= groups.length) return;
        if (error) { reject(Object.assign(new TranslationError(error), { rateLimited })); return; }
        const group = groups[index++];
        if (!Array.isArray(values) || values.length !== group.parts.length || values.some(value => typeof value !== 'string')) {
          reject(cancelled);
          return;
        }
        applyPassage(group, values);
        if (index === groups.length) resolve();
        else status('Translating page · ' + index + ' of ' + groups.length);
      });
      visibility = () => {
        if (document.hidden) {
          if (sent) dismiss(true);
        } else if (!sent) {
          sent = true;
          status('Translating page…');
          try { port.postMessage(groups.map(group => group.texts)); }
          catch { reject(cancelled); }
        }
      };
      document.addEventListener('visibilitychange', visibility);
      visibility();
    }).finally(() => document.removeEventListener('visibilitychange', visibility));
  }

  async function translatePage(parts, model, job) {
    // Form passages in reading order before prioritizing the viewport.
    const groups = passages(parts);
    if (job.once) return translateSnapshot(groups, job.once, job);
    for (const [index, group] of groups.entries()) {
      if (index % 20 === 0) {
        job.status('Translating page · ' + (index + 1) + ' of ' + groups.length);
        if (index) await new Promise(resolve => setTimeout(resolve, 0));
        job.signal.throwIfAborted();
      }
      const values = await translatePassage(model, group.texts, job.signal);
      job.signal.throwIfAborted();
      applyPassage(group, values);
    }
  }

  async function start(range, roots, once) {
    if (!roots) {
      dismiss(true);
      if (!range) restore();
      else show();
    }
    const controller = operation = new AbortController();
    if (!range) {
      pendingPage = controller;
      if (follow) watchPage();
    }
    const { signal } = controller;
    const status = message => {
      if (signal.aborted) return;
      if (!range && !roots && notifications && !panel) show(true);
      panel?.status(message);
    };
    const job = {
      signal, status, page: !range, once,
      requestActivation(message) {
        show();
        status(message);
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          offer('Continue', () => {
            if (!range) show(true);
            resolve();
          });
        });
      }
    };
    let model;
    try {
      // Pin the text before waiting for settings or displaying progress.
      const fixed = once ? await collect(null, signal, { once:true }) : null;
      if (!range && !roots) {
        const revision = notificationRevision;
        const saved = await chrome.runtime.sendMessage({ type:'GET_TRANSLATOR_SETTINGS' }).catch(() => null);
        signal.throwIfAborted();
        if (!saved?.ok) console.warn('[Module Engine] Could not read the translation preference. Showing page notifications.');
        if (revision === notificationRevision) notifications = saved?.notifications !== false;
      }
      if (!roots) status(range ? 'Reading selection…' : 'Reading page…');
      const { parts, sample, limited } = fixed || await collect(range, signal, { roots });
      signal.throwIfAborted();
      if (!parts.length) {
        if (limited) status('Some text exceeds the page limit. Select a shorter passage.');
        else if (viewport) status('Ready to translate as you scroll.');
        else if (!roots) status(once ? 'No readable text on this page.' : 'Waiting for readable text on this page…');
        return;
      }
      if (panel) panel.action.hidden = true;
      // A single pass keeps its model session in the worker. Continuous
      // page jobs can reuse a session here. Selections use their own.
      if (!once) {
        if (!range && idleModel) {
          clearTimeout(idleTimer);
          model = idleModel;
          idleModel = null;
        }
        const next = await open(sample, options, document.documentElement.lang, job, model);
        if (model && model !== next) model.session.destroy();
        model = next;
        signal.throwIfAborted();
        if (!model.session) {
          status('This text already appears to be in ' + names.of(options.to) + '.');
          return;
        }
      }
      const label = options.engine === 'server' ? 'Local LLM server' : options.engine === 'llm' ? 'Local LLM' : '';
      const language = once ? options.from : model.source;
      const source = language === 'auto' ? '' : names.of(language);
      const pair = [label, source].filter(Boolean).join(' · ') + ' → ' + names.of(options.to);
      if (range) {
        status('Translating selection…');
        const result = await translate(model.session, sample, signal);
        signal.throwIfAborted();
        if (!alive()) return;
        status(pair);
        panel.output.lang = options.to;
        panel.output.textContent = result;
        panel.output.hidden = false;
      } else {
        await translatePage(parts, model, job);
        signal.throwIfAborted();
        if (limited) status(pair + ' · Some text exceeds the page limit.');
        else if (viewport) status(pair + ' · Translating as you scroll');
        else status(originals.size ? pair + ' · Page translated' : 'No text needed changing.');
      }
    } catch (error) {
      if (!signal.aborted) {
        if (!range) {
          stopFollowing(true);
          if (!error?.rateLimited) restore();
        }
        show();
        status(describe(error));
      }
    } finally {
      once?.disconnect();
      if (model?.session && !range && follow && !signal.aborted) keepPageModel(model);
      else model?.session?.destroy();
      if (panel && !range && !signal.aborted && originals.size) {
        offer('Restore original', () => { stopFollowing(true); restore(); dismiss(); });
      }
      if (pendingPage === controller) pendingPage = null;
      if (operation === controller) operation = null;
      scheduleRefresh();
    }
  }

  function onDown(event) {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0 || !alive() || picking || event.target === panel?.host) return;
    if (options.engine === 'server') return;
    if (panel && !pendingPage) dismiss();
    if (event.target instanceof Element && !event.target.closest(excluded)) {
      down = { id: event.pointerId, x: event.clientX, y: event.clientY };
    }
  }

  function onUp(event) {
    if (!event.isTrusted || !down || down.id !== event.pointerId || !alive()) return;
    const origin = down;
    down = null;
    if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) < 3) return;
    const range = selection();
    if (range) void start(range);
  }

  function onClick(event) {
    if (!picking || !event.isTrusted || !alive() || event.target === panel.host || event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest(excluded)) return;
    const block = target.closest(blocks) || target.closest('div,section,article');
    if (!block || !document.body.contains(block)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!first?.isConnected) {
      first = block;
      panel.status('A selected. Scroll and click the last paragraph (B).');
      return;
    }
    const reverse = first.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_PRECEDING;
    const range = document.createRange();
    range.setStart(reverse ? block : first, 0);
    const last = reverse ? first : block;
    range.setEnd(last, last.childNodes.length);
    if (privateRange) {
      const finish = privateRange;
      privateRange = null;
      dismiss();
      finish(range);
      return;
    }
    void start(range);
  }

  function enable() {
    if (listeners) return;
    chrome.runtime.onMessage.addListener(onPreferenceChange);
    chrome.runtime.onConnect.addListener(readForExtension);
    listeners = new AbortController();
    const opts = { capture: true, signal: listeners.signal };
    window.addEventListener('pointerdown', onDown, opts);
    window.addEventListener('pointerup', onUp, opts);
    window.addEventListener('pointercancel', () => { down = null; }, opts);
    window.addEventListener('click', onClick, opts);
    window.addEventListener('keydown', event => {
      if (event.isTrusted && event.key === 'Escape' && (panel || pendingPage)) dismiss(true);
    }, opts);
    window.addEventListener('pagehide', event => { if (event.isTrusted) disable(); }, opts);
  }

  function run(command, next) {
    if (command === 'resume' && !listeners) {
      const { follow: auto, ...settings } = next;
      enable();
      options = settings;
      follow = auto && (settings.engine !== 'server' || settings.serverAuto === true);
      if (follow) void start(null);
    } else if (command === 'enable' || command === 'configure') {
      stopFollowing();
      if (command === 'enable') enable();
      dismiss();
      restore();
      options = next;
    } else if (command === 'disable') disable();
    else if (listeners && command === 'restore') { stopFollowing(); dismiss(); restore(); }
    else if (listeners && command === 'page' && (options.engine !== 'server' || next?.serverAuto === true)) {
      follow = true;
      void start(null);
    }
    else if (listeners && command === 'selection') {
      const range = selection();
      if (range) void start(range);
      else {
        dismiss();
        show();
        panel.status('Select text on this page and try again.');
      }
    } else if (listeners && command === 'range') {
      dismiss();
      picking = true;
      show();
      panel.status('Click the first paragraph (A). Press Escape to cancel.');
    }
    return {
      enabled: Boolean(listeners), working: Boolean(operation || picking), translated: originals.size > 0,
      selection: Boolean(listeners && selection()), follow, ...options
    };
  }
  globalThis.ModuleEngineTranslator = Object.freeze({ run });
})();
