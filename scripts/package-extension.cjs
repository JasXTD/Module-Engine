#!/usr/bin/env node
/* Release packages for Module Engine. Offline: nothing is fetched, uploaded or
   signed here; signing and store uploads need the publisher's own accounts.

   node scripts/package-extension.cjs build [--out <dir>] [--firefox-update-url <https url>]
     Writes module-engine-<version>-chromium.zip (for the Chrome Web Store and
     Microsoft Edge Add-ons), module-engine-<version>-firefox.zip (to be signed
     by Mozilla) and SHA256SUMS to dist/. Both hold exactly the files the browser
     tests load (scripts/extension-files.cjs). Each manifest drops the other
     browser's keys. Chromium also omits unpacked-only rule feedback and
     Firefox-only blocking access; Firefox omits Chromium's offscreen permission.
     With --firefox-update-url, the Firefox package also gets
     browser_specific_settings.gecko.update_url, so a signed copy updates itself
     from that address. The archives are deterministic: the same source gives
     the same bytes.

   node scripts/package-extension.cjs unpacked [--out <new folder>]
     Creates dist/v<version>/chrome-unpacked for local Chrome and Edge testing
     with blocked-request logging. Never replaces an existing folder.

   node scripts/package-extension.cjs version <x.y.z>
     Sets manifest.json's version, which must be higher than the current one.

   node scripts/package-extension.cjs firefox-update --xpi <signed.xpi> --amo-hash <sha256:hex> --link <https url> [--manifest <file>]
     Matches the archive against the signed-file hash supplied by the publisher
     from addons.mozilla.org, then checks its metadata for the update manifest. */
'use strict';
const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path'), zlib = require('node:zlib');

const root = path.resolve(__dirname, '..');
const MANIFEST = path.join(root, 'manifest.json');
const DEFAULT_UPDATES = path.join(root, 'updates', 'firefox', 'updates.json');
// 1980-01-01 00:00, the earliest DOS date: a fixed time keeps archives reproducible.
const DOS_TIME = 0, DOS_DATE = (1 << 5) | 1;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// A plain deflated ZIP: sorted entries, fixed times, no extra fields.
function zip(entries) {
  const locals = [], central = [];
  let offset = 0;
  for (const { name, data } of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!/^[\x21-\x7e][\x20-\x7e]*$/.test(name) || name.includes('\\') || name.startsWith('/') || name.split('/').includes('..')) throw new Error(`Unsupported archive path: ${name}`);
    const nameBytes = Buffer.from(name, 'ascii'), compressed = zlib.deflateRawSync(data, { level: 9 }), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(0, 8); header.writeUInt16LE(8, 10);
    header.writeUInt16LE(DOS_TIME, 12); header.writeUInt16LE(DOS_DATE, 14); header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(compressed.length, 20); header.writeUInt32LE(data.length, 24); header.writeUInt16LE(nameBytes.length, 28);
    header.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed);
    central.push(header, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  if (offset > 0xffffffff || central.length / 2 > 0xffff) throw new Error('The package is too large for a plain ZIP.');
  return Buffer.concat([...locals, directory, end]);
}

// Reads a ZIP's entries through its central directory, as browsers and stores do.
function unzip(archive) {
  let end = -1;
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 65557); i--) if (archive.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('Not a ZIP archive.');
  const count = archive.readUInt16LE(end + 10), entries = new Map();
  let at = archive.readUInt32LE(end + 16);
  for (let n = 0; n < count; n++) {
    if (archive.readUInt32LE(at) !== 0x02014b50) throw new Error('Damaged ZIP directory.');
    const method = archive.readUInt16LE(at + 10), size = archive.readUInt32LE(at + 20), nameLength = archive.readUInt16LE(at + 28);
    const extra = archive.readUInt16LE(at + 30), comment = archive.readUInt16LE(at + 32), local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    entries.set(name, () => {
      if (archive.readUInt32LE(local) !== 0x04034b50) throw new Error(`Damaged ZIP entry: ${name}`);
      const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28), body = archive.subarray(start, start + size);
      if (method === 0) return Buffer.from(body);
      if (method === 8) return zlib.inflateRawSync(body);
      throw new Error(`Unsupported ZIP compression in ${name}.`);
    });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}

