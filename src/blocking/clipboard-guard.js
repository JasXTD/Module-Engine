/* Only selected Maximum and Lockdown pages. Stop scripted replacements
 * without inspecting selection text, clipboard contents or write payloads. */
(() => {
  'use strict';
  const installed = new WeakSet();
  const descriptor = Object.getOwnPropertyDescriptor, define = Object.defineProperty;
  const apply = Reflect.apply, lower = String.prototype.toLowerCase;
  function replace(proto, name, replacement) {
    const old = proto && descriptor(proto, name);
    if (typeof old?.value !== 'function' || !(old.configurable || old.writable)) return;
    define(proto, name, { ...old, value: replacement(old.value) });
  }
  function guard(win) {
    let doc;
    try { doc = win.document; } catch { return; } // Cross-origin frame.
    if (!doc || installed.has(doc)) return;
    installed.add(doc);
    const reject = win.Promise.reject.bind(win.Promise), Exception = win.DOMException;
    const stop = win.Event.prototype.stopImmediatePropagation;
    // Keep the native keyboard/context-menu copy and cut default actions.
    for (const type of ['copy', 'cut']) win.addEventListener(type, event => apply(stop, event, []), true);
    for (const key of ['writeText', 'write']) {
      replace(win.Clipboard?.prototype, key, () => function blockedClipboardWrite() {
        return reject(new Exception('Page clipboard writes are blocked by Module Engine.', 'NotAllowedError'));
      });
    }
    replace(win.Document.prototype, 'execCommand', original => function execCommand(command, ...rest) {
      if (typeof command !== 'string') return false;
      const name = apply(lower, command, []);
      return name === 'copy' || name === 'cut' ? false : apply(original, this, [command, ...rest]);
    });
    // Cover newly created same-origin realms before a page can borrow their
    // APIs. The notification guard may already wrap these native getters.
    const proto = win.HTMLIFrameElement.prototype;
    for (const key of ['contentWindow', 'contentDocument']) {
      const old = descriptor(proto, key);
      if (!old?.get || !old.configurable) continue;
      define(proto, key, { ...old, get() {
        const value = apply(old.get, this, []);
        const frame = key === 'contentWindow' ? value : value?.defaultView;
        if (frame) guard(frame);
        return value;
      } });
    }
    win.addEventListener('load', event => {
      if (event.isTrusted && event.target?.localName === 'iframe') void event.target.contentWindow;
    }, true);
  }
  guard(window);
})();
