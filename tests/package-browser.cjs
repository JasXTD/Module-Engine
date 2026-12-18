/* The release packages load and work as extensions, offline. Builds the store
   packages with scripts/package-extension.cjs, unpacks the one for this
   browser exactly as the archive holds it, and loads that copy in a disposable
   profile: the Chromium package in Chrome or Edge, the Firefox package in
   Firefox. Checks the installed manifest, the verified protection state, native
   blocking and the extension pages.

   node tests/package-browser.cjs [chrome|edge|firefox] [--headed] [--listed]

   Node 22+; no packages. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const browserName = (process.argv[2] || 'chrome').toLowerCase();
const { chromium, firefox } = require('./browser-smoke.cjs');
const { unzip } = require('../scripts/package-extension.cjs');
const root = path.resolve(__dirname, '..');
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const UPDATE_URL = 'https://raw.githubusercontent.com/owner/Module-Engine/main/updates/firefox/updates.json';
const listed = process.argv.includes('--listed');

async function verifyStoreLog(browser, send, until, check, temporary) {
  const log = await browser.open(await browser.evaluate("api.runtime.getURL('src/ui/log/log.html')"));
  const ui = expression => browser.evaluate(expression, log);
  await until('the store build Log', () => ui("!!document.querySelector('#entryCount').textContent"));
  check(await ui(`document.querySelector('#entryTable th:nth-child(2)').textContent === 'Type' &&
    document.querySelector('#kindFilter option').textContent === 'All types' &&
    !!document.querySelector('#entryTable .kind-event') && !document.querySelector('#ruleLogging').hidden &&
    document.querySelector('#blockedServers').hidden && !document.querySelector('#detailsToggle').checked`),
    'the store Log offers tab rule checks and detailed logging starts off');
  const reads = async () => (await send({ type: 'GET_LOG' })).entries;
  const toggle = async enabled => {
    await browser.front(log);
    const point = await ui(`(() => { const box = document.getElementById('detailsToggle');
      box.scrollIntoView({block:'center'}); const r = box.getBoundingClientRect(); return [r.x+r.width/2, r.y+r.height/2]; })()`);
    await browser.clickAt(...point, log);
    await until('detailed logging ' + enabled, async () => (await send({type:'GET_LOG'})).detailsEnabled === enabled);
  };
  const requests = [];
  const fixture = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'Content-Type':'text/html', 'Access-Control-Allow-Origin':'*', 'Cache-Control':'no-store' });
    res.end('<!doctype html><title>Store log fixture</title>');
  });
  fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening');
  try {
    const port = fixture.address().port, url = 'http://127.0.0.1:' + port + '/';
    const page = await browser.open(url);
    const fetchLocal = name => browser.evaluate(`fetch('http://localhost:${port}/${name}').then(r => r.status, () => false)`, page);
    check(await fetchLocal('allowed') === 200 && requests.includes('/allowed'), 'the local server is reachable before blocking');
    check((await send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'localhost' })).ok, 'the custom block is installed');
    check(await fetchLocal('before') === false && !requests.includes('/before'), 'blocking works with detailed logging off');
    await toggle(true);
    check(await fetchLocal('during?secret=1') === false && !requests.some(name => name.startsWith('/during')),
      'capture preserves blocking');
    await browser.front(log);
    await until('client entry through Live update', () => ui("!!document.querySelector('#entryTable .kind-client')"));
    const client = (await reads()).filter(entry => entry.kind === 'client');
    check(client.length === 1 && client[0].url === 'http://localhost:' + port + '/during' &&
      client[0].type === 'xmlhttprequest' && !client[0].layer && !client[0].ruleId &&
      !JSON.stringify(client).includes('secret') && await ui("document.querySelector('#entryTable').innerText.includes('Source unknown')"),
      'client blocks have redacted URLs, no ownership and no pre-opt-in entries');
    await toggle(false);
    check(await fetchLocal('after') === false && !requests.includes('/after'), 'turning off logging keeps blocking active');
    // The deny proxy prevents all external traffic even if the bundled rule fails.
    await browser.evaluate("fetch('https://doubleclick.net/fixture.js', {mode:'no-cors'}).catch(() => null)", page);
    // Run the real toolbar action to grant activeTab on the fixture. The
    // browser-level tab target differs from its renderer page target.
    await browser.front(page);
    const { targetInfos } = await browser.send('Target.getTargets', { filter: [{type:'tab'}, {exclude:true}] });
    const tab = targetInfos.find(info => info.url === url);
    await browser.send('Extensions.triggerAction', { id: browser.id, targetId: tab.targetId });
    await until('the toolbar to import rule matches', async () => (await reads()).filter(e => e.kind === 'blocked').length >= 4, 10000);
    const confirmed = (await reads()).filter(e => e.kind === 'blocked');
    check(confirmed.length === 4 && confirmed.every(e => e.tabSite === '127.0.0.1' && Number.isInteger(e.ruleId) && !e.host && !e.url && !e.path) &&
      confirmed.filter(e => e.rulesetId === '_dynamic' && e.layer === 'Custom block').length === 3 &&
      confirmed.some(e => e.rulesetId === 'ads_ruleset' && e.layer === 'Ads') && (await reads()).filter(e=>e.kind==='client').length === 1,
      'the toolbar imports both native blocking layers without attaching observed URLs');
    await browser.front(log);
    await until('confirmed rules displayed', () => ui("document.querySelectorAll('#entryTable .kind-blocked').length === 4"));
    check(await ui(`document.querySelector('#blockedServers').hidden && !document.querySelector('#summaryTable button') &&
      document.querySelector('#entryTable').innerText.includes('Rule #1')`), 'rule IDs are visible with no inferred server or Allow control');
    for (const width of [1180, 380]) {
      await browser.send('Emulation.setDeviceMetricsOverride', {width, height:900, deviceScaleFactor:1, mobile:false}, log);
      await ui('window.scrollTo(0,0)');
      check(await ui('document.documentElement.scrollWidth <= innerWidth'), 'the store Log fits a ' + width + 'px viewport');
      const shot = await browser.send('Page.captureScreenshot', { format: 'png' }, log);
      await fs.writeFile(path.join(temporary, 'store-log-' + width + '.png'), Buffer.from(shot.data, 'base64'));
    }
    check(await ui(`(() => { const filter=document.getElementById('kindFilter'); filter.value='client';
      filter.dispatchEvent(new Event('change')); return document.querySelectorAll('#entryTable tbody tr').length===1 &&
      !!document.querySelector('#entryTable .kind-client'); })()`), 'the Client blocks filter separates unverified requests');
  } finally { fixture.close(); }
}

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), `blockads-package-${browserName}-`));
  const dist = path.join(temporary, 'dist'), extension = path.join(temporary, 'extension');
  execFileSync(process.execPath, [path.join(root, 'scripts/package-extension.cjs'), 'build', '--out', dist,
    ...(listed ? [] : ['--firefox-update-url', UPDATE_URL])], { stdio: 'pipe' });
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
  const target = browserName === 'firefox' ? 'firefox' : 'chromium';
  const archive = path.join(dist, `module-engine-${manifest.version}-${target}.zip`);
  const entries = unzip(await fs.readFile(archive));
  for (const [name, read] of entries) {
    await fs.mkdir(path.dirname(path.join(extension, name)), { recursive: true });
    await fs.writeFile(path.join(extension, name), read());
  }
  const denied = [];
  const deny = http.createServer((req, res) => { denied.push(req.headers.host || req.url); res.writeHead(403, { Connection: 'close' }); res.end(); });
  deny.on('connect', (req, socket) => { denied.push(req.url); socket.on('error', () => {}); socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); });
  deny.on('clientError', (error, socket) => socket.destroy());
  deny.listen(0, '127.0.0.1'); await once(deny, 'listening');
  const evidence = { browser: browserName, archive: path.basename(archive), temporary, checks: [], denied, startedAt: new Date().toISOString() };
  const check = (condition, description) => { assert.ok(condition, description); evidence.checks.push(description); };
  let browser;
  try {
    browser = await (browserName === 'firefox' ? firefox : chromium)(extension, path.join(temporary, 'profile'), deny.address().port,
      { headless: !process.argv.includes('--headed') });
    evidence.version = browser.version;
    const until = async (description, probe, timeout = 30000) => {
      const start = Date.now();
      for (;;) {
        const value = await probe().catch(() => false);
        if (value) return value;
        if (Date.now() - start > timeout) throw new Error('Timed out waiting for ' + description);
        await pause(150);
      }
    };
    await until('the popup state', () => browser.evaluate('typeof currentSettings !== "undefined" && currentSettings !== null && !busy'));
    const send = message => browser.evaluate(`api.runtime.sendMessage(${JSON.stringify(message)})`);
    const installed = await browser.evaluate('api.runtime.getManifest()');
    check(installed.version === manifest.version, `the installed package reports version ${manifest.version}`);
    if (target === 'chromium') {
      check(installed.browser_specific_settings === undefined && installed.background.scripts === undefined, 'the Chromium package carries no Firefox keys');
      check(installed.optional_permissions.includes('offscreen') && installed.minimum_chrome_version === manifest.minimum_chrome_version,
        'the Chromium package preserves offscreen access and its existing minimum version');
      check(![...installed.permissions, ...installed.optional_permissions].some(permission =>
        ['declarativeNetRequestFeedback', 'webRequestBlocking'].includes(permission)),
        'the Chromium store package excludes unpacked-only feedback and Firefox-only blocking permissions');
    } else {
      // Firefox reports every manifest field it knows, with null for absent ones.
      check(installed.background.service_worker == null && installed.minimum_chrome_version == null, 'the Firefox package carries no Chrome keys');
      check(!installed.optional_permissions.includes('offscreen') && installed.browser_specific_settings.gecko.strict_min_version === '142.0',
        'the Firefox package excludes Chromium-only offscreen access and requires Firefox 142');
      check((listed ? installed.browser_specific_settings.gecko.update_url == null : installed.browser_specific_settings.gecko.update_url === UPDATE_URL) &&
        installed.browser_specific_settings.gecko.id === manifest.browser_specific_settings.gecko.id,
        'the Firefox package keeps its add-on ID and uses the selected update channel');
      check(JSON.stringify(installed.browser_specific_settings.gecko.data_collection_permissions.required) === '["none"]' &&
        installed.browser_specific_settings.gecko.data_collection_permissions.optional.length === 3,
        'Firefox recognizes the optional MCP data declaration');
    }
    const state = await send({ type: 'GET_STATE' });
    check(state.ok && !state.error, 'the packaged background verifies its protection state');
    const enabled = (await browser.evaluate('api.declarativeNetRequest.getEnabledRulesets()')).sort();
    const community = installed.declarative_net_request.rule_resources.filter(item => /^community_ruleset(?:_\d+)?$/.test(item.id));
    const expected = ['ads_ruleset', 'trackers_ruleset', ...community.map(item => item.id)].sort();
    check(community[0]?.id === 'community_ruleset' && JSON.stringify(enabled) === JSON.stringify(expected), 'a new profile enables ads, trackers and all community rulesets, with Reported Threats off');
    if (target === 'firefox') {
      check(community.length >= 2, 'the listed Firefox build uses split community rules');
      // Firefox reports absolute moz-extension: URLs in the installed manifest.
      const packaged = JSON.parse(entries.get('manifest.json')()).declarative_net_request.rule_resources;
      const probes = community.map(({ id }) => {
        const rules = JSON.parse(entries.get(packaged.find(item => item.id === id).path)());
        const rule = rules.find(r => r.action.type === 'block' && r.condition.requestDomains && Object.keys(r.condition).length === 1);
        const url = 'https://' + rule.condition.requestDomains[0] + '/fixture.js';
        return async () => {
          const result = await browser.evaluate(`api.declarativeNetRequest.testMatchOutcome(${JSON.stringify({ url, type:'script', initiator:'https://fixture.example' })})`);
          return result.matchedRules.some(match => match.rulesetId === id && match.ruleId === rule.id);
        };
      });
      for (const value of [false, true]) {
        const result = await send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: value } } });
        const active = (await browser.evaluate('api.declarativeNetRequest.getEnabledRulesets()')).sort();
        assert.deepEqual(active, value ? expected : ['ads_ruleset', 'trackers_ruleset']);
        const matches = await Promise.all(probes.map(probe => probe()));
        check(result.ok && matches.every(hit => hit === value), 'community switch controls a real block in every Firefox part: ' + value);
      }
    }
    const match = await browser.evaluate(`api.declarativeNetRequest.testMatchOutcome(${JSON.stringify({ url: 'https://doubleclick.net/test.js', type: 'script', initiator: 'https://fixture.example' })})`);
    check(match.matchedRules.length > 0, 'packaged rules block a bundled ad host');
    if (target === 'chromium') await verifyStoreLog(browser, send, until, check, temporary);
    const expectedLists = require('../lists/community-lists.json').lists.map(list => list.id);
    assert.deepEqual(state.communityStatus.lists.map(list => list.id), expectedLists);
    check(expectedLists.length > 0 && state.communityStatus.source === 'bundled', 'the package reports all bundled lists in catalog order');
    const lists = await browser.open(await browser.evaluate("api.runtime.getURL('src/ui/lists/lists.html')"));
    await until('Rules page', () => browser.evaluate("Boolean(settings) && document.getElementById('filterListsStatus').textContent.includes('bundled with this version')", lists));
    check(true, 'The Rules page loads from the package and shows the bundled filter lists');
    const manager = await browser.open(await browser.evaluate("api.runtime.getURL('src/ui/manager/manager.html')"));
    await until('Modules & scripts', () => browser.evaluate("document.readyState === 'complete' && document.querySelectorAll('h1, h2').length > 0", manager));
    check(true, 'Modules & scripts loads from the package');
    const backup = await browser.open(await browser.evaluate("api.runtime.getURL('src/ui/backup/backup.html')"));
    await until('Backup & restore', () => browser.evaluate("document.readyState === 'complete' && Boolean(document.querySelector('h1'))", backup));
    const exported = await browser.evaluate("(globalThis.browser||chrome).runtime.sendMessage({type:'BACKUP_EXPORT'})", backup);
    check(exported.ok && JSON.parse(exported.text).format === 'module-engine-backup', 'the released Backup page exports through its authorized background');
    if (browser.consoleErrors) {
      evidence.extensionErrors = await browser.consoleErrors();
      check(evidence.extensionErrors.length === 0, 'no Firefox extension errors in the packaged build');
    }
    check(!browser.events.some(event => event.method === 'Runtime.exceptionThrown' || (event.method === 'log.entryAdded' && event.params.level === 'error')),
      'no uncaught errors in the extension pages');
    evidence.success = true;
  } catch (error) {
    evidence.error = error.stack || String(error);
    process.exitCode = 1;
  } finally {
    if (browser) evidence.close = await browser.close().catch(error => ({ error: String(error) }));
    deny.close();
    await fs.writeFile(path.join(temporary, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ browser: browserName, archive: evidence.archive, success: Boolean(evidence.success), checks: evidence.checks.length,
      error: evidence.error, evidence: path.join(temporary, 'evidence.json') }, null, 2));
  }
})();
