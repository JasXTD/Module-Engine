/* Release packaging: deterministic archives that hold exactly the tested files,
   per-browser manifests, version bumps and the Firefox update manifest. The
   script runs only on temporary copies here; the repository's own manifest and
   update files are never written. */
'use strict';
const { test, after } = require('node:test'), assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const packaging = require('../scripts/package-extension.cjs');
const { files } = require('../scripts/extension-files.cjs');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const UPDATE_URL = 'https://raw.githubusercontent.com/owner/Module-Engine/main/updates/firefox/updates.json';
const script = path.join(root, 'scripts/package-extension.cjs');
const temporary = [];
const temp = prefix => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temporary.push(dir); return dir; };
after(() => { for (const dir of temporary) fs.rmSync(dir, { recursive: true, force: true }); });
const run = (file, ...args) => execFileSync(process.execPath, [file, ...args], { encoding: 'utf8', stdio: 'pipe' });
const fails = (file, ...args) => { try { run(file, ...args); } catch (error) { return error.stderr; } throw new Error('expected a failure: ' + args.join(' ')); };
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const names = { chromium: `module-engine-${manifest.version}-chromium.zip`, firefox: `module-engine-${manifest.version}-firefox.zip` };
const nextVersion = manifest.version.replace(/\d+$/, digits => String(Number(digits) + 1));

const builds = new Map();
function buildOnce(listed = false) {
  if (builds.has(listed)) return builds.get(listed);
  const out = temp('module-engine-package-');
  run(script, 'build', '--out', out, ...(listed ? [] : ['--firefox-update-url', UPDATE_URL]));
  const built = { out, read: name => fs.readFileSync(path.join(out, name)) };
  builds.set(listed, built);
  return built;
}

test('Firefox store archives fit the per-file parse limit and retain every signed and native rule', () => {
  const entries = packaging.unzip(buildOnce(true).read(names.firefox));
  const oversized = [...entries].filter(([, read]) => read().length > 5_000_000).map(([name]) => name);
  assert.deepEqual(oversized, [], 'Mozilla checks uncompressed files, independently of ZIP size');
  const resources = JSON.parse(entries.get('manifest.json')()).declarative_net_request.rule_resources;
  const parts = resources.filter(r => /^community_ruleset(?:_\d+)?$/.test(r.id));
  assert.ok(parts.length >= 2);
  assert.equal(entries.has('rules/community.json'), false);
  const source = parts.flatMap((_, i) => JSON.parse(entries.get(`rules/community-part-${i + 1}.json`)()));
  const bytes = Buffer.from('[\n' + source.map(r => JSON.stringify(r)).join(',\n') + '\n]\n');
  assert.equal(sha(bytes), require('../rules/ad-list-update.json').payload.files['community.json']);
  require('../src/blocking/network.js');
  BlockAdsNetwork.protectExceptions(source, require('../rules/reviewed-domains.json'), require('../rules/site-ad-hosts-info.json'));
  const expected = BlockAdsNetwork.firefoxStatic(source).rules;
  const actual = parts.flatMap((part, i) => {
    const rules = JSON.parse(entries.get(part.path)());
    assert.equal(part.enabled, false);
    assert.ok(rules.length && rules.every(rule => (rule.id - 1) % parts.length === i));
    return rules;
  });
  const byId = (a, b) => a.id - b.id;
  assert.deepEqual(actual.sort(byId), expected.sort(byId));
});

test('Firefox packaging rejects any remaining oversized file before writing an upload', () => {
  const tooLarge = { ...manifest, description: 'x'.repeat(5_000_000) };
  assert.throws(() => packaging.entriesFor('firefox', tooLarge), /exceed 5 MB: manifest\.json/);
});

test('packages hold exactly the shared files and derived browser resources', () => {
  const { read } = buildOnce();
  for (const target of ['chromium', 'firefox']) {
    const entries = packaging.unzip(read(names[target]));
    const derived = packaging.nativeResources(target, structuredClone(manifest), file => fs.readFileSync(path.join(root, file)));
    const inputs = files.filter(file => target !== 'firefox' || file !== 'rules/community.json');
    assert.deepEqual([...entries.keys()].sort(), [...inputs, ...derived.map(entry => entry.name)].sort(), target);
    for (const entry of derived) assert.ok(entries.get(entry.name)().equals(entry.data));
    for (const file of inputs) if (file !== 'manifest.json') assert.ok(entries.get(file)().equals(fs.readFileSync(path.join(root, file))), `${target}: ${file}`);
  }
});

