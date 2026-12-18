/* A frame can receive both manifest entries and the on-demand picker in
   the same isolated world. Install this helper only once. */
(() => {
  'use strict';
  if (globalThis.ModuleEnginePageRequests) return;
  const runtime = (globalThis.browser || globalThis.chrome).runtime;
  const firefox = runtime.getURL?.('').startsWith('moz-extension://');

  // Firefox reports a sendMessage reply to an unloaded document before any
  // caller catch can run. A short-lived port can be closed on pagehide. Use a
  // fresh connection for each read so the sender reflects the current top URL.
  function send(name, message) {
    if (!firefox) return runtime.sendMessage(message);
    return new Promise((resolve, reject) => {
      const port = runtime.connect({ name });
      let done = false;
      const timer = setTimeout(() => finish(null, new Error('Page request timed out.')), 30000);
      function cancel(event) {
        if (event.isTrusted) finish({ cancelled: true });
      }
      function finish(result, error) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        removeEventListener('pagehide', cancel, true);
        port.disconnect();
        if (error) reject(error);
        else resolve(result);
      }
      addEventListener('pagehide', cancel, true);
      port.onDisconnect.addListener(() => finish(null, port.error || new Error('Page request connection closed.')));
      port.onMessage.addListener(result => finish(result));
      try { port.postMessage(message); }
      catch (error) { finish(null, error); }
    });
  }
  globalThis.ModuleEnginePageRequests = Object.freeze({
    cancelsOnPageHide: firefox,
    settings: message => send('ME_PAGE_SETTINGS', message),
    picker: message => send('ME_PICKER', message),
    rules: message => send('ME_RULES_READ', message)
  });
})();
