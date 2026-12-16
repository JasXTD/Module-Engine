/* Interactive, offline only. Press Start notifications on the local test page,
 * then click the body of each of the three labelled alerts.
 * node tests/userscripts-browser.cjs chrome --notification-clicks-only
 * node tests/userscripts-browser.cjs edge --notification-clicks-only
 * node tests/userscripts-firefox.cjs firefox --notification-clicks-only
 * Chrome on Windows uses the signed-out profile workflow in DEVELOPMENT.md.
 * Add --browser-alerts for a separate browser-rendered run in isolation.
 */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');

async function prepare(extension, evidence) {
  // Only the disposable manifest changes. Never inject a click or replace a browser API.
  const file = path.join(extension, 'manifest.json'), manifest = JSON.parse(await fs.readFile(file));
  manifest.optional_permissions = manifest.optional_permissions.filter(p => p !== 'notifications');
  manifest.permissions.push('notifications');
  const after = JSON.stringify(manifest);
  await fs.writeFile(file, after);
  evidence.fixtureOverrides = { 'manifest.json': { sourceHash: evidence.hashes['manifest.json'],
    fixtureHash: createHash('sha256').update(after).digest('hex') } };
}

function notificationFixture() {
  const d = document.body.dataset;
  for (const action of ['link', 'cancel', 'highlight']) {
    document.addEventListener('notify-' + action, () => {
      const notify = action === 'cancel' ? GM.notification : GM_notification;
      const result = notify({
        title: action, text: 'Click here for the local ' + action + ' test.', silent: true,
        ...(action === 'highlight' ? { highlight: true } : { url: '/usnet/' + action }),
        onclick(event) {
          if (action === 'cancel') event.preventDefault();
          d.result = (d.result || '') + action + (event.defaultPrevented ? '-prevented' : '') + ' ';
        },
        ondone() { d.done = (d.done || '') + action + ' '; }
      });
      if (action === 'cancel') result.then(value => { d.clicked = String(value); });
    }, { once: true });
  }
  d.ready = 'yes';
}

function notificationSource(scriptSource, label, origin) {
  return scriptSource(label, '// @grant GM_notification\n// @grant GM.notification\n// @noframes\n',
    '(' + notificationFixture.toString() + ')()').replace('127.0.0.1/*', '127.0.0.1' + origin);
}

async function enableFixture(send, source) {
  const saved = await send({ type: 'US_SAVE', source });
  if (!saved.ok) throw new Error(saved.error);
  const script = saved.scripts.find(s => s.id === saved.selectedId);
  const enabled = await send({ type: 'US_ENABLE', id: script.id, revision: script.revision, enabled: true });
  if (!enabled.ok) throw new Error(enabled.error);
}

