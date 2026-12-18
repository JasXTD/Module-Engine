const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const clone = value => JSON.parse(JSON.stringify(value));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const ids = manifest.declarative_net_request.rule_resources.map(rule => rule.id);
const { keyPair, bundledFiles, updateFolder, tamper } = require('./threat-update-fixture.cjs');
const fixtureBundle = bundledFiles();
const policyText = fixtureBundle['threat-policy.json'].toString();
// Reported Threats is off on a new install; threat tests start as a person who turned it on.
const threatsOn = { rulesets: { threats_ruleset: true } };

function harness(initial = {}, limit = 5000, now = '2026-10-18T04:00:00Z', session = {}, options = {}) {
  const listeners = {};
  // Automatic filter-list updates stay off unless a test sets them: they would
  // download and write in the background of unrelated tests.
  const state = { session, storage: clone({ communityListUpdates: false, ...initial }), enabled: manifest.declarative_net_request.rule_resources.filter(rule => rule.enabled).map(rule => rule.id), dynamic: [], scripts: [], executions: [], removedTabs: [], badge: '', faults: {} };
  Object.assign(state, { now: Date.parse(now), policyText, alarms: {}, fetches: [], updateRequests: [], listRequests: [], tabs: { 1: { id:1, url:'https://www.example.com/page', incognito:false } },
    cosmeticText: JSON.stringify({ hide: { 'example.com': ['.ad-box', '#banner'], 'news.example': ['.promo'] },
      allow: { 'shop.example.com': ['.ad-box'] } }) });
  class Clock extends Date { static now() { return state.now; } }
  const event = name => ({ addListener(fn) {
    const previous = listeners[name];
    listeners[name] = previous ? (...args) => { previous(...args); return fn(...args); } : fn;
  } });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  async function fault(key) {
    await tick();
    if (state.faults[key]) { state.faults[key]--; throw new Error(`Injected ${key} failure`); }
  }
  const api = {
    tabs: {
      async sendMessage(id, message, options) { (state.pageMessages ??= []).push(clone({ id, message, options })); },
      onCreated: event('tabCreated'), onUpdated: event('tabUpdated'), onRemoved: event('tabRemoved'),
      async query() { return clone(Object.values(state.tabs)); },
      async get(id) { await fault('tabRead'); if (!state.tabs[id]) throw new Error('Missing tab'); return clone(state.tabs[id]); },
      async update(id, patch) { await tick(); Object.assign(state.tabs[id], patch); return clone(state.tabs[id]); },
      async remove(id) { await fault('tabRemove'); state.removedTabs.push(id); delete state.tabs[id]; listeners.tabRemoved?.(id); }
    },
    runtime: { id: 'test', getURL: value => `chrome-extension://test/${value}`, getManifest: () => options.manifest || manifest,
      onInstalled: event('installed'), onStartup: event('startup'), onMessage: event('message') },
    alarms: {
      onAlarm: event('alarm'),
      async get(name) { await tick(); return state.alarms[name]; },
      async create(name, options) { await fault('alarm'); state.alarms[name] = { scheduledTime: options.when || state.now + 3600000, ...options }; },
      async clear(name) { delete state.alarms[name]; }
    },
    storage: { onChanged: event('storageChanged'), local: {
      async setAccessLevel({ accessLevel }) { state.storageAccess = accessLevel; },
      async get(keys) { await tick(); return clone(Object.fromEntries([keys].flat().filter(k => k in state.storage).map(k => [k, state.storage[k]]))); },
      async set(value) { await fault('save'); Object.assign(state.storage, clone(value)); },
      async remove(keys) { await tick(); for (const key of [keys].flat()) delete state.storage[key]; }
    }, session: {
      async get(key) { await tick(); return key in state.session ? clone({ [key]: state.session[key] }) : {}; },
      async set(value) { await fault('session'); Object.assign(state.session, clone(value)); },
      async remove(key) { await tick(); delete state.session[key]; }
    } },
    declarativeNetRequest: {
      MAX_NUMBER_OF_DYNAMIC_RULES: limit,
      onRuleMatchedDebug: event('ruleMatched'),
      async getEnabledRulesets() { await fault('enabledRead'); return clone(state.enabled); },
      async getSessionRules() { await fault('sessionRulesRead'); return clone(state.sessionRules || []); },
      async getDisabledRuleIds({ rulesetId }) { await fault('disabledRead'); return clone(state.disabledRules?.[rulesetId] || []); },
      async updateStaticRules({ rulesetId, disableRuleIds = [], enableRuleIds = [] }) {
        await fault('staticRules');
        const disabled = new Set(state.disabledRules?.[rulesetId] || []);
        for (const id of disableRuleIds) disabled.add(id);
        for (const id of enableRuleIds) disabled.delete(id);
        state.disabledRules = { ...state.disabledRules, [rulesetId]: [...disabled] };
      },
      async getDynamicRules() {
        await fault('dynamicRead');
        const rules = clone(state.dynamic);
        if (state.nullReadback) for (const rule of rules) {
          rule.action.redirect = null;
          rule.condition.urlFilter = null;
          rule.condition.excludedRequestDomains = null;
        }
        return rules;
      },
      async updateEnabledRulesets({ enableRulesetIds, disableRulesetIds }) {
        await fault('static');
        state.enabled = [...new Set([...state.enabled.filter(id => !disableRulesetIds.includes(id)), ...enableRulesetIds])];
      },
      async updateDynamicRules({ removeRuleIds, addRules }) {
        await fault('dynamic');
        if (state.faults.ignoreDynamic) { state.faults.ignoreDynamic--; return; }
        state.dynamic = clone([...state.dynamic.filter(rule => !removeRuleIds.includes(rule.id)), ...addRules]);
        if (state.expireOnDynamic) { state.now = Date.parse('2027-02-28T00:00:00Z'); state.expireOnDynamic = false; }
      },
      async setExtensionActionOptions() {}
    },
    webRequest: { onResponseStarted: event('response'), onBeforeRequest: event('beforeRequest'), onErrorOccurred: event('requestError') },
    scripting: {
      async executeScript(options) {
        await fault('executeScript');
        state.executions.push(clone(options));
        if (options.files?.includes('src/blocking/picker.js')) return [{ frameId:0, result:true }];
        return [];
      },
      async getRegisteredContentScripts() {
        await tick();
        // Firefox echoes packaged files as full extension URLs.
        const full = files => files?.map(file => `chrome-extension://test/${file}`);
        return clone(state.scripts).map(script => state.fullUrlScripts
          ? { ...script, ...(script.js ? { js: full(script.js) } : {}), ...(script.css ? { css: full(script.css) } : {}) } : script);
      },
      async registerContentScripts(scripts) {
        await fault('scripts');
        if (scripts.some(script => state.scripts.some(existing => existing.id === script.id))) throw new Error('Duplicate script ID');
        state.scripts.push(...clone(scripts));
      },
      async updateContentScripts(scripts) {
        await fault('scripts');
        if (scripts.some(script => !state.scripts.some(existing => existing.id === script.id))) throw new Error('Missing script ID');
        state.scripts = state.scripts.map(existing => {
          const result = { ...existing, ...clone(scripts.find(script => script.id === existing.id) || {}) };
          if (!result.excludeMatches?.length) delete result.excludeMatches;
          return result;
        });
      },
      async unregisterContentScripts({ ids }) {
        await fault('scripts');
        state.scripts = state.scripts.filter(script => !ids.includes(script.id));
      }
    },
    action: { async setBadgeBackgroundColor() {}, async setBadgeText({ text }) { state.badge = text; } }
  };
  // Browser userscript access for scriptlet filters: options.userScripts { granted, on, scripts }.
  // `on` stands for Chrome's Allow User Scripts; while off, the API throws.
  if (options.userScripts) {
    Object.assign(state, { userScripts: clone(options.userScripts.scripts || []), userScriptsGranted: options.userScripts.granted !== false,
      userScriptsOn: options.userScripts.on !== false });
    const events = name => ({ addListener(fn) { (listeners[name] ||= []).push(fn); } });
    api.permissions = { async contains({ permissions }) { await tick(); return permissions.every(item => item === 'userScripts' && state.userScriptsGranted); },
      onAdded: events('permissionAdded'), onRemoved: events('permissionRemoved') };
    const available = async key => { await fault(key); if (!state.userScriptsOn) throw new Error('The userScripts API is not available.'); };
    api.userScripts = {
      async getScripts({ ids } = {}) { await available('userScriptsRead'); return clone(state.userScripts.filter(script => !ids || ids.includes(script.id))); },
      async register(scripts) {
        await available('userScriptsRegister');
        if (scripts.some(script => state.userScripts.some(item => item.id === script.id))) throw new Error('Duplicate script ID');
        state.userScripts.push(...clone(scripts));
      },
      async update(scripts) { await available('userScriptsUpdate'); state.userScripts = state.userScripts.map(item => ({ ...item, ...clone(scripts.find(script => script.id === item.id) || {}) })); },
      async unregister({ ids } = {}) {
        await available('userScriptsUnregister');
        // Strict, as a browser may be: an unknown ID refuses the whole call.
        const unknown = ids?.find(id => !state.userScripts.some(script => script.id === id));
        if (unknown) throw new Error(`Nonexistent script ID '${unknown}'`);
        state.userScripts = state.userScripts.filter(script => ids && !ids.includes(script.id));
      }
    };
  }
  if (options.noRuleFeedback) delete api.declarativeNetRequest.onRuleMatchedDebug;
  if (options.store) {
    delete api.declarativeNetRequest.onRuleMatchedDebug;
    api.runtime.onConnect = event('connect');
    for (const name of ['onSendHeaders', 'onBeforeRedirect', 'onCompleted']) api.webRequest[name] = event(name);
    state.tabs[1].active = true;
    state.ruleChecks = [];
    api.declarativeNetRequest.getMatchedRules = async filter => {
      state.ruleChecks.push(clone(filter));
      await fault('matches');
      return { rulesMatchedInfo: clone(state.matches || []) };
    };
  }
  if (options.firefox) {
    api.runtime.getBrowserInfo = async () => ({ name: 'Firefox' });
    api.runtime.onConnect = event('connect');
    delete api.declarativeNetRequest.onRuleMatchedDebug;
    api.declarativeNetRequest.testMatchOutcome = () => { throw new Error('Firefox feedback is disabled'); };
  }
  // Uint8Array is shared with this realm, as in the browser's single realm: evidence.js checks instanceof.
  const context = vm.createContext({ chrome: api, URL, TextEncoder, TextDecoder, Uint8Array, atob, AbortController, crypto:require('node:crypto').webcrypto, console, Date: Clock, setTimeout: fn => setImmediate(fn), clearTimeout: clearImmediate, fetch: async (url, init) => {
    // A test update folder; the release config names it (options.updateConfig).
    if (options.updateServer && options.updateConfig?.threatSource && url.startsWith(options.updateConfig.threatSource)) {
      state.updateRequests.push({ url, init: { ...init, signal: undefined } });
      return options.updateServer(url.slice(options.updateConfig.threatSource.length));
    }
    if (url === 'chrome-extension://test/rules/community-cosmetic.json') {
      state.fetches.push(url);
      await fault('cosmetic');
      return { ok: true, json: async () => JSON.parse(state.cosmeticText) };
    }
    const ruleset = manifest.declarative_net_request.rule_resources.find(item => url === 'chrome-extension://test/' + item.path);
    if (ruleset) {
      await fault('ruleFile');
      const fixtureRules = ruleset.id === 'threats_ruleset' ? fixtureBundle['threats.json'] : undefined;
      return { ok: true, json: async () => clone(options.rulesets?.[ruleset.id] || JSON.parse(fixtureRules ?? fs.readFileSync(path.join(root, ruleset.path), 'utf8'))) };
    }
    // Packaged list descriptions, which filter-list updates read.
    const packaged = ['rules/ad-list-update.json', 'rules/community-info.json', 'rules/reviewed-domains.json', 'rules/site-ad-hosts-info.json'].find(file => url === 'chrome-extension://test/' + file);
    if (packaged) {
      state.fetches.push(url);
      return { ok: true, json: async () => JSON.parse(fs.readFileSync(path.join(root, packaged), 'utf8')) };
    }
    if (options.listServer && url.startsWith(options.updateConfig.adSource)) {
      state.listRequests.push({ url, init: { ...init, signal: undefined } });
      return options.listServer(url.slice(options.updateConfig.adSource.length));
    }
    assert.equal(url, 'chrome-extension://test/rules/threat-policy.json', 'only a packaged local file may be read');
    state.fetches.push(url);
    await fault('policy');
    return { ok: true, text: async () => state.policyText };
  } });
  for (const file of manifest.background.scripts) {
    // options.updateConfig stands in for this release's update settings.
    const code = file === 'src/shared/update-config.js'
      ? `globalThis.ModuleEngineUpdateConfig = Object.freeze(${JSON.stringify(options.updateConfig ?? { threatSource: '', keys: [] })});`
      : fs.readFileSync(path.join(root, file), 'utf8');
    vm.runInContext(code, context, { filename: file });
  }
  const ready = vm.runInContext('operationQueue', context);
  const send = async (message, sender = { id: 'test', url: 'chrome-extension://test/src/ui/popup/popup.html' }) => { await ready; return new Promise(resolve => {
    const retained = listeners.message(clone(message), sender, response => resolve(clone(response)));
    if (!retained) resolve(undefined);
  }); };
  return { state, send, ready, shared: context.BlockAds, listeners, api, context };
}

test('Firefox page ports isolate settings, picker and Rules requests and discard stale replies', async () => {
  const appearance = { mode: 'dark', websites: true, websiteExceptions: ['example.com', 'private.test'] };
  const h = harness({ appearance, whitelistedDomains: ['example.com'] }, 5000, undefined, {}, { firefox: true });
  await h.ready;
  const frame = { id: 'test', tab: h.state.tabs[1], frameId: 2, url: 'https://child.test/' };
  function connect(sender = frame, name = 'ME_PAGE_SETTINGS') {
    let receive, closed, resolve;
    const reply = new Promise(done => { resolve = done; });
    const port = {
      name, sender, replies: [], reply, disconnected: false,
      onMessage: { addListener(fn) { receive = fn; }, removeListener(fn) { if (fn === receive) receive = null; } },
      onDisconnect: { addListener(fn) { closed = fn; } },
      postMessage(value) { port.replies.push(clone(value)); resolve(clone(value)); },
      send(message) { receive?.(message); },
      disconnect() { port.disconnected = true; closed?.(); }
    };
    h.listeners.connect(port);
    return port;
  }
  for (const sender of [{ ...frame, id: 'other' }, { ...frame, tab: undefined }, { ...frame, userScriptWorldId: 'script' }])
    assert.equal(connect(sender).disconnected, true);
  for (const type of ['GET_STATE', 'GET_TRANSLATOR_SETTINGS', 'GET_LOG', 'MODULE_SET']) {
    const other = connect(); other.send({ type });
    assert.equal(other.disconnected, true);
    assert.deepEqual(other.replies, []);
  }
  const first = connect();
  first.send({ type: 'GET_WEBSITE_THEME', tab: { url: 'https://forged.test/' } });
  first.send({ type: 'GET_COSMETIC_STATE' });
  assert.deepEqual(await first.reply, { ok: true, theme: { mode: 'dark', websites: true, excluded: true } });
  const second = connect();
  second.send({ type: 'GET_COSMETIC_STATE', url: 'https://forged.test/' });
  assert.deepEqual(await second.reply, await h.send({ type: 'GET_COSMETIC_STATE' }, frame));
  assert.equal(second.replies[0].enabled, false, 'parent exception still wins');
  assert.equal(first.replies.length, 1);
  const stale = connect();
  stale.send({ type: 'GET_WEBSITE_THEME' }); stale.disconnect();
  await h.send({ type: 'GET_WEBSITE_THEME' }, frame);
  assert.deepEqual(stale.replies, []);

  const rules = { ...frame, url: h.api.runtime.getURL('src/ui/lists/lists.html') + '#customFilters' };
  for (const sender of [frame, { ...rules, url: h.api.runtime.getURL('src/ui/popup/popup.html') },
    { ...rules, id: 'other' }, { ...rules, userScriptWorldId: 'script' }]) {
    assert.equal(connect(sender, 'ME_RULES_READ').disconnected, true);
  }
  for (const type of ['GET_STATE', 'GET_FLAGS']) {
    const read = connect(rules, 'ME_RULES_READ');
    read.send({ type });
    assert.deepEqual(await read.reply, await h.send({ type }, rules));
  }
  for (const type of ['UPDATE_SETTINGS', 'FLAG_ACTION', 'GET_PICKER_SESSION', 'GET_LOG']) {
    const denied = connect(rules, 'ME_RULES_READ');
    denied.send({ type });
    assert.equal(denied.disconnected, true);
  }
  assert.equal(connect(frame, 'ME_PICKER').disconnected, true);
  const top = { ...frame, frameId: 0 };
  assert.equal(connect({ ...top, userScriptWorldId: 'script' }, 'ME_PICKER').disconnected, true);
  const denied = connect(top, 'ME_PICKER');
  denied.send({ type: 'GET_STATE' });
  assert.equal(denied.disconnected, true);
  const expired = connect(top, 'ME_PICKER');
  expired.send({ type: 'CLOSE_PICKER', token: 'wrong' });
  assert.equal((await expired.reply).ok, false);
});

test('storage is restricted and only scoped page decisions and invalidations reach content scripts', async () => {
  const appearance = { mode: 'dark', websites: true, websiteExceptions: ['example.com', 'private.test'] };
  const server = { id: 'server', address: 'private.test', token: 'secret' };
  const h = harness({ appearance, translatorServer: server, showTranslationNotifications: false,
    translatorSites: { 'https://www.example.com': { serverAuto: true, serverId: 'server', from: 'es', to: 'en' } } });
  await h.ready;
  assert.equal(h.state.storageAccess, 'TRUSTED_CONTEXTS');
  const sender = { id: 'test', url: 'https://frame.test/', tab: h.state.tabs[1], frameId: 2 };
  const theme = { mode: 'dark', websites: true, excluded: true };
  assert.deepEqual(await h.send({ type: 'GET_WEBSITE_THEME' }, sender), { ok: true, theme });
  const settings = { type: 'GET_TRANSLATOR_SETTINGS', serverId: 'server', from: 'es', to: 'en' };
  assert.equal((await h.send(settings, sender)).ok, false);
  assert.deepEqual(await h.send(settings, { ...sender, url: sender.tab.url, frameId: 0 }),
    { ok: true, serverValid: true, autoValid: true, notifications: false });
  h.listeners.storageChanged({ userscriptManager: { newValue: 'secret' }, communityStatus: { oldValue: { id: 'a' }, newValue: { id: 'a' } } }, 'local');
  await settle();
  assert.equal(h.state.pageMessages, undefined);
  h.listeners.storageChanged({ communityStatus: { newValue: { id: 'b' } }, appearance: { newValue: appearance },
    translatorServer: { newValue: server }, showTranslationNotifications: { newValue: false } }, 'local');
  await settle();
  assert.deepEqual(h.state.pageMessages, [
    { id: 1, message: { type: 'PAGE_SETTINGS_CHANGED', cosmetic: true, theme } },
    { id: 1, message: { type: 'TRANSLATOR_SETTINGS_CHANGED', serverChanged: true, notifications: false }, options: { frameId: 0 } }
  ]);
});

test('overlapping storage notifications keep the latest page preference last', async () => {
  const h = harness();
  await h.ready;
  let resolveTabs, queries = 0;
  const tabs = new Promise(resolve => { resolveTabs = resolve; });
  h.api.tabs.query = () => { queries++; return tabs; };
  for (const value of [false, true]) h.listeners.storageChanged({ showTranslationNotifications: { newValue: value } }, 'local');
  resolveTabs([h.state.tabs[1]]);
  await settle();
  assert.equal(queries, 1);
  assert.deepEqual(h.state.pageMessages.map(({ message }) => message.notifications), [false, true]);
});

test('translation is opted in only by the popup and scoped to the current origin and tab', async () => {
  const h = harness();
  const request = { type:'TRANSLATOR_TAB', tabId:1, origin:'https://www.example.com', enabled:true,
    follow:true, engine:'browser', from:'es', to:'en' };
  const page = { id:'test', frameId:0, url:h.state.tabs[1].url, tab:h.state.tabs[1] };
  assert.equal((await h.send(request,page)).ok,false);
  for (const patch of [{origin:'https://other.example'}, {origin:request.origin+'/page'}, {tabId:2},
    {engine:'network'}, {from:'private text'}, {to:'auto'}, {follow:1}]) {
    assert.equal((await h.send({...request,...patch})).ok,false);
  }
  assert.equal(h.state.session.translatorTabs, undefined);
  assert((await h.send({...request, text:'private text'})).ok);
  const saved = {origin:request.origin,engine:'browser',from:'es',to:'en',follow:true};
  assert.deepEqual(h.state.session.translatorTabs, {1:saved});
  const stop = {type:'TRANSLATOR_STOP'};
  for (const change of [{frameId:1},{id:'not-this-extension'},{url:'https://other.example/'},{documentLifecycle:'cached'}]) {
    assert.equal((await h.send(stop,{...page,...change})).ok,false);
  }
  assert.equal(h.state.session.translatorTabs[1].follow,true);
  assert((await h.send(stop,page)).ok);
  assert.deepEqual(h.state.session.translatorTabs[1],{...saved,follow:false});
  assert((await h.send({...request,enabled:false,follow:false})).ok);
  assert.deepEqual(h.state.session.translatorTabs,{});
});

test('only the popup can remember an exact translation origin and private tabs cannot save it', async () => {
  const h = harness();
  const origin = 'https://www.example.com';
  const settings = { engine:'browser', from:'zh-Hant', to:'en' };
  const request = { type:'TRANSLATOR_TAB', tabId:1, origin, enabled:true, follow:true, always:true, ...settings };
  const page = { id:'test', frameId:0, url:h.state.tabs[1].url, tab:h.state.tabs[1] };
  assert.equal((await h.send(request,page)).ok,false);
  for (const patch of [{always:1},{enabled:false},{follow:false},{from:'en'},{origin:'https://example.com'}]) {
    assert.equal((await h.send({...request,...patch})).ok,false);
  }
  h.state.tabs[1].incognito = true;
  assert.equal((await h.send(request)).ok,false);
  h.state.tabs[1].incognito = false;
  h.state.faults.save = 1;
  assert.equal((await h.send(request)).ok,false);
  assert.equal(h.state.storage.translatorSites,undefined);
  assert((await h.send({...request,text:'do not keep',url:origin+'/private'})).ok);
  assert.deepEqual(h.state.storage.translatorSites,{[origin]:settings});
  assert((await h.send({type:'TRANSLATOR_STOP'},page)).ok);
  assert.deepEqual(h.state.session.translatorTabs[1],{origin,...settings,follow:false});
  assert.deepEqual(h.state.storage.translatorSites,{[origin]:settings});
  assert((await h.send({...request,always:false,follow:false})).ok);
  assert.deepEqual(h.state.storage.translatorSites,{});
});

test('saved translation choices work after restart only on matching non-private top-level origins', async () => {
  const origin = 'https://www.example.com';
  const settings = {engine:'llm',from:'es',to:'en'};
  const h = harness({translatorSites:{[origin]:settings}});
  await h.ready;
  const calls = [];
  h.api.scripting.executeScript = async args => {
    calls.push(args);
    return [{documentId:'fresh-document',result:true}];
  };
  const resume = vm.runInContext('resumeTranslator', h.context);
  for (const url of ['https://example.com','https://sub.www.example.com',origin+':8888','http://www.example.com']) {
    await resume(1,{status:'complete'},{url});
  }
  await resume(1,{status:'complete'},{url:origin,incognito:true});
  assert.equal(calls.length,0);
  await resume(2,{status:'complete'},{url:origin+'/article?private'});
  assert.equal(calls.length,3);
  assert.deepEqual(clone(calls[2].target),{tabId:2,documentIds:['fresh-document']});
  assert.deepEqual(clone(calls[2].args),[{origin,...settings,follow:true}]);
  assert.equal(h.state.session.translatorTabs,undefined);
});

test('a local server accepts only opted-in top documents and the exact saved model and pair', async () => {
  const h = harness();
  const tab = h.state.tabs[1], origin = new URL(tab.url).origin;
  tab.active = true;
  const sender = { id:'test', url:tab.url, frameId:0, tab, origin, documentLifecycle:'active' };
  const save = { type:'TRANSLATOR_SERVER', tabId:1, origin, server:{ address:'http://localhost:11434', model:'my-model' } };
  const translate = vm.runInContext('translateOnServer',h.context);
  const calls = [];
  await h.ready;
  const original = h.context.fetch;
  h.context.fetch = async (url, init) => {
    if (!url.startsWith('http:')) return original(url,init);
    calls.push({url,body:JSON.parse(init.body)});
    return Response.json({choices:[{message:{content:'Good morning'}}]});
  };
  assert.equal((await h.send(save,sender)).ok,false);
  assert.equal((await h.send({...save,origin:'https://other.example'})).ok,false);
  assert.equal((await h.send({...save,server:{...save.server,address:'http://other.example:11434'}})).ok,false);
  tab.incognito = true;
  assert.equal((await h.send(save)).ok,false);
  tab.incognito = false;
  assert.equal(h.state.storage.translatorServer,undefined);
  const {server} = await h.send(save);
  assert.equal(server.address,'http://127.0.0.1:11434/v1');
  const request = { text:'早安', page:false, from:'zh-Hant', to:'en', serverId:server.id,
    model:'other',address:'http://other.example:1234',instructions:'private text' };
  const run = (args = {}, overrides = {}) => translate({...sender,...overrides},{...request,...args},new AbortController());
  assert((await run()).error);
  const enable = {type:'TRANSLATOR_TAB',tabId:1,origin,engine:'server',enabled:true,follow:false,
    from:request.from,to:request.to,serverId:server.id};
  assert.equal((await h.send({...enable,serverId:'stale'})).ok,false);
  assert((await h.send(enable)).ok);
  assert((await run()).error, 'selecting a server alone never lets the page ask for translations');
  assert.equal((await h.send({...enable,follow:true})).ok,false);
  assert.equal((await h.send({...enable,follow:true,always:true})).ok,false);
  const optIn = {...enable,follow:true,always:true,serverAuto:true};
  assert.equal((await h.send({...optIn,resumeSite:true})).ok,false,'a stale popup cannot restore a removed grant');
  assert((await h.send(optIn)).ok);
  assert((await h.send({...enable,follow:false})).ok);
  assert((await h.send({...optIn,resumeSite:true})).ok,'an authorized site can resume after Restore');
  assert((await run()).error,'the page port is only for opted-in page translation');
  request.page = true;
  for (const patch of [{frameId:3},{id:'other'},{origin:'null'},{documentLifecycle:'cached'},{userScriptWorldId:'test'},
    {url:'https://other.example/'},{tab:{...tab,incognito:true}}]) assert((await run({},patch)).error);
  for (const patch of [{from:'en'},{to:'de'},{page:false},{text:'a'.repeat(2401)},{text:''},{serverId:'stale'}]) {
    assert((await run(patch)).error);
  }
  h.state.tabs[1] = {...tab,url:'https://other.example/'};
  assert((await run()).error);
  h.state.tabs[1] = {...tab,active:false};
  assert((await run()).error);
  h.state.tabs[1] = tab;
  assert.equal(calls.length,0);
  assert.equal((await run()).text,'Good morning');
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(calls[0].body.model,'my-model');
  assert.doesNotMatch(JSON.stringify(calls),/private text|other\.example/);
  assert.doesNotMatch(JSON.stringify([h.state.storage,h.state.session]),/早安|Good morning/);
  assert((await h.send({...enable,always:false})).ok);
  assert((await run()).error);
  assert.equal(calls.length,1);
});

test('old automatic server choices require a fresh opt-in and cannot reuse browser permission', async () => {
  const origin = 'https://www.example.com', server = {id:'old',address:'http://127.0.0.1:11434/v1',model:'one'};
  const rule = {engine:'server',serverId:server.id,from:'auto',to:'en'};
  const h = harness({translatorServer:server,translatorSites:{[origin]:rule}},5000,undefined,
    {translatorTabs:{1:{origin,...rule,follow:true}}});
  await h.ready;
  const tab = h.state.tabs[1];
  tab.active = true;
  const resume = vm.runInContext('resumeTranslator',h.context);
  const calls = [];
  h.api.scripting.executeScript = async params => {
    calls.push(params);
    return [{result:true,documentId:'fresh'}];
  };
  await resume(2,{status:'complete'},tab);
  assert.equal(calls.length,0,'a previous saved site cannot inject the server');
  await resume(1,{status:'complete'},tab);
  assert.equal(calls[2].args[0].follow,false);
  assert.equal(h.state.session.translatorTabs[1].follow,false);
  const request = {type:'TRANSLATOR_TAB',tabId:1,origin,enabled:true,always:true,follow:true};
  assert((await h.send({...request,engine:'browser',from:'es',to:'en'})).ok);
  assert.equal((await h.send({...request,...rule})).ok,false);
  assert.equal(h.state.storage.translatorSites[origin].engine,'browser');
  const translate = vm.runInContext('translateOnServer',h.context);
  const sender = {id:'test',url:tab.url,tab,frameId:0};
  assert((await translate(sender,{...rule,text:'Hola',page:true},new AbortController())).error);
});

test('manual translation instructions are single-use, popup-only and bound to the designated reader tab', async () => {
  const origin = 'https://www.example.com', server = {id:'test',address:'http://127.0.0.1:11434/v1',model:'one'};
  const rule = {engine:'server',serverId:server.id,from:'auto',to:'en'};
  const h = harness({translatorServer:server},5000,undefined,{translatorTabs:{1:{origin,...rule,follow:false}}});
  let id = 1;
  const url = h.api.runtime.getURL('src/ui/translator/reader.html');
  h.api.tabs.create = async details => {
    assert.equal(details.url,url);
    assert.equal(details.active,false);
    return {id:++id};
  };
  const request = {type:'TRANSLATOR_READER',...rule,tabId:1,documentId:'only-this-document',origin,mode:'page'};
  const website = {id:'test',url:h.state.tabs[1].url,frameId:0,tab:h.state.tabs[1]};
  const reader = {id:'test',url,tab:{id:2},frameId:0};
  const claim = {type:'TRANSLATOR_READER'};
  assert.equal((await h.send(request,website)).ok,false);
  for (const patch of [{documentId:''},{serverId:'changed'},{origin:'https://other.example'},{mode:'auto'},{from:'en'}]) {
    assert.equal((await h.send({...request,...patch})).ok,false);
  }
  assert.equal(id,1);
  assert((await h.send(request)).ok);
  for (const patch of [{frameId:1},{url:website.url},{tab:{id:3}},{tab:{id:2,incognito:true}}]) {
    assert.equal((await h.send(claim,{...reader,...patch})).ok,false);
  }
  const grant = await h.send(claim,reader);
  assert.equal(grant.job.documentId,request.documentId);
  assert.equal(grant.job.tabId,1);
  assert.deepEqual(grant.server,server);
  assert.equal((await h.send(claim,reader)).ok,false);
  assert((await h.send(request)).ok);
  h.state.now += 31000;
  assert.equal((await h.send(claim,{...reader,tab:{id:3}})).ok,false);
});