test('each manifest keeps only its browser\'s keys and permissions, and Firefox names its update address', () => {
  const { read } = buildOnce();
  const chromium = JSON.parse(packaging.unzip(read(names.chromium)).get('manifest.json')());
  const firefox = JSON.parse(packaging.unzip(read(names.firefox)).get('manifest.json')());
  assert.equal(chromium.browser_specific_settings, undefined);
  assert.equal(chromium.background.scripts, undefined);
  assert.equal(chromium.background.service_worker, manifest.background.service_worker);
  assert.equal(chromium.minimum_chrome_version, manifest.minimum_chrome_version);
  assert.deepEqual(chromium.permissions, manifest.permissions.filter(permission => permission !== 'declarativeNetRequestFeedback'));
  assert.deepEqual(chromium.optional_permissions, manifest.optional_permissions.filter(permission => permission !== 'webRequestBlocking'));
  assert.equal(firefox.minimum_chrome_version, undefined);
  assert.equal(firefox.background.service_worker, undefined);
  assert.deepEqual(firefox.background.scripts, manifest.background.scripts);
  assert.deepEqual(firefox.permissions, manifest.permissions);
  assert.deepEqual(firefox.optional_permissions, manifest.optional_permissions.filter(permission => permission !== 'offscreen'));
  assert.deepEqual(firefox.browser_specific_settings.gecko, { ...manifest.browser_specific_settings.gecko, update_url: UPDATE_URL });
  const { background, browser_specific_settings, minimum_chrome_version, permissions, optional_permissions, ...shared } = manifest;
  for (const [target, copy] of Object.entries({ chromium, firefox })) {
    const expected = structuredClone(manifest);
    packaging.nativeResources(target, expected, file => fs.readFileSync(path.join(root, file)));
    assert.deepEqual(copy.declarative_net_request, expected.declarative_net_request);
    const { background: b, browser_specific_settings: s, minimum_chrome_version: m, permissions: p, optional_permissions: o, ...rest } = copy;
    assert.deepEqual(rest, { ...shared, declarative_net_request: expected.declarative_net_request }, 'every other key is unchanged');
  }
  void background; void browser_specific_settings; void minimum_chrome_version; void permissions; void optional_permissions;
  assert.throws(() => packaging.manifestFor('firefox', manifest, 'http://example.com/updates.json'), /https/);
});