async function run({ b, manager, send, check, until, browse, scriptSource, fixtureState, evidence, port }) {
  const label = 'ME ' + evidence.browser + ' ' + randomBytes(3).toString('hex');
  const base = 'http://127.0.0.1:' + port, origin = '/usnet/notify-origin';
  const instructions = '<p>Click the body of each desktop notification labelled <strong>' + label + '</strong>.</p>' +
    '<p>Expect three alerts in order — link, cancel, highlight. Leave the tabs open during the test.</p>';
  fixtureState.sources = {
    [origin]: { mime: 'text/html; charset=utf-8', body: '<title>' + label + '</title><h1>Module Engine notification test</h1>' + instructions +
      '<button id="start">Start notifications</button><script>document.querySelector("#start").onclick = function (event) {' +
      ' if (event.isTrusted) { this.disabled = true; this.textContent = "Test running"; } };</script>' },
    '/usnet/link': { mime: 'text/html; charset=utf-8', body: '<title>' + label + '</title><h1>Link opened</h1>' + instructions }
  };
  const api = '(globalThis.browser || chrome)';
  await enableFixture(send, notificationSource(scriptSource, label, origin));
  await b.evaluate(`(() => {
    const notifications = ${api}.notifications;
    globalThis.notificationEvents = [];
    notifications.onClicked.addListener(id => notificationEvents.push({ id, event: 'click' }));
    notifications.onClosed.addListener((id, byUser) => notificationEvents.push({ id, event: 'close', byUser }));
  })()`, manager);
  const page = await browse(origin);
  await until('document.body.dataset.ready==="yes"', page);
  const tabs = () => b.evaluate(api + '.tabs.query({}).then(t=>t.map(({id,active,url})=>({id,active,url})))', manager);
  const original = (await tabs()).find(t => t.url === base + origin);
  const pending = api + '.notifications.getAll().then(r=>Object.keys(r).filter(id=>id.startsWith("me-us-")))';
  evidence.notificationClicks = { label, browserAlertsRequested: process.argv.includes('--browser-alerts'), trials: [] };
  console.log('Press Start notifications on the ' + label + ' test page.');
  const startDeadline = Date.now() + 300000;
  while (!await b.evaluate('document.getElementById("start").disabled', page)) {
    if (Date.now() >= startDeadline) throw new Error('Waiting for Start notifications timed out.');
    await pause(200);
  }
  let expected = '', done = '';
  for (const action of ['link', 'cancel', 'highlight']) {
    const before = await tabs();
    const trial = { action, started: new Date().toISOString() };
    evidence.notificationClicks.trials.push(trial);
    if (action === 'highlight') check('Sender starts in the background', before.some(t => t.id === original.id && !t.active));
    console.log('Click ' + label + ' / ' + action);
    await b.evaluate('document.dispatchEvent(new Event("notify-' + action + '"))', page);
    const ids = await until(pending + '.then(ids=>ids.length && ids)');
    check(action + ' created one native notification', ids.length === 1);
    trial.id = ids[0];
    const events = 'notificationEvents.filter(e=>e.id===' + JSON.stringify(trial.id) + ')';
    trial.events = [];
    const deadline = Date.now() + 120000;
    done += action + ' ';
    expected += action + (action === 'cancel' ? '-prevented' : '') + ' ';
    do {
      const observed = await b.evaluate(events, manager);
      if (observed.length !== trial.events.length) {
        trial.events = observed;
        console.log(action, observed);
      }
      trial.callbacks = await b.evaluate('({...document.body.dataset})', page);
      if (trial.callbacks.done === done) break;
      await pause(200);
    } while (Date.now() < deadline);
    trial.events = await b.evaluate(events, manager);
    trial.clicks = trial.events.filter(e => e.event === 'click').length;
    trial.stillListed = (await b.evaluate(pending, manager)).includes(trial.id);
    console.log(JSON.stringify(trial));
    check(action + ' received a single browser onClicked event', trial.clicks === 1);
    check(action + ' ran onclick and ondone exactly once', trial.callbacks.result === expected && trial.callbacks.done === done);
    if (action === 'cancel') check('Awaiting GM.notification resolved true on a real click', trial.callbacks.clicked === 'true');
    await until(pending + '.then(ids=>!ids.length)');
    if (action === 'link') await until(api + '.tabs.query({active:true}).then(t=>t.some(x=>x.url==="' + base + '/usnet/link" && x.status==="complete"))');
    const after = await tabs();
    check(action + ' tab count', after.length === before.length + Number(action === 'link'));
    check(action + ' active tab', after.some(t => t.active && (action === 'highlight' ? t.id === original.id : t.url === base + '/usnet/link')));
    check(action + ' only the intended loopback URL loaded', fixtureState.hits.filter(h => h.url === '/usnet/link').length === 1 &&
      !fixtureState.hits.some(h => h.url === '/usnet/cancel'));
  }
  check('No deny proxy failures', evidence.proxyErrors.length === 0);
}
module.exports = { prepare, run, notificationSource, enableFixture };