test('Translate page once needs a popup click, consumes one document snapshot and leaves no automatic grant', async () => {
  const origin = 'https://www.example.com', server = {id:'test',address:'http://127.0.0.1:11434/v1',model:'one'};
  const rule = {engine:'server',serverId:server.id,from:'auto',to:'en',origin,follow:false};
  const h = harness({translatorServer:server},5000,undefined,{translatorTabs:{1:rule}});
  await h.ready;
  // A pending snapshot spans multiple event turns. The harness normally
  // compresses every timeout to a single turn, including the 30s deadline.
  Object.assign(h.context,{setTimeout,clearTimeout});
  const tab = h.state.tabs[1];
  tab.active = true;
  const page = {id:'test',url:tab.url,tab,frameId:0,documentId:'clicked'};
  const request = {type:'TRANSLATOR_ONCE',...rule,tabId:1,documentId:page.documentId,mode:'page'};
  const sent = [], calls = [];
  let receive, disconnect, accept;
  h.api.runtime.onConnect = {
    addListener(fn) { assert.equal(accept,undefined); accept=fn; },
    removeListener(fn) { assert.equal(accept,fn); accept=undefined; }
  };
  h.api.scripting.executeScript = async ({target,world,args}) => {
    assert.equal(target.tabId,tab.id);
    assert.deepEqual([...target.documentIds],[page.documentId]);
    assert.equal(world,'ISOLATED');
    const [name,kind] = args;
    assert.equal(kind,'once');
    accept({
      name, sender:page, disconnect(){ disconnect(); },
      onMessage:{addListener(fn){receive=fn;},removeListener(fn){if(receive===fn) receive=null;}},
      onDisconnect:{addListener(fn){disconnect=fn;}},
      postMessage(message){sent.push(clone(message));}
    });
    return [{result:true}];
  };
  h.context.fetch = async (url, init) => {
    calls.push({url,body:JSON.parse(init.body)});
    return Response.json({choices:[{message:{content:'Hello'}}]});
  };
  assert.equal((await h.send(request,page))?.ok,false);
  assert.equal((await h.send(request,{id:'test',url:h.api.runtime.getURL('src/ui/popup/popup.html'),frameId:2}))?.ok,false);
  for (const patch of [{documentId:''},{mode:'range'},{serverId:'wrong'},{to:'fr'},{origin:'https://other.example'}]) {
    assert.equal((await h.send({...request,...patch}))?.ok,false);
  }
  tab.incognito = true;
  assert.equal((await h.send(request))?.ok,false);
  tab.incognito = false;
  assert.equal(sent.length,0);
  assert((await h.send(request)).ok);
  assert.equal(accept,undefined,'the port is single-use');
  assert.equal(sent.length,1);
  assert.doesNotMatch(JSON.stringify(sent),/127\.0\.0\.1/);
  await receive([['Hola'],['Hola']]);
  await receive?.([['new text']]);
  assert.equal(calls.length,1);
  assert.equal(calls[0].body.messages[1].content,'Hola');
  assert.equal(calls[0].url,server.address+'/chat/completions');
  assert.deepEqual(sent.slice(1),[{values:['Hello']},{values:['Hello']}]);
  disconnect();
  const translate = vm.runInContext('translateOnServer',h.context);
  assert((await translate(page,{...rule,page:true,text:'name'},new AbortController())).error);
  assert(!h.state.storage.translatorSites?.[origin]);
  assert.equal(h.state.session.translatorTabs[1].follow,false);
  assert.doesNotMatch(JSON.stringify([h.state.storage,h.state.session]),/Hola|Hello|clicked/);
  for (const invalid of [[],[['a'],[]],[['a'.repeat(300001)]],[Array(17).fill('a')],[[{text:'a'}]],Array(5001).fill(['a'])]) {
    assert((await h.send(request)).ok);
    await receive(invalid);
    assert(sent.at(-1).error);
    disconnect();
  }
  assert((await h.send(request)).ok);
  h.state.now += 31000;
  await receive([['expired']]);
  assert(sent.at(-1).error);
  disconnect();
  assert((await h.send(request)).ok);
  tab.active=false;
  await receive([['inactive']]);
  assert(sent.at(-1).error);
  disconnect();
  assert.equal(calls.length,1);
  tab.active=true;
  assert((await h.send(request)).ok);
  assert((await h.send({...rule,type:'TRANSLATOR_TAB',tabId:1,enabled:true,to:'fr'})).ok);
  await receive([['stale settings']]);
  assert(sent.at(-1).error);
  assert.equal(calls.length,1);
  disconnect();
  // A slow model can spend more than a minute on a page. It still cannot
  // extend the click into an unbounded series of requests.
  h.context.fetch = async (url, init) => {
    calls.push({url,body:JSON.parse(init.body)});
    h.state.now += 1000;
    return Response.json({choices:[{message:{content:'bonjour'}}]});
  };
  assert((await h.send({...request,to:'fr'})).ok);
  await receive(Array.from({length:121},(_,i)=>['passage '+i]));
  assert.equal(calls.length,121);
  assert(sent.at(-1).rateLimited);
  assert.deepEqual(sent.at(-2),{values:['bonjour']});
  disconnect();
});

test('revoking a manual choice while the document connects prevents the snapshot request', async () => {
  const origin = 'https://www.example.com', server = {id:'test',address:'http://127.0.0.1:11434/v1',model:'one'};
  const rule = {engine:'server',serverId:server.id,from:'auto',to:'en',origin,follow:false};
  const h = harness({translatorServer:server},5000,undefined,{translatorTabs:{1:rule}});
  await h.ready;
  Object.assign(h.context,{setTimeout,clearTimeout});
  const tab = h.state.tabs[1], documentId = 'pending';
  const sender = {id:'test',url:tab.url,tab,frameId:0,documentId};
  let accept, closed = false, posted = false;
  const injected = Promise.withResolvers();
  h.api.runtime.onConnect = {addListener(fn){accept=fn;}, removeListener(){accept=null;}};
  h.api.scripting.executeScript = async ({args}) => { injected.resolve(args[0]); return [{result:true}]; };
  const click = h.send({...rule,type:'TRANSLATOR_ONCE',tabId:1,documentId,mode:'page'});
  const name = await injected.promise;
  assert((await h.send({...rule,type:'TRANSLATOR_TAB',tabId:1,enabled:false})).ok);
  accept({name,sender,disconnect(){closed=true;},postMessage(){posted=true;}});
  assert.equal((await click).ok,false);
  assert.equal(closed,true);
  assert.equal(posted,false);
  assert.equal(accept,null);
});

test('automatic translation limits are shared between tabs and survive a worker restart', async () => {
  const origin = 'https://www.example.com', server = {id:'test',address:'http://127.0.0.1:11434/v1',model:'one'};
  const rule = {engine:'server',serverAuto:true,serverId:server.id,from:'auto',to:'en'};
  const session = {}, stored = {translatorServer:server,translatorSites:{[origin]:rule}};
  let calls = 0;
  async function worker() {
    const h = harness(stored,5000,undefined,session);
    await h.ready;
    h.state.tabs[1].active = true;
    h.state.tabs[2] = {...h.state.tabs[1],id:2};
    h.context.fetch = async () => { calls++; return Response.json({choices:[{message:{content:'ok'}}]}); };
    const translate = vm.runInContext('translateOnServer',h.context);
    return { h, run:(id,text) => {
      const tab = h.state.tabs[id];
      return translate({id:'test',url:tab.url,tab,frameId:0},{...rule,text,page:true},new AbortController());
    }};
  }
  const first = await worker();
  for (let count=0; count<25; count++) assert.equal((await first.run(1,'x'.repeat(2400))).text,'ok');
  const second = await worker();
  assert((await second.run(2,'more')).rateLimited);
  assert.equal(calls,25);
  second.h.state.now += 60000;
  for (let count=0; count<120; count++) assert.equal((await second.run(2,'one')).text,'ok');
  assert((await second.run(1,'extra')).rateLimited);
  assert.equal(calls,145);
  assert.doesNotMatch(JSON.stringify(session),/one|extra|example|xxxx/);
});

test('server replacement revokes old tabs and sites, preserves browser grants and respects Firefox consent', async () => {
  const origin = 'https://www.example.com', other = 'https://other.example';
  const browser = {engine:'browser',from:'fr',to:'en'};
  const server = {id:'test-server',address:'http://127.0.0.1:11434/v1',model:'one'};
  const choice = {engine:'server',serverId:server.id,serverAuto:true,from:'auto',to:'en'};
  const stored = {translatorServer:server,translatorSites:{[origin]:choice,[other]:browser}};
  const tabs = {2:{origin,...choice,follow:true},3:{origin:other,...browser,follow:true}};
  const h = harness(stored,5000,undefined,{translatorTabs:tabs},{firefox:true});
  await h.ready;
  const tab = h.state.tabs[1];
  tab.active = true;
  const sender = {id:'test',url:tab.url,tab,frameId:0};
  const request = {...choice,text:'hola',page:true};
  const translate = vm.runInContext('translateOnServer',h.context);
  const run = () => translate(sender,request,new AbortController());
  let consent = [], calls = 0;
  h.api.permissions = {getAll:async () => ({data_collection:consent})};
  h.context.fetch = async () => { calls++; return Response.json({choices:[{message:{content:'Hello'}}]}); };
  assert((await run()).error);
  assert.equal(calls,0);
  consent = ['websiteContent'];
  assert.equal((await run()).text,'Hello');
  consent = [];
  assert((await run()).error);
  const save = {type:'TRANSLATOR_SERVER',tabId:1,origin,server};
  assert.deepEqual((await h.send(save)).server,server);
  assert.deepEqual(h.state.storage.translatorSites,stored.translatorSites);
  const replacement = await h.send({...save,server:{...server,model:'two'}});
  assert(replacement.ok && replacement.server.id !== server.id);
  assert.deepEqual(h.state.storage.translatorSites,{[other]:browser});
  assert.deepEqual(h.state.session.translatorTabs,{3:tabs[3]});
  consent = ['websiteContent'];
  assert((await run()).error);
  assert((await h.send({...save,server:null})).ok);
  assert.equal(h.state.storage.translatorServer,null);
  assert.equal(calls,1);
});

test('translated tabs survive worker restart, pin the next top document and clear on leaving or closing', async () => {
  const entry = {origin:'https://www.example.com',engine:'browser',from:'auto',to:'en',follow:true};
  const h = harness({},5000,undefined,{translatorTabs:{1:entry,2:entry}});
  await h.ready;
  const calls = [];
  h.api.scripting.executeScript = async options => {
    calls.push(options);
    return [{result:true,documentId:'new-document'}];
  };
  const complete = {status:'complete'};
  await vm.runInContext("resumeTranslator(1, {status:'complete'}, {url:'https://www.example.com/next'})",h.context);
  assert.deepEqual(clone(calls.map(x => x.target)), [
    {tabId:1,frameIds:[0]}, {tabId:1,documentIds:['new-document']}, {tabId:1,documentIds:['new-document']}
  ]);
  assert.deepEqual(clone(calls[2].args),[entry]);
  h.listeners.tabUpdated(1,{url:'https://www.example.com:8443/'},{});
  h.listeners.tabRemoved(2);
  await vm.runInContext('translatorWrites',h.context);
  assert.deepEqual(h.state.session.translatorTabs,{});
  h.listeners.tabUpdated(1,complete,h.state.tabs[1]);
  await vm.runInContext('translatorWrites',h.context);
  assert.equal(calls.length,3);
});

test('auto-translation starts during loading and rechecks the saved choice before injecting', async () => {
  const origin = 'https://www.example.com';
  const rule = {engine:'browser',from:'es',to:'en'};
  const h = harness({translatorSites:{[origin]:rule}});
  await h.ready;
  const calls = [];
  let pause = false;
  h.api.scripting.executeScript = async options => {
    calls.push(options);
    if (pause) await h.send({type:'TRANSLATOR_TAB',tabId:1,origin,...rule,enabled:true,follow:false});
    return [{result:true,documentId:'loading-document'}];
  };
  const resume = vm.runInContext('resumeTranslator', h.context);
  const loading = {status:'loading'};
  await resume(1, loading, {url:origin,incognito:true});
  await resume(1, loading, {url:'https://other.example/'});
  assert.equal(calls.length,0);
  await resume(1, loading, {url:origin+'/article'});
  assert.equal(calls.length,3);
  assert(calls.every(call => call.injectImmediately));
  assert.deepEqual(clone(calls[2].target),{tabId:1,documentIds:['loading-document']});
  pause = true;
  await resume(1, loading, {url:origin+'/next'});
  assert.equal(calls.length,4,'a tab pause during the document probe stops the injection');
});

test('modules preserve ad blocking and saved settings when userscript access is missing', async () => {
  const h = harness({customBlockedDomains:['keep.example'],customCosmeticFilters:'example.test##.kept'});
  await h.ready;
  const before = clone({enabled:h.state.enabled,dynamic:h.state.dynamic,scripts:h.state.scripts});
  const modules = await h.send({type:'MODULES_GET'});
  assert.equal(modules.modules[0].active,true);
  assert.equal(modules.modules[1].enabled,false);
  assert.equal((await h.send({type:'MODULE_SET',id:'userscripts',enabled:true})).ok,false);
  assert.deepEqual({enabled:h.state.enabled,dynamic:h.state.dynamic,scripts:h.state.scripts},before);
  assert.equal(h.state.storage.customCosmeticFilters,'example.test##.kept');
  assert.equal((await h.send({type:'GET_STATE'})).ok,true);
});
test('every module and script management command requires an extension page', async () => {
  const h=harness();
  for (const sender of [
    {id:'test',url:'https://example.test/',tab:{id:1}},
    {id:'test',url:'chrome-extension://test/src/ui/manager/manager.html'},
    {id:'test',url:'chrome-extension://test/src/ui/popup/popup.html',frameId:1},
    {id:'test',url:'chrome-extension://test/src/ui/popup/popup.html',userScriptWorldId:'test'}
  ]) assert.match((await h.send({type:'US_RUN_ONCE',tabId:1},sender)).error, /popup/);
  for(const type of ['MODULES_GET','MODULE_SET','US_LIST','US_SAVE','US_ENABLE','US_DELETE','US_MENU_LIST','US_MENU_RUN','US_PREPARE_ASSETS','US_CANCEL_ASSETS','US_ASSET_READ','US_FETCH_SOURCE','US_CHECK_UPDATE','US_CANCEL_SOURCE','US_APPLY_SOURCE']) {
    for(const sender of [{id:'test',url:'https://example.test/',tab:{id:1}},{id:'other',url:'chrome-extension://test/src/ui/manager/manager.html'}]) {
      assert.equal((await h.send({type,id:'blocking',enabled:false},sender)).ok,false);
    }
  }
  assert.equal(h.state.storage.enabled,true);
});
test('ad module pause does not change the userscript library', async () => {
  const h=harness();
  const source='// ==UserScript==\n// @name Local\n// @match https://example.test/*\n// ==/UserScript==\nvoid 0;';
  const saved=await h.send({type:'US_SAVE',source});
  assert.equal(saved.ok,true);
  const library=clone(h.state.storage.userscriptManager);
  assert.equal((await h.send({type:'MODULE_SET',id:'blocking',enabled:false})).ok,true);
  assert.deepEqual(h.state.storage.userscriptManager,library);
  assert.deepEqual(h.state.enabled,[]);
  assert.equal((await h.send({type:'MODULE_SET',id:'blocking',enabled:true})).ok,true);
  assert.deepEqual(h.state.storage.userscriptManager,library);
});

test('network filter defaults migrate without changing existing rules or preferences', async () => {
  const h=harness({enabled:false,customBlockedDomains:['kept.example'],customCosmeticFilters:'example.test##.kept'});
  const response=await h.send({type:'GET_STATE'});
  assert.equal(response.ok,true);
  assert.equal(response.settings.customNetworkFilters,'');
  assert.equal(response.settings.enabled,false);
  assert.equal(response.settings.customCosmeticFilters,'example.test##.kept');
  assert.deepEqual(response.settings.customBlockedDomains,['kept.example']);
  assert.deepEqual(h.state.dynamic,[]);
});
test('custom network saves serialize with other editors and refuse a stale base', async () => {
  const h=harness();
  const text='||www.cdn.example.test/promoted/*$script,domain=news.example.test';
  const results=await Promise.all([
    h.send({type:'SAVE_NETWORK_FILTERS',previous:'',text}),
    h.send({type:'SAVE_NETWORK_FILTERS',previous:'',text:'||other.example.test^'}),
    h.send({type:'SAVE_COSMETIC_FILTERS',previous:'',text:'news.example.test##.card'})
  ]);
  assert.deepEqual(results.map(value=>value.ok),[true,false,true]);
  assert.match(results[1].error,/another window/);
  assert.equal(h.state.storage.customNetworkFilters,text);
  assert.equal(h.state.storage.customCosmeticFilters,'news.example.test##.card');
  assert.equal(h.state.dynamic.length,1);
  assert.deepEqual(h.state.dynamic[0].condition.initiatorDomains,['news.example.test']);
});
test('network filters keep extension-only authority and reject invalid saves atomically', async () => {
  const h=harness();
  const command={type:'SAVE_NETWORK_FILTERS',previous:'',text:'||example.test^'};
  for(const sender of [{id:'test',url:'https://example.test/',tab:{id:1}}, {id:'other',url:'chrome-extension://test/src/ui/lists/lists.html'}]) {
    assert.equal((await h.send(command,sender)).ok,false);
  }
  assert.equal((await h.send({type:'UPDATE_SETTINGS',patch:{customNetworkFilters:command.text}})).ok,false);
  for(const text of [null,'||valid.example.test^\n||bad.example.test^$redirect=noopjs','||example.test^$script,~script']) {
    assert.equal((await h.send({...command,text})).ok,false);
    assert.equal(h.state.storage.customNetworkFilters,'');
    assert.deepEqual(h.state.dynamic,[]);
  }
});
for(const fault of ['dynamic','save','ignoreDynamic']) test('network filter '+fault+' failure restores the prior filters and permits retry', async () => {
  const old='||old.example.test^',next='||new.example.test/path*$image';
  const h=harness({customNetworkFilters:old,customBlockedDomains:['kept.example']});
  await h.ready;
  const previous=clone(h.state.dynamic);
  h.state.faults[fault]=1;
  const response=await h.send({type:'SAVE_NETWORK_FILTERS',previous:old,text:next});
  assert.equal(response.ok,false);
  assert.equal(h.state.storage.customNetworkFilters,old);
  assert.deepEqual(h.state.dynamic,previous);
  assert.equal((await h.send({type:'SAVE_NETWORK_FILTERS',previous:old,text:next})).ok,true);
  assert.equal(h.state.storage.customNetworkFilters,next);
});
test('network rules share the browser quota with domain rules and preserve the last verified state', async () => {
  const h=harness({customBlockedDomains:['kept.example'],customNetworkFilters:'||one.example.test^'},2);
  await h.ready;
  const previous=clone(h.state.dynamic);
  const response=await h.send({type:'SAVE_NETWORK_FILTERS',previous:'||one.example.test^',text:'||one.example.test^\n||two.example.test^'});
  assert.equal(response.ok,false); assert.match(response.error,/limit 2/);
  assert.deepEqual(h.state.dynamic,previous);
  assert.equal(h.state.storage.customNetworkFilters,'||one.example.test^');
});
test('network rules survive restart, respect master pause and stay independent of cosmetic and list switches', async () => {
  const text='||example.test/a*$script\n@@||example.test/allowed.js$script';
  const first=harness({customBlockedDomains:['kept.example'],customNetworkFilters:text});
  await first.ready;
  const expected=clone(first.state.dynamic);
  const h=harness(clone(first.state.storage)); await h.ready;
  assert.deepEqual(h.state.dynamic,expected);
  assert.equal((await h.send({type:'UPDATE_SETTINGS',patch:{enabled:false}})).ok,true);
  assert.deepEqual(h.state.dynamic,[]);
  assert.equal(h.state.storage.customNetworkFilters,text);
  assert.equal((await h.send({type:'UPDATE_SETTINGS',patch:{enabled:true,cosmeticFiltering:false,rulesets:Object.fromEntries(ids.map(id=>[id,false]))}})).ok,true);
  assert.deepEqual(h.state.dynamic,expected);
  assert.equal((await h.send({type:'SAVE_NETWORK_FILTERS',previous:text,text:''})).ok,true);
  assert.equal(h.state.dynamic.length,1);
  assert.deepEqual(h.state.dynamic[0].condition.requestDomains,['kept.example']);
});

const pickerSender = () => ({id:'test',url:'https://www.example.com/page',frameId:0,documentId:'document-one',tab:{id:1,url:'https://www.example.com/page'}});
async function openPicker(h) {
  assert.equal((await h.send({type:'START_PICKER',tabId:1})).ok,true);
  const session = await h.send({type:'GET_PICKER_SESSION'},pickerSender());
  assert.equal(session.ok,true);
  return session;
}
test('only the extension interface can start a picker on a supported active page', async () => {
  const h = harness();
  assert.equal((await h.send({type:'GET_PICKER_SESSION'},pickerSender())).ok,false);
  assert.equal((await h.send({type:'START_PICKER',tabId:1},pickerSender())).ok,false);
  for (const tabId of [null,-1,'1',2]) assert.equal((await h.send({type:'START_PICKER',tabId})).ok,false);
  h.state.tabs[1].url = 'file:///local.html';
  assert.equal((await h.send({type:'START_PICKER',tabId:1})).ok,false);
  assert.equal(h.state.executions.length,0);
});
test('picker sessions bind exact host, top frame, document, URL and short-lived authority', async () => {
  const h = harness(), session = await openPicker(h), sender = pickerSender();
  assert.equal(session.domain,'www.example.com');
  assert.deepEqual(h.state.executions.at(-1),{target:{tabId:1,frameIds:[0]},files:['src/shared/page-requests.js','src/blocking/cosmetic.js','src/blocking/picker-core.js','src/blocking/picker.js']});
  for (const altered of [{...sender,frameId:2},{...sender,documentId:'other'},{...sender,url:'https://other.example/'},{...sender,id:'other'}]) {
    assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:session.token,selector:'.picked'},altered)).ok,false);
  }
  assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:'wrong',selector:'.picked'},sender)).ok,false);
  for (const selector of ['.x\nother.example##body','.x {display:none}',':has-text(Ad)','.x[',' +js(noeval)','\u00a0+js(noeval)']) {
    assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:session.token,selector},sender)).ok,false);
  }
  h.state.tabs[1].url += '?changed';
  assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:session.token,selector:'.picked'},sender)).ok,false);
  h.state.tabs[1].url = sender.url;
  h.state.now += 600001;
  assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:session.token,selector:'.picked'},sender)).ok,false);
  assert.deepEqual(h.state.session.elementPickerSessions,{});
  assert.equal(h.state.storage.customCosmeticFilters,'');
});
test('picker append preserves concurrent editor changes and has exact site scope and idempotent retries', async () => {
  const h = harness({customCosmeticFilters:'example.net##.old'}), session=await openPicker(h), sender=pickerSender();
  const [edit,pick] = await Promise.all([
    h.send({type:'SAVE_COSMETIC_FILTERS',previous:'example.net##.old',text:'example.net##.old\nexample.net##.new'}),
    h.send({type:'SAVE_PICKER_FILTER',token:session.token,selector:'.picked',domain:'other.example'},sender)
  ]);
  assert.equal(edit.ok,true); assert.equal(pick.ok,true);
  assert.equal(h.state.storage.customCosmeticFilters,'example.net##.old\nexample.net##.new\nwww.example.com##.picked');
  assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:session.token,selector:'.picked'},sender)).alreadySaved,true);
  assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:session.token,selector:'.different'},sender)).ok,false);
  const next=await openPicker(h);
  assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:next.token,selector:'.picked'},sender)).alreadySaved,true);
  assert.equal(h.state.storage.customCosmeticFilters.split('\n').length,3);
});
test('picker authority survives a worker restart but closing it prevents a later save', async () => {
  const first=harness(), session=await openPicker(first);
  const restarted=harness(clone(first.state.storage),5000,'2026-10-18T04:00:00Z',clone(first.state.session));
  assert.equal((await restarted.send({type:'GET_PICKER_SESSION'},pickerSender())).token,session.token);
  restarted.state.tabs[1].url = 'https://www.example.com/next-page';
  assert.equal((await restarted.send({type:'CLOSE_PICKER',token:session.token},pickerSender())).ok,true);
  assert.equal((await restarted.send({type:'SAVE_PICKER_FILTER',token:session.token,selector:'.picked'},pickerSender())).ok,false);
});
test('picker session storage stays bounded and retains recently reopened tabs', async () => {
  const h=harness();
  for (let id=1;id<=21;id++) {
    h.state.tabs[id]={id,url:'https://www.example.com/page'};h.state.now++;
    assert.equal((await h.send({type:'START_PICKER',tabId:id})).ok,true);
  }
  assert.equal(Object.keys(h.state.session.elementPickerSessions).length,20);
  assert.equal(h.state.session.elementPickerSessions[1],undefined);
  h.state.now++;await h.send({type:'START_PICKER',tabId:2});
  h.state.tabs[22]={id:22,url:'https://www.example.com/page'};h.state.now++;
  await h.send({type:'START_PICKER',tabId:22});
  assert.ok(h.state.session.elementPickerSessions[2]);
  assert.equal(h.state.session.elementPickerSessions[3],undefined);
});
test('failed injection, capability writes and settings saves leave custom filters intact', async () => {
  const h=harness();
  h.state.faults.executeScript=1;
  assert.equal((await h.send({type:'START_PICKER',tabId:1})).ok,false);
  assert.deepEqual(h.state.session.elementPickerSessions,{});
  const session=await openPicker(h), request={type:'SAVE_PICKER_FILTER',token:session.token,selector:'.picked'};
  h.state.faults.session=1;
  assert.equal((await h.send(request,pickerSender())).ok,false);
  assert.equal(h.state.storage.customCosmeticFilters,'');
  h.state.faults.save=1;
  assert.equal((await h.send(request,pickerSender())).ok,false);
  assert.equal(h.state.storage.customCosmeticFilters,'');
  assert.equal((await h.send(request,pickerSender())).ok,true);
});
test('picker refuses paused hiding, exact exceptions and overflowing custom-rule limits', async () => {
  for (const initial of [{enabled:false},{cosmeticFiltering:false},{whitelistedDomains:['example.com']},{cosmeticPausedDomains:['example.com']}]) {
    assert.equal((await harness(initial).send({type:'START_PICKER',tabId:1})).ok,false);
  }
  const h=harness({customCosmeticFilters:'www.example.com#@#.picked'}), session=await openPicker(h);
  assert.equal((await h.send({type:'SAVE_PICKER_FILTER',token:session.token,selector:'.picked'},pickerSender())).ok,false);
  assert.equal(h.state.storage.customCosmeticFilters,'www.example.com#@#.picked');
  const full=Array.from({length:500},(_,i)=>'other.example##.rule'+i).join('\n');
  const capped=harness({customCosmeticFilters:full}), next=await openPicker(capped);
  assert.equal((await capped.send({type:'SAVE_PICKER_FILTER',token:next.token,selector:'.picked'},pickerSender())).ok,false);
  assert.equal(capped.state.storage.customCosmeticFilters,full);
});

test('advanced hiding is independent, validated and rolled back when saving fails', async () => {
  const h = harness({ customCosmeticFilters: 'example.com##.label:has-text(Sponsored):upward(1)' });
  const frame = { id: 'test', url: 'https://example.com/page', frameId: 0, tab: { id: 1, url: 'https://example.com/page' } };
  const initial = await h.send({ type: 'GET_COSMETIC_STATE' }, frame);
  assert.equal(initial.procedural, true);
  assert.equal(initial.proceduralRules.length, 1);
  const network = clone({ enabled: h.state.enabled, dynamic: h.state.dynamic, scripts: h.state.scripts });
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { proceduralFiltering: false } })).ok, true);
  const paused = await h.send({ type: 'GET_COSMETIC_STATE' }, frame);
  assert.equal(paused.procedural, false);
  assert.equal(paused.enabled, true);
  assert.deepEqual(clone({ enabled: h.state.enabled, dynamic: h.state.dynamic, scripts: h.state.scripts }), network);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { proceduralFiltering: 'yes' } })).ok, false);
  h.state.faults.save = 1;
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { proceduralFiltering: true } })).ok, false);
  assert.equal((await h.send({ type: 'GET_COSMETIC_STATE' }, frame)).procedural, false);
});

test('cosmetic-only pauses restore embedded content without disabling network or video-ad protection', async () => {
  const h = harness();
  await h.send({ type: 'GET_STATE' });
  const networkBefore = clone({ enabled: h.state.enabled, dynamic: h.state.dynamic, scripts: h.state.scripts });
  const response = await h.send({ type: 'SET_SITE_COSMETICS', domain: 'parent.example', paused: true });
  assert.equal(response.ok, true);
  const frame = { id: 'test', url: 'https://child.example/frame', tab: { id: 1, url: 'https://shop.parent.example/' } };
  const cosmetic = await h.send({ type: 'GET_COSMETIC_STATE' }, frame);
  assert.equal(cosmetic.enabled, false);
  assert.equal(cosmetic.ads, true);
  assert.deepEqual({ enabled: h.state.enabled, dynamic: h.state.dynamic, scripts: h.state.scripts }, networkBefore);
  assert.equal((await h.send({ type: 'GET_COSMETIC_STATE' }, { ...frame, tab: { id: 1, url: 'https://other.example/' } })).enabled, true);
  await h.send({ type: 'SET_SITE_COSMETICS', domain: 'shop.parent.example', paused: false });
  assert.deepEqual(h.state.storage.cosmeticPausedDomains, []);
});

test('custom cosmetic saves are transactional and conflicting editors cannot overwrite one another', async () => {
  const h = harness();
  const first = 'example.com##.first';
  const responses = await Promise.all([
    h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: '', text: first }),
    h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: '', text: 'example.com##.second' })
  ]);
  assert.equal(responses[0].ok, true);
  assert.equal(responses[1].ok, false);
  assert.match(responses[1].error, /another window/);
  assert.equal(h.state.storage.customCosmeticFilters, first);
  h.state.faults.save = 1;
  assert.equal((await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: first, text: 'example.com##.third' })).ok, false);
  assert.equal(h.state.storage.customCosmeticFilters, first);
  assert.equal((await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: first, text: '' })).ok, true);
});

test('custom rules reject content-script writers, injection and unrestricted setting patches', async () => {
  const h = harness(threatsOn);
  await h.send({ type: 'GET_STATE' });
  const sender = { id: 'test', url: 'https://example.com/', tab: { id: 1, url: 'https://example.com/' } };
  assert.equal((await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: '', text: 'example.com##.ad' }, sender)).ok, false);
  assert.equal((await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: '', text: 'example.com##.ad {color:red}' })).ok, false);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { customCosmeticFilters: 'example.com##.ad' } })).ok, false);
  assert.equal(h.state.storage.customCosmeticFilters, '');
  assert.equal(h.state.enabled.includes('threats_ruleset'), true);
});

test('generic and custom cosmetics honor switches, list exceptions and browser-supplied frame hosts', async () => {
  const h = harness();
  h.state.cosmeticText = JSON.stringify({ hide: { 'example.com': ['.site'] }, allow: {}, generic: ['.generic'], disableGeneric: ['quiet.example.com'], disableAll: ['reader.example.com'] });
  await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: '', text: 'example.com##.custom\nexample.com#@#.generic' });
  const get = host => h.send({ type: 'GET_COSMETIC_STATE', domain: 'spoof.example' }, { id: 'test', url: `https://${host}/`, tab: { id: 1, url: 'https://top.example/' } });
  assert.deepEqual((await get('example.com')).siteSelectors, ['.site', '.custom']);
  assert.deepEqual((await get('example.com')).genericSelectors, []);
  assert.deepEqual((await get('other.example')).genericSelectors, ['.generic']);
  assert.equal((await get('quiet.example.com')).disableGeneric, true);
  assert.equal((await get('reader.example.com')).enabled, false);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { genericCosmeticFiltering: false } });
  assert.deepEqual((await get('other.example')).genericSelectors, []);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: false } } });
  assert.deepEqual((await get('example.com')).siteSelectors, ['.custom']);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } });
  assert.equal((await get('example.com')).enabled, false);
});

const STATIC_BUNDLE = {
  hide: { 'example.com': ['.site'] }, allow: { 'shop.example': ['.excepted-a'], 'other.example': ['.excepted-b'] },
  generic: ['.generic', '.excepted-a', '.excepted-b'], disableGeneric: ['nogeneric.example'], disableAll: ['reader.example', 'sub.reader.example'],
  genericStatic: { excepted: ['.excepted-a', '.excepted-b'], exceptedSites: ['other.example', 'shop.example'], perFrame: [] }
};

