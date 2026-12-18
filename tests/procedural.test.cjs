const { test } = require('node:test');
const assert = require('node:assert/strict');
require('../src/blocking/cosmetic.js');
const filters = globalThis.BlockAdsCosmetic;
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function scanHarness({ limits, onProblem = reason => assert.fail(reason) } = {}) {
  const { Document, h } = require('./mini-dom.cjs');
  const doc = new Document(), pending = new Set();
  doc.createDocumentFragment = () => doc.createElement('div');
  let notify, watched, now = 0;
  const context = vm.createContext({
    crypto, performance: { now: () => now }, NodeFilter: { SHOW_TEXT: 4 }, BlockAdsCosmetic: filters,
    MutationObserver: class {
      constructor(fn) { notify = fn; }
      observe(node, options) { watched = options.attributeFilter; }
      disconnect() { watched = null; }
    },
    setTimeout(task) { pending.add(task); return task; }, clearTimeout(task) { pending.delete(task); }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/blocking/procedural.js'), 'utf8'), context);
  const engine = context.BlockAdsProcedural.create({ document: doc, onProblem,
    limits: { ...context.BlockAdsProcedural.DEFAULT_LIMITS, ...limits } });
  const step = () => {
    assert.equal(pending.size, 1);
    const [scan] = pending;
    pending.clear(); scan();
  };
  return { doc, h, pending, notify, engine, step, watched: () => watched, advance: ms => { now += ms; } };
}

test('empty class-based filters skip progress animations but still follow new matches and rule changes', () => {
  const { doc, h, pending, notify, engine, step, watched } = scanHarness();
  const tile = h(doc, 'span', {}, '0:10');
  doc.body.append(tile);
  const attr = attributeName => ({ type: 'attributes', attributeName, target: tile });
  const text = { type: 'characterData', target: tile.childNodes[0] };
  const labels = { selector: '.item.selected:has-text(Ad)' };
  engine.setRules([labels]); step();
  assert.ok(watched()?.includes('class') && !watched().includes('style'), 'skip progress styles at the observer');
  notify([attr('style'), text, attr('aria-valuenow'),
    { type: 'childList', target: tile, addedNodes: tile.childNodes, removedNodes: [] }]);
  assert.equal(pending.size, 0, 'no CSS subject exists for the text to match');
  tile.setAttribute('class', 'item selected');
  notify([attr('style'), attr('class')]); step();
  assert.equal(watched(), undefined, 'a candidate restores ordinary observation before its label changes');
  tile.childNodes[0].data = 'Ad';
  notify([text]); step();
  const marker = [...tile.attributes.keys()].find(name => name.startsWith('data-'));
  assert.ok(marker);
  tile.removeAttribute(marker);
  notify([attr(marker)]); step();
  assert.equal(tile.getAttribute(marker), '1');
  tile.setAttribute('class', '');
  notify([attr('class')]); step();
  assert.equal(tile.hasAttribute(marker), false);
  const other = h(doc, 'div', { class: 'item selected' }, 'Ad');
  doc.body.append(other);
  notify([{ type: 'childList', target: doc.body, addedNodes: [other], removedNodes: [] }]); step();
  assert.equal(other.getAttribute(marker), '1');
  engine.setRules([labels, { selector: '[aria-valuenow="8"]:has-text(Ad)' }]);
  other.remove(); step();
  assert.equal(watched(), undefined, 'the whole batch must be safe to narrow');
  tile.setAttribute('aria-valuenow', '8');
  notify([attr('aria-valuenow')]); step();
  assert.equal(tile.getAttribute(marker), '1');
  engine.clear();
});

test('empty upward subjects skip counter and animation churn while watching all ways a subject can appear', () => {
  const { doc, h, pending, notify, engine, step, watched } = scanHarness();
  const label = h(doc, 'div', {}, '1');
  const card = h(doc, 'article', {}, label);
  doc.body.append(card);
  const attr = attributeName => ({ type: 'attributes', target: label, attributeName });
  const counter = { type: 'characterData', target: label.childNodes[0] };
  const sidebar = { selector: 'div[id*="sidebar"][data-before-content="advertisement"]:upward(1)' };
  const promoted = { selector: '[id^="t3"].promotedlink:upward(.card)' };
  engine.setRules([sidebar, promoted, { selector: '.adLinkBar:upward(1)' }]); step();
  for (const key of ['class', 'id', 'data-before-content']) assert.ok(watched()?.includes(key), key);
  assert.ok(!watched().includes('style'));
  notify([counter, attr('style'), attr('aria-valuenow')]);
  assert.equal(pending.size, 0);
  label.setAttribute('id', 'sidebar-post');
  label.setAttribute('data-before-content', 'advertisement');
  notify([counter, attr('data-before-content')]); step();
  const marker = [...card.attributes.keys()].find(name => name.startsWith('data-'));
  assert.ok(marker);
  assert.equal(watched(), undefined, 'ancestor selectors can depend on other attributes');
  label.setAttribute('id', 't3_card');
  label.setAttribute('class', 'promotedlink');
  notify([attr('id'), attr('class')]); step();
  assert.ok(!card.hasAttribute(marker));
  card.setAttribute('class', 'card');
  notify([{ type: 'attributes', target: card, attributeName: 'class' }]); step();
  assert.ok(card.hasAttribute(marker));
  label.remove();
  notify([{ type: 'childList', target: card, addedNodes: [], removedNodes: [label] }]); step();
  assert.ok(!card.hasAttribute(marker));
  const ad = h(doc, 'span', { class: 'adLinkBar' });
  card.append(ad);
  notify([counter, { type: 'childList', target: card, addedNodes: [ad], removedNodes: [] }]); step();
  assert.ok(card.hasAttribute(marker));
  engine.setRules([sidebar, { selector: '.label:modal:upward(1)' }]); step();
  assert.equal(watched(), undefined, 'complex subjects keep full observation');
  engine.clear();
});

test('one slow pass restores stale hides and retries from the current DOM only once per rule set', () => {
  const issues = [];
  const { doc, h, pending, notify, engine, step, watched, advance } =
    scanHarness({ onProblem: (kind, error) => issues.push([kind, error?.budget]) });
  const label = h(doc, 'span', { class: 'ad' }), first = h(doc, 'div', {}, label), second = h(doc, 'div');
  doc.body.append(first, second);
  const rules = [{ selector: '.ad:upward(1)' }];
  const original = doc.querySelectorAll.bind(doc);
  let slow = false;
  doc.querySelectorAll = css => { if (slow) advance(33); return original(css); };
  engine.setRules(rules); step();
  const marker = [...first.attributes.keys()].find(name => name.startsWith('data-'));
  assert.ok(marker);
  const wake = () => notify([{ type: 'attributes', target: label, attributeName: 'class' }]);
  slow = true; wake(); step();
  assert.ok(!first.hasAttribute(marker));
  assert.deepEqual(issues, []);
  assert.equal(pending.size, 1);
  second.append(label);
  slow = false; wake(); step();
  assert.ok(second.hasAttribute(marker));
  assert.ok(!first.hasAttribute(marker));
  slow = true; wake(); step();
  assert.ok(!second.hasAttribute(marker));
  engine.setRules(rules);
  assert.deepEqual(issues, [['limit', 'time']]);
  assert.equal(watched(), null);
  assert.equal(pending.size, 0);
  engine.setRules([{ selector: '.new:upward(1)' }]); step();
  assert.equal(pending.size, 1);
  engine.clear();
  assert.equal(pending.size, 0, 'clearing cancels the delayed retry');
});

test('hard scan budgets never schedule a retry, even when the page keeps changing', () => {
  for (const budget of ['rules', 'candidates', 'operations', 'characters']) {
    const issues = [];
    const { doc, h, pending, engine, step, watched } = scanHarness({
      limits: { [budget]: 0 }, onProblem: (kind, error) => issues.push([kind, error?.budget])
    });
    doc.body.append(h(doc, 'div', { class: 'label' }, 'Sponsored'));
    const rules = [{ selector: '.label:has-text(Sponsored)' }];
    engine.setRules(rules);
    if (budget !== 'rules') step();
    engine.setRules(rules);
    assert.deepEqual(issues, [['limit', budget]]);
    assert.equal(watched(), null);
    assert.equal(pending.size, 0);
  }
});

test('offline compiler rejects malformed, non-UTF8 and excessive input without returning partial rules', () => {
  for (const input of ['{', '{}', '[{}]', JSON.stringify(Array(5001).fill(null)), Buffer.from([0xff, 0xfe]), Buffer.alloc(8 * 1024 * 1024 + 1, 32)]) {
    const result = spawnSync(process.execPath, [path.join(__dirname, '../scripts/compile-procedural.cjs')], { input, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Procedural compilation failed:/);
  }
});

test('a scoped text filter compiles as a procedure rather than invalid CSS', () => {
  const [rule] = filters.parse('example.test##.label:has-text(Sponsored):upward(1)');
  assert.deepEqual(rule.procedure, { css: '.label', ops: [{ type: 'text', value: 'Sponsored' }, { type: 'upward', count: 1 }] });
});
test('nested child and text filters preserve relative child scope and Unicode', () => {
  const plan = filters.compileSelector('.card:-abp-has(> .label:-abp-contains(广告))');
  assert.deepEqual(plan, { css: '.card', ops: [{ type: 'has', plan: { css: ':scope > .label', ops: [{ type: 'text', value: '广告' }] } }] });
});
test('native CSS stays declarative, including procedural-looking strings inside attributes', () => {
  for (const css of ['.card:has(> .label)', '[data-label=":has-text(Ad)"]', '.a:is(.b, .c)']) {
    assert.deepEqual(filters.compileSelector(css), { css, ops: [] });
  }
});

test('explicit procedural separators preserve that choice for native CSS and its exception', () => {
  const custom = filters.parse('example.test#?#.card:has(> .label)\nshop.example.test#@?#.card:has(> .label)');
  assert.deepEqual(custom[0].procedure, { css: '.card:has(> .label)', ops: [] });
  assert.equal(filters.resolve({}, 'example.test', { custom }).proceduralRules.length, 1);
  assert.equal(filters.resolve({}, 'shop.example.test', { custom }).proceduralRules.length, 0);
});
test('literal text supports quoted punctuation and escaped quotes without evaluating a pattern', () => {
  assert.equal(filters.compileSelector('.label:has-text("Ad (paid)")').ops[0].value, 'Ad (paid)');
  assert.equal(filters.compileSelector('.label:has-text("Say \\"Ad\\"")').ops[0].value, 'Say "Ad"');
  assert.throws(() => filters.compileSelector('.label:has-text(/ad+/i)'), /regular expression/i);
});
test('unsupported syntax, ambiguous scope and excessive complexity fail explicitly', () => {
  for (const selector of ['.a:has-text()', '.a:has-text("")', '.a:upward(0)', '.a:upward(11)',
    '.a:has-text(Ad) > img', '.a,.b:has-text(Ad)', '.a:not(:has-text(Ad))',
    '.a:-abp-has(+ .label)', '.a:matches-css(color: red)', '.a:has-text(Ad):remove()',
    '.a:has-text(Ad) {color:red}', '.a:has-text(/(a+)+$/)', '.a:has-text("bad\\n")',
    '.a' + ':has-text(Ad)'.repeat(9), '.a:-abp-has('.repeat(5) + '.label' + ')'.repeat(5)]) {
    assert.throws(() => filters.compileSelector(selector), undefined, selector);
  }
});
test('browser CSS validation checks each subject and ancestor selector', () => {
  const seen = [];
  filters.parse('example.test##.card:has(.label:has-text(Ad)):upward(.section)', css => { seen.push(css); return true; });
  assert.deepEqual(seen, ['.card', '.label', '.section']);
  assert.throws(() => filters.parse('example.test##.label:has-text(Ad):upward(.broken)', css => css !== '.broken'), /Line 1:.*parse/);
});
test('procedural exceptions and site exclusions remain separate from generic CSS', () => {
  const selector = '.label:has-text(Sponsored)';
  const custom = filters.parse(`example.test,~shop.example.test##${selector}\nnews.example.test#@#${selector}`);
  assert.equal(filters.resolve({}, 'example.test', { custom }).proceduralRules.length, 1);
  assert.equal(filters.resolve({}, 'shop.example.test', { custom }).proceduralRules.length, 0);
  assert.equal(filters.resolve({}, 'news.example.test', { custom }).proceduralRules.length, 0);
  assert.equal(filters.resolve({ disableAll: ['example.test'] }, 'example.test', { custom }).proceduralRules.length, 0);
  assert.equal(filters.resolve({ disableGeneric: ['example.test'] }, 'example.test', { custom }).proceduralRules.length, 1);
  assert.deepEqual(filters.resolve({}, 'example.test', { custom }).siteSelectors, []);
});