const option = (args, name) => {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} needs a value.`);
  return args[index + 1];
};
const httpsUrl = (value, label) => {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${label} must be a full https:// address.`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error(`${label} must be an https:// address without a user name, password or fragment.`);
  return url.href;
};
const readManifest = () => JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const versionParts = version => {
  // Chrome and Firefox accept one to four dot-separated integers up to 65535.
  if (!/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){0,3}$/.test(version || '') || version.split('.').some(part => Number(part) > 65535)) throw new Error(`Invalid version: ${version}`);
  return version.split('.').map(Number);
};
const compareVersions = (a, b) => {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};

// Every file a manifest names must be in the package.
function checkReferences(manifest, files) {
  const present = new Set(files), missing = [];
  const need = file => { if (file && !present.has(file.replace(/^\//, ''))) missing.push(file); };
  need(manifest.background?.service_worker);
  for (const file of manifest.background?.scripts || []) need(file);
  need(manifest.action?.default_popup);
  for (const file of Object.values(manifest.action?.default_icon || {})) need(file);
  for (const file of Object.values(manifest.icons || {})) need(file);
  need(manifest.options_ui?.page);
  for (const script of manifest.content_scripts || []) for (const file of [...(script.js || []), ...(script.css || [])]) need(file);
  for (const resource of manifest.declarative_net_request?.rule_resources || []) need(resource.path);
  // The service worker loads its modules with importScripts, relative to itself.
  const worker = manifest.background?.service_worker;
  if (worker && present.has(worker)) {
    const source = fs.readFileSync(path.join(root, worker), 'utf8'), base = path.posix.dirname(worker);
    for (const call of source.matchAll(/importScripts\(([^)]*)\)/g)) for (const [, file] of call[1].matchAll(/"([^"]+)"/g)) need(path.posix.normalize(path.posix.join(base, file)));
  }
  if (missing.length) throw new Error(`The manifest names files that are not packaged: ${[...new Set(missing)].join(', ')}`);
}

// Keep only the selected browser's keys and supported permissions.
function manifestFor(target, manifest, firefoxUpdateUrl) {
  const copy = JSON.parse(JSON.stringify(manifest));
  if (target === 'chromium' || target === 'chromium-unpacked') {
    delete copy.browser_specific_settings;
    delete copy.background.scripts;
    // Our feedback consumer is onRuleMatchedDebug, available only unpacked.
    if (target === 'chromium') copy.permissions = copy.permissions.filter(permission => permission !== 'declarativeNetRequestFeedback');
    // Blocking webRequest listeners are used only by the Firefox helpers.
    if (copy.optional_permissions) copy.optional_permissions = copy.optional_permissions.filter(permission => permission !== 'webRequestBlocking');
  } else {
    delete copy.minimum_chrome_version;
    delete copy.background.service_worker;
    // Firefox uses its background document for these helpers, not offscreen.
    if (copy.optional_permissions) copy.optional_permissions = copy.optional_permissions.filter(permission => permission !== 'offscreen');
    if (!copy.browser_specific_settings?.gecko?.id) throw new Error('The Firefox package needs browser_specific_settings.gecko.id.');
    if (firefoxUpdateUrl) copy.browser_specific_settings.gecko.update_url = httpsUrl(firefoxUpdateUrl, '--firefox-update-url');
  }
  return copy;
}

// AMO inspects uncompressed files. Use the smaller decimal interpretation of 5 MB.
const FIREFOX_FILE_LIMIT = 5_000_000;

// The signed input is one rule per line. Cut only between rules so concatenating
// the arrays restores the exact original order, including Firefox regex groups.
// The native rules instead use the ID to route later per-rule enable/disable calls.
function firefoxCommunity(resource, source, rules) {
  const text = source.toString('utf8');
  for (let count = 2; count <= 8; count++) {
    const groups = Array.from({ length: count }, () => []);
    for (const rule of rules) groups[BlockAdsNetwork.communityPart(rule.id, count)].push(rule);
    const entries = [], resources = [];
    let start = 0;
    for (let i = 0; i < count; i++) {
      const last = i === count - 1;
      const end = last ? text.length : text.indexOf(',\n', Math.floor(text.length * (i + 1) / count));
      if (end <= start || !groups[i].length) throw new Error('Cannot partition Firefox community rules.');
      const part = (i ? '[\n' : '') + text.slice(start, end) + (last ? '' : '\n]\n');
      const id = i ? resource.id + '_' + (i + 1) : resource.id;
      const file = `rules/firefox-community-${i + 1}.json`;
      resources.push({ ...resource, id, path: file });
      entries.push({ name: file, data: Buffer.from(JSON.stringify(groups[i])) },
        { name: `rules/community-part-${i + 1}.json`, data: Buffer.from(part) });
      start = end + 2;
    }
    if (entries.every(entry => entry.data.length <= FIREFOX_FILE_LIMIT)) return { entries, resources };
  }
  throw new Error('Firefox community rules exceed the per-file size budget.');
}

// Keep the original signed inputs for feed verification and computing deltas.
// Firefox DNR reads its own derived files at install time.
function nativeResources(target, manifest, read) {
  require('../src/blocking/network.js');
  const entries = [];
  const firefox = target === 'firefox';
  let total = 0;
  const resources = manifest.declarative_net_request.rule_resources;
  for (const resource of [...resources]) {
    if (!['rules/ads.json', 'rules/community.json', 'rules/trackers.json'].includes(resource.path)) continue;
    if (!firefox && resource.id !== 'community_ruleset') continue;
    const source = read(resource.path);
    const rules = JSON.parse(source);
    const hardened = resource.id === 'community_ruleset' && BlockAdsNetwork.protectExceptions(rules,
      JSON.parse(read('rules/reviewed-domains.json')), JSON.parse(read('rules/site-ad-hosts-info.json')));
    if (!firefox && !hardened) continue;
    const expanded = firefox ? BlockAdsNetwork.firefoxStatic(rules).rules : rules;
    total += expanded.length;
    if (total > 29000) throw new Error('Static rule budget exceeded for ' + resource.path);
    if (firefox && resource.id === 'community_ruleset') {
      const split = firefoxCommunity(resource, source, expanded);
      resources.splice(resources.indexOf(resource), 1, ...split.resources);
      entries.push(...split.entries);
      continue;
    }
    resource.path = resource.path.replace('rules/', firefox ? 'rules/firefox-' : 'rules/guarded-');
    entries.push({ name: resource.path, data: Buffer.from(JSON.stringify(expanded)) });
  }
  return entries;
}

function entriesFor(target, manifest = readManifest(), updateUrl) {
  // Check each listed input and its parents for links on every build.
  delete require.cache[require.resolve('./extension-files.cjs')];
  const { files } = require('./extension-files.cjs');
  if (!files.includes('manifest.json')) throw new Error('The inventory has no manifest.json.');
  const targetManifest = manifestFor(target, manifest, updateUrl);
  const extra = nativeResources(target, targetManifest, file => fs.readFileSync(path.join(root, file)));
  const inputs = target === 'firefox' ? files.filter(file => file !== 'rules/community.json') : files;
  const entries = inputs.map(file => ({ name: file, data: file === 'manifest.json'
    ? Buffer.from(JSON.stringify(targetManifest, null, 2) + '\n') : fs.readFileSync(path.join(root, file)) })).concat(extra);
  checkReferences(targetManifest, entries.map(entry => entry.name));
  if (target === 'firefox') {
    const oversized = entries.filter(entry => entry.data.length > FIREFOX_FILE_LIMIT);
    if (oversized.length) throw new Error('Firefox files exceed 5 MB: ' + oversized.map(entry => entry.name).join(', '));
  }
  return entries;
}

function build(args, unpacked) {
  const updateUrl = option(args, '--firefox-update-url');
  const manifest = readManifest();
  versionParts(manifest.version);
  const out = path.resolve(option(args, '--out') || path.join(root, 'dist', unpacked ? `v${manifest.version}/chrome-unpacked` : ''));
  if (unpacked) {
    if (updateUrl) throw new Error('--firefox-update-url cannot be used with unpacked Chromium.');
    const entries = entriesFor('chromium-unpacked', manifest);
    if (!fs.mkdirSync(out, { recursive: true })) throw new Error(`${out} already exists. Choose a new folder with --out.`);
    for (const { name, data } of entries) {
      const file = path.join(out, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { flag: 'wx' });
    }
    console.log(`Load unpacked in Chrome or Edge from ${out}`);
    return;
  }
  const results = [];
  for (const target of ['chromium', 'firefox']) {
    const entries = entriesFor(target, manifest, updateUrl);
    const name = `module-engine-${manifest.version}-${target}.zip`, archive = zip(entries);
    results.push({ name, archive, sha256: crypto.createHash('sha256').update(archive).digest('hex'), files: entries.length });
  }
  fs.mkdirSync(out, { recursive: true });
  for (const { name, archive } of results) fs.writeFileSync(path.join(out, name), archive);
  fs.writeFileSync(path.join(out, 'SHA256SUMS'), results.map(({ name, sha256 }) => `${sha256}  ${name}`).join('\n') + '\n');
  for (const { name, files: count, archive } of results) console.log(`${path.join(path.relative(root, out) || out, name)}: ${count} files, ${(archive.length / 1048576).toFixed(1)} MiB`);
  if (!updateUrl) console.log('The Firefox package uses AMO-managed updates. Use --firefox-update-url only for self-distribution.');
  return results;
}

function setVersion(args) {
  const [version] = args;
  versionParts(version);
  const text = fs.readFileSync(MANIFEST, 'utf8'), current = JSON.parse(text).version;
  if (compareVersions(version, current) <= 0) throw new Error(`${version} is not higher than the current version ${current}.`);
  const updated = text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);
  if (JSON.parse(updated).version !== version) throw new Error('Could not set the version in manifest.json.');
  fs.writeFileSync(MANIFEST, updated);
  console.log(`manifest.json: ${current} -> ${version}`);
}

function firefoxUpdate(args) {
  const file = option(args, '--xpi'), link = httpsUrl(option(args, '--link') || '', '--link');
  const target = path.resolve(option(args, '--manifest') || DEFAULT_UPDATES);
  if (!file) throw new Error('Pass --xpi with the package Mozilla signed.');
  const expected = option(args, '--amo-hash') || '';
  if (!/^sha256:[0-9a-f]{64}$/i.test(expected)) throw new Error('Pass --amo-hash sha256:<64 hex digits> from the signed file in Mozilla Add-ons.');
  const archive = fs.readFileSync(file);
  const hash = 'sha256:' + crypto.createHash('sha256').update(archive).digest('hex');
  if (hash !== expected.toLowerCase()) throw new Error('The package does not match the signed-file hash from Mozilla Add-ons.');
  const entries = unzip(archive);
  if (!entries.has('manifest.json')) throw new Error('The package has no manifest.json.');
  if (!entries.has('META-INF/mozilla.rsa') && !entries.has('META-INF/cose.sig')) throw new Error('The XPI is missing Mozilla signature files.');
  const packaged = JSON.parse(entries.get('manifest.json')().toString('utf8')), gecko = packaged.browser_specific_settings?.gecko || {};
  const id = readManifest().browser_specific_settings?.gecko?.id;
  if (gecko.id !== id) throw new Error(`The package's add-on ID is ${gecko.id}, not ${id}.`);
  if (!gecko.update_url) throw new Error('The package has no update_url, so installed copies could not find later updates. Build it with --firefox-update-url.');
  versionParts(packaged.version);
  const updates = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, 'utf8')) : { addons: {} };
  if (!updates.addons || typeof updates.addons !== 'object') throw new Error(`${target} is not a Firefox update manifest.`);
  const list = (updates.addons[id] ??= { updates: [] }).updates ??= [];
  const entry = { version: packaged.version, update_link: link, update_hash: hash,
    ...(gecko.strict_min_version ? { applications: { gecko: { strict_min_version: gecko.strict_min_version } } } : {}) };
  const kept = list.filter(item => item.version !== entry.version);
  kept.push(entry);
  kept.sort((a, b) => compareVersions(a.version, b.version));
  updates.addons[id].updates = kept;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(updates, null, 2) + '\n');
  console.log(`${path.relative(root, target) || target}: ${id} ${entry.version} -> ${link}`);
  return entry;
}

module.exports = { zip, unzip, crc32, compareVersions, manifestFor, checkReferences, nativeResources, entriesFor };

if (require.main === module) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'build' || command === 'unpacked') build(args, command === 'unpacked');
    else if (command === 'version') setVersion(args);
    else if (command === 'firefox-update') firefoxUpdate(args);
    else throw new Error('Use build, unpacked, version or firefox-update. See the comment at the top of this file.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