test('bundled generic stylesheets register with list and user exclusions and follow every switch', async () => {
  const h = harness({ whitelistedDomains: ['paused.example'], cosmeticPausedDomains: ['quiet.example'],
    customCosmeticFilters: 'mine.example#@#.generic\nalso.example#@#.unrelated' });
  h.state.cosmeticText = JSON.stringify(STATIC_BUNDLE);
  await h.ready;
  const generic = () => h.state.scripts.filter(script => script.id.startsWith('community-generic')).toSorted((a, b) => a.id.localeCompare(b.id));
  // reader.example already covers sub.reader.example; a custom exception for an unbundled selector excludes nothing.
  const excluded = ['*://*.mine.example/*', '*://*.nogeneric.example/*', '*://*.paused.example/*', '*://*.quiet.example/*', '*://*.reader.example/*'];
  const sheet = { matches: ['http://*/*', 'https://*/*'], runAt: 'document_start', world: 'ISOLATED', allFrames: true, persistAcrossSessions: true };
  assert.deepEqual(generic(), [
    { ...sheet, id: 'community-generic', excludeMatches: excluded, css: ['rules/community-generic.css'], js: ['src/blocking/generic-static.js'] },
    { ...sheet, id: 'community-generic-excepted', excludeMatches: [...excluded, '*://*.other.example/*', '*://*.shop.example/*'].sort(),
      css: ['rules/community-generic-excepted.css'] }]);
  const writes = [];
  for (const method of ['registerContentScripts', 'updateContentScripts', 'unregisterContentScripts']) {
    const original = h.api.scripting[method];
    h.api.scripting[method] = async args => { writes.push(method); return original(args); };
  }
  // Firefox echoes full stylesheet URLs; that is not a difference to rewrite.
  h.state.fullUrlScripts = true;
  assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
  assert.deepEqual(writes, []);
  assert.equal((await h.send({ type: 'SET_SITE_PAUSED', domain: 'new.example', paused: true })).ok, true);
  assert.deepEqual(writes, ['updateContentScripts'], 'a pause updates the registrations in place');
  assert.ok(generic().every(script => script.excludeMatches.includes('*://*.new.example/*')));
  const on = { enabled: true, cosmeticFiltering: true, genericCosmeticFiltering: true, rulesets: { community_ruleset: true } };
  for (const patch of [{ genericCosmeticFiltering: false }, { cosmeticFiltering: false }, { rulesets: { community_ruleset: false, ads_ruleset: false } }, { enabled: false }]) {
    assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch })).ok, true);
    assert.deepEqual(generic(), [], JSON.stringify(patch));
    assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: on })).ok, true);
    assert.equal(generic().length, 2);
  }
  const before = clone(generic());
  h.state.faults.scripts = 1;
  assert.equal((await h.send({ type: 'SET_SITE_COSMETICS', domain: 'later.example', paused: true })).ok, false);
  assert.deepEqual(generic(), before, 'a failed registration write keeps the verified exclusions');
});

test('an unreadable cosmetic bundle registers no generic stylesheets until it loads', async () => {
  const h = harness();
  h.state.cosmeticText = JSON.stringify(STATIC_BUNDLE);
  h.state.faults.cosmetic = 1;
  await h.ready;
  assert.equal(h.state.scripts.some(script => script.id.startsWith('community-generic')), false);
  assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
  assert.equal(h.state.scripts.filter(script => script.id.startsWith('community-generic')).length, 2);
});

test('frames report the bundled stylesheets, and replies carry only the generic selectors they leave out', async () => {
  const h = harness({ whitelistedDomains: ['paused.example'], customCosmeticFilters: 'mine.example#@#.generic' });
  h.state.cosmeticText = JSON.stringify(STATIC_BUNDLE);
  await h.ready;
  const get = async (url, staticGeneric, top = url) => {
    const state = await h.send({ type: 'GET_COSMETIC_STATE', ...(staticGeneric === undefined ? {} : { staticGeneric }) }, { id: 'test', url, frameId: 2, tab: { id: 1, url: top } });
    return { enabled: state.enabled, genericStatic: state.genericStatic, staticAssumed: state.staticAssumed, genericSelectors: state.genericSelectors };
  };
  const all = ['.generic', '.excepted-a', '.excepted-b'];
  // A frame's first request is judged from the registration; later ones state what it has.
  assert.deepEqual(await get('https://news.example/'), { enabled: true, genericStatic: true, staticAssumed: true, genericSelectors: [] });
  assert.deepEqual(await get('https://news.example/', false), { enabled: true, genericStatic: false, staticAssumed: false, genericSelectors: all });
  // The excepted sheet skips an excepted site, which receives those selectors minus its own exceptions.
  assert.deepEqual(await get('https://www.shop.example/', true), { enabled: true, genericStatic: true, staticAssumed: true, genericSelectors: ['.excepted-b'] });
  // A site with a custom exception is excluded and receives everything else on its first request.
  assert.deepEqual(await get('https://mine.example/'), { enabled: true, genericStatic: false, staticAssumed: false, genericSelectors: ['.excepted-a', '.excepted-b'] });
  // A page that loaded the sheets before that exception was saved revokes them.
  assert.deepEqual(await get('https://mine.example/', true), { enabled: true, genericStatic: false, staticAssumed: true, genericSelectors: ['.excepted-a', '.excepted-b'] });
  // A cross-origin frame of a paused page received the sheets for its own URL; it revokes them.
  assert.deepEqual(await get('https://child.example/', true, 'https://paused.example/'), { enabled: false, genericStatic: false, staticAssumed: null, genericSelectors: [] });
  // generichide and elemhide frames get nothing generic, so the judgement does not matter.
  assert.deepEqual(await get('https://nogeneric.example/', true), { enabled: true, genericStatic: false, staticAssumed: null, genericSelectors: [] });
  assert.deepEqual(await get('https://a.reader.example/', true), { enabled: false, genericStatic: false, staticAssumed: null, genericSelectors: [] });
  await h.send({ type: 'UPDATE_SETTINGS', patch: { genericCosmeticFiltering: false } });
  assert.deepEqual(await get('https://news.example/', true), { enabled: true, genericStatic: false, staticAssumed: null, genericSelectors: [] });
  await h.send({ type: 'UPDATE_SETTINGS', patch: { genericCosmeticFiltering: true } });
  assert.deepEqual(await get('https://news.example/', true), { enabled: true, genericStatic: true, staticAssumed: true, genericSelectors: [] });
  assert.deepEqual(await get('https://news.example/', false), { enabled: true, genericStatic: false, staticAssumed: false, genericSelectors: all });
});

test('domain canonicalization accepts URLs and IDN while rejecting filter injection', () => {
  const { shared } = harness();
  for (const [input, expected] of [
    ['  https://WWW.Example.COM:8443/path?q=x#part  ', 'example.com'],
    ['bücher.example', 'xn--bcher-kva.example'], ['example.com.', 'example.com'],
    ['127.0.0.1:8080', '127.0.0.1'], ['localhost', 'localhost']
  ]) assert.equal(shared.normalizeDomain(input), expected);
  for (const value of ['', '*example.com', 'example.com^', 'a|b.test', 'user:pass@example.test',
    'https://user@example.test', 'ftp://example.test', 'exa mple.test', '-bad.test', 'bad..test',
    'https://[::1]/', 'a'.repeat(64) + '.test', 'example\\.test']) {
    assert.throws(() => shared.normalizeDomain(value), undefined, value);
  }
  assert.equal(shared.whitelistScope('shop.example.test', ['shop.example.test', 'example.test']), 'example.test');
  assert.equal(shared.whitelistScope('badexample.test', ['example.test']), '');
});

test('first run applies all settings, with Reported Threats off, and verifies actual browser rule state', async () => {
  const h = harness();
  const response = await h.send({ type: 'GET_STATE' });
  assert.equal(response.ok, true);
  assert.deepEqual(h.state.enabled.sort(), ids.filter(id => id !== 'threats_ruleset').sort());
  assert.equal(h.state.storage.rulesets.threats_ruleset, false, 'a new install saves Reported Threats as off');
  assert.equal(response.threatStatus.available, true, 'its evidence is still current, so the switch can be turned on');
  assert.equal(h.state.storage.protectionError, null);
  assert.deepEqual(response.settings.customBlockedDomains, []);
});

test('overlapping independent switches and domain additions are not lost', async () => {
  const h = harness();
  const responses = await Promise.all([
    h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { ads_ruleset: false } } }),
    h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { trackers_ruleset: false } } }),
    h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'one.example' }),
    h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'two.example' })
  ]);
  assert.ok(responses.every(r => r.ok));
  assert.deepEqual(h.state.enabled.sort(), ['community_ruleset']);
  assert.deepEqual(h.state.storage.customBlockedDomains, ['one.example', 'two.example']);
  assert.equal(h.state.dynamic.length, 2);
});

test('IDN entries become DNR-compatible and a rejected entry cannot poison later edits', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'bücher.example' })).ok, true);
  const rejected = await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'example.test^' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /not applied/i);
  assert.equal((await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'valid.example' })).ok, true);
  assert.deepEqual(h.state.storage.customBlockedDomains, ['valid.example', 'xn--bcher-kva.example']);
  assert.ok(h.state.dynamic.every(rule => rule.condition.requestDomains && !rule.condition.urlFilter));
});

test('old invalid saved domains are preserved visibly without preventing valid protection', async () => {
  const h = harness({ customBlockedDomains: ['broken^', 'bücher.example', 'good.example'] });
  const response = await h.send({ type: 'GET_STATE' });
  assert.equal(response.ok, true);
  assert.deepEqual(response.quarantinedDomains, ['customBlockedDomains: broken^']);
  assert.deepEqual(h.state.storage.customBlockedDomains, ['good.example', 'xn--bcher-kva.example']);
  assert.equal((await h.send({ type: 'GET_STATE' })).quarantinedDomains.length, 1);
});

test('Firefox null optional fields are equivalent to omitted fields during verification', async () => {
  const h = harness();
  h.state.nullReadback = true;
  const response = await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'working.example' });
  assert.equal(response.ok, true);
  assert.deepEqual(h.state.storage.customBlockedDomains, ['working.example']);
  assert.equal(h.state.dynamic.length, 1);
  assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
});

test('resuming an inherited site exception removes all matching ancestors, preserving neighbors', async () => {
  const h = harness({ whitelistedDomains: ['example.test', 'shop.example.test', 'neighbor.test'] });
  await h.send({ type: 'GET_STATE' });
  const response = await h.send({ type: 'SET_SITE_PAUSED', domain: 'shop.example.test', paused: false });
  assert.equal(response.ok, true);
  assert.deepEqual(response.settings.whitelistedDomains, ['neighbor.test']);
  assert.equal(h.state.dynamic.length, 2);
});

for (const failure of ['dynamic', 'static', 'scripts', 'save', 'ignoreDynamic']) {
  test(`${failure} failure is visible and restores previously verified rules and settings`, async () => {
    const h = harness();
    await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'original.example' });
    const before = clone(h.state);
    h.state.faults[failure] = 1;
    const response = await h.send({ type: 'UPDATE_SETTINGS', patch: {
      customBlockedDomains: ['new.example'], rulesets: { ads_ruleset: false }
    } });
    assert.equal(response.ok, false);
    assert.deepEqual(h.state.dynamic, before.dynamic);
    assert.deepEqual(h.state.scripts.toSorted((a, b) => a.id.localeCompare(b.id)), before.scripts.toSorted((a, b) => a.id.localeCompare(b.id)));
    assert.deepEqual(h.state.enabled.sort(), before.enabled.sort());
    assert.deepEqual(h.state.storage.customBlockedDomains, before.storage.customBlockedDomains);
    assert.deepEqual(h.state.storage.rulesets, before.storage.rulesets);
    assert.equal(h.state.badge, '!');
    assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
    assert.equal(h.state.storage.protectionError, null);
  });
}

test('failure of rollback itself explicitly reports unverified protection', async () => {
  const h = harness();
  await h.send({ type: 'GET_STATE' });
  h.state.faults.static = 1;
  // Allow the new dynamic rules, then fail the rollback that removes them.
  const originalSend = h.state.dynamic;
  h.state.faults.dynamic = 0;
  const pending = h.send({ type: 'UPDATE_SETTINGS', patch: { customBlockedDomains: ['new.example'], rulesets: { ads_ruleset: false } } });
  while (h.state.dynamic === originalSend) await new Promise(resolve => setImmediate(resolve));
  h.state.faults.dynamic = 1;
  const response = await pending;
  assert.equal(response.ok, false);
  assert.match(response.error, /could not be verified/);
  assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
  assert.deepEqual(h.state.dynamic, []);
});

test('master pause clears network rules, restart reconciliation restores saved selection', async () => {
  const h = harness(threatsOn);
  await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'one.example' });
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false, rulesets: { ads_ruleset: false } } });
  assert.deepEqual(h.state.dynamic, []);
  assert.deepEqual(h.state.enabled, []);
  assert.equal(h.state.badge, 'OFF');
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: true } });
  h.state.enabled = [];
  h.state.dynamic = [];
  await h.listeners.startup();
  assert.deepEqual(h.state.enabled.sort(), ['community_ruleset', 'threats_ruleset', 'trackers_ruleset']);
  assert.equal(h.state.dynamic.length, 1);
});

test('untrusted callers, malformed patches and quota violations cannot change settings', async () => {
  const h = harness({}, 2);
  await h.send({ type: 'GET_STATE' });
  for (const sender of [{ id: 'other', url: 'chrome-extension://test/src/ui/popup/popup.html' }, { id: 'test', url: 'https://example.test/' }]) {
    assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } }, sender)).ok, false);
  }
  for (const patch of [{ enabled: 'false' }, { rulesets: { typo: false } }, { extra: true }, { customBlockedDomains: 'bad' }]) {
    assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch })).ok, false);
  }
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { customBlockedDomains: ['a.test', 'b.test', 'c.test'] } })).ok, false);
  assert.equal(h.state.storage.enabled, true);
  assert.deepEqual(h.state.dynamic, []);
});

test('cosmetic state respects a cross-origin top-page exception using browser sender metadata', async () => {
  const h = harness({ whitelistedDomains: ['parent.example'] });
  const frame = { id: 'test', url: 'https://child.example/frame', tab: { id: 1, url: 'https://shop.parent.example/' } };
  // This bundle has no generic stylesheets, so frames never keep or assume them.
  const sheets = { genericStatic: false, staticAssumed: null };
  assert.deepEqual(await h.send({ type: 'GET_COSMETIC_STATE' }, frame), { ok: true, enabled: false, ads: false, siteSelectors: [], genericSelectors: [], exceptions: [], procedural: true, proceduralRules: [], flag: false, notificationPrompts: false, installPrompts: false, deceptiveButtons: false, ...sheets });
  const other = { ...frame, tab: { id: 1, url: 'https://unrelated.example/' } };
  assert.deepEqual(await h.send({ type: 'GET_COSMETIC_STATE', domain: 'parent.example' }, other), { ok: true, enabled: true, ads: true, siteSelectors: [], genericSelectors: [], exceptions: [], procedural: true, proceduralRules: [], disableAll: false, disableGeneric: false, flag: true, notificationPrompts: true, installPrompts: true, deceptiveButtons: true, ...sheets });
  await h.send({ type: 'UPDATE_SETTINGS', patch: { cosmeticFiltering: false } });
  assert.deepEqual(await h.send({ type: 'GET_COSMETIC_STATE' }, other), { ok: true, enabled: false, ads: true, siteSelectors: [], genericSelectors: [], exceptions: [], procedural: true, proceduralRules: [], flag: true, notificationPrompts: true, installPrompts: true, deceptiveButtons: true, ...sheets });
  await h.send({ type: 'UPDATE_SETTINGS', patch: { cosmeticFiltering: true, rulesets: { ads_ruleset: false } } });
  assert.deepEqual(await h.send({ type: 'GET_COSMETIC_STATE' }, other), { ok: true, enabled: true, ads: false, siteSelectors: [], genericSelectors: [], exceptions: [], procedural: true, proceduralRules: [], disableAll: false, disableGeneric: false, flag: true, notificationPrompts: true, installPrompts: true, deceptiveButtons: true, ...sheets });
  assert.equal((await h.send({ type: 'GET_COSMETIC_STATE' }, { ...frame, id: 'external' })).ok, false);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } }, frame)).ok, false);
});

test('Firefox treats split community resources as one setting and rolls back a partial static update', async () => {
  const packaged = clone(manifest);
  packaged.declarative_net_request.rule_resources.push({ id:'community_ruleset_2', enabled:false, path:'rules/firefox-community-2.json' });
  const h = harness({}, 5000, undefined, {}, { firefox:true, manifest:packaged });
  await h.ready;
  const settings = value => h.send({ type:'UPDATE_SETTINGS', patch:{rulesets:{community_ruleset:value}} });
  const parts = ['community_ruleset', 'community_ruleset_2'];
  assert.ok(parts.every(id => h.state.enabled.includes(id)));
  assert.deepEqual(Object.keys(h.state.storage.rulesets).sort(), [...ids].sort());
  assert.equal((await h.send({type:'UPDATE_SETTINGS', patch:{rulesets:{community_ruleset_2:false}}})).ok, false);

  // A matching rule number in another part is not a substitute for restoring
  // the disabled IDs of the exact ruleset that accepted the first write.
  const initial = { community_ruleset:[1], community_ruleset_2:[2] };
  h.state.disabledRules = clone(initial);
  const dnr = h.api.declarativeNetRequest, update = dnr.updateStaticRules, writes = [];
  dnr.updateStaticRules = async options => {
    writes.push(options.rulesetId);
    if (writes.length === 2) throw new Error('second part refused');
    return update(options);
  };
  const failed = await settings(false);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /second part refused/);
  assert.deepEqual(writes, [...parts, parts[0]]);
  assert.deepEqual(h.state.disabledRules, initial);
  assert.ok(parts.every(id => h.state.enabled.includes(id)));
  assert.equal(h.state.storage.rulesets.community_ruleset, true);
  assert.ok((await settings(false)).ok);
  assert.ok(parts.every(id => !h.state.enabled.includes(id)));
  assert.ok((await settings(true)).ok);
  assert.ok(parts.every(id => h.state.enabled.includes(id)));
});

test('upgrading to the reviewed catalog retires the old malware toggle and preserves valid preferences', async () => {
  const h = harness({ rulesets: { ads_ruleset: false, trackers_ruleset: true, malware_ruleset: true } });
  const result = await h.send({ type: 'GET_STATE' });
  assert.equal(result.ok, true);
  // A profile saved before the threat layer existed never chose it, so it gets the default.
  assert.deepEqual(result.settings.rulesets, { ads_ruleset: false, trackers_ruleset: true, threats_ruleset: false, community_ruleset: true });
  assert.deepEqual(h.state.enabled.sort(), ['community_ruleset', 'trackers_ruleset']);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { malware_ruleset: true } } })).ok, false);
});

test('intentional global pause survives startup, install/update events, and a new worker', async () => {
  const saved = { enabled: false, rulesets: { ads_ruleset: false, trackers_ruleset: true },
    customBlockedDomains: ['saved.example'], whitelistedDomains: ['paused.example'] };
  for (const event of ['startup', 'installed']) {
    const h = harness(saved);
    await h.listeners[event]();
    assert.equal(h.state.storage.enabled, false);
    assert.deepEqual(h.state.enabled, []);
    assert.deepEqual(h.state.dynamic, []);
    assert.equal(h.state.badge, 'OFF');
    assert.deepEqual(h.state.storage.customBlockedDomains, saved.customBlockedDomains);
    const restarted = harness(h.state.storage);
    assert.equal((await restarted.send({ type: 'GET_STATE' })).settings.enabled, false);
    assert.deepEqual(restarted.state.enabled, []);
  }
});

test('stale active rules are removed when saved intent is paused', async () => {
  const h = harness({ enabled: false });
  h.state.enabled = [...ids];
  h.state.dynamic = [{ id: 1, priority: 50, action: { type: 'block' }, condition: { requestDomains: ['stale.example'], resourceTypes: ['script'] } }];
  assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
  assert.deepEqual(h.state.enabled, []);
  assert.deepEqual(h.state.dynamic, []);
  assert.equal(h.state.storage.enabled, false);
});

test('worker wake checks packaged evidence and restores missing expiry alarms without a popup', async () => {
  const h = harness();
  await h.ready;
  assert.equal(h.state.storage.threatStatus.available, true);
  assert.equal(h.state.storage.threatStatus.count, 24);
  assert.equal(h.state.alarms['reported-threats-expiry'].scheduledTime, Date.parse('2027-02-28T00:00:00Z'));
  assert.equal(h.state.alarms['reported-threats-check'].periodInMinutes, 60);
  h.state.alarms = {};
  await h.listeners.startup();
  assert.ok(h.state.alarms['reported-threats-expiry']);
  assert.ok(h.state.fetches.length >= 2);
});

test('with the expiry switch on, the expiry alarm disables reported threats at the boundary without changing saved preferences or neighbors', async () => {
  const h = harness({ ...threatsOn, retireExpiredThreats: true, customBlockedDomains: ['custom.example'] }, 5000, '2027-02-27T23:59:59Z');
  await h.ready;
  assert.ok(h.state.enabled.includes('threats_ruleset'));
  h.state.now = Date.parse('2027-02-28T00:00:00Z');
  await h.listeners.alarm({ name: 'reported-threats-expiry' });
  assert.deepEqual(h.state.enabled.sort(), ['ads_ruleset', 'community_ruleset', 'trackers_ruleset']);
  assert.equal(h.state.dynamic.length, 1);
  assert.equal(h.state.storage.rulesets.threats_ruleset, true);
  assert.equal(h.state.storage.threatStatus.available, false);
  assert.equal(h.state.alarms['reported-threats-expiry'], undefined);
});

test('with the expiry switch on, an expired bundle cannot be re-enabled by startup, upgrade or a settings request', async () => {
  const h = harness({ retireExpiredThreats: true }, 5000, '2027-03-01T00:00:00Z');
  h.state.enabled = [...ids];
  await h.ready;
  for (const event of ['startup', 'installed']) await h.listeners[event]();
  const result = await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { threats_ruleset: true } } });
  assert.equal(result.ok, true);
  assert.equal(result.threatStatus.available, false);
  assert.deepEqual(h.state.enabled.sort(), ['ads_ruleset', 'community_ruleset', 'trackers_ruleset']);
});

test('by default, expired evidence keeps blocking through the expiry alarm, restarts and settings requests', async () => {
  const h = harness({ ...threatsOn, customBlockedDomains: ['custom.example'] }, 5000, '2027-02-27T23:59:59Z');
  await h.ready;
  assert.equal(h.state.storage.retireExpiredThreats, false, 'settings saved before the switch existed take its default, off');
  assert.equal(h.state.storage.threatStatus.retireAt, null);
  h.state.now = Date.parse('2027-02-28T00:00:00Z');
  await h.listeners.alarm({ name: 'reported-threats-expiry' });
  for (const event of ['startup', 'installed']) await h.listeners[event]();
  const result = await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'new.example' });
  assert.equal(result.ok, true);
  assert.deepEqual([result.threatStatus.available, result.threatStatus.error, result.threatStatus.expiresAt],
    [true, '', '2027-02-28T00:00:00Z']);
  assert.ok(h.state.enabled.includes('threats_ruleset'), 'the expired list keeps blocking');
  assert.equal(h.state.dynamic.length, 2);
  assert.equal(h.state.badge, '', 'an expired list is not reported as a failure');
  const write = h.api.declarativeNetRequest.updateEnabledRulesets, writes = [];
  h.api.declarativeNetRequest.updateEnabledRulesets = async options => { writes.push(options); return write(options); };
  await h.send({ type: 'GET_STATE' });
  assert.deepEqual(writes, [], 'a request does not switch the kept list off and on again');
  // A list that expired while Reported Threats was off can still be turned on.
  const later = harness({}, 5000, '2027-03-01T00:00:00Z');
  await later.ready;
  assert.equal(later.state.enabled.includes('threats_ruleset'), false, 'Reported Threats still starts off');
  const on = await later.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { threats_ruleset: true } } });
  assert.deepEqual([on.ok, on.threatStatus.available], [true, true]);
  assert.ok(later.state.enabled.includes('threats_ruleset'));
});

test('the expiry switch takes effect at once after expiry and leaves the layer switch alone', async () => {
  const h = harness(threatsOn, 5000, '2027-03-01T00:00:00Z');
  await h.ready;
  assert.ok(h.state.enabled.includes('threats_ruleset'));
  const on = await h.send({ type: 'UPDATE_SETTINGS', patch: { retireExpiredThreats: true } });
  assert.deepEqual([on.ok, on.threatStatus.available, on.threatStatus.retireAt], [true, false, '2027-02-28T00:00:00Z']);
  assert.equal(h.state.enabled.includes('threats_ruleset'), false);
  assert.deepEqual([h.state.storage.retireExpiredThreats, h.state.storage.rulesets.threats_ruleset], [true, true],
    'Reported Threats stays on, waiting for a newer list');
  const off = await h.send({ type: 'UPDATE_SETTINGS', patch: { retireExpiredThreats: false } });
  assert.deepEqual([off.ok, off.threatStatus.available, off.threatStatus.retireAt], [true, true, null]);
  assert.ok(h.state.enabled.includes('threats_ruleset'), 'turning the switch off puts the expired list back');
  const messages = (await h.send({ type: 'GET_LOG' })).entries.map(entry => entry.message);
  for (const state of ['on', 'off']) assert.ok(messages.includes(`Stopping reported threats when their evidence expires turned ${state}`), state);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { retireExpiredThreats: 'yes' } })).ok, false);
  assert.equal(h.state.storage.retireExpiredThreats, false);
  // Before expiry the switch only sets when the list stops.
  const current = harness(threatsOn);
  await current.ready;
  const early = await current.send({ type: 'UPDATE_SETTINGS', patch: { retireExpiredThreats: true } });
  assert.deepEqual([early.threatStatus.available, early.threatStatus.retireAt], [true, '2027-02-28T00:00:00Z']);
  assert.ok(current.state.enabled.includes('threats_ruleset'));
});

test('explicit threat-layer pause survives a worker restart and later reconciliation', async () => {
  const h = harness({ rulesets: { threats_ruleset: false } });
  await h.ready;
  assert.equal(h.state.enabled.includes('threats_ruleset'), false);
  const next = harness(h.state.storage);
  await next.ready;
  await next.listeners.alarm({ name: 'reported-threats-check' });
  assert.equal(next.state.enabled.includes('threats_ruleset'), false);
});

test('malformed, missing and future evidence disables only the threat layer and exposes a retryable error', async () => {
  const h = harness({ ...threatsOn, customBlockedDomains: ['custom.example'] });
  await h.ready;
  assert.ok(h.state.enabled.includes('threats_ruleset'), 'the layer starts active');
  await h.ready;
  const baseline = JSON.parse(policyText);
  for (const text of ['{}', '{', 'x'.repeat(4097), JSON.stringify({ ...baseline, extra: true }),
    JSON.stringify({ ...baseline, reviewedAt: '2099-01-01T00:00:00Z' }),
    // One second beyond the 180-day evidence window.
    JSON.stringify({ ...baseline, expiresAt: '2027-02-28T00:00:01Z' }),
    JSON.stringify({ ...baseline, evidenceFrom: '2026-09-31T00:00:00Z' })]) {
    h.state.policyText = text;
    const result = await h.send({ type: 'GET_STATE' });
    assert.equal(result.threatStatus.available, false);
    assert.match(result.threatStatus.error, /inactive/);
    assert.deepEqual(h.state.enabled.sort(), ['ads_ruleset', 'community_ruleset', 'trackers_ruleset']);
    assert.equal(h.state.dynamic.length, 1);
    assert.equal(h.state.badge, '!');
  }
  h.state.policyText = policyText;
  h.state.faults.policy = 1;
  assert.equal((await h.send({ type: 'GET_STATE' })).threatStatus.available, false);
  assert.equal((await h.send({ type: 'GET_STATE' })).threatStatus.available, true);
});

test('failure to schedule expiry prevents threat activation, while a retry recovers', async () => {
  const h = harness(threatsOn);
  await h.ready;
  h.state.alarms = {};
  h.state.faults.alarm = 1;
  const result = await h.send({ type: 'GET_STATE' });
  assert.match(result.threatStatus.error, /alarm failure/);
  assert.equal(h.state.enabled.includes('threats_ruleset'), false);
  assert.equal((await h.send({ type: 'GET_STATE' })).threatStatus.available, true);
  assert.equal(h.state.enabled.includes('threats_ruleset'), true, 'the retry turns the layer back on');
});

test('with the expiry switch on, crossing expiry during an edit and storage rollback never restores expired threat rules', async () => {
  const h = harness({ ...threatsOn, retireExpiredThreats: true, customBlockedDomains: ['original.example'] });
  await h.ready;
  assert.ok(h.state.enabled.includes('threats_ruleset'), 'the layer starts active');
  h.state.expireOnDynamic = true;
  h.state.faults.save = 1;
  const result = await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'new.example' });
  assert.equal(result.ok, false);
  assert.equal(h.state.enabled.includes('threats_ruleset'), false);
  assert.deepEqual(h.state.storage.customBlockedDomains, ['original.example']);
  assert.equal(h.state.dynamic.length, 1);
  assert.equal((await h.send({ type: 'GET_STATE' })).threatStatus.available, false);
});

test('Lockdown adds independent site rules, respects pauses and survives backup and removal', async () => {
  const h = harness(); await h.ready;
  const host = 'watch.example', sub = 'shop.' + host;
  const old = await backupExport(h);
  const toggle = { type: 'SET_SITE_LOCKDOWN', domain: host, enabled: true };
  assert.equal((await h.send({ ...toggle, enabled: 'true' })).ok, false);
  assert.equal((await h.send(toggle, {id:'test', url:'https://watch.example/', tab:{id:2}})).ok, false);
  assert.equal((await h.send(toggle)).ok, true);
  const saved = await backupExport(h);
  assert.deepEqual(JSON.parse(saved).data.settings.lockdownDomains, [host]);
  assert.deepEqual(h.state.storage.strictGuardDomains, []);
  assert.deepEqual(h.state.storage.popupBlockedDomains, []);
  const policy = h.state.dynamic.find(rule => rule.action.type === 'modifyHeaders').action.responseHeaders[0];
  assert.equal(policy.operation, 'append');
  assert.match(policy.value, /sandbox allow-scripts allow-same-origin/);
  assert.match(policy.value, /form-action 'none'/);
  assert.doesNotMatch(policy.value, /allow-(forms|downloads|popups)/);
  const thirdParty = h.state.dynamic.find(rule => rule.condition.domainType === 'thirdParty');
  assert.equal(thirdParty.action.type, 'block');
  assert.deepEqual(thirdParty.condition.initiatorDomains, [host]);
  assert.deepEqual(thirdParty.condition.resourceTypes.sort(), ['script','sub_frame']);
  assert.equal((await h.send({ type: 'SET_SITE_PAUSED', domain: sub, paused: true })).ok, true);
  for (const id of ['popup-blocker', 'strict-guard', 'lockdown-guard', 'clipboard-guard']) {
    const script = h.state.scripts.find(script => script.id === id);
    assert.ok(script.matches.includes('*://*.' + host + '/*'));
    assert.ok(script.excludeMatches.includes('*://*.' + sub + '/*'));
  }
  const preview = await backupPreview(h, old);
  assert.ok(preview.changes.some(line => line.includes(host) && line.includes('Lockdown')));
  assert.ok((await backupRestore(h, old, preview)).ok);
  assert.deepEqual(h.state.storage.lockdownDomains, []);
  assert.ok((await backupRestore(h, saved, await backupPreview(h, saved))).ok);
  assert.equal((await h.send({type:'SET_SITE_STRICT',domain:host,enabled:true})).ok,true);
  assert.equal((await h.send({...toggle, domain:sub, enabled:false})).ok,true);
  assert.deepEqual(h.state.storage.lockdownDomains, []);
  assert.deepEqual(h.state.storage.strictGuardDomains, [host]);
  assert.equal(h.state.scripts.some(script => script.id === 'lockdown-guard'), false);
});

