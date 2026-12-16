/* Windows launches Chrome again to deliver a toast activation. That launch
 * lacks the automation profile's --user-data-dir. Use a separate signed-out
 * profile under Chrome's normal data root, with no remote debugging.
 * This test package never enters the extension or store build inventory. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { randomBytes, createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { scriptSource, files } = require('./userscripts-compatibility.cjs');
const { notificationSource, enableFixture } = require('./userscripts-notifications-browser.cjs');

// Serialized into the test worker. The extension page can start only the
// packaged fixture. No page can provide source, commands, URLs or tab IDs.
function worker({ base, origin, source, endpoint, expires }) {
  const host = BlockAdsUserScripts.create(chrome);
  const page = chrome.runtime.getURL('test.html');
  const open = () => chrome.tabs.create({ url: page });
  chrome.action.onClicked.addListener(open);
  chrome.runtime.onInstalled.addListener(open);
  const active = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).then(() => host.start());
  let running = false;
  const clicks = [], closed = new Set(), seen = new Set();
  chrome.notifications.onClicked.addListener(id => clicks.push(id));
  chrome.notifications.onClosed.addListener(id => { if (!seen.has(id)) closed.add(id); });
  const report = async result => {
    const response = await fetch(endpoint, { method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result), signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('The local verifier rejected the result.');
  };
  async function wait(read, message, ms = 12000) {
    const end = Date.now() + ms;
    do {
      const result = await read();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < end);
    throw new Error(message);
  }
  async function exercise() {
    await active;
    const state = await host.request({ type: 'US_LIST' });
    if (!state.available) throw new Error('Enable Allow User Scripts in this test extension’s Details, then try again.');
    if (Date.now() > expires) throw new Error('This local test has expired.');
    await report({ stage: 'start' });
    await host.setEnabled(true);
    await enableFixture(message => host.request(message), source);
    const sender = await chrome.tabs.create({ url: base + origin });
    const inspect = async action => {
      const [frame] = await chrome.scripting.executeScript({ target: { tabId: sender.id },
        func: (url, step) => {
          if (location.href !== url || document.body?.dataset.ready !== 'yes') return null;
          if (step) document.dispatchEvent(new Event('notify-' + step));
          const { result, done, clicked } = document.body.dataset;
          return { result, done, clicked };
        }, args: [base + origin, action || null] });
      return frame.result;
    };
    const tabs = () => chrome.tabs.query({ windowId: sender.windowId });
    const pending = async () => Object.keys(await chrome.notifications.getAll()).filter(id => id.startsWith('me-us-'));
    await wait(async () => {
      const tab = await chrome.tabs.get(sender.id);
      return tab.status === 'complete' && tab.url === base + origin && await inspect();
    }, 'The userscript did not start.');
    let linkId, done = '';
    for (const action of ['link', 'cancel', 'highlight']) {
      const before = await tabs();
      if (action !== 'link' && !before.some(tab => tab.active && tab.id === linkId))
        throw new Error('Keep the opened link tab selected between clicks.');
      clicks.length = 0;
      closed.clear();
      if (!await inspect(action)) throw new Error('The sending page changed.');
      // A quick click can close a toast before the first getAll poll.
      const ids = await wait(async () => {
        const list = await pending();
        if (list.length) return list;
        if (clicks.length) return [clicks[0]];
        if (closed.size) throw new Error('Notification closed without a click.');
      }, 'Chrome did not report an active notification or click.');
      if (ids.length !== 1) throw new Error('Expected one active notification.');
      const id = ids[0];
      seen.add(id);
      await report({ stage: 'displayed', action, id });
      done += action + ' ';
      const callbacks = await wait(async () => {
        const value = await inspect();
        return value?.done === done && value;
      }, 'No completion callback for ' + action, 120000);
      if (!clicks.includes(id)) throw new Error('Notification closed without a click.');
      await wait(async () => !(await pending()).length, 'Notification was not cleared.');
      if (action === 'link') {
        const link = await wait(async () => (await tabs()).find(tab => tab.active &&
          tab.url === base + '/usnet/link' && tab.status === 'complete'), 'No active link tab.');
        linkId = link.id;
      }
      const after = await tabs();
      await report({ stage: action, id, clicks: clicks.filter(value => value === id).length,
        result: callbacks.result, done: callbacks.done, clicked: callbacks.clicked, delta: after.length - before.length,
        expectedActive: after.some(tab => tab.active && tab.id === (action === 'highlight' ? sender.id : linkId)) });
    }
  }
  async function run() {
    try {
      await exercise();
    } finally {
      // This package owns only its one temporary script, including on retries.
      await host.setEnabled(false);
      const { scripts } = await host.request({ type: 'US_LIST' });
      for (const script of scripts) if (script.source === source)
        await host.request({ type: 'US_DELETE', id: script.id, revision: script.revision });
    }
    await report({ stage: 'complete' });
  }
  chrome.runtime.onMessage.addListener((request, sender, reply) => {
    if (request !== 'start' || sender.id !== chrome.runtime.id || sender.url !== page) return;
    if (running) { reply('Test already running.'); return; }
    running = true;
    run().then(() => reply('Passed. Remove the test extension from chrome://extensions.'),
      error => reply('Stopped. ' + error.message)).finally(() => { running = false; });
    return true;
  });
}

async function build(directory, options) {
  const imports = ['vendor/publicsuffix/suffixes.js', ...['matching', 'page', 'core', 'network', 'updates',
    'offscreen', 'xhr', 'actions', 'runtime'].map(part => 'src/userscripts/userscripts-' + part + '.js')];
  const hashes = {};
  for (const file of [...imports, 'icons/icon128.png']) {
    if (!files.includes(file)) throw new Error('Unexpected test input.');
    const target = path.join(directory, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const bytes = await fs.readFile(path.resolve(__dirname, '..', file));
    hashes[file] = createHash('sha256').update(bytes).digest('hex');
    await fs.writeFile(target, bytes, { flag: 'wx' });
  }
  const write = (name, text) => fs.writeFile(path.join(directory, name), text, { flag: 'wx' });
  await write('manifest.json', JSON.stringify({ manifest_version: 3, name: 'Module Engine Notification Test', version: '1.0.0',
    permissions: ['notifications', 'storage', 'scripting', 'userScripts'], host_permissions: ['http://127.0.0.1/*'],
    background: { service_worker: 'worker.js' }, action: { default_title: 'Open notification test' },
    options_page: 'test.html', icons: { 128: 'icons/icon128.png' },
    content_security_policy: { extension_pages: "script-src 'self'; object-src 'none'; connect-src " + options.base }
  }, null, 2));
  await write('worker.js', 'importScripts(' + imports.map(file => JSON.stringify(file)).join(',') + ');\n' +
    enableFixture.toString() + '\n(' + worker.toString() + ')(' + JSON.stringify(options) + ');');
  await write('test.html', '<!doctype html><meta charset="utf-8"><title>Module Engine Notification Test</title>' +
    '<style>body{max-width:38rem;margin:10vh auto;font:18px/1.6 system-ui;padding:1rem}button{font:inherit;padding:.4em 1em}</style>' +
    '<h1>Module Engine notification test</h1><p>In the test extension’s Details, turn on <b>Allow User Scripts</b>. Return here and press Start.</p>' +
    '<p>Click the body of each alert labelled <b>' + options.label + '</b>. Keep the test tabs open until all three clicks finish.</p>' +
    '<button>Start notifications</button><p role="status"></p><script src="test.js"></script>');
  await write('test.js', '(' + function () {
    const button = document.querySelector('button'), status = document.querySelector('[role=status]');
    button.onclick = async event => {
      if (!event.isTrusted || button.disabled) return;
      button.disabled = true;
      status.textContent = 'Waiting for the three clicks…';
      try { status.textContent = await chrome.runtime.sendMessage('start'); }
      catch (error) { status.textContent = error.message; }
      button.disabled = status.textContent.startsWith('Passed.');
    };
  }.toString() + ')();');
  return hashes;
}

function verify(trials, result, hits) {
  const expected = ['link', 'cancel', 'highlight', 'complete'][trials.length];
  assert.equal(result.stage, expected, 'Unexpected stage');
  assert.deepEqual(hits, ['link'], 'Expected one link request and no cancelled request');
  if (expected === 'complete') return;
  assert.match(result.id, /^me-us-[a-f0-9-]{36}$/);
  assert.ok(!trials.some(t => t.id === result.id), 'Repeated notification');
  assert.equal(result.clicks, 1, 'Expected one native onClicked event');
  assert.equal(result.delta, Number(expected === 'link'), 'Tab count changed incorrectly');
  assert.equal(result.expectedActive, true, 'Unexpected active tab');
  const done = (trials.at(-1)?.done || '') + expected + ' ';
  assert.equal(result.done, done, 'Wrong completion callbacks');
  if (expected === 'cancel') assert.equal(result.clicked, 'true', 'Missing real click promise result');
  assert.equal(result.result, done.replace('cancel ', 'cancel-prevented '), 'Incorrect click or cancellation');
}

async function main() {
  const root = path.resolve(__dirname, '../dist');
  await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(path.join(root, 'notification-test-'));
  const label = 'ME Chrome ' + randomBytes(3).toString('hex');
  const origin = '/usnet/notify-' + randomBytes(16).toString('hex');
  const secret = '/' + randomBytes(32).toString('hex');
  const evidence = { label, trials: [], hits: [], success: false };
  const output = directory + '.json';
  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    const finish = (code, text) => { response.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(text); };
    if (request.headers.host !== '127.0.0.1:' + server.address().port) return finish(403);
    if (request.method === 'GET' && [origin, '/usnet/link', '/usnet/cancel'].includes(request.url)) {
      if (request.url !== origin) evidence.hits.push(request.url.slice('/usnet/'.length));
      return finish(200, '<!doctype html><title>' + label + '</title><h1>' +
        (request.url === origin ? 'Sending tab' : 'Link opened') + '</h1><p>Click the three notifications labelled <b>' +
        label + '</b> in order — link, cancel, highlight. Keep the test tabs open.</p>');
    }
    if (request.method !== 'POST' || request.url !== secret || request.headers['content-type'] !== 'application/json' ||
        !/^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin || '')) return finish(404);
    try {
      let body = '';
      for await (const part of request) {
        if (body.length + part.length > 1024) return finish(413);
        body += part;
      }
      const result = JSON.parse(body);
      if (result.stage === 'start') {
        evidence.trials.length = evidence.hits.length = 0;
        evidence.started = true;
        delete evidence.displayed;
        console.log('Waiting for clicks on ' + label);
      } else if (result.stage === 'displayed') {
        assert.equal(result.action, ['link', 'cancel', 'highlight'][evidence.trials.length]);
        assert.match(result.id, /^me-us-[a-f0-9-]{36}$/);
        evidence.displayed = result.id;
        console.log('Chrome registered the ' + result.action + ' notification.');
      } else {
        if (result.stage !== 'complete') assert.equal(result.id, evidence.displayed, 'Mismatched notification');
        verify(evidence.trials, result, evidence.hits);
        if (result.stage === 'complete') {
          evidence.success = true;
          await fs.writeFile(output, JSON.stringify(evidence, null, 2), { flag: 'wx' });
          console.log('PASS. Three clicks verified. Evidence saved to ' + output);
          response.once('finish', () => server.close());
        } else {
          evidence.trials.push(result);
          delete evidence.displayed;
          console.log('Verified ' + result.stage + ' click, callbacks and active tab.');
        }
      }
      finish(204);
    } catch (error) {
      console.error('Verification failed.', error.message);
      finish(400);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const timeout = 15 * 60 * 1000;
  const timer = setTimeout(() => server.close(), timeout);
  try {
    const source = notificationSource(scriptSource, label, origin);
    evidence.hashes = await build(directory, { base, origin, source, label, endpoint: base + secret, expires: Date.now() + timeout });
    console.log('Use Load unpacked in a separate signed-out Chrome profile. Select ' + directory);
    console.log('Enable Allow User Scripts for this test copy. Click Start notifications, then all three ' + label + ' alerts.');
    await new Promise(resolve => server.once('close', resolve));
    if (!evidence.success) {
      const reason = !evidence.started ? 'No start signal arrived from the Chrome test page.'
        : evidence.displayed ? 'Chrome registered a notification but its click and tab change were not verified.'
          : 'Verified ' + evidence.trials.length + ' of 3 clicks.';
      console.error('Windows test expired. ' + reason + ' Remove the test copy and rerun the command for a fresh folder.');
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(timer);
    if (server.listening) server.close();
  }
}

module.exports = { build, verify, main };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
