const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Document, h } = require('./mini-dom.cjs');

// The packaged overlay engine and prompt policies over the offline DOM stub.
function setup(configure) {
  const timers = new Set();
  const pending = [];
  const delays = [];
  let mutated = () => {}, watching = false, alive = true;
  const context = vm.createContext({ crypto: globalThis.crypto, setTimeout: (callback, delay) => { delays.push(delay); timers.add(callback); return callback; },
    clearTimeout: callback => timers.delete(callback),
    MutationObserver: class {
      constructor(callback) { mutated = callback; }
      observe() { watching = true; }
      disconnect() { watching = false; }
      takeRecords() { return pending.splice(0); }
    } });
  for (const file of ['src/blocking/overlays.js', 'src/blocking/prompts.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context, { filename: file });
  }
  const doc = new Document(), problems = [];
  configure?.(doc);
  const engine = context.BlockAdsOverlays.create({ document: doc, isAlive: () => alive, onProblem: error => problems.push(error.message) });
  const notify = (...records) => { if (watching) mutated(records); };
  const tick = () => {
    const [callback] = timers;
    assert.ok(callback, 'expected a pending scan');
    timers.delete(callback);
    callback();
  };
  const drain = afterTick => {
    let turns = 0;
    while (timers.size) { assert.ok(++turns < 100, 'scanning must settle'); tick(); afterTick?.(); }
    return turns;
  };
  const rescan = (...records) => { notify(...records); drain(); };
  const isHidden = element => [...element.attributes.keys()].some(name => name.startsWith('data-module-engine-overlay-'));
  return { context, doc, engine, problems, rescan, isHidden, prompts: context.BlockAdsPrompts,
    notify, tick, drain, timers, pending, delays, invalidate() { alive = false; } };
}
const inline = (element, property) => [element.style.getPropertyValue(property), element.style.getPropertyPriority(property)];
const notification = doc => h(doc, 'div', { role: 'dialog', rect: { x: 400, y: 100, width: 420, height: 180 }, stylesheet: { position: 'fixed' } },
  h(doc, 'p', {}, 'Turn on notifications to receive breaking news'), h(doc, 'button', {}, 'Allow'), h(doc, 'button', {}, 'No thanks'));

test('named form controls cannot replace selector or ancestor traversal methods', () => {
  const { doc, engine, prompts, drain, rescan, problems, isHidden } = setup();
  const form = h(doc, 'form', {}), popup = notification(doc);
  form.matches = h(doc, 'input', { name: 'matches' });
  doc.body.append(form, popup);
  engine.setRules([prompts.notification]); drain();
  assert.deepEqual(problems, []);
  assert.ok(isHidden(popup));
  const field = h(doc, 'input', { name: 'parentElement' }), next = notification(doc);
  form.append(field);
  Object.defineProperty(form, 'parentElement', { value: field });
  doc.body.append(next);
  rescan({ type: 'childList', target: form, addedNodes: [field] },
    { type: 'childList', target: doc.body, addedNodes: [next] });
  assert.ok(isHidden(next));
  assert.deepEqual(problems, []);
});

test('the two prompt policies read an ordinary action label once per reindex', () => {
  const { doc, engine, prompts, rescan, problems } = setup();
  const link = h(doc, 'a', {});
  let reads = 0;
  Object.defineProperty(link, 'textContent', { get() { reads++; return 'Watch'; } });
  doc.body.append(link);
  engine.setRules([prompts.notification, prompts.install]);
  assert.equal(reads, 1);
  rescan({ type: 'attributes', target: link, attributeName: 'aria-label' });
  assert.equal(reads, 2);
  assert.deepEqual(problems, []);
});

test('a progress update walks only newly inserted branches, including the inserted element itself', () => {
  const { doc, engine, prompts, problems, rescan, isHidden, drain } = setup();
  const player = h(doc, 'section'), progress = h(doc, 'span', {}, '0:00');
  player.append(progress);
  doc.body.append(largeSection(doc), player);
  engine.setRules([prompts.notification, prompts.install]);
  drain();
  const roots = [], iterate = doc.createNodeIterator.bind(doc);
  doc.createNodeIterator = (root, mask) => { roots.push(root); return iterate(root, mask); };
  progress.childNodes[0].data = '0:01';
  rescan({ type: 'characterData', target: progress.childNodes[0] },
    ...Array.from({ length: 300 }, () => ({ type: 'attributes', attributeName: 'style', target: player })));
  assert.equal(roots.length, 0);
  const popup = notification(doc), allow = popup.children[1];
  allow.remove();
  player.append(popup);
  rescan({ type: 'childList', target: player, addedNodes: [popup] },
    { type: 'childList', target: popup, addedNodes: popup.children });
  assert.equal(isHidden(popup), false);
  popup.append(allow);
  rescan({ type: 'childList', target: popup, addedNodes: [allow] });
  assert.ok(isHidden(popup));
  assert.ok(roots.length === 2 && roots[0] === popup && roots[1] === allow);
  assert.deepEqual(problems, []);
});

test('detached shadow hosts leave the scan and reinserted hosts are indexed again', () => {
  const { doc, engine, prompts, rescan, isHidden, problems } = setup();
  const host = h(doc, 'app-panel');
  let shadow = null, reads = 0;
  Object.defineProperty(host, 'shadowRoot', { get() { reads++; return shadow; } });
  doc.body.append(host);
  engine.setRules([prompts.notification]);
  host.remove();
  rescan({ type: 'childList', target: doc.body, addedNodes: [], removedNodes: [host] });
  const before = reads;
  rescan({ type: 'attributes', target: doc.body, attributeName: 'style' });
  assert.equal(reads, before);
  const popup = notification(doc);
  shadow = Object.assign(h(doc, 'section', {}, popup), { host, nodeType: 11 });
  doc.body.append(host);
  rescan({ type: 'childList', target: doc.body, addedNodes: [host] });
  assert.ok(isHidden(popup));
  assert.deepEqual(problems, []);
});

test('a removal checks light DOM once and drops cached elements inside disconnected shadow roots', () => {
  const { doc, engine, prompts, problems, rescan } = setup();
  const card = h(doc, 'section'), host = h(doc, 'video-panel'), nested = h(doc, 'div');
  host.shadowRoot = Object.assign(h(doc, 'section', {}, nested), { host, nodeType: 11 });
  doc.body.append(card, host);
  engine.setRules([prompts.notification]);
  let nestedReads = 0, connectionReads = 0;
  Object.defineProperty(nested, 'shadowRoot', { get() { nestedReads++; return null; } });
  Object.defineProperty(card, 'isConnected', { get() { connectionReads++; return true; } });
  rescan({ type: 'attributes', attributeName: 'class', target: doc.body });
  assert.equal(nestedReads, 1);
  host.remove();
  rescan({ type: 'childList', target: doc.body, addedNodes: [], removedNodes: [host] });
  rescan({ type: 'attributes', attributeName: 'class', target: doc.body });
  assert.equal(nestedReads, 1, 'the cached shadow child was pruned with its host');
  assert.equal(connectionReads, 0, 'a document root establishes connection without an extra property read');
  assert.deepEqual(problems, []);
});

test('a changing time label skips plain wrappers but a new button role is checked immediately', () => {
  let track, matches = 0;
  const { doc, engine, prompts, rescan, isHidden, problems } = setup(doc => {
    const original = doc.defaultView.Element.prototype.matches;
    doc.defaultView.Element = class extends doc.defaultView.Element {
      matches(selector) {
        if (this === track) matches++;
        return original.call(this, selector);
      }
    };
  });
  const prompt = notification(doc), label = h(doc, 'span', {}, '0:01');
  prompt.children[1].remove();
  track = h(doc, 'div', {}, label);
  prompt.append(track);
  doc.body.append(prompt);
  engine.setRules([prompts.notification, prompts.install]);
  assert.ok(matches > 0);
  matches = 0;
  label.childNodes[0].data = 'Allow';
  rescan({ type: 'characterData', target: label.childNodes[0] });
  assert.equal(matches, 0);
  assert.equal(isHidden(prompt), false);
  track.setAttribute('role', 'button');
  rescan({ type: 'attributes', attributeName: 'role', target: track });
  assert.ok(isHidden(prompt));
  track.removeAttribute('role');
  rescan({ type: 'attributes', attributeName: 'role', target: track });
  assert.equal(isHidden(prompt), false);
  assert.deepEqual(problems, []);
});

test('a playback update checks a late shadow root once even past the host batch boundary', () => {
  const { doc, engine, prompts, problems, notify, tick, drain, isHidden } = setup();
  const progress = h(doc, 'span', {}, '0:00'), host = h(doc, 'article');
  doc.body.append(progress, ...Array.from({ length: 4100 }, () => h(doc, 'div')), host);
  engine.setRules([prompts.notification]); drain();
  const popup = notification(doc);
  const root = Object.assign(h(doc, 'section', {}, popup), { host, nodeType: 11 });
  let reads = 0;
  Object.defineProperty(host, 'shadowRoot', { get() { reads++; return root; } });
  progress.childNodes[0].data = '0:01';
  notify({ type: 'characterData', target: progress.childNodes[0] });
  tick();
  assert.equal(reads, 0, 'the first turn must yield before the final host');
  drain();
  assert.ok(isHidden(popup));
  assert.equal(reads, 1);
  assert.deepEqual(problems, []);
});

test('a mid-sized feed yields before finishing and never drops the last prompt', () => {
  const { doc, engine, prompts, problems, timers, drain, isHidden } = setup();
  const popup = notification(doc);
  for (let i = 0; i < 2000; i++) doc.body.append(h(doc, 'span'));
  doc.body.append(popup);
  engine.setRules([prompts.notification]);
  assert.equal(timers.size, 1);
  engine.flush();
  assert.equal(timers.size, 1, 'theme removal preserves the unfinished batch');
  drain();
  assert.ok(isHidden(popup));
  assert.deepEqual(problems, []);
});

test('removing the theme consumes queued page changes without a stale prompt timer', () => {
  const { doc, engine, prompts, pending, timers, notify, isHidden } = setup();
  engine.setRules([prompts.notification]);
  notify({ type: 'attributes', attributeName: 'class', target: doc.body });
  assert.equal(timers.size, 1);
  const popup = notification(doc);
  doc.body.append(popup);
  pending.push({ type: 'childList', target: doc.body, addedNodes: [popup], removedNodes: [] });
  engine.flush();
  assert.equal(timers.size, 0);
  assert.equal(pending.length, 0);
  assert.ok(isHidden(popup));
  engine.clear();
  engine.flush();
  assert.equal(isHidden(popup), false, 'a paused shield stays paused');
});

test('transparent frame checks preserve authored locks, release retired frames and skip Normal', () => {
  const {doc, engine, prompts, drain, rescan, problems} = setup();
  const frame = h(doc, 'iframe', {}), off = h(doc, 'iframe', { inert: '' });
  const wrapper = h(doc, 'div', {stylesheet:{opacity:'0.01'}},frame);
  const group = h(doc,'div',{stylesheet:{opacity:'0'}},off,h(doc,'button',{},'Help'));
  doc.body.append(wrapper,group);
  engine.setRules([prompts.install]); drain();
  assert.equal(frame.hasAttribute('inert'),false);
  engine.setRules([],false,true); drain();
  assert.ok(frame.hasAttribute('inert') && wrapper.hasAttribute('inert'));
  assert.equal(group.hasAttribute('inert'),false);
  wrapper.stylesheet.opacity = '1'; rescan({type:'attributes',attributeName:'style',target:wrapper});
  assert.ok(!frame.hasAttribute('inert') && !wrapper.hasAttribute('inert'));
  frame.stylesheet.opacity = '0'; rescan();
  assert.ok(frame.hasAttribute('inert'));
  frame.remove(); rescan();
  assert.equal(frame.hasAttribute('inert'),false);
  wrapper.append(frame); rescan();
  engine.clear();
  assert.equal(frame.hasAttribute('inert'),false);
  assert.equal(off.hasAttribute('inert'),true);
  assert.equal(doc.defaultView.listeners.get('transitionend').length,0);
  assert.deepEqual(problems,[]);
});

test('Maximum Protection coalesces bursts and changing the mode cancels pending scans', () => {
  const { doc, engine, prompts, tick, notify, timers, delays, isHidden } = setup();
  engine.setRules([prompts.notification]);
  const popup = notification(doc);
  doc.body.append(popup);
  for (let i = 0; i < 100; i++) notify();
  assert.deepEqual(delays, [50]);
  engine.setRules([prompts.notification], true);
  assert.equal(timers.size, 0);
  assert.ok(isHidden(popup));
  for (let i = 0; i < 100; i++) notify();
  assert.deepEqual(delays, [50, 25]);
  tick();
  assert.equal(timers.size, 0);
  engine.setRules([prompts.notification]);
  notify();
  assert.deepEqual(delays, [50, 25, 50]);
  engine.clear();
  assert.equal(timers.size, 0);
});

test('expensive controls yield on elapsed time and a pause cancels the unfinished work', () => {
  const { doc, engine, prompts, timers, drain, problems, isHidden } = setup();
  let elapsed = 0;
  doc.defaultView.performance = { now: () => elapsed };
  for (let i = 0; i < 120; i++) {
    const link = h(doc, 'a');
    Object.defineProperty(link, 'textContent', { get() { elapsed++; return 'Watch'; } });
    doc.body.append(link);
  }
  const popup = notification(doc);
  doc.body.append(popup);
  engine.setRules([prompts.install, prompts.notification]);
  assert.equal(timers.size, 1);
  assert.ok(elapsed < 120);
  assert.ok(!isHidden(popup));
  drain();
  assert.ok(isHidden(popup));
  engine.setRules([prompts.notification]);
  assert.equal(timers.size, 1);
  engine.clear();
  assert.equal(timers.size, 0);
  assert.deepEqual(problems, []);
});

test('Maximum Protection reaches deep prompt controls without hiding protected article content', () => {
  const { doc, engine, prompts, isHidden, problems, drain } = setup();
  const popup = notification(doc), article = notification(doc);
  for (const node of [popup, article]) {
    let button = node.children[1];
    for (let i = 0; i < 12; i++) button = h(doc, 'div', {}, button);
    node.append(button);
  }
  article.append(h(doc, 'article', {}, 'Ordinary text'));
  doc.body.append(popup, article);
  engine.setRules([prompts.notification]); drain();
  assert.ok(!isHidden(popup));
  engine.setRules([prompts.notification], true); drain();
  assert.ok(isHidden(popup));
  assert.ok(!isHidden(article));
  engine.setRules([prompts.notification], false); drain();
  assert.ok(!isHidden(popup));
  assert.deepEqual(problems, []);
});

test('prompt scans leave unrelated controls alone and still follow inserted and relabelled actions', () => {
  const { doc, engine, prompts, problems, rescan, isHidden } = setup();
  const unrelated = h(doc, 'button', {}, 'Next item');
  doc.body.append(unrelated);
  let reads = 0;
  const rule = { ...prompts.notification, anchor(element) {
    if (element === unrelated) reads++;
    return prompts.notification.anchor(element);
  } };
  engine.setRules([rule, prompts.install]);
  assert.equal(reads, 1);
  const popup = notification(doc), button = popup.children[1], span = h(doc, 'span', {}, 'Continue');
  button.textContent = '';
  button.append(span);
  doc.body.append(popup);
  rescan({ type: 'childList', target: doc.body, addedNodes: [popup] });
  assert.equal(isHidden(popup), false);
  span.childNodes[0].data = 'Allow';
  rescan({ type: 'characterData', target: span.childNodes[0] });
  assert.equal(isHidden(popup), true);
  button.textContent = '';
  rescan({ type: 'childList', target: button, addedNodes: [] });
  assert.equal(isHidden(popup), false);
  button.setAttribute('aria-label', 'Allow');
  rescan({ type: 'attributes', target: button, attributeName: 'aria-label' });
  assert.equal(isHidden(popup), true);
  popup.remove();
  rescan({ type: 'childList', target: doc.body, addedNodes: [], removedNodes: [popup] });
  assert.equal(isHidden(popup), false);
  assert.equal(reads, 1, 'unchanged controls outside the mutation are not reclassified');
  assert.deepEqual(problems, []);
});

test('prompts are reconsidered when only layout or a scripted input value changes', () => {
  const { doc, engine, prompts, problems, rescan, isHidden } = setup();
  const input = h(doc, 'input', { type: 'button', value: 'Continue' });
  const box = h(doc, 'section', { rect: { width: 500, height: 300 } }, h(doc, 'p', {}, 'Turn on notifications'), input);
  doc.body.append(box);
  engine.setRules([prompts.notification]);
  Object.defineProperty(input, 'value', { value: 'Allow' });
  const changed = { type: 'attributes', target: doc.body, attributeName: 'class' };
  rescan(changed);
  assert.equal(isHidden(box), false);
  box.stylesheet = { position: 'fixed' };
  rescan(changed);
  assert.equal(isHidden(box), true);
  assert.deepEqual(problems, []);
});

test('player startup bursts never revisit unrelated controls and still catch inserted and relabelled prompts', () => {
  const { doc, engine, prompts, isHidden, problems, drain, notify } = setup();
  const untouched = h(doc, 'a'), panel = h(doc, 'section'), existing = notification(doc);
  let reads = 0;
  Object.defineProperty(untouched, 'textContent', { get() { reads++; return 'Browse'; } });
  existing.children[1].textContent = 'Later';
  const rows = Array.from({ length: 400 }, () => h(doc, 'div', {}, h(doc, 'span', {}, 'Title')));
  doc.body.append(untouched, panel, existing, ...rows);
  engine.setRules([prompts.notification, prompts.install]); drain();
  assert.equal(reads, 1);
  const group = h(doc, 'section'), popup = notification(doc);
  panel.append(group);
  group.append(...Array.from({ length: 600 }, () => h(doc, 'div')), popup);
  notify({ type: 'childList', target: panel, addedNodes: [group] },
    { type: 'childList', target: group, addedNodes: group.children });
  drain();
  assert.ok(isHidden(popup));
  assert.equal(reads, 1, 'nested additions should not restart a document walk');
  const records = rows.map(row => {
    const title = row.children[0];
    title.textContent = 'Updated';
    return { type: 'childList', target: title, addedNodes: title.childNodes };
  });
  const button = existing.children[1];
  button.textContent = 'Allow';
  notify(...records, { type: 'childList', target: button, addedNodes: button.childNodes });
  drain();
  assert.ok(isHidden(existing));
  assert.equal(reads, 1, 'many relabelled controls should not restart a document walk');
  assert.deepEqual(problems, []);
});

test('a prompt inserted while preparing a burst survives the next pass, and a pause cancels preparation', () => {
  const { doc, engine, prompts, notify, tick, drain, timers, isHidden, problems } = setup();
  const rows = Array.from({ length: 350 }, () => h(doc, 'div'));
  doc.body.append(...rows);
  engine.setRules([prompts.notification]);
  let time = 0;
  doc.defaultView.performance = { now: () => time += 4 };
  const burst = () => notify(...rows.map(target => ({ type: 'attributes', target, attributeName: 'role' })));
  burst(); tick();
  assert.equal(timers.size, 1);
  const popup = notification(doc);
  doc.body.append(popup);
  notify({ type: 'childList', target: doc.body, addedNodes: [popup] });
  drain();
  assert.ok(isHidden(popup));
  burst(); tick();
  assert.equal(timers.size, 1);
  engine.clear();
  assert.equal(timers.size, 0);
  assert.ok(!isHidden(popup));
  assert.deepEqual(problems, []);
});

test('queue overflow falls back to the entire document and still finds the last prompt', () => {
  const { doc, engine, prompts, rescan, isHidden, problems } = setup();
  const early = notification(doc), last = notification(doc);
  early.children[1].textContent = 'Later';
  doc.body.append(early);
  engine.setRules([prompts.notification]);
  const nodes = [...Array.from({ length: 2100 }, () => h(doc, 'span')), last];
  doc.body.append(...nodes);
  early.children[1].textContent = 'Allow';
  rescan({ type: 'childList', target: doc.body, addedNodes: nodes },
    { type: 'childList', target: early.children[1], addedNodes: early.children[1].childNodes });
  assert.ok(isHidden(early) && isHidden(last));
  assert.deepEqual(problems, []);
});

test('a large burst keeps the last prompt and policy changes discard the previous index', () => {
  const { doc, engine, prompts, problems, rescan, isHidden } = setup();
  engine.setRules([prompts.notification]);
  const popup = notification(doc);
  const nodes = [...Array.from({ length: 300 }, () => h(doc, 'div')), popup];
  doc.body.append(...nodes);
  rescan({ type: 'childList', target: doc.body, addedNodes: nodes });
  assert.equal(isHidden(popup), true);
  engine.setRules([prompts.install]);
  assert.equal(isHidden(popup), false);
  engine.setRules([prompts.notification]);
  assert.equal(isHidden(popup), true);
  engine.clear();
  assert.equal(isHidden(popup), false);
  assert.deepEqual(problems, []);
});

function largeSection(doc) {
  const box = h(doc, 'section');
  for (let i = 0; i < 20100; i++) box.append(h(doc, 'span'));
  return box;
}

test('large documents yield, retain existing repairs, and process changes behind the cursor', () => {
  const { doc, engine, prompts, problems, isHidden, timers, tick, notify, drain } = setup();
  const first = notification(doc), early = notification(doc);
  early.children[1].textContent = 'Later';
  doc.body.append(first, early);
  doc.body.style.setProperty('overflow-y', 'hidden');
  engine.setRules([prompts.notification]);
  assert.equal(isHidden(first), true);
  const box = largeSection(doc), last = notification(doc);
  box.append(last);
  doc.body.append(box);
  notify({ type: 'childList', target: doc.body, addedNodes: [box] });
  tick();
  assert.equal(isHidden(first), true);
  assert.equal(isHidden(last), false, 'work was split before reaching the last control');
  assert.equal(timers.size, 1);
  const button = early.children[1];
  button.textContent = 'Allow';
  for (let i = 0; i < 10; i++) notify({ type: 'childList', target: button, addedNodes: button.childNodes });
  assert.equal(timers.size, 1, 'the next batch owns the only timer');
  drain();
  for (const gate of [first, early, last]) assert.equal(isHidden(gate), true);
  assert.deepEqual(inline(doc.body, 'overflow-y'), ['auto', 'important']);
  box.remove();
  notify({ type: 'childList', target: doc.body, addedNodes: [], removedNodes: [box] });
  drain();
  assert.equal(isHidden(last), false);
  assert.equal(isHidden(first), true);
  assert.deepEqual(problems, []);
});

test('open shadow roots past the first batch are visited and remain observable', () => {
  const { doc, engine, prompts, problems, timers, drain } = setup();
  // Native shadow rendering is covered by the browser fixtures. Count visits
  // here, including empty roots, independently of how many elements they hold.
  const visited = new Set(), walk = doc.createTreeWalker.bind(doc);
  doc.createTreeWalker = (root, what) => { if (what === 1 && root.host) visited.add(root); return walk(root, what); };
  for (let i = 0; i < 140; i++) {
    const host = h(doc, 'div');
    host.shadowRoot = Object.assign(h(doc, 'section'), { host, nodeType: 11 });
    doc.body.append(host);
  }
  engine.setRules([prompts.notification]);
  assert.ok(visited.size <= 64);
  assert.equal(timers.size, 1);
  assert.ok(drain() >= 2);
  assert.equal(visited.size, 140);
  assert.deepEqual(problems, []);
});

test('pausing, changing policy or losing the extension cancels outstanding batches', () => {
  for (const stop of ['pause', 'policy', 'context']) {
    const { doc, engine, prompts, isHidden, invalidate, timers, drain, problems } = setup();
    const last = notification(doc);
    doc.body.append(largeSection(doc), last);
    engine.setRules([prompts.notification]);
    assert.equal(timers.size, 1);
    if (stop === 'pause') engine.clear();
    if (stop === 'context') invalidate();
    if (stop === 'policy') engine.setRules([prompts.install]);
    if (stop === 'pause') assert.equal(timers.size, 0);
    drain();
    assert.equal(isHidden(last), false, stop);
    assert.deepEqual(problems, []);
  }
});

test('a dialog reused before the last batch never receives a stale marker', () => {
  const { doc, engine, prompts, problems, isHidden, notify, drain, timers } = setup();
  const popup = notification(doc);
  doc.body.append(popup, largeSection(doc));
  engine.setRules([prompts.notification]);
  assert.equal(timers.size, 1);
  const button = popup.children[1];
  button.textContent = 'Save';
  notify({ type: 'childList', target: button, addedNodes: button.childNodes });
  const writes = [], set = popup.setAttribute.bind(popup);
  popup.setAttribute = (name, value) => { writes.push(name); set(name, value); };
  drain();
  assert.deepEqual(writes, [], 'a stale result must never hide the new content, even temporarily');
  assert.equal(isHidden(popup), false);
  assert.deepEqual(problems, []);
});

test('a legitimate dialog opened behind the cursor keeps its page locks throughout the scan', () => {
  for (const kind of ['role', 'insert']) {
    const { doc, engine, prompts, problems, isHidden, notify, drain, rescan, timers } = setup();
    const popup = notification(doc), login = h(doc, 'section', { rect: { width: 440, height: 200 } }, h(doc, 'form'));
    const container = h(doc, 'div');
    if (kind === 'role') container.append(login);
    doc.body.append(container, popup, largeSection(doc));
    engine.setRules([prompts.notification]);
    assert.equal(timers.size, 1);
    login.setAttribute('role', 'dialog');
    doc.body.style.setProperty('overflow-y', 'hidden');
    if (kind === 'role') notify({ type: 'attributes', target: login, attributeName: 'role' });
    else {
      const wrapper = h(doc, 'div', {}, login);
      container.append(wrapper);
      notify({ type: 'childList', target: container, addedNodes: [wrapper] });
    }
    drain(() => assert.deepEqual(inline(doc.body, 'overflow-y'), ['hidden', ''], kind));
    assert.equal(isHidden(popup), true);
    assert.equal(isHidden(login), false);
    const parent = login.parentElement;
    login.remove();
    rescan({ type: 'childList', target: parent, addedNodes: [], removedNodes: [login] });
    assert.deepEqual(inline(doc.body, 'overflow-y'), ['auto', 'important']);
    assert.deepEqual(problems, []);
  }
});

test('a burst of possible actions cannot disable an existing repair or block later candidates', () => {
  const { doc, engine, prompts, problems, isHidden, notify, tick, drain, timers } = setup();
  const first = notification(doc), last = notification(doc);
  doc.body.append(first);
  engine.setRules([prompts.notification]);
  const box = h(doc, 'section');
  for (let i = 0; i < 75; i++) box.append(h(doc, 'div', { role: 'dialog' }, h(doc, 'button', {}, 'Allow')));
  box.append(last);
  doc.body.append(box);
  notify({ type: 'childList', target: doc.body, addedNodes: [box] });
  tick();
  assert.equal(isHidden(first), true);
  assert.equal(timers.size, 1);
  drain();
  assert.equal(isHidden(last), true);
  assert.deepEqual(problems, []);
});

test('the ownership cap leaves existing prompts protected and frees slots on removal', () => {
  const { doc, engine, prompts, problems, isHidden, rescan, drain } = setup();
  const promptsOnPage = Array.from({ length: 65 }, () => notification(doc));
  doc.body.append(...promptsOnPage);
  engine.setRules([prompts.notification]);
  drain();
  assert.equal(promptsOnPage.filter(isHidden).length, 64);
  promptsOnPage[0].remove();
  rescan({ type: 'childList', target: doc.body, addedNodes: [], removedNodes: [promptsOnPage[0]] });
  assert.equal(isHidden(promptsOnPage[64]), true);
  assert.deepEqual(problems, []);
  engine.clear();
  assert.equal(promptsOnPage.filter(isHidden).length, 0);
});

test('ordinary action buttons outside overlays do not exhaust the prompt candidate budget', () => {
  for (const count of [63, 64, 200]) {
    const { doc, engine, problems, isHidden, prompts } = setup();
    const grid = h(doc, 'div', { class: 'products' });
    for (let i = 0; i < count; i++) grid.append(h(doc, 'div', { class: 'card' }, h(doc, 'span', {}, 'Product ' + i), h(doc, 'button', {}, 'Add to cart')));
    const scam = h(doc, 'div', { id: 'scam', stylesheet: { position: 'fixed' }, rect: { x: 300, y: 200, width: 600, height: 300 } },
      h(doc, 'p', {}, 'Your video player is out of date. Update to continue.'), h(doc, 'button', {}, 'Update player'));
    doc.body.append(grid, scam);
    engine.setRules([prompts.notification, prompts.install]);
    assert.deepEqual(problems, [], count + ' buttons');
    assert.equal(isHidden(scam), true, count + ' buttons: the install prompt is still hidden');
  }
});

test('a site\'s permanent horizontal clipping and touch setting survive a prompt', () => {
  const { doc, engine, rescan, isHidden, prompts } = setup();
  // The site's ordinary stylesheet, present before any prompt.
  doc.body.stylesheet = { overflowX: 'hidden', touchAction: 'none' };
  doc.body.append(h(doc, 'p', {}, 'Article text'));
  engine.setRules([prompts.notification]);
  const prompt = notification(doc);
  doc.body.append(prompt);
  // The prompt script also locks vertical scrolling inline.
  doc.body.style.setProperty('overflow-y', 'hidden');
  rescan();
  assert.equal(isHidden(prompt), true);
  assert.deepEqual(inline(doc.body, 'overflow-y'), ['auto', 'important'], 'the prompt lock is released');
  assert.deepEqual(inline(doc.body, 'overflow-x'), ['', ''], 'the layout value is not overridden');
  assert.deepEqual(inline(doc.body, 'touch-action'), ['', '']);
  prompt.remove(); doc.body.style.removeProperty('overflow-y');
  for (let i = 0; i < 3; i++) rescan();
  for (const property of ['overflow-x', 'overflow-y', 'touch-action']) assert.deepEqual(inline(doc.body, property), ['', ''], property + ' after the prompt leaves');
});

test('without a resting snapshot, a leftover horizontal or touch value is released once vertical scrolling is free', () => {
  const { doc, engine, rescan, isHidden, prompts } = setup();
  doc.body.stylesheet = { overflowX: 'hidden', touchAction: 'none' };
  const prompt = notification(doc);
  doc.body.append(prompt);
  doc.body.style.setProperty('overflow-y', 'hidden');
  engine.setRules([prompts.notification]);
  assert.equal(isHidden(prompt), true);
  assert.deepEqual(inline(doc.body, 'overflow-x'), ['auto', 'important'], 'a full lock is released when nothing is known about the layout');
  prompt.remove(); doc.body.style.removeProperty('overflow-y');
  for (let i = 0; i < 3; i++) rescan();
  for (const property of ['overflow-x', 'overflow-y', 'touch-action']) assert.deepEqual(inline(doc.body, property), ['', ''], property + ' is not kept for the page\'s life');
});

test('prompt locks applied before the prompt appears are still released, and leftover lock classes keep the override', () => {
  const { doc, engine, rescan, isHidden, prompts } = setup();
  engine.setRules([prompts.notification]);
  // A deceptive page locks first, then inserts its prompt.
  doc.body.stylesheet = { overflowY: 'hidden', overflowX: 'hidden', pointerEvents: 'none' };
  rescan();
  const prompt = notification(doc);
  doc.body.append(prompt);
  rescan();
  assert.equal(isHidden(prompt), true);
  assert.deepEqual(inline(doc.body, 'overflow-y'), ['auto', 'important']);
  assert.deepEqual(inline(doc.body, 'pointer-events'), ['auto', 'important']);
  prompt.remove(); rescan();
  // The lock class is still on the page after its prompt left.
  assert.deepEqual(inline(doc.body, 'overflow-y'), ['auto', 'important']);
  doc.body.stylesheet = {}; rescan();
  for (const property of ['overflow-x', 'overflow-y', 'pointer-events']) assert.deepEqual(inline(doc.body, property), ['', ''], property);
});
