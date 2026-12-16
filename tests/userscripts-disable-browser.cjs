/* Firefox userscripts module shutdown, disposable profile and local pages only. */
'use strict';
const { EventEmitter, once } = require('node:events');

// Observe the real manager from the trusted change event to the unlocked switch.
function observeSwitch() {
  const input = document.getElementById('userscriptsEnabled');
  const status = document.getElementById('scriptsStatus');
  const times = window.disableUi = {};
  input.addEventListener('change', () => {
    const start = performance.now();
    const observer = new MutationObserver(() => {
      if (status.textContent === 'Pausing…' && input.disabled && input.indeterminate) times.pausing ??= performance.now() - start;
      if (status.textContent === 'Off' && !input.indeterminate && !input.checked) {
        times.off ??= performance.now() - start;
        if (!input.disabled) { times.unlocked = performance.now() - start; observer.disconnect(); }
      }
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
  }, { once: true, capture: true });
}

async function run({ b, manager, send, check, until, browse, scriptSource, fixtureState, evidence, click }) {
  const command = async message => {
    const result = await send(message);
    if (!result.ok) throw new Error(message.type + ': ' + result.error);
    return result;
  };
  const toggle = enabled => command({ type: 'MODULE_SET', id: 'userscripts', enabled });
  fixtureState.slowRequests = new EventEmitter();
  const samples = evidence.disables = [];
  await toggle(false);
  let installed = 0;
  for (const count of [2, 16]) {
    // Configure while paused. Only one script matches the measured page.
    for (; installed < count; installed++) {
      const source = scriptSource('Disable ' + installed,
        '// @grant GM.xmlHttpRequest\n// @connect self\n// @noframes\n',
        'GM.xmlHttpRequest({url:"/usnet/slow"+location.search,anonymous:true}).then(' +
        '()=>document.body.dataset.finished="loaded",e=>document.body.dataset.finished=e.message);')
        .replace('127.0.0.1/*', '127.0.0.1/disable-' + installed + '*');
      const saved = await command({ type: 'US_SAVE', source });
      const script = saved.scripts.find(s => s.id === saved.selectedId);
      await command({ type: 'US_ENABLE', id: script.id, revision: script.revision, enabled: true });
    }
    for (let i = 0; i < 6; i++) {
      await toggle(true);
      const label = count + ' scripts, trial ' + (i + 1);
      const hit = once(fixtureState.slowRequests, '/usnet/slow?' + samples.length, { signal: AbortSignal.timeout(10000) });
      const [page, [response]] = await Promise.all([browse('/disable-0?' + samples.length), hit]);
      check(label + ' has an active HTTP request', !response.destroyed && !response.writableEnded);
      const closed = new Promise(resolve => response.once('close', () => resolve(performance.now())));
      const start = performance.now();
      const result = await toggle(false);
      const elapsed = performance.now() - start;
      const abort = (await closed) - start;
      samples.push({ count, elapsed, abort, trace: result.disableTrace });
      check(label + ' confirms disable in under 3 s', result.enabled === false && elapsed < 3000);
      check(label + ' cancels before the deadline', !response.writableFinished && abort < 3000);
      check(label + ' closes the script request', /connection closed/i.test(await until('document.body.dataset.finished', page)));
      // Read the browser directly before a manager refresh can repair drift.
      const clean = await b.evaluate('Promise.all([browser.userScripts.getScripts(),browser.userScripts.getWorldConfigurations(),' +
        'browser.storage.local.get("userscriptManager")]).then(([scripts,worlds,state])=>' +
        '!scripts.some(s=>s.id.startsWith("blockads-user-"))&&!worlds.some(w=>w.worldId?.startsWith("blockads-user-"))' +
        '&&state.userscriptManager.enabled===false&&state.userscriptManager.scripts.length===' + count + ')', manager);
      check(label + ' has no registered user scripts or worlds and preserves the library', clean);
      await b.closePage(page);
    }
  }
  const ready = async () => {
    await toggle(true);
    await click('refresh');
    await until('!document.querySelector("#userscriptsEnabled").disabled&&document.querySelector("#userscriptsEnabled").checked');
    await b.evaluate('(' + observeSwitch.toString() + ')()', manager);
  };
  const finished = 'window.disableUi.unlocked !== undefined && window.disableUi';
  await ready();
  await click('userscriptsEnabled');
  const ui = evidence.switch = await until(finished);
  check('The manager shows pending before Off', ui.pausing <= ui.off);
  check('The manager confirms Off and unlocks within 3 s', ui.unlocked < 3000);
  if (process.argv.includes('--busy-page')) {
    // Separately hold one real content process longer than the normal deadline.
    // Check cancellation and pending feedback while Firefox cannot confirm removal.
    await ready();
    const active = once(fixtureState.slowRequests, '/usnet/slow?busy', { signal: AbortSignal.timeout(10000) });
    const [page, [response]] = await Promise.all([browse('/disable-0?busy'), active]);
    await b.front(manager);
    const closed = new Promise(resolve => response.once('close', () => resolve(performance.now())));
    const task = b.evaluate('(() => { const start = performance.now(); while (performance.now() - start < 3400) {} return performance.now() - start; })()', page);
    const start = performance.now();
    await click('userscriptsEnabled');
    const busy = evidence.busyPage = { abort: (await closed) - start };
    busy.pending = await b.evaluate('document.getElementById("scriptsStatus").textContent === "Pausing…" && ' +
      'document.getElementById("userscriptsEnabled").disabled && document.getElementById("userscriptsEnabled").indeterminate && ' +
      'document.getElementById("status").textContent.includes("Waiting for the browser")', manager);
    if (busy.pending) await b.screenshot(require('node:path').join(evidence.temp, 'pausing.png'), manager);
    busy.task = await task;
    busy.ui = await until(finished);
    check('Busy tab does not prevent cancellation', !response.writableFinished && busy.abort >= 0 && busy.abort < 3000);
    check('Busy tab keeps the switch pending, then confirms Off', busy.pending && busy.ui.pausing < 3000 && busy.ui.off <= busy.ui.unlocked);
    check('After the busy tab responds, the saved switch is off', await b.evaluate('browser.storage.local.get("userscriptManager").then(s=>s.userscriptManager.enabled===false)', manager));
    await b.closePage(page);
  }
  check('Blocking remains enabled', (await command({ type: 'GET_STATE' })).settings.enabled);
  check('No unexpected proxy errors', !evidence.proxyErrors.length);
}

// Optional timings around the actual browser promises. Only the disposable
// background script is instrumented. Record neither arguments nor results.
function traceHost(api, options) {
  let recording;
  function timed(area, prefix) {
    return new Proxy({}, { get(_, key) {
      const value = area[key];
      if (typeof value !== 'function') return value;
      return (...args) => {
        const log = recording;
        if (!log) return value.apply(area, args);
        const row = { step: prefix + key, start: performance.now() - log.at };
        log.rows.push(row);
        return value.apply(area, args).finally(() => { row.end = performance.now() - log.at; });
      };
    }});
  }
  const host = BlockAdsUserScripts.create(Object.create(api, {
    userScripts: { get() { return api.userScripts && timed(api.userScripts, ''); } },
    storage: { value: Object.create(api.storage, { local: { value: timed(api.storage.local, 'local.') } }) }
  }), options);
  return { ...host, async setEnabled(enabled) {
    if (enabled) return host.setEnabled(true);
    const log = recording = { at: performance.now(), rows: [] };
    try {
      const result = await host.setEnabled(false);
      return { ...result, disableTrace: { rows: log.rows, total: performance.now() - log.at } };
    } finally { recording = null; }
  }};
}
async function prepare(extension, evidence) {
  // Reuse the load benchmark's optional userscript-only baseline, keeping
  // the current manager, rules and fixtures identical across builds.
  await require('./userscripts-load-browser.cjs').prepare(extension, evidence);
  if (!process.argv.includes('--trace-disable')) return;
  const fs = require('node:fs/promises'), path = require('node:path'), { createHash } = require('node:crypto');
  const name = 'src/background/background.js', file = path.join(extension, name);
  const source = await fs.readFile(file, 'utf8');
  const modified = source.replace('BlockAdsUserScripts.create(api,', () => '(' + traceHost.toString() + ')(api,');
  if (source === modified) throw new Error('Userscript host not found');
  await fs.writeFile(file, modified);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  (evidence.fixtureOverrides ||= {})[name] = { sourceHash: hash(source), fixtureHash: hash(modified) };
}
module.exports = { run, prepare };
