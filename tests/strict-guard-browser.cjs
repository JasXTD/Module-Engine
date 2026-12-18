/* Visible links in a cross-origin loopback iframe. Use browser-smoke.cjs <browser> --strict-guard-only. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const csv = 'item,count\nsample,1\n';

function serve(req, res) {
  if (req.url === '/guard/worker/sw.js') {
    res.setHeader('Content-Type', 'text/javascript');
    res.end(`
      const page = mode => new Response('<!doctype html><title>' + mode + '</title>' +
        '<a id="help" target="_blank" rel="noopener" href="/guard/help/' + mode + '"><span>Open help</span></a> ' +
        '<a id="save" download href="/guard/save/' + mode + '">Save sample CSV</a> ' +
        '<form action="/guard/form/' + mode + '"><button id="submit" formtarget="other">Send to a new window</button></form>' +
        '<iframe id="choices" width="310" height="138" style="border:0;display:block" src="http://localhost:${req.socket.localPort}/guard/frame/' + mode + '"></iframe>' +
        '<a id="next" href="/guard/next/' + mode + '">Continue in this tab</a>',
        { headers: { 'Content-Type': 'text/html' } });
      self.addEventListener('install', event => event.waitUntil(
        caches.open('guard').then(cache => cache.put('/guard/worker/cached', page('cached')))));
      self.addEventListener('fetch', event => {
        const path = new URL(event.request.url).pathname;
        if (path === '/guard/worker/generated') event.respondWith(page('generated'));
        if (path === '/guard/worker/cached') event.respondWith(caches.match(event.request));
      });
    `);
    return true;
  }
  const match = /^\/guard\/(page|frame|help|save|next|ready|clicked-help|clicked-save)\/(standard|strict|restored|dotted|paused|generated|cached)$/.exec(req.url);
  if (!match) return false;
  const [, route, mode] = match;
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'POST') {
    res.writeHead(204); res.end(); return true;
  }
  if (route === 'save') {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="sample-${mode}.csv"`);
    res.end(csv);
    return true;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  const port = req.socket.localPort;
  if (route === 'page') {
    res.end(`<!doctype html><title>Local site</title>
      <iframe id="choices" title="Choices" width="310" height="138" style="border:0;display:block" src="http://localhost:${port}/guard/frame/${mode}"></iframe>
      <a id="next" href="/guard/next/${mode}">Continue in this tab</a>`);
  } else if (route === 'frame') {
    res.end(`<!doctype html><title>Local choices</title><style>body{margin:0}a{display:block;line-height:42px;width:240px}</style>
      <a id="help" href="/guard/help/${mode}" target="_blank" rel="noopener">Open help in another tab</a>
      <a id="save" href="/guard/save/${mode}" download="sample-${mode}.csv">Save sample CSV</a>
      <script>requestAnimationFrame(() => navigator.sendBeacon('/guard/ready/${mode}'));
      document.addEventListener('click', event => {
        if (event.isTrusted && event.target.id) navigator.sendBeacon('/guard/clicked-' + event.target.id + '/${mode}');
      }, true);</script>`);
  } else {
    res.end('<!doctype html><title>Local destination</title>');
  }
  return true;
}

// Use native pointer input for both extension controls and the links under test.
async function coordinates(selector, frameRow) {
  const element = document.querySelector(selector);
  element.scrollIntoView({ block: 'center', behavior: 'instant' });
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  const box = element.getBoundingClientRect();
  // The cross-origin frame has two 240 by 42 pixel links starting at (0, 0).
  const point = frameRow === null ? [box.x + box.width / 2, box.y + box.height / 2] : [box.x + 120, box.y + (frameRow + .5) * 42];
  if (!element.contains(document.elementFromPoint(...point))) throw new Error('Control is outside the pointer target: ' + selector);
  return point;
}

async function verify({ browser, until, check, send, origin, requests, downloadDirectory, temporary }) {
  const popup = browser.popup;
  const wait = (expression, target = popup) => until(browser, expression, target);
  const click = async (selector, target = popup, frameRow = null) => {
    await browser.front(target);
    const [x, y] = await browser.evaluate(`(${coordinates})(${JSON.stringify(selector)},${frameRow})`, target);
    await browser.clickAt(x, y, target);
  };
  const saved = async mode => {
    // Firefox may reserve the original name and finish as sample-name(1).csv.
    const name = new RegExp('^sample-' + mode + '(?: ?\\(\\d+\\))?\\.csv$');
    for (const file of await fs.readdir(downloadDirectory)) {
      if (!name.test(file)) continue;
      try { if (await fs.readFile(path.join(downloadDirectory, file), 'utf8') === csv) return true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return false;
  };
  const screenshot = async (name, page) => {
    const file = path.join(temporary, name + '.png');
    if (!browser.send) return browser.screenshot(file, page);
    const shot = await browser.send('Page.captureScreenshot', { format: 'png' }, page);
    await fs.writeFile(file, Buffer.from(shot.data, 'base64'));
  };
  const frameOrigin = 'http://localhost:' + new URL(origin).port;
  const helpOpened = (mode, host = frameOrigin) => browser.evaluate(`api.tabs.query({}).then(tabs => tabs.some(tab => tab.url === ${JSON.stringify(`${host}/guard/help/${mode}`)}))`);
  async function waitForResult(observed, label) {
    const deadline = Date.now() + 10000;
    do {
      if (await observed()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw new Error('Timed out: ' + label + '. Fixture requests: ' + requests.filter(url => url.startsWith('/guard/')).join(', '));
  }

  async function clickFrameLinks(page, mode) {
    await browser.front(page);
    await waitForResult(() => requests.includes('/guard/ready/' + mode), 'visible iframe in ' + mode);
    for (const [index, id] of ['help', 'save'].entries()) {
      if (browser.clickFrameLink) await browser.clickFrameLink(page, frameOrigin + '/guard/frame/' + mode, '#' + id);
      else await click('#choices', page, index);
      await waitForResult(() => requests.includes('/guard/clicked-' + id + '/' + mode), 'trusted click on ' + id + ' in ' + mode);
      check(true, `${mode}: the cross-origin iframe received a trusted click on ${id}`);
    }
  }

  async function tryLinks(mode, topOrigin = origin) {
    const page = await browser.open(`${topOrigin}/guard/page/${mode}`);
    try {
      if (mode === 'standard' || mode === 'paused') {
        const blocked = await browser.evaluate(`(async () => {
          const child = document.createElement('iframe');
          child.srcdoc = '<p>Nested content</p>';
          const loaded = new Promise(resolve => child.addEventListener('load', resolve, { once: true }));
          const index = frames.length;
          document.body.append(child);
          await loaded;
          try { return frames[index].open('', '_self') === null; }
          finally { child.remove(); }
        })()`, page);
        check(blocked === (mode === 'standard'), mode + ': the frame collection respects the popup switch for a srcdoc child');
      }
      await clickFrameLinks(page, mode);
      // Allow the positive download control to finish before unloading its frame.
      if (mode !== 'strict' && mode !== 'dotted') {
        await waitForResult(async () => await helpOpened(mode) && await saved(mode), 'help tab and sample file in ' + mode);
        check(requests.includes('/guard/help/' + mode) && await helpOpened(mode), `${mode}: the visible link opened its own tab`);
        check(await saved(mode), `${mode}: the browser saved the expected CSV bytes`);
      }
      await click('#next', page);
      await wait(`location.pathname === '/guard/next/${mode}'`, page);
      check(requests.includes('/guard/next/' + mode), `${mode}: an ordinary same-tab link reached its destination`);
    } catch (error) {
      await screenshot('failed-' + mode, page);
      throw error;
    } finally { await browser.closePage(page); }
  }

  // Load the popup document with the fixture active, just as toolbar invocation
  // selects the current site. Subsequent pointer clicks exercise its shipped handlers.
  const home = await browser.open(`${origin}/guard/next/standard`);
  await browser.front(home);
  if (browser.send) {
    await browser.send('Emulation.setDeviceMetricsOverride', { width: 350, height: 600, deviceScaleFactor: 1, mobile: false }, popup);
  }
  await browser.reload(popup);
  await wait(`currentDomain.textContent === '127.0.0.1' && !togglePopups.disabled`);
  check(await browser.evaluate('strictGuardRow.hidden && !togglePopups.checked'), 'Strict mode is off and hidden on a new site');
  await click('#togglePopups');
  await wait('togglePopups.checked && !strictGuardRow.hidden && !toggleStrictGuard.disabled');
  check(await browser.evaluate(`!toggleStrictGuard.checked && strictGuardRow.getBoundingClientRect().bottom <= document.querySelector('.scroll').getBoundingClientRect().bottom`),
    'enabling the standard guard reveals the unchecked Strict switch within the popup');
  await tryLinks('standard');

  // This already-open document has no Strict receiver. Hold the channel
  // open like a slow page, then deliver its answer after the setting changes.
  await browser.evaluate(`api.scripting.executeScript({ target: { tabId: activeTabId }, func: () => {
    const held = [];
    globalThis.moduleEngineStrictCoverage = () => new Promise(resolve => held.push(resolve));
    globalThis.releaseStrictTest = () => {
      for (const respond of held) respond({ host: location.hostname, limited: true });
      delete globalThis.moduleEngineStrictCoverage;
      return held.length;
    };
  }}).then(() => true)`);
  await click('#toggleStrictGuard');
  await wait('toggleStrictGuard.checked && !toggleStrictGuard.disabled && currentSettings.strictGuardDomains.includes("127.0.0.1")');
  check(await browser.evaluate("strictGuardScope.textContent.includes('Reload the page')"),
    'the saved selection does not claim to protect the already-open document');
  await browser.screenshot(path.join(temporary, 'strict-popup.png'));
  await click('#toggleStrictGuard');
  await wait('!toggleStrictGuard.checked && !toggleStrictGuard.disabled');
  check(await browser.evaluate("api.scripting.executeScript({target:{tabId:activeTabId},func:()=>globalThis.releaseStrictTest()}).then(rows=>rows[0]?.result>0)"),
    'a slow page did not prevent turning Strict mode off');
  check(await browser.evaluate("!strictGuardScope.classList.contains('warning')"),
    'late coverage results cannot restore an obsolete warning');
  await click('#toggleStrictGuard');
  await wait('toggleStrictGuard.checked && !toggleStrictGuard.disabled');
  await tryLinks('strict');

  await browser.evaluate("navigator.serviceWorker.register('/guard/worker/sw.js').then(() => true)", home);
  await wait("navigator.serviceWorker.getRegistration('/guard/worker/').then(reg => reg?.active?.state === 'activated')", home);
  for (const mode of ['generated', 'cached']) {
    const page = await browser.open(origin + '/guard/worker/' + mode);
    try {
      const info = await browser.evaluate(`({title:document.title, worker:!!navigator.serviceWorker.controller})`, page);
      check(info.title === mode && info.worker && !requests.includes('/guard/worker/' + mode),
        mode + ': service worker supplied the document without a network request');
      await browser.front(page);
      await browser.reload(popup);
      await wait("!busy && toggleStrictGuard.checked && strictGuardScope.textContent.includes('Limited protection')");
      check(await browser.evaluate("strictGuardScope.textContent.includes('service worker')"),
        mode + ': popup warns that service worker coverage is limited');
      if (mode === 'generated') await browser.screenshot(path.join(temporary, 'strict-worker-popup.png'));
      await browser.evaluate(`(() => {
        window.actions = [];
        for (const type of ['click','submit']) document.addEventListener(type, event => {
          if (event.isTrusted && event.defaultPrevented) window.actions.push(event.type);
        });
      })()`, page);
      for (const selector of ['#help span', '#save', '#submit']) await click(selector, page);
      check((await browser.evaluate('window.actions', page)).join() === 'click,click,submit',
        mode + ': native new-tab, download and form actions were canceled');
      await browser.evaluate(`(() => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob(['sample'], {type: 'text/csv'}));
        link.download = 'sample-${mode}-generated.csv';
        link.click();
      })()`, page);
      await clickFrameLinks(page, mode);
      await click('#next', page);
      await wait(`location.pathname === '/guard/next/${mode}'`, page);
      check(requests.includes('/guard/next/' + mode), mode + ': normal same-tab links still work');
      await browser.front(page);
      await browser.reload(popup);
      // Firefox can restore checkbox state before the new popup has loaded
      // settings. Require this document's verified snapshot and coverage probe.
      await wait("!!currentSettings && strictStatusFor===currentSettings && !busy && toggleStrictGuard.checked && strictGuardScope.textContent.includes('Also blocks')");
      check(true, mode + ': the worker warning clears on a network document');
      if (mode === 'generated') {
        // Substitute only the reported hostname in an isolated loopback tab.
        // Keep the actual popup query and its document-selection checks.
        check(await browser.evaluate(`(async () => {
          const hostname = activeHostname;
          try {
            activeHostname = 'example.test';
            await api.scripting.executeScript({ target: { tabId: activeTabId }, func: () => {
              globalThis.moduleEngineStrictCoverage = () => ({ host: 'www.example.test', limited: true });
            } });
            strictStatusFor = null;
            await showStrictCoverage(currentSettings, activeHostname, false);
            return strictGuardScope.textContent.includes('Limited protection');
          } finally { activeHostname = hostname; strictStatusFor = null; }
        })()`), 'a www hostname shows the limited-coverage warning for its normalized site');
      }
    } finally { await browser.closePage(page); }
  }

  const lists = await browser.open(await browser.evaluate('api.runtime.getURL("src/ui/lists/lists.html#listStrict")'));
  const row = '#listStrict tbody button';
  await wait(`document.querySelector('${row}') && !document.querySelector('${row}').disabled`, lists);
  check(await browser.evaluate(`document.querySelector('#listStrict tbody').textContent.includes('127.0.0.1')`, lists),
    'The Rules page shows the Strict selection made in the popup');
  if (browser.send) {
    await browser.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: false }, lists);
    await browser.evaluate('document.querySelector("#listStrict").scrollIntoView({block:"center",behavior:"instant"})', lists);
    check(await browser.evaluate('document.documentElement.scrollWidth <= innerWidth', lists), 'Strict mode fits the narrow Rules layout');
    await screenshot('strict-lists', lists);
  }
  await click(row, lists);
  await wait('!toggleStrictGuard.checked && togglePopups.checked && !toggleStrictGuard.disabled');
  await tryLinks('restored');
  for (const mode of ['generated', 'cached']) {
    check(!await helpOpened(mode, origin) && !await helpOpened(mode) && !requests.includes('/guard/help/' + mode) &&
      !requests.some(url => url.startsWith('/guard/form/' + mode)), mode + ': no new tab or form request from the page or its frame');
    check(!requests.includes('/guard/save/' + mode) && !(await fs.readdir(downloadDirectory)).some(file => file.includes('sample-' + mode)),
      mode + ': no download request or partial file from the page or its frame');
  }

  // Same worker, same links and real clicks after the user removed Strict mode.
  const ordinary = await browser.open(origin + '/guard/worker/generated');
  try {
    await click('#help', ordinary);
    await click('#save', ordinary);
    await waitForResult(async () => await helpOpened('generated', origin) && await saved('generated'), 'worker page after restoring standard mode');
    check(true, 'standard mode leaves the worker page’s visible links and download usable');
  } finally { await browser.closePage(ordinary); }

  const change = async message => {
    const result = await send(message);
    if (!result.ok) throw new Error(result.error);
  };
  const dotted = 'http://localhost.:' + new URL(origin).port;
  await change({ type: 'SET_SITE_STRICT', domain: 'localhost', enabled: true });
  await tryLinks('dotted', dotted);
  await change({ type: 'SET_SITE_PAUSED', domain: 'localhost', paused: true });
  await tryLinks('paused', dotted);
  // The positive controls give blocked operations time to settle. Check both
  // browser state and the local destination for each hostname spelling.
  for (const mode of ['strict', 'dotted']) {
    check(!requests.includes('/guard/help/' + mode) && !await helpOpened(mode), `${mode}: Strict mode prevented the new tab and its destination request`);
    check(!await saved(mode) && !(await fs.readdir(downloadDirectory)).some(file => file.includes('sample-' + mode)),
      `${mode}: Strict mode prevented the download, including partial files`);
  }

  await change({ type: 'SET_SITE_PAUSED', domain: 'planned.example', paused: true });
  await wait(`!busy && settings.whitelistedDomains.includes('planned.example')`, lists);
  await browser.evaluate('document.querySelector("#listStrict form input").value = "video.planned.example"', lists);
  await click('#listStrict form button', lists);
  await wait(`!busy && document.querySelector('#listStrict tbody').textContent.includes('video.planned.example')`, lists);
  check(await browser.evaluate(`document.querySelector('#listPopups tbody').textContent.includes('video.planned.example')`, lists),
    'adding a site before visiting saves both the standard and Strict guard for it');
  check(await browser.evaluate(`['listStrict','listPopups'].every(id => document.querySelector('#' + id + ' tbody').textContent.includes('Inactive · Paused on planned.example'))`, lists),
    'both lists explain the inactive setting under a paused parent');
  await browser.evaluate('document.querySelector("#listStrict").scrollIntoView({block:"center",behavior:"instant"})', lists);
  await screenshot('strict-paused', lists);
  await change({ type: 'SET_SITE_PAUSED', domain: 'planned.example', paused: false });
  await wait(`!busy && document.querySelector('#listStrict tbody').textContent.includes('Strict mode active')`, lists);
  await change({ type: 'SET_SITE_STRICT', domain: 'planned.example', enabled: true });
  await wait(`!busy && document.querySelector('#listStrict tbody').textContent.includes('Strict mode via planned.example')`, lists);
  await click('#listStrict button[aria-label="Remove video.planned.example"]', lists);
  await wait(`!busy && !settings.strictGuardDomains.includes('video.planned.example')`, lists);
  check(await browser.evaluate(`document.querySelector('#listPopups tbody').textContent.includes('Strict mode via planned.example')`, lists),
    'the remaining child row shows inherited Strict mode after removing the explicit entry');
  check((await send({ type: 'GET_LOG' })).entries.some(entry => entry.message.includes('Strict mode entry removed for video.planned.example (covered by planned.example)')),
    'the activity log reports the covering parent');
  await change({ type: 'UPDATE_SETTINGS', patch: { enabled: false } });
  await wait(`!busy && !settings.enabled`, lists);
  check(await browser.evaluate(`document.querySelector('#listStrict tbody').textContent.includes('Inactive · Protection paused')`, lists),
    'the master pause marks Strict entries inactive');
  await change({ type: 'UPDATE_SETTINGS', patch: { enabled: true } });
  await browser.closePage(lists);
  await browser.closePage(home);

  // Use the real backup transaction and the browser's hypothetical request
  // matcher. The test never resolves a fixture domain or visits a remote site.
  const backupPage = await browser.open(await browser.evaluate('api.runtime.getURL("src/ui/backup/backup.html")'));
  try {
    const backup = async message => {
      const result = await browser.evaluate(`(globalThis.browser || chrome).runtime.sendMessage(${JSON.stringify(message)})`, backupPage);
      if (!result.ok) throw new Error(result.error);
      return result;
    };
    const site = 'www.www.player.example.test';
    const file = JSON.parse((await backup({ type: 'BACKUP_EXPORT' })).text);
    file.data.settings.popupBlockedDomains = file.data.settings.strictGuardDomains = [site];
    const text = JSON.stringify(file);
    const preview = await backup({ type: 'BACKUP_PREVIEW', text });
    check(preview.changes.includes('Strict mode turned on for ' + site), 'the backup preview preserves repeated www labels');
    await backup({ type: 'BACKUP_RESTORE', text, baseline: preview.baseline, checksum: preview.checksum });
    const matches = host => browser.evaluate(`(async () => {
      const net = api.declarativeNetRequest;
      const { matchedRules } = await net.testMatchOutcome({ url: ${JSON.stringify('https://' + host + '/')}, type: 'main_frame' });
      const rules = await net.getDynamicRules();
      return matchedRules.some(match => match.rulesetId === '_dynamic' && rules.some(rule =>
        rule.id === match.ruleId && rule.action.type === 'modifyHeaders' && !rule.action.responseHeaders[0].value.includes('allow-popups')));
    })()`);
    check(await matches(site) && await matches(site + '.') && await matches('media.' + site + '.'),
      'the restored Strict rule covers the reviewed hostname and its subdomains with either DNS spelling');
    check(!await matches('other.player.example.test') && !await matches('www.player.example.test'),
      'the restored Strict rule leaves the parent and sibling outside the reviewed scope');
  } finally { await browser.closePage(backupPage); }
}

module.exports = { serve, verify };
