/* A private translation has no page-facing response channel or persistent text. */
(() => {
  'use strict';
  const api = globalThis.browser || chrome;
  const byId = id => document.getElementById(id);
  const status = byId('status'), result = byId('result'), stop = byId('stop');
  const controller = new AbortController(), { signal } = controller;
  const connector = ModuleEngineTranslationServer;
  const cancel = () => controller.abort();
  byId('close').addEventListener('click', () => window.close());
  stop.addEventListener('click', cancel);
  window.addEventListener('pagehide', cancel, { once:true });

  async function read(job) {
    const port = await connector.connectSnapshot(api, job, 'reader', signal);
    if (signal.aborted) {
      port.disconnect();
      signal.throwIfAborted();
    }
    return new Promise(resolve => {
      const finish = message => {
        signal.removeEventListener('abort', abort);
        port.disconnect();
        resolve(message);
      };
      const abort = () => finish({ cancelled:true });
      signal.addEventListener('abort', abort, { once:true });
      port.onDisconnect.addListener(() => {
        void api.runtime.lastError;
        signal.removeEventListener('abort', abort);
        resolve({ error:'The source tab changed. Start a new translation from that page.' });
      });
      port.onMessage.addListener(finish);
      port.postMessage(job);
    });
  }

  async function run() {
    const { ok, job, server } = await api.runtime.sendMessage({ type:'TRANSLATOR_READER' });
    signal.throwIfAborted();
    if (!ok) {
      status.textContent = 'This request has expired. Start a new translation in Module Engine.';
      return;
    }
    const names = new Intl.DisplayNames(['en'], { type:'language' });
    byId('model').textContent = 'Local LLM · ' + server.model;
    byId('language').textContent = (job.from === 'auto' ? 'Auto-detect' : names.of(job.from)) + ' → ' + names.of(job.to);
    result.lang = job.to;
    stop.hidden = false;
    const changed = (changes, area) => {
      if (area === 'local' && changes.translatorServer && changes.translatorServer.newValue?.id !== server.id) cancel();
    };
    const revoked = removed => { if (removed.data_collection?.includes('websiteContent')) cancel(); };
    api.storage.onChanged.addListener(changed);
    api.permissions.onRemoved.addListener(revoked);
    try {
      if (job.mode === 'range') status.textContent = 'Choose the first and last paragraphs in the source tab.';
      const snapshot = await read(job);
      if (snapshot.cancelled) { window.close(); return; }
      const self = await api.tabs.getCurrent();
      await api.tabs.update(self.id, { active:true });
      signal.throwIfAborted();
      if (snapshot.error || typeof snapshot.text !== 'string' || !snapshot.text || snapshot.text.length > 315000) {
        status.textContent = snapshot.error || 'Select a shorter passage and try again.';
        return;
      }
      const { translatorServer } = await api.storage.local.get('translatorServer');
      if (translatorServer?.id !== server.id) { status.textContent = 'The server changed. Start a new translation.'; return; }
      if (typeof api.runtime.getBrowserInfo === 'function') {
        const { data_collection: consent } = await api.permissions.getAll();
        if (Array.isArray(consent) && !consent.includes('websiteContent')) {
          status.textContent = 'Open Module Engine and grant website content permission first.';
          return;
        }
      }
      const session = {
        translate: text => connector.translate(server, { text, from:job.from, to:job.to }, controller)
      };
      status.textContent = 'Translating…';
      await ModuleEngineTranslation.translate(session, snapshot.text, signal, (part, end, length) => {
        result.hidden = false;
        result.append(part);
        status.textContent = 'Translating · ' + Math.round(end / length * 100) + '%';
      });
      status.textContent = snapshot.limited ? 'Partial translation · Page limit reached' : 'Translation complete';
    } finally {
      api.storage.onChanged.removeListener(changed);
      api.permissions.onRemoved.removeListener(revoked);
    }
  }
  run().catch(error => {
    status.classList.add('error');
    status.textContent = signal.aborted && signal.reason?.name === 'AbortError' ? 'Translation stopped.' :
      connector.describe(error);
  }).finally(() => { stop.hidden = true; });
})();
