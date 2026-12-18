/* Isolated-world fallback for ordinary submits, including documents a
 * service worker can return without the sandbox and form-action headers. */
(() => {
  'use strict';
  if (globalThis.moduleEngineLockdown === true) return;
  globalThis.moduleEngineLockdown = true;
  window.addEventListener('submit', event => {
    if (!(event.target instanceof HTMLFormElement)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  window.navigation?.addEventListener('navigate', event => {
    if (event.isTrusted && event.cancelable && event.formData) event.preventDefault();
  });
})();
