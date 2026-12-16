// Use --load-only with an optional --baseline=<previous unpacked build>.
// Only swap the userscript modules. Both profiles keep identical blocking.
'use strict';
const fs = require('node:fs/promises'), path = require('node:path');
const { createHash } = require('node:crypto');
const { counts, measure } = require('./page-load-browser.cjs');
const { navigationContextError } = require('./browser-smoke.cjs');
async function prepare(extension, evidence) {
  const previous = process.argv.find(arg => arg.startsWith('--baseline='))?.slice('--baseline='.length);
  evidence.baseline = !!previous;
  const control = process.argv.find(arg => arg.startsWith('--control='));
  if (control) evidence.control = control.slice('--control='.length);
  if (!previous) return;
  for (const [file, sourceHash] of Object.entries(evidence.hashes)) {
    if (!file.startsWith('src/userscripts/')) continue;
    const bytes = await fs.readFile(path.join(previous, file));
    const fixtureHash = createHash('sha256').update(bytes).digest('hex');
    if (fixtureHash === sourceHash) continue;
    await fs.writeFile(path.join(extension, file), bytes);
    (evidence.fixtureOverrides ||= {})[file] = { sourceHash, fixtureHash };
  }
  if (!evidence.fixtureOverrides) throw new Error('Benchmark baseline is identical');
}
async function run({ b, manager, send, check, until, browse, scriptSource, port, evidence }) {
  const scripts = process.argv.includes('--many-scripts') ? 8 : 1;
  const markers = [];
  for (let i = 0; i < scripts; i++) {
    const marker = 'document.documentElement.dataset.running' + (i || '');
    const source = scriptSource('Load timing' + (i || ''), '// @grant GM_addStyle\n// @grant GM.xmlHttpRequest\n// @connect self\n',
      'GM_addStyle("article{color:#222}");' + marker + '=typeof GM.xmlHttpRequest;',
      '// @run-at document-end\n').replace('127.0.0.1/*', '127.0.0.1/1*');
    const saved = await send({ type: 'US_SAVE', source });
    if (!saved.ok) throw new Error(saved.error);
    const script = saved.scripts.find(item => item.id === saved.selectedId);
    check('Enabled matched script ' + (i + 1), (await send({ type:'US_ENABLE', id: script.id, revision: script.revision, enabled: true })).ok);
    markers.push(marker + '==="function"');
  }
  const rules = await b.evaluate('(globalThis.browser||chrome).declarativeNetRequest.getEnabledRulesets()', manager);
  check('Default filtering rules enabled', ['ads_ruleset','community_ruleset','trackers_ruleset'].every(id => rules.includes(id)));
  const page = await browse('/0');
  const samples = counts.map(() => []), milestones = counts.map(() => []);
  const visit = async (i, mode) => {
    const url = 'http://127.0.0.1:' + port + '/' + mode + '?' + i;
    await b.navigate(page, url);
    const deadline = Date.now() + 15000;
    for (;;) {
      const timing = await b.evaluate('location.href===' + JSON.stringify(url) +
        '&&window.loaded===' + (mode ? 16 : 1) + '&&(()=>{const n=performance.getEntriesByType("navigation")[0];' +
        'return n?.loadEventEnd && {responseStart:n.responseStart,domInteractive:n.domInteractive,' +
        'domContentLoaded:n.domContentLoadedEventEnd,load:n.loadEventEnd}})()', page)
        .catch(error => { if (!navigationContextError(error)) throw error; });
      if (timing) {
        if (mode === 1) await until(markers.join('&&'), page);
        if (i >= 0) {
          samples[mode].push(timing.load);
          milestones[mode].push(timing);
        }
        break;
      }
      if (Date.now() > deadline) throw new Error('Page did not complete ' + url);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  if (process.send) {
    // Paired runs alternate one load at a time across independent profiles.
    const { once } = require('node:events');
    for (;;) {
      const next = once(process, 'message');
      process.send('ready');
      const [sample] = await next;
      if (sample === 'done') break;
      if (sample === 'stop') throw new Error('The other browser profile stopped');
      await visit(sample.i, sample.mode);
    }
  } else await measure(visit);
  evidence.pageLoads = { counts, scripts, samples, milestones };
  check('Collected 24 loads per size after warmup', samples.every(series => series.length === 24 && series.every(ms => ms > 0)));
}
module.exports = { run, prepare };

// node tests/userscripts-load-browser.cjs chrome <previous unpacked folder> [--candidate-first]
async function paired(browser, directory) {
  if (!['chrome','edge','firefox'].includes(browser) || !directory) throw new Error('Choose a browser and baseline directory');
  const { fork } = require('node:child_process'), children = [];
  async function start(options) {
    const entry = browser === 'firefox' ? 'userscripts-firefox.cjs' : 'userscripts-browser.cjs';
    const child = fork(path.join(__dirname, entry), [browser, '--load-only', ...options], { windowsHide:true });
    const closed = new Promise(resolve => child.once('exit', code => resolve(code)));
    children.push({child,closed});
    function ready(message) {
      return new Promise((resolve,reject) => {
        const error = () => reject(new Error('Profile exited during load comparison'));
        child.once('exit',error);
        child.once('message',() => { child.off('exit',error); resolve(); });
        if (message) child.send(message);
      });
    }
    await ready();
    return (i,mode) => ready({i,mode});
  }
  let success = false;
  try {
    const profiles = directory === '--same-build'
      ? [['--control=first'], ['--control=second']] : [['--baseline=' + directory], []];
    if (process.argv.includes('--many-scripts')) for (const options of profiles) options.push('--many-scripts');
    if (directory !== '--same-build' && process.argv.includes('--candidate-first')) profiles.reverse();
    const first = await start(profiles[0]);
    const second = await start(profiles[1]);
    await measure(first, second);
    success = true;
  } finally {
    for (const { child } of children) if (child.connected) child.send(success ? 'done' : 'stop');
    for (const { closed } of children) if (await closed !== 0) process.exitCode = 1;
  }
}
if (require.main === module) paired(process.argv[2],process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
