const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Document, h } = require('./mini-dom.cjs');
require('../src/blocking/reddit.js');
require('../src/blocking/prompts.js');
const { isReddit, create, policiesFor } = globalThis.BlockAdsReddit;

test('Reddit repair accepts only Reddit itself and its subdomains', () => {
  for (const host of ['reddit.com', 'www.reddit.com', 'OLD.REDDIT.COM', 'www.reddit.com.']) assert.equal(isReddit(host), true, host);
  for (const host of ['notreddit.com', 'reddit.com.example', '127.0.0.1', 'reddit.co', '', null]) assert.equal(isReddit(host), false, String(host));
});

test('other sites allocate no DOM observer and their repair controls are harmless', () => {
  const document = new Proxy({}, { get() { throw new Error('Other-site DOM must not be inspected'); } });
  const shield = create({ document, hostname: 'reddit.com.example' });
  shield.setEnabled(true); shield.setEnabled(false); shield.clear();
});

test('the signup offer needs its own headline and both actions, without a form or sidebar', () => {
  const doc = new Document();
  const rules = policiesFor({ document: doc, hostname: 'www.reddit.com' });
  const matches = element => rules.some(rule => rule.matches(element));
  const offer = (tag = 'div') => h(doc, tag, {},
    h(doc, 'h2', {}, 'Join the most real', h(doc, 'br'), 'place on the internet'),
    h(doc, 'button', {}, 'Get Started'), h(doc, 'a', {}, 'I already have an account'));
  assert.ok(matches(offer()));
  assert.equal(matches(offer('aside')), false);
  for (const i of [0, 1, 2]) {
    const card = offer();
    card.children[i].remove();
    assert.equal(matches(card), false);
  }
  const form = offer();
  form.append(h(doc, 'input', { type: 'password' }));
  assert.equal(matches(form), false);
  doc.location.pathname = '/register/';
  assert.equal(matches(offer()), false);
});

test('an opaque Reddit upsell needs the exact host and a scroll lock and never claims a login form', () => {
  const doc = new Document();
  doc.getElementById = id => doc.querySelector('#' + id);
  const signup = policiesFor({ document: doc, hostname: 'www.reddit.com' }).find(rule => rule.findDialog);
  const host = h(doc, 'div', { id: 'desktop-dynamic-upsell-dialog', class: 'rpl-dialog' });
  doc.body.append(host);
  assert.equal(signup.findDialog(), null);
  doc.body.setAttribute('class', 'rpl-scroll-lock');
  assert.equal(signup.findDialog(), host);
  host.setAttribute('id', 'desktop-login-dialog');
  assert.equal(signup.findDialog(), null);
  host.setAttribute('id', 'desktop-dynamic-upsell-dialog');
  host.append(h(doc, 'form', {}, h(doc, 'input', { type: 'password' })));
  assert.equal(signup.findDialog(), null);
  host.children[0].remove();
  host.shadowRoot = h(doc, 'div', {}, h(doc, 'div', { class: 'dialog' }));
  assert.equal(signup.findDialog(), null);
  host.shadowRoot.children[0].setAttribute('class', 'dialog dialog-open');
  assert.equal(signup.findDialog(), host);
  host.shadowRoot.append(h(doc, 'input'));
  assert.equal(signup.findDialog(), null);
});

test('a Reddit account gesture expires if unused and preserves just the requested opening until dismissal', () => {
  const doc = new Document(), win = doc.defaultView;
  let now = 1;
  win.performance = { now: () => now };
  win.removeEventListener = (type, fn) => win.listeners.set(type, win.listeners.get(type).filter(item => item !== fn));
  const signup = policiesFor({ document: doc, hostname: 'reddit.com' }).find(rule => rule.keepOpen);
  const control = h(doc, 'button', {}, 'Sign Up'), dialog = h(doc, 'dialog');
  const click = () => win.listeners.get('click').forEach(fn => fn({ type: 'click', isTrusted: true, composedPath: () => [control] }));
  signup.start();
  click(); now += 6000;
  assert.equal(signup.keepOpen([dialog]), null);
  click(); now += 500;
  assert.equal(signup.keepOpen([dialog]), dialog);
  now += 60000;
  assert.equal(signup.keepOpen([dialog]), dialog);
  assert.equal(signup.keepOpen([]), null);
  assert.equal(signup.keepOpen([dialog]), null);
  click(); signup.stop();
  assert.ok([...win.listeners.values()].every(group => !group.length));
  signup.start();
  assert.equal(signup.keepOpen([dialog]), null);
  signup.stop();
});

test('packaged content scripts include the Reddit repair before the content entry point', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../manifest.json'), 'utf8'));
  const scripts = manifest.content_scripts.find(item => item.js.includes('src/blocking/content.js'));
  assert.equal(scripts.run_at, 'document_start');
  assert.ok(scripts.js.indexOf('src/blocking/reddit.js') >= 0 && scripts.js.indexOf('src/blocking/reddit.js') < scripts.js.indexOf('src/blocking/content.js'));
});
