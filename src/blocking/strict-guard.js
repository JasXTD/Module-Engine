/* Strict sites only. Keep the browser sandbox as the primary protection.
 * The page cannot replace these isolated-world handlers. They cover common
 * default actions even when a service worker supplies the document. */
(() => {
  "use strict";
  // A frame can retry its document-scoped injection after a partial failure.
  if (globalThis.moduleEngineStrictGuard === true) return;
  globalThis.moduleEngineStrictGuard = true;

  const attr = (node, name) => node && Element.prototype.getAttribute.call(node, name);
  function opensWindow(element, override) {
    const target = override ?? attr(element, "target") ?? document.querySelector("base[target]")?.target;
    // A named target can create a new window when no such context exists.
    return Boolean(target) && !/^_(?:self|parent|top)$/i.test(target);
  }

  function guardLink(event) {
    if (!event.cancelable || event.defaultPrevented || (event.type === "auxclick" && event.button !== 1)) return;
    const link = event.composedPath().find(node =>
      ((node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement) && node.hasAttribute("href")) ||
      (node instanceof SVGAElement && (node.hasAttribute("href") || node.hasAttribute("xlink:href"))));
    if (link && (link.hasAttribute("download") || event.button === 1 || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.altKey || opensWindow(link))) event.preventDefault();
  }
  function guardForm(event) {
    if (!event.cancelable || event.defaultPrevented || !(event.target instanceof HTMLFormElement)) return;
    const method = attr(event.submitter, "formmethod") ?? attr(event.target, "method");
    if (method?.toLowerCase() !== "dialog" && opensWindow(event.target, attr(event.submitter, "formtarget"))) {
      event.preventDefault();
    }
  }
  // Catch initial intent in capture, and recheck after page handlers that
  // change the target. Leave the site's listeners and same-tab actions alone.
  for (const capture of [true, false]) {
    window.addEventListener("click", guardLink, capture);
    window.addEventListener("auxclick", guardLink, capture);
    window.addEventListener("submit", guardForm, capture);
  }
  // A detached download link's click never bubbles up to the window.
  window.navigation?.addEventListener("navigate", event => {
    if (event.isTrusted && event.cancelable && typeof event.downloadRequest === "string") event.preventDefault();
  });

  if (window !== window.top) return;
  const api = typeof browser !== "undefined" ? browser : chrome;
  // A controller can also forward a network response. These signals justify
  // a warning, never proof that a sandbox was applied or a reason to skip checks.
  function workerInvolved() {
    const navigation = performance.getEntriesByType("navigation")[0];
    return Boolean(navigation?.workerStart || navigation?.workerRouterEvaluationStart ||
      navigation?.workerCacheLookupStart || navigator.serviceWorker?.controller);
  }
  const workerAtStart = workerInvolved();
  api.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type === "GET_STRICT_COVERAGE" && sender.id === api.runtime.id) {
      reply({ host: location.hostname.replace(/\.$/, ""), limited: workerAtStart || workerInvolved() });
    }
  });
})();
