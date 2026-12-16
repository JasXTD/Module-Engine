/* Optional browser capabilities, separate from ad blocking. */
(() => {
  'use strict';
  const errorText = error => error?.message || String(error);
  function normalize(kind, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Use helper options.');
    const string = (value, limit, label) => {
      if (typeof value !== 'string' || new TextEncoder().encode(value).length > limit) throw new TypeError(label + ' must be a string within its size limit.');
      return value;
    };
    if (kind === 'clipboard') {
      if (Object.keys(input).some(key => !['data', 'type'].includes(key))) throw new Error('Unsupported clipboard option.');
      const type = input.type ?? 'text/plain';
      if (!['text', 'html', 'text/plain', 'text/html'].includes(type)) throw new Error('Clipboard supports text/plain or text/html.');
      return { data: string(input.data, 1048576, 'Clipboard data'), type: type === 'text' ? 'text/plain' : type === 'html' ? 'text/html' : type };
    }
    if (kind === 'notification') {
      if (Object.keys(input).some(key => !['text', 'title', 'image', 'silent', 'tag', 'timeout', 'url', 'highlight'].includes(key))) throw new Error('Unsupported notification option.');
      if (input.highlight !== undefined && typeof input.highlight !== 'boolean') throw new TypeError('highlight must be a boolean.');
      if (input.url !== undefined && !string(input.url, 4096, 'Notification URL').trim()) throw new TypeError('Use a notification URL.');
      if (input.timeout !== undefined && (!Number.isSafeInteger(input.timeout) || input.timeout < 0 || input.timeout > 30000))
        throw new Error('Notification timeout must be 0 to 30000 milliseconds.');
      const text = string(input.text ?? (input.highlight ? 'Return to the sending tab' : ''), 4096, 'Notification text'), title = string(input.title ?? '', 256, 'Notification title');
      if (!text.trim()) throw new Error('Notification text is required.');
      const tag = string(input.tag ?? '', 128, 'Notification tag'), image = input.image ?? '';
      if (typeof image !== 'string' || image && (image.length > 32768 || !/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i.test(image))) throw new Error('Notification images must be small inline raster data URLs.');
      if (input.silent !== undefined && typeof input.silent !== 'boolean') throw new TypeError('silent must be a boolean.');
      return { text, title, image, tag, silent: input.silent === true, ...(input.timeout ? { timeout: input.timeout } : {}),
        ...(input.url ? { url: input.url } : {}), ...(input.highlight ? { highlight: true } : {}) };
    }
    if (kind === 'download') {
      const name = string(input.name, 240, 'Download filename');
      if (!name || name !== name.trim() || /[<>:"/\\|?*\u0000-\u001f\u007f\u2028\u2029\p{Default_Ignorable_Code_Point}]/u.test(name) || /[. ]$/.test(name) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error('Use a single valid filename, without directories or reserved device names.');
      if (!/^.+\.(?:bin|txt|csv|json|pdf|png|jpe?g|gif|webp|avif|bmp|mp3|m4a|wav|flac|ogg|mp4|m4v|mkv|webm|mov|srt|vtt)$/i.test(name))
        throw Object.assign(new Error('Unsupported download filename. Use a permitted data, document, image, audio or video extension.'), { downloadCode: 'not_whitelisted' });
      if (input.saveAs !== undefined && typeof input.saveAs !== 'boolean') throw new TypeError('saveAs must be a boolean.');
      const conflictAction = input.conflictAction ?? 'uniquify';
      if (!['uniquify', 'prompt'].includes(conflictAction)) throw new Error('conflictAction must be uniquify or prompt. Scripts cannot overwrite existing files.');
      return { name, saveAs: input.saveAs === true, conflictAction };
    }
    throw new Error('Unknown helper.');
  }
  function permissions(grants, firefox = false) {
    const has = name => grants.includes('GM_' + name) || grants.includes('GM.' + name);
    const network = has('xmlhttpRequest') || grants.includes('GM.xmlHttpRequest');
    return [...new Set([...(has('setClipboard') ? ['clipboardWrite', ...(!firefox ? ['offscreen'] : [])] : []),
      ...(has('notification') ? ['notifications'] : []), ...(has('download') ? ['downloads'] : []),
      // Firefox requires cookie access to open a tab in a container.
      ...(has('cookie') || firefox && has('openInTab') ? ['cookies'] : []),
      ...(firefox && (network || has('download')) ? ['webRequestBlocking'] : []), ...(!firefox && network ? ['offscreen'] : [])])];
  }
  // The calling tab's top-level site and registrable domain. Unknown suffixes
  // use the Public Suffix List default rule (the last label), like browsers.
  function topLevel(value) {
    const url = new URL(value), host = url.hostname; let domain = host;
    if (!host.startsWith('[') && !/^\d+(?:\.\d+){3}$/.test(host) && host.includes('.')) {
      const suffix = BlockAdsMatching.publicSuffix(host) || host.slice(host.lastIndexOf('.') + 1);
      if (host !== suffix) domain = host.split('.').slice(-suffix.split('.').length - 1).join('.');
    }
    return { site: url.protocol + '//' + domain, domain };
  }
  function cookieHostAllowed(host, own, metadata) {
    return host === own || BlockAdsUserScriptNetwork.connectAllowed(host, own, metadata.connects);
  }
  function cookieOptions(method, input, metadata, pageURL, context = {}) {
    const shared = ['url', 'name', 'storeId', 'partitionKey', 'firstPartyDomain'];
    const options = {
      list: [...shared, 'domain', 'path', 'secure', 'session'],
      set: [...shared, 'value', 'domain', 'path', 'secure', 'httpOnly', 'sameSite', 'expirationDate'],
      delete: shared
    };
    if (!Object.hasOwn(options, method) || !input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !options[method].includes(key))) throw new Error('Unsupported cookie operation or option.');
    const details = { ...input }, own = new URL(pageURL);
    if (details.url !== undefined && (typeof details.url !== 'string' || details.url.length > 4096 || /[\s\u0000-\u001f]/.test(details.url))) throw new Error('Use an absolute HTTP(S) cookie URL without credentials.');
    const url = new URL(details.url ?? pageURL);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an absolute HTTP(S) cookie URL without credentials.');
    const allowed = host => cookieHostAllowed(host, own.hostname, metadata);
    if (!allowed(url.hostname)) throw new Error('Cookie destination requires an explicit @connect entry; the default is the current host.');
    url.hash = ''; details.url = url.href;
    for (const name of ['name', 'value', 'domain', 'path', 'storeId']) if (details[name] !== undefined &&
        (typeof details[name] !== 'string' || new TextEncoder().encode(details[name]).length > (name === 'value' ? 4096 : 1024) ||
          /[\u0000-\u001f\u007f]/.test(details[name]))) throw new Error('Invalid or oversized cookie ' + name + '.');
    if (method === 'delete' && details.name === undefined) throw new Error('Cookie deletion requires a name.');
    if (details.path !== undefined && !details.path.startsWith('/')) throw new Error('Cookie paths must start with /.');
    if (details.domain !== undefined) {
      const domain = details.domain.replace(/^\./, '').toLowerCase();
      if (!domain || domain.length > 253 || domain.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) ||
          !BlockAdsUserScriptNetwork.hostMatches(url.hostname, domain)) throw new Error('Cookie domain must match the requested URL.');
      // Setting a parent-domain cookie also affects siblings, so that domain
      // needs its own authorization instead of inheriting the child host's.
      if (method === 'set' && !allowed(domain)) throw new Error('Setting a parent-domain cookie requires an explicit @connect entry for that domain.');
    }
    for (const name of ['secure', 'httpOnly', 'session']) if (details[name] !== undefined && typeof details[name] !== 'boolean') throw new Error('Cookie ' + name + ' must be a boolean.');
    if (details.sameSite !== undefined && !['unspecified', 'no_restriction', 'lax', 'strict'].includes(details.sameSite)) throw new Error('Unsupported cookie sameSite value.');
    if (details.expirationDate !== undefined && (!Number.isFinite(details.expirationDate) || details.expirationDate < 0)) throw new Error('Use a finite, nonnegative cookie expirationDate.');
    // Partitioned storage is limited to the calling page's own top-level site.
    // An omitted or empty topLevelSite would address every partition.
    if (details.partitionKey !== undefined || details.firstPartyDomain !== undefined) {
      const top = topLevel(context.topURL ?? pageURL), key = details.partitionKey;
      if (key !== undefined) {
        if (!key || typeof key !== 'object' || Array.isArray(key) || Object.keys(key).some(name => !['topLevelSite', 'hasCrossSiteAncestor'].includes(name)) ||
            key.topLevelSite !== top.site || key.hasCrossSiteAncestor !== undefined && typeof key.hasCrossSiteAncestor !== 'boolean')
          throw new Error('partitionKey.topLevelSite must be this tab’s top-level site, ' + top.site + '. Other partitions are not exposed.');
        details.partitionKey = { ...key };
      }
      if (details.firstPartyDomain !== undefined) {
        if (!context.firefox) throw new Error('firstPartyDomain is available only in Firefox.');
        if (details.firstPartyDomain !== '' && details.firstPartyDomain !== top.domain) throw new Error('firstPartyDomain must be empty or this tab’s first-party domain, ' + top.domain + '.');
      }
    }
    return details;
  }
  async function cookieRequest(api, method, input, metadata, sender, pageURL, verify, onWriteDispatch) {
    // A subframe's partition is keyed by its tab's top-level page. Without a
    // tab URL, partition options fail closed instead of using the frame's site.
    const topURL = sender.frameId === 0 ? pageURL : sender.tab?.url;
    const firefox = typeof api.runtime.getBrowserInfo === 'function';
    const details = cookieOptions(method, input, metadata, pageURL, { topURL: topURL ?? 'about:invalid', firefox });
    const check = async () => {
      if (!api.cookies || !await api.permissions.contains({ permissions: ['cookies'] })) throw new Error('Allow cookie access in Modules & scripts before using GM_cookie.');
      await verify();
    };
    await check();
    const stores = await api.cookies.getAllCookieStores();
    const store = stores.find(item => item.tabIds.includes(sender.tab.id));
    if (!store || details.storeId !== undefined && details.storeId !== store.id) throw new Error('Cookies are restricted to the calling tab’s cookie store.');
    details.storeId = store.id;
    let key = details.partitionKey;
    if (key) {
      if (typeof api.cookies.getPartitionKey === 'function') {
        if (!sender.documentId) throw new Error('This browser cannot verify the calling document’s cookie partition.');
        const { partitionKey } = await api.cookies.getPartitionKey({ tabId: sender.tab.id, frameId: sender.frameId, documentId: sender.documentId });
        if (partitionKey?.topLevelSite !== key.topLevelSite || typeof partitionKey.hasCrossSiteAncestor !== 'boolean' ||
            key.hasCrossSiteAncestor !== undefined && key.hasCrossSiteAncestor !== partitionKey.hasCrossSiteAncestor) {
          throw new Error('The requested cookie partition does not match the calling frame.');
        }
        key = details.partitionKey = partitionKey;
      } else {
        const origin = new URL(pageURL).origin;
        if (!firefox || sender.frameId !== 0 || new URL(details.url).origin !== origin || key.hasCrossSiteAncestor === true) {
          throw new Error('This browser cannot verify the requested cookie partition.');
        }
        // A top document accessing its own origin has no cross-site ancestor.
        // Give Firefox the real origin so its native site/port rules choose the
        // partition, including on older versions without the ancestor-bit field.
        key = { topLevelSite: key.topLevelSite, hasCrossSiteAncestor: false };
        details.partitionKey = { topLevelSite: origin };
      }
    }
    const inPartition = cookie => {
      if ((cookie.firstPartyDomain || '') !== (details.firstPartyDomain || '')) return false;
      const actual = cookie.partitionKey;
      if (!key) return !actual?.topLevelSite;
      return (actual?.topLevelSite === key.topLevelSite || actual?.topLevelSite === details.partitionKey.topLevelSite) &&
        (actual.hasCrossSiteAncestor ?? (firefox ? false : undefined)) === key.hasCrossSiteAncestor;
    };
    await check();
    if (method === 'delete') {
      const cookie = await api.cookies.get(details);
      await check();
      if (!cookie) return { ok: true };
      if (!inPartition(cookie)) throw new Error('The selected cookie is outside the calling partition.');
      const domain = cookie.domain.replace(/^\./, '').toLowerCase();
      if (!cookieHostAllowed(domain, new URL(pageURL).hostname, metadata)) {
        throw new Error('Deleting a parent-domain cookie requires an explicit @connect entry for that domain.');
      }
      // remove(url, name) would select again and could delete a different domain
      // or path after the read. Expire precisely the identity we authorized.
      const expired = { ...details, name: cookie.name, path: cookie.path, value: '', expirationDate: 1,
        secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite };
      if (!cookie.hostOnly) expired.domain = domain;
      onWriteDispatch();
      await api.cookies.set(expired);
      return { ok: true };
    }
    if (method === 'set') {
      onWriteDispatch();
      // Once submitted, a native write cannot be cancelled. Preserve its actual
      // outcome; a later revocation must not turn success into a false failure.
      if (!await api.cookies.set(details)) throw new Error('The browser did not set the cookie.');
      return { ok: true };
    }
    const result = await api.cookies.getAll(details);
    await check();
    // Browsers can return partitioned entries alongside unpartitioned cookies.
    // Keep only the partition this call was allowed to address.
    const cookies = result.filter(inPartition);
    if (cookies.length > 256 || new TextEncoder().encode(JSON.stringify(cookies)).length > 1048576) throw new Error('Cookie results exceed 256 entries or 1 MiB. Narrow the URL or name filter.');
    return { ok: true, cookies };
  }
  // Serialized into each native userscript world. Callbacks never cross worlds.
  function client(send, active, report, normalize) {
    const jobs = new Map(); let sequence = 0, ready = false;
    function finish(job, error) {
      jobs.delete(job.id); job.finished = true; job.error = error;
      if (error) { job.reject?.(error); job.removeReject?.(error); if (job.kind === 'notification') report(error); }
      else {
        job.resolve?.(job.kind === 'notification' ? !!job.clicked : undefined); job.removeResolve?.();
        try { if (job.kind === 'notification') job.callbacks.ondone?.(); } catch (caught) { report(caught); }
      }
    }
    function remove(job) {
      if (job.finished) return job.error ? Promise.reject(job.error) : Promise.resolve();
      if (!active()) return Promise.reject(new Error('This notification is no longer connected.'));
      if (job.removal) return job.removal;
      job.removal = new Promise((resolve, reject) => { job.removeResolve = resolve; job.removeReject = reject; });
      if (!job.sent) finish(job);
      else void send('removeNotification', { actionId: job.id }).catch(error => {
        job.removal = undefined; job.removeReject(error); job.removeResolve = job.removeReject = undefined;
      });
      return job.removal;
    }
    function dispatch(job) {
      if (!ready || job.sent || !jobs.has(job.id)) return;
      job.sent = true;
      void send(job.kind, { actionId: job.id, details: job.details }).catch(error => {
        if (jobs.get(job.id) === job) finish(job, error);
      });
    }
    function create(kind, details, callbacks = {}, modern = false) {
      if (!active()) throw new Error('This userscript is inactive. Reload the page.');
      details = normalize(kind, details);
      if (jobs.size >= 8) throw new Error('Too many pending desktop helpers.');
      const job = { id: String(++sequence), kind, details, callbacks }; jobs.set(job.id, job);
      const result = kind === 'notification' && !modern ? {}
        : new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      if (kind === 'notification') {
        // Existing callers may use only the synchronous remove handle.
        if (modern) result.catch(() => {});
        result.remove = () => remove(job);
        Object.freeze(result);
      }
      dispatch(job); return result;
    }
    return {
      download(start, details, modern) {
        try { return start(details); }
        catch (error) {
          if (error.downloadCode !== 'not_whitelisted') throw error;
          const failure = { error: error.downloadCode, details: error.message, readyState: 4, context: details.context };
          Object.assign(error, failure);
          // Legacy callers without a failure callback depend on a synchronous
          // refusal. With a callback, report the same refusal without a transfer.
          if (!modern && !details.onerror) throw error;
          queueMicrotask(() => {
            for (const name of ['onerror', 'onloadend']) try { details[name]?.(failure); } catch (caught) { report(caught); }
          });
          return Object.assign(modern ? Promise.reject(error) : {}, { abort() {} });
        }
      },
      clipboard(data, type, callback) {
        if (typeof type === 'function' && callback === undefined) { callback = type; type = undefined; }
        if (callback !== undefined && typeof callback !== 'function') throw new TypeError('Clipboard callback must be a function.');
        if (type && typeof type === 'object') {
          if (Array.isArray(type) || Object.keys(type).some(key => !['type', 'mimetype'].includes(key)) ||
              ![type.type, type.mimetype].every(value => value === undefined || ['text', 'html', 'text/plain', 'text/html'].includes(value)))
            throw new TypeError('Clipboard supports text/plain or text/html.');
          type = type.mimetype ?? type.type;
        }
        const written = create('clipboard', { data, type });
        return callback ? written.then(() => { callback(); }) : written;
      },
      notification: (modern, options, title, image, onclick) => {
        if (typeof options === 'string') options = { text: options, title, image, onclick };
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Use notification options or text.');
        const { onclick: click, ondone = typeof title === 'function' ? title : undefined, ...details } = options;
        if ([click, ondone].some(value => value !== undefined && typeof value !== 'function')) throw new TypeError('Notification callbacks must be functions.');
        return create('notification', details, { onclick: click, ondone }, modern);
      },
      event: message => {
        const job = jobs.get(message.actionId); if (!job) return;
        if (message.event === 'click') {
          if (job.clicked) return;
          job.clicked = true;
          let prevented = false;
          try { job.callbacks.onclick?.({ preventDefault() { prevented = true; }, get defaultPrevented() { return prevented; } }); }
          catch (error) { prevented = true; report(error); }
          if (message.ticket) void send('notificationClick', { actionId: job.id, ticket: message.ticket, prevented }).catch(report);
        }
        else if (message.event === 'done') finish(job);
        else if (message.event === 'error') finish(job, new Error(message.error || 'Desktop helper failed.'));
      },
      ready: () => { ready = true; for (const job of jobs.values()) dispatch(job); },
      disconnect: () => { ready = false; for (const job of [...jobs.values()]) finish(job, new Error('Userscript connection closed; desktop action was not retried.')); }
    };
  }
  function create(api, isLive, activate) {
    const jobs = new Map(), rates = new Map();
    let clipboardTail = Promise.resolve(), notificationCleanup;
    const offscreen = BlockAdsOffscreen.create(api);
    const alive = job => !job.cancelled && jobs.get(job.key) === job && isLive(job.connection);
    function emit(job, event, payload = {}) {
      if (!alive(job)) return;
      try { job.connection.port.postMessage({ type: job.kind === 'download' ? 'download' : 'action',
        ...(job.kind === 'download' ? { requestId: job.id } : { actionId: job.id }), ...payload, event }); }
      catch { drop(job.connection); }
    }
    function forget(job) {
      clearTimeout(job.timer);
      job.releaseBudget?.();
      if (job.objectURL) { URL.revokeObjectURL(job.objectURL); job.objectURL = undefined; }
      if (jobs.get(job.key) === job) jobs.delete(job.key);
    }
    function finish(job, event, payload) { emit(job, event, payload); forget(job); }
    async function allowed(job) {
      const permission = job.kind === 'clipboard' ? 'clipboardWrite' : job.kind === 'notification' ? 'notifications' : 'downloads';
      if (!await api.permissions.contains({ permissions: [permission] }))
        throw Object.assign(new Error('Allow ' + permission + ' in Modules & scripts before using this helper.'), { downloadCode: 'not_permitted' });
      if (!alive(job)) throw new Error('This userscript is inactive.');
    }
    async function copy(details, job) {
      if (typeof document !== 'undefined') return BlockAdsClipboard.write(details);
      if (!await api.permissions.contains({ permissions: ['offscreen'] }) || !api.offscreen) throw new Error('Allow clipboard helper access in Modules & scripts.');
      const release = await offscreen.acquire();
      try {
        await allowed(job);
        const response = await api.runtime.sendMessage({ type: 'ME_CLIPBOARD_WRITE', details });
        if (!response?.ok) throw new Error(response?.error || 'Clipboard helper did not respond.');
      } finally { await release(); }
    }
    async function clearNativeNotification(id) {
      if (!api.notifications) throw new Error('Notification permission is unavailable for cleanup.');
      return api.notifications.clear(id);
    }
    async function clearNotification(job) {
      if (job.clearing) return;
      job.clearing = true;
      clearTimeout(job.timer);
      if (job.nativeId !== undefined) await clearNativeNotification(job.nativeId);
      finish(job, 'done');
    }
    async function cancelDownload(job) {
      if (job.nativeId !== undefined) await api.downloads.cancel(job.nativeId);
    }
    function cancel(job) {
      if (job.cancelled) return;
      clearTimeout(job.timer);
      job.cancelled = true; job.controller?.abort();
      if (job.nativeId !== undefined && !job.creating) {
        const work = job.kind === 'notification' ? clearNativeNotification(job.nativeId) : cancelDownload(job);
        void work.catch(error => console.warn('[Module Engine] Helper cleanup:', error)).finally(() => forget(job));
      }
      // Pending native creation remains counted until it returns, then is
      // cleared/cancelled. Never retry it or delete a completed user file.
    }
    function drop(connection) { for (const job of jobs.values()) if (job.connection === connection) cancel(job); }
    function abortDownload(connection, id) {
      const job = jobs.get(connection.id + ':download:' + id);
      if (!job || job.cancelled) return;
      emit(job, 'abort', { readyState: 4, error: 'Download aborted.' });
      cancel(job);
    }
    function pauseDownloads(affected, reason) {
      for (const job of jobs.values()) {
        if (job.kind !== 'download' || job.cancelled || !affected(job.connection)) continue;
        // The port remains usable if saving the pause fails. Settle the caller
        // now and let cancel() also handle a native ID that arrives later.
        emit(job, 'error', { readyState: 4, error: reason });
        cancel(job);
      }
    }
    async function notify(job, details, scriptName) {
      await prepareNotifications();
      await allowed(job);
      if (job.removeRequested) { finish(job, 'done'); return; }
      if (details.tag) for (const previous of [...jobs.values()]) if (previous !== job && previous.kind === 'notification' &&
          previous.connection === job.connection && previous.tag === details.tag) {
        emit(previous, 'done'); cancel(previous);
      }
      job.tag = details.tag;
      job.url = details.url;
      job.highlight = details.highlight;
      const id = 'me-us-' + crypto.randomUUID();
      job.nativeId = id;
      await api.notifications.create(id, { type: 'basic', iconUrl: details.image || api.runtime.getURL('icons/icon128.png'),
        title: scriptName + ' · ' + (details.title || 'Module Engine'),
        message: job.url ? new URL(job.url).origin + '\n' + details.text : details.text,
        // Firefox rejects this Chromium-only field, including silent:false.
        ...(typeof api.runtime.getBrowserInfo === 'function' ? {} : { silent: details.silent }) });
      if (!alive(job) || job.removeRequested) {
        await clearNotification(job);
      } else if (details.timeout && !job.ticket) job.timer = setTimeout(() => {
        if (alive(job)) void clearNotification(job).catch(error => finish(job, 'error', { error: errorText(error) }));
      }, details.timeout);
    }
    async function download(job, details, file) {
      await allowed(job);
      if (!api.downloads?.download) throw Object.assign(new Error('Browser downloads are unavailable.'), { downloadCode: 'not_supported' });
      if (!alive(job)) { forget(job); return; }
      job.releaseBudget = BlockAdsUserScriptNetwork.reserve(details, BlockAdsUserScriptNetwork.LIMITS.download);
      let loaded;
      await BlockAdsUserScriptNetwork.request(details, job.controller, payload => {
        if (payload.event === 'load') loaded = payload;
        else {
          emit(job, payload.event, payload);
          if (['error', 'abort', 'timeout'].includes(payload.event)) job.transportFailed = true;
        }
      }, { limit: BlockAdsUserScriptNetwork.LIMITS.download, budget: job.releaseBudget });
      if (!alive(job) || job.transportFailed) { forget(job); return; }
      if (!loaded || loaded.status < 200 || loaded.status >= 300) throw new Error('Download returned HTTP ' + (loaded?.status || 0) + '.');
      await allowed(job);
      if (!alive(job)) { forget(job); return; }
      job.response = loaded;
      job.creating = true;
      // Firefox disallows data: download URLs. Its background document owns a
      // Blob URL until completion/cancellation; Chromium workers use data:.
      const url = typeof api.runtime.getBrowserInfo === 'function'
        ? (job.objectURL = URL.createObjectURL(new Blob([BlockAdsUserScriptNetwork.decode(loaded.body, BlockAdsUserScriptNetwork.LIMITS.download)], { type: 'application/octet-stream' })))
        : 'data:application/octet-stream;base64,' + loaded.body;
      const id = await api.downloads.download({ url,
        filename: file.name, saveAs: file.saveAs, conflictAction: file.conflictAction });
      job.nativeId = id; job.creating = false;
      if (!alive(job)) { try { await cancelDownload(job); } finally { forget(job); } return; }
      const items = await api.downloads.search({ id });
      if (!items.length) throw new Error('The browser lost the download record.');
      downloadState(job, items[0].state, items[0].error);
    }
    function downloadState(job, state, error) {
      if (state === 'complete') finish(job, 'load', job.response);
      else if (state === 'interrupted') finish(job, error === 'USER_CANCELED' ? 'abort' : 'error', { readyState: 4, error: error || 'Download interrupted.' });
    }
    // Only a native click creates a ticket. Keep it briefly across a native
    // close so onclick can cancel the default action. Silence never navigates.
    function clicked(id) {
      for (const job of jobs.values()) {
        if (job.kind !== 'notification' || job.nativeId !== id || !alive(job) || job.removeRequested || job.ticket) continue;
        if (!job.url && !job.highlight) return emit(job, 'click');
        clearTimeout(job.timer);
        job.ticket = crypto.randomUUID();
        job.timer = setTimeout(() => {
          if (alive(job)) void clearNotification(job).catch(error => finish(job, 'error', { error: errorText(error) }));
        }, 3000);
        emit(job, 'click', { ticket: job.ticket });
      }
    }
    function acceptClick(job, message) {
      if (!job?.ticket || job.ticket !== message.ticket || job.accepted || job.removeRequested ||
          job.clearing || typeof message.prevented !== 'boolean') throw new Error('No pending notification click.');
      job.accepted = true;
      // Do not hold up revocation while a native tab lookup is pending.
      const live = () => alive(job) && !job.clearing && !job.removeRequested;
      const work = message.prevented ? Promise.resolve() : allowed(job).then(() => activate(job.connection, job.url, live));
      void work.then(() => { if (live()) return clearNotification(job); }).catch(error => {
        if (!alive(job)) return;
        emit(job, 'error', { error: errorText(error) });
        cancel(job);
      });
      return { ok: true };
    }
    function request(message, script, metadata, connection, pageURL) {
      if (!connection) throw new Error('Desktop helpers require a native userscript connection.');
      const id = message.operation === 'download' ? message.requestId : message.actionId;
      if (typeof id !== 'string' || !/^[0-9]{1,16}$/.test(id)) throw new Error('Invalid helper handle.');
      const kind = ['removeNotification', 'notificationClick'].includes(message.operation) ? 'notification' : message.operation;
      const key = connection.id + ':' + kind + ':' + id;
      if (message.operation === 'notificationClick') return acceptClick(jobs.get(key), message);
      if (message.operation === 'removeNotification') {
        const job = jobs.get(key); if (!job) return { ok: true };
        job.removeRequested = true;
        if (job.nativeId !== undefined && !job.creating) void clearNotification(job).catch(error => finish(job, 'error', { error: errorText(error) }));
        return { ok: true };
      }
      let details, file;
      if (kind === 'download') {
        const { name, saveAs, conflictAction, ...networkDetails } = message.details || {};
        file = normalize('download', { name, saveAs, conflictAction });
        // Reject before transferring: Firefox has not implemented this native value.
        if (file.conflictAction === 'prompt' && typeof api.runtime.getBrowserInfo === 'function') throw Object.assign(new Error('Firefox does not support conflictAction "prompt". Use saveAs: true to choose the destination.'), { downloadCode: 'not_supported' });
        details = BlockAdsUserScriptNetwork.validateForSender(networkDetails, metadata, connection.sender, true);
        // A background save has no reliable private destination across browsers.
        if (connection.sender.tab?.incognito !== false) throw Object.assign(new Error('Downloads require a verified non-private tab.'), { downloadCode: 'not_permitted' });
        if (details.method !== 'GET' || details.responseType !== 'blob' || details.body !== undefined || details.formData || details.upload) throw new Error('Downloads require a GET request for binary data.');
      } else details = normalize(kind, message.details);
      if (kind === 'notification' && details.url) {
        // Resolve once, before showing the destination. The click response
        // can only cancel it, never supply or change a URL.
        details.url = BlockAdsUserScriptCore.tabOptions(details.url, {}, pageURL).url;
        const destination = new URL(details.url), page = new URL(pageURL);
        if (destination.origin !== page.origin && !BlockAdsUserScriptNetwork.connectAllowed(destination.hostname, page.hostname, metadata.connects))
          throw new Error('Cross-origin notification links require @connect for the destination.');
      }
      const current = [...jobs.values()];
      if (jobs.has(key) || current.length >= 32 || current.filter(job => job.connection.scriptId === script.id).length >= 8 ||
          current.filter(job => job.connection === connection).length >= 4) throw new Error('Too many active desktop helpers.');
      const rateKey = script.id + ':' + kind, now = performance.now(), rate = rates.get(rateKey);
      if (rate && now - rate.start < 60000 && rate.count >= 32) throw new Error('At most 32 desktop actions of each kind per script per minute.');
      for (const [key, value] of rates) if (now - value.start >= 60000) rates.delete(key);
      rates.set(rateKey, { start: rate && now - rate.start < 60000 ? rate.start : now, count: rate && now - rate.start < 60000 ? rate.count + 1 : 1 });
      const job = { key, id, kind, connection, controller: new AbortController() }; jobs.set(key, job);
      let work;
      if (kind === 'clipboard') {
        // Serial clipboard writes preserve call order without holding controls.
        work = clipboardTail.then(async () => { await allowed(job); await copy(details, job); finish(job, 'done'); });
        clipboardTail = work.catch(() => {});
      } else if (kind === 'notification') {
        job.creating = true;
        work = notify(job, details, metadata.name).finally(() => { job.creating = false; });
      } else work = download(job, details, file);
      void work.catch(error => {
        finish(job, 'error', { readyState: 4, error: errorText(error), downloadCode: error.downloadCode });
        if (job.nativeId !== undefined) {
          const cleanup = job.kind === 'notification' ? clearNativeNotification(job.nativeId) : cancelDownload(job);
          void cleanup.catch(error => console.warn('[Module Engine] Helper cleanup:', error));
        }
      });
      return { ok: true };
    }
    const bound = new WeakSet();
    function listen(event, callback) {
      if (event && !bound.has(event)) { event.addListener(callback); bound.add(event); }
    }
    function bindEvents() {
      listen(api.notifications?.onClicked, clicked);
      listen(api.notifications?.onClosed, id => {
        for (const job of jobs.values()) if (job.kind === 'notification' && job.nativeId === id && !job.ticket) finish(job, 'done');
      });
      listen(api.downloads?.onChanged, delta => { for (const job of jobs.values()) if (job.kind === 'download' && job.nativeId === delta.id) downloadState(job, delta.state?.current, delta.error?.current); });
    }
    function prepareNotifications() {
      // A restarted worker cannot restore callbacks in old document worlds.
      // Clear only our userscript notifications; never replay them.
      if (!notificationCleanup) notificationCleanup = (async () => {
        if (!api.notifications || !await api.permissions.contains({ permissions: ['notifications'] })) return;
        const existing = await api.notifications.getAll();
        for (const id of Object.keys(existing)) if (id.startsWith('me-us-') && ![...jobs.values()].some(job => job.nativeId === id)) await clearNativeNotification(id);
      })().catch(error => { notificationCleanup = undefined; throw error; });
      return notificationCleanup;
    }
    bindEvents();
    void prepareNotifications().catch(error => console.warn('[Module Engine] Notification cleanup:', error));
    api.permissions?.onAdded?.addListener(change => {
      bindEvents();
      if (change.permissions?.includes('notifications')) {
        notificationCleanup = undefined;
        void prepareNotifications().catch(error => console.warn('[Module Engine] Notification cleanup:', error));
      }
    });
    api.permissions?.onRemoved?.addListener(change => {
      for (const job of jobs.values()) if ((change.permissions || []).some(permission => (job.kind === 'clipboard' ? ['clipboardWrite', 'offscreen'] : job.kind === 'download' ? ['downloads'] : ['notifications']).includes(permission))) {
        emit(job, 'error', { readyState: 4, error: 'Browser helper permission was removed.', downloadCode: 'not_permitted' }); cancel(job);
      }
    });
    return Object.freeze({ request, drop, abortDownload, pauseDownloads });
  }
  globalThis.BlockAdsUserScriptActions = Object.freeze({ normalize, permissions, client, create, cookieOptions, cookieRequest });
})();