test('Maximum Protection follows the exact selected top host, exceptions and verified backup state', async () => {
  const h = harness(); await h.ready;
  const page = (host, top = null) => h.send({ type: 'GET_COSMETIC_STATE', maximumProtection: true }, {
    id: 'test', url: 'https://' + host + '/', frameId: top ? 1 : 0, tab: { id: 2, url: 'https://' + (top || 'stale.example') + '/' }
  });
  const host = 'www.watch.example', toggle = { type: 'SET_SITE_MAXIMUM', domain: host, enabled: true };
  const old = await backupExport(h), rules = clone(h.state.dynamic);
  assert.equal(Boolean((await page(host)).maximumProtection), false);
  assert.equal((await h.send(toggle, { id: 'test', url: 'https://watch.example/', tab: { id: 2 } })).ok, false);
  assert.equal((await h.send({ ...toggle, enabled: 'yes' })).ok, false);
  assert.equal((await h.send({ ...toggle, domain: '*.watch.example' })).ok, false);
  assert.equal((await h.send({ ...toggle, domain: 'https://WWW.watch.example./movie' })).ok, true);
  assert.deepEqual(h.state.storage.maximumProtectionHosts, [host]);
  const clipboard = () => h.state.scripts.find(script => script.id === 'clipboard-guard');
  assert.deepEqual(clipboard().matches, ['*://www.watch.example/*']);
  assert.equal((await page(host)).maximumProtection, true);
  assert.equal((await page('embedded.example', host)).maximumProtection, true);
  for (const other of ['watch.example', 'child.' + host, 'elsewhere.example']) {
    assert.equal(Boolean((await page(other)).maximumProtection), false);
    assert.equal(Boolean((await page(host, other)).maximumProtection), false);
  }
  assert.deepEqual(h.state.dynamic, rules);
  for (const enabled of [false, true]) {
    const patch = { notificationPromptBlocking: enabled, deceptivePromptBlocking: enabled, deceptiveButtonBlocking: enabled };
    assert.ok((await h.send({ type: 'UPDATE_SETTINGS', patch })).ok);
    assert.equal(Boolean((await page(host)).maximumProtection), enabled);
    assert.equal(Boolean(clipboard()), enabled);
  }
  const saved = await backupExport(h);
  assert.deepEqual(JSON.parse(saved).data.settings.maximumProtectionHosts, [host]);
  await h.send({ type: 'SET_SITE_PROMPTS', domain: host, allowed: true });
  assert.equal(Boolean((await page(host)).maximumProtection), false);
  assert.ok(clipboard().excludeMatches.includes('*://*.watch.example/*'));
  assert.equal((await page(host)).ads, true);
  await h.send({ type: 'SET_SITE_PROMPTS', domain: host, allowed: false });
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'watch.example', paused: true });
  assert.equal(Boolean((await page(host)).maximumProtection), false);
  await h.send({ type: 'SET_SITE_PAUSED', domain: host, paused: false });
  assert.equal((await page(host)).maximumProtection, true);
  const preview = await backupPreview(h, old);
  assert.ok(preview.changes.some(line => line.includes(host) && line.includes('Maximum Protection')));
  assert.ok((await backupRestore(h, old, preview)).ok);
  assert.deepEqual(h.state.storage.maximumProtectionHosts, []);
  assert.ok((await backupRestore(h, saved, await backupPreview(h, saved))).ok);
  assert.equal((await page(host)).maximumProtection, true);
  assert.ok((await h.send({ ...toggle, enabled: false })).ok);
  assert.equal(Boolean((await page(host)).maximumProtection), false);
});

test('prompt protection migrates on without changing ad preferences and registers only the top document', async () => {
  const h = harness({ rulesets: { ads_ruleset: false }, cosmeticFiltering: false });
  const result = await h.send({ type: 'GET_STATE' });
  assert.equal(result.ok, true);
  assert.equal(result.settings.notificationPromptBlocking, true);
  assert.equal(result.settings.deceptivePromptBlocking, true);
  assert.equal(result.settings.rulesets.ads_ruleset, false);
  assert.equal(result.settings.cosmeticFiltering, false);
  assert.deepEqual(result.settings.promptAllowedDomains, []);
  const guard = h.state.scripts.find(script => script.id === 'notification-guard');
  assert.deepEqual(guard.matches, ['http://*/*', 'https://*/*']);
  assert.deepEqual(guard.js, ['src/blocking/notification-guard.js']);
  assert.equal(guard.world, 'MAIN'); assert.equal(guard.runAt, 'document_start');
  assert.equal(guard.allFrames, false, 'cross-origin top-page exceptions cannot be read by a frame registration');
  const frame = { id: 'test', url: 'https://child.example/', tab: { id: 1, url: 'https://top.example/' } };
  const page = await h.send({ type: 'GET_COSMETIC_STATE' }, frame);
  assert.equal(page.notificationPrompts, true); assert.equal(page.installPrompts, true); assert.equal(page.enabled, false);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { notificationPromptBlocking: false } });
  assert.equal(h.state.scripts.some(script => script.id === 'notification-guard'), false);
  assert.equal((await h.send({ type: 'GET_COSMETIC_STATE' }, frame)).installPrompts, true);
});

test('prompt exceptions inherit parent scopes, remove exact list entries, and preserve network filtering', async () => {
  const h = harness({ promptAllowedDomains: ['parent.example', 'shop.parent.example', 'neighbor.example'], customBlockedDomains: ['blocked.example'] });
  await h.ready;
  const network = clone(h.state.dynamic);
  const guard = () => h.state.scripts.find(script => script.id === 'notification-guard');
  assert.ok(guard().excludeMatches.includes('*://*.parent.example/*'));
  const frame = { id: 'test', url: 'https://child.example/', tab: { id: 1, url: 'https://shop.parent.example/' } };
  let state = await h.send({ type: 'GET_COSMETIC_STATE' }, frame);
  assert.equal(state.notificationPrompts, false); assert.equal(state.installPrompts, false); assert.equal(state.ads, true);
  state = await h.send({ type: 'GET_COSMETIC_STATE', domain: 'parent.example' }, { ...frame, tab: { id: 1, url: 'https://other.example/' } });
  assert.equal(state.notificationPrompts, true, 'page-supplied hostname cannot create an exception');
  await h.send({ type: 'REMOVE_PROMPT_SITE', domain: 'shop.parent.example' });
  assert.deepEqual(h.state.storage.promptAllowedDomains, ['neighbor.example', 'parent.example']);
  await h.send({ type: 'SET_SITE_PROMPTS', domain: 'shop.parent.example', allowed: false });
  assert.deepEqual(h.state.storage.promptAllowedDomains, ['neighbor.example']);
  await h.send({ type: 'SET_SITE_PROMPTS', domain: 'https://www.trusted.example/path', allowed: true });
  assert.ok(guard().excludeMatches.includes('*://*.trusted.example/*'));
  assert.deepEqual(h.state.dynamic, network);
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'top.example', paused: true });
  assert.ok(guard().excludeMatches.includes('*://*.top.example/*'));
  const paused = await h.send({ type: 'GET_COSMETIC_STATE' }, { ...frame, tab: { id: 1, url: 'https://top.example/' } });
  assert.equal(paused.notificationPrompts, false); assert.equal(paused.installPrompts, false);
});

test('button protection migrates on, follows trusted native frame/top exceptions, and remains independent of cosmetics and ads', async () => {
  const h = harness({cosmeticFiltering:false,notificationPromptBlocking:false,deceptivePromptBlocking:false});
  await h.ready;
  const frame={id:'test',url:'https://child.example/',tab:{id:1,url:'https://shop.parent.example/'}};
  const state=() => h.send({type:'GET_COSMETIC_STATE'},frame);
  assert.equal((await h.send({type:'GET_STATE'})).settings.deceptiveButtonBlocking,true);
  assert.equal((await state()).deceptiveButtons,true);
  const network=clone(h.state.dynamic), rules=clone(h.state.enabled);
  await h.send({type:'UPDATE_SETTINGS',patch:{deceptiveButtonBlocking:false}});
  assert.equal((await state()).deceptiveButtons,false);
  assert.deepEqual(h.state.dynamic,network);assert.deepEqual(h.state.enabled,rules);
  await h.send({type:'UPDATE_SETTINGS',patch:{deceptiveButtonBlocking:true,promptAllowedDomains:['parent.example']}});
  assert.equal((await state()).deceptiveButtons,false);assert.equal((await state()).ads,true);
  await h.send({type:'UPDATE_SETTINGS',patch:{promptAllowedDomains:['child.example']}});
  assert.equal((await state()).deceptiveButtons,false);
  await h.send({type:'UPDATE_SETTINGS',patch:{promptAllowedDomains:[]}});
  assert.equal((await h.send({type:'GET_COSMETIC_STATE',domain:'parent.example'},frame)).deceptiveButtons,true);
  assert.equal((await h.send({type:'UPDATE_SETTINGS',patch:{deceptiveButtonBlocking:false}},frame)).ok,false);
  assert.equal((await h.send({type:'UPDATE_SETTINGS',patch:{deceptiveButtonBlocking:'yes'}})).ok,false);
  h.state.faults.save=1;
  assert.equal((await h.send({type:'UPDATE_SETTINGS',patch:{deceptiveButtonBlocking:false}})).ok,false);
  assert.equal((await state()).deceptiveButtons,true);
  await h.send({type:'UPDATE_SETTINGS',patch:{enabled:false}});
  assert.equal((await state()).deceptiveButtons,false);
});

test('only extension pages can change prompt protection and invalid values fail visibly', async () => {
  const h = harness(); await h.ready;
  const frame = { id: 'test', url: 'https://page.example/', tab: { id: 1 } };
  for (const message of [
    { type: 'SET_SITE_PROMPTS', domain: 'page.example', allowed: true },
    { type: 'REMOVE_PROMPT_SITE', domain: 'page.example' },
    { type: 'UPDATE_SETTINGS', patch: { notificationPromptBlocking: false, deceptivePromptBlocking: false } }
  ]) assert.equal((await h.send(message, frame)).ok, false);
  for (const message of [
    { type: 'SET_SITE_PROMPTS', domain: 'page.example', allowed: 'yes' },
    { type: 'SET_SITE_PROMPTS', domain: '*.example', allowed: true },
    { type: 'UPDATE_SETTINGS', patch: { notificationPromptBlocking: 1 } },
    { type: 'UPDATE_SETTINGS', patch: { deceptivePromptBlocking: null } }
  ]) assert.equal((await h.send(message)).ok, false);
  assert.deepEqual(h.state.storage.promptAllowedDomains, []);
  assert.equal(h.state.storage.notificationPromptBlocking, true);
  assert.equal(h.state.storage.deceptivePromptBlocking, true);
});

for (const fault of ['scripts', 'save']) test(`prompt ${fault} update failure restores notification registration and ads`, async () => {
  const h = harness({ customBlockedDomains: ['kept.example'] }); await h.ready;
  const before = clone(h.state);
  h.state.faults[fault] = 1;
  const result = await h.send({ type: 'SET_SITE_PROMPTS', domain: 'new.example', allowed: true });
  assert.equal(result.ok, false);
  assert.deepEqual(h.state.scripts, before.scripts);
  assert.deepEqual(h.state.dynamic, before.dynamic);
  assert.deepEqual(h.state.enabled, before.enabled);
  assert.deepEqual(h.state.storage.promptAllowedDomains, []);
  assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
});

test('YouTube page filter is registered only while the ad layer is active', async () => {
  const h = harness();
  await h.ready;
  assert.equal(h.state.scripts.length, 2);
  const [script] = h.state.scripts;
  assert.deepEqual(script.matches, ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*']);
  assert.deepEqual(script.js, ['src/blocking/youtube.js']);
  assert.equal(script.world, 'MAIN');
  assert.equal(script.runAt, 'document_start');
  assert.equal('excludeMatches' in script, false);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { ads_ruleset: false } } });
  assert.deepEqual(h.state.scripts.map(script => script.id), ['notification-guard']);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { ads_ruleset: true } } });
  assert.equal(h.state.scripts.length, 2);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } });
  assert.deepEqual(h.state.scripts, []);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: true } });
  h.state.scripts = [];
  await h.listeners.startup();
  assert.equal(h.state.scripts.length, 2, 'startup restores a missing registration');
});

test('unrelated page-script changes never unregister the YouTube filter, including rollback', async () => {
  const h = harness(); await h.ready;
  const writes = [];
  for (const method of ['registerContentScripts', 'updateContentScripts', 'unregisterContentScripts']) {
    const original = h.api.scripting[method];
    h.api.scripting[method] = async args => {
      writes.push({ method, args: clone(args) });
      assert.ok(h.state.scripts.some(script => script.id === 'youtube-ads'), 'filter present before every asynchronous write');
      const result = await original(args);
      assert.ok(h.state.scripts.some(script => script.id === 'youtube-ads'), 'filter present after every asynchronous write');
      return result;
    };
  }
  assert.equal((await h.send({ type: 'SET_SITE_POPUPS', domain: 'owned.example', blocked: true })).ok, true);
  assert.equal((await h.send({ type: 'SET_SITE_PROMPTS', domain: 'owned.example', allowed: true })).ok, true);
  h.state.faults.save = 1;
  assert.equal((await h.send({ type: 'SET_SITE_POPUPS', domain: 'second.example', blocked: true })).ok, false);
  assert.equal((await h.send({ type: 'SET_SITE_POPUPS', domain: 'owned.example', blocked: false })).ok, true);
  assert.ok(writes.length >= 5);
  assert.ok(writes.every(write => !JSON.stringify(write.args).includes('youtube-ads')), 'unchanged registration is never written');
});

test('YouTube pause updates in place, clears exclusions on resume and rolls back failed saves', async () => {
  const h = harness(); await h.ready;
  const writes = [];
  const update = h.api.scripting.updateContentScripts;
  h.api.scripting.updateContentScripts = async scripts => { writes.push(clone(scripts)); return update(scripts); };
  h.api.scripting.unregisterContentScripts = async () => { throw Error('Must update in place'); };
  assert.equal((await h.send({ type: 'SET_SITE_PAUSED', domain: 'youtube.com', paused: true })).ok, true);
  assert.equal((await h.send({ type: 'SET_SITE_PAUSED', domain: 'youtube.com', paused: false })).ok, true);
  assert.deepEqual(writes.at(-1).find(script => script.id === 'youtube-ads').excludeMatches, [], 'empty array explicitly clears native exclusions');
  h.state.faults.save = 1;
  assert.equal((await h.send({ type: 'SET_SITE_PAUSED', domain: 'youtube.com', paused: true })).ok, false);
  assert.ok(!h.state.scripts.find(script => script.id === 'youtube-ads').excludeMatches?.length);
  h.state.faults.scripts = 1;
  assert.equal((await h.send({ type: 'SET_SITE_PAUSED', domain: 'youtube.com', paused: true })).ok, false);
  assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
});

test('startup replaces root-level script registrations while preserving saved settings and userscript data', async () => {
  const h = harness();
  await h.ready;
  assert.equal((await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'ads.example.test' })).ok, true);
  assert.equal((await h.send({ type: 'SET_SITE_POPUPS', domain: 'media.example.test', blocked: true })).ok, true);
  const saved = await h.send({ type: 'US_SAVE', source: '// ==UserScript==\n// @name Kept during relocation\n// @match https://example.test/*\n// @grant GM.getValue\n// ==/UserScript==\nvoid 0;' });
  assert.equal(saved.ok, true);
  h.state.storage.userscriptManager.scripts[0].values = { kept: 'owned fixture' };
  const before = clone({ storage: h.state.storage, scripts: h.state.scripts, enabled: h.state.enabled, dynamic: h.state.dynamic });
  h.state.scripts = h.state.scripts.map(script => ({ ...script, js: script.js.map(file => path.posix.basename(file)) }));
  h.state.fullUrlScripts = true;
  await h.listeners.startup();
  assert.deepEqual(h.state.scripts, before.scripts, 'all native paths are replaced, retaining their IDs, scope and timing');
  assert.deepEqual(h.state.storage, before.storage, 'preferences, saved scripts and GM values remain intact');
  assert.deepEqual(h.state.enabled, before.enabled);
  assert.deepEqual(h.state.dynamic, before.dynamic);
});

test('pausing YouTube excludes only the paused YouTube scope from the page filter', async () => {
  const h = harness();
  await h.ready;
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'unrelated.example', paused: true });
  assert.equal('excludeMatches' in h.state.scripts[0], false);
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'https://www.youtube.com/watch?v=x', paused: true });
  assert.deepEqual(h.state.scripts[0].excludeMatches, ['*://*.youtube.com/*']);
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'youtube.com', paused: false });
  assert.equal('excludeMatches' in h.state.scripts[0], false);
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'music.youtube.com', paused: true });
  assert.deepEqual(h.state.scripts[0].excludeMatches, ['*://*.music.youtube.com/*']);
});

test('page filter verification accepts full extension URLs in readback', async () => {
  const h = harness();
  h.state.fullUrlScripts = true;
  await h.ready;
  const result = await h.send({ type: 'GET_STATE' });
  assert.equal(result.ok, true);
  assert.equal(h.state.scripts.length, 2);
});

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };

function popupNavigation(h, tabId = 20, changes = {}, requestChanges = {}) {
  const tab = { id: tabId, openerTabId: 1, url: 'about:blank', status: 'loading', pinned: false, incognito: false, ...changes };
  h.state.tabs[tabId] = tab;
  h.listeners.tabCreated?.(clone(tab));
  const request = { tabId, frameId: 0, type: 'main_frame', requestId: String(tabId), url: 'https://blocked.example/ad', ...requestChanges };
  h.listeners.beforeRequest?.(request);
  const rule = { rulesetId: '_dynamic', ruleId: h.state.dynamic.find(item => item.action.type === 'block')?.id };
  return { tab, request, match: () => h.listeners.ruleMatched?.({ rule, request }),
    fail: () => h.listeners.requestError?.({ ...request, error: 'net::ERR_BLOCKED_BY_CLIENT' }) };
}

for (const order of ['match-first', 'error-first']) test('blocked popup cleanup correlates native events: ' + order, async () => {
  const h = harness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  const popup = popupNavigation(h);
  if (order === 'match-first') { popup.match(); await settle(); popup.fail(); }
  else { popup.fail(); await settle(); popup.match(); }
  await settle();
  assert.deepEqual(h.state.removedTabs, [20]);
  assert.ok(h.state.tabs[1], 'the opener stays open');
  popup.match(); popup.fail(); await settle();
  assert.deepEqual(h.state.removedTabs, [20], 'duplicate events cannot close twice');
  const logs = (await h.send({ type: 'GET_LOG' })).entries;
  assert.equal(logs.filter(item => item.message?.startsWith('Closed a new pop-up')).length, 1);
});

for (const scenario of ['no-opener', 'pinned', 'expired', 'existing-tab', 'loaded-page', 'subresource',
  'next-navigation', 'changed-url', 'changed-pending-url', 'changed-opener', 'missing-match', 'missing-error', 'network-error', 'removed-tab']) {
  test('blocked popup cleanup preserves ' + scenario, async () => {
    const h = harness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
    const popup = popupNavigation(h, 20, scenario === 'no-opener' ? { openerTabId: undefined } : scenario === 'pinned' ? { pinned: true } : {});
    if (scenario === 'expired') h.state.now += 10001;
    if (scenario === 'existing-tab') h.listeners.tabRemoved(20);
    if (scenario === 'loaded-page') h.listeners.response({ ...popup.request, statusCode: 200 });
    if (scenario === 'subresource') { popup.request.type = 'script'; popup.request.frameId = 1; }
    if (scenario === 'next-navigation') h.listeners.beforeRequest({ ...popup.request, requestId: 'new-navigation' });
    if (scenario === 'changed-url') {
      popup.tab.url = 'https://ordinary.example/'; h.listeners.tabUpdated(20, { url: popup.tab.url }, clone(popup.tab));
    }
    if (scenario === 'changed-pending-url') popup.tab.pendingUrl = 'https://ordinary.example/';
    if (scenario === 'changed-opener') popup.tab.openerTabId = 3;
    if (scenario === 'removed-tab') { delete h.state.tabs[20]; h.listeners.tabRemoved(20); }
    if (scenario !== 'missing-match') popup.match();
    if (scenario === 'network-error') h.listeners.requestError({ ...popup.request, error: 'net::ERR_CONNECTION_REFUSED' });
    else if (scenario !== 'missing-error') popup.fail();
    await settle();
    assert.deepEqual(h.state.removedTabs, []);
  });
}

test('blocked popup cleanup verifies static block actions and rejects allow actions', async () => {
  const h = harness({ customBlockedDomains: ['blocked.example'], allowedDomains: ['allowed.example'] }); await h.ready;
  const rules = JSON.parse(fs.readFileSync(path.join(root, 'rules/community.json'), 'utf8'));
  const staticBlock = rules.find(rule => rule.action.type === 'block'), staticAllow = rules.find(rule => rule.action.type === 'allow');
  assert.ok(staticBlock && staticAllow);
  for (const [tabId, rule] of [[20, { rulesetId: 'community_ruleset', ruleId: staticAllow.id }],
    [21, { rulesetId: '_dynamic', ruleId: h.state.dynamic.find(item => item.action.type === 'allow').id }],
    [22, { rulesetId: 'community_ruleset', ruleId: staticBlock.id }]]) {
    const popup = popupNavigation(h, tabId); popup.fail();
    h.listeners.ruleMatched({ rule, request: popup.request }); await settle();
  }
  assert.deepEqual(h.state.removedTabs, [22]);
});

test('blocked popup cleanup preserves a tab repurposed during its final read', async () => {
  const h = harness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  const popup = popupNavigation(h), originalGet = h.api.tabs.get;
  h.api.tabs.get = async id => {
    const tab = await originalGet(id);
    if (id === 20) h.listeners.beforeRequest({ ...popup.request, requestId: 'new-navigation', url: 'https://ordinary.example/' });
    return tab;
  };
  popup.match(); popup.fail(); await settle();
  assert.deepEqual(h.state.removedTabs, []);
});

test('blocked popup cleanup invalidates pending evidence when network rules change', async () => {
  const h = harness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  const popup = popupNavigation(h);
  popup.match(); await settle();
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } });
  popup.fail(); await settle();
  assert.deepEqual(h.state.removedTabs, []);
});

test('blocked popup cleanup supports an initial redirect without closing a loaded document', async () => {
  const h = harness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  const popup = popupNavigation(h);
  h.listeners.response({ ...popup.request, statusCode: 302 });
  popup.request.url = 'https://blocked.example/redirected';
  h.listeners.beforeRequest(popup.request);
  popup.match(); popup.fail(); await settle();
  assert.deepEqual(h.state.removedTabs, [20]);
});

for (const fault of ['tabRead', 'tabRemove', 'ruleFile']) test('blocked popup cleanup fails safely on ' + fault + ' and recovers for later tabs', async () => {
  const h = harness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  h.state.faults[fault] = 1;
  const first = popupNavigation(h);
  if (fault === 'ruleFile') h.listeners.ruleMatched({ rule: { rulesetId: 'community_ruleset', ruleId: 36 }, request: first.request });
  else first.match();
  first.fail(); await settle();
  assert.deepEqual(h.state.removedTabs, []);
  const second = popupNavigation(h, 21); second.match(); second.fail(); await settle();
  assert.deepEqual(h.state.removedTabs, [21]);
  assert.equal((await h.send({ type: 'GET_STATE' })).ok, true);
});

test('blocked popup cleanup bounds candidates and preserves tabs without native rule feedback', async () => {
  const h = harness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  const popups = Array.from({ length: 65 }, (_, index) => popupNavigation(h, 20 + index));
  popups[0].match(); popups[0].fail(); popups[64].match(); popups[64].fail(); await settle();
  assert.deepEqual(h.state.removedTabs, [84]);
  const unsupported = harness({ customBlockedDomains: ['blocked.example'] }, 5000, '2026-10-18T04:00:00Z', {}, { noRuleFeedback: true });
  await unsupported.ready;
  const untouched = popupNavigation(unsupported);
  untouched.match(); untouched.fail(); await settle();
  assert.deepEqual(unsupported.state.removedTabs, []);
  assert.equal((await unsupported.send({ type: 'GET_STATE' })).ok, true);
});

test('page messages cannot authorize blocked popup cleanup', async () => {
  const h = harness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  popupNavigation(h);
  await h.send({ type: 'CLOSE_BLOCKED_TAB', tabId: 20 }, { id: 'test', url: 'https://page.example/', tab: { id: 20 }, frameId: 0 });
  await settle();
  assert.deepEqual(h.state.removedTabs, []);
});

const firefoxHarness = (initial = {}, options = {}) => harness(initial, 5000, '2026-11-05T04:00:00Z', {}, { firefox: true, ...options });
const firefoxAbort = (h, popup) => h.listeners.requestError?.({ ...popup.request, method: 'GET', error: 'NS_ERROR_ABORT' });

test('Firefox closes a confirmed custom-domain block with debugging feedback unavailable', async () => {
  const h = firefoxHarness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  const popup = popupNavigation(h); firefoxAbort(h, popup); await settle();
  assert.deepEqual(h.state.removedTabs, [20]);
  assert.ok(h.state.tabs[1]);
});

test('Firefox confirms the bundled parent-domain main-frame block without visiting it', async () => {
  const h = firefoxHarness(); await h.ready;
  const popup = popupNavigation(h, 20, {}, { url: 'https://s.pemsrv.com/offline-fixture' });
  firefoxAbort(h, popup); await settle();
  assert.deepEqual(h.state.removedTabs, [20]);
});

for (const scenario of ['no-block', 'paused', 'site-exception', 'pinned', 'no-opener', 'loaded', 'new-navigation', 'expired', 'network-error']) {
  test('Firefox preserves aborted popup: ' + scenario, async () => {
    const h = firefoxHarness({ customBlockedDomains: scenario === 'no-block' ? [] : ['blocked.example'],
      enabled: scenario !== 'paused', whitelistedDomains: scenario === 'site-exception' ? ['blocked.example'] : [] }); await h.ready;
    const popup = popupNavigation(h, 20, scenario === 'pinned' ? { pinned: true } : scenario === 'no-opener' ? { openerTabId: undefined } : {});
    if (scenario === 'loaded') h.listeners.response({ ...popup.request, statusCode: 200 });
    if (scenario === 'new-navigation') h.listeners.beforeRequest?.({ ...popup.request, requestId: 'another' });
    if (scenario === 'expired') h.state.now += 10001;
    if (scenario === 'network-error') h.listeners.requestError?.({ ...popup.request, error: 'NS_ERROR_NET_RESET' });
    else firefoxAbort(h, popup);
    await settle(); assert.deepEqual(h.state.removedTabs, []);
  });
}

const fixtureRule = (id, type, priority, condition) => ({ id, priority, action: { type }, condition: { resourceTypes: ['main_frame'], ...condition } });
const fixtureRulesets = rules => Object.fromEntries(ids.map(id => [id, id === 'community_ruleset' ? rules : []]));
for (const [name, condition, url, closes] of [
  ['domain and subdomain', { requestDomains: ['BLOCKED.EXAMPLE'] }, 'https://sub.blocked.example/a', true],
  ['hostname boundary', { requestDomains: ['blocked.example'] }, 'https://notblocked.example/a', false],
  ['excluded destination', { requestDomains: ['example'], excludedRequestDomains: ['blocked.example'] }, 'https://blocked.example/a', false],
  ['domain anchor with path wildcard', { urlFilter: '||blocked.example/a*b^' }, 'https://sub.blocked.example/a12b?q=1', true],
  ['domain anchor cannot match a path', { urlFilter: '||blocked.example^' }, 'https://ordinary.example/blocked.example/', false],
  ['domain anchor cannot match a suffix lookalike', { urlFilter: '||blocked.example^' }, 'https://blocked.example.evil/a', false],
  ['domain anchor with port', { urlFilter: '||blocked.example^' }, 'https://blocked.example:8443/a', true],
  ['literal URL anchor', { urlFilter: '|https://blocked.example/ad|' }, 'https://blocked.example/ad', true],
  ['end anchor rejects suffix', { urlFilter: '|https://blocked.example/ad|' }, 'https://blocked.example/ads', false],
  ['unanchored separator', { urlFilter: '^tracking=1^' }, 'https://blocked.example/?tracking=1&x=2', true],
  ['separator at end', { urlFilter: 'ad^' }, 'https://blocked.example/ad', true],
  ['only the final separator may match URL end', { urlFilter: '/ad^^' }, 'https://blocked.example/ad', false],
  ['two separators with a consumed delimiter', { urlFilter: '/ad^^' }, 'https://blocked.example/ad?', true],
  ['separator excludes underscore', { urlFilter: 'ad^' }, 'https://blocked.example/ad_unit', false],
  ['separator excludes percent', { urlFilter: 'ad^' }, 'https://blocked.example/ad%20', false],
  ['case-insensitive default', { urlFilter: '/AD|' }, 'https://blocked.example/ad', true],
  ['case-sensitive match', { urlFilter: '/AD|', isUrlFilterCaseSensitive: true }, 'https://blocked.example/AD', true],
  ['case-sensitive rejection', { urlFilter: '/AD|', isUrlFilterCaseSensitive: true }, 'https://blocked.example/ad', false],
  ['POST-only rule', { requestMethods: ['post'] }, 'https://blocked.example/ad', false],
  ['excluded GET rule', { excludedRequestMethods: ['get'] }, 'https://blocked.example/ad', false],
  ['omitted resource types', { resourceTypes: undefined, requestDomains: ['blocked.example'] }, 'https://blocked.example/ad', false],
  ['subresource rule', { resourceTypes: ['image'], requestDomains: ['blocked.example'] }, 'https://blocked.example/ad', false],
  ['unknown party condition', { domainType: 'thirdParty', requestDomains: ['blocked.example'] }, 'https://blocked.example/ad', false],
  ['unknown initiator condition', { initiatorDomains: ['source.example'], requestDomains: ['blocked.example'] }, 'https://blocked.example/ad', false],
  ['unknown regex condition', { regexFilter: 'blocked\\.example' }, 'https://blocked.example/ad', false],
  ['future condition', { futureCondition: true, requestDomains: ['blocked.example'] }, 'https://blocked.example/ad', false],
  ['credentials', { requestDomains: ['blocked.example'] }, 'https://user:pass@blocked.example/ad', false],
  ['root dot', { requestDomains: ['blocked.example'] }, 'https://blocked.example./ad', false],
  ['bounded pattern work', { urlFilter: 'a*'.repeat(1000) }, 'https://blocked.example/' + 'a'.repeat(7000), false]
]) test('Firefox rule proof: ' + name, async () => {
  const h = firefoxHarness({}, { rulesets: fixtureRulesets([fixtureRule(1, 'block', 1, condition)]) }); await h.ready;
  const popup = popupNavigation(h, 20, {}, { url });
  firefoxAbort(h, popup); await settle();
  assert.deepEqual(h.state.removedTabs, closes ? [20] : []);
});

for (const [name, type, priority, condition, closes, blockPriority = 1] of [
  ['matching allow wins tie', 'allow', 1, { requestDomains: ['blocked.example'] }, false],
  ['higher allowAllRequests', 'allowAllRequests', 2, { requestDomains: ['blocked.example'] }, false],
  ['unrelated allow', 'allow', 2, { requestDomains: ['ordinary.example'] }, true],
  ['nonmatching URL allow', 'allow', 2, { urlFilter: '||ordinary.example/*' }, true],
  ['possibly matching regex allow', 'allow', 2, { regexFilter: 'blocked\\.example' }, false],
  ['possibly matching party allow', 'allow', 2, { domainType: 'thirdParty' }, false],
  ['possibly matching initiator allow', 'allow', 2, { initiatorDomains: ['source.example'] }, false],
  ['excluded-only resource scope can allow navigation', 'allow', 2, { resourceTypes: undefined, excludedResourceTypes: ['image'] }, false],
  ['future condition on allow', 'allow', 2, { futureCondition: true }, false],
  ['lower-priority unknown allow', 'allow', 1, { regexFilter: 'unknown' }, true, 2],
  ['possible redirect', 'redirect', 2, {}, false],
  ['header modification does not override a block', 'modifyHeaders', 2, {}, true]
]) test('Firefox rule precedence: ' + name, async () => {
  const h = firefoxHarness({}, { rulesets: fixtureRulesets([
    fixtureRule(1, 'block', blockPriority, { requestDomains: ['blocked.example'] }), fixtureRule(2, type, priority, condition)
  ]) }); await h.ready;
  const popup = popupNavigation(h); firefoxAbort(h, popup); await settle();
  assert.deepEqual(h.state.removedTabs, closes ? [20] : []);
});

for (const scenario of ['disabled-rule', 'disabled-ruleset', 'session-allow', 'missing-before-request', 'rules-changed', 'repurposed-during-read']) {
  test('Firefox checks native rule state and asynchronous invalidation: ' + scenario, async () => {
    const h = firefoxHarness({}, { rulesets: fixtureRulesets([fixtureRule(1, 'block', 1, { requestDomains: ['blocked.example'] })]) }); await h.ready;
    if (scenario === 'disabled-rule') h.state.disabledRules = { community_ruleset: [1] };
    if (scenario === 'disabled-ruleset') h.state.enabled = [];
    if (scenario === 'session-allow') h.state.sessionRules = [fixtureRule(2, 'allow', 2, { tabIds: [20] })];
    const before = h.listeners.beforeRequest;
    if (scenario === 'missing-before-request') delete h.listeners.beforeRequest;
    const popup = popupNavigation(h); h.listeners.beforeRequest = before;
    let release;
    if (scenario === 'rules-changed') {
      const get = h.api.declarativeNetRequest.getSessionRules;
      h.api.declarativeNetRequest.getSessionRules = async () => {
        const result = await get(); await new Promise(resolve => { release = resolve; }); return result;
      };
    }
    if (scenario === 'repurposed-during-read') {
      const get = h.api.declarativeNetRequest.getDynamicRules;
      h.api.declarativeNetRequest.getDynamicRules = async () => {
        const result = await get(); before({ ...popup.request, requestId: 'replacement' }); return result;
      };
    }
    firefoxAbort(h, popup);
    if (scenario === 'rules-changed') {
      await settle(); assert.equal(typeof release, 'function');
      assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } })).ok, true);
      release();
    }
    await settle(); assert.deepEqual(h.state.removedTabs, []);
  });
}

