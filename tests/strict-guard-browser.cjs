/* Visible links in a cross-origin loopback iframe. Use browser-smoke.cjs <browser> --strict-guard-only. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const csv = 'item,count\nsample,1\n';

function serve(req, res) {
  const match = /^\/guard\/(page|frame|help|save|next|ready|clicked-help|clicked-save)\/(standard|strict|restored|dotted|paused)$/.exec(req.url);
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
  const helpOpened = mode => browser.evaluate(`api.tabs.query({}).then(tabs => tabs.some(tab => tab.url === ${JSON.stringify(`${frameOrigin}/guard/help/${mode}`)}))`);
  async function waitForResult(observed, label) {
    const deadline = Date.now() + 10000;
    do {
      if (await observed()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw new Error('Timed out: ' + label + '. Fixture requests: ' + requests.filter(url => url.startsWith('/guard/')).join(', '));
  }

  async function tryLinks(mode, topOrigin = origin) {
    const page = await browser.open(`${topOrigin}/guard/page/${mode}`);
    try {
      await browser.front(page);
      await waitForResult(() => requests.includes('/guard/ready/' + mode), 'visible iframe in ' + mode);
      for (const [index, id] of ['help', 'save'].entries()) {
        if (browser.clickFrameLink) await browser.clickFrameLink(page, frameOrigin + '/guard/frame/' + mode, '#' + id);
        else await click('#choices', page, index);
        await waitForResult(() => requests.includes('/guard/clicked-' + id + '/' + mode), 'trusted click on ' + id + ' in ' + mode);
        check(true, `${mode}: the cross-origin iframe received a trusted click on ${id}`);
      }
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

  await click('#toggleStrictGuard');
  await wait('toggleStrictGuard.checked && !toggleStrictGuard.disabled && currentSettings.strictGuardDomains.includes("127.0.0.1")');
  await browser.screenshot(path.join(temporary, 'strict-popup.png'));
  await tryLinks('strict');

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
