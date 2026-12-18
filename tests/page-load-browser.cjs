// node tests/page-load-browser.cjs <chrome|edge|firefox> <unpacked> [other-unpacked] [--lockdown-first|--lockdown-second]
// Compare fresh profiles offline. Timing comes from the page, not CDP round trips.
'use strict';
const { chromium, firefox, navigationContextError } = require('./browser-smoke.cjs');
const fs = require('node:fs/promises'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const counts = [12, 600, 2200];
const pages = counts.map((count, index) => '<!doctype html><meta charset=utf-8><title>Local workload</title>' +
  '<style>article{display:flex;gap:12px} main{display:grid;grid-template-columns:repeat(3,1fr)}</style>' +
  '<main>' + '<article><a href="/watch">Watch</a><p>Related video</p><button>Play</button></article>'.repeat(count) + '</main>' +
  Array.from({length:index ? 16 : 1}, (_, i) => '<script defer src="/asset/' + i + '"></script>').join(''));
function serve(req, res) {
  const script = req.url.startsWith('/asset/');
  if (!script && !/^\/[012](?:\?|$)/.test(req.url)) return false;
  res.writeHead(200, {'cache-control':'no-store', 'content-type':script ? 'application/javascript' : 'text/html'});
  res.end(script ? 'window.loaded = (window.loaded || 0) + 1;' : pages[Number(req.url[1])] || '');
  return true;
}
const server = http.createServer((req,res) => { if (!serve(req,res)) res.end(); });
const deny = http.createServer((req, res) => { res.writeHead(403); res.end(); });
deny.on('connect', (_, socket) => socket.destroy());
async function withProfile(dir, port, proxy, run, lockdown = false) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'module-load-'));
  let browser;
  try {
    const started = Date.now();
    const launch = process.argv[2] === 'firefox' ? firefox : chromium;
    browser = await launch(path.resolve(dir), path.join(temp,'profile'), proxy);
    // Loading an unpacked extension can return before Chromium has installed
    // its static rules. Wait for the same verified state as the smoke tests.
    while (!await browser.evaluate('typeof currentSettings !== "undefined" && currentSettings !== null && !busy')) {
      if (Date.now() - started > 60000) throw new Error('Extension settings unavailable');
      await wait(25);
    }
    if (lockdown) {
      const verified = await browser.evaluate(`api.runtime.sendMessage({
        type:'SET_SITE_LOCKDOWN', domain:'127.0.0.1', enabled:true
      }).then(response => response.ok && response.settings.lockdownDomains.includes('127.0.0.1'))`);
      if (!verified) throw new Error('Lockdown was not enabled for the test site');
    }
    const enabled = await browser.evaluate('api.declarativeNetRequest.getEnabledRulesets()');
    if (['community_ruleset','ads_ruleset','trackers_ruleset'].some(id => !enabled.includes(id))) {
      throw new Error('Missing default rulesets ' + enabled);
    }
    const readyMs = Date.now() - started;
    const page = await browser.open('http://127.0.0.1:' + port + '/0');
    const samples = counts.map(() => []);
    await run(async (i, mode) => {
      const url = 'http://127.0.0.1:' + port + '/' + mode + '?' + i;
      await browser.navigate(page, url);
      const deadline = Date.now() + 10000;
      for (;;) {
        const time = await browser.evaluate('location.href === ' + JSON.stringify(url) +
          ' && window.loaded === ' + (mode ? 16 : 1) + ' && performance.getEntriesByType("navigation")[0]?.loadEventEnd', page)
          .catch(error => { if (!navigationContextError(error)) throw error; });
        if (time) { if (i >= 0) samples[mode].push(time); break; }
        if (Date.now() > deadline) throw new Error('Incomplete load ' + url);
        await wait(10);
      }
    });
    console.log(JSON.stringify({dir, lockdown, version:browser.version.product || browser.version.browserVersion, enabled, readyMs, counts, samples:samples.map(times => times.map(t => +t.toFixed(1)))}));
  } finally {
    try { await browser?.close(); }
    finally { await fs.rm(temp, {recursive:true, force:true, maxRetries:5}); }
  }
}
async function measure(first, second) {
  // Only one navigation at a time. Switch the leading profile every round
  // so both builds see similar machine load, warmup and idle times.
  const order = second ? [first, second] : [first];
  for (let i = -4; i < 24; i++) {
    for (const mode of counts.keys()) for (const visit of order) await visit(i, mode);
    order.reverse();
  }
}
module.exports = { serve, counts, measure };
if (require.main === module) (async () => {
  const dirs = process.argv.slice(3);
  const lockdown = ['--lockdown-first', '--lockdown-second'].includes(dirs.at(-1)) ? dirs.pop() : null;
  if (lockdown && dirs.length !== 2) throw new Error('Lockdown comparison requires two unpacked builds');
  if (!dirs.length || dirs.length > 2) throw new Error('Supply one or two unpacked extension directories');
  const port = await listen(server), proxy = await listen(deny);
  try {
    await withProfile(dirs[0], port, proxy, first => dirs[1]
      ? withProfile(dirs[1], port, proxy, second => measure(first, second), lockdown === '--lockdown-second')
      : measure(first), lockdown === '--lockdown-first');
  }
  finally { server.close(); deny.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