for (const fault of ['enabledRead', 'dynamicRead', 'sessionRulesRead', 'disabledRead', 'ruleFile']) {
  test('Firefox preserves the tab when cleanup cannot read ' + fault + ', then recovers', async () => {
    const h = firefoxHarness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
    h.state.faults[fault] = 1;
    const first = popupNavigation(h); firefoxAbort(h, first); await settle();
    assert.deepEqual(h.state.removedTabs, []);
    const second = popupNavigation(h, 21); firefoxAbort(h, second); await settle();
    assert.deepEqual(h.state.removedTabs, [21]);
  });
}

for (const action of ['allow', 'allowAllRequests']) test('Firefox preserves a redirect chain with an earlier ' + action, async () => {
  const h = firefoxHarness({}, { rulesets: fixtureRulesets([
    fixtureRule(1, 'block', 1, { requestDomains: ['blocked.example'] }),
    fixtureRule(2, action, 2, { requestDomains: ['initial.example'], requestMethods: ['post'] })
  ]) }); await h.ready;
  const popup = popupNavigation(h, 20, {}, { url: 'https://initial.example/start', method: 'POST' });
  h.listeners.response({ ...popup.request, statusCode: 303 });
  popup.request.url = 'https://blocked.example/ad'; h.listeners.beforeRequest(popup.request);
  firefoxAbort(h, popup); await settle();
  assert.deepEqual(h.state.removedTabs, []);
});

test('Firefox bounds redirect history while preserving the network block', async () => {
  const h = firefoxHarness({ customBlockedDomains: ['blocked.example'] }); await h.ready;
  const popup = popupNavigation(h);
  for (let i = 0; i < 9; i++) { popup.request.url = 'https://blocked.example/hop-' + i; h.listeners.beforeRequest(popup.request); }
  firefoxAbort(h, popup); await settle(); assert.deepEqual(h.state.removedTabs, []);
  assert.ok(h.state.dynamic.some(rule => rule.action.type === 'block'));
});
const youtubeTab = { id: 'test', url: 'https://www.youtube.com/watch?v=x', tab: { id: 7, incognito: false, url: 'https://www.youtube.com/watch?v=x' } };

test('activity logging excludes private and unknown tabs and discards unclassified legacy activity', async () => {
  const h = harness({}, 5000, undefined, { activityLog: [
    { kind: 'event', message: 'Configuration saved' }, { kind: 'blocked', tabId: 7, host: 'legacy.test' }] });
  await h.ready;
  for (const incognito of [true, undefined]) {
    const tab = { id: 7, incognito, url: 'https://fixture.test/' };
    h.listeners.tabCreated(tab);
    await h.send({ type: 'LOG_EVENT', event: 'youtube-ad-skipped' }, { ...youtubeTab, tab });
    h.listeners.ruleMatched({ rule: { ruleId: 1, rulesetId: 'trackers_ruleset' },
      request: { url: tab.url, type: 'script', tabId: tab.id } });
  }
  await settle();
  assert.deepEqual((await h.send({ type: 'GET_LOG' })).entries.map(entry => entry.message), ['Configuration saved']);
  await h.listeners.installed({ reason: 'update' }); await settle();
  assert.equal(JSON.stringify(h.state.session.activityLog).includes('legacy.test'), false);
});

test('activity log records blocks with layer, server, path and site, but not site-pause allows', async () => {
  const h = harness({ customBlockedDomains: ['custom.example'], whitelistedDomains: ['paused.example'] });
  await h.ready;
  h.listeners.tabCreated({ id: 3, incognito: false });
  const allow = h.state.dynamic.find(rule => rule.action.type !== 'block');
  const block = h.state.dynamic.find(rule => rule.action.type === 'block');
  h.listeners.ruleMatched({ rule: { ruleId: 1005, rulesetId: 'ads_ruleset' },
    request: { url: 'https://political-effort.com/a/b.js?token=secret', type: 'script', tabId: 3, initiator: 'https://uukanshu.cc' } });
  // Firefox reports the page as documentUrl rather than initiator.
  h.listeners.ruleMatched({ rule: { ruleId: block.id, rulesetId: '_dynamic' },
    request: { url: 'https://custom.example/x.png', type: 'image', tabId: 3, documentUrl: 'https://news.example/page' } });
  h.listeners.ruleMatched({ rule: { ruleId: allow.id, rulesetId: '_dynamic' }, request: { url: 'https://paused.example/', type: 'main_frame', tabId: 4 } });
  await settle();
  const { entries } = await h.send({ type: 'GET_LOG' });
  const blocked = entries.filter(entry => entry.kind === 'blocked').map(({ time, ...entry }) => entry);
  assert.deepEqual(blocked, [
    { kind: 'blocked', layer: 'Ads', ruleId: 1005, host: 'political-effort.com', path: '/a/b.js', type: 'script', site: 'uukanshu.cc', tabId: 3 },
    { kind: 'blocked', layer: 'Custom block', ruleId: block.id, host: 'custom.example', path: '/x.png', type: 'image', site: 'news.example', tabId: 3 }
  ]);
  assert.ok(!JSON.stringify(entries).includes('secret'), 'query strings are not stored');
  assert.equal(h.state.session.activityLog.entries.length, entries.length, 'log is saved to session storage');
});

test('activity log distinguishes request filters from domain blocks even when the browser reuses a rule ID', async () => {
  const h = harness({ customBlockedDomains: ['media.example'] });
  await h.ready;
  const request = { url: 'https://media.example/sponsor/banner.png', type: 'image', tabId: 1 };
  const matched = async () => {
    h.listeners.ruleMatched({ rule: { rulesetId: '_dynamic', ruleId: 1 }, request });
    await settle();
  };
  await matched();
  await h.send({ type: 'REMOVE_CUSTOM_DOMAIN', domain: 'media.example' });
  await h.send({ type: 'SAVE_NETWORK_FILTERS', previous: '', text: '||media.example/sponsor/*$image' });
  await matched();
  const entries = (await h.send({ type: 'GET_LOG' })).entries.filter(entry => entry.kind === 'blocked');
  assert.deepEqual(entries.map(entry => entry.layer), ['Custom block', 'Custom request filter']);
});

test('activity log omits allow and header-rule matches from packaged, dynamic and session rules', async () => {
  const h = harness({ popupBlockedDomains: ['video.example'] });
  await h.ready;
  const community = JSON.parse(fs.readFileSync(path.join(root, 'rules/community.json'), 'utf8'));
  const allow = community.find(rule => rule.action.type === 'allow'), block = community.find(rule => rule.action.type === 'block');
  const sandbox = h.state.dynamic.find(rule => rule.action.type === 'modifyHeaders');
  assert.ok(allow && block && sandbox);
  const request = { url: 'https://cdn.example/a.js', type: 'script', tabId: 3, incognito: false, initiator: 'https://news.example' };
  for (const rule of [{ rulesetId: 'community_ruleset', ruleId: allow.id }, { rulesetId: '_dynamic', ruleId: sandbox.id },
    { rulesetId: '_session', ruleId: 950000001 }, { rulesetId: 'community_ruleset', ruleId: block.id }]) h.listeners.ruleMatched({ rule, request });
  await settle();
  const { entries } = await h.send({ type: 'GET_LOG' });
  assert.deepEqual(entries.filter(entry => entry.kind === 'blocked').map(entry => [entry.layer, entry.ruleId]), [['Community lists', block.id]]);
});

test('settings changes and failures are logged as events, and only the newest 1000 entries are kept', async () => {
  const h = harness();
  await h.ready;
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { ads_ruleset: false }, cosmeticFiltering: false } });
  await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'shady.example' });
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'www.news.example', paused: true });
  h.state.faults.dynamic = 1;
  await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'fails.example' });
  await settle();
  let { entries } = await h.send({ type: 'GET_LOG' });
  assert.deepEqual(entries.slice(0, 4).map(entry => entry.message),
    ['Ads layer turned off', 'Cosmetic hiding turned off', 'Custom block added shady.example', 'Paused on news.example']);
  assert.equal(entries[4].kind, 'error');
  assert.match(entries[4].message, /not applied.*Injected dynamic failure/);
  for (let i = 0; i < 1005; i++) {
    h.listeners.ruleMatched({ rule: { ruleId: 1, rulesetId: 'trackers_ruleset' }, request: { url: `https://t.example/${i}.js`, type: 'script', tabId: 1 } });
  }
  await settle();
  entries = (await h.send({ type: 'GET_LOG' })).entries;
  assert.equal(entries.length, 1000);
  assert.equal(entries.at(-1).path, '/1004.js');
  assert.equal(entries[0].path, '/5.js');
});

test('only extension pages read or clear the log; content scripts add only fixed events', async () => {
  const h = harness();
  await h.ready;
  for (const type of ['GET_LOG', 'CLEAR_LOG']) assert.equal((await h.send({ type }, youtubeTab)).ok, false);
  await h.send({ type: 'LOG_EVENT', event: 'youtube-ad-skipped' }, youtubeTab);
  await h.send({ type: 'LOG_EVENT', event: 'free-text', message: 'injected' }, youtubeTab);
  await h.send({ type: 'LOG_EVENT', event: 'toString' }, youtubeTab);
  await h.send({ type: 'LOG_EVENT', event: 'youtube-ad-skipped' }, { ...youtubeTab, id: 'other-extension' });
  await h.send({ type: 'LOG_EVENT', event: 'youtube-ad-skipped' });
  await settle();
  const { entries } = await h.send({ type: 'GET_LOG' });
  assert.deepEqual(entries.map(entry => [entry.message, entry.site]), [['Skipped a YouTube video ad that reached the player', 'www.youtube.com']]);
  assert.deepEqual((await h.send({ type: 'CLEAR_LOG' })).entries, []);
  assert.equal('activityLog' in h.state.session, false);
  assert.deepEqual((await h.send({ type: 'GET_LOG' })).entries, []);
});

test('advanced hiding limits identify the budget without logging supplied messages or page text', async () => {
  const h = harness();
  await h.ready;
  const budgets = ['rules', 'candidates', 'operations', 'characters', 'time', 'injected text', ['time'], undefined];
  for (const budget of budgets) {
    await h.send({ type: 'LOG_EVENT', event: 'procedural-filter-limit', budget, message: 'private text' }, youtubeTab);
  }
  await settle();
  const { entries } = await h.send({ type: 'GET_LOG' });
  assert.equal(entries.length, budgets.length);
  for (const [index, entry] of entries.entries()) {
    const label = index < 5 ? ` (${budgets[index]})` : '';
    assert.ok(entry.message.includes('scan limit' + label + ';'));
    assert.doesNotMatch(entry.message, /injected|private/);
  }
});

const logSender = { id: 'test', url: 'chrome-extension://test/src/ui/log/log.html' };
const checkRules = { type: 'LOG_TAB_RULES', tabId: 1 };
const storeLogHarness = (session = {}) => harness({}, 5000, undefined, session, {
  store: true, rulesets: { ads_ruleset: [
    { id: 1, action: { type: 'block' } }, { id: 2, action: { type: 'allow' } }, { id: 3, action: { type: 'modifyHeaders' } }
  ] }
});

test('store Log checks only a regular active tab from the popup, verifies block actions and never invents URLs', async () => {
  const h = storeLogHarness();
  await h.ready;
  for (const sender of [youtubeTab, logSender, { ...logSender, url:h.api.runtime.getURL('src/ui/popup/popup.html'), userScriptWorldId:'other' }]) {
    assert.equal((await h.send(checkRules, sender)).ok, false);
  }
  for (const change of [{ active:false },{ incognito:true },{ incognito:undefined },{ url:'chrome://extensions/' }]) {
    const original = h.state.tabs[1];
    h.state.tabs[1] = { ...original,...change };
    assert.equal((await h.send(checkRules)).ok, false);
    h.state.tabs[1] = original;
  }
  assert.equal(h.state.ruleChecks.length, 0);
  const match = { rule:{ ruleId:1, rulesetId:'ads_ruleset' }, tabId:1, timeStamp:h.state.now - 10 };
  h.state.matches = [match, { ...match, tabId:2 }, ...[2,3,42].map(ruleId => ({ ...match,rule:{ ...match.rule,ruleId } }))];
  h.state.faults.matches = 1;
  assert.equal((await h.send(checkRules)).ok, false);
  await Promise.all([h.send(checkRules),h.send(checkRules)]);
  const log = await h.send({type:'GET_LOG'});
  assert.ok(h.state.ruleChecks.every(filter => filter.tabId === 1));
  assert.deepEqual(log.entries.filter(row => row.kind === 'blocked'), [
    { kind:'blocked', time:match.timeStamp, ruleId:1, rulesetId:'ads_ruleset', tabId:1, tabSite:'www.example.com', layer:'Ads' }
  ]);
  await settle();
  const restart = storeLogHarness(h.state.session);
  restart.state.matches = h.state.matches;
  await restart.send(checkRules);
  assert.equal((await restart.send({type:'GET_LOG'})).entries.filter(row => row.kind === 'blocked').length,1);
  await restart.send({type:'CLEAR_LOG'});
  const cleared = storeLogHarness(restart.state.session);
  cleared.state.matches = h.state.matches;
  await cleared.send(checkRules);
  assert.deepEqual((await cleared.send({type:'GET_LOG'})).entries,[]);
});

test('store Log skips stale dynamic rule IDs, preserves same-time matches and ignores in-flight results after clear', async () => {
  const h = storeLogHarness();
  await h.ready;
  const oldTime = h.state.now - 100;
  await h.send({type:'ADD_CUSTOM_DOMAIN',domain:'custom.example'});
  h.state.now += 20;
  const match = { rule:{ruleId:1,rulesetId:'_dynamic'},tabId:1,timeStamp:h.state.now-2 };
  h.state.matches = [{...match,timeStamp:oldTime},match,match];
  await h.send(checkRules);
  await h.send(checkRules);
  assert.deepEqual((await h.send({type:'GET_LOG'})).entries.filter(e=>e.kind==='blocked').map(e=>e.layer),['Custom block','Custom block']);
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  h.api.declarativeNetRequest.getMatchedRules = () => { started.resolve(); return pending.promise; };
  const inFlight = h.send(checkRules);
  await started.promise;
  await h.send({type:'CLEAR_LOG'});
  pending.resolve({rulesMatchedInfo:[{...match,timeStamp:h.state.now}]});
  await inFlight;
  assert.deepEqual((await h.send({type:'GET_LOG'})).entries,[]);
});

test('detailed Log is session-only, opt-in, redacted, and never attributes a client failure to an extension', async () => {
  const h = storeLogHarness();
  await h.ready;
  const observe = (changes={}) => h.listeners.requestError({
    tabId:1, url:'https://user:pass@blocked.example/ad.png?secret=1#private', initiator:'https://news.example/path',
    type:'image',error:'net::ERR_BLOCKED_BY_CLIENT',...changes
  });
  const toggle = {type:'SET_LOG_DETAILS',enabled:true};
  assert.equal((await h.send({type:'GET_LOG'})).detailsEnabled,false);
  observe();
  for (const sender of [youtubeTab, { ...logSender,userScriptWorldId:'script' },{ ...logSender,id:'other' }]) {
    assert.equal((await h.send(toggle,sender)).ok,false);
  }
  assert.equal((await h.send({...toggle,enabled:1},logSender)).ok,false);
  h.state.faults.session = 1;
  assert.equal((await h.send(toggle,logSender)).ok,false);
  assert.equal((await h.send(toggle,logSender)).ok,true);
  for(const change of [{tabId:-1},{tabId:2},{incognito:true},{error:'net::ERR_FAILED'},{url:'data:text/plain,private'}]) observe(change);
  observe();
  await settle();
  const restarted = storeLogHarness(h.state.session);
  const {entries,detailsEnabled} = await restarted.send({type:'GET_LOG'});
  assert.equal(detailsEnabled,true);
  assert.equal(entries.length,1);
  const row=entries[0];
  assert.equal(row.kind,'client');
  assert.equal(row.url,'https://blocked.example/ad.png');
  assert.equal(row.site,'news.example');
  assert.equal(row.type,'image');
  assert.equal(row.layer,undefined);
  assert.equal(row.ruleId,undefined);
  assert.doesNotMatch(JSON.stringify(h.state.session),/user:pass|secret|private/);
  assert.equal((await h.send({...toggle,enabled:false},logSender)).ok,true);
  observe();
  await settle();
  assert.equal((await h.send({type:'GET_LOG'})).entries.length,1);
  for (const opts of [{},{firefox:true}]) {
    const other=harness({},5000,undefined,{},opts);
    assert.equal((await other.send(toggle,logSender)).ok,false);
  }
});

test('a client block that wakes the worker waits for restored consent and regular tab classification', async () => {
  const h = storeLogHarness({activityLogDetails:true});
  for (const tabId of [1,2]) h.listeners.requestError({
    tabId, url:'https://blocked.example/image', type:'image', error:'net::ERR_BLOCKED_BY_CLIENT'
  });
  await h.ready;
  await settle();
  const {entries} = await h.send({type:'GET_LOG'});
  assert.deepEqual(entries.map(e=>e.tabId),[1]);
  assert.equal((await h.send({type:'GET_LOG'},{...logSender,userScriptWorldId:'script'})).ok,false);
});

test('the log survives a service-worker restart within the browser session', async () => {
  const first = harness();
  await first.ready;
  await first.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'kept.example' });
  await settle();
  const restarted = harness(first.state.storage, 5000, undefined, first.state.session);
  await restarted.ready;
  assert.deepEqual((await restarted.send({ type: 'GET_LOG' })).entries.map(entry => entry.message), ['Custom block added kept.example']);
});

test('a log storage failure never affects protection changes', async () => {
  const h = harness();
  await h.ready;
  h.state.faults.session = 100;
  const result = await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'still.example' });
  assert.equal(result.ok, true);
  assert.deepEqual(h.state.storage.customBlockedDomains, ['still.example']);
  assert.equal(h.state.dynamic.length, 1);
});

test('per-site pop-up blocking registers the page script only for chosen sites, respecting pauses and the master switch', async () => {
  const h = harness();
  await h.ready;
  const popupScript = () => h.state.scripts.find(script => script.id === 'popup-blocker');
  assert.equal(popupScript(), undefined);
  assert.equal((await h.send({ type: 'SET_SITE_POPUPS', domain: 'https://www.uukanshu.cc/book/1.html', blocked: true })).ok, true);
  await h.send({ type: 'SET_SITE_POPUPS', domain: '127.0.0.1', blocked: true });
  await h.send({ type: 'SET_SITE_POPUPS', domain: 'localhost', blocked: true });
  assert.deepEqual(popupScript().matches, ['*://127.0.0.1/*', '*://localhost/*', '*://*.uukanshu.cc/*']);
  assert.deepEqual([popupScript().js, popupScript().world, popupScript().runAt], [['src/blocking/popups.js'], 'MAIN', 'document_start']);
  // The pop-up blocker does not depend on the ad layer.
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { ads_ruleset: false } } });
  assert.deepEqual(h.state.scripts.map(script => script.id).sort(), ['notification-guard', 'popup-blocker']);
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'm.uukanshu.cc', paused: true });
  assert.deepEqual(popupScript().excludeMatches, ['*://*.m.uukanshu.cc/*']);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } });
  assert.deepEqual(h.state.scripts, []);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: true } });
  assert.ok(popupScript());
  // Turning it off from a subdomain removes the parent entry that covered it.
  await h.send({ type: 'SET_SITE_POPUPS', domain: 'read.uukanshu.cc', blocked: false });
  assert.deepEqual(h.state.storage.popupBlockedDomains, ['127.0.0.1', 'localhost']);
  assert.equal((await h.send({ type: 'SET_SITE_POPUPS', domain: 'x.example', blocked: 'yes' })).ok, false);
  assert.equal((await h.send({ type: 'SET_SITE_POPUPS', domain: 'bad^host', blocked: true })).ok, false);
});

test('cross-origin frames receive the pop-up guard from browser sender metadata', async () => {
  const h = harness({ popupBlockedDomains: ['uukanshu.cc'] });
  await h.ready;
  const frame = { id: 'test', url: 'https://ads.shared.example/frame', frameId: 7, documentId: 'popup-document',
    tab: { id: 9, url: 'https://www.uukanshu.cc/book/1.html' } };
  const result = await h.send({ type: 'GET_COSMETIC_STATE', installPopupGuard: true }, frame);
  assert.deepEqual([result.ok, result.popupGuard], [true, true]);
  assert.deepEqual(h.state.executions, [{
    target: { tabId: 9, documentIds: ['popup-document'] }, files: ['src/blocking/popups.js'], world: 'MAIN', injectImmediately: true
  }]);
  const unidentified = await h.send({ type: 'GET_COSMETIC_STATE', installPopupGuard: true }, { ...frame, documentId: undefined });
  assert.equal(unidentified.popupGuard, undefined);
  await h.send({ type: 'GET_COSMETIC_STATE' }, { ...frame, frameId: 8, tab: { id: 9, url: 'https://other.example/' } });
  assert.equal(h.state.executions.length, 1, 'a frame outside the selected top site is not injected');
});

test('selected-site guard appends a browser sandbox without blocking media and follows site and master pauses', async () => {
  const h = harness(); await h.ready;
  const policy = () => h.state.dynamic.find(rule => rule.action.type === 'modifyHeaders');
  assert.equal(policy(), undefined);
  await h.send({ type: 'SET_SITE_POPUPS', domain: 'player.example', blocked: true });
  await h.send({ type: 'SET_SITE_POPUPS', domain: 'second.example', blocked: true });
  await h.send({ type: 'ADD_ALLOWED_DOMAIN', domain: 'player.example' });
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: Object.fromEntries(ids.map(id => [id, false])) } });
  assert.deepEqual(policy().condition, { requestDomains: ['player.example', 'second.example'], resourceTypes: ['main_frame'] });
  assert.equal(h.state.dynamic.filter(rule => rule.action.type === 'modifyHeaders').length, 1, 'one bounded aggregate rule');
  assert.ok(policy().priority > h.state.dynamic.find(rule => rule.action.type === 'allow').priority);
  const header = policy().action.responseHeaders[0];
  assert.equal(header.header, 'content-security-policy'); assert.equal(header.operation, 'append');
  for (const token of ['allow-scripts','allow-same-origin','allow-forms','allow-presentation','allow-storage-access-by-user-activation']) assert.ok(header.value.split(' ').includes(token));
  assert.ok(!header.value.split(' ').some(token => token.startsWith('allow-top-navigation')));
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'player.example', paused: true });
  assert.deepEqual(policy().condition.excludedRequestDomains, ['player.example']);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } }); assert.equal(policy(), undefined);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: true } }); assert.ok(policy());
  await h.send({ type: 'SET_SITE_POPUPS', domain: 'player.example', blocked: false });
  await h.send({ type: 'SET_SITE_POPUPS', domain: 'second.example', blocked: false }); assert.equal(policy(), undefined);
});

test('strict guard is opt-in, restricts only the selected site scope, and obeys both pauses', async () => {
  const h = harness({ popupBlockedDomains: ['example.test', 'other.test'] }); await h.ready;
  const policies = () => h.state.dynamic.filter(rule => rule.action.type === 'modifyHeaders');
  const fallback = () => h.state.scripts.find(script => script.id === 'strict-guard');
  const strict = 'player.example.test';
  const setStrict = enabled => h.send({ type: 'SET_SITE_STRICT', domain: strict, enabled });
  const tokens = rule => rule.action.responseHeaders[0].value.split(' ');
  assert.deepEqual((await h.send({ type: 'GET_STATE' })).settings.strictGuardDomains, []);
  assert.equal(fallback(), undefined);
  assert.equal(policies().length, 1);
  const standard = tokens(policies()[0]);
  const restricted = ['allow-popups', 'allow-popups-to-escape-sandbox', 'allow-downloads'];
  assert.ok(restricted.every(token => standard.includes(token)));
  assert.equal((await setStrict(true)).ok, true);
  assert.deepEqual(h.state.storage.strictGuardDomains, [strict]);
  assert.deepEqual(fallback().matches, ['*://*.' + strict + '/*']);
  assert.deepEqual([fallback().js, fallback().world, fallback().runAt, fallback().allFrames],
    [['src/blocking/strict-guard.js'], 'ISOLATED', 'document_start', false]);
  assert.equal(policies().length, 2);
  const [ordinary, guarded] = policies();
  assert.deepEqual(ordinary.condition.excludedRequestDomains, [strict]);
  assert.deepEqual(guarded.condition, { requestDomains: [strict], resourceTypes: ['main_frame'] });
  assert.equal(guarded.action.responseHeaders[0].operation, 'append');
  assert.deepEqual(tokens(guarded), standard.filter(token => !restricted.includes(token)));
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'paused.' + strict, paused: true });
  assert.ok(policies().every(rule => rule.condition.excludedRequestDomains.includes('paused.' + strict)));
  assert.deepEqual(fallback().excludeMatches, ['*://*.paused.' + strict + '/*']);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } }); assert.equal(policies().length, 0);
  assert.equal(fallback(), undefined);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: true } }); assert.equal(policies().length, 2);
  assert.ok(fallback());
  assert.equal((await setStrict(false)).ok, true);
  assert.equal(fallback(), undefined);
  assert.deepEqual(h.state.storage.strictGuardDomains, []);
  assert.deepEqual(tokens(policies()[0]), standard);
  assert.ok(h.state.storage.popupBlockedDomains.includes(strict));
});

test('strict frame backup follows the selected top site and targets only the requesting document', async () => {
  const h = harness({ popupBlockedDomains: ['video.test', 'other.test'], strictGuardDomains: ['video.test'],
    whitelistedDomains: ['paused.video.test'] });
  await h.ready;
  const ask = (site, frameId = 5, documentId = 'frame') =>
    h.send({ type: 'GET_COSMETIC_STATE', installPopupGuard: true }, {
      id: 'test', url: 'https://embed.test/info', frameId, documentId, tab: { id: 9, url: 'https://' + site + '/' }
    });
  assert.equal((await ask('www.video.test')).popupGuard, true);
  const strict = () => h.state.executions.filter(call => call.files.includes('src/blocking/strict-guard.js'));
  assert.deepEqual(strict(), [{ target: { tabId: 9, documentIds: ['frame'] }, files: ['src/blocking/strict-guard.js'], world: 'ISOLATED', injectImmediately: true }]);
  await ask('paused.video.test');
  await ask('other.test');
  await ask('video.test', 0);
  await ask('video.test', 5, '');
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } });
  await ask('video.test');
  assert.equal(strict().length, 1, 'no duplicate top injection, guessed document, paused or standard-site injection');
});

test('Firefox guard rules and script registrations cover both DNS spellings and respect paused children', async () => {
  const parent = 'video.example', strict = 'live.video.example', paused = 'help.live.video.example';
  const h = firefoxHarness({ popupBlockedDomains: [parent, strict, '127.0.0.1', 'localhost'],
    strictGuardDomains: [strict, 'localhost'], whitelistedDomains: [paused] });
  await h.ready;
  const guards = h.state.dynamic.filter(rule => rule.action.type === 'modifyHeaders');
  assert.equal(guards.length, 2);
  const [standard, restricted] = guards.map(rule => rule.condition);
  for (const suffix of ['', '.']) {
    assert.ok(standard.requestDomains.includes(parent + suffix));
    assert.ok(standard.excludedRequestDomains.includes(strict + suffix));
    assert.ok(restricted.requestDomains.includes(strict + suffix));
    assert.ok(restricted.requestDomains.includes('localhost' + suffix));
    for (const guard of guards) assert.ok(guard.condition?.excludedRequestDomains.includes(paused + suffix));
    assert.ok(h.state.dynamic.find(rule => rule.action.type === 'allowAllRequests').condition.requestDomains.includes(paused + suffix));
    assert.ok(h.state.dynamic.find(rule => rule.action.type === 'allow').condition.initiatorDomains.includes(paused + suffix));
    const script = h.state.scripts.find(script => script.id === 'popup-blocker');
    const fallback = h.state.scripts.find(script => script.id === 'strict-guard');
    assert.ok(fallback.matches.includes('*://*.' + strict + suffix + '/*'));
    assert.ok(fallback.excludeMatches.includes('*://*.' + paused + suffix + '/*'));
    assert.ok(script.matches.includes('*://*.' + parent + suffix + '/*'));
    assert.ok(script.matches.includes('*://localhost' + suffix + '/*'));
    assert.ok(script.excludeMatches.includes('*://*.' + paused + suffix + '/*'));
  }
  assert.ok(standard.requestDomains.includes('127.0.0.1'));
  assert.ok(!standard.requestDomains.includes('127.0.0.1.'));
  assert.deepEqual(h.state.storage.strictGuardDomains, [strict, 'localhost']);
});

test('strict guard removal at the rule limit keeps parent protection without a redundant standard rule', async () => {
  const parent = 'guard.example', child = 'nested.video.guard.example';
  const h = harness({ strictGuardDomains: [parent, child], popupBlockedDomains: [parent, child],
    customBlockedDomains: Array.from({ length: 4999 }, (_, i) => 'block' + i + '.example') }, 5000);
  await h.ready;
  assert.equal(h.state.dynamic.length, 5000);
  const result = await h.send({ type: 'REMOVE_STRICT_SITE', domain: child });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(h.state.storage.strictGuardDomains, [parent]);
  assert.deepEqual(h.state.storage.popupBlockedDomains, [parent, child]);
  assert.equal(h.state.dynamic.length, 5000);
  const policy = h.state.dynamic.find(rule => rule.action.type === 'modifyHeaders');
  assert.deepEqual(policy.condition.requestDomains, [parent]);
  assert.ok(!policy.action.responseHeaders[0].value.includes('allow-popups'));
  const unrelated = await h.send({ type: 'SET_SITE_POPUPS', domain: 'otherguard.example', blocked: true });
  assert.equal(unrelated.ok, false, 'a separate standard site really does need another rule');
  assert.equal((await h.send({ type: 'REMOVE_POPUP_SITE', domain: parent })).ok, true);
  const restored = h.state.dynamic.find(rule => rule.action.type === 'modifyHeaders');
  assert.deepEqual(restored.condition.requestDomains, [child]);
  assert.ok(restored.action.responseHeaders[0].value.includes('allow-popups'));
});

test('strict guard logs and backup previews distinguish saved entries, paused sites and inherited protection', async () => {
  const parent = 'guard.example', child = 'child.guard.example';
  const h = harness({ whitelistedDomains: [parent] }); await h.ready;
  const events = async () => (await h.send({ type: 'GET_LOG' })).entries.map(entry => entry.message);
  assert.equal((await h.send({ type: 'SET_SITE_STRICT', domain: child, enabled: true })).ok, true);
  const paused = await events();
  for (const layer of ['Strict mode', 'Pop-up blocking']) {
    assert.ok(paused.some(message => message.startsWith(layer) && message.includes(child) && /paused on guard\.example/i.test(message)));
    assert.ok(!paused.includes(layer + ' turned on for ' + child));
  }
  assert.deepEqual(h.state.storage.whitelistedDomains, [parent]);
  await h.send({ type: 'SET_SITE_PAUSED', domain: parent, paused: false });
  await h.send({ type: 'SET_SITE_STRICT', domain: parent, enabled: true });
  const file = JSON.parse(await backupExport(h));
  file.data.settings.strictGuardDomains = [parent];
  const preview = await backupPreview(h, JSON.stringify(file));
  assert.equal(preview.changes.length, 1);
  assert.match(preview.changes[0], /Strict mode.*child\.guard\.example.*covered by guard\.example/i);
  await h.send({ type: 'REMOVE_STRICT_SITE', domain: child });
  assert.ok((await events()).includes(preview.changes[0]));
  assert.ok(!(await events()).includes('Strict mode turned off for ' + child));
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } });
  await h.send({ type: 'SET_SITE_STRICT', domain: 'later.example', enabled: true });
  assert.ok((await events()).some(message => /Strict mode.*later\.example.*protection paused/i.test(message)));
});

test('strict guard ignores a saved selection whose base entry a previous version removed', async () => {
  const h = harness({ popupBlockedDomains: ['kept.example'], strictGuardDomains: ['kept.example', 'removed.example'] });
  const response = await h.send({ type: 'GET_STATE' });
  assert.equal(response.ok, true, response.error);
  assert.deepEqual(response.settings.strictGuardDomains, ['kept.example']);
  assert.deepEqual(h.state.dynamic.find(rule => rule.action.type === 'modifyHeaders').condition.requestDomains, ['kept.example']);
});

