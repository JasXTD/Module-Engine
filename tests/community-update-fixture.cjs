/* Upstream filter-list texts for tests, made from the bundled snapshots: the
   same lists with a later version and a few real changes. Nothing is fetched. */
'use strict';
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'lists/community-lists.json'), 'utf8'));
const bundledRules = JSON.parse(fs.readFileSync(path.join(root, 'rules/community.json'), 'utf8'));
require('../src/blocking/network.js');
const legacyExceptions = BlockAdsNetwork.protectExceptions(bundledRules, require('../rules/reviewed-domains.json'), require('../rules/site-ad-hosts-info.json'));
const snapshot = id => fs.readFileSync(path.join(root, 'lists', catalog.lists.find(list => list.id === id).file), 'utf8');

// A line only EasyList has, so removing it there removes its rule. The other
// lists, uBlock filters among them, may carry the same filter.
const lines = id => new Set(snapshot(id).split('\n').map(line => line.trim()));
const easylist = lines('easylist'), others = catalog.lists.filter(list => list.id !== 'easylist').map(list => lines(list.id));
const onlyInEasyList = line => easylist.has(line) && !others.some(set => set.has(line));
// The first such plain block pattern in the bundled rules, and the first such
// domain in the first domain chunk.
const removedSingle = bundledRules.find(rule => !rule.condition.requestDomains && Object.keys(rule.condition).join() === 'urlFilter' &&
  rule.action.type === 'block' && rule.priority === 1 && onlyInEasyList(rule.condition.urlFilter));
const REMOVED_HOST = bundledRules[0].condition.requestDomains.find(host => onlyInEasyList(`||${host}^`));
const ADDED_HOST = 'fresh-ad-server.example';
// Not /.../, which EasyList syntax reads as a regular expression.
const ADDED_PATTERN = '/fresh-ad-banner.';
const ADDED_SITE_RULE = 'example.com##.fresh-ad-slot';
// A scriptlet filter, which list updates carry with site hiding.
const ADDED_SCRIPTLET_RULE = 'example.com##+js(set-constant, freshListFlag, true)';

// changes: { version, title, drop: true to drop most of the list, remove, add }
function upstream(id, { version, title, shrink = false, changes = true } = {}) {
  let text = snapshot(id);
  if (version) text = text.replace(/^! Version: .*$/m, `! Version: ${version}`);
  if (title) text = text.replace(/^! Title: .*$/m, `! Title: ${title}`);
  if (changes && id === 'easylist') {
    const lines = text.split('\n').filter(line => line.trim() !== removedSingle.condition.urlFilter && line.trim() !== `||${REMOVED_HOST}^`);
    lines.push(`||${ADDED_HOST}^`, ADDED_PATTERN, ADDED_SITE_RULE, ADDED_SCRIPTLET_RULE);
    text = lines.join('\n');
  }
  if (shrink) text = text.split('\n').slice(0, 2000).join('\n');
  return text;
}

// Fixture signing uses a throwaway key. Publisher text goes through the project's
// converter before it is ever offered to a browser as signed declarative JSON.
const crypto = require('node:crypto');
const asset = name => fs.readFileSync(path.join(root, 'rules', name));
const manifestName = 'ad-list-update.json';
const baseline = JSON.parse(asset(manifestName)).payload;
const bundledLists = JSON.parse(asset('community-info.json')).lists;
const easyVersion = bundledLists.find(list => list.id === 'easylist').version;
const ublockModified = bundledLists.find(list => list.id === 'ublock-filters').lastModified;
function easyListVersion(daysAfterBundle) {
  const year = Number(easyVersion.slice(0, 4)), month = Number(easyVersion.slice(4, 6)), day = Number(easyVersion.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day + daysAfterBundle));
  return date.toISOString().slice(0, 10).replaceAll('-', '') + '0000';
}
function signFiles(key, files, revision = baseline.revision + 1) {
  const hashes = { ...baseline.files };
  for (const [name, bytes] of Object.entries(files)) hashes[name] = crypto.createHash('sha256').update(bytes).digest('hex');
  const payload = { ...baseline, revision, files: hashes };
  const signature = crypto.sign('sha256', Buffer.from(JSON.stringify(payload)), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  return { ...files, [manifestName]: Buffer.from(JSON.stringify({ payload, signature })) };
}
function feed(key, options = {}) {
  require('../src/shared/shared.js');
  require('../src/blocking/cosmetic.js');
  require('../src/blocking/scriptlets.js');
  require('../src/blocking/community-lists.js');
  const texts = { easylist: upstream('easylist', { version: easyListVersion(1) }), ...options.texts };
  const inputs = catalog.lists.map(({ id, title }) => ({ id, title, text: texts[id] ?? snapshot(id) }));
  const protectedDomains = [...JSON.parse(asset('reviewed-domains.json')).domains.filter(item => item.category !== 'unverified'),
    ...JSON.parse(asset('site-ad-hosts-info.json'))].map(item => item.domain);
  const converted = BlockAdsCommunityLists.convert(inputs, { protectedDomains, compileSelector: BlockAdsCosmetic.compileSelector,
    parseScriptlet: BlockAdsScriptlets.parseBody });
  const files = Object.fromEntries([['community.json', converted.rules], ['community-cosmetic.json', converted.cosmetic],
    ['community-info.json', converted.info]].map(([name, value]) => [name, Buffer.from(JSON.stringify(value))]));
  return signFiles(key, { ...files, ...options.assets }, options.revision);
}

module.exports = { asset, legacyExceptions, baseline, manifestName, signFiles, feed, catalog, bundledRules, snapshot, upstream, easyListVersion, ublockModified, removedSingle, REMOVED_HOST, ADDED_HOST, ADDED_PATTERN, ADDED_SITE_RULE, ADDED_SCRIPTLET_RULE };
