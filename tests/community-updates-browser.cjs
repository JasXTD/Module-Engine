/* Signed ad-list checks in an isolated browser. A loopback server serves
   throwaway-signed JSON compiled from local publisher fixtures.
   node tests/community-updates-browser.cjs [chrome|edge|firefox] [--headed]
   Node 22+; no packages. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const browserName = (process.argv[2] || 'chrome').toLowerCase();
const { chromium, firefox, prepareNativeExtension } = require('./browser-smoke.cjs');
const fixture = require('./community-update-fixture.cjs');
const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const NEWER = fixture.easyListVersion(1);

(async () => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), `blockads-list-updates-${browserName}-`));
  const extension = path.join(temporary, 'extension');
  await prepareNativeExtension(extension, browserName);
  const key = require('./threat-update-fixture.cjs').keyPair();
  const easylist = fixture.upstream('easylist', { version: NEWER }) + '\n127.0.0.1##.fresh-ad-slot\n127.0.0.1#@#.ADBAR\n';
  let served = fixture.feed(key, { texts: { easylist } });
  const grouped = browserName === 'firefox';
  if (grouped) {
    // Remove a single path while keeping its neighbor in the same native rule.
    const rules = JSON.parse(served['community.json']);
    const info = JSON.parse(served['community-info.json']);
    const index = rules.findIndex(rule => rule.condition.urlFilter === '||amazonaws.com/campaigns-ad/');
    assert.ok(index >= 0);
    rules.splice(index, 1);
    info.networkRules = rules.length;
    served = fixture.signFiles(key, { 'community.json': Buffer.from(JSON.stringify(rules)),
      'community-info.json': Buffer.from(JSON.stringify(info)), 'community-cosmetic.json': served['community-cosmetic.json'] });
  }
  const requests = [];
  let releaseLists;
  const pageReady = new Promise(resolve => { releaseLists = resolve; });
  const server = http.createServer(async (req, res) => {
    const list = /^\/lists\/([a-z-]+\.json)$/.exec(req.url)?.[1];
    if (list) {
      requests.push({ list, cookie: req.headers.cookie ?? null, referer: req.headers.referer ?? null });
      await pageReady;
      if (!served[list]) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(served[list]);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end('<!doctype html><title>List fixture</title><div class="fresh-ad-slot">Fresh ad</div><div class="ADBAR">Excepted by update</div><div id="normal">Normal content</div>');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  await fs.writeFile(path.join(extension, 'src/shared/update-config.js'),
    'globalThis.ModuleEngineUpdateConfig = ' + JSON.stringify({ adSource: origin + '/lists/', threatSource: '', keys: [key.jwk] }) + ';\n');
  const denied = [];
  const deny = http.createServer((req, res) => { denied.push(req.headers.host || req.url); res.writeHead(403, { Connection: 'close' }); res.end(); });
  deny.on('connect', (req, socket) => { denied.push(req.url); socket.on('error', () => {}); socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); });
  deny.on('clientError', (error, socket) => socket.destroy());
  deny.listen(0, '127.0.0.1'); await once(deny, 'listening');

  const evidence = { browser: browserName, origin, temporary, checks: [], requests, denied, startedAt: new Date().toISOString() };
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
    const state = () => send({ type: 'GET_STATE' });
    const match = url => browser.evaluate(`api.declarativeNetRequest.testMatchOutcome(${JSON.stringify({ url, type: 'script', initiator: 'https://fixture.example' })})`);
    const matched = async url => (await match(url)).matchedRules.map(rule => `${rule.rulesetId}:${rule.ruleId}`);
    const communityIds = (await browser.evaluate('api.runtime.getManifest().declarative_net_request.rule_resources.map(r => r.id)'))
      .filter(id => /^community_ruleset(?:_\d+)?$/.test(id));
    const communityMatch = match => communityIds.includes(match.split(':')[0]);
    const matchesRule = (matches, id) => matches.some(match => communityMatch(match) && match.endsWith(':' + id));
    const disabled = async () => (await Promise.all(communityIds.map(id =>
      browser.evaluate(`api.declarativeNetRequest.getDisabledRuleIds({ rulesetId: ${JSON.stringify(id)} })`)))).flat().sort((a, b) => a - b);
    const listIds = async () => (await browser.evaluate('api.declarativeNetRequest.getDynamicRules()')).filter(rule => rule.id > 1000000).map(rule => rule.id);

    const openPage = await browser.open(origin + '/before-update');
    const display = (page, selector) => browser.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).display`, page);
    await until('bundled generic CSS before the download', async () => (await display(openPage, '.ADBAR')) === 'none');
    check((await display(openPage, '.fresh-ad-slot')) !== 'none', 'the new site rule starts inactive');
    const switchedOff = [1, fixture.removedSingle.id];
    const added = [1000001, 1000002, 1000003];
    const paths = ['campaigns-ad', 'mailcache.appinthestore.com'].flatMap(file => ['', '.'].map(dot => 'https://amazonaws.com' + dot + '/' + file + '/probe'));
    if (grouped) {
      const groups = await Promise.all(paths.map(matched));
      const ordinary = await matched('https://amazonaws.com/ordinary');
      evidence.groupedPathMatches = { groups, ordinary };
      const row = groups[0].find(id => communityMatch(id) && !ordinary.includes(id) && groups.every(group => group.includes(id)));
      check(row, 'two paths and both DNS spellings share a native rule before the update');
      const id = Number(row.split(':')[1]);
      switchedOff.push(id);
      added.push(1250000 + id);
    }
    releaseLists();
    const installed = await until('the new profile to update its lists', async () => { const current = await state(); return current.communityStatus?.source === 'update' && current; });
    check(installed.settings.communityListUpdates === true, 'automatic filter-list updates are on in a new profile');
    check(JSON.stringify(requests.map(request => request.list).sort()) === JSON.stringify(Object.keys(served).sort()), 'only the signed manifest and changed project assets were downloaded');
    check(requests.every(request => request.cookie === null && request.referer === null), 'list downloads carry no cookies or referrer');
    check(installed.communityStatus.lists[0].version === NEWER && installed.communityStatus.updates.result === 'installed', 'the newer EasyList is installed');
    check(JSON.stringify(installed.communityStatus.changed) === JSON.stringify({ disabled: switchedOff.length, added: 3 }), 'the UI counts source changes independently of native groups');
    evidence.switchedOff = await disabled();
    check(JSON.stringify(evidence.switchedOff) === JSON.stringify(switchedOff), 'the browser switched off exactly the bundled rules the new list dropped');
    check(JSON.stringify((await listIds()).sort((a, b) => a - b)) === JSON.stringify(added), 'the browser holds the added rules in their own ID range');
    const enabled = await browser.evaluate('api.declarativeNetRequest.getEnabledRulesets()');
    check(communityIds.includes('community_ruleset') && communityIds.every(id => enabled.includes(id)), 'every bundled community ruleset stays on');
    const neighbour = fixture.bundledRules[0].condition.requestDomains.find(host => host !== fixture.REMOVED_HOST), elsewhere = fixture.bundledRules[1].condition.requestDomains[0];
    check((await matched(`https://${fixture.ADDED_HOST}/ad.js`)).includes('_dynamic:1000002'), 'a domain added upstream is blocked');
    if (browserName === 'firefox') {
      const groups = await Promise.all(paths.map(matched));
      check(groups.every((matches, i) => matches.includes('_dynamic:' + added.at(-1)) === (i >= 2) &&
        !matchesRule(matches, switchedOff.at(-1))), 'both spellings of the removed path disappear and its neighbor stays blocked');
      check((await matched(`https://${fixture.ADDED_HOST}./ad.js`)).includes('_dynamic:1000002'), 'a signed addition also blocks the dotted hostname');
      check(!(await matched(`https://${fixture.REMOVED_HOST}./ad.js`)).some(id => communityMatch(id) || id.startsWith('_dynamic:100000')),
        'the removed dotted hostname is no longer blocked');
    }
    check(!(await matched(`https://${fixture.REMOVED_HOST}/ad.js`)).some(rule => communityMatch(rule) || rule.startsWith('_dynamic:100000')), 'a domain removed upstream is no longer blocked by the lists');
    check((await matched(`https://${neighbour}/ad.js`)).includes('_dynamic:1000001'), 'the rest of its bundled chunk stays blocked through the re-added rule');
    check(matchesRule(await matched(`https://${elsewhere}/ad.js`), 2), 'untouched bundled rules still block');
    check(!matchesRule(await matched(`https://pattern.example/x${fixture.removedSingle.condition.urlFilter}1`), fixture.removedSingle.id), 'a pattern removed upstream no longer matches');
    check((await matched(`https://pattern.example/x${fixture.ADDED_PATTERN}gif`)).includes('_dynamic:1000003'), 'a pattern added upstream matches');

    const page = await browser.open(origin + '/page');
    for (const tab of [openPage, page]) {
      await until('updated site hiding and generic exception', async () =>
        (await display(tab, '.fresh-ad-slot')) === 'none' && (await display(tab, '.ADBAR')) !== 'none');
      check((await display(tab, '#normal')) !== 'none', 'the updated rules apply selectively in ' + (tab === openPage ? 'an already-open page' : 'a new page'));
    }

    const lists = await browser.open(await browser.evaluate("api.runtime.getURL('src/ui/lists/lists.html')"));
    const text = id => browser.evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`, lists);
    await until('the Rules page to show the updated lists', async () => (await text('filterListsStatus')).includes(`updated: ${switchedOff.length} bundled rules switched off, 3 added`));
    check((await text('filterListsStatus')).startsWith(`EasyList ${NEWER}, EasyList China`), 'The Rules page names the versions in use');
    const ublockDate = fixture.ublockModified.split(' ').slice(0, 3).join(' ');
    const details = await text('filterListsStatus');
    check(details.includes('EasyPrivacy') && fixture.catalog.lists.filter(list => list.id.startsWith('ublock-'))
      .every(list => details.includes(list.title + ' of ' + ublockDate)), 'The Rules page names EasyPrivacy and dates all four uBlock snapshots');
    check((await text('filterListsCheck')).includes('installed newer lists'), 'The Rules page reports the installed update');
    check((await text('filterListsCheck')).includes('age of these signed list snapshots could not be verified'),
      'successful verification does not imply freshness when source dates are missing');
    check(await browser.evaluate("document.getElementById('communityListUpdates').checked", lists), 'The Rules page shows automatic updates on');
    const point = await browser.evaluate("(() => { const node = document.getElementById('checkFilterLists'); node.scrollIntoView({ block: 'center' }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2, disabled: node.disabled }; })()", lists);
    check(!point.disabled, 'Check for updates is available');
    await browser.clickAt(point.x, point.y, lists);
    await until('the check to finish', async () => (await text('filterListsCheck')).includes('returned no newer signed revision.'));
    check(requests.length === 5 && requests.at(-1).list === fixture.manifestName, 'Check for updates fetches only the current manifest');
    await until('the popup line', () => browser.evaluate("document.getElementById('communityStatus').textContent.includes('· updated')"));
    check(await browser.evaluate("/^EasyList \\+ 6 more · [\\d,]+ rules · .+ · updated$/.test(document.getElementById('communityStatus').textContent)"), 'the popup says the lists were updated');

    await send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: false } } });
    check((await listIds()).length === 0 && !(await matched(`https://${fixture.ADDED_HOST}/ad.js`)).length, 'switching Community lists off removes the added rules');
    await send({ type: 'UPDATE_SETTINGS', patch: { rulesets: { community_ruleset: true } } });
    check((await listIds()).length === added.length && (await matched(`https://${fixture.ADDED_HOST}/ad.js`)).includes('_dynamic:1000002'), 'switching it back on restores them without a download');
    check(requests.length === 5, 'no download while switching or opening pages');
    const popupUrl = await browser.evaluate("api.runtime.getURL('src/ui/popup/popup.html')");
    const reloaded = await browser.open('data:text/html,<title>Reload fixture</title>');
    if (browserName === 'firefox') {
      await browser.evaluate('(api.runtime.reload(), true)').catch(error => {
        if (!/target closed|execution context|no such frame|context.*destroyed/i.test(String(error))) throw error;
      });
    } else {
      assert.equal((await browser.send('Extensions.loadUnpacked', { path: extension })).id, browser.id);
    }
    await until('a single automatic manifest request after extension reload', async () => {
      if (await browser.evaluate('location.href', reloaded) !== popupUrl) await browser.navigate(reloaded, popupUrl);
      const state = await browser.evaluate("api.runtime.sendMessage({ type: 'GET_STATE' })", reloaded);
      return requests.length >= 6 && state.communityStatus?.updates.result === 'current';
    });
    check(requests.length === 6 && requests.at(-1).list === fixture.manifestName, 'one reload fetched exactly one manifest');
    if (browserName !== 'firefox') {
      check((await browser.close()).closed, 'the disposable browser closed before restart');
      browser = await chromium(extension, path.join(temporary, 'profile'), deny.address().port, { headless: !process.argv.includes('--headed') });
      await until('one automatic manifest request after a full restart', () => browser.evaluate("typeof currentSettings !== 'undefined' && currentSettings !== null && !busy").then(ready => ready && requests.length >= 7));
      check(requests.length === 7 && requests.at(-1).list === fixture.manifestName, 'one browser restart fetched exactly one manifest');
    }

    check(!denied.some(entry => /easylist|adblockplus|github(?:usercontent)?\.com|ublockorigin/i.test(entry)), 'neither a publisher nor the public project feed was contacted');
    check(!browser.events.some(event => event.method === 'Runtime.exceptionThrown' || (event.method === 'log.entryAdded' && event.params.level === 'error')),
      'no uncaught errors in the extension pages');
    evidence.success = true;
  } catch (error) {
    evidence.error = error.stack || String(error);
    process.exitCode = 1;
  } finally {
    releaseLists();
    if (browser) evidence.close = await browser.close().catch(error => ({ error: String(error) }));
    server.close(); deny.close();
    await fs.writeFile(path.join(temporary, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ browser: browserName, success: Boolean(evidence.success), checks: evidence.checks.length, requests: requests.length,
      denied: denied.length, error: evidence.error, evidence: path.join(temporary, 'evidence.json') }, null, 2));
  }
})();