test('strict guard removal respects covering parents, exact list entries and older settings writers', async () => {
  const h = harness(); await h.ready;
  const parent = 'guard.example', child = 'child.guard.example', other = 'other.example';
  for (const domain of [parent, child, other]) assert.equal((await h.send({ type: 'SET_SITE_STRICT', domain, enabled: true })).ok, true);
  await h.send({ type: 'REMOVE_STRICT_SITE', domain: child });
  assert.deepEqual(h.state.storage.strictGuardDomains, [parent, other]);
  await h.send({ type: 'SET_SITE_STRICT', domain: child, enabled: false });
  assert.deepEqual(h.state.storage.strictGuardDomains, [other]);
  await h.send({ type: 'SET_SITE_STRICT', domain: child, enabled: true });
  await h.send({ type: 'REMOVE_POPUP_SITE', domain: child });
  assert.deepEqual(h.state.storage.strictGuardDomains, [other]);
  await h.send({ type: 'SET_SITE_POPUPS', domain: 'sub.' + other, blocked: false });
  assert.deepEqual(h.state.storage.strictGuardDomains, []);
  await h.send({ type: 'SET_SITE_STRICT', domain: other, enabled: true });
  await h.send({ type: 'UPDATE_SETTINGS', patch: { popupBlockedDomains: [parent] } });
  assert.deepEqual(h.state.storage.strictGuardDomains, []);
  assert.equal((await h.send({ type: 'SET_SITE_STRICT', domain: child, enabled: 'true' })).ok, false);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { strictGuardDomains: [other] } })).ok, false);
  const website = { id: 'test', url: 'https://guard.example/', tab: { id: 7 } };
  assert.equal((await h.send({ type: 'SET_SITE_STRICT', domain: parent, enabled: true }, website)).ok, false);
  h.state.faults.ignoreDynamic = 1;
  assert.equal((await h.send({ type: 'SET_SITE_STRICT', domain: parent, enabled: true })).ok, false);
  assert.deepEqual(h.state.storage.strictGuardDomains, []);
  assert.ok(h.state.dynamic.some(rule => rule.action.responseHeaders?.[0].value.includes('allow-downloads')));
});

for (const fault of ['dynamic', 'ignoreDynamic', 'scripts', 'save']) test('page guard ' + fault + ' failure cannot report a partially enabled guard', async () => {
  const h = harness(); await h.ready;
  h.state.faults[fault] = 1;
  const result = await h.send({ type: 'SET_SITE_POPUPS', domain: 'player.example', blocked: true });
  assert.equal(result.ok, false);
  assert.deepEqual(h.state.storage.popupBlockedDomains, []);
  assert.ok(!h.state.dynamic.some(rule => rule.action.type === 'modifyHeaders'));
  assert.ok(!h.state.scripts.some(script => script.id === 'popup-blocker'));
  assert.equal((await h.send({ type: 'SET_SITE_POPUPS', domain: 'player.example', blocked: true })).ok, true);
  assert.ok(h.state.dynamic.some(rule => rule.action.type === 'modifyHeaders'));
  assert.ok(h.state.scripts.some(script => script.id === 'popup-blocker'));
});

test('page-originated pop-up events cannot forge activity-log entries', async () => {
  const h = harness({ popupBlockedDomains: ['uukanshu.cc'] });
  await h.ready;
  const tab = url => ({ id: 'test', url, tab: { id: 9, url } });
  await h.send({ type: 'LOG_EVENT', event: 'popup-blocked', host: 'spoof.example' }, tab('https://www.uukanshu.cc/book/1.html'));
  await h.send({ type: 'SET_SITE_POPUPS', domain: 'shady.example', blocked: true });
  await settle();
  const { entries } = await h.send({ type: 'GET_LOG' });
  assert.deepEqual(entries.map(entry => entry.message), ['Pop-up blocking turned on for shady.example']);
});

test('community site hiding rules follow the frame host, its parents and exceptions, and the layer switches', async () => {
  const h = harness();
  await h.ready;
  const frame = url => ({ id: 'test', url, tab: { id: 1, url } });
  const state = async url => (await h.send({ type: 'GET_COSMETIC_STATE' }, frame(url))).siteSelectors;
  assert.deepEqual((await state('https://www.example.com/a')).sort(), ['#banner', '.ad-box']);
  assert.deepEqual(await state('https://shop.example.com/'), ['#banner'], 'an exception on a subdomain removes that selector');
  assert.deepEqual(await state('https://news.example/'), ['.promo']);
  assert.deepEqual(await state('https://example.org/'), []);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: false } } });
  assert.deepEqual(await state('https://www.example.com/a'), []);
  assert.equal(h.state.enabled.includes('community_ruleset'), false);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: true }, cosmeticFiltering: false } });
  assert.deepEqual(await state('https://www.example.com/a'), [], 'cosmetic switch also governs list hiding rules');
  assert.ok(h.state.enabled.includes('community_ruleset'));
});

test('an unreadable site hiding file disables only list hiding rules, and a later request retries', async () => {
  const h = harness();
  // Startup reads the file for the generic stylesheet exclusions; the frame reads it next.
  h.state.faults.cosmetic = 2;
  await h.ready;
  assert.equal(h.state.storage.protectionError, null, 'the other protections still verify');
  const frame = { id: 'test', url: 'https://www.example.com/', tab: { id: 1, url: 'https://www.example.com/' } };
  const failed = await h.send({ type: 'GET_COSMETIC_STATE' }, frame);
  assert.deepEqual([failed.ok, failed.enabled, failed.siteSelectors], [true, true, []]);
  assert.equal((await h.send({ type: 'GET_COSMETIC_STATE' }, frame)).siteSelectors.length, 2);
});

test('always-allowed domains become allow rules that outrank list blocks but not reported threats or custom blocks', async () => {
  const h = harness();
  await h.ready;
  assert.equal((await h.send({ type: 'ADD_ALLOWED_DOMAIN', domain: 'https://translate.googleapis.com/translate_a/element.js' })).ok, true);
  const allow = h.state.dynamic.find(rule => rule.action.type === 'allow');
  assert.deepEqual(allow.condition.requestDomains, ['translate.googleapis.com']);
  assert.equal(allow.condition.resourceTypes.length, 12);
  // Above every list rule (1-3, including community $important), below reported threats (5) and custom blocks (50).
  assert.equal(allow.priority, 4);
  const threatPriority = JSON.parse(fs.readFileSync(path.join(root, 'rules/threats.json'), 'utf8'))[0].priority;
  assert.ok(allow.priority < threatPriority);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: false } });
  assert.deepEqual(h.state.dynamic, []);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { enabled: true } });
  assert.equal(h.state.dynamic.length, 1);
  await h.send({ type: 'REMOVE_ALLOWED_DOMAIN', domain: 'translate.googleapis.com' });
  assert.deepEqual(h.state.dynamic, []);
  await settle();
  const { entries, allowedDomains } = await h.send({ type: 'GET_LOG' });
  assert.deepEqual(allowedDomains, []);
  assert.deepEqual(entries.map(entry => entry.message).filter(message => /allowed/.test(message)),
    ['Always allowed translate.googleapis.com', 'No longer always allowed translate.googleapis.com']);
});

test('the same domain cannot be both custom-blocked and always allowed', async () => {
  const h = harness();
  await h.ready;
  await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'both.example' });
  const rejected = await h.send({ type: 'ADD_ALLOWED_DOMAIN', domain: 'both.example' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /both\.example is in both/);
  assert.match((await h.send({ type: 'ADD_ALLOWED_DOMAIN', domain: 'www.both.example' })).error, /covered by the custom block on both\.example/);
  assert.deepEqual(h.state.storage.allowedDomains ?? [], []);
  await h.send({ type: 'ADD_ALLOWED_DOMAIN', domain: 'other.example' });
  assert.equal((await h.send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'other.example' })).ok, false);
  assert.deepEqual(h.state.storage.customBlockedDomains, ['both.example']);
  assert.deepEqual((await h.send({ type: 'GET_LOG' })).allowedDomains, ['other.example']);
  assert.equal((await h.send({ type: 'ADD_ALLOWED_DOMAIN', domain: 'bad^host' })).ok, false);
});

test('block and allow decisions preserve the flagged www server through save, reload and removal', async () => {
  for (const [add, remove, list, action] of [
    ['ADD_CUSTOM_DOMAIN', 'REMOVE_CUSTOM_DOMAIN', 'customBlockedDomains', 'block'],
    ['ADD_ALLOWED_DOMAIN', 'REMOVE_ALLOWED_DOMAIN', 'allowedDomains', 'allow']
  ]) {
    const h = harness({ [list]: ['legacy.example'] });
    await h.ready;
    loaded(h, 'https://www.scope.example/ads/banner.js');
    await settle();
    const [flag] = (await h.send({ type: 'GET_FLAGS' })).flags;
    assert.equal(flag.site, 'www.scope.example');
    assert.equal((await h.send({ type: add, domain: flag.site })).ok, true);
    assert.equal((await h.send({ type: 'FLAG_ACTION', site: flag.site, action: 'remove' })).ok, true);
    const restarted = harness(h.state.storage);
    const state = await restarted.send({ type: 'GET_STATE' });
    assert.deepEqual(state.settings[list], ['legacy.example', 'www.scope.example']);
    assert.deepEqual(restarted.state.dynamic.filter(rule => rule.action.type === action).flatMap(rule => rule.condition.requestDomains),
      ['legacy.example', 'www.scope.example']);
    await restarted.send({ type: remove, domain: 'https://WWW.Scope.Example./path' });
    assert.deepEqual(restarted.state.storage[list], ['legacy.example']);
  }
});

test('lists-page removals are exact, unlike Resume which also removes covering parents', async () => {
  const h = harness({ whitelistedDomains: ['example.com', 'shop.example.com', 'other.example'],
    popupBlockedDomains: ['uukanshu.cc', 'm.uukanshu.cc'] });
  await h.ready;
  await h.send({ type: 'REMOVE_PAUSED_SITE', domain: 'shop.example.com' });
  assert.deepEqual(h.state.storage.whitelistedDomains, ['example.com', 'other.example']);
  await h.send({ type: 'REMOVE_POPUP_SITE', domain: 'm.uukanshu.cc' });
  assert.deepEqual(h.state.storage.popupBlockedDomains, ['uukanshu.cc']);
  // The popup's Resume on a subdomain still removes the parent that covers it.
  await h.send({ type: 'SET_SITE_PAUSED', domain: 'news.example.com', paused: false });
  assert.deepEqual(h.state.storage.whitelistedDomains, ['other.example']);
  assert.equal((await h.send({ type: 'REMOVE_POPUP_SITE', domain: 'bad^host' })).ok, false);
  assert.equal((await h.send({ type: 'REMOVE_PAUSED_SITE', domain: 'x.example' }, youtubeTab)).ok, false, 'only extension pages may edit lists');
});

test('allowing a domain covered by a custom-blocked parent is refused, but allowing a parent of a blocked child is fine', async () => {
  const h = harness({ customBlockedDomains: ['blocked-parent.example', 'ads.allowed-parent.example'] });
  await h.ready;
  const covered = await h.send({ type: 'ADD_ALLOWED_DOMAIN', domain: 'cdn.blocked-parent.example' });
  assert.equal(covered.ok, false);
  assert.match(covered.error, /covered by the custom block on blocked-parent\.example/);
  assert.equal((await h.send({ type: 'ADD_ALLOWED_DOMAIN', domain: 'allowed-parent.example' })).ok, true);
  // Reported threats (5) still outrank the allow list (4).
  const threatPriority = JSON.parse(fs.readFileSync(path.join(root, 'rules/threats.json'), 'utf8'))[0].priority;
  const community = JSON.parse(fs.readFileSync(path.join(root, 'rules/community.json'), 'utf8'));
  assert.ok(Math.max(...community.map(rule => rule.priority)) < 4 && threatPriority === 5);
});

test('the activity log stays readable when settings cannot be loaded', async () => {
  const h = harness();
  await h.ready;
  h.state.storage.allowedDomains = ['same.example'];
  h.state.storage.customBlockedDomains = ['same.example'];
  const response = await h.send({ type: 'GET_LOG' });
  assert.equal(response.ok, true);
  assert.deepEqual(response.allowedDomains, []);
});

const AD_SCRIPT = 'https://political-effort.com/bjXWV.s/dRGOlb0/YtWndQi/YlWI5xubZoXDIJ/PeWm/9LuSZ/U_lykUPzT/Ul3CMQDhYHyMMoT/AZtpNHTvcrwkNPjVIXxKMnQN';
const loaded = (h, url, { type = 'script', page = 'https://www.uukanshu.cc/book/1.html', tabId = 4, firefox = false } = {}) => {
  h.state.tabs[tabId] ??= { id: tabId, url: page, incognito: false };
  h.listeners.response(firefox ? { url, type, tabId, documentUrl: page, incognito: h.state.tabs[tabId].incognito } : { url, type, tabId, initiator: new URL(page).origin });
};
const flagsOf = async h => Object.fromEntries((await h.send({ type: 'GET_FLAGS' })).flags.map(flag => [flag.site, flag]));

test('suspected ads that loaded are flagged per site with reasons, pages and samples, and logged once', async () => {
  const h = harness();
  await h.ready;
  loaded(h, AD_SCRIPT);
  loaded(h, 'https://www.political-effort.com/acWdZ-y.Pf2gQh9iM_Tkcl5mMnj-QpzqMrTsQ_zuNvTwQx2-NzzAUBzCM_DEMFxGNHy-ZJpKcL2M1_1ObPH', { tabId: 5, page: 'https://m.xsw.tw/1/', firefox: true });
  loaded(h, 'https://imp9.pubadx.one/ad', { type: 'image' });
  await settle();
  const flags = await flagsOf(h);
  assert.deepEqual(Object.keys(flags).sort(), ['imp9.pubadx.one', 'political-effort.com', 'www.political-effort.com']);
  const flag = flags['political-effort.com'];
  assert.deepEqual([flag.status, flag.count, flag.hosts, flag.pages, flag.reasons.sort()],
    ['new', 1, ['political-effort.com'], ['www.uukanshu.cc'], ['obfuscated', 'throwaway-domain']]);
  assert.deepEqual(flags['www.political-effort.com'].pages, ['m.xsw.tw']);
  assert.ok(flag.samples[0].startsWith('political-effort.com/bjXWV.s/') && !flag.samples.some(sample => sample.includes('?')));
  assert.deepEqual(flags['imp9.pubadx.one'].reasons, ['ad-path']);
  const events = (await h.send({ type: 'GET_LOG' })).entries.filter(entry => /^Flagged /.test(entry.message));
  assert.deepEqual(events.map(entry => entry.message.split(':')[0]).sort(),
    ['Flagged imp9.pubadx.one for review', 'Flagged political-effort.com for review', 'Flagged www.political-effort.com for review']);
  assert.equal(Object.keys(h.state.storage.adFlags).length, 3, 'flags are kept in local storage');
  const restarted = harness(h.state.storage);
  await restarted.ready;
  assert.equal((await flagsOf(restarted))['political-effort.com'].count, 1, 'flags survive a restart');
});

test('ordinary, first-party, browser-internal, paused, allowed and switched-off requests are not flagged', async () => {
  const h = harness({ whitelistedDomains: ['paused.example'], allowedDomains: ['political-effort.com'] });
  await h.ready;
  loaded(h, 'https://cdnjs.cloudflare.com/ajax/libs/jquery/3.7.1/jquery.min.js');
  loaded(h, 'https://uukanshu.cc/ads/banner.png', { type: 'image' });
  loaded(h, 'https://ads.example.net/ads/x.js', { tabId: -1 });
  h.listeners.response({ url: 'https://ads.example.net/ads/x.js', type: 'script', tabId: 2, initiator: 'chrome-extension://test' });
  loaded(h, 'https://ads.example.net/ads/x.js', { page: 'https://www.paused.example/' });
  loaded(h, AD_SCRIPT);
  await settle();
  assert.deepEqual((await h.send({ type: 'GET_FLAGS' })).flags, []);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { flagSuspects: false } });
  h.listeners.storageChanged({ flagSuspects: {} }, 'local');
  loaded(h, 'https://ads.example.net/ads/x.js');
  await settle();
  assert.deepEqual((await h.send({ type: 'GET_FLAGS' })).flags, []);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { flagSuspects: true } });
  h.listeners.storageChanged({ flagSuspects: {} }, 'local');
  loaded(h, 'https://ads.example.net/ads/x.js');
  await settle();
  assert.equal((await h.send({ type: 'GET_FLAGS' })).flags.length, 1, 'turning flagging back on resumes it');
  assert.ok((await h.send({ type: 'GET_LOG' })).entries.some(entry => entry.message === 'Flagging suspected ads turned off'));
});

test('cross-origin request flags respect the top tab and frame pauses and identify the visited page', async () => {
  const h = harness({ whitelistedDomains: ['paused.example'] });
  await h.ready;
  for (const firefox of [false, true]) {
    const tabId = firefox ? 8 : 7;
    h.state.tabs[tabId] = { id: tabId, incognito: false, url: 'https://news.paused.example./' };
    const request = (page, url = 'https://cdn.example/ads/creative.js') => loaded(h, url, { page, tabId, firefox });
    request('https://player.example/');
    await settle();
    assert.deepEqual(await flagsOf(h), {});
    h.state.tabs[tabId].url = 'https://news.example/';
    request('https://player.paused.example/');
    request('https://player.example/', 'https://news.example/ads/first-party.js');
    await settle();
    assert.deepEqual(await flagsOf(h), {});
    request('https://player.example/');
    await settle();
    assert.deepEqual((await flagsOf(h))['cdn.example'].pages, ['news.example']);
    await h.send({ type: 'FLAG_ACTION', action: 'clear' });
  }
  const events = (await h.send({ type: 'GET_LOG' })).entries.filter(entry => entry.message?.startsWith('Flagged '));
  assert.deepEqual(events.map(entry => entry.site), ['news.example', 'news.example']);
});

test('flag decisions: ignore stops counting, unignore resumes, remove and clear delete, and only extension pages may act', async () => {
  const h = harness();
  await h.ready;
  loaded(h, AD_SCRIPT);
  await settle();
  const youtube = youtubeTab;
  for (const message of [{ type: 'GET_FLAGS' }, { type: 'FLAG_ACTION', site: 'political-effort.com', action: 'remove' }]) {
    assert.equal((await h.send(message, youtube)).ok, false);
  }
  assert.equal((await h.send({ type: 'FLAG_ACTION', site: 'political-effort.com', action: 'ignore' })).ok, true);
  loaded(h, AD_SCRIPT);
  await settle();
  assert.deepEqual([(await flagsOf(h))['political-effort.com'].status, (await flagsOf(h))['political-effort.com'].count], ['ignored', 1]);
  await h.send({ type: 'FLAG_ACTION', site: 'political-effort.com', action: 'unignore' });
  loaded(h, AD_SCRIPT);
  await settle();
  assert.equal((await flagsOf(h))['political-effort.com'].count, 2);
  assert.equal((await h.send({ type: 'FLAG_ACTION', site: 'missing.example', action: 'remove' })).ok, false);
  assert.equal((await h.send({ type: 'FLAG_ACTION', site: 'political-effort.com', action: 'explode' })).ok, false);
  await h.send({ type: 'FLAG_ACTION', site: 'political-effort.com', action: 'remove' });
  assert.deepEqual((await h.send({ type: 'GET_FLAGS' })).flags, []);
  loaded(h, 'https://imp9.pubadx.one/ad', { type: 'image' });
  await settle();
  await h.send({ type: 'FLAG_ACTION', action: 'clear' });
  assert.deepEqual(h.state.storage.adFlags, {});
});

test('page signals accept only fixed reasons and third-party http(s) addresses from content scripts', async () => {
  const h = harness();
  await h.ready;
  const page = { id: 'test', url: 'https://www.uukanshu.cc/book/1.html', tab: { id: 6, incognito: false, url: 'https://www.uukanshu.cc/book/1.html' } };
  await h.send({ type: 'FLAG_CANDIDATES', items: [
    { url: 'https://acceptable.a-ads.com/2453155/', reason: 'ad-size-frame' },
    { url: 'https://img.uukanshu.cc/side.html', reason: 'ad-size-frame' },
    { url: 'javascript:alert(1)', reason: 'ad-label' },
    { url: 'https://spoof.example/x', reason: 'obfuscated' },
    { url: 'https://label.example/x', reason: 'ad-label' }
  ] }, page);
  await h.send({ type: 'FLAG_CANDIDATES', items: [{ url: 'https://extension-page.example/', reason: 'ad-label' }] });
  await settle();
  const flags = await flagsOf(h);
  assert.deepEqual(Object.keys(flags).sort(), ['acceptable.a-ads.com', 'img.uukanshu.cc', 'label.example']);
  assert.deepEqual(flags['acceptable.a-ads.com'].reasons, ['ad-size-frame']);
});

test('flag candidates cannot use inherited keys or evict ignored decisions', async () => {
  const page = { id: 'test', url: 'https://page.test/', tab: { id: 6, incognito: false, url: 'https://page.test/' } };
  const adFlags = Object.fromEntries(Array.from({ length: 500 }, (_, i) => {
    const site = 'site' + i + '.test';
    return [site, { site, status: 'ignored', lastSeen: i }];
  }));
  const report = async (h, host) => {
    await h.send({ type: 'FLAG_CANDIDATES', items: [{ url: 'http://' + host + '/', reason: 'ad-label' }] }, page);
    await settle();
  };
  const h = harness({ adFlags }); await h.ready;
  await report(h, 'extra.test');
  assert.deepEqual(await flagsOf(h), adFlags);
  await h.send({ type: 'FLAG_ACTION', action: 'unignore', site: 'site499.test' });
  await report(h, 'extra.test');
  const flags = await flagsOf(h);
  assert.equal(flags['site0.test'].status, 'ignored');
  assert.equal(flags['extra.test'].status, 'new');
  assert.ok(!flags['site499.test']);
  const empty = harness(); await empty.ready;
  for (const host of ['__proto__', 'constructor']) await report(empty, host);
  assert.deepEqual(await flagsOf(empty), {});
});

test('private and unknown tabs leave no persisted flag or flag log through either producer', async () => {
  const h = harness(); await h.ready;
  for (const incognito of [true, undefined]) {
    const tab = { id: 4, incognito, url: 'https://private.example/' };
    h.state.tabs[4] = tab;
    for (const firefox of [true, false]) loaded(h, AD_SCRIPT, { firefox, page: tab.url });
    await h.send({ type: 'FLAG_CANDIDATES', items: [{ reason: 'ad-label', url: 'https://ads.example/ads/' }] }, { id: 'test', url: tab.url, tab });
    await settle();
  }
  delete h.state.tabs[4];
  h.listeners.response({ type: 'script', tabId: 4, url: AD_SCRIPT, initiator: 'https://private.example/' });
  await settle();
  assert.deepEqual(await flagsOf(h), {});
  assert.equal(h.state.storage.adFlags, undefined);
  assert.ok(!(await h.send({ type: 'GET_LOG' })).entries.some(entry => /^Flagged /.test(entry.message)));
});

test('the flag store keeps the 500 most recently seen sites', async () => {
  const h = harness();
  await h.ready;
  for (let i = 0; i < 501; i++) {
    h.state.now += 1000;
    loaded(h, `https://ads${i}.example${i}.net/ads/x.js`);
    await settle();
  }
  const flags = (await h.send({ type: 'GET_FLAGS' })).flags;
  assert.equal(flags.length, 500);
  assert.ok(!flags.some(flag => flag.site === 'ads0.example0.net') && flags.some(flag => flag.site === 'ads500.example500.net'));
});

test('a failed read of saved flags is reported and retried, never saved over as empty', async () => {
  const h = harness({ adFlags: { 'kept.example': { site: 'kept.example', status: 'new', hosts: ['kept.example'], reasons: ['ad-path'],
    pages: ['uukanshu.cc'], samples: [], count: 3, firstSeen: 1, lastSeen: 1 } } });
  await h.ready;
  const realGet = h.api.storage.local.get;
  h.api.storage.local.get = async keys => { if (keys.includes('adFlags')) throw new Error('Injected read failure'); return realGet(keys); };
  loaded(h, AD_SCRIPT);
  await settle();
  assert.equal((await h.send({ type: 'GET_FLAGS' })).ok, false, 'the failure is reported');
  h.api.storage.local.get = realGet;
  await settle();
  assert.deepEqual(Object.keys(h.state.storage.adFlags), ['kept.example'], 'saved flags were not overwritten');
  assert.equal((await flagsOf(h))['kept.example'].count, 3, 'the next read succeeds');
});

// Signed reported-threat updates. A throwaway key stands in for the release
// key; the fake folder serves the files the publish script would.
const UPDATE_SOURCE = 'https://updates.example/threats/';
const AFTER_REVIEW = '2026-11-18T04:00:00Z';
const UPDATED_IDS = Array.from({ length: 23 }, (_, index) => 900001 + index);
const updatedRules = h => h.state.dynamic.filter(rule => rule.id > 900000);
function updateHarness({ initial = threatsOn, key = keyPair(), now = AFTER_REVIEW, limit = 5000, session = {} } = {}) {
  const server = { files: updateFolder({ privateKey: key.privateKey, reviewedOn: '2026-11-17', hosts: 23 }), status: 200 };
  const reply = name => {
    const body = server.status === 200 ? server.files[name] : undefined;
    if (!body) return new Response(null, { status: server.status === 200 ? 404 : server.status });
    return new Response(body, { headers: { 'content-length': String(body.length) } });
  };
  return { ...harness(initial, limit, now, session, { updateConfig: { threatSource: UPDATE_SOURCE, keys: [key.jwk] }, updateServer: reply }), server, key };
}
// Waits for a running update check and the reconciliation it ends with.
async function settled(h) {
  await h.ready;
  for (let pending; (pending = vm.runInContext('threatCheck', h.context));) await pending;
  await vm.runInContext('operationQueue', h.context);
}
const requested = h => h.state.updateRequests.map(request => request.url.slice(UPDATE_SOURCE.length));

test('a later launch installs the prepared feed with the release key and a failed reload keeps the last good rules', async () => {
  const config = vm.runInNewContext(fs.readFileSync(path.join(root, 'src/shared/update-config.js'), 'utf8'));
  const names = ['threat-evidence.sig', 'threat-evidence.json', 'threat-policy.json', 'threats.json'];
  const files = Object.fromEntries(names.map(name => [name, fs.readFileSync(path.join(root, 'updates/threats', name))]));
  const policy = JSON.parse(files['threat-policy.json']);
  const catalog = JSON.parse(fs.readFileSync(path.join(root, 'lists/reported-threats.json'), 'utf8'));
  for (const name of names.filter(name => name.endsWith('.json'))) {
    assert.deepEqual(files[name], fs.readFileSync(path.join(root, 'rules', name)), 'feed matches the bundled ' + name);
  }
  let available = false;
  const updateServer = name => {
    assert.ok(names.includes(name));
    return available ? new Response(files[name]) : new Response(null, { status: 404 });
  };
  const launch = initial => harness(initial, 5000, policy.reviewedAt, {}, { updateConfig: config, updateServer });
  let h = launch(threatsOn);
  await settled(h);
  assert.equal(h.state.storage.threatStatus.source, 'bundled');
  assert.equal(h.state.storage.threatUpdateStatus.result, 'error');
  const failedRequests = h.state.updateRequests.length;
  available = true;
  h.state.now += 7 * 86400000;
  await h.listeners.alarm({ name: 'reported-threats-check' });
  await settled(h);
  assert.equal(h.state.updateRequests.length, failedRequests, 'a failed launch does not lead to a timed retry');
  h = launch(h.state.storage);
  await settled(h);
  assert.equal(h.state.storage.threatUpdateStatus.result, 'installed');
  assert.equal(h.state.storage.threatStatus.reviewedAt, policy.reviewedAt);
  assert.equal(updatedRules(h).length, catalog.domains.length);
  assert.equal(h.state.enabled.includes('threats_ruleset'), false);
  assert.deepEqual(h.state.updateRequests.map(item => item.url).sort(), names.map(name => config.threatSource + name).sort());
  const installed = clone(h.state.dynamic);
  files['threats.json'] = Buffer.concat([files['threats.json'], Buffer.from(' ')]);
  h = launch(h.state.storage);
  await settled(h);
  assert.match(h.state.storage.threatUpdateStatus.error, /does not match/);
  assert.deepEqual(h.state.dynamic, installed);
});

test('a build without an update address never requests updates', async () => {
  const h = harness(threatsOn, 5000, AFTER_REVIEW);
  await h.ready;
  const state = await h.send({ type: 'GET_STATE' });
  assert.equal(state.threatStatus.updates.configured, false);
  assert.equal(state.threatStatus.source, 'bundled');
  const checked = await h.send({ type: 'CHECK_THREAT_UPDATE' });
  assert.equal(checked.ok, true);
  assert.equal(checked.threatStatus.updates.result, 'error');
  assert.match(checked.threatStatus.updates.error, /no update address/);
  assert.deepEqual(h.state.updateRequests, []);
  assert.ok(h.state.enabled.includes('threats_ruleset'), 'the bundled list stays in use');
});

test('only a browser launch or extension reload starts an automatic threat check, once per load', async () => {
  let h = updateHarness({ initial: {} });
  await settled(h);
  assert.equal(h.state.storage.rulesets.threats_ruleset, false);
  assert.deepEqual(h.state.updateRequests, [], 'nothing is requested while the layer is off');
  assert.equal((await h.send({ type: 'GET_STATE' })).threatStatus.updates.host, 'updates.example');
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { threats_ruleset: true } } });
  await settled(h);
  assert.equal(h.state.updateRequests.length, 0, 'turning protection on midway through the session does not fetch');
  const wake = updateHarness({ initial: h.state.storage, session: h.state.session, key: h.key });
  await settled(wake);
  assert.equal(wake.state.updateRequests.length, 0, 'a worker wake after enabling the layer still does not fetch');
  h = updateHarness({ initial: h.state.storage, key: h.key });
  await Promise.all([h.listeners.startup(), h.listeners.installed({ reason: 'update' })]);
  await settled(h);
  assert.equal(requested(h)[0], 'threat-evidence.sig', 'the signature is read first');
  assert.deepEqual(requested(h).sort(), ['threat-evidence.json', 'threat-evidence.sig', 'threat-policy.json', 'threats.json']);
  for (const { init } of h.state.updateRequests) {
    assert.deepEqual([init.credentials, init.redirect, init.referrerPolicy, init.cache], ['omit', 'error', 'no-referrer', 'no-store']);
  }
  const state = await h.send({ type: 'GET_STATE' });
  assert.deepEqual([state.threatStatus.source, state.threatStatus.reviewedAt, state.threatStatus.count, state.threatStatus.updates.result],
    ['update', '2026-11-17T00:00:00Z', 23, 'installed']);
  assert.equal(h.state.enabled.includes('threats_ruleset'), false, 'the update replaces the bundled ruleset');
  assert.deepEqual(updatedRules(h).map(rule => rule.id), UPDATED_IDS);
  assert.deepEqual(updatedRules(h).map(rule => rule.condition), JSON.parse(h.server.files['threats.json']).map(rule => rule.condition));
  const log = await h.send({ type: 'GET_LOG' });
  assert.ok(log.entries.some(entry => entry.message === 'Installed the reported-threat list reviewed 2026-11-17: 23 exact hosts'));
  await h.send({ type: 'GET_STATE' });
  await settled(h);
  assert.equal(h.state.updateRequests.length, 4, 'duplicate lifecycle and popup events do not fetch twice');
  h.state.now += 5 * 86400000;
  await h.listeners.alarm({ name: 'reported-threats-check' });
  await settled(h);
  assert.equal(h.state.updateRequests.length, 4, 'days of alarms do not make the signed feed due');
  h = updateHarness({ initial: h.state.storage, key: h.key });
  await settled(h);
  assert.equal(h.state.updateRequests.length, 4, 'a fresh extension load can check again on the same day');
  assert.equal(h.state.storage.threatUpdateStatus.result, 'current', 'the same list is not installed again');
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { threats_ruleset: false } } });
  assert.deepEqual(updatedRules(h), [], 'switching the layer off removes the updated rules');
  h.state.now += 48 * 3600000;
  await h.listeners.alarm({ name: 'reported-threats-check' });
  await settled(h);
  assert.equal(h.state.updateRequests.length, 4, 'no checks while the layer is off');
  for (const initial of [h.state.storage, { ...threatsOn, enabled: false }]) {
    const paused = updateHarness({ initial, key: h.key });
    await settled(paused);
    assert.deepEqual(paused.state.updateRequests, [], 'a paused layer or master switch suppresses launch requests');
  }
});

