/* Filter-list updates: list checks, version order, download limits and the
   change from the bundled rules. The change must make the bundled rules behave
   exactly as the converted new lists, rule by rule and domain by domain. */
'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '..');
require('../src/shared/shared.js');
require('../src/blocking/scriptlets.js');
require('../src/blocking/cosmetic.js');
require('../src/blocking/community-lists.js');
require('../src/background/threat-updates.js');
require('../src/background/community-updates.js');
const { ModuleEngineCommunityUpdates: updates, BlockAdsCommunityLists: lists, BlockAdsCosmetic: cosmetic, BlockAdsScriptlets: scriptlets } = globalThis;
const fixture = require('./community-update-fixture.cjs');
const json = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const protectedDomains = [...json('rules/reviewed-domains.json').domains.filter(item => item.category !== 'unverified').map(item => item.domain),
  ...json('rules/site-ad-hosts-info.json').map(item => item.domain)];
// As the extension converts: downloaded texts, and the packaged snapshot of lists that change only with releases.
const convert = texts => lists.convert(fixture.catalog.lists.map(list => ({ id: list.id, title: list.title,
  text: texts[list.id] ?? fixture.snapshot(list.id) })),
{ protectedDomains, compileSelector: cosmetic.compileSelector, parseScriptlet: scriptlets.parseBody });

// What a set of rules does: one fact per merged domain, one per other rule.
function facts(rules) {
  const result = new Set();
  const key = value => JSON.stringify(value, Object.keys(value).sort());
  for (const rule of rules) {
    const { requestDomains, ...condition } = rule.condition;
    const meaning = JSON.stringify([rule.priority, rule.action.type, Object.keys(condition).sort().map(name => [name, condition[name]])]);
    if (requestDomains) for (const host of requestDomains) result.add(meaning + '|' + host);
    else result.add(meaning);
  }
  void key;
  return result;
}
const applied = (bundled, change) => [...bundled.filter(rule => !change.disable.includes(rule.id)), ...change.add];

test('matching signed revisions do not reset the age of individual snapshots', () => {
  const now = Date.parse('2026-12-16T12:00:00Z');
  const daysAgo = days => ({ downloadedAtUtc: new Date(now - days * 86400000).toISOString() });
  assert.equal(updates.freshness([daysAgo(1), daysAgo(89)], now), '');
  assert.match(updates.freshness([daysAgo(0), daysAgo(90)], now), /90 days/);
  for (const rows of [[], [{}], [daysAgo(-1)], [{ downloadedAtUtc: 'invalid' }]]) assert.match(updates.freshness(rows, now), /could not be verified/);
});

test('unchanged lists need no change, and real edits change only what they touch', () => {
  const same = convert({ easylist: fixture.upstream('easylist', { changes: false }), 'easylist-china': fixture.upstream('easylist-china') });
  assert.deepEqual(updates.difference(fixture.bundledRules, same.rules), { disable: [], add: [] });
  const edited = convert({ easylist: fixture.upstream('easylist'), 'easylist-china': fixture.upstream('easylist-china') });
  const change = updates.difference(fixture.bundledRules, edited.rules);
  assert.deepEqual(change.disable, [1, fixture.removedSingle.id], 'the chunk that lost a domain and the dropped pattern');
  assert.equal(change.add.length, 3, 'the chunk without its dropped domain, the new domain, the new pattern');
  assert.deepEqual(change.add.map(rule => rule.id), [1000001, 1000002, 1000003]);
  assert.equal(change.add[0].condition.requestDomains.length, 999);
  assert.ok(!change.add[0].condition.requestDomains.includes(fixture.REMOVED_HOST));
  assert.deepEqual(change.add[1].condition.requestDomains, [fixture.ADDED_HOST]);
  assert.equal(change.add[2].condition.urlFilter, fixture.ADDED_PATTERN);
  assert.deepEqual(facts(applied(fixture.bundledRules, change)), facts(edited.rules), 'bundled rules plus the change behave as the new lists');
  assert.deepEqual(edited.cosmetic.hide['example.com'], ['.fresh-ad-slot']);
});

test('the change stays exact for added, emptied and new domain groups', () => {
  const rule = (id, priority, action, condition) => ({ id, priority, action: { type: action }, condition });
  const bundled = [rule(1, 1, 'block', { requestDomains: ['a.test', 'b.test'] }), rule(2, 1, 'block', { requestDomains: ['c.test'] }),
    rule(3, 2, 'allow', { requestDomains: ['x.test'], domainType: 'thirdParty' }), rule(4, 1, 'block', { urlFilter: '/ad/' })];
  const converted = [rule(1, 1, 'block', { requestDomains: ['a.test', 'b.test', 'c.test', 'd.test'] }),
    rule(2, 3, 'block', { requestDomains: ['z.test'], domainType: 'thirdParty' }), rule(3, 1, 'block', { urlFilter: '/ad/' })];
  const change = updates.difference(bundled, converted, { chunk: 2 });
  assert.deepEqual(change.disable, [3], 'only the group that vanished');
  assert.deepEqual(change.add.map(item => item.condition.requestDomains), [['d.test'], ['z.test']]);
  assert.deepEqual(facts(applied(bundled, change)), facts(converted));
});

