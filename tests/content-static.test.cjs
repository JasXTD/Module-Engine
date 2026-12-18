/* The cosmetic content script's handling of the registered generic stylesheets:
   request flags, revocation and re-requests, whatever order the browser runs the
   companion script in. Browser suites cover rendering; this covers the ordering. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const ATTRIBUTE = 'data-me-generic-off';

test('Firefox page reads release their ports on reply, trusted navigation, disconnect and timeout', async () => {
  const ports = [], pending = new Set(), timers = new Set();
  const runtime = {
    getURL: () => 'moz-extension://fixture/',
    connect({ name }) {
      assert.equal(name, 'ME_PAGE_SETTINGS');
      const port = {
        onMessage: { addListener(fn) { port.reply = fn; } },
        onDisconnect: { addListener(fn) { port.lost = fn; } },
        postMessage(message) { port.sent = message; },
        disconnect() { port.closed = true; }
      };
      ports.push(port);
      return port;
    }
  };
  const context = vm.createContext({
    browser: { runtime },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    addEventListener(type, fn) { assert.equal(type, 'pagehide'); pending.add(fn); },
    removeEventListener(type, fn) { assert.equal(type, 'pagehide'); pending.delete(fn); }
  });
  const source = fs.readFileSync(path.join(root, 'src/shared/page-requests.js'), 'utf8');
  vm.runInContext(source, context);
  const requests = context.ModuleEnginePageRequests;
  vm.runInContext(source, context);
  assert.equal(context.ModuleEnginePageRequests, requests);
  const request = () => requests.settings({ type: 'GET_COSMETIC_STATE' });
  const theme = requests.settings({ type: 'GET_WEBSITE_THEME' }), first = request(), second = request();
  assert.deepEqual(ports.map(port => port.sent.type), ['GET_WEBSITE_THEME', 'GET_COSMETIC_STATE', 'GET_COSMETIC_STATE']);
  ports[2].reply({ ok: true });
  assert.equal((await second).ok, true);
  for (const hide of pending) hide({ isTrusted: false });
  assert.equal(pending.size, 2);
  for (const hide of pending) hide({ isTrusted: true, persisted: true });
  ports[0].reply({ ok: true });
  assert.equal((await first).cancelled, true);
  assert.equal((await theme).cancelled, true);
  assert.ok(ports.every(port => port.closed));
  assert.equal(timers.size, 0);
  const lost = request(); ports.at(-1).lost();
  await assert.rejects(lost, /connection closed/);
  const timed = request(); for (const timeout of timers) timeout();
  await assert.rejects(timed, /timed out/);
  assert.equal(ports.at(-1).closed, true);
  assert.equal(pending.size, 0);
  assert.equal(timers.size, 0);
});

function load({ readyState = 'loading', compatMode = 'CSS1Compat', prerendering = false, firefox = false } = {}) {
  const attributes = new Map(), nodes = [], listeners = {}, requests = [];
  const element = () => ({ id: '', ownerDocument:document, textContent: '', isConnected: false,
    append(text) { this.textContent += text; },
    remove() { this.isConnected = false; nodes.splice(nodes.indexOf(this), 1); } });
  const document = {
    readyState, prerendering, head: null, compatMode, contentType:'text/html',
    documentElement: {
      hasAttribute: name => attributes.has(name), setAttribute: (name, value) => attributes.set(name, String(value)),
      removeAttribute: name => attributes.delete(name), appendChild: node => { node.isConnected = true; nodes.push(node); }
    },
    getElementById: id => nodes.find(node => node.id === id) || null,
    createElement: element,
    // Stands in for the browser's selector parser: "!" marks an invalid selector.
    createDocumentFragment: () => ({ querySelector(selector) { if (selector.includes('!')) throw new SyntaxError(selector); return null; } }),
    addEventListener: (type, listener) => { listeners[type] = listener; }
  };
  const shield = () => ({ setRules() {}, setEnabled() {}, clear() {} });
  const chrome = { runtime: { id: 'test', sendMessage: message => new Promise((resolve, reject) => requests.push({ message, resolve, reject })),
    onMessage: { addListener: listener => { listeners.message = listener; } } } };
  if (firefox) {
    chrome.runtime.getURL = () => 'moz-extension://fixture/';
    chrome.runtime.connect = () => {
      const request = {};
      return {
        onMessage: { addListener(fn) { request.resolve = fn; } }, onDisconnect: { addListener() {} },
        postMessage(message) { request.message = message; requests.push(request); },
        disconnect() { request.closed = true; }
      };
    };
  }
  const context = vm.createContext({ chrome, document, location: { hostname: 'news.test' }, console: { warn() {}, error() {} },
    setTimeout, clearTimeout, BlockAdsProcedural: { create: shield }, BlockAdsReddit: { policiesFor: () => [] },
    BlockAdsButtons: { create: shield }, BlockAdsOverlays: { create: shield }, BlockAdsPrompts: { notification: {}, install: {} } });
  let watching = null;
  context.MutationObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(target) { if (target === document) watching = this.callback; else listeners.root = this.callback; }
    disconnect() { if (watching === this.callback) watching = null; }
  };
  context.window = context;
  if (firefox) context.PageSwapEvent = class {};
  context.addEventListener = (type, listener) => { listeners['window-' + type] = listener; };
  context.removeEventListener = (type, listener) => {
    if (listeners['window-' + type] === listener) delete listeners['window-' + type];
  };
  for (const file of ['src/shared/page-requests.js', 'src/blocking/cosmetic.js', 'src/blocking/content.js']) vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return {
    document, requests, attributes, listeners, watcher: () => watching,
    insert(id) { nodes.push({ id }); watching?.(); },
    revoked: () => attributes.has(ATTRIBUTE),
    style: () => nodes.find(node => node.ownerDocument === document && !node.id)?.textContent || '',
    // The registered companion script, run by the browser after the manifest scripts.
    companion: () => vm.runInContext(fs.readFileSync(path.join(root, 'src/blocking/generic-static.js'), 'utf8'), context),
    async reply(state, index = requests.length - 1) {
      requests[index].resolve({ ok: true, scriptletsDecided: !!requests[index].message.installScriptlets, enabled: true, genericStatic: true, staticAssumed: true, siteSelectors: [], genericSelectors: [], exceptions: [], proceduralRules: [], ...state });
      await settle();
    },
    async fail(index = requests.length - 1) { requests[index].reject(new Error('Receiving end does not exist.')); await settle(); },
    async loaded() { document.readyState = 'interactive'; listeners.DOMContentLoaded(); await settle(); },
    async changed() { listeners.message({ type: 'PAGE_SETTINGS_CHANGED', cosmetic: true }, { id: 'test' }); await settle(); }
  };
}

test('sibling filters follow insertion, exceptions, pauses and page suspension', async () => {
  const page = load();
  const rules = { genericSelectors: ['#one ~ *', '#two ~ *', '#skip ~ *', '.plain'], exceptions: ['#skip ~ *'] };
  await page.reply(rules);
  assert.ok(page.style().includes('.plain') && !page.style().includes('~ *'));
  page.insert('one');
  assert.ok(page.style().includes('#one ~ *') && !page.style().includes('#two ~ *'));
  const stale = page.watcher();
  await page.changed();
  await page.reply({ enabled:false });
  page.insert('two');
  stale();
  assert.equal(page.watcher(), null);
  assert.equal(page.style(), '');
  await page.changed();
  await page.reply(rules);
  assert.ok(page.style().includes('#one ~ *') && page.style().includes('#two ~ *'));
  assert.ok(!page.style().includes('#skip ~ *'));
  assert.equal(page.watcher(), null);
  await page.changed();
  await page.reply({ genericSelectors:['#late ~ *'] });
  assert.ok(page.watcher());
  page.listeners['window-pagehide']({isTrusted:true});
  assert.equal(page.watcher(), null);
});

test('Firefox cancels pending reads, drops the idle hide listener and renews observers on a real restore', async () => {
  const page = load({ firefox:true });
  const show = page.listeners['window-pageshow'];
  const rules = { genericSelectors:['#late ~ *'] };
  await page.reply(rules);
  assert.equal(page.listeners['window-pagehide'], undefined);
  const previous = page.watcher();
  assert.ok(previous);
  page.listeners['window-pageswap']({ isTrusted:false });
  show({ isTrusted:false, persisted:true });
  assert.equal(page.watcher(), previous);
  assert.equal(page.requests.length, 1);
  await page.changed();
  page.listeners['window-pagehide']({ isTrusted:true, persisted:true });
  assert.ok(page.requests[1].closed);
  show({ isTrusted:true, persisted:true });
  assert.equal(page.watcher(), null);
  await page.reply({ enabled:false }, 1);
  assert.ok(page.style().includes('ins.adsbygoogle'), 'cancelled reply is ignored');
  await page.reply(rules, 2);
  assert.equal(page.listeners['window-pagehide'], undefined);
  assert.notEqual(page.watcher(), previous);
  page.insert('late');
  assert.ok(page.style().includes('#late ~ *'));
  await page.changed();
  await page.reply({ genericSelectors:['#second ~ *'] });
  assert.ok(page.watcher());
  page.listeners['window-pageswap']({ isTrusted:true });
  assert.equal(page.watcher(), null, 'real swaps clean up before pagehide');
  await page.changed();
  assert.equal(page.requests.length, 4, 'settings messages do not reactivate a suspended page');
  show({ isTrusted:true, persisted:true });
  await page.reply({ enabled:false });
  assert.equal(page.style(), '');
});

test('quirks mode and selectors over the lookup budget retain native matching', async () => {
  const page = load({ compatMode:'BackCompat' });
  await page.reply({ genericSelectors:['#Banner ~ *'] });
  assert.ok(page.style().includes('#Banner ~ *'));
  assert.equal(page.watcher(), null);
  const bounded = load();
  await bounded.reply({ genericSelectors:Array.from({length:9}, (_,i) => '#ad'+i+' ~ *') });
  assert.ok(bounded.style().includes('#ad8 ~ *'));
  for (let i=0; i<8; i++) bounded.insert('ad'+i);
  assert.equal(bounded.watcher(), null);
  for (let i=0; i<9; i++) assert.ok(bounded.style().includes('#ad'+i+' ~ *'));
});

test('the first request leaves stylesheet presence open, and later ones report it', async () => {
  const page = load();
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].message.staticGeneric, null);
  page.companion();
  await page.reply({});
  assert.equal(page.revoked(), false);
  // DOMContentLoaded asks again: the document-start request may have seen stale tab details.
  await page.loaded();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].message.staticGeneric, true);
  await page.reply({});
  await page.changed();
  assert.equal(page.requests[2].message.staticGeneric, true);
  // A page without the stylesheets reports false once document-start scripts have run.
  const plain = load();
  await plain.reply({ genericStatic: false, staticAssumed: false, genericSelectors: ['.generic'] });
  await plain.loaded();
  assert.equal(plain.requests.length, 2);
  assert.equal(plain.requests[1].message.staticGeneric, false);
});

test('a companion that runs after the reply still applies a revocation', async () => {
  // Firefox runs registered scripts a task later; a paused tab's frame is told to revoke first.
  const page = load();
  await page.reply({ enabled: false, genericStatic: false, staticAssumed: null });
  assert.equal(page.revoked(), false, 'nothing to revoke until the stylesheets are known');
  page.companion();
  assert.equal(page.revoked(), true);
  assert.equal(page.requests.length, 1);
  await page.changed();
  await page.reply({ enabled: true, genericStatic: true, staticAssumed: true });
  assert.equal(page.revoked(), false, 'a later reply reinstates the stylesheets');
});

test('a reply judged for the wrong presence is asked again once', async () => {
  // Judged present, but no companion ran: the selectors arrive after DOMContentLoaded.
  const missing = load();
  await missing.reply({ genericStatic: true, staticAssumed: true, genericSelectors: [] });
  await missing.loaded();
  assert.equal(missing.requests.length, 2);
  assert.equal(missing.requests[1].message.staticGeneric, false);
  await missing.reply({ genericStatic: false, staticAssumed: false, genericSelectors: ['.generic'] });
  assert.match(missing.style(), /\.generic \{ display: none !important; \}/);
  assert.equal(missing.requests.length, 2);
  // Judged absent, but the stylesheets arrived: one smaller request, even if DOMContentLoaded follows.
  const present = load();
  await present.reply({ genericStatic: false, staticAssumed: false, genericSelectors: ['.generic'] });
  present.companion();
  await present.loaded();
  assert.equal(present.requests.length, 2);
  assert.equal(present.requests[1].message.staticGeneric, true);
  assert.equal(present.revoked(), true, 'until the new reply, the sheets defer to the complete list');
  await present.reply({ genericStatic: true, staticAssumed: true, genericSelectors: [] });
  assert.equal(present.revoked(), false);
  assert.equal(present.requests.length, 2);
});

test('the DOMContentLoaded request also retries a failed document-start request', async () => {
  const page = load();
  await page.fail();
  await page.loaded();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].message.staticGeneric, false);
});

test('stylesheets that appear after DOMContentLoaded are reported with one request', async () => {
  // Firefox can inject newly registered scripts into a page that has already loaded.
  const page = load();
  await page.reply({ genericStatic: false, staticAssumed: false, genericSelectors: ['.generic'] });
  await page.loaded();
  await page.reply({ genericStatic: false, staticAssumed: false, genericSelectors: ['.generic'] });
  page.companion();
  assert.equal(page.requests.length, 3);
  assert.equal(page.requests[2].message.staticGeneric, true);
  page.companion();
  assert.equal(page.requests.length, 3, 'a second signal before the reply does not ask again');
  await page.reply({ genericStatic: true, staticAssumed: true, genericSelectors: [] });
  assert.equal(page.revoked(), false);
  assert.equal(page.requests.length, 3);
});

test('switches and exceptions revoke and reinstate present stylesheets; fallback rules stay within limits', async () => {
  const page = load();
  page.companion();
  await page.reply({});
  await page.changed();
  // A custom exception for a bundled selector: revoke and hide the rest from the state.
  const fallback = Array.from({ length: 300 }, (_, i) => `.generic-${i}`).concat(['.invalid!']);
  await page.reply({ genericStatic: false, staticAssumed: true, genericSelectors: fallback });
  assert.equal(page.revoked(), true);
  const rules = page.style().split(' { display: none !important; }').length - 1;
  assert.ok(rules >= 2, 'long generic lists are split across rules');
  assert.ok(page.style().includes('.generic-299') && !page.style().includes('.invalid!'));
  await page.changed();
  await page.reply({ genericStatic: true, staticAssumed: true, genericSelectors: [] });
  assert.equal(page.revoked(), false);
  assert.ok(!page.style().includes('.generic-0'));
});

test('a content script injected into an already-loaded page treats an absent companion as absent', async () => {
  const page = load({ readyState: 'complete' });
  assert.equal(page.requests[0].message.staticGeneric, false);
});

test('an open page replaces its CSS on a community list revision and ignores routine status checks', async () => {
  const page = load({ readyState: 'complete' });
  const reply = selector => page.reply({ genericStatic: false, staticAssumed: false, siteSelectors: [selector] });
  const revision = (before, after) => page.listeners.message({ type: 'PAGE_SETTINGS_CHANGED', cosmetic: before !== after }, { id: 'test' });
  await reply('.bundled');
  revision(null, 'update-one');
  assert.equal(page.requests.length, 2);
  await reply('.updated');
  assert.ok(page.style().includes('.updated') && !page.style().includes('.bundled'));
  revision('update-one', 'update-one');
  assert.equal(page.requests.length, 2);
  revision('update-one', null);
  assert.equal(page.requests.length, 3);
  await reply('.bundled');
  assert.ok(page.style().includes('.bundled') && !page.style().includes('.updated'));
  revision(null, 'rejected-update');
  revision('rejected-update', null);
  await reply('.bundled');
  await page.reply({ genericStatic: false, staticAssumed: false, siteSelectors: ['.stale'] }, page.requests.length - 2);
  assert.ok(page.style().includes('.bundled') && !page.style().includes('.stale'), 'a late update reply cannot undo rollback');
});

test('prerendering waits for activation and a deferred decision leaves scriptlets eligible', async () => {
  const page = load({ prerendering: true });
  await page.loaded();
  assert.equal(page.requests.length, 0);
  page.document.prerendering = false;
  page.listeners.prerenderingchange({ isTrusted: true });
  await page.reply({ deferred: true });
  await page.changed();
  assert.equal(page.requests[1].message.installScriptlets, true);
  await page.reply({});
  page.companion();
  page.attributes.set(ATTRIBUTE, '');
  page.listeners.root();
  assert.equal(page.revoked(), false);
});

test('a document asks for its scriptlets in its first answered request only, and again only after a failure', async () => {
  const page = load();
  assert.equal(page.requests[0].message.installScriptlets, true);
  // DOMContentLoaded asks while the first request is still unanswered: no second start.
  await page.loaded();
  assert.equal(page.requests[1].message.installScriptlets, undefined);
  await page.fail(0);
  await page.reply({}, 1);
  await page.changed();
  assert.equal(page.requests[2].message.installScriptlets, true, 'the failed request is retried');
  await page.reply({});
  await page.changed();
  await page.reply({});
  // Restoring the page from the back-forward cache keeps the scriptlets it already runs.
  const before = page.requests.length;
  page.listeners['window-pageshow']({ isTrusted: true });
  assert.ok(page.requests.length > before);
  assert.ok(page.requests.slice(3).every(request => request.message.installScriptlets === undefined));
});