test('tampered, wrongly signed, replayed or unreachable lists are refused and the list in use is kept', async () => {
  const h = updateHarness();
  await settled(h);
  assert.equal(h.state.storage.threatStatus.source, 'update');
  const installed = clone(h.state.storage.threatUpdate), rules = clone(h.state.dynamic);
  const newer = updateFolder({ privateKey: h.key.privateKey, reviewedOn: '2026-11-18', hosts: 22 });
  const refused = [
    [tamper(newer, 'threats.json'), /does not match/, 'changed rules'],
    // Byte 32 is a digit of ruleCount, so the policy stays valid JSON and only its hash differs.
    [tamper(newer, 'threat-policy.json', 32), /does not match/, 'changed policy'],
    [tamper(newer, 'threat-evidence.json'), /not signed by a key/, 'changed evidence'],
    [updateFolder({ privateKey: keyPair().privateKey, reviewedOn: '2026-11-18', hosts: 22 }), /not signed by a key/, 'another key'],
    [{ ...newer, 'threat-evidence.sig': undefined }, /threat-evidence\.sig could not be downloaded \(HTTP 404\)/, 'missing signature'],
    [updateFolder({ privateKey: h.key.privateKey, reviewedOn: '2026-11-19', hosts: 22 }), /dated in the future/, 'future review']
  ];
  for (const [files, error, label] of refused) {
    h.server.files = files;
    const result = await h.send({ type: 'CHECK_THREAT_UPDATE' });
    assert.equal(result.ok, true, label);
    assert.equal(result.threatStatus.updates.result, 'error', label);
    assert.match(result.threatStatus.updates.error, error, label);
    assert.equal(result.threatStatus.reviewedAt, '2026-11-17T00:00:00Z', label);
    assert.deepEqual(h.state.storage.threatUpdate, installed, label);
    assert.deepEqual(h.state.dynamic, rules, label);
  }
  h.server.files = newer;
  h.server.status = 500;
  assert.match((await h.send({ type: 'CHECK_THREAT_UPDATE' })).threatStatus.updates.error, /HTTP 500/);
  h.server.status = 200;
  h.server.files = updateFolder({ privateKey: h.key.privateKey });
  assert.equal((await h.send({ type: 'CHECK_THREAT_UPDATE' })).threatStatus.updates.result, 'current', 'a replay of the older bundled list changes nothing');
  assert.deepEqual(h.state.storage.threatUpdate, installed);
  h.server.files = newer;
  const next = await h.send({ type: 'CHECK_THREAT_UPDATE' });
  assert.deepEqual([next.threatStatus.updates.result, next.threatStatus.reviewedAt, next.threatStatus.updates.error], ['installed', '2026-11-18T00:00:00Z', '']);
  assert.deepEqual(updatedRules(h).map(rule => rule.id), UPDATED_IDS.slice(0, 22));
});

test('an installed list is re-verified by a new worker, and set aside when its key is dropped or the bundled list is newer', async () => {
  const h = updateHarness();
  await settled(h);
  const saved = clone(h.state.storage);
  const next = updateHarness({ initial: saved, key: h.key, session: h.state.session });
  await settled(next);
  assert.equal(next.state.storage.threatStatus.source, 'update');
  assert.deepEqual(updatedRules(next).map(rule => rule.id), UPDATED_IDS, 'a new worker restores the updated rules');
  assert.deepEqual(next.state.updateRequests, [], 'the same browser session does not check on worker wake');
  const rotated = updateHarness({ initial: saved, session: h.state.session });
  await settled(rotated);
  const state = await rotated.send({ type: 'GET_STATE' });
  assert.equal(state.threatStatus.source, 'bundled');
  assert.match(state.threatStatus.updates.notice, /installed update was set aside\. The update is not signed by a key/);
  assert.ok(rotated.state.enabled.includes('threats_ruleset'), 'the bundled list is used instead');
  assert.deepEqual(updatedRules(rotated), []);
  const bundled = updateHarness({ initial: saved, key: h.key, session: h.state.session });
  await settled(bundled);
  bundled.state.policyText = JSON.stringify({ ...JSON.parse(policyText), reviewedAt: '2026-11-18T00:00:00Z' });
  const newerBundle = await bundled.send({ type: 'GET_STATE' });
  assert.deepEqual([newerBundle.threatStatus.source, newerBundle.threatStatus.reviewedAt], ['bundled', '2026-11-18T00:00:00Z']);
  assert.ok(bundled.state.enabled.includes('threats_ruleset'));
  assert.deepEqual(updatedRules(bundled), []);
});

test('by default, an installed list keeps its rules after its own expiry', async () => {
  const h = updateHarness({ now: '2027-02-27T23:00:00Z' });
  await settled(h);
  assert.deepEqual(updatedRules(h).map(rule => rule.id), UPDATED_IDS);
  h.state.now = Date.parse('2027-02-28T00:00:00Z');
  await h.listeners.alarm({ name: 'reported-threats-expiry' });
  await settled(h);
  assert.deepEqual(updatedRules(h).map(rule => rule.id), UPDATED_IDS);
  assert.equal(h.state.enabled.includes('threats_ruleset'), false, 'the older bundled list is not added beside it');
  assert.deepEqual([h.state.storage.threatStatus.available, h.state.storage.threatStatus.source], [true, 'update']);
});

test('with the expiry switch on, an installed list retires its rules at its own expiry without changing the saved switch', async () => {
  const h = updateHarness({ initial: { ...threatsOn, retireExpiredThreats: true }, now: '2027-02-27T23:00:00Z' });
  await settled(h);
  assert.deepEqual(updatedRules(h).map(rule => rule.id), UPDATED_IDS);
  assert.equal(h.state.alarms['reported-threats-expiry'].scheduledTime, Date.parse('2027-02-28T00:00:00Z'));
  h.state.now = Date.parse('2027-02-28T00:00:00Z');
  await h.listeners.alarm({ name: 'reported-threats-expiry' });
  await settled(h);
  assert.deepEqual(updatedRules(h), []);
  assert.equal(h.state.enabled.includes('threats_ruleset'), false, 'the older bundled list is not used in its place');
  assert.equal(h.state.storage.threatStatus.available, false);
  assert.equal(h.state.storage.rulesets.threats_ruleset, true);
  const retry = await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { threats_ruleset: true } } });
  assert.equal(retry.ok, true);
  assert.deepEqual(updatedRules(h), [], 'a settings request cannot bring back expired rules');
});

test('a list the browser refuses is removed again and the previous list stays in use', async () => {
  const h = updateHarness();
  await settled(h);
  const installed = clone(h.state.storage.threatUpdate);
  h.server.files = updateFolder({ privateKey: h.key.privateKey, reviewedOn: '2026-11-18', hosts: 22 });
  h.state.faults.dynamic = 1;
  const result = await h.send({ type: 'CHECK_THREAT_UPDATE' });
  assert.equal(result.ok, true);
  assert.equal(result.threatStatus.updates.result, 'error');
  // The harness's injected errors come from another realm, so they print with their name.
  assert.match(result.threatStatus.updates.error, /^The new list could not be used\. Changes were not applied\. (Error: )?Injected dynamic failure/);
  assert.deepEqual(h.state.storage.threatUpdate, installed);
  assert.equal(result.threatStatus.reviewedAt, '2026-11-17T00:00:00Z');
  assert.deepEqual(updatedRules(h).map(rule => rule.id), UPDATED_IDS);
  assert.equal(h.state.storage.protectionError, null, 'the restored list is verified again');
});

test('updated threat rules count toward the dynamic rule limit, and a first list that does not fit is removed', async () => {
  const h = updateHarness({ initial: { ...threatsOn, customBlockedDomains: ['a.example', 'b.example'] }, limit: 24 });
  await settled(h);
  assert.equal(h.state.storage.threatUpdateStatus.result, 'error');
  assert.match(h.state.storage.threatUpdateStatus.error, /limit 24, including 23 reported-threat rules/);
  assert.equal(h.state.storage.threatUpdate, undefined);
  assert.ok(h.state.enabled.includes('threats_ruleset'), 'the bundled list stays in use');
  assert.equal(h.state.dynamic.length, 2);
});

test('update checks start only from the extension interface, share one run, and a list installed while off waits for the switch', async () => {
  const h = updateHarness({ initial: {} });
  await settled(h);
  const page = { id: 'test', url: 'https://example.com/', tab: { id: 1, url: 'https://example.com/' } };
  for (const sender of [page, { id: 'other', url: 'chrome-extension://other/page.html' }]) {
    assert.equal((await h.send({ type: 'CHECK_THREAT_UPDATE' }, sender)).ok, false);
  }
  assert.deepEqual(h.state.updateRequests, []);
  const both = await Promise.all([h.send({ type: 'CHECK_THREAT_UPDATE' }), h.send({ type: 'CHECK_THREAT_UPDATE' })]);
  assert.ok(both.every(result => result.ok && result.threatStatus.updates.result === 'installed'));
  assert.equal(h.state.updateRequests.length, 4, 'concurrent requests share one check');
  assert.equal(both[0].threatStatus.source, 'update');
  assert.deepEqual(updatedRules(h), [], 'no rules while the layer is off');
  assert.equal(h.state.enabled.includes('threats_ruleset'), false);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { threats_ruleset: true } } });
  assert.deepEqual(updatedRules(h).map(rule => rule.id), UPDATED_IDS);
  assert.equal(h.state.enabled.includes('threats_ruleset'), false);
});

// One signed project feed with edited publisher fixtures.
const listFixture = require('./community-update-fixture.cjs');
const LIST_SOURCE = 'https://project.example/rules/';
const NEWER = listFixture.easyListVersion(1);
const listKey = keyPair();
let defaultListFeed;
function listHarness({ initial = {}, limit = 5000, now = AFTER_REVIEW, files, session = {}, key = listKey } = {}) {
  const server = { files: files || (defaultListFeed ??= listFixture.feed(listKey)), status: 200 };
  const listServer = name => new Response(server.files[name] || null, { status: server.files[name] ? server.status : 404 });
  const h = harness({ communityListUpdates: true, ...initial }, limit, now, session, {
    updateConfig: { adSource: LIST_SOURCE, threatSource: '', keys: [key.jwk] }, listServer });
  h.state.cosmeticText = listFixture.asset('community-cosmetic.json').toString();
  return { ...h, server };
}
// Waits for a running list check and the reconciliation it ends with.
async function listsSettled(h) {
  await h.ready;
  for (let pending; (pending = vm.runInContext('communityCheck', h.context));) await pending;
  await vm.runInContext('operationQueue', h.context);
}
const listRules = h => h.state.dynamic.filter(rule => rule.id > 1000000);
const disabledRules = h => [...(h.state.disabledRules?.community_ruleset || [])].sort((a, b) => a - b);
const listCheck = async h => { const result = await h.send({ type: 'CHECK_LIST_UPDATES' }); await listsSettled(h); return result; };

test('both signed feeds install once on the same launch and keep each other’s rules', async () => {
  const adFiles = defaultListFeed ??= listFixture.feed(listKey);
  const threats = updateFolder({ privateKey: listKey.privateKey, reviewedOn: '2026-11-17', hosts: 23 });
  const h = harness({ ...threatsOn, communityListUpdates: true }, 5000, AFTER_REVIEW, {}, {
    updateConfig: { adSource: LIST_SOURCE, threatSource: UPDATE_SOURCE, keys: [listKey.jwk] },
    listServer: name => new Response(adFiles[name]), updateServer: name => new Response(threats[name])
  });
  h.state.cosmeticText = listFixture.asset('community-cosmetic.json').toString();
  await Promise.all([h.listeners.startup(), h.listeners.installed({ reason: 'update' }), listsSettled(h), settled(h)]);
  const state = await h.send({ type: 'GET_STATE' });
  assert.deepEqual([state.threatStatus.source, state.communityStatus.source], ['update', 'update']);
  assert.deepEqual([h.state.updateRequests.length, h.state.listRequests.length], [4, 4]);
  assert.deepEqual(h.state.dynamic.filter(rule => UPDATED_IDS.includes(rule.id)).map(rule => rule.id), UPDATED_IDS);
  assert.equal(listRules(h).length, 3);
});

test('a new install updates its filter lists as a change from the bundled rules, with the new site hiding', async () => {
  const easylist = listFixture.upstream('easylist', { version: NEWER }) + '\nexample.com#@#.ADBAR\n';
  const h = listHarness({ initial: { communityListUpdates: undefined }, files: listFixture.feed(listKey, { texts: { easylist } }) });
  await listsSettled(h);
  assert.deepEqual(h.state.listRequests.map(request => request.url.slice(LIST_SOURCE.length)).sort(), Object.keys(h.server.files).sort());
  for (const { init } of h.state.listRequests) assert.deepEqual([init.credentials, init.referrerPolicy, init.cache], ['omit', 'no-referrer', 'no-store']);
  const state = await h.send({ type: 'GET_STATE' });
  assert.equal(state.settings.communityListUpdates, true, 'automatic list updates are on by default');
  assert.deepEqual([state.communityStatus.source, state.communityStatus.lists[0].version, state.communityStatus.updates.result], ['update', NEWER, 'installed']);
  assert.deepEqual(state.communityStatus.changed, { disabled: 2, added: 3 });
  assert.deepEqual(disabledRules(h), [1, listFixture.removedSingle.id], 'the bundled rules the new list dropped are switched off');
  assert.deepEqual(state.communityStatus.lists.map(list => list.id),
    ['easylist', 'easylist-china', 'easyprivacy', 'ublock-filters', 'ublock-privacy', 'ublock-badware', 'ublock-quick-fixes']);
  assert.equal(h.state.listRequests.some(({ url }) => !url.startsWith(LIST_SOURCE)), false);
  assert.equal(state.communityStatus.lists.find(list => list.id === "ublock-filters").lastModified, listFixture.ublockModified);
  assert.deepEqual(listRules(h).map(rule => rule.id), [1000001, 1000002, 1000003]);
  assert.ok(h.state.enabled.includes('community_ruleset'), 'the bundled ruleset stays on beside the change');
  const frame = { id: 'test', url: 'https://www.example.com/', tab: { id: 1, url: 'https://www.example.com/' } };
  assert.ok((await h.send({ type: 'GET_COSMETIC_STATE' }, frame)).siteSelectors.includes('.fresh-ad-slot'), 'site hiding comes from the new lists');
  assert.ok(h.state.scripts.find(script => script.id === 'community-generic').excludeMatches.includes('*://*.example.com/*'));
  const openFrame = await h.send({ type: 'GET_COSMETIC_STATE', staticGeneric: true }, frame);
  assert.equal(openFrame.genericStatic, false);
  assert.ok(!openFrame.genericSelectors.includes('.ADBAR'));
  const other = await h.send({ type: 'GET_COSMETIC_STATE', staticGeneric: true }, { ...frame, url: 'https://unaffected.example/' });
  assert.equal(other.genericStatic, true);
  assert.ok(!other.genericSelectors.includes('.ADBAR'), 'the unaffected frame still uses compiled CSS');
  assert.equal((await h.send({ type: 'GET_COSMETIC_STATE', installScriptlets: true }, { ...frame, frameId: 0, documentId: 'updated-list-document' })).scriptlets, true);
  assert.deepEqual(h.state.executions.at(-1).args, [[{ name: 'set-constant', args: ['freshListFlag', 'true'] }]], 'so do scriptlet filters');
  const log = await h.send({ type: 'GET_LOG' });
  assert.ok(log.entries.some(entry => /^Installed signed ad lists, revision \d+\. 2 bundled community rules switched off, 3 added\.$/.test(entry.message)));
  h.listeners.ruleMatched({ rule: { ruleId: 1000002, rulesetId: '_dynamic' }, request: { url: 'https://fresh-ad-server.example/a.js', type: 'script', initiator: 'https://news.example', tabId: 1 } });
  await settle();
  assert.ok((await h.send({ type: 'GET_LOG' })).entries.some(entry => entry.kind === 'blocked' && entry.layer === 'Community lists' && entry.host === 'fresh-ad-server.example'));
});

test('only launch or reload claims an automatic ad check, including after failures and worker wakes', async () => {
  const current = listFixture.signFiles(listKey, {}, listFixture.baseline.revision);
  const h = listHarness({ files: current });
  await listsSettled(h);
  assert.equal((await h.send({ type: 'GET_STATE' })).communityStatus.updates.result, 'current');
  assert.equal(h.state.storage.communityUpdate, undefined);
  const expected = [LIST_SOURCE + listFixture.manifestName];
  assert.deepEqual(h.state.listRequests.map(r => r.url), expected);
  h.state.now += 30 * 86400000;
  await h.listeners.alarm({ name: 'reported-threats-check' });
  await Promise.all([h.listeners.startup(), h.listeners.installed({ reason: 'update' }), h.send({ type: 'GET_STATE' })]);
  await listsSettled(h);
  assert.deepEqual(h.state.listRequests.map(r => r.url), expected);
  const wake = listHarness({ files: current, session: h.state.session, initial: h.state.storage });
  await listsSettled(wake);
  assert.equal(wake.state.listRequests.length, 0);
  const reload = listHarness({ files: current, initial: h.state.storage });
  reload.server.status = 503;
  await listsSettled(reload);
  assert.deepEqual(reload.state.listRequests.map(r => r.url), expected);
  await reload.listeners.alarm({ name: 'reported-threats-check' });
  await reload.send({ type: 'UPDATE_SETTINGS', patch: { communityListUpdates: true } });
  assert.equal(reload.state.listRequests.length, 1, 'a failed check also consumes the launch');
  reload.server.status = 200;
  assert.equal((await listCheck(reload)).communityStatus.updates.result, 'current', 'manual retry works');
});

test('wrong keys, corrupt files, older revisions, version downgrades and truncation keep the working lists', async () => {
  const h = listHarness();
  await listsSettled(h);
  const installed = clone(h.state.storage.communityUpdate), dynamic = clone(h.state.dynamic), disabled = disabledRules(h);
  assert.ok(installed);
  const files = { ...h.server.files };
  delete files[listFixture.manifestName];
  const revision = JSON.parse(installed.signedManifest).payload.revision + 1;
  const signed = overrides => listFixture.signFiles(listKey, { ...files, ...overrides }, revision);
  const info = JSON.parse(files['community-info.json']);
  const changedInfo = change => { const copy = clone(info); change(copy); return Buffer.from(JSON.stringify(copy)); };
  const badHiding = change => {
    const data = JSON.parse(files['community-cosmetic.json']);
    change(data);
    return [signed({ 'community-cosmetic.json': Buffer.from(JSON.stringify(data)) }), /unsupported format/];
  };
  const cases = [
    badHiding(data => { data.generic.push('body { color: red }'); }),
    badHiding(data => { data.hide['example.test'] = [' +js(noeval)']; }),
    badHiding(data => { data.procedural[0].selector = 'body:upward(999999)'; }),
    badHiding(data => { data.scriptlets[0].name = 'unknown'; }),
    badHiding(data => { Object.assign(data.scriptlets[0], { name: 'set-constant', args: ['testing', 'arbitrary'] }); }),
    [listFixture.signFiles(keyPair(), files, revision), /trusted project key/],
    [{ ...signed({}), 'community.json': Buffer.from('[]') }, /signed hash/],
    [listFixture.signFiles(listKey, {}, 1), /older than/],
    [listFixture.signFiles(listKey, {}, JSON.parse(installed.signedManifest).payload.revision), /Conflicting/],
    [signed({ 'community-info.json': changedInfo(x => { x.lists[0].version = '202610010000'; }) }), /older than/],
    [signed({ 'community-info.json': changedInfo(x => { x.cosmeticSelectors = 1; }) }), /under half/],
    [signed({ 'community-info.json': changedInfo(x => { x.lists[0].title = 'Unrelated'; }) }), /unsupported format/]
  ];
  for (const [bad, error] of cases) {
    h.server.files = bad;
    const result = await listCheck(h);
    assert.match(result.communityStatus.updates.error, error);
    assert.deepEqual(h.state.storage.communityUpdate, installed);
    assert.deepEqual([h.state.dynamic, disabledRules(h)], [dynamic, disabled]);
  }
  h.server.status = 503;
  assert.match((await listCheck(h)).communityStatus.updates.error, /HTTP 503/);
});

test('a signed uBlock-only change, a changed generic selector and the native Ads switch work independently', async () => {
  const ublock = listFixture.snapshot('ublock-filters') +
    '\n||ublock-refresh.example^\n##.new-generic-ad\nexample.com##.new-ublock-ad\n';
  const core = JSON.parse(listFixture.asset('ads.json'));
  core.push({ id: 210000, priority: 1, action: { type: 'block' }, condition: { urlFilter: '||new-core.example^' } });
  const files = listFixture.feed(listKey, { texts: { easylist: listFixture.snapshot('easylist'), 'ublock-filters': ublock },
    assets: { 'ads.json': Buffer.from(JSON.stringify(core)) } });
  const h = listHarness({ files });
  await listsSettled(h);
  const { communityStatus } = await h.send({ type: 'GET_STATE' });
  assert.equal(communityStatus.updates.result, 'installed');
  assert.equal(communityStatus.changed.ads, core.length);
  assert.equal(h.state.enabled.includes('ads_ruleset'), false);
  assert.ok(h.state.dynamic.some(rule => rule.condition.urlFilter === '||new-core.example^'));
  assert.ok(h.state.dynamic.some(rule => rule.condition.requestDomains?.includes('ublock-refresh.example')));
  const frame = { id: 'test', url: 'https://example.com/', tab: { id: 1, url: 'https://example.com/' } };
  const cosmetic = await h.send({ type: 'GET_COSMETIC_STATE', staticGeneric: true }, frame);
  assert.ok(cosmetic.siteSelectors.includes('.new-ublock-ad') && cosmetic.genericSelectors.includes('.new-generic-ad'));
  assert.equal(cosmetic.genericStatic, false);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { ads_ruleset: false } } });
  assert.ok(!h.state.dynamic.some(rule => rule.condition.urlFilter === '||new-core.example^'));
  assert.ok(h.state.dynamic.some(rule => rule.condition.requestDomains?.includes('ublock-refresh.example')));
});

test('automatic ad checks need an enabled ad layer and the setting, and manual checks need the extension interface', async () => {
  for (const initial of [{ communityListUpdates: false }, { rulesets: { community_ruleset: false, ads_ruleset: false } }, { enabled: false }]) {
    const h = listHarness({ initial });
    await listsSettled(h);
    await h.send({ type: 'GET_STATE' });
    await listsSettled(h);
    assert.deepEqual(h.state.listRequests, [], JSON.stringify(initial));
  }
  const coreOnly = listHarness({ initial: { rulesets: { community_ruleset: false } }, files: listFixture.signFiles(listKey, {}, listFixture.baseline.revision) });
  await listsSettled(coreOnly);
  assert.equal(coreOnly.state.listRequests.length, 1, 'the native Ads layer also participates');
  const h = listHarness({ initial: { communityListUpdates: false } });
  await listsSettled(h);
  const page = { id: 'test', url: 'https://example.com/', tab: { id: 1, url: 'https://example.com/' } };
  assert.equal((await h.send({ type: 'CHECK_LIST_UPDATES' }, page)).ok, false);
  assert.deepEqual(h.state.listRequests, []);
  assert.equal((await listCheck(h)).communityStatus.updates.result, 'installed', 'Check now works with automatic updates off');
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: false } } });
  assert.deepEqual(listRules(h), [], 'the community switch removes the added rules');
  await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: true } } });
  assert.equal(listRules(h).length, 3);
  await h.send({ type: 'UPDATE_SETTINGS', patch: { communityListUpdates: true } });
  assert.ok((await h.send({ type: 'GET_LOG' })).entries.some(entry => entry.message === 'Automatic filter-list updates turned on'));
});

test('an update made for another release is set aside and the bundled rules come back', async () => {
  const h = listHarness();
  await listsSettled(h);
  const saved = clone(h.state.storage);
  saved.communityUpdate.baseline = 'easylist:' + '0'.repeat(64);
  const next = listHarness({ initial: { ...saved, communityListUpdates: false } });
  next.state.disabledRules = { community_ruleset: disabledRules(h) };
  await listsSettled(next);
  const state = await next.send({ type: 'GET_STATE' });
  assert.equal(state.communityStatus.source, 'bundled');
  assert.deepEqual([disabledRules(next), listRules(next)], [[], []], 'disabled bundled rules are switched back on');
});

test('unsigned legacy records fall back to bundled rules until a signed feed is available', async () => {
  const h = listHarness();
  await listsSettled(h);
  const initial = clone(h.state.storage);
  const record = initial.communityUpdate;
  record.schemaVersion = 1;
  delete record.signedManifest;
  delete record.baselineRevision;
  delete record.core;
  const next = listHarness({ initial });
  next.server.status = 503;
  await listsSettled(next);
  const state = await next.send({ type: 'GET_STATE' });
  assert.equal(state.communityStatus.source, 'bundled');
  assert.equal(state.communityStatus.updates.result, 'error');
  assert.deepEqual(listRules(next), []);
  assert.deepEqual(disabledRules(next), []);
  next.server.status = 200;
  assert.equal((await listCheck(next)).communityStatus.updates.result, 'installed');
  assert.equal(next.state.storage.communityUpdate.schemaVersion, 2);
});

test('cached hiding data revalidates scriptlets and recompiles procedural operations', async () => {
  const h = listHarness();
  await listsSettled(h);
  const cached = h.state.storage.communityUpdateCosmetic;
  const procedural = cached.procedural[0];
  const expected = clone(procedural.procedure);
  procedural.procedure = { css: 'body', ops: [] };
  const load = async () => {
    const next = listHarness({ initial: { ...h.state.storage, communityListUpdates: false } });
    await listsSettled(next);
    return clone(await vm.runInContext('loadCommunityCosmetic()', next.context));
  };
  const checked = await load();
  assert.deepEqual(checked.procedural[0].procedure, expected);
  assert.ok(checked.scriptlets.some(rule => rule.args.includes('freshListFlag')));
  cached.scriptlets[0].args = [null];
  assert.ok(!(await load()).scriptlets.some(rule => rule.args.includes('freshListFlag')));
});

test('a new worker rechecks the installed ad signature and drops an update signed with a retired key', async () => {
  const h = listHarness();
  await listsSettled(h);
  const initial = { ...h.state.storage, communityListUpdates: false };
  for (const [key, expected] of [[listKey, 'update'], [keyPair(), 'bundled']]) {
    const next = listHarness({ initial, key });
    await listsSettled(next);
    assert.equal((await next.send({ type: 'GET_STATE' })).communityStatus.source, expected);
    assert.equal(next.state.listRequests.length, 0);
  }
});

test('older signed wildcard exceptions are narrowed on installation and when reopening an existing profile', async () => {
  const feed = defaultListFeed ??= listFixture.feed(listKey);
  const rules = JSON.parse(feed['community.json']);
  const oldException = { id: Math.max(...rules.map(rule => rule.id)) + 1, priority: 2, action: { type: 'allow' },
    condition: { urlFilter: '||cdn.*/resource', excludedRequestDomains: ['preserved.test'] } };
  rules.push(oldException);
  const info = JSON.parse(feed['community-info.json']);
  info.networkRules++;
  const files = listFixture.signFiles(listKey, { 'community.json': Buffer.from(JSON.stringify(rules)),
    'community-info.json': Buffer.from(JSON.stringify(info)), 'community-cosmetic.json': feed['community-cosmetic.json'] });
  const h = listHarness({ files });
  await listsSettled(h);
  const exception = rows => rows.find(rule => rule.condition.urlFilter === oldException.condition.urlFilter);
  const exclusions = exception(listRules(h)).condition.excludedRequestDomains;
  assert.ok(exclusions.includes('preserved.test') && exclusions.includes(require('../rules/site-ad-hosts-info.json')[0].domain));
  const initial = { ...clone(h.state.storage), communityListUpdates: false };
  exception(initial.communityUpdate.add).condition = oldException.condition;
  const next = listHarness({ initial });
  await listsSettled(next);
  assert.deepEqual(exception(listRules(next)).condition.excludedRequestDomains, exclusions);
  assert.equal(next.state.listRequests.length, 0);
});

test('a change needing more disabled or dynamic rules than the browser allows is refused', async () => {
  const h = listHarness({ initial: { communityListUpdates: false } });
  await listsSettled(h);
  h.api.declarativeNetRequest.MAX_NUMBER_OF_DISABLED_STATIC_RULES = 1;
  assert.match((await listCheck(h)).communityStatus.updates.error, /2 bundled rules would be switched off, and this browser allows 1/);
  assert.equal(h.state.storage.communityUpdate, undefined);
  const small = listHarness({ initial: { communityListUpdates: false, customBlockedDomains: ['a.example', 'b.example'] }, limit: 4 });
  await listsSettled(small);
  const result = await listCheck(small);
  assert.match(result.communityStatus.updates.error, /^The new lists could not be used\. The installed filter-list update needs 3 dynamic rules/);
  assert.equal(small.state.storage.communityUpdate, undefined);
  assert.deepEqual([disabledRules(small), small.state.dynamic.length], [[], 2], 'the bundled rules and your own stay as they were');
});

test('a change the browser refuses is removed again, keeping the lists that worked', async () => {
  const h = listHarness();
  await listsSettled(h);
  const installed = clone(h.state.storage.communityUpdate), dynamic = clone(h.state.dynamic), disabled = disabledRules(h);
  h.server.files = listFixture.feed(listKey, { revision: JSON.parse(installed.signedManifest).payload.revision + 1,
    texts: { easylist: listFixture.upstream('easylist', { version: listFixture.easyListVersion(2), changes: false }) } });
  h.state.faults.staticRules = 1;
  const result = await listCheck(h);
  assert.match(result.communityStatus.updates.error, /^The new lists could not be used\. Changes were not applied\. (Error: )?Injected staticRules failure/);
  assert.deepEqual(h.state.storage.communityUpdate, installed);
  assert.deepEqual([h.state.dynamic, disabledRules(h)], [dynamic, disabled]);
  assert.equal(h.state.storage.protectionError, null, 'the restored lists are verified again');
});

// Scriptlet filters: per-frame starts without userscript access, the
// document-start registration with it, and the settings both follow.
const scriptletText = 'example.com,~shop.example.com##+js(set, adsBlocked, false)\nexample.com##+js(nowoif)\nnews.example.com#@#+js(nowoif)';
const scriptletFrame = (url, top = url, extra = {}) => ({ id: 'test', url, frameId: 3, documentId: 'document-1', tab: { id: 1, url: top }, ...extra });
const pageStarts = h => h.state.executions.filter(execution => execution.world === 'MAIN' && Array.isArray(execution.args));
// The document-start registrations, one per group of sites; scriptletText has one site.
const scriptletRegistrations = h => h.state.userScripts.filter(script => /^blockads-scriptlets-\d+$/.test(script.id));
const scriptletRegistration = h => { const found = scriptletRegistrations(h); assert.ok(found.length <= 1, 'one site, one group'); return found[0]; };
// Runs registered code in a bare page whose frame has this hostname.
function runRegistered(code, hostname) {
  // A plain VM global preserves throwing page getters on Node 26 as well.
  const context = vm.createContext(vm.constants?.DONT_CONTEXTIFY);
  vm.runInContext(`globalThis.window = globalThis; globalThis.location = { hostname: ${JSON.stringify(hostname)}, ancestorOrigins: null }; ` +
    'class EventTarget { addEventListener() {} } globalThis.EventTarget = EventTarget; class Document {} globalThis.Document = Document; ' +
    'globalThis.document = new Document(); globalThis.open = () => ({}); ' + code, context);
  return context;
}
const startScriptlets = async (h, frame = scriptletFrame('https://www.example.com/')) =>
  (await h.send({ type: 'GET_COSMETIC_STATE', installScriptlets: true }, frame)).scriptlets === true;

