/* Native userscript lifecycle. This module owns no DNR or content-script rules. */
(() => {
  'use strict';
  const core = BlockAdsUserScriptCore, network = BlockAdsUserScriptNetwork, KEY = 'userscriptManager', PREFIX = 'blockads-user-';
  const errorText = error => error?.message || String(error);
  const clone = value => JSON.parse(JSON.stringify(value));
  const token = () => (crypto.randomUUID() + crypto.randomUUID()).replaceAll('-', '');
  const { granted } = core;
  const TAB_KEY = 'userscriptTabData';
  const FRAME_TIMEOUT = 2000;
  const VALUE_METHODS = Object.freeze({ get: 'getValue', set: 'setValue', delete: 'deleteValue', list: 'listValues',
    'window.focus': 'window.focus', 'window.close': 'window.close', 'window.postMessage': 'window.postMessage',
    mcpRegister: 'mcp', mcpResult: 'mcp', mcpReport: 'mcp',
    getTab: 'getTab', saveTab: 'saveTab', getTabs: 'getTabs',
    getMany: 'getValues', setMany: 'setValues', deleteMany: 'deleteValues', connect: null, diagnostic: null, menus: 'registerMenuCommand',
    request: 'xmlhttpRequest', abortRequest: 'xmlhttpRequest', openTab: 'openInTab', closeTab: 'openInTab', runIn: null, audio: 'audio',
    clipboard: 'setClipboard', notification: 'notification', notificationClick: 'notification', removeNotification: 'notification', download: 'download', abortDownload: 'download', cookie: 'cookie' });
  const VALUE_LIMITS = Object.freeze({ total: 64, script: 16, tab: 8 });
  function normalized(script) {
    return { id: script.id, matches: [...(script.matches || [])].sort(), excludeMatches: [...(script.excludeMatches || [])].sort(),
      includeGlobs: [...(script.includeGlobs || [])].sort(),
      runAt: script.runAt || 'document_idle', allFrames: Boolean(script.allFrames), world: script.world || 'USER_SCRIPT',
      worldId: script.worldId || '', js: script.js };
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // Chromium's storage returns object keys sorted, including nested GM values,
  // so storage readback is compared by content. Arrays keep their order: the
  // library's script order is the start order.
  const sortedKeys = (key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]])) : item;
  const sameStored = (a, b) => JSON.stringify(a, sortedKeys) === JSON.stringify(b, sortedKeys);
  const sortedScripts = scripts => scripts.map(normalized).sort((a, b) => a.id.localeCompare(b.id));
  const sortedWorlds = worlds => worlds.map(world => ({ worldId: world.worldId, messaging: Boolean(world.messaging),
    csp: world.csp || '' })).sort((a, b) => a.worldId.localeCompare(b.worldId));
  // log: records extension events, such as an update installed automatically.
  function create(api, { log } = {}) {
    network.configure(api);
    const controls = [], values = [], byScript = new Map(), byTab = new Map(), connections = new Map(), pendingMenus = new Set();
    const assetJobs = new Map(), requests = new Map(), tabs = new Map(), openingTabs = new Set(), tabRates = new Map();
    const sourceJobs = new Map(), frameProbes = new Map(), cookieJobs = new Map(), pendingTransfers = new Map();
    const diagnosticRates = new Map(), muteRates = new Map(), audioConnections = new Set();
    let admissions, loadingAdmissions;
    const pendingByScript = new Map();
    let diagnosticSink = null, diagnosticPending = 0;
    const actions = BlockAdsUserScriptActions.create(api, connection => connections.get(connection.id) === connection, activateNotification);
    // Scheduled checks and link interception only produce review data. Library
    // changes go through US_APPLY_SOURCE below, or through autoApply for an
    // update that asks for no new access.
    const updates = BlockAdsUserScriptUpdates.create(api, { network, apply: autoApply, log });
    let running = false, controlPending = 0, valuePending = 0, connectionPending = 0, lastError = '', boundEvent, boundConnect;
    const requestPaused = () => new Error('Userscripts are being paused. The request was not started.');
    // GM traffic cannot consume control capacity. A single runner still owns
    // all writes: controls take precedence after the active transaction finishes.
    function pump() {
      if (running) return;
      const task = controls.shift() || values.shift();
      if (!task) return;
      running = true;
      void Promise.resolve().then(task.work).then(task.resolve, task.reject).finally(() => {
        task.release(); running = false; pump();
      });
    }
    const schedule = (lane, work, release) => new Promise((resolve, reject) => {
      lane.push({ work, release, resolve, reject }); pump();
    });
    const enqueue = (work, { disable = false, script } = {}) => {
      if (controlPending >= 100) return Promise.reject(new Error('Userscript manager is busy. Try again shortly.'));
      // Interrupt matching work at admission, even behind a queued refresh.
      // If an earlier control is still activating the target, recheck at the head.
      const resume = disable && pauseTransfers(script);
      controlPending++;
      return schedule(controls, disable ? async () => {
        const finish = resume || pauseTransfers(script);
        try { return await work(); } finally { finish?.(); }
      } : work, () => { controlPending--; });
    };
    function validateValueRequest(message, sender) {
      if (sender?.id !== api.runtime.id || !Number.isInteger(sender.tab?.id) || !Number.isInteger(sender.frameId) ||
          !message || message.type !== 'US_VALUE' || !Object.hasOwn(VALUE_METHODS, message.operation) ||
          typeof message.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(message.id) ||
          typeof message.token !== 'string' || !/^[a-f0-9]{64}$/.test(message.token)) throw new Error('Invalid userscript storage request.');
      if (sender.userScriptWorldId !== undefined && sender.userScriptWorldId !== core.nativeId(message.id))
        throw new Error('Invalid userscript world.');
    }
    // Ports and one-shot GM messages share one cold read. No unauthenticated
    // request can claim a queue slot. Reconciliation wins over an older read,
    // and authorize() still rechecks persistent state and page scope on use.
    function loadAdmissions() {
      return loadingAdmissions ??= read().then(library => { admissions ??= activeScripts(library); })
        .finally(() => { loadingAdmissions = null; });
    }
    function checkToken(message) {
      const entry = admissions.get(message.id);
      if (entry?.token !== message.token)
        throw new Error('This userscript is inactive or its capability has expired. Reload the page.');
      return entry;
    }
    function connectionFor(message, sender) {
      const connection = connections.get(message.connectionId);
      if (!connection?.ready || connection.scriptId !== message.id || connection.token !== message.token ||
          !sameDocument(connection.sender, sender)) throw new Error('This userscript connection has expired.');
      return connection;
    }
    function checkStart(transfer) {
      if (transfer?.cancelled) throw new Error('Request aborted.');
      transfer?.signal.throwIfAborted();
    }
    async function enqueueValue(message, sender) {
      validateValueRequest(message, sender);
      const sink = diagnosticSink;
      if (!admissions) await loadAdmissions();
      const entry = checkToken(message);
      let transfer;
      const operation = message.operation;
      if (operation === 'request' || operation === 'download' || operation === 'abortRequest' || operation === 'abortDownload') {
        const connection = connectionFor(message, sender);
        if (!granted(connection.metadata, VALUE_METHODS[operation])) throw new Error('This userscript lacks the transfer grant.');
        const id = message.requestId;
        if (typeof id !== 'string' || !/^[0-9]{1,16}$/.test(id)) throw new Error('Invalid request ID.');
        // HTTP and downloads have independent ID sequences on each native port.
        const download = operation === 'download' || operation === 'abortDownload';
        const key = connection.id + (download ? ':download:' : ':request:') + id;
        if (operation === 'abortRequest' || operation === 'abortDownload') {
          // Only stop the caller's own work. Never queue behind that work,
          // require another free slot or start a second page scope check.
          const pending = pendingTransfers.get(key);
          if (pending) pending.cancelled = true;
          if (download) actions.abortDownload(connection, id);
          else requests.get(key)?.controller.abort();
          return { ok: true };
        }
        if (pendingTransfers.has(key)) throw new Error('This transfer is already pending.');
        // Keep the original pause signal even if saving a pause rolls back.
        transfer = { key, signal: entry.starts.signal, cancelled: false };
        checkStart(transfer);
      }
      if (message.operation === 'diagnostic') {
        if (sender.tab?.incognito !== false) return { ok: false };
        if (!sink) return Promise.resolve({ ok: false, error: 'Diagnostic capture is off.' });
        if (typeof message.message !== 'string' || message.message.length > 2048 || typeof message.stack !== 'string' || message.stack.length > 8192)
          throw new Error('Invalid userscript diagnostic.');
        const key = message.id + ':' + sender.tab.id, now = Date.now();
        for (const [id, rate] of diagnosticRates) if (rate.start + 30000 <= now) diagnosticRates.delete(id);
        const rate = diagnosticRates.get(key) || { start: now, count: 0 };
        if (diagnosticPending >= 8 || rate.count >= 10 || !diagnosticRates.has(key) && diagnosticRates.size >= 64)
          throw new Error('Diagnostic capture limit reached.');
        rate.count++; diagnosticRates.set(key, rate); diagnosticPending++;
        // A separate, bounded lane admission cannot consume GM or manager slots.
        // Capture the approval identity so queued work cannot enter a new session.
        return schedule(values, async () => {
          if (diagnosticSink !== sink) return { ok: false };
          const { script, pageURL } = await authorize(message, sender);
          if (diagnosticSink !== sink) return { ok: false };
          const url = new URL(pageURL);
          sink({ time: Date.now(), scriptId: script.id, revision: script.revision, name: core.parse(script.source).name,
            tabId: sender.tab.id, frameId: sender.frameId, url: url.origin + url.pathname, message: message.message, stack: message.stack });
          return { ok: true };
        }, () => { diagnosticPending--; });
      }
      if (message.operation === 'menus') {
        const connection = connectionFor(message, sender);
        // Automatic menu publication must not compete with a page's eight GM
        // value slots. One update per native connection and 64 overall bounds
        // this separate admission; controls still own the higher-priority lane.
        if (pendingMenus.size >= 64 || pendingMenus.has(connection.id)) throw new Error('Too many pending script menu updates.');
        pendingMenus.add(connection.id);
        return schedule(values, () => valueRequest(message, sender), () => { pendingMenus.delete(connection.id); });
      }
      const script = message.id, tab = sender.tab.id;
      if (valuePending >= VALUE_LIMITS.total || (byScript.get(script) || 0) >= VALUE_LIMITS.script ||
          (byTab.get(tab) || 0) >= VALUE_LIMITS.tab) throw new Error('Too many pending GM storage requests. Wait for earlier requests to finish.');
      if (transfer) pendingTransfers.set(transfer.key, transfer);
      valuePending++; byScript.set(script, (byScript.get(script) || 0) + 1); byTab.set(tab, (byTab.get(tab) || 0) + 1);
      const release = (counts, key) => {
        const remaining = counts.get(key) - 1;
        if (remaining) counts.set(key, remaining); else counts.delete(key);
      };
      return schedule(values, () => valueRequest(message, sender, transfer), () => {
        if (transfer) pendingTransfers.delete(transfer.key);
        valuePending--; release(byScript, script); release(byTab, tab);
      });
    }
    const read = async () => core.library((await api.storage.local.get([KEY]))[KEY]);
    async function access() {
      const granted = api.permissions?.contains ? await api.permissions.contains({ permissions: ['userScripts'] }) : false;
      if (!granted) return { available: false, denied: true, needsPermission: true, error: 'Allow userscript access to use this module.' };
      const native = api.userScripts;
      if (!native?.getWorldConfigurations || !native?.resetWorldConfiguration) {
        return { available: false, denied: true, needsPermission: false,
          error: 'Enable Allow User Scripts in this extension’s browser details, then refresh status. Isolated userscript worlds require a current browser.' };
      }
      try {
        const scripts = (await native.getScripts()).filter(script => script.id.startsWith(PREFIX));
        const worlds = (await native.getWorldConfigurations()).filter(world => world.worldId?.startsWith(PREFIX));
        return { available: true, denied: false, needsPermission: false, native, scripts, worlds, error: '' };
      } catch (error) {
        return { available: false, denied: /user.?scripts.*not available|allow user scripts|developer mode|permission/i.test(errorText(error)),
          needsPermission: false, error: 'Browser userscript access is unavailable: ' + errorText(error) };
      }
    }
    async function target(library) {
      const enabled = library.enabled ? library.scripts.filter(script => script.enabled) : [];
      for (const script of enabled) {
        try { await network.verify(script); }
        catch (error) { throw Object.assign(new Error(errorText(error)), { code: 'INVALID_SCRIPT_ASSETS' }); }
      }
      const policy = enabled.some(script => script.sourceURL) ? await updates.policy() : {};
      if (typeof api.userScripts?.execute !== 'function' && enabled.some(script => {
        const metadata = core.parse(script.source);
        return metadata.runIn.length || metadata.runAt === 'context_menu';
      })) throw new Error('@run-in and manual runs require browser support for document-targeted userscripts.');
      return { scripts: enabled.flatMap(script => core.registrations(script, library.scripts.indexOf(script), policy)), worlds: enabled.filter(script => core.nativeWorld(core.parse(script.source)) === 'USER_SCRIPT')
        .map(script => ({ worldId: core.nativeId(script.id), messaging: core.needsMessaging(core.parse(script.source)), csp: "script-src 'self'; object-src 'none'" })) };
    }
    function retainedRegistrations(current, desired) {
      const count = Math.min(current.scripts.length, desired.scripts.length);
      if (!count) return 0;
      if (current.scripts.length === desired.scripts.length) {
        return same(sortedScripts(current.scripts), sortedScripts(desired.scripts)) ? count : 0;
      }
      // Only append or trim complete scripts. Rebuild on changes in the middle
      // so Chromium's ordinal IDs and Firefox's registration order still agree.
      const [shorter, longer] = current.scripts.length === count ? [current, desired] : [desired, current];
      if (!same(sortedScripts(shorter.scripts), sortedScripts(longer.scripts.slice(0, count)))) return 0;
      // A page guard or bootstrap (-0) must stay with its runner (bare ID or -1).
      const owner = script => script.id.replace(/-[01]$/, '');
      const retained = new Set(shorter.scripts.map(owner));
      if (longer.scripts.slice(count).some(script => retained.has(owner(script)))) return 0;
      const ids = new Set(shorter.scripts.map(script => script.worldId).filter(Boolean));
      const worlds = longer.worlds.filter(world => ids.has(world.worldId));
      if (worlds.length !== ids.size || !same(sortedWorlds(shorter.worlds), sortedWorlds(worlds))) return 0;
      return count;
    }
    async function apply(desired, current) {
      const native = current.native;
      const keep = retainedRegistrations(current, desired);
      const remove = current.scripts.slice(keep).map(script => script.id);
      if (remove.length) await native.unregister({ ids: remove });
      for (const world of desired.worlds) {
        const previous = current.worlds.find(item => item.worldId === world.worldId);
        if (!previous || !same(sortedWorlds([previous]), sortedWorlds([world]))) await native.configureWorld(world);
      }
      const add = desired.scripts.slice(keep);
      if (add.length) await native.register(add);
      // Firefox waits for content processes on every world reset. Once all
      // scripts are unregistered, distinct world IDs can be cleared together.
      // Drain the whole batch before any rollback can restore a world.
      if (!desired.scripts.length && !desired.worlds.length && current.worlds.length > 1 && typeof api.runtime.getBrowserInfo === 'function') {
        const batchSize = 8;
        for (let i = 0; i < current.worlds.length; i += batchSize) {
          const batch = current.worlds.slice(i, i + batchSize);
          const results = await Promise.allSettled(batch.map(async world => native.resetWorldConfiguration(world.worldId)));
          const failed = results.find(result => result.status === 'rejected');
          if (failed) throw failed.reason;
        }
      } else {
        for (const world of current.worlds) {
          if (!desired.worlds.some(item => item.worldId === world.worldId)) await native.resetWorldConfiguration(world.worldId);
        }
      }
      const actual = await access();
      if (!actual.available || !same(sortedScripts(actual.scripts), sortedScripts(desired.scripts)) ||
          !same(sortedWorlds(actual.worlds), sortedWorlds(desired.worlds))) throw new Error('The browser did not apply the requested userscripts.');
    }
    async function restore(snapshot) {
      const current = await access();
      if (!current.available) throw new Error('Could not restore browser userscript registrations.');
      await apply(snapshot, current);
    }
    const receiveValue = (message, sender, respond) => {
      // Native userscript messages never enter the privileged settings router.
      try {
        if (message?.operation === 'connect') throw new Error('Use a native userscript connection.');
        enqueueValue(message, sender).then(respond, error => respond({ ok: false, error: errorText(error),
          ...(message.operation === 'download' && error.downloadCode ? { downloadCode: error.downloadCode } : {}) }));
      } catch (error) {
        respond({ ok: false, error: errorText(error) });
        return false;
      }
      return true;
    };
    function bindMessages() {
      const event = api.runtime.onUserScriptMessage;
      if (event && (event.hasListener ? !event.hasListener(receiveValue) : event !== boundEvent)) {
        event.addListener(receiveValue);
        boundEvent = event;
      }
      const connect = api.runtime.onUserScriptConnect;
      if (connect && (connect.hasListener ? !connect.hasListener(receiveConnection) : connect !== boundConnect)) {
        connect.addListener(receiveConnection); boundConnect = connect;
      }
    }
    function closeConnection(connection, error = 'This userscript is inactive. Reload the page.') {
      dropConnection(connection);
      try { connection.port.postMessage({ type: 'revoked', error }); } catch { /* The native document already closed. */ }
      try { connection.port.disconnect(); } catch { /* Already disconnected during document teardown. */ }
    }
    function dropConnection(connection) {
      connections.delete(connection.id);
      connection.share?.close();
      audioConnections.delete(connection);
      actions.drop(connection);
      for (const [controller, owner] of cookieJobs) if (owner === connection) controller.abort(new Error('This userscript connection has expired.'));
      for (const [key, request] of requests) if (request.connection === connection) { request.controller.abort(); requests.delete(key); }
      // Revoke ownership, not the user's open pages. In-flight browser actions
      // cannot be cancelled, but are never replayed or rebound to another realm.
      for (const [key, job] of tabs) if (job.connection === connection) tabs.delete(key);
    }
    function requestEvent({ connection, requestId }, payload) {
      try { connection.port.postMessage({ type: 'request', requestId, ...payload }); }
      catch { dropConnection(connection); }
    }
    function pauseTransfers(script) {
      if (!admissions?.size) return;
      const target = script && admissions.get(script.id);
      if (script && (!target || target.revision !== script.revision)) return;
      const held = target ? [target] : [...admissions.values()];
      for (const entry of held) {
        entry.pauses++;
        entry.starts.abort(requestPaused());
      }
      const reason = 'Network connection closed while pausing userscripts. The request was not retried.';
      const affected = connection => !script || connection.scriptId === script.id;
      actions.pauseDownloads(affected, reason);
      for (const [key, job] of requests) {
        if (!affected(job.connection)) continue;
        // Detach first so a late result or abort cannot settle the caller twice.
        // Keep the port until commit, since a failed pause restores the library.
        requests.delete(key);
        job.controller.abort();
        requestEvent(job, { event: 'error', readyState: 4, error: reason });
      }
      return () => {
        for (const entry of held) if (--entry.pauses === 0) entry.starts = new AbortController();
      };
    }
    function tabEvent(job, event, error) {
      if (tabs.get(job.key) !== job || connections.get(job.connection.id) !== job.connection) return;
      if (['closed', 'error', 'unavailable'].includes(event)) tabs.delete(job.key);
      try { job.connection.port.postMessage({ type: 'tab', tabHandle: job.handle, event, ...(error ? { error } : {}) }); }
      catch { dropConnection(job.connection); }
    }
    async function tabProperties(parent, details) {
      if (!Number.isInteger(parent.windowId) || !Number.isInteger(parent.index)) throw new Error('The originating tab is unavailable.');
      // Preserve the originating window, including its private-browsing mode.
      const options = { url: details.url, active: details.active, pinned: details.pinned, windowId: parent.windowId };
      if (details.insert === true) options.index = parent.index + 1;
      else if (Number.isInteger(details.insert)) options.index = details.insert;
      if (details.setParent) options.openerTabId = parent.id;
      // Firefox containers: keep the source tab's container unless the script
      // chooses one. Other browsers have no containers and ignore the option.
      if (typeof api.runtime.getBrowserInfo === 'function') {
        if (parent.incognito && details.container !== undefined) throw new Error('Firefox containers are unavailable in private windows.');
        const store = details.container === undefined ? parent.cookieStoreId : details.container === 0 ? 'firefox-default' : 'firefox-container-' + details.container;
        if (!parent.incognito && store && store !== 'firefox-default') {
          // Firefox requires the cookies permission for any cookieStoreId.
          if (!await api.permissions.contains({ permissions: ['cookies'] })) throw new Error('Allow helper access in Modules & scripts to open tabs in Firefox containers.');
          options.cookieStoreId = store;
        }
      }
      return options;
    }
    async function activateNotification(connection, url, live) {
      const parent = await api.tabs.get(connection.sender.tab.id);
      const options = url && await tabProperties(parent, { url, active: true, pinned: false });
      if (!live()) return;
      if (url) await api.tabs.create(options);
      else await api.tabs.update(parent.id, { active: true });
    }
    // Check transient activation in the extension's own isolated world. Never
    // accept a user-gesture flag, frame ID, URL or tab ID from a script.
    const gestures = new Map();
    async function userAction(connection) {
      const { sender, metadata } = connection;
      if (metadata.injection !== 'content' || sender.frameId !== 0 || !sender.documentId)
        throw new Error('A verified top-level document is required.');
      const [frame] = await frameTask(sender, null, () => api.scripting.executeScript({
        target: { tabId: sender.tab.id, documentIds: [sender.documentId] }, world: 'ISOLATED', injectImmediately: true,
        func: () => navigator.userActivation?.isActive ? location.href : null }));
      const now = performance.now();
      for (const [id, at] of gestures) if (now - at >= 5000) gestures.delete(id);
      if (frame?.frameId !== 0 || frame.documentId !== sender.documentId || !frame.result || !core.allows(metadata, frame.result) ||
          connections.get(connection.id) !== connection || gestures.has(sender.tab.id) || gestures.size >= 64)
        throw new Error('A fresh user gesture in the calling tab is required.');
      gestures.set(sender.tab.id, now);
    }
    async function windowControl(operation, connection) {
      if (!connection) throw new Error('A native connection is required.');
      const id = connection.sender.tab.id;
      await userAction(connection);
      if (operation === 'window.close') await api.tabs.remove(id);
      else {
        const tab = await api.tabs.update(id, { active: true });
        if (connections.has(connection.id) && tab?.windowId === connection.sender.tab.windowId)
          await api.windows.update(tab.windowId, { focused: true });
      }
      return { ok: true };
    }
    function boundedPayload(value) {
      const data = core.jsonValue(value, 0, { value: 0, remaining: 16384 });
      if (core.bytes(JSON.stringify(data)) > 16384) throw new Error('Payload exceeds 16 KiB.');
      return data;
    }
    function rateLimit(connection) {
      const now = performance.now();
      if (!connection.traffic || now - connection.traffic.start >= 10000) connection.traffic = { start: now, count: 0 };
      if (++connection.traffic.count > 32) throw new Error('Too many script messages. Try again later.');
    }
    function partition(sender) {
      const { tab, url, origin } = sender;
      const site = new URL(url).origin;
      if (typeof tab.incognito !== 'boolean' || site === 'null' || origin !== undefined && origin !== site ||
          typeof api.runtime.getBrowserInfo === 'function' && !tab.cookieStoreId) return;
      return JSON.stringify([site, tab.incognito, tab.cookieStoreId || '']);
    }
    async function postScriptMessage(message, connection) {
      const group = connection && partition(connection.sender);
      if (!group || !connection.route || typeof message.target !== 'string' || !/^tampermonkey:(\*|[a-f0-9-]{36})$/.test(message.target))
        throw new Error('Invalid script channel or target.');
      rateLimit(connection);
      const data = boundedPayload(message.data);
      const peers = [...connections.values()].filter(peer => peer !== connection && peer.route && peer.ready &&
        (message.target === 'tampermonkey:*' || message.target === peer.route) && partition(peer.sender) === group);
      if (peers.length > 16) throw new Error('Too many recipients. Use a direct reply.');
      // Probe each frame once. Bound the wait for a broadcast to one frame
      // timeout even when a recipient is unresponsive.
      const probes = new Map();
      await Promise.all(peers.map(async peer => {
        const key = peer.sender.tab.id + ':' + peer.sender.frameId;
        if (!probes.has(key)) probes.set(key, currentFrame(peer.sender));
        try { await verifyFrame(peer.metadata, peer.sender, null, probes.get(key)); }
        catch { return; } // Closed or stale recipients miss the message.
        if (!connections.has(peer.id) || !connections.has(connection.id)) return;
        try { peer.port.postMessage({ type: 'scriptMessage', source: connection.route, data }); }
        catch { dropConnection(peer); }
      }));
      return { ok: true };
    }
    async function openTab(job, details) {
      try {
        const parent = await api.tabs.get(job.connection.sender.tab.id);
        if (tabs.get(job.key) !== job) return;
        let created;
        if (details.incognito === false && parent.incognito) throw new Error('Cannot leave private browsing.');
        if (details.incognito) {
          if (!job.connection.metadata.grants.includes('GM_openInTabIncognito') ||
              !await api.extension?.isAllowedIncognitoAccess?.()) throw new Error('Private window access is unavailable.');
          await userAction(job.connection);
          if (tabs.get(job.key) !== job) return;
          // Firefox always focuses a new window and rejects the focused option.
          const opened = await api.windows.create({ incognito: true, url: details.url,
            ...(typeof api.runtime.getBrowserInfo !== 'function' && { focused: details.active }) });
          created = opened?.tabs?.[0];
          if (!created?.incognito) throw new Error('The browser could not confirm a private tab.');
        } else {
          const options = await tabProperties(parent, details);
          if (tabs.get(job.key) !== job) return;
          created = await api.tabs.create(options);
        }
        if (tabs.get(job.key) !== job) return;
        if (!Number.isInteger(created?.id)) throw new Error('The browser did not return the created tab.');
        job.tabId = created.id;
        // onRemoved can arrive before tabs.create resolves (e.g. our existing
        // blocked-popup cleanup). Reconcile that race before announcing a handle.
        try { await api.tabs.get(job.tabId); }
        catch (error) {
          // A lookup failure alone does not prove closure. Confirm absence or
          // invalidate the handle while leaving its last known state intact.
          try {
            const remaining = await api.tabs.query({});
            if (!remaining.some(tab => tab.id === job.tabId)) tabEvent(job, 'closed');
            else tabEvent(job, 'unavailable', errorText(error));
          } catch (lookup) { tabEvent(job, 'unavailable', errorText(lookup)); }
          return;
        }
        tabEvent(job, 'opened');
      } catch (error) { tabEvent(job, 'error', errorText(error)); }
      finally { openingTabs.delete(job); }
    }
    function tabRequest(message, sender, script, connection) {
      if (!connection) throw new Error('Tab helpers require a native userscript connection.');
      if (typeof message.tabHandle !== 'string' || !/^[0-9]{1,16}$/.test(message.tabHandle)) throw new Error('Invalid tab handle.');
      const key = connection.id + ':' + message.tabHandle;
      if (message.operation === 'closeTab') {
        const job = tabs.get(key);
        if (!job || !Number.isInteger(job.tabId)) throw new Error('This tab handle is no longer available.');
        // Release the scheduler while the browser processes this one owned tab.
        if (!job.closing) {
          job.closing = true;
          void api.tabs.remove(job.tabId).then(() => tabEvent(job, 'closed'), error => {
            job.closing = false;
            if (tabs.get(key) === job) {
              try { connection.port.postMessage({ type: 'tab', tabHandle: job.handle, event: 'close-error', error: errorText(error) }); }
              catch { dropConnection(connection); }
            }
          });
        }
        return { ok: true };
      }
      const details = core.tabOptions(message.details?.url,
        Object.fromEntries(Object.entries(message.details || {}).filter(([name]) => name !== 'url')), sender.url);
      const active = [...tabs.values()], pending = [...openingTabs];
      if (tabs.has(key) || active.length >= 64 || active.filter(job => job.connection.scriptId === script.id).length >= 16 ||
          active.filter(job => job.connection === connection).length >= 8 || pending.length >= 8 ||
          pending.filter(job => job.connection.scriptId === script.id).length >= 4) throw new Error('Too many userscript tab handles or pending openings.');
      const now = performance.now(), rate = tabRates.get(script.id);
      if (rate && now - rate.start < 60000 && rate.count >= 32) throw new Error('At most 32 tab openings per script per minute.');
      tabRates.set(script.id, rate && now - rate.start < 60000 ? { start: rate.start, count: rate.count + 1 } : { start: now, count: 1 });
      for (const id of tabRates.keys()) if (!active.some(job => job.connection.scriptId === id) && tabRates.get(id).start < now - 60000) tabRates.delete(id);
      const job = { key, handle: message.tabHandle, connection }; tabs.set(key, job); openingTabs.add(job);
      void openTab(job, details);
      return { ok: true };
    }
    function activeScripts(library) {
      const active = new Map();
      if (library.enabled) for (const { id, enabled, token, revision } of library.scripts) {
        if (!enabled) continue;
        // Keep the same cancellation state across status refreshes and tag edits.
        const previous = admissions?.get(id);
        const entry = previous?.token === token ? previous : { token, starts: new AbortController(), pauses: 0 };
        entry.revision = revision;
        active.set(id, entry);
      }
      return active;
    }
    function reconcileConnections(library, available = true) {
      const previous = admissions;
      admissions = available ? activeScripts(library) : new Map();
      if (!previous || [...previous].some(([id, entry]) => admissions.get(id) !== entry)) queueTabCleanup();
      for (const connection of connections.values()) {
        const script = library.scripts.find(item => item.id === connection.scriptId);
        if (!available || !library.enabled || !script?.enabled || script.token !== connection.token) closeConnection(connection);
      }
      for (const [id, job] of assetJobs) {
        const script = library.scripts.find(item => item.id === id);
        if (!script || script.enabled || script.revision !== job.revision) { job.controller.abort(); assetJobs.delete(id); }
      }
      for (const [id, job] of sourceJobs) {
        if (!job.scriptId) continue;
        const script = library.scripts.find(item => item.id === job.scriptId);
        if (!script || script.revision !== job.revision) {
          job.controller.abort(new Error('The script changed during the update check. Check again.')); sourceJobs.delete(id);
        }
      }
    }
    function valueSnapshot(script, metadata, revision) {
      if (['getValue', 'getValues', 'addValueChangeListener'].some(name => granted(metadata, name))) return { values: script.values, revision };
      if (granted(metadata, 'listValues')) return { keys: Object.keys(script.values), revision };
      return { revision };
    }
    async function receiveConnection(port) {
      let connection, disconnected = false;
      try {
        if (typeof port.name !== 'string' || port.name.length > 160) throw new Error('Invalid userscript connection.');
        const [, id, capability] = /^US_CHANNEL:([a-f0-9-]+):([a-f0-9]+)$/.exec(port.name) || [];
        const message = { type: 'US_VALUE', operation: 'connect', id, token: capability }, sender = port.sender;
        validateValueRequest(message, sender);
        port.onDisconnect.addListener(() => {
          disconnected = true;
          if (connection) dropConnection(connection);
        });
        if (!admissions) await loadAdmissions();
        if (disconnected) return;
        checkToken(message);
        const active = [...connections.values()];
        const own = active.filter(item => item.scriptId === id);
        if (active.length >= 256 || active.filter(item => item.sender.tab.id === sender.tab.id).length >= 64 ||
            own.length >= 64 || own.filter(item => item.sender.tab.id === sender.tab.id).length >= 16)
          throw new Error('Too many active userscript connections.');
        // Cache hydration has separate bounded admission: otherwise a page
        // matching more than eight legacy scripts permanently rejects some at
        // startup. It shares the low-priority lane, never manager capacity.
        // Count queued work until it drains, even if the sender immediately
        // disconnects. Otherwise one script could still exhaust all 64 slots.
        const pending = pendingByScript.get(id) || 0;
        if (connectionPending >= 64 || pending >= 16)
          throw new Error('Too many pending userscript connections. Reload the page.');
        connection = { id: crypto.randomUUID(), scriptId: id, token: capability, sender, port, menus: [], ready: false };
        connections.set(connection.id, connection);
        connectionPending++; pendingByScript.set(id, pending + 1);
        void schedule(values, async () => {
          if (!connections.has(connection.id)) return;
          const { library, script, metadata } = await authorize(message, sender);
          if (!connections.has(connection.id)) return;
          connection.ready = true; connection.metadata = metadata;
          if (sender.frameId === 0 && metadata.injection === 'content' && granted(metadata, 'audio')) audioConnections.add(connection);
          const extra = {};
          if (metadata.injection === 'content') {
            if (metadata.grants.includes('window.postMessage')) extra.route = connection.route = 'tampermonkey:' + crypto.randomUUID();
            if (metadata.grants.includes('GM_infoContext')) {
              const container = /^firefox-container-([1-9]\d*)$/.exec(sender.tab.cookieStoreId || '');
              extra.context = { isIncognito: sender.tab.incognito, ...(container && { container: { id: container[1] } }) };
            }
          }
          port.postMessage({ type: 'ready', connectionId: connection.id, ...extra, ...valueSnapshot(script, metadata, library.revision) });
        }, () => {
          connectionPending--;
          const left = pendingByScript.get(id) - 1;
          if (left) pendingByScript.set(id, left); else pendingByScript.delete(id);
        }).catch(error => closeConnection(connection, errorText(error)));
      } catch (error) {
        if (connection) closeConnection(connection, errorText(error));
        else {
          try { port.postMessage({ type: 'revoked', error: errorText(error) }); } catch { /* Already disconnected. */ }
          try { port.disconnect(); } catch { /* Already disconnected. */ }
        }
      }
    }
    async function synchronize(library, strict = false) {
      bindMessages();
      const current = await access();
      if (!current.available) {
        reconcileConnections(library, false);
        if (strict || (!current.denied && library.enabled)) throw new Error(current.error);
        return current;
      }
      const desired = await target(library);
      try { await apply(desired, current); }
      catch (error) {
        try { await restore(current); }
        catch (rollback) { throw new Error(errorText(error) + ' Browser rollback also failed: ' + errorText(rollback)); }
        throw error;
      }
      reconcileConnections(library);
      return current;
    }
    function view(library, availability) {
      return { ok: true, enabled: library.enabled, active: library.enabled && availability.available && !lastError,
        available: availability.available, needsPermission: availability.needsPermission, error: lastError || availability.error,
        revision: library.revision, scripts: library.scripts.map(({ id, revision, enabled, source, assets, sourceURL, tags, autoPageApproved }) =>
          ({ id, revision, enabled, source, sourceURL, tags, autoPageApproved, metadata: core.parse(source), assets: assets?.map(({ body, ...asset }) =>
            ({ ...asset, size: core.decodeAsset(body).length })) ?? null })) };
    }
    async function snapshot() {
      const library = await read();
      try { const available = await synchronize(library); lastError = ''; return view(library, available); }
      catch (error) {
        lastError = errorText(error);
        if (error.code === 'INVALID_SCRIPT_ASSETS') {
          for (const connection of connections.values()) closeConnection(connection);
          try { const current = await access(); if (current.available) await apply({ scripts: [], worlds: [] }, current); }
          catch (cleanup) { lastError += ' Could not remove stale registrations: ' + errorText(cleanup); }
        }
        return view(library, { available: false, needsPermission: false, error: lastError });
      }
    }
    async function inspect() {
      const library = await read(), available = await access();
      const result = view(library, available);
      try {
        const desired = await target(library);
        const synchronized = available.available && same(sortedScripts(available.scripts), sortedScripts(desired.scripts)) &&
          same(sortedWorlds(available.worlds), sortedWorlds(desired.worlds));
        result.active = library.enabled && synchronized && !lastError;
        if (available.available && !synchronized) result.error = 'Native userscript registrations differ from the saved library.';
      } catch (error) { result.active = false; result.error = errorText(error); }
      return result;
    }
    async function commit(before, next, requireAccess = false) {
      next.revision = before.revision + 1;
      next = core.library(next);
      const current = await access();
      if (!current.available && (requireAccess || (!current.denied && before.enabled))) throw new Error(current.error);
      let storageAttempted = false;
      try {
        if (current.available) await apply(await target(next), current);
        storageAttempted = true;
        await api.storage.local.set({ [KEY]: next });
        if (!sameStored(await read(), next)) throw new Error('The userscript library could not be verified after saving.');
        reconcileConnections(next, current.available);
        lastError = '';
        return view(next, current);
      } catch (error) {
        const failures = [];
        if (storageAttempted) {
          try { await api.storage.local.set({ [KEY]: before }); if (!sameStored(await read(), before)) throw new Error('Storage rollback could not be verified.'); }
          catch (rollback) { failures.push(errorText(rollback)); }
        }
        if (current.available) {
          try { await restore(current); } catch (rollback) { failures.push(errorText(rollback)); }
        }
        lastError = 'Userscript changes were not applied. ' + errorText(error) +
          (failures.length ? ' Rollback could not be verified: ' + failures.join('; ') : '');
        throw new Error(lastError);
      }
    }
    async function command(message) {
      if (message.type === 'US_LIST') return snapshot();
      if (['US_MENU_LIST', 'US_MENU_RUN', 'US_RUN_ONCE'].includes(message.type)) return menuCommand(message);
      if (message.type === 'US_CANCEL_ASSETS') {
        assetJobs.get(message.id)?.controller.abort(); assetJobs.delete(message.id); return { ok: true };
      }
      if (message.type === 'US_CANCEL_SOURCE') {
        sourceJobs.get(message.requestId)?.controller.abort(new Error('Script download cancelled.'));
        sourceJobs.delete(message.requestId); return { ok: true };
      }
      const before = await read(), next = clone(before);
      let script;
      if (message.id !== undefined) {
        script = next.scripts.find(item => item.id === message.id);
        if (!script || message.revision !== script.revision) throw new Error('This script changed in another window. Refresh and reopen it before applying changes.');
      }
      if (message.type === 'US_SAVE' || message.type === 'US_APPLY_SOURCE') {
        const metadata = core.parse(message.source);
        let review;
        if (message.type === 'US_APPLY_SOURCE') {
          review = core.sourceReview(message.source, message.sourceURL, script);
          if (review.versionChange === -1) throw new Error('The downloaded version is older. The installed script was preserved.');
          if (review.unchanged) throw new Error('This source is already installed.');
        }
        if (script) Object.assign(script, { assets: same(core.assetSpecs(core.parse(script.source)), core.assetSpecs(metadata)) ? script.assets : null,
          source: message.source, enabled: false, autoPageApproved: false, revision: script.revision + 1, token: token() });
        else {
          if (next.scripts.length >= core.LIMITS.scripts) throw new Error('The library supports up to 32 scripts.');
          script = { id: crypto.randomUUID(), revision: 1, enabled: false, source: message.source, token: token(), values: {} };
          next.scripts.push(script);
        }
        if (review) script.sourceURL = review.sourceURL;
        if (message.tags !== undefined) script.tags = core.tags(message.tags);
      } else if (message.type === 'US_TAGS') {
        if (!script) throw new Error('Choose a saved script to tag.');
        script.tags = core.tags(message.tags); script.revision++;
      } else if (message.type === 'US_MOVE') {
        if (!script || ![-1, 1].includes(message.direction)) throw new Error('Choose a script and move it earlier or later.');
        if (!same(message.order, before.scripts.map(item => item.id))) throw new Error('The script order changed in another window. Refresh and try again.');
        const index = next.scripts.indexOf(script), destination = index + message.direction;
        if (destination < 0 || destination >= next.scripts.length) throw new Error('The script is already at this end of the library.');
        next.scripts.splice(index, 1); next.scripts.splice(destination, 0, script);
      } else if (message.type === 'US_ENABLE') {
        if (!script || typeof message.enabled !== 'boolean') throw new Error('Choose a saved script and a valid enable state.');
        // The revision check above ties this one-time decision to these exact
        // saved bytes. Saving/updating always pauses the script; no consent sticks.
        if (message.enabled && core.hasBidi(script.source) && message.acknowledgeBidi !== true)
          throw new Error('This source contains hidden Unicode characters. Review the escaped source and acknowledge them before enabling.');
        if (message.enabled) {
          const digests = core.bidiDigests(script.assets);
          if (digests.length && !same(digests, message.reviewedRequires))
            throw new Error('Review the hidden Unicode characters in the executable dependencies in Modules & scripts before enabling.');
          if (digests.length) script.reviewedRequires = digests;
          await network.verify(script);
        }
        Object.assign(script, { enabled: message.enabled, autoPageApproved: message.enabled && core.parse(script.source).injection === 'auto',
          revision: script.revision + 1, token: token() });
      } else if (message.type === 'US_ASSET_READ') {
        const asset = script?.assets?.[message.index];
        if (!asset) throw new Error('Choose a prepared dependency.');
        return { ok: true, asset: { ...asset, text: new TextDecoder().decode(core.decodeAsset(asset.body)) } };
      } else if (message.type === 'US_DELETE') {
        if (!script) throw new Error('Choose a saved script to delete.');
        next.scripts = next.scripts.filter(item => item.id !== script.id);
      } else throw new Error('Unknown userscript command.');
      const response = await commit(before, next, next.enabled && message.type === 'US_ENABLE' && message.enabled);
      return { ...response, selectedId: message.type === 'US_DELETE' ? null : script.id };
    }
    // Installs an update a scheduled check downloaded, without a review, only
    // while the script is the revision that was checked and the update is newer
    // and needs no access beyond the installed one (core.accessChange) from the
    // same address. The script keeps its on/off choice, values, tags and cached
    // dependencies; anything else is left for the normal review.
    function autoApply({ id, revision, source, sourceURL }, signal) {
      return enqueue(async () => {
        const before = await read(), next = clone(before), script = next.scripts.find(item => item.id === id);
        signal.throwIfAborted();
        if (!script || script.revision !== revision) return { applied: false, reason: 'the script changed after the check' };
        const review = core.sourceReview(source, sourceURL, script);
        if (review.versionChange !== 1 || review.unchanged) return { applied: false, reason: 'it is not a newer version' };
        const reasons = core.accessChange(script.source, source);
        if (review.sourceURL !== script.sourceURL) reasons.push('it downloads from a new address');
        if (reasons.length) return { applied: false, reason: reasons.join('; ') };
        Object.assign(script, { source, revision: script.revision + 1, token: token() });
        // The same integrity check as enabling; the dependencies are unchanged.
        if (script.enabled) await network.verify(script);
        signal.throwIfAborted();
        // Only a verified automatic replacement retires the running revision.
        // A background check with no applicable update must leave it alone.
        const resume = pauseTransfers({ id, revision });
        try { await commit(before, next); } finally { resume?.(); }
        return { applied: true, name: review.metadata.name, version: review.metadata.explicitVersion, enabled: script.enabled };
      });
    }
    async function fetchSource(message) {
      // Source bytes stay in the manager's read-only review until approval. They
      // survive a worker restart there; applying never fetches a second version.
      const job = await enqueue(async () => {
        if (typeof message.requestId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(message.requestId)) throw new Error('Invalid script download ID.');
        if (sourceJobs.has(message.requestId) || sourceJobs.size >= 4) throw new Error('Script downloads are already busy.');
        const library = await read();
        let script, url = message.url;
        if (message.type === 'US_CHECK_UPDATE') {
          script = library.scripts.find(item => item.id === message.id);
          if (!script || script.revision !== message.revision) throw new Error('This script changed. Refresh and reopen it.');
          if (!script.sourceURL) throw new Error('No installed URL. Use Install from URL to review and link this script first.');
          url = BlockAdsUserScriptUpdates.targets(script).download;
        }
        const job = { requestId: message.requestId, url: core.sourceURL(url), scriptId: script?.id,
          revision: script?.revision, controller: new AbortController() };
        sourceJobs.set(job.requestId, job); return job;
      });
      const timer = setTimeout(() => job.controller.abort(new Error('Script download timed out.')), network.LIMITS.timeout);
      try {
        const source = await network.fetchSource(job.url, job.controller.signal);
        return await enqueue(async () => {
          job.controller.signal.throwIfAborted();
          const library = await read(), metadata = core.parse(source);
          const script = job.scriptId ? library.scripts.find(item => item.id === job.scriptId) : library.scripts.find(item => {
            const previous = core.parse(item.source); return previous.name === metadata.name && previous.namespace === metadata.namespace;
          });
          if (job.scriptId && (!script || script.revision !== job.revision)) throw new Error('This script changed during the update check. Check again.');
          return { ok: true, review: core.sourceReview(source, job.url, script) };
        });
      } finally { clearTimeout(timer); if (sourceJobs.get(job.requestId) === job) sourceJobs.delete(job.requestId); }
    }
    async function prepareAssets(message) {
      // Only admission and the final commit use the manager queue. Downloads
      // cannot monopolize it, so edits, cancellation and disable stay responsive.
      const job = await enqueue(async () => {
        const library = await read(), script = library.scripts.find(item => item.id === message.id);
        if (!script || script.revision !== message.revision) throw new Error('This script changed. Refresh and reopen it.');
        if (script.enabled) throw new Error('Disable this script before preparing dependencies.');
        const metadata = core.parse(script.source);
        if (!core.assetSpecs(metadata).length) throw new Error('This script has no dependencies.');
        if (assetJobs.has(script.id) || assetJobs.size >= 4) throw new Error('Dependency preparation is already busy.');
        const job = { id: script.id, revision: script.revision, metadata, controller: new AbortController() };
        assetJobs.set(script.id, job); return job;
      });
      const timer = setTimeout(() => job.controller.abort(new Error('Dependency download timed out.')), network.LIMITS.timeout);
      try {
        const assets = await network.prepare(job.metadata, job.controller.signal);
        return await enqueue(async () => {
          job.controller.signal.throwIfAborted();
          const before = await read(), next = clone(before), script = next.scripts.find(item => item.id === job.id);
          if (assetJobs.get(job.id) !== job || !script || script.revision !== job.revision || script.enabled) throw new Error('The script changed during preparation. Downloaded data was discarded.');
          script.assets = assets; script.revision++; script.token = token();
          const result = await commit(before, next);
          return { ...result, selectedId: script.id };
        });
      } finally { clearTimeout(timer); if (assetJobs.get(job.id) === job) assetJobs.delete(job.id); }
    }
    function currentFrame(sender, transfer) {
      return frameTask(sender, transfer, () => api.scripting.executeScript({
        target: { tabId: sender.tab.id, frameIds: [sender.frameId] }, world: 'ISOLATED', injectImmediately: true, func: () => location.href }));
    }
    let activeProbes = 0;
    async function frameTask(sender, transfer, run) {
      transfer?.throwIfAborted();
      const { tab: { id }, frameId } = sender;
      const frames = frameProbes.get(id) || new Set();
      if (frames.has(frameId) || frames.size >= 4 || activeProbes >= 16) throw new Error('The page scope check is still pending. Try again when the page responds.');
      const pending = Promise.resolve().then(run);
      activeProbes++;
      frames.add(frameId);
      frameProbes.set(id, frames);
      // A deadline frees global capacity. Native execution cannot be cancelled,
      // so keep the frame reserved against this tab until it settles or closes.
      const release = () => {
        frames.delete(frameId);
        if (!frames.size && frameProbes.get(id) === frames) frameProbes.delete(id);
      };
      pending.then(release, release);
      let timer, cancel;
      try {
        return await Promise.race([pending, new Promise((_, reject) => {
          if (transfer) {
            cancel = () => reject(transfer.reason);
            transfer.addEventListener('abort', cancel, { once: true });
          }
          timer = setTimeout(() => reject(new Error('The page scope check timed out. Reload a responsive matching page.')), FRAME_TIMEOUT);
        })]);
      } finally {
        activeProbes--;
        clearTimeout(timer);
        if (cancel) transfer.removeEventListener('abort', cancel);
      }
    }
    async function authorize(message, sender, transfer) {
      validateValueRequest(message, sender);
      const library = await read(), script = library.scripts.find(item => item.id === message.id);
      if (!library.enabled || !script?.enabled || message.token !== script.token) throw new Error('This userscript is inactive or its capability has expired. Reload the page.');
      const metadata = core.parse(script.source);
      const manual = metadata.runAt === 'context_menu';
      const permitted = message.operation === 'runIn' ? !manual && metadata.runIn.length : message.operation === 'diagnostic' ? core.needsMessaging(metadata) : message.operation === 'connect'
        ? ['getValue', 'getValues', 'listValues', 'addValueChangeListener', 'registerMenuCommand', 'unregisterMenuCommand', 'xmlhttpRequest', 'openInTab', 'setClipboard', 'notification', 'download', 'cookie', 'audio', 'mcp', 'infoContext'].some(name => granted(metadata, name)) ||
          metadata.grants.some(grant => /^window\.(focus|close|postMessage)$/.test(grant))
        : message.operation.startsWith('window.') ? metadata.injection === 'content' && metadata.grants.includes(message.operation)
        : granted(metadata, VALUE_METHODS[message.operation]) || message.operation === 'menus' &&
          Array.isArray(message.menus) && !message.menus.length && granted(metadata, 'unregisterMenuCommand');
      if (core.nativeWorld(metadata) !== 'USER_SCRIPT' || !permitted ||
          !core.allows(metadata, sender.url) || (!metadata.allFrames && sender.frameId !== 0))
        throw new Error('This userscript is not allowed to perform that storage operation here.');
      if (metadata.runIn.length && !contextMatches(metadata, sender.tab)) {
        if (message.operation === 'runIn') return { skipped: true };
        throw new Error('This tab is outside the script’s @run-in scope.');
      }
      const available = await access();
      if (!available.available) throw new Error(available.error);
      // A manual run has no registered runner. Instead require the receipt for
      // this exact top document, minted only after its guarded injection.
      const worldId = core.nativeId(script.id);
      const runner = available.scripts.find(item => item.world === 'USER_SCRIPT' && item.worldId === worldId);
      const approved = manual ? !runner && sender.documentId && await ranInDocument(script, sender.tab.id, sender.documentId)
        : runner?.js?.at(-1)?.code?.endsWith(core.isolatedFooter(metadata));
      if (!approved || !available.worlds.some(world => world.worldId === worldId && world.messaging === true))
        throw new Error('This userscript is no longer registered. Refresh script access and reload the page.');
      // Chromium can retain the original MessageSender URL after pushState.
      // Read this frame's live URL in our isolated extension world using the
      // existing scripting permission; never trust a URL supplied by a script.
      checkStart(transfer);
      const pageURL = await verifyFrame(metadata, sender, transfer?.signal);
      return { library, script, metadata, pageURL };
    }
    async function verifyFrame(metadata, sender, transfer, sharedProbe) {
      const frames = await (sharedProbe || currentFrame(sender, transfer));
      const frame = frames.find(item => item.frameId === sender.frameId);
      if (!frame || frame.error || (metadata.runAt === 'context_menu' || sharedProbe) && !frame.documentId ||
          sender.documentId && frame.documentId && sender.documentId !== frame.documentId ||
          !core.allows(metadata, frame.result)) throw new Error('This userscript is outside its current page scope. Reload a matching page.');
      return frame.result;
    }
    async function cookieRequest(message, metadata, sender, pageURL, connection) {
      if (!connection) throw new Error('Cookies require a native userscript connection.');
      if (cookieJobs.size >= 8 || [...cookieJobs.values()].filter(owner => owner.scriptId === connection.scriptId).length >= 2)
        throw new Error('Earlier native cookie operations are still pending.');
      const controller = new AbortController(); cookieJobs.set(controller, connection);
      const verify = async () => {
        controller.signal.throwIfAborted();
        if (connections.get(connection.id) !== connection) throw new Error('This userscript connection has expired.');
        await verifyFrame(metadata, sender);
        controller.signal.throwIfAborted();
      };
      let submitted = false;
      const onWriteDispatch = () => { controller.signal.throwIfAborted(); submitted = true; };
      const pending = BlockAdsUserScriptActions.cookieRequest(api, message.method, message.details, metadata, sender, pageURL, verify, onWriteDispatch);
      // Native cookie calls cannot be cancelled. Retain their admission slots
      // until they settle. Revocation blocks new writes and late reads, but an
      // already submitted write must report its native outcome without rollback.
      const release = () => cookieJobs.delete(controller); pending.then(release, release);
      let abort, timer;
      const expired = new Promise((_, reject) => {
        abort = () => { if (!submitted) reject(controller.signal.reason); };
        controller.signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => {
          const error = new Error(submitted
            ? 'Native cookie write timed out after submission; its outcome is unknown and it may still complete. It will not be retried.'
            : 'Native cookie operation timed out; it will not be retried.');
          // Revocation may have aborted the controller already. The deadline
          // still releases the broker queue while the native call retains a slot.
          controller.abort(error); reject(error);
        }, 2000);
      });
      try { return await Promise.race([pending, expired]); }
      finally { clearTimeout(timer); controller.signal.removeEventListener('abort', abort); }
    }
    const sameDocument = (a, b) => a.tab.id === b.tab.id && a.frameId === b.frameId && a.documentId === b.documentId;
    const storageKey = key => {
      if (typeof key !== 'string' || !key || key.length > 256) throw new Error('Use a nonempty storage key of at most 256 characters.');
      return key;
    };
    const storageKeys = keys => {
      if (!Array.isArray(keys) || keys.length > 256) throw new Error('Use an array of up to 256 storage keys.');
      return [...new Set(keys.map(storageKey))];
    };
    function menuItems(items) {
      if (!Array.isArray(items) || items.length > 32) throw new Error('At most 32 menu commands per script instance.');
      const ids = new Set();
      return items.map(item => {
        if (!item || typeof item.id !== 'string' || !item.id || item.id.length > 128 || ids.has(item.id) ||
            typeof item.caption !== 'string' || !item.caption.trim() || item.caption.length > 256 ||
            typeof item.title !== 'string' || item.title.length > 512 || typeof item.accessKey !== 'string' ||
            item.accessKey.length > 1 || typeof item.autoClose !== 'boolean' ||
            item.clickedFrame !== undefined && typeof item.clickedFrame !== 'boolean') throw new Error('Invalid menu command.');
        ids.add(item.id);
        // Store callbacks per connection. The popup merges matching labels
        // across frames unless the script requests an individual entry.
        return { id: item.id, caption: item.caption, title: item.title, accessKey: item.accessKey, autoClose: item.autoClose,
          clickedFrame: item.clickedFrame === true, icon: core.safeMenuIcon(item.icon) };
      });
    }
    // The GM queue serializes session writes with reconfiguration and tab
    // cleanup. Bind each record to the current enable cycle without copying
    // the capability into session storage. Never fall back to disk storage.
    let tabRows, manualTab, cleanupQueued = false;
    const tabStamp = capability => network.digest(new TextEncoder().encode(capability));
    async function readTabRows() {
      if (!api.storage.session) throw new Error('Tab data requires browser session storage.');
      return tabRows ??= (await api.storage.session.get(TAB_KEY))[TAB_KEY] ?? [];
    }
    async function writeTabRows(rows) {
      await api.storage.session.set({ [TAB_KEY]: rows });
      tabRows = rows;
    }
    function queueTabCleanup(closedId) {
      if (!api.storage.session || cleanupQueued) return;
      // A tab can close during its first save or manual launch, before its
      // session row is visible. Cleanup runs behind that transaction.
      if (tabRows && closedId !== manualTab && !byTab.has(closedId) && !tabRows.some(row => closedId === undefined || row.tab === closedId)) return;
      cleanupQueued = true;
      void schedule(values, async () => {
        cleanupQueued = false;
        const rows = await readTabRows();
        if (!rows.length) return;
        if (!admissions) await loadAdmissions();
        const live = new Set((await api.tabs.query({})).map(tab => tab.id));
        const stamps = new Map();
        for (const { id } of rows) if (!stamps.has(id) && admissions.has(id)) stamps.set(id, await tabStamp(admissions.get(id).token));
        const keep = rows.filter(row => live.has(row.tab) && stamps.has(row.id) && row.stamp === stamps.get(row.id));
        if (keep.length !== rows.length) await writeTabRows(keep);
      }, () => {}).catch(error => console.warn('[Module Engine] Could not clear expired tab data:', errorText(error)));
    }
    async function tabData(message, tab, script, metadata) {
      const firefox = typeof api.runtime.getBrowserInfo === 'function';
      if (metadata.injection !== 'content' || tab.id < 0 || typeof tab.incognito !== 'boolean' ||
          firefox && (typeof tab.cookieStoreId !== 'string' || !tab.cookieStoreId))
        throw new Error('Cannot verify the browsing context for this tab.');
      const partition = (tab.incognito ? 'private:' : 'regular:') + (firefox ? tab.cookieStoreId : '');
      const id = script.id, stamp = await tabStamp(script.token), rows = await readTabRows();
      const mine = rows.filter(row => row.id === id && row.stamp === stamp && row.partition === partition);
      if (message.operation === 'getTab') {
        const row = mine.find(item => item.tab === tab.id);
        return { ok: true, value: row ? JSON.parse(row.data) : {} };
      }
      if (message.operation === 'getTabs') {
        const live = new Set((await api.tabs.query({})).map(item => item.id));
        return { ok: true, value: Object.fromEntries(mine.filter(row => live.has(row.tab)).map(row => [row.tab, JSON.parse(row.data)])) };
      }
      const data = JSON.stringify(core.validateValues(message.value));
      if (core.bytes(data) > 16384) throw new Error('Each tab can store up to 16 KiB of JSON data.');
      const next = rows.filter(row => row.id !== id || row.stamp === stamp && (row.manual || row.tab !== tab.id));
      next.push({ id, stamp, partition, tab: tab.id, data });
      const own = next.filter(row => row.id === id && !row.manual);
      if (own.length > 64 || own.reduce((total, row) => total + core.bytes(row.data), 0) > 131072)
        throw new Error('Each script can store up to 64 tabs and 128 KiB of tab data.');
      if (core.bytes(JSON.stringify(next)) > 1048576) throw new Error('The 1 MiB userscript tab storage limit was reached.');
      await writeTabRows(next);
      return { ok: true };
    }
    async function audioRequest(message, connection) {
      if (!audioConnections.has(connection) || !['get', 'set'].includes(message.method))
        throw new Error('Tab audio is available only in the isolated top frame.');
      const id = connection.sender.tab.id, tab = await api.tabs.get(id);
      if (!audioConnections.has(connection) || tab.id !== id || typeof tab.mutedInfo?.muted !== 'boolean' ||
          !tab.url || !core.allows(connection.metadata, tab.url)) throw new Error('Tab audio is unavailable.');
      const { muted, reason, extensionId } = tab.mutedInfo;
      if (message.method === 'get') return { ok: true, state: { isMuted: muted, isAudible: !!tab.audible,
        ...(muted && reason ? { muteReason: reason } : {}) } };
      if (typeof message.isMuted !== 'boolean') throw new Error('Invalid mute request.');
      if (message.isMuted === muted) return { ok: true };
      if (!message.isMuted && (!connection.ownsMute || reason !== 'extension' || extensionId !== api.runtime.id))
        throw new Error('This script cannot undo another mute.');
      const now = performance.now();
      for (const [key, rate] of muteRates) if (now - rate.start >= 60000) muteRates.delete(key);
      const rate = muteRates.get(connection.scriptId) || { start: now, count: 0 };
      if (rate.count >= 32) throw new Error('Audio change limit reached.');
      rate.count++; muteRates.set(connection.scriptId, rate);
      await api.tabs.update(id, { muted: message.isMuted });
      connection.ownsMute = message.isMuted;
      return { ok: true };
    }
    function audioChanged(tabId, change, tab) {
      for (const connection of audioConnections) {
        if (connection.sender.tab.id !== tabId) continue;
        const delta = {};
        if (typeof change.audible === 'boolean') delta.audible = change.audible;
        if (change.mutedInfo) {
          const { muted, reason, extensionId } = change.mutedInfo;
          if (!muted || extensionId !== api.runtime.id) connection.ownsMute = false;
          delta.muted = muted ? reason || 'unknown' : false;
        }
        if (!tab?.url || !core.allows(connection.metadata, tab.url)) continue;
        try { connection.port.postMessage({ type: 'audio', delta }); }
        catch { dropConnection(connection); }
      }
    }
    function contextMatches(metadata, tab) {
      if (typeof tab.incognito !== 'boolean') return false;
      if (tab.incognito) return metadata.runIn.includes('incognito-tabs');
      if (metadata.runIn.includes('normal-tabs')) return true;
      const container = /^firefox-container-([1-9]\d*)$/.exec(tab.cookieStoreId || '');
      return !!container && typeof api.runtime.getBrowserInfo === 'function' && metadata.runIn.includes('container-id-' + container[1]);
    }
    async function launch(script, metadata, sender, pageURL) {
      if (!sender.documentId) throw new Error('The browser cannot verify this document for @run-in.');
      const { js, worldId } = core.registration(script, undefined, script.sourceURL ? await updates.policy() : {},
        { url: pageURL, expires: Date.now() + FRAME_TIMEOUT });
      // The loader already claimed the isolated world. The second lexical
      // guard limits the actual script to one invocation in this document.
      const last = js.at(-1), footer = core.isolatedFooter(metadata);
      // Ignore an author's final expression, including an unresolved Promise.
      last.code = last.code.slice(0, -footer.length) + '\n;void 0;' + footer.replace('__moduleEngineIsolatedWorld', '__moduleEngineContextRun');
      await frameTask(sender, null, () => api.userScripts.execute({ target: { tabId: sender.tab.id, documentIds: [sender.documentId] },
        world: 'USER_SCRIPT', worldId, js, injectImmediately: true }));
    }
    async function valueRequest(message, sender, transfer) {
      checkStart(transfer);
      const { library, script, metadata, pageURL, skipped } = await authorize(message, sender, transfer);
      if (message.operation === 'runIn') {
        if (!skipped) await launch(script, metadata, sender, pageURL);
        return { ok: true };
      }
      // A single abort leaves the native frame check to finish normally so
      // the next call on the same frame can still proceed.
      checkStart(transfer);
      const connection = message.connectionId && connectionFor(message, sender);
      if (message.operation === 'window.postMessage') return postScriptMessage(message, connection);
      if (message.operation === 'window.close' || message.operation === 'window.focus') return windowControl(message.operation, connection);
      if (message.operation.startsWith('mcp')) return handlerMessage(message, connection);
      if (message.operation === 'audio') return audioRequest(message, connection);
      if (['getTab', 'saveTab', 'getTabs'].includes(message.operation)) return tabData(message, sender.tab, script, metadata);
      if (message.operation === 'openTab' || message.operation === 'closeTab') return tabRequest(message, sender, script, connection);
      if (message.operation === 'cookie') return cookieRequest(message, metadata, sender, pageURL, connection);
      if (['clipboard', 'notification', 'notificationClick', 'removeNotification', 'download'].includes(message.operation))
        return actions.request(message, script, metadata, connection, pageURL);
      if (message.operation === 'request') {
        const { key } = transfer;
        const active = [...requests.values()];
        if (requests.has(key) || active.length >= 32 || active.filter(item => item.connection === connection).length >= 4 ||
            active.filter(item => item.connection.sender.tab.id === sender.tab.id).length >= 8 ||
            active.filter(item => item.connection.scriptId === script.id).length >= 8) throw new Error('Too many active userscript network requests.');
        const details = network.validateForSender(message.details, metadata, sender), controller = new AbortController();
        const job = { connection, controller, requestId: message.requestId }; requests.set(key, job);
        // Authorize synchronously with other state changes, then release the
        // runner. Accepted requests are never retried after a worker restart.
        void network.request(details, controller, payload => {
          if (requests.get(key) !== job || !connections.has(connection.id)) return;
          requestEvent(job, payload);
        }).finally(() => { if (requests.get(key) === job) requests.delete(key); });
        return { ok: true };
      }
      if (message.operation === 'menus') {
        if (!connection) throw new Error('Menu commands require a native userscript connection.');
        connection.menus = menuItems(message.menus); return { ok: true };
      }
      if (message.operation === 'list') return { ok: true, keys: Object.keys(script.values) };
      if (message.operation === 'getMany') {
        const query = message.query;
        const names = query === undefined ? Object.keys(script.values) : Array.isArray(query) ? storageKeys(query) : Object.keys(core.validateValues(query));
        return { ok: true, values: Object.fromEntries(names.filter(name => Object.hasOwn(script.values, name)).map(name => [name, script.values[name]])) };
      }
      const key = ['get', 'set', 'delete'].includes(message.operation) ? storageKey(message.key) : undefined;
      if (message.operation === 'get') return Object.hasOwn(script.values, key) ? { ok: true, exists: true, value: script.values[key] } : { ok: true, exists: false };
      const before = clone(library);
      const values = new Map(Object.entries(script.values));
      if (message.operation === 'delete' || message.operation === 'deleteMany') {
        for (const name of key === undefined ? storageKeys(message.keys) : [key]) values.delete(name);
      } else if (message.operation === 'setMany') {
        for (const [name, value] of Object.entries(core.validateValues(message.values))) values.set(name, value);
      } else values.set(key, core.jsonValue(message.value));
      script.values = core.validateValues(Object.fromEntries(values));
      library.revision++;
      try {
        await api.storage.local.set({ [KEY]: core.library(library) });
        if (!sameStored(await read(), library)) throw new Error('Script values could not be verified after saving.');
      } catch (error) {
        try {
          await api.storage.local.set({ [KEY]: before });
          if (!sameStored(await read(), before)) throw new Error('Script value rollback could not be verified.');
        } catch (rollback) {
          for (const connection of connections.values()) if (connection.scriptId === script.id) closeConnection(connection);
          throw new Error(errorText(error) + ' Value rollback failed: ' + errorText(rollback));
        }
        throw error;
      }
      for (const subscriber of connections.values()) {
        if (!subscriber.ready || subscriber.scriptId !== script.id || subscriber.token !== script.token) continue;
        try { subscriber.port.postMessage({ type: 'values', origin: connection?.id, ...valueSnapshot(script, subscriber.metadata, library.revision) }); }
        catch { dropConnection(subscriber); }
      }
      return { ok: true, ...valueSnapshot(script, metadata, library.revision) };
    }
    async function ranInDocument(script, tab, documentId) {
      const row = (await readTabRows()).find(row => row.id === script.id && row.tab === tab && row.manual === documentId);
      return !!row && row.stamp === await tabStamp(script.token);
    }
    async function runManual(script, tab, frame) {
      await network.verify(script);
      const policy = script.sourceURL ? await updates.policy() : {};
      const stamp = await tabStamp(script.token);
      const rows = (await readTabRows()).filter(row => !row.manual || row.id !== script.id || row.tab !== tab.id);
      rows.push({ id: script.id, tab: tab.id, stamp, manual: frame.documentId });
      if (core.bytes(JSON.stringify(rows)) > 1048576) throw new Error('The 1 MiB userscript tab storage limit was reached.');
      // Recheck the exact route inside the isolated world. A page can change
      // it without changing documentId while the approval is being verified.
      const { js, worldId } = core.registration(script, undefined, policy, { url: frame.result, expires: Date.now() + FRAME_TIMEOUT });
      const [result] = await frameTask({ tab, frameId: 0 }, null, () => api.userScripts.execute({
        target: { tabId: tab.id, documentIds: [frame.documentId] }, world: 'USER_SCRIPT', worldId, js, injectImmediately: true }));
      if (result?.frameId !== 0 || result.error || result.result !== true ||
          result.documentId && result.documentId !== frame.documentId) throw new Error('Could not confirm the manual run. Reload the page before trying again.');
      // GM traffic is serialized behind this command, including the
      // connection opened synchronously by the newly started script.
      await writeTabRows(rows);
    }
    async function manualCommands(library, available, message) {
      const running = message.type === 'US_RUN_ONCE';
      const candidates = [];
      for (const script of library.scripts) {
        if (!script.enabled || running && script.id !== message.id) continue;
        const metadata = core.parse(script.source);
        if (metadata.runAt === 'context_menu') candidates.push({ script, metadata });
      }
      if (!candidates.length) return [];
      const tab = await api.tabs.get(message.tabId);
      const matches = candidates.filter(({ metadata }) => core.allows(metadata, tab.url) &&
        (!metadata.runIn.length || contextMatches(metadata, tab)));
      if (!matches.length) return [];
      const [frame] = await currentFrame({ tab, frameId: 0 });
      if (frame?.frameId !== 0 || !frame.documentId || frame.error || frame.result !== tab.url) return [];
      const commands = [];
      for (const { script, metadata } of matches) {
        const worldId = core.nativeId(script.id);
        if (!available.worlds.some(world => world.worldId === worldId && !!world.messaging === core.needsMessaging(metadata)) ||
            available.scripts.some(item => item.worldId === worldId) ||
            await ranInDocument(script, tab.id, frame.documentId)) continue;
        const manual = { id: script.id, revision: script.revision, documentId: frame.documentId, url: frame.result };
        if (running) {
          if (Object.keys(manual).some(key => manual[key] !== message[key])) break;
          manualTab = tab.id;
          try { await runManual(script, tab, frame); }
          finally { manualTab = undefined; }
        }
        commands.push({ manual, caption: 'Run once', scriptName: metadata.name, frameId: 0 });
      }
      return commands;
    }
    // Only a locally selected, live registration can be shared. The selector
    // and session ticket never enter the MCP protocol or another script.
    function handlerMessage(message, connection) {
      if (!connection || connection.metadata.injection !== 'content' || connection.sender.frameId !== 0 ||
          !connection.sender.documentId || connection.sender.tab.incognito !== false)
        throw new Error('MCP requires an isolated, non-private top document.');
      rateLimit(connection);
      if (message.operation === 'mcpRegister') {
        const handlers = boundedPayload(message.handlers), names = new Set();
        if (!Array.isArray(handlers) || handlers.length > 8) throw new Error('At most eight MCP handlers.');
        for (const item of handlers) {
          if (!item || typeof item.name !== 'string' || !/^[a-zA-Z][\w.-]{0,63}$/.test(item.name) || names.has(item.name) ||
              typeof item.description !== 'string' || item.description.length > 512 || !item.inputSchema ||
              typeof item.inputSchema !== 'object' || Array.isArray(item.inputSchema) ||
              Object.keys(item).some(key => !['name', 'description', 'inputSchema'].includes(key)))
            throw new Error('Invalid MCP handler description.');
          names.add(item.name);
        }
        connection.share?.close();
        connection.handlers = handlers;
        connection.target = handlers.length ? crypto.randomUUID() : null;
        return { ok: true };
      }
      const share = connection.share;
      if (!share || share.ticket !== message.ticket) throw new Error('Handler access has ended.');
      const { callId } = message;
      if (message.operation === 'mcpReport') {
        if (callId !== undefined && !share.recent.has(callId)) throw new Error('Unknown handler call.');
        share.record({ callId, report: boundedPayload(message.data) });
      } else {
        if (!share.pending || share.pending.id !== callId) throw new Error('Handler call expired.');
        const result = message.error === undefined ? { value: boundedPayload(message.data) }
          : { error: String(message.error).slice(0, 512) };
        share.record({ callId, ...result });
        share.finish({ ok: !result.error, callId, ...result });
      }
      return { ok: true };
    }
    function handlerChoices() {
      return [...connections.values()].filter(item => item.ready && item.target).map(item => ({
        target: item.target, tab: item.sender.tab.id, origin: new URL(item.sender.url).origin,
        name: item.metadata.name, handlers: item.handlers.map(h => h.name)
      }));
    }
    function shareHandlers(target) {
      const item = target && [...connections.values()].find(entry => entry.ready && entry.target === target);
      if (!item || item.share) throw new Error('Refresh and select a current script.');
      const results = [], ticket = crypto.randomUUID();
      const share = { ticket, recent: new Set(), pending: null,
        record(entry) {
          results.push({ at: Date.now(), ...entry });
          if (results.length > 8) results.shift();
        },
        finish(result) {
          const pending = share.pending;
          if (!pending) return;
          clearTimeout(pending.timer); share.pending = null; pending.resolve(result);
        },
        close() {
          if (item.share !== share) return;
          item.share = null;
          results.length = 0; share.recent.clear();
          share.finish({ ok: false, error: 'Handler access has ended.' });
          if (connections.has(item.id)) try { item.port.postMessage({ type: 'mcpAccess' }); } catch { dropConnection(item); }
        },
        async read(name, args) {
          // Serialize just the authorization check with script mutations.
          // Never hold the scheduler while waiting for a script to reply.
          await enqueue(async () => {
            if (item.share !== share) throw new Error('Handler access has ended.');
            await authorize({ type: 'US_VALUE', operation: 'mcpRegister', id: item.scriptId, token: item.token }, item.sender);
          });
          if (item.share !== share || !connections.has(item.id)) throw new Error('Handler access has ended.');
          if (name === 'module_engine_script_handlers') return { ok: true, handlers: item.handlers };
          if (name === 'module_engine_script_results') return { ok: true, results: results.filter(r => Date.now() - r.at < 300000) };
          if (name !== 'module_engine_script_call' || !item.handlers.some(handler => handler.name === args.name))
            throw new Error('Unknown handler.');
          if (share.pending) throw new Error('A handler is already running.');
          const params = boundedPayload(JSON.parse(args.params ?? '{}')), id = crypto.randomUUID();
          share.recent.add(id);
          if (share.recent.size > 8) share.recent.delete(share.recent.values().next().value);
          return new Promise(resolve => {
            const timer = setTimeout(() => {
              share.recent.delete(id);
              share.finish({ ok: false, error: 'Handler timed out. It may still be running. No retry was made.' });
            }, 3000);
            share.pending = { id, timer, resolve };
            try { item.port.postMessage({ type: 'mcpCall', callId: id, name: args.name, params, ticket }); }
            catch { dropConnection(item); }
          });
        }
      };
      item.port.postMessage({ type: 'mcpAccess', ticket });
      item.share = share;
      return share;
    }
    function menuGroups(tabId) {
      const groups = new Map(), output = [];
      for (const item of connections.values()) if (item.ready && item.sender.tab.id === tabId) {
        for (const menu of item.menus) {
          const key = JSON.stringify([item.scriptId, menu.caption, menu.title, menu.accessKey]);
          const candidates = groups.get(key) || [];
          const group = !menu.clickedFrame && candidates.find(group => !group.members.some(m => m.frameId === item.sender.frameId));
          const member = { connectionId: item.id, id: menu.id, frameId: item.sender.frameId };
          if (group) {
            group.members.push(member);
            group.autoClose &&= menu.autoClose;
          } else {
            const command = { ...menu, ...member, scriptName: item.metadata.name };
            output.push(command);
            if (!menu.clickedFrame) {
              command.members = [member];
              candidates.push(command); groups.set(key, candidates);
            }
          }
        }
      }
      return output;
    }
    async function menuCommand(message) {
      if (!Number.isInteger(message.tabId) || message.tabId < 0) throw new Error('Choose a page tab for script commands.');
      const library = await read(), available = await access();
      reconcileConnections(library, available.available);
      if (message.type !== 'US_MENU_RUN') {
        const active = library.enabled && available.available;
        const commands = active ? await manualCommands(library, available, message) : [];
        if (message.type === 'US_RUN_ONCE') {
          if (!commands.length) throw new Error('This run expired or the page changed. Refresh commands.');
          return { ok: true };
        }
        if (active) commands.push(...menuGroups(message.tabId));
        // Only display strings are escaped. Native command IDs and grouping stay intact.
        for (const command of commands) {
          for (const key of ['caption', 'title', 'scriptName']) if (command[key]) command[key] = core.escapeBidi(command[key]);
        }
        return { ok: true, active, commands };
      }
      const menu = menuGroups(message.tabId).find(item => item.connectionId === message.connectionId && item.id === message.menuId);
      if (!menu || (menu.members?.length > 1 || message.members) && !sameStored(message.members, menu.members))
        throw new Error('This menu command has expired. Refresh the popup.');
      const targets = menu.members || [menu];
      for (const member of targets) {
        const current = connections.get(member.connectionId);
        if (!current) throw new Error('Menu frame closed. Refresh the popup.');
        await authorize({ type: 'US_VALUE', operation: 'menus', id: current.scriptId, token: current.token }, current.sender);
      }
      const event = Object.fromEntries(['altKey', 'ctrlKey', 'metaKey', 'shiftKey'].map(key => [key, message.event?.[key] === true]));
      const key = message.event?.key;
      if (key === 'Enter' || key === ' ' || key && key === menu.accessKey) {
        event.key = key;
        event.code = key === ' ' ? 'Space' : key === 'Enter' ? 'Enter' : '';
      }
      for (const member of targets) connections.get(member.connectionId)?.port.postMessage({ type: 'menu', id: member.id, event });
      return { ok: true, autoClose: menu.autoClose };
    }
    const start = () => enqueue(async () => {
      try { await snapshot(); }
      catch (error) {
        lastError = errorText(error);
        for (const connection of connections.values()) closeConnection(connection);
        // Invalid persistent data must not leave old scripts executing, or erase it.
        try { const current = await access(); if (current.available) await apply({ scripts: [], worlds: [] }, current); }
        catch (cleanup) { lastError += ' Could not remove stale registrations: ' + errorText(cleanup); }
      }
      try { await updates.start(); }
      catch (error) { console.warn('[Module Engine] Could not schedule userscript update checks:', errorText(error)); }
    });
    bindMessages();
    api.permissions?.onAdded?.addListener(() => { void start(); });
    api.permissions?.onRemoved?.addListener(() => { void start(); });
    api.tabs?.onRemoved?.addListener(tabId => {
      frameProbes.delete(tabId);
      queueTabCleanup(tabId);
      for (const job of tabs.values()) if (job.tabId === tabId) tabEvent(job, 'closed');
      for (const connection of connections.values()) if (connection.sender.tab.id === tabId) closeConnection(connection);
    });
    api.tabs?.onUpdated?.addListener((tabId, change, tab) => {
      if (audioConnections.size && (change.mutedInfo || typeof change.audible === 'boolean')) audioChanged(tabId, change, tab);
      // A same-document navigation may move a top-frame script outside its
      // declared scope without disconnecting its native port.
      if (!change.url) return;
      for (const connection of connections.values()) if (connection.ready && connection.sender.tab.id === tabId &&
          connection.sender.frameId === 0 && !core.allows(connection.metadata, change.url)) closeConnection(connection);
    });
    return Object.freeze({
      start,
      withBackup: work => updates.exclusive(() => enqueue(async () => {
        const library = await read();
        let current, replacement;
        try {
          const result = await work({ library, prepare: async portable => {
            replacement = ModuleEngineBackup.restoredLibrary(portable, library.revision + 1);
            current = await access();
            if (!current.available && !current.denied && library.enabled) throw new Error(current.error);
            if (current.available) await apply(await target(replacement), current);
            return replacement;
          } });
          if (replacement) {
            updates.cancel('A backup was restored. Update checks were cancelled.');
            reconcileConnections(replacement, current.available);
            lastError = '';
          }
          return result;
        } catch (error) {
          if (current?.available) {
            try { await restore(current); }
            catch (rollback) {
              for (const connection of connections.values()) closeConnection(connection);
              lastError = errorText(error) + ' Userscript rollback could not be verified: ' + errorText(rollback);
              throw new Error(lastError);
            }
          }
          throw error;
        }
      })),
      inspect: () => enqueue(inspect), handlerChoices, shareHandlers,
      setDiagnosticSink: sink => { diagnosticSink = typeof sink === 'function' ? sink : null; diagnosticRates.clear(); },
      request: message => message.type === 'US_PREPARE_ASSETS' ? prepareAssets(message)
        : ['US_FETCH_SOURCE', 'US_CHECK_UPDATE'].includes(message.type) ? fetchSource(message)
        // Update state has its own writer and never holds the manager queue during downloads.
        : message.type === 'US_UPDATE_STATE' ? updates.view()
        : message.type === 'US_UPDATE_SETTINGS' ? updates.setSettings(message.settings).then(async result => {
          if ('autoCheck' in message.settings || 'autoApply' in message.settings) await enqueue(async () => {
            const library = await read();
            if (library.enabled && library.scripts.some(script => script.enabled && script.sourceURL)) await synchronize(library);
          });
          return result;
        })
        : message.type === 'US_STAGED_REVIEW' ? updates.stagedReview(message)
        : message.type === 'US_CHECK_ALL' ? updates.runChecks({ force: true }).then(async result => ({ ...await updates.view(), result }))
        : enqueue(() => command(message), {
          disable: message.type === 'US_DELETE' || message.type === 'US_ENABLE' && message.enabled === false ||
            message.id !== undefined && (message.type === 'US_SAVE' || message.type === 'US_APPLY_SOURCE'),
          script: message
        }),
      allowNavigation: (tabId, url) => updates.allowNavigation(tabId, url),
      state: () => enqueue(async () => {
        const result = await snapshot();
        return { enabled: result.enabled, active: result.active, available: result.available,
          count: result.scripts.filter(script => script.enabled).length, error: result.error, needsPermission: result.needsPermission };
      }),
      setEnabled: enabled => enqueue(async () => {
        if (typeof enabled !== 'boolean') throw new Error('Invalid userscript module switch.');
        if (!enabled) { for (const job of assetJobs.values()) job.controller.abort(); assetJobs.clear(); }
        if (!enabled) { for (const job of sourceJobs.values()) job.controller.abort(new Error('Userscripts were paused. Script download cancelled.')); sourceJobs.clear(); }
        if (!enabled) updates.cancel('Userscripts were paused. Update checks were cancelled.');
        const before = await read(), next = clone(before); next.enabled = enabled;
        if (enabled !== before.enabled) for (const script of next.scripts) script.token = token();
        return commit(before, next, enabled);
      }, { disable: enabled === false })
    });
  }
  globalThis.BlockAdsUserScripts = Object.freeze({ create, KEY });
})();