test('a set is newer only when no list is older and one list changed', () => {
  const inUse = [{ id: 'easylist', version: '202610191756' }, { id: 'easylist-china', version: '202610191803' }];
  const set = (a, b) => [{ id: 'easylist', title: 'EasyList', version: a }, { id: 'easylist-china', title: 'EasyList China', version: b }];
  assert.equal(updates.compareVersions(inUse, set('202610191756', '202610191803')), false);
  assert.equal(updates.compareVersions(inUse, set('202611171200', '202610191803')), true);
  assert.throws(() => updates.compareVersions(inUse, set('202611171200', '202610010000')), /EasyList China \(202610010000\) is older/);
  assert.throws(() => updates.compareVersions(inUse, set('202611171200', '20200101')), /older/);
  assert.throws(() => updates.compareVersions(inUse, set('20261019175559', '202610191803')), /older/);
  assert.equal(updates.compareVersions(inUse, set('20261019175600', '202610191803')), false, 'extra zero seconds do not advance a list');
  assert.equal(updates.compareVersions(inUse, set('20261020', '202610191803')), true, 'a later day is newer even without a time');
});

test('a conversion that lost most of the bundled rules is refused', () => {
  const bundledInfo = json('rules/community-info.json');
  const shrunk = convert({ easylist: fixture.upstream('easylist', { shrink: true }), 'easylist-china': fixture.upstream('easylist-china', { shrink: true }) });
  assert.throws(() => updates.checkSize(shrunk.info, bundledInfo), /under half of the bundled/);
  updates.checkSize(convert({ easylist: fixture.upstream('easylist'), 'easylist-china': fixture.upstream('easylist-china') }).info, bundledInfo);
});

test('the shipped manifest is trusted and matches all four packaged assets', async () => {
  require('../src/shared/update-config.js');
  const envelope = json('rules/ad-list-update.json');
  const payload = await updates.verifyManifest(envelope, ModuleEngineUpdateConfig.keys);
  for (const [file, hash] of Object.entries(payload.files)) {
    assert.equal(require('node:crypto').createHash('sha256').update(fixture.asset(file)).digest('hex'), hash, file);
  }
  assert.ok(updates.validRules(fixture.bundledRules));
  const core = json('rules/ads.json');
  assert.ok(updates.validRules(core, true));
  assert.ok(updates.validRules([{ ...core[0], priority: 2 }], true), 'reviewed core rules also permit priority two');
  for (const action of [{ type: 'redirect' }, { type: 'modifyHeaders' }]) {
    assert.equal(updates.validRules([{ ...core[0], action }], true), false);
  }
  assert.equal(updates.validRules([{ ...fixture.bundledRules[0], condition: { resourceTypes: ['script'] } }]), false,
    'community rules require a URL or host scope');
});

test('signed asset requests stay at fixed names, reject redirects, and enforce streamed byte limits', async () => {
  const base = 'https://project.example/rules/', name = 'community-info.json';
  const manifest = fixture.baseline;
  let calls = 0;
  const fetcher = async (url, opts) => {
    calls++;
    assert.equal(url, base + name);
    assert.deepEqual([opts.credentials, opts.referrerPolicy, opts.cache, opts.redirect], ['omit', 'no-referrer', 'no-store', 'error']);
    return new Response(fixture.asset(name));
  };
  assert.deepEqual(await updates.fetchAsset(base, name, manifest, fetcher), json('rules/' + name));
  await assert.rejects(updates.fetchAsset(base, 'https://untrusted.example/include', manifest, fetcher), /Unknown/);
  assert.equal(calls, 1);
  let cancelled = false;
  const stream = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(updates.FILES[name] + 1)); }, cancel() { cancelled = true; } });
  await assert.rejects(updates.fetchAsset(base, name, manifest, () => new Response(stream, { headers: { 'content-length': '1' } })), /larger than/);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test('newer signed revisions cannot roll a supplemental uBlock snapshot backwards', () => {
  const version = day => ({ id:'ublock-privacy', title:'Privacy', lastModified:day + ' Dec 2026 08:30 UTC' });
  assert.equal(updates.compareVersions([version(10)], [version(11)]), true);
  assert.equal(updates.compareVersions([version(10)], [version(10)]), false);
  assert.throws(() => updates.compareVersions([version(10)], [version(9)]), /older/);
  assert.throws(() => updates.compareVersions([version(10)], [version('invalid')]), /Invalid/);
});