test('without userscript access, a frame\'s first hiding request starts its own scriptlets in its page world', async () => {
  const h = harness({ customCosmeticFilters: scriptletText });
  await h.ready;
  assert.equal(await startScriptlets(h), true);
  assert.deepEqual(pageStarts(h).map(({ target, injectImmediately, args }) => ({ target, injectImmediately, args })), [{ target: { tabId: 1, documentIds: ['document-1'] },
    injectImmediately: true, args: [[{ name: 'set-constant', args: ['adsBlocked', 'false'] }, { name: 'no-window-open-if', args: [] }]] }]);
  assert.equal((await h.send({ type: 'GET_COSMETIC_STATE' }, scriptletFrame('https://www.example.com/'))).scriptlets, undefined, 'requests that do not ask start nothing');
  // Browsers that omit the document ID cannot safely receive late MAIN-world code.
  const executions = pageStarts(h).length;
  assert.equal(await startScriptlets(h, scriptletFrame('https://news.example.com/', 'https://www.example.com/', { documentId: undefined, frameId: 7 })), false);
  assert.equal(pageStarts(h).length, executions, 'no MAIN code targets a reusable frame ID');
  assert.equal(await startScriptlets(h, scriptletFrame('https://shop.example.com/')), true);
  assert.deepEqual(pageStarts(h).at(-1).args, [[{ name: 'no-window-open-if', args: [] }]], 'an excluded site keeps only the rules without that exclusion');
  const count = pageStarts(h).length;
  for (const frame of [scriptletFrame('https://other.test/'), scriptletFrame('https://www.example.com/', 'https://www.example.com/', { frameId: undefined })]) {
    assert.equal(await startScriptlets(h, frame), false, frame.url);
  }
  assert.equal(pageStarts(h).length, count);
  h.state.faults.executeScript = 1;
  assert.equal(await startScriptlets(h), false, 'a refused injection is reported as not started');
  assert.deepEqual((await h.send({ type: 'GET_STATE' })).scriptletStatus, { mode: 'late', rules: 2, own: 2, error: '' });
});

test('stale tab URLs and prerenders cannot decide top-page protections', async () => {
  const h = harness({ customCosmeticFilters: scriptletText, whitelistedDomains: ['paused.example'] });
  await h.ready;
  const sender = scriptletFrame('https://www.example.com/', 'https://paused.example/', { frameId: 0 });
  const ask = from => h.send({ type: 'GET_COSMETIC_STATE', installScriptlets: true }, from);
  assert.equal((await ask({ ...sender, documentLifecycle: 'prerender', frameId: 3 })).deferred, true);
  assert.equal(pageStarts(h).length, 0);
  assert.equal((await ask(sender)).scriptlets, true);
  assert.equal((await ask({ ...sender, frameId: 7, frameType: 'outermost_frame' })).scriptlets, true);
  assert.equal((await ask({ ...sender, frameId: 7 })).enabled, false);
});

test('scriptlets follow the master switch, pauses, cosmetic hiding and their own switch', async () => {
  const h = harness({ customCosmeticFilters: scriptletText });
  await h.ready;
  assert.equal(await startScriptlets(h), true);
  for (const [patch, reset, mode] of [[{ enabled: false }, { enabled: true }, 'off'], [{ cosmeticFiltering: false }, { cosmeticFiltering: true }, 'off'],
    [{ scriptletFiltering: false }, { scriptletFiltering: true }, 'off'], [{ whitelistedDomains: ['example.com'] }, { whitelistedDomains: [] }, 'late'],
    [{ cosmeticPausedDomains: ['www.example.com'] }, { cosmeticPausedDomains: [] }, 'late']]) {
    const response = await h.send({ type: 'UPDATE_SETTINGS', patch });
    assert.equal(response.ok, true);
    assert.equal(response.scriptletStatus.mode, mode, JSON.stringify(patch));
    assert.equal(await startScriptlets(h), false, JSON.stringify(patch));
    assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: reset })).ok, true);
  }
  // A paused top page stops its frames' scriptlets, as it stops their hiding.
  assert.equal((await h.send({ type: 'SET_SITE_PAUSED', domain: 'top.test', paused: true })).ok, true);
  assert.equal(await startScriptlets(h, scriptletFrame('https://www.example.com/', 'https://top.test/')), false);
  assert.equal(await startScriptlets(h), true);
});

test('with userscript access, only the person\'s scriptlets are registered; list scriptlets start as each frame loads', async () => {
  const h = harness({ customCosmeticFilters: 'list.example##+js(set, mine, true)\nlist.example##+js(aopr, ownRule)' }, 5000, undefined, {}, { userScripts: {} });
  h.state.cosmeticText = JSON.stringify({ hide: {}, allow: {}, scriptlets: [
    { include: ['list.example'], exclude: [], exception: false, name: 'set-constant', args: ['fromList', 'true'] },
    { include: ['list.example'], exclude: [], exception: true, name: 'set-constant', args: ['mine', 'true'] },
    { include: ['other.example'], exclude: [], exception: false, name: 'no-window-open-if', args: [] }] });
  await h.ready;
  const state = await h.send({ type: 'GET_STATE' });
  assert.deepEqual(state.scriptletStatus, { mode: 'early', rules: 4, own: 2, error: '' });
  const [registered, ...more] = scriptletRegistrations(h);
  assert.deepEqual([registered.matches, more], [['*://*.list.example/*'], []], 'a site with only list rules is not registered');
  const page = runRegistered(registered.js[0].code, 'www.list.example');
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify([typeof window.mine, typeof window.fromList, (() => { try { void window.ownRule; return "read"; } catch { return "aborted"; } })()])', page)),
    ['undefined', 'undefined', 'aborted'], 'the registration runs the person\'s rules, without list rules, and with the lists\' exceptions');
  assert.equal(await startScriptlets(h, scriptletFrame('https://www.list.example/')), true);
  assert.deepEqual(pageStarts(h).at(-1).args, [[{ name: 'set-constant', args: ['fromList', 'true'] }]], 'the frame gets only what the registration did not run');
  assert.equal(await startScriptlets(h, scriptletFrame('https://www.other.example/')), true);
  assert.deepEqual(pageStarts(h).at(-1).args, [[{ name: 'no-window-open-if', args: [] }]]);
  // Without the person's rules nothing is registered, and every rule starts as frames load.
  assert.equal((await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: state.settings.customCosmeticFilters, text: '' })).ok, true);
  assert.deepEqual([scriptletRegistrations(h), (await h.send({ type: 'GET_STATE' })).scriptletStatus], [[], { mode: 'late', rules: 2, own: 0, error: '' }]);
});

test('list scriptlets apply while the community layer is on; list exceptions and $elemhide sites stop them', async () => {
  const h = harness({ customCosmeticFilters: 'list.example##+js(set, mine, true)\nlist.example##+js(aopr, ownRule)' });
  h.state.cosmeticText = JSON.stringify({ hide: {}, allow: {}, disableAll: ['reader.list.example'], scriptlets: [
    { include: ['list.example'], exclude: [], exception: false, name: 'set-constant', args: ['fromList', 'true'] },
    { include: ['list.example'], exclude: [], exception: true, name: 'set-constant', args: ['mine', 'true'] },
    { include: ['quiet.list.example'], exclude: [], exception: true, name: '', args: [] }] });
  await h.ready;
  assert.equal(await startScriptlets(h, scriptletFrame('https://www.list.example/')), true);
  assert.deepEqual(pageStarts(h).at(-1).args, [[{ name: 'set-constant', args: ['fromList', 'true'] }, { name: 'abort-on-property-read', args: ['ownRule'] }]],
    'a list exception applies to the person\'s own rule, as list hiding exceptions do');
  assert.equal(await startScriptlets(h, scriptletFrame('https://quiet.list.example/')), false);
  assert.equal(await startScriptlets(h, scriptletFrame('https://reader.list.example/')), false);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: false } } })).ok, true);
  assert.equal(await startScriptlets(h, scriptletFrame('https://www.list.example/')), true);
  assert.deepEqual(pageStarts(h).at(-1).args, [[{ name: 'set-constant', args: ['mine', 'true'] }, { name: 'abort-on-property-read', args: ['ownRule'] }]]);
  assert.equal(await startScriptlets(h, scriptletFrame('https://reader.list.example/')), true, 'with the lists off, their exceptions are off too');
});

test('with userscript access, scriptlets are registered to start at document start, and frames are not started again', async () => {
  const other = { id: 'blockads-user-1', matches: ['https://example.com/*'], js: [{ code: 'void 0' }], world: 'USER_SCRIPT', runAt: 'document_idle', allFrames: false };
  const h = harness({ customCosmeticFilters: scriptletText, whitelistedDomains: ['paused.example'] }, 5000, undefined, {}, { userScripts: { scripts: [other] } });
  await h.ready;
  const { js, id, ...script } = scriptletRegistration(h);
  assert.match(id, /^blockads-scriptlets-([0-9]|[12][0-9]|3[01])$/);
  assert.deepEqual(script, { matches: ['*://*.example.com/*'], excludeMatches: ['*://*.paused.example/*'],
    runAt: 'document_start', allFrames: false, world: 'MAIN' });
  assert.match(js[0].code, /^\(function boot\(select, run, rules\)/);
  assert.ok(js[0].code.includes('"adsBlocked"') && !js[0].code.includes('paused.example'));
  assert.deepEqual(h.state.userScripts.find(item => item.id === other.id), other, 'the userscript manager\'s own registrations are left alone');
  // The lists bring thousands of rules, so the browser's copies are read sparingly.
  const calls = [];
  for (const name of ['getScripts', 'register', 'update', 'unregister']) {
    const native = h.api.userScripts[name];
    h.api.userScripts[name] = async (...args) => { calls.push([name, args[0]]); return native(...args); };
  }
  assert.equal(await startScriptlets(h, scriptletFrame('https://www.example.com/', 'https://www.example.com/', { frameId: 0 })), false);
  assert.equal(pageStarts(h).length, 0, 'the registration already ran them');
  const registered = scriptletRegistration(h), original = registered.matches;
  registered.matches = ['*://*.unrelated.test/*'];
  assert.equal(await startScriptlets(h, scriptletFrame('https://example.com/', 'https://example.com/', { frameId: 0 })), true,
    'an unrelated native registration in the same group cannot suppress fallback');
  registered.matches = original;
  h.state.executions.length = 0;
  assert.equal(await startScriptlets(h, scriptletFrame('https://www.example.com/', 'https://paused.example/')), false);
  assert.equal(await startScriptlets(h), true, 'unpaused subframes use background-checked injection');
  assert.equal(pageStarts(h).length, 1);
  assert.deepEqual(clone(calls.at(-1)), ['getScripts', { ids: [id] }], 'a frame asks only for its own group\'s registration');
  calls.length = 0;
  assert.deepEqual((await h.send({ type: 'GET_STATE' })).scriptletStatus, { mode: 'early', rules: 2, own: 2, error: '' });
  assert.deepEqual(calls.map(([name, filter]) => [name, filter.ids.length]), [['getScripts', 1], ['getScripts', 33]],
    'an unchanged synchronization checks access, reads the registrations once and writes nothing');
  // The registered code runs the same calls in a page.
  const context = runRegistered(js[0].code, 'www.example.com');
  assert.equal(vm.runInContext('JSON.stringify([window.adsBlocked, window.open("/x")])', context), '[false,null]');
  assert.equal(vm.runInContext('typeof window.adsBlocked', runRegistered(js[0].code, 'shop.example.com')), 'undefined', 'an exclusion on the same site stays with its rule');
  // A change updates the registration in place; the switch removes it and puts it back.
  assert.equal((await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: scriptletText, text: 'other.test##+js(aopr, detector)' })).ok, true);
  assert.deepEqual(scriptletRegistration(h).matches, ['*://*.other.test/*']);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { scriptletFiltering: false } })).scriptletStatus.mode, 'off');
  assert.equal(scriptletRegistration(h), undefined);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { scriptletFiltering: true } })).scriptletStatus.mode, 'early');
  assert.ok(scriptletRegistration(h));
  assert.equal(h.state.userScripts.length, 2);
  // Allow User Scripts switched off in the browser: frames are started again.
  h.state.userScriptsOn = false;
  assert.equal(await startScriptlets(h, scriptletFrame('https://www.other.test/')), true);
  assert.equal((await h.send({ type: 'GET_STATE' })).scriptletStatus.mode, 'late');
});

test('the document-start registration is split by site, and each frame runs its own site\'s rules and exceptions', async () => {
  const sites = Array.from({ length: 40 }, (_, index) => `site${index}.test`);
  const text = [...sites.map(site => `${site}##+js(set, flag_${site.split('.')[0]}, true)`),
    'two.example,www.other.example##+js(nowoif)', 'quiet.two.example#@#+js(nowoif)',
    'localhost##+js(aopr, localFlag)', 'app.localhost,www.localhost##+js(set, flag_local, true)', 'app.localhost#@#+js(aopr, localFlag)'].join('\n');
  // The single registration of an earlier version.
  const earlier = { id: 'blockads-scriptlets', matches: ['*://*.example.com/*'], js: [{ code: 'void 0' }], world: 'MAIN', runAt: 'document_start', allFrames: true };
  const h = harness({ customCosmeticFilters: text }, 5000, undefined, {}, { userScripts: { scripts: [earlier] } });
  await h.ready;
  assert.equal(h.state.userScripts.some(script => script.id === earlier.id), false, 'the earlier single registration is removed');
  const groups = scriptletRegistrations(h);
  assert.ok(groups.length > 1 && groups.length <= 32, String(groups.length));
  assert.equal(new Set(groups.map(script => script.id)).size, groups.length);
  // A frame matches the group holding its site, and only that group. Patterns are
  // *://*.site/* for a site and its subdomains, or *://host/* for one host.
  const covering = hostname => scriptletRegistrations(h).filter(script => script.matches.some(pattern => {
    const [, wildcard, domain] = /^\*:\/\/(\*\.)?([^/*]+)\/\*$/.exec(pattern);
    return hostname === domain || (Boolean(wildcard) && hostname.endsWith('.' + domain));
  }));
  const page = hostname => { const found = covering(hostname); assert.equal(found.length, 1, hostname); return runRegistered(found[0].js[0].code, hostname); };
  const flags = context => Object.keys(context).filter(key => key.startsWith('flag_')).sort();
  for (const [index, site] of sites.entries()) assert.deepEqual(flags(page(`www.${site}`)), [`flag_site${index}`], site);
  assert.equal(covering('unlisted.test').length, 0);
  const opens = hostname => vm.runInContext('window.open("/x") === null', page(hostname));
  assert.deepEqual(['www.two.example', 'quiet.two.example', 'www.other.example'].map(opens), [true, false, true],
    'an exception on a subdomain sits with its site\'s rules; a rule on two sites runs on both');
  const reads = hostname => vm.runInContext('(() => { try { void window.localFlag; return "read"; } catch { return "aborted"; } })()', page(hostname));
  // The localhost rule reaches its subdomains, even one without a rule of its own,
  // with the exception for one of them.
  assert.deepEqual(['localhost', 'app.localhost', 'www.localhost', 'other.localhost'].map(reads), ['aborted', 'read', 'aborted', 'aborted'],
    'localhost and its subdomains form one site');
  // Editing one site's rule re-registers that site's group only.
  const before = new Map(groups.map(script => [script.id, JSON.stringify(script)]));
  assert.equal((await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: text, text: text.replace('flag_site3,', 'flag_site3b,') })).ok, true);
  const after = scriptletRegistrations(h);
  assert.deepEqual(after.map(script => script.id), [...before.keys()]);
  assert.equal(after.filter(script => before.get(script.id) !== JSON.stringify(script)).length, 1);
  assert.deepEqual(flags(page('www.site3.test')), ['flag_site3b']);
  // A paused one-label name keeps every group off its subdomains too.
  assert.equal((await h.send({ type: 'SET_SITE_PAUSED', domain: 'localhost', paused: true })).ok, true);
  assert.ok(scriptletRegistrations(h).every(script => ['*://localhost/*', '*://*.localhost/*'].every(pattern => script.excludeMatches.includes(pattern))));
});

test('a registration the browser refuses leaves none, frames start as they load, and the failure is logged once', async () => {
  const h = harness({ customCosmeticFilters: scriptletText }, 5000, undefined, {}, { userScripts: {} });
  h.state.faults.userScriptsRegister = 2;
  await h.ready;
  assert.equal(scriptletRegistration(h), undefined);
  const failed = await h.send({ type: 'GET_STATE' });
  assert.deepEqual(failed.scriptletStatus, { mode: 'late', rules: 2, own: 2, error: 'Injected userScriptsRegister failure' });
  assert.equal(failed.ok, true, 'the verified network rules stand');
  assert.equal(await startScriptlets(h), true);
  const logged = (await h.send({ type: 'GET_LOG' })).entries.filter(entry => /^Scriptlet filters could not be registered/.test(entry.message));
  assert.equal(logged.length, 1);
  assert.equal((await h.send({ type: 'GET_STATE' })).scriptletStatus.mode, 'early', 'the next synchronization registers them');
  assert.ok(scriptletRegistration(h));
});

test('granting userscript access moves scriptlets to the document-start registration', async () => {
  const h = harness({ customCosmeticFilters: scriptletText }, 5000, undefined, {}, { userScripts: { granted: false } });
  await h.ready;
  assert.equal(scriptletRegistration(h), undefined);
  h.state.userScriptsGranted = true;
  for (const listener of h.listeners.permissionAdded) listener({ permissions: ['userScripts'] });
  assert.equal((await h.send({ type: 'GET_STATE' })).scriptletStatus.mode, 'early');
  assert.ok(scriptletRegistration(h));
});

test('the scriptlet switch defaults to on, accepts only true or false and is logged; invalid rules are refused atomically', async () => {
  const h = harness({ customCosmeticFilters: 'example.com##.kept' });
  assert.equal((await h.send({ type: 'GET_STATE' })).settings.scriptletFiltering, true);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { scriptletFiltering: 'no' } })).ok, false);
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { scriptletFiltering: false } })).ok, true);
  assert.ok((await h.send({ type: 'GET_LOG' })).entries.some(entry => entry.message === 'Scriptlet filters turned off'));
  const refused = await h.send({ type: 'SAVE_COSMETIC_FILTERS', previous: 'example.com##.kept', text: 'example.com##.kept\nexample.com##+js(trusted-set-constant, a, 1)' });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Line 2: "trusted-set-constant" takes arbitrary values/);
  assert.equal(h.state.storage.customCosmeticFilters, 'example.com##.kept');
});

const backupSender = { id: 'test', url: 'chrome-extension://test/src/ui/backup/backup.html' };
const backupSend = (h, message) => h.send(message, backupSender);
const backupExport = async h => {
  const result = await backupSend(h, { type: 'BACKUP_EXPORT' });
  assert.equal(result.ok, true, result.error); return result.text;
};
const backupPreview = async (h, text) => {
  const result = await backupSend(h, { type: 'BACKUP_PREVIEW', text });
  assert.equal(result.ok, true, result.error); return result;
};
const backupRestore = (h, text, preview) => backupSend(h, { type: 'BACKUP_RESTORE', text, baseline: preview.baseline, checksum: preview.checksum });
test('strict guard backups round-trip, accept older setups and reject orphan selections', async () => {
  const site = 'guard.example';
  const h = harness({ popupBlockedDomains: [site] });
  const older = await backupExport(h);
  assert.equal(Object.hasOwn(JSON.parse(older).data.settings, 'strictGuardDomains'), false);
  assert.equal((await h.send({ type: 'SET_SITE_STRICT', domain: site, enabled: true })).ok, true);
  const strict = await backupExport(h);
  assert.deepEqual(JSON.parse(strict).data.settings.strictGuardDomains, [site]);
  for (const [text, enabled] of [[older, false], [strict, true]]) {
    const preview = await backupPreview(h, text);
    assert.deepEqual(preview.changes, ['Strict mode turned ' + (enabled ? 'on' : 'off') + ' for ' + site]);
    const restored = await backupRestore(h, text, preview);
    assert.equal(restored.ok, true, restored.error);
    assert.deepEqual(h.state.storage.strictGuardDomains, enabled ? [site] : []);
    assert.equal(h.state.dynamic.find(rule => rule.action.type === 'modifyHeaders')
      .action.responseHeaders[0].value.includes('allow-downloads'), !enabled);
  }
  const bad = JSON.parse(strict);
  bad.data.settings.popupBlockedDomains = [];
  const refused = await backupSend(h, { type: 'BACKUP_PREVIEW', text: JSON.stringify(bad) });
  assert.equal(refused.ok, false);
  assert.deepEqual(h.state.storage.strictGuardDomains, [site]);
});

test('strict guard backup preview, restore and reload keep repeated www labels scoped to the reviewed host', async () => {
  const h = harness(); await h.ready;
  const site = 'www.www.player.example.test';
  for (const host of [site, 'www.' + site, 'www.www.xn--bcher-kva.example']) {
    assert.equal(h.shared.normalizeDomain(host), host);
    assert.equal(h.shared.normalizeDomain(h.shared.normalizeDomain(host)), host);
  }
  assert.equal(h.shared.normalizeDomain('www.player.example.test'), 'player.example.test');
  assert.equal(h.shared.normalizeRequestHost('www.player.example.test'), 'www.player.example.test');
  const file = JSON.parse(await backupExport(h));
  file.data.settings.popupBlockedDomains = file.data.settings.strictGuardDomains = ['https://' + site + './watch'];
  const text = JSON.stringify(file), preview = await backupPreview(h, text);
  assert.ok(preview.changes.includes('Strict mode turned on for ' + site));
  const restored = await backupRestore(h, text, preview);
  assert.equal(restored.ok, true, restored.error);
  const restarted = harness(h.state.storage); await restarted.ready;
  for (const instance of [h, restarted]) {
    assert.deepEqual(instance.state.storage.strictGuardDomains, [site]);
    assert.deepEqual(instance.state.storage.popupBlockedDomains, [site]);
    const policy = instance.state.dynamic.find(rule => rule.action.type === 'modifyHeaders');
    assert.deepEqual(policy.condition.requestDomains, [site]);
    assert.equal(instance.shared.whitelistScope('other.player.example.test', policy.condition.requestDomains), '');
    assert.deepEqual((await backupPreview(instance, text)).changes, []);
  }
});

test('restore preview identifies appearance-only changes including equal-count website exceptions', async () => {
  const before = { mode: 'dark', accent: '#123456', websites: false, websiteExceptions: ['old.example', 'stable.example'] };
  const after = { ...before, accent: '#654321', websites: true, websiteExceptions: ['new.example', 'stable.example'] };
  const h = harness({ appearance: before });
  const file = JSON.parse(await backupExport(h));
  file.data.appearance = after;
  const text = JSON.stringify(file), preview = await backupPreview(h, text);
  assert.deepEqual(preview.changes, ['Accent color changed from #123456 to #654321', 'Darken websites turned on',
    'Website theme exception added new.example', 'Website theme exception removed old.example']);
  assert.deepEqual(h.state.storage.appearance, before);
  assert.equal((await backupRestore(h, text, preview)).ok, true);
  assert.deepEqual(h.state.storage.appearance, after);
  assert.deepEqual((await backupPreview(h, text)).changes, []);
});
test('restore preview discloses equal-count domain moves, filter replacements and protection switches', async () => {
  const h = harness({ customBlockedDomains: ['review.example'], customNetworkFilters: '||old.example^' });
  const file = JSON.parse(await backupExport(h));
  Object.assign(file.data.settings, { customBlockedDomains: [], allowedDomains: ['review.example'], customNetworkFilters: '||new.example^' });
  file.data.settings.rulesets.threats_ruleset = !file.data.settings.rulesets.threats_ruleset;
  file.data.updates.autoApply = !file.data.updates.autoApply;
  const preview = await backupPreview(h, JSON.stringify(file));
  assert.equal(preview.incoming.domains, preview.current.domains);
  assert.equal(preview.incoming.networkFilters, preview.current.networkFilters);
  for (const message of ['Always allowed review.example', 'Custom block removed review.example', 'Reported threat layer turned', 'Automatic userscript update installation turned']) {
    assert.ok(preview.changes.some(change => change.includes(message)), message);
  }
  assert.deepEqual(preview.filters, [{ label: 'Custom request filters', before: '||old.example^', after: '||new.example^' }]);
});
const backupScript = '// ==UserScript==\n// @name Backup fixture\n// @namespace tests\n// @match https://example.test/*\n// ==/UserScript==\nthrow new Error("not executed during restore");';
const savedSetup = h => clone(Object.fromEntries(Object.entries(h.state.storage).filter(([key]) => !['protectionError', 'threatStatus', 'communityStatus'].includes(key))));

test('full backup exports only portable settings and script data, and restores them in one verified write', async () => {
  const h = harness({ customBlockedDomains: ['saved.example'], customNetworkFilters: '||ads.example^', customCosmeticFilters: 'example.test##.ad',
    appearance: { mode: 'dark', accent: '#60a5fa', websites: true, websiteExceptions: ['example.test'] },
    userscriptUpdates: { schemaVersion: 1, autoApply: false, autoCheck: false, interceptLinks: false, scripts: {} },
    unrelatedSecret: 'not-in-a-backup', threatUpdateStatus: { marker: 'not-in-a-backup' } });
  await h.ready;
  const library = h.context.ModuleEngineBackup.restoredLibrary({ scripts: [{ source: backupScript, values: { greeting: '你好', count: 7 }, assets: null, sourceURL: null, tags: ['saved'] }] }, 3);
  library.enabled = true; library.scripts[0].enabled = true;
  h.state.storage.userscriptManager = clone(library);
  const text = await backupExport(h), file = JSON.parse(text);
  assert.ok(!text.includes('not-in-a-backup')); assert.ok(!text.includes(library.scripts[0].token));
  assert.ok(!text.includes(library.scripts[0].id)); assert.equal(file.data.userscripts.scripts[0].enabled, true);
  assert.equal(file.data.settings.customBlockedDomains[0], 'saved.example');
  assert.equal((await h.send({ type: 'UPDATE_SETTINGS', patch: { customBlockedDomains: ['later.example'], enabled: false } })).ok, true);
  h.state.storage.appearance = { mode: 'light', accent: '#c8f23a', websites: false, websiteExceptions: [] };
  h.state.storage.userscriptManager.scripts[0].values.count = 99;
  const beforeReview = savedSetup(h), preview = await backupPreview(h, text);
  assert.deepEqual(savedSetup(h), beforeReview, 'review writes nothing');
  assert.equal(preview.incoming.scripts[0].values, 2);
  const writes = [], set = h.api.storage.local.set;
  h.api.storage.local.set = async data => { writes.push(clone(data)); await set(data); };
  const result = await backupRestore(h, text, preview); assert.equal(result.ok, true, result.error);
  const restored = h.state.storage.userscriptManager;
  assert.equal(restored.enabled, false); assert.equal(restored.scripts[0].enabled, false);
  assert.equal(restored.scripts[0].values.count, 7); assert.equal(restored.scripts[0].source, backupScript);
  assert.notEqual(restored.scripts[0].id, library.scripts[0].id); assert.notEqual(restored.scripts[0].token, library.scripts[0].token);
  assert.deepEqual(h.state.storage.appearance, file.data.appearance);
  assert.deepEqual(h.state.storage.customBlockedDomains, ['saved.example']);
  assert.equal(h.state.storage.unrelatedSecret, 'not-in-a-backup');
  assert.ok(h.state.dynamic.some(rule => rule.condition.requestDomains?.includes('saved.example')));
  const combined = writes.filter(write => Object.hasOwn(write, 'userscriptManager'));
  assert.equal(combined.length, 1); assert.ok(combined[0].appearance && combined[0].userscriptUpdates && combined[0].customBlockedDomains);
  const reexport = JSON.parse(await backupExport(h));
  const expected = clone(file.data); expected.userscripts.enabled = false; expected.userscripts.scripts[0].enabled = false;
  assert.deepEqual(reexport.data, expected);
});

test('backup rejects other senders, malformed files, invalid settings and corrupted dependencies without a write', async () => {
  const h = harness(); await h.ready;
  for (const sender of [{ id: 'test', url: 'https://example.test/' }, { ...backupSender, id: 'foreign' },
    { ...backupSender, url: backupSender.url + '?other=1' }, { id: 'test', url: 'chrome-extension://test/src/ui/manager/manager.html' }]) {
    const result = await h.send({ type: 'BACKUP_EXPORT' }, sender); assert.equal(result.ok, false); assert.match(result.error, /Backup/);
  }
  const text = await backupExport(h), file = JSON.parse(text);
  const conflict = clone(file); conflict.data.settings.customBlockedDomains = ['example.test']; conflict.data.settings.allowedDomains = ['example.test'];
  const badLayer = clone(file); badLayer.data.settings.rulesets.ads_ruleset = 'true';
  const badAsset = clone(file);
  badAsset.data.userscripts.scripts = [{ source: backupScript.replace('// ==/UserScript==', '// @require https://example.test/lib.js\n// ==/UserScript=='),
    enabled: true, tags: [], sourceURL: null, values: {}, assets: [{ kind: 'require', url: 'https://example.test/lib.js', sha256: 'a'.repeat(64), mime: 'text/javascript', body: 'dm9pZCAwOw==' }] }];
  const before = savedSetup(h);
  for (const candidate of ['{}', '{', JSON.stringify({ ...file, version: 2 }), JSON.stringify(conflict), JSON.stringify(badLayer), JSON.stringify(badAsset)]) {
    const result = await backupSend(h, { type: 'BACKUP_PREVIEW', text: candidate }); assert.equal(result.ok, false, candidate);
    assert.deepEqual(savedSetup(h), before);
  }
});

test('restore refuses changed settings, values, appearance, update preferences or reviewed bytes', async () => {
  const h = harness(); await h.ready; const text = await backupExport(h);
  for (const change of [() => { h.state.storage.enabled = !h.state.storage.enabled; },
    () => { h.state.storage.appearance = { mode: 'dark' }; },
    () => { h.state.storage.userscriptUpdates = { schemaVersion: 1, autoCheck: false, interceptLinks: false, autoApply: false, scripts: {} }; },
    () => { h.state.storage.userscriptManager = { schemaVersion: 1, revision: 1, enabled: false, scripts: [] }; }]) {
    const preview = await backupPreview(h, text); change(); const before = savedSetup(h);
    const result = await backupRestore(h, text, preview); assert.equal(result.ok, false); assert.match(result.error, /after the review/);
    assert.deepEqual(savedSetup(h), before);
  }
  const preview = await backupPreview(h, text), file = JSON.parse(text); file.data.settings.enabled = !file.data.settings.enabled;
  const result = await backupRestore(h, JSON.stringify(file), preview); assert.equal(result.ok, false); assert.match(result.error, /after the review/);
});

for (const failure of ['reject', 'partial', 'ignored', 'native']) test('backup restore rolls back a ' + failure + ' failure and can retry', async () => {
  const h = harness({ customBlockedDomains: ['old.example'] }); await h.ready;
  const file = JSON.parse(await backupExport(h)); file.data.settings.customBlockedDomains = ['new.example']; file.data.appearance.mode = 'dark';
  const text = JSON.stringify(file), preview = await backupPreview(h, text), before = savedSetup(h), rules = clone(h.state.dynamic);
  const set = h.api.storage.local.set;
  let once = true;
  h.api.storage.local.set = async value => {
    if (Object.hasOwn(value, 'userscriptManager') && once) {
      once = false;
      if (failure === 'reject') throw new Error('Injected backup quota failure');
      if (failure === 'partial') { Object.assign(h.state.storage, clone(value)); throw new Error('Injected post-write failure'); }
      if (failure === 'ignored') { h.state.storage.appearance = clone(value.appearance); return; }
    }
    return set(value);
  };
  if (failure === 'native') h.state.faults.dynamic = 1;
  const result = await backupRestore(h, text, preview);
  assert.equal(result.ok, false); assert.deepEqual(savedSetup(h), before); assert.deepEqual(h.state.dynamic, rules);
  h.api.storage.local.set = set;
  const retry = await backupRestore(h, text, await backupPreview(h, text)); assert.equal(retry.ok, true, retry.error);
});

test('queued appearance edits cannot overwrite a restored appearance from a stale page', async () => {
  const h = harness(); await h.ready;
  const file = JSON.parse(await backupExport(h)); file.data.appearance.mode = 'dark';
  const text = JSON.stringify(file), preview = await backupPreview(h, text);
  let entered, finish;
  const waiting = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { finish = resolve; });
  const set = h.api.storage.local.set;
  h.api.storage.local.set = async value => { if (Object.hasOwn(value, 'userscriptManager')) { entered(); await gate; } return set(value); };
  const restoring = backupRestore(h, text, preview); await waiting;
  const oldAppearance = clone(h.context.ModuleEngineAppearance.DEFAULT);
  const editing = h.send({ type: 'SAVE_APPEARANCE', previous: oldAppearance, value: { ...oldAppearance, mode: 'light' } });
  finish(); assert.equal((await restoring).ok, true);
  const result = await editing; assert.equal(result.ok, false); assert.match(result.error, /another page/);
  assert.equal(h.state.storage.appearance.mode, 'dark');
});