test('unpacked Chromium keeps rule feedback without Firefox keys or changes to the store package', () => {
  const out = path.join(temp('module-engine-local-'), 'chrome-unpacked');
  run(script, 'unpacked', '--out', out);
  const store = packaging.unzip(buildOnce().read(names.chromium));
  const local = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
  assert.ok(local.permissions.includes('declarativeNetRequestFeedback'));
  assert.deepEqual(local, { ...JSON.parse(store.get('manifest.json')()), permissions: manifest.permissions });
  for (const file of files) {
    if (file !== 'manifest.json') assert.ok(fs.readFileSync(path.join(out, file)).equals(store.get(file)()), file);
  }
  fs.writeFileSync(path.join(out, 'manifest.json'), 'local edits');
  assert.match(fails(script, 'unpacked', '--out', out), /already exists/);
  assert.equal(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'), 'local edits');
});

test('both browser manifests activate protected exceptions and retain the signed baseline', () => {
  const { read } = buildOnce();
  const reviewed = require('../rules/reviewed-domains.json').domains.filter(item => item.category !== 'unverified');
  const sites = require('../rules/site-ad-hosts-info.json');
  const original = require('../rules/community.json');
  const exceptions = original.filter(rule => rule.action.type === 'allow' && /^\|\|[^/^:?|]*\*/.test(rule.condition.urlFilter));
  assert.ok(exceptions.length);
  for (const target of ['chromium', 'firefox']) {
    const entries = packaging.unzip(read(names[target]));
    const resources = JSON.parse(entries.get('manifest.json')()).declarative_net_request.rule_resources;
    const parts = resources.filter(item => /^community_ruleset(?:_\d+)?$/.test(item.id));
    const rules = parts.flatMap(item => JSON.parse(entries.get(item.path)()));
    const byId = new Map(rules.map(rule => [rule.id, rule]));
    assert.equal(byId.size, rules.length);
    const signed = target === 'firefox'
      ? parts.map((_, i) => entries.get(`rules/community-part-${i + 1}.json`)().toString().slice(2, -3)).join(',\n')
      : null;
    const baseline = signed === null ? entries.get('rules/community.json')() : Buffer.from('[\n' + signed + '\n]\n');
    assert.equal(sha(baseline), require('../rules/ad-list-update.json').payload.files['community.json']);
    for (const { id } of exceptions) {
      const excluded = new Set(byId.get(id).condition.excludedRequestDomains);
      for (const { domain } of [...reviewed, ...sites]) {
        assert.ok(excluded.has(domain), target + ' ' + id + ' ' + domain);
        if (target === 'firefox' && !/^[0-9.]+$/.test(domain)) assert.ok(excluded.has(domain + '.'));
      }
    }
    if (target === 'firefox') {
      assert.ok(resources.filter(item => item.id !== 'threats_ruleset').every(item => item.path.startsWith('rules/firefox-')));
      assert.ok(rules.some(rule => rule.condition.requestDomains?.some(host => host.endsWith('.'))));
    }
  }
});

test('archives are reproducible and SHA256SUMS lists them', () => {
  const first = buildOnce(), again = temp('module-engine-package-');
  run(script, 'build', '--out', again, '--firefox-update-url', UPDATE_URL);
  for (const name of Object.values(names)) assert.ok(first.read(name).equals(fs.readFileSync(path.join(again, name))), name + ' builds identically');
  assert.equal(first.read('SHA256SUMS').toString('utf8'), Object.values(names).map(name => `${sha(first.read(name))}  ${name}`).join('\n') + '\n');
});

test('the default Firefox upload uses AMO updates and declares optional MCP data sharing', () => {
  const entries = packaging.unzip(buildOnce(true).read(names.firefox));
  const gecko = JSON.parse(entries.get('manifest.json')()).browser_specific_settings.gecko;
  assert.equal(gecko.update_url, undefined);
  assert.equal(gecko.strict_min_version, '142.0');
  assert.equal(JSON.parse(entries.get('manifest.json')()).browser_specific_settings.gecko_android, undefined,
    'raising the minimum must not opt the untested Android platform into distribution');
  assert.deepEqual(gecko.data_collection_permissions, { required: ['none'],
    optional: ['browsingActivity', 'websiteContent', 'technicalAndInteraction'] });
  assert.ok(entries.has('src/ui/backup/backup.html'));
  assert.ok(![...entries.keys()].some(file => /^(\.claude|\.artifacts|verification|tests|scripts)\//.test(file)));
});

test('the archive format round-trips and its checksums are standard CRC-32', () => {
  const entries = [{ name: 'b/two.txt', data: Buffer.from('second') }, { name: 'a.txt', data: Buffer.alloc(0) }, { name: 'manifest.json', data: Buffer.from('{}') }];
  const read = packaging.unzip(packaging.zip(entries));
  assert.deepEqual([...read.keys()], ['a.txt', 'b/two.txt', 'manifest.json'], 'entries are sorted');
  for (const { name, data } of entries) assert.ok(read.get(name)().equals(data), name);
  assert.equal(packaging.crc32(Buffer.from('123456789')), 0xcbf43926);
  for (const name of ['../escape', '/absolute', 'back\\slash', 'ünicode']) assert.throws(() => packaging.zip([{ name, data: Buffer.alloc(1) }]), /Unsupported archive path/, name);
});

test('every file a manifest names must be packaged', () => {
  assert.throws(() => packaging.checkReferences({ background: { service_worker: 'missing.js' }, icons: { 16: 'icons/none.png' } }, ['manifest.json']),
    /not packaged: missing\.js, icons\/none\.png/);
  packaging.checkReferences(packaging.manifestFor('chromium', manifest), files);
  packaging.checkReferences(packaging.manifestFor('firefox', manifest), files);
});

test('version bumps must go up and keep the manifest otherwise unchanged', () => {
  const copy = temp('module-engine-version-');
  fs.mkdirSync(path.join(copy, 'scripts'));
  fs.copyFileSync(script, path.join(copy, 'scripts/package-extension.cjs'));
  fs.copyFileSync(path.join(root, 'manifest.json'), path.join(copy, 'manifest.json'));
  const local = path.join(copy, 'scripts/package-extension.cjs'), before = fs.readFileSync(path.join(copy, 'manifest.json'), 'utf8');
  assert.match(fails(local, 'version', manifest.version), /not higher/);
  assert.match(fails(local, 'version', '1.2.x'), /Invalid version/);
  assert.match(fails(local, 'version', '70000.0.0'), /Invalid version/);
  run(local, 'version', nextVersion);
  const after = fs.readFileSync(path.join(copy, 'manifest.json'), 'utf8');
  assert.equal(JSON.parse(after).version, nextVersion);
  assert.equal(after, before.replace(`"version": "${manifest.version}"`, `"version": "${nextVersion}"`), 'only the version changed');
  assert.ok(packaging.compareVersions('1.10.0', '1.9.9') > 0 && packaging.compareVersions('2.0', '2.0.0') === 0);
});

test('the Firefox update manifest requires the publisher hash, signature markers, this ID and an update address', () => {
  const { read } = buildOnce(), dir = temp('module-engine-updates-'), updates = path.join(dir, 'updates.json');
  const firefox = packaging.unzip(read(names.firefox));
  const repack = (changes = {}, signed = true) => {
    const entries = [...firefox.keys()].map(name => ({ name, data: firefox.get(name)() }));
    const packaged = JSON.parse(entries.find(entry => entry.name === 'manifest.json').data);
    Object.assign(packaged, changes.manifest || {});
    if (changes.gecko) packaged.browser_specific_settings.gecko = { ...packaged.browser_specific_settings.gecko, ...changes.gecko };
    entries.find(entry => entry.name === 'manifest.json').data = Buffer.from(JSON.stringify(packaged));
    // Stand-ins for the signature files Mozilla adds; they are not checked cryptographically.
    if (signed) entries.push({ name: 'META-INF/cose.sig', data: Buffer.from('signature') }, { name: 'META-INF/mozilla.rsa', data: Buffer.from('signature') });
    const file = path.join(dir, `pkg-${crypto.randomBytes(4).toString('hex')}.xpi`);
    fs.writeFileSync(file, packaging.zip(entries));
    return file;
  };
  const link = version => `https://github.com/owner/Module-Engine/releases/download/v${version}/module-engine-${version}-firefox.xpi`;
  // These are fixture digests. A release uses the independent signed-file hash from AMO.
  const hash = file => 'sha256:' + sha(fs.readFileSync(file));
  const args = (file, version) => ['firefox-update', '--xpi', file, '--link', link(version), '--manifest', updates];
  const add = (file, version) => run(script, ...args(file, version), '--amo-hash', hash(file));
  const rejected = file => fails(script, ...args(file, '1'), '--amo-hash', hash(file));
  const current = repack(), later = repack({ manifest: { version: nextVersion } });
  assert.notEqual(hash(current), hash(later), 'the two release fixtures must have different hashes');
  assert.match(fails(script, ...args(current, manifest.version)), /--amo-hash/);
  assert.match(fails(script, ...args(current, manifest.version), '--amo-hash', 'sha256:invalid'), /--amo-hash/);
  assert.match(fails(script, ...args(current, manifest.version), '--amo-hash', hash(later)), /does not match/);
  assert.match(rejected(repack({}, false)), /signature files/);
  assert.match(rejected(repack({ gecko: { id: 'other@example.com' } })), /add-on ID is other@example.com/);
  assert.match(rejected(repack({ gecko: { update_url: undefined } })), /no update_url/);
  assert.match(fails(script, 'firefox-update', '--xpi', repack(), '--link', 'http://example.com/a.xpi', '--manifest', updates), /https/);
  assert.equal(fs.existsSync(updates), false, 'refused packages write nothing');
  add(later, nextVersion);
  add(current, manifest.version);
  const beforeRejection = fs.readFileSync(updates);
  assert.match(fails(script, ...args(later, nextVersion), '--amo-hash', hash(current)), /does not match/);
  assert.deepEqual(fs.readFileSync(updates), beforeRejection);
  add(current, manifest.version);
  const written = JSON.parse(fs.readFileSync(updates, 'utf8'));
  const id = manifest.browser_specific_settings.gecko.id;
  assert.deepEqual(Object.keys(written), ['addons']);
  assert.deepEqual(written.addons[id].updates.map(entry => entry.version), [manifest.version, nextVersion], 'sorted by version, one entry per version');
  assert.deepEqual(written.addons[id].updates[1], { version: nextVersion, update_link: link(nextVersion), update_hash: 'sha256:' + sha(fs.readFileSync(later)),
    applications: { gecko: { strict_min_version: manifest.browser_specific_settings.gecko.strict_min_version } } });
});
