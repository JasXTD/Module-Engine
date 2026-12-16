/* Offline native races. Only the disposable extension gets these test controls.
 * The shipped broker, userscript worlds, network and download APIs run normally. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { assets } = require('./userscripts-network-fixtures.cjs');

function controlledAPI(api) {
  let frame, unregister, failSave, received = 0, aborts = 0, removals = 0;
  const observe = message => {
    if (message.operation === 'request' || message.operation === 'download') received++;
    if (message.operation === 'abortRequest' || message.operation === 'abortDownload') aborts++;
    if (received === 8) frame?.batch?.resolve();
  };
  const gate = () => {
    const latch = Promise.withResolvers();
    return { ...latch, waiting: false };
  };
  async function wait(latch) {
    if (!latch) return;
    latch.waiting = true;
    const timer = setTimeout(() => latch.reject(new Error('Unreleased transfer test gate')), 15000);
    try { await latch.promise; } finally { clearTimeout(timer); latch.waiting = false; }
  }
  api.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== 'OFFLINE_TRANSFER_TEST' || sender.id !== api.runtime.id ||
        sender.url !== api.runtime.getURL('src/ui/manager/manager.html')) return false;
    if (message.step === 'arm') {
      if (!api.runtime.onUserScriptMessage.hasListener(observe)) api.runtime.onUserScriptMessage.addListener(observe);
      received = aborts = 0;
      frame = message.frame ? gate() : null;
      if (frame && message.abortBatch) frame.batch = Promise.withResolvers();
      unregister = gate();
      failSave = message.failSave;
    } else if (message.step === 'release') {
      frame?.batch?.resolve();
      frame?.resolve();
      unregister?.resolve();
      frame = unregister = null;
    }
    reply({ received, aborts, removals, frame: !!frame?.waiting, unregister: !!unregister?.waiting });
    return false;
  });
  // Native methods such as StorageArea.get require their original receiver.
  const override = (object, key, value) => new Proxy({}, { get(_, property) {
    if (property === key) return value;
    const native = object[property];
    return typeof native === 'function' ? native.bind(object) : native;
  } });
  const scripting = override(api.scripting, 'executeScript', async options => {
    const held = frame;
    const result = await api.scripting.executeScript(options);
    if (held?.batch) {
      // Trigger real aborts once the page check is held and all eight starts
      // have arrived. A round trip to the driver can outlast the scope deadline.
      const abort = held.batch.promise.then(() => {
        if (held !== frame || !held.waiting || !held.batch || received !== 8) return;
        held.batch = null;
        return api.scripting.executeScript({ target: options.target, injectImmediately: true,
          func: () => { document.dispatchEvent(new Event('offline-abort-batch')); } });
      });
      await Promise.all([wait(held), abort]);
    } else await wait(held);
    return result;
  });
  const local = override(api.storage.local, 'set', data => {
    if (failSave && data.userscriptManager) {
      failSave = false;
      throw new Error('Offline pause save failure');
    }
    return api.storage.local.set(data);
  });
  // The optional userScripts namespace becomes available after the manager grant.
  return Object.create(api, {
    scripting: { value: scripting },
    storage: { value: override(api.storage, 'local', local) },
    userScripts: { get() {
      const native = api.userScripts;
      return native && override(native, 'unregister', async options => {
        removals += options.ids.length;
        await wait(unregister);
        return native.unregister(options);
      });
    } }
  });
}

async function install(extension, evidence) {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  for (const name of ['manifest.json', 'src/background/background.js']) {
    const file = path.join(extension, name), original = await fs.readFile(file, 'utf8');
    let fixture;
    if (name === 'manifest.json') {
      // Headless Chromium has no interactive helper-permission prompt.
      const manifest = JSON.parse(original);
      manifest.optional_permissions = manifest.optional_permissions.filter(item => item !== 'downloads');
      manifest.permissions.push('downloads');
      fixture = JSON.stringify(manifest);
    } else {
      fixture = original.replace('BlockAdsUserScripts.create(api,', () =>
        'BlockAdsUserScripts.create((' + controlledAPI.toString() + ')(api),');
      if (fixture === original) throw new Error('Userscript host not found');
    }
    await fs.writeFile(file, fixture);
    (evidence.fixtureOverrides ||= {})[name] = { sourceHash: hash(original), fixtureHash: hash(fixture) };
  }
}

async function run({ b, manager, send, check, until, browse, scriptSource, fixtureState, temp, evidence }) {
  const runtime = '(globalThis.browser||chrome).runtime';
  const control = (step, extra) => send({ type: 'OFFLINE_TRANSFER_TEST', step, ...extra });
  const status = async condition => {
    try { await until(runtime + '.sendMessage({type:"OFFLINE_TRANSFER_TEST"}).then(s=>' + condition + ')'); }
    catch (error) { throw new Error(error.message + ' Last gate state: ' + JSON.stringify(await control('status'))); }
  };
  const begin = message => b.evaluate('void (globalThis.stopResult=' + runtime + '.sendMessage(' + JSON.stringify(message) + '))', manager);
  const finish = async () => {
    await control('release');
    return b.evaluate('globalThis.stopResult', manager);
  };
  const toggle = enabled => ({ type: 'MODULE_SET', id: 'userscripts', enabled });
  const set = (script, enabled) => ({ type: 'US_ENABLE', id: script.id, revision: script.revision, enabled });
  const enable = async script => {
    const result = await send(set(script, true));
    check('Enabled transfer fixture ' + script.metadata.name, result.ok);
    return result.scripts.find(item => item.id === script.id);
  };
  const installScript = async (name, mode = 'content') => {
    const source = scriptSource(name, '// @inject-into ' + mode + '\n// @grant GM.xmlHttpRequest\n// @grant GM.download\n// @connect 127.0.0.1\n',
      '(' + testScript.toString() + ')(' + JSON.stringify(name) + ');').replace('http://127.0.0.1/*', 'http://127.0.0.1/transfer-test*');
    const result = await send({ type: 'US_SAVE', source });
    check('Saved ' + name, result.ok);
    return enable(result.scripts.find(item => item.id === result.selectedId));
  };
  function testScript(name) {
    const data = document.body.dataset, jobs = new Map();
    document.addEventListener('offline-abort-batch', () => {
      for (const [key, job] of jobs) if (key.startsWith(name + 'Abort')) job.abort();
    });
    document.addEventListener(name, event => {
      const key = event.detail;
      const download = key.endsWith('File');
      const route = key.startsWith('slow') ? 'slow' : download ? 'bytes.bin' : 'json';
      const details = { url: '/usnet/' + route + '?' + key, anonymous: true,
        onloadend: () => { jobs.delete(key); data[key + 'Ends'] = String(Number(data[key + 'Ends'] || 0) + 1); } };
      const operation = download ? GM.download({ ...details, name: key + '.bin' }) : GM.xmlHttpRequest(details);
      jobs.set(key, operation);
      operation.then(() => { data[key] = 'loaded'; }, error => { data[key] = error.message; });
    });
    data[name] = 'ready';
  }
  fixtureState.slowRequests = new EventEmitter();
  let page;
  const open = async () => {
    page = await browse('/transfer-test');
    await until('document.body.dataset.alpha', page);
  };
  const start = (key, name = 'alpha') => b.evaluate('document.dispatchEvent(new CustomEvent("' + name + '",{detail:"' + key + '"}))', page);
  const inFlight = async (key, name) => {
    const hit = once(fixtureState.slowRequests, '/usnet/slow?' + key, { signal: AbortSignal.timeout(8000) });
    await start(key, name);
    const [response] = await hit;
    check(key + ' began on the local server', !response.destroyed && !response.writableEnded);
    return response;
  };
  const cancelled = async key => {
    const result = await until('document.body.dataset.' + key, page);
    check(key + ' cancelled once (' + result + ')', /paus|connection closed/i.test(result) &&
      await b.evaluate('document.body.dataset.' + key + 'Ends==="1"', page));
  };
  const disconnected = async (key, response) => {
    if (!response.destroyed) await once(response, 'close', { signal: AbortSignal.timeout(3000) });
    check(key + ' disconnected before unregister', !response.writableFinished);
    await cancelled(key);
  };
  const noHit = key => check(key + ' never reached the server', !fixtureState.hits.some(hit => hit.url.endsWith('?' + key)));
  const abortBatch = async name => {
    await until('document.body.dataset.' + name, page);
    await start(name + 'Ready', name);
    check(name + ' port ready before holding the frame', await until('document.body.dataset.' + name + 'Ready', page) === 'loaded');
    const keys = Array.from({ length: 8 }, (_, i) => name + 'Abort' + i + (i % 2 ? 'File' : 'Http'));
    await control('arm', { frame: true, abortBatch: true });
    try {
      await b.evaluate(JSON.stringify(keys) + '.forEach(detail=>document.dispatchEvent(new CustomEvent("' + name + '",{detail})))', page);
      await status('s.frame && s.received===8');
      await status('s.aborts===8');
    } finally { await control('release'); }
    // A later successful transfer confirms that the queue actually drained.
    await start(name + 'Drain', name);
    check(name + ' remains usable after eight aborts', await until('document.body.dataset.' + name + 'Drain', page) === 'loaded');
    check(name + ' settled each abort exactly once', await b.evaluate(JSON.stringify(keys) +
      '.every(k=>document.body.dataset[k]==="Request aborted." && document.body.dataset[k+"Ends"]==="1")', page));
    for (const key of keys) noHit(key);
  };
  const alpha = await installScript('alpha');
  const beforeAppend = (await control('status')).removals;
  const beta = await installScript('beta');
  const bridged = await installScript('bridged', 'page');
  check('Appending isolated and page scripts keeps the live registrations', (await control('status')).removals === beforeAppend);
  await open();
  await until('document.body.dataset.beta', page);
  await abortBatch('alpha');
  await abortBatch('bridged');
  check('Removed page bridge fixture', (await send({ type: 'US_DELETE', id: bridged.id, revision: bridged.revision })).ok);
  check('Only the page bootstrap and runner were removed', (await control('status')).removals === beforeAppend + 2);

  const active = await inFlight('slowRequest'), file = await inFlight('slowFile'), other = await inFlight('slowOther', 'beta');
  const stale = await send({ ...set(alpha, false), revision: alpha.revision - 1 });
  check('Stale control rejected without stopping live work', !stale.ok && !active.destroyed && !file.destroyed);
  await control('arm');
  await begin(set(alpha, false));
  await status('s.unregister');
  await disconnected('slowRequest', active);
  await disconnected('slowFile', file);
  other.end('other script');
  check('Other script completes during targeted pause', await until('document.body.dataset.slowOther', page) === 'loaded');
  const stopped = await finish();
  check('Target disabled', stopped.ok && !stopped.scripts.find(item => item.id === alpha.id).enabled);

  await control('arm', { frame: true });
  await start('deleting', 'beta');
  await status('s.frame');
  await begin({ type: 'US_DELETE', id: beta.id, revision: beta.revision });
  await status('s.unregister && s.frame');
  await cancelled('deleting');
  check('Deleted the other script', (await finish()).ok);
  noHit('deleting');
  await b.closePage(page);
  let current = await enable(stopped.scripts.find(item => item.id === alpha.id));
  await open();

  for (const type of ['US_SAVE', 'US_APPLY_SOURCE']) {
    const key = type === 'US_SAVE' ? 'slowSave' : 'slowUpdate';
    const http = await inFlight(key), download = await inFlight(key + 'File');
    const change = { type, id: current.id, revision: current.revision, source: current.source + '\n// reviewed edit' };
    if (type === 'US_APPLY_SOURCE') change.sourceURL = await b.evaluate('location.origin', page) + '/replacement.user.js';
    await control('arm');
    await begin(change);
    await status('s.unregister');
    await disconnected(key, http);
    await disconnected(key + 'File', download);
    const result = await finish();
    const replaced = result.scripts?.find(item => item.id === current.id);
    check(type + ' saved the replacement paused', result.ok && replaced?.enabled === false && replaced.source === change.source);
    await b.closePage(page);
    current = await enable(replaced);
    await open();
  }

  // Modern scripts can run before their native port is ready. Do not hold the
  // handshake's own frame check in place of the first transfer's check.
  await start('handshake');
  check('Re-enabled script has a ready port', await until('document.body.dataset.handshake', page) === 'loaded');
  await control('arm', { frame: true, failSave: true });
  await start('checking');
  await status('s.frame');
  await start('queued');
  await start('queuedFile');
  await status('s.frame && s.received===3');
  await begin(toggle(false));
  await status('s.unregister && s.frame');
  await start('during');
  await status('s.received===4');
  const failed = await finish();
  check('Save failed and the library rolled back', !failed.ok && /Offline pause save failure/.test(failed.error) && (await send({ type: 'US_LIST' })).active);
  for (const key of ['checking', 'queued', 'queuedFile', 'during']) {
    await cancelled(key);
    noHit(key);
  }
  await start('fresh');
  check('Fresh HTTP works after rollback', await until('document.body.dataset.fresh', page) === 'loaded');
  const downloads = () => b.evaluate('(globalThis.browser||chrome).downloads.search({}).then(items=>items.map(' +
    '({state,error,bytesReceived,totalBytes,exists,paused})=>({state,error,bytesReceived,totalBytes,exists,paused})))', manager);
  const started = performance.now();
  await start('freshFile');
  try {
    check('Fresh native download works after rollback', await until('document.body.dataset.freshFile', page) === 'loaded');
  } finally {
    evidence.freshDownload = { elapsedMs: performance.now() - started,
      serverHits: fixtureState.hits.filter(hit => hit.url.endsWith('?freshFile')).length, records: await downloads() };
  }
  const bytes = await fs.readFile(path.join(temp, 'exports', 'freshFile.bin'));
  check('Native download bytes match the fixture', bytes.equals(assets['/usnet/bytes.bin'][1]));

  // A manager click must not claim success during removal or after a failed save.
  const { clickManager } = require('./userscripts-compatibility.cjs');
  const click = selector => clickManager({ b, manager, until, evidence }, selector);
  await click('#refresh');
  const activeSwitch = 'document.getElementById("scriptsStatus").textContent === "Active" && ' +
    'document.getElementById("userscriptsEnabled").checked && !document.getElementById("userscriptsEnabled").disabled && ' +
    '!document.getElementById("userscriptsEnabled").indeterminate';
  await until(activeSwitch);
  await control('arm', { failSave: true });
  try {
    await click('#userscriptsEnabled');
    await status('s.unregister');
    check('Switch stays pending while unregister is held', await b.evaluate(
      'document.getElementById("scriptsStatus").textContent === "Pausing…" && ' +
      'document.getElementById("userscriptsEnabled").disabled && document.getElementById("userscriptsEnabled").indeterminate', manager));
  } finally { await control('release'); }
  await until('document.getElementById("status").textContent.includes("Offline pause save failure")');
  check('Failed pause restores the active, unlocked switch', await until(activeSwitch));

  const downloading = await inFlight('slowModuleFile');
  await control('arm', { frame: true });
  await start('pendingFile');
  await status('s.frame');
  await begin(toggle(false));
  await status('s.unregister && s.frame');
  await disconnected('slowModuleFile', downloading);
  await cancelled('pendingFile');
  check('Module stopped', (await finish()).ok);
  noHit('pendingFile');
  const history = await downloads();
  check('No cancelled transfer was handed to the native download manager', history.length === 1 && history[0].state === 'complete');
  const saved = await fs.readdir(path.join(temp, 'exports'));
  check('Only the successful download wrote a file', saved.length === 1 && saved[0] === 'freshFile.bin');
  check('Blocker remains enabled', (await send({ type: 'GET_STATE' })).settings.enabled);
  check('No unexpected proxy errors', evidence.proxyErrors.length === 0);
  await b.closePage(page);
}
module.exports = { install, run };
