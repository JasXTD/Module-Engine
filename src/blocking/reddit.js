/* Reddit-specific policy for the shared, reversible overlay repair. */
(() => {
  'use strict';
  const isReddit = hostname => /(^|\.)reddit\.com$/i.test(String(hostname).replace(/\.$/, ''));
  const title = /^(get the best of reddit in the app|get the reddit app|reddit is better in the app)$/i;
  const action = /^(get (the )?reddit app|open( in)? (the )?(reddit )?app|continue in (the )?app)$/i;
  const text = element => (element.textContent || '').slice(0, 4000).replace(/\s+/g, ' ').trim();
  const app = Object.freeze({
    selector: 'h1,h2,h3,[role="heading"]',
    anchor: element => title.test(text(element)),
    matches: scope => [...scope.querySelectorAll('h1,h2,h3,[role="heading"]')].some(element => title.test(text(element))) &&
      [...scope.querySelectorAll('a,button,[role="button"]')].some(element => action.test(text(element)))
  });

  const account = 'i already have an account';
  const authPath = /^\/(?:login|register|signup|signin)(?:[/?#]|$)/i;
  const sidebar = 'aside,[role="complementary"]';
  const excluded = sidebar + ',form,input,select,textarea,[contenteditable="true"]';
  const signupTitle = /\bjoin the most real place on the internet\b/i;
  const authAction = /^(?:(?:log|sign) ?in(?: to reddit)?|sign ?up(?: for reddit)?|register|join reddit|create (?:an )?account|get started|i already have an account|continue with (?:google|apple|phone number|email))$/i;
  function signupPolicy(doc) {
    const win = doc.defaultView;
    const { selector, label } = BlockAdsPrompts.controls;
    let requestedUntil = 0, manual = null;
    function activate(event) {
      if (!event.isTrusted || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
      const control = event.composedPath().slice(0, 16).find(node => node instanceof win.Element &&
        win.Element.prototype.matches.call(node, 'button,a,[role="button"],[role="link"]'));
      if (!control) return;
      if (authAction.test(label(control)) || authAction.test((control.getAttribute('aria-label') || '').trim()) ||
          authPath.test(control.getAttribute('href') || '')) {
        requestedUntil = win.performance.now() + 5000;
      }
    }
    return Object.freeze({
      // Share the existing action index. The title may be a plain div, and
      // the permanent signup rail repeats it without the two dialog actions.
      selector, label, small: true, centered: true,
      anchor: (element, value = label(element)) => value === account,
      // Reddit projects the signup card into a shadow dialog. Its host uses
      // display:contents and the shadow dialog may contain only a slot.
      findDialog() {
        const host = doc.getElementById('desktop-dynamic-upsell-dialog');
        if (host?.localName !== 'div' || !host.classList.contains('rpl-dialog') || host.hidden || host.getAttribute('aria-hidden') === 'true' ||
            authPath.test(doc.location.pathname) || host.closest(sidebar + ',article,shreddit-post,shreddit-comment,form') ||
            host.querySelector(excluded) || host.shadowRoot?.querySelector(excluded)) return null;
        const open = host.shadowRoot ? host.shadowRoot.querySelector('.dialog.dialog-open,dialog[open]') :
          doc.body?.classList.contains('rpl-scroll-lock');
        return open ? host : null;
      },
      matches(scope) {
        const container = scope.nodeType === 11 ? scope.host : scope;
        if (authPath.test(doc.location.pathname) || container.closest(sidebar) || scope.querySelector(excluded)) return false;
        const buttons = scope.querySelectorAll(selector);
        if (buttons.length < 2 || buttons.length > 16) return false;
        const labels = Array.from(buttons, label);
        return labels.includes(account) && labels.includes('get started') &&
          signupTitle.test(BlockAdsPrompts.promptText(scope).replace(/\s+/g, ' '));
      },
      start() {
        win.addEventListener('click', activate, true);
        win.addEventListener('keydown', activate, true);
      },
      stop() {
        win.removeEventListener('click', activate, true);
        win.removeEventListener('keydown', activate, true);
        requestedUntil = 0;
        manual = null;
      },
      // One trusted action may open one dialog asynchronously. Keep it
      // available until dismissal, even if the user takes time to read it.
      keepOpen(candidates) {
        if (!candidates.includes(manual)) manual = null;
        if (candidates.length && requestedUntil > win.performance.now()) {
          manual = candidates.at(-1);
          requestedUntil = 0;
        }
        return manual;
      }
    });
  }
  function policiesFor({ document: doc, hostname = doc.location.hostname, }) {
    return isReddit(hostname) ? [app, signupPolicy(doc)] : [];
  }
  function create(options) {
    const rules = policiesFor(options);
    if (!rules.length) return Object.freeze({ setEnabled() {}, clear() {} });
    const shield = BlockAdsOverlays.create(options);
    return Object.freeze({ setEnabled: value => shield.setRules(value ? rules : []), clear: shield.clear });
  }
  globalThis.BlockAdsReddit = Object.freeze({ create, isReddit, policiesFor });
})();
