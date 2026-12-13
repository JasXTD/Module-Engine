/* Signed reported-threat updates: signature, evidence binding, replay and
   expiry refusal, address rules, bounded downloads, the release config and the
   signing script. Uses throwaway keys generated per run, never the project's
   signing key, and runs the script only on a temporary copy. */
'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { keyPair, updateFolder } = require('./threat-update-fixture.cjs');
const root = path.resolve(__dirname, '..');
const NOW = Date.parse('2026-11-18T00:00:00Z');

function load(configText) {
  // Share this realm's Uint8Array, as tests/evidence.test.cjs does: in the
  // extension everything runs in one realm, and evidence.js checks instanceof.
  const context = { crypto: globalThis.crypto, Uint8Array, TextDecoder, TextEncoder, URL, AbortController, setTimeout, clearTimeout, atob, console };
  context.globalThis = context;
  vm.createContext(context);
  if (configText) vm.runInContext(configText, context, { filename: 'update-config.js' });
  for (const file of ['src/shared/shared.js', 'src/blocking/evidence.js', 'src/background/threat-updates.js']) vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  return context;
}
const updates = load().ModuleEngineThreatUpdates;
function signedFiles(privateKey) {
  const files = updateFolder({ privateKey });
  return { rules: new Uint8Array(files['threats.json']), policy: new Uint8Array(files['threat-policy.json']),
    evidence: new Uint8Array(files['threat-evidence.json']), signature: files['threat-evidence.sig'].toString().trim() };
}
const flip = (bytes, at) => { const copy = Uint8Array.from(bytes); copy[at] ^= 0x01; return copy; };

test('a list signed by a trusted key and reviewed later than the one in use is accepted', async () => {
  const { privateKey, jwk } = keyPair();
  const result = await updates.check(signedFiles(privateKey), { keys: [jwk], now: NOW, currentReviewedAt: '2026-09-01T00:00:00Z' });
  assert.equal(result.newer, true);
  assert.equal(result.rules.length, result.catalog.domains.length);
  const dynamic = updates.dynamicRules(result.rules);
  assert.equal(dynamic[0].id, updates.RULE_ID_BASE + 1, 'installed rules use their own ID range');
  assert.deepEqual(dynamic[0].condition, result.rules[0].condition);
});

test('a list from the same or an earlier review is not installed again', async () => {
  const { privateKey, jwk } = keyPair();
  const files = signedFiles(privateKey);
  for (const current of ['2026-10-18T00:00:00Z', '2026-11-01T00:00:00Z']) {
    const result = await updates.check(files, { keys: [jwk], now: NOW, currentReviewedAt: current });
    assert.equal(result.newer, false, 'replaying an older signed list changes nothing: ' + current);
    assert.equal(result.rules, undefined);
  }
});

test('unsigned, wrongly signed and tampered lists are refused', async () => {
  const trusted = keyPair(), other = keyPair();
  const good = signedFiles(trusted.privateKey);
  const options = { keys: [trusted.jwk], now: NOW };
  await assert.rejects(updates.check(signedFiles(other.privateKey), options), /not signed by a key/, 'another key');
  await assert.rejects(updates.check(good, { ...options, keys: [] }), /not signed by a key/, 'no trusted keys');
  await assert.rejects(updates.check({ ...good, evidence: flip(good.evidence, 40) }, options), /not signed by a key/, 'changed evidence');
  await assert.rejects(updates.check({ ...good, rules: flip(good.rules, 30) }, options), /does not match/, 'changed rules');
  await assert.rejects(updates.check({ ...good, policy: flip(good.policy, 30) }, options), /does not match|Unexpected|JSON/, 'changed policy');
  await assert.rejects(updates.check({ ...good, signature: 'not base64!' }, options), /base64/);
  await assert.rejects(updates.check({ ...good, signature: Buffer.alloc(32).toString('base64') }, options), /wrong length/);
});

test('expired and future-dated lists are refused', async () => {
  const { privateKey, jwk } = keyPair();
  const files = signedFiles(privateKey);
  await assert.rejects(updates.check(files, { keys: [jwk], now: Date.parse('2027-02-28T00:00:00Z') }), /already expired/);
  await assert.rejects(updates.check(files, { keys: [jwk], now: Date.parse('2026-10-17T00:00:00Z') }), /future/);
});

test('update addresses must be https, or http on this computer only', () => {
  assert.equal(updates.sourceUrl('https://raw.githubusercontent.com/owner/Module-Engine/main/updates/threats'),
    'https://raw.githubusercontent.com/owner/Module-Engine/main/updates/threats/', 'a trailing slash is added');
  assert.equal(updates.sourceUrl('http://127.0.0.1:8080/updates/'), 'http://127.0.0.1:8080/updates/');
  for (const bad of ['http://example.com/updates/', 'ftp://example.com/', 'https://user:pass@example.com/', 'https://example.com/?a=1', 'https://example.com/#x', 'updates/threats', '']) {
    assert.throws(() => updates.sourceUrl(bad), /https|address/, bad);
  }
});

test('downloads carry no cookies, referrer or redirects, and stop at the size limit', async () => {
  const seen = [];
  const reply = (body, { status = 200, length } = {}) => ({ ok: status >= 200 && status < 300, status,
    headers: { get: name => name === 'content-length' && length !== undefined ? String(length) : null },
    body: new Response(body).body });
  const fetcher = async (url, options) => { seen.push({ url, options }); return reply('{"ok":true}'); };
  const bytes = await updates.download('https://example.com/u/', 'threats.json', 100, fetcher);
  assert.equal(new TextDecoder().decode(bytes), '{"ok":true}');
  assert.equal(seen[0].url, 'https://example.com/u/threats.json');
  assert.equal(seen[0].options.credentials, 'omit');
  assert.equal(seen[0].options.redirect, 'error');
  assert.equal(seen[0].options.referrerPolicy, 'no-referrer');
  assert.equal(seen[0].options.cache, 'no-store');
  await assert.rejects(updates.download('https://example.com/u/', 'a.json', 5, async () => reply('{"long":true}')), /larger than 5 bytes/, 'measured body');
  await assert.rejects(updates.download('https://example.com/u/', 'a.json', 5, async () => reply('{}', { length: 999 })), /larger than 5 bytes/, 'declared length');
  await assert.rejects(updates.download('https://example.com/u/', 'a.json', 5, async () => reply('', { status: 404 })), /HTTP 404/);
});

test('signed-list downloads cancel oversized streams without a declared length', async () => {
  let reads = 0, cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (++reads > 2) return controller.close();
      controller.enqueue(Uint8Array.of(1, 2, 3));
    },
    cancel() { cancelled = true; }
  }, { highWaterMark: 0 });
  await assert.rejects(updates.download('https://example.test/', 'policy.json', 5, async () => new Response(body)), /larger than 5 bytes/);
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test('fetchUpdate reads the signature first and all four files from one folder', async () => {
  const { privateKey } = keyPair();
  const files = signedFiles(privateKey), order = [];
  const bodies = { 'threat-evidence.sig': new TextEncoder().encode(files.signature), 'threats.json': files.rules, 'threat-policy.json': files.policy, 'threat-evidence.json': files.evidence };
  const fetcher = async url => { const name = url.split('/').pop(); order.push(name);
    return new Response(bodies[name]); };
  const fetched = await updates.fetchUpdate('https://example.com/updates/threats', fetcher);
  assert.equal(order[0], 'threat-evidence.sig');
  assert.deepEqual([...order].sort(), ['threat-evidence.json', 'threat-evidence.sig', 'threat-policy.json', 'threats.json']);
  assert.deepEqual(fetched.rules, files.rules);
  const roundTrip = updates.restore(updates.store(fetched));
  assert.deepEqual(roundTrip.evidence, files.evidence, 'stored text gives back the verified bytes');
  assert.equal(roundTrip.signature, files.signature);
});

test('verify checks the signature and evidence but leaves dates to the caller', async () => {
  const { privateKey, jwk } = keyPair();
  const files = signedFiles(privateKey);
  const later = Date.parse('2027-06-01T00:00:00Z');
  await assert.rejects(updates.check(files, { keys: [jwk], now: later }), /already expired/);
  const verified = await updates.verify(files, [jwk]);
  assert.equal(verified.policy.expiresAt, '2027-02-28T00:00:00Z', 'an expired installed list still verifies, so it can be shown as expired');
  assert.equal(verified.rules.length, verified.catalog.domains.length);
  await assert.rejects(updates.verify({ ...files, rules: flip(files.rules, 30) }, [jwk]), /does not match/);
});

test('without explicit keys, only the keys in the release config are trusted', async () => {
  const { privateKey, jwk } = keyPair();
  const trusting = load(`globalThis.ModuleEngineUpdateConfig = Object.freeze({ threatSource: '', keys: Object.freeze([${JSON.stringify(jwk)}]) });`);
  assert.equal((await trusting.ModuleEngineThreatUpdates.check(signedFiles(privateKey), { now: NOW })).newer, true);
  const shipped = load(fs.readFileSync(path.join(root, 'src/shared/update-config.js'), 'utf8'));
  await assert.rejects(shipped.ModuleEngineThreatUpdates.check(signedFiles(privateKey), { now: NOW }), /not signed by a key/, 'the shipped config does not trust a throwaway key');
  await assert.rejects(load().ModuleEngineThreatUpdates.check(signedFiles(privateKey), { now: NOW }), /not signed by a key/, 'no config means no trusted keys');
});

test('the release pins its HTTPS feed and contains only public verification keys', async () => {
  const context = load(fs.readFileSync(path.join(root, 'src/shared/update-config.js'), 'utf8'));
  const { threatSource, keys } = context.ModuleEngineUpdateConfig;
  assert.ok(Object.isFrozen(context.ModuleEngineUpdateConfig) && Object.isFrozen(keys) && keys.every(Object.isFrozen));
  assert.equal(threatSource, 'https://raw.githubusercontent.com/JasXTD/Module-Engine/main/updates/threats/');
  assert.ok(keys.length > 0);
  for (const key of keys) {
    assert.deepEqual(Object.keys(key).sort(), ['crv', 'kid', 'kty', 'x', 'y']);
    await crypto.webcrypto.subtle.importKey('jwk', { kty: key.kty, crv: key.crv, x: key.x, y: key.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  }
  assert.equal(new Set(keys.map(key => key.kid)).size, keys.length, 'key IDs are unique');
});

test('the signing script makes a key outside the repository, sets the source and publishes a folder that verifies', () => {
  // A temporary copy of only the files the script uses; the real config is never written.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'module-engine-signing-')), keys = fs.mkdtempSync(path.join(os.tmpdir(), 'module-engine-key-'));
  try {
    for (const file of ['scripts/update-signing.cjs', 'src/shared/update-config.js', 'src/shared/shared.js', 'src/blocking/evidence.js', 'src/background/threat-updates.js', 'src/background/community-updates.js',
      'rules/threats.json', 'rules/threat-policy.json', 'rules/threat-evidence.json']) {
      fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
      fs.copyFileSync(path.join(root, file), path.join(copy, file));
    }
    const script = path.join(copy, 'scripts/update-signing.cjs'), key = path.join(keys, 'signing.pem');
    const passphrase = crypto.randomBytes(32).toString('hex');
    const env = { ...process.env, MODULE_ENGINE_SIGNING_PASSPHRASE: passphrase };
    const run = (...args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe', env });
    const fails = (...args) => { try { run(...args); } catch (error) { return error.stderr; } throw new Error('expected a failure: ' + args.join(' ')); };
    const configPath = path.join(copy, 'src/shared/update-config.js');
    const before = fs.readFileSync(configPath);
    for (const dir of [copy, path.join(copy, '..archive')]) {
      const destination = path.join(dir, 'inside.pem');
      assert.match(fails('create-key', '--key', destination), /outside the repository/);
      assert.equal(fs.existsSync(destination), false);
    }
    const alias = path.join(keys, 'checkout');
    fs.symlinkSync(copy, alias, process.platform === 'win32' ? 'junction' : 'dir');
    assert.match(fails('create-key', '--key', path.join(alias, 'nested', 'key.pem')), /outside the repository/);
    assert.equal(fs.existsSync(path.join(copy, 'nested')), false, 'rejection precedes directory creation');
    const sentinel = path.join(copy, 'sentinel'), linked = path.join(keys, 'linked.pem');
    fs.writeFileSync(sentinel, 'original');
    fs.linkSync(sentinel, linked);
    assert.match(fails('create-key', '--key', linked, '--replace'), /regular file with no other links/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'original');
    assert.deepEqual(fs.readFileSync(configPath), before, 'rejected destinations preserve the trust configuration');
    const created = run('create-key', '--key', key);
    assert.doesNotMatch(created, /BEGIN [A-Z ]*PRIVATE KEY|"d"\s*:/);
    const encrypted = fs.readFileSync(key);
    assert.match(encrypted.toString(), /^-----BEGIN ENCRYPTED PRIVATE KEY-----/);
    assert.throws(() => crypto.createPrivateKey(encrypted));
    const privateKey = crypto.createPrivateKey({ key: encrypted, passphrase });
    const migrated = path.join(keys, 'old.pem');
    const original = privateKey.export({ format: 'pem', type: 'pkcs8' });
    fs.writeFileSync(migrated, original, { mode: 0o600 });
    assert.match(fails('protect-key', '--key', migrated, '--replace'), /Use protect-key/);
    env.MODULE_ENGINE_SIGNING_PASSPHRASE = 'short';
    assert.match(fails('protect-key', '--key', migrated), /strong secret/);
    assert.equal(fs.readFileSync(migrated, 'utf8'), original);
    env.MODULE_ENGINE_SIGNING_PASSPHRASE = passphrase;
    run('protect-key', '--key', migrated);
    const protectedBytes = fs.readFileSync(migrated);
    assert.match(protectedBytes.toString(), /^-----BEGIN ENCRYPTED PRIVATE KEY-----/);
    assert.ok(crypto.createPrivateKey({ key: protectedBytes, passphrase }).equals(privateKey));
    assert.match(fails('protect-key', '--key', migrated), /unencrypted PKCS/);
    assert.deepEqual(fs.readFileSync(migrated), protectedBytes);
    assert.match(fails('protect-key', '--key', linked), /regular file/);
    delete env.MODULE_ENGINE_SIGNING_PASSPHRASE;
    assert.match(fails('publish-threats', '--key', key), /MODULE_ENGINE_SIGNING_PASSPHRASE/);
    env.MODULE_ENGINE_SIGNING_PASSPHRASE = passphrase;
    assert.match(fails('create-key', '--key', key), /already exists/, 'an existing key is never overwritten silently');
    assert.match(fails('set-source', 'http://example.com/updates/'), /https/);
    run('set-source', 'https://raw.githubusercontent.com/owner/Module-Engine/main/updates/threats');
    const config = load(fs.readFileSync(path.join(copy, 'src/shared/update-config.js'), 'utf8')).ModuleEngineUpdateConfig;
    assert.equal(config.threatSource, 'https://raw.githubusercontent.com/owner/Module-Engine/main/updates/threats/');
    assert.equal(config.adSource, 'https://raw.githubusercontent.com/JasXTD/Module-Engine/main/rules/', 'setting a threat source preserves the ad feed');
    const originalKeys = load(fs.readFileSync(path.join(root, 'src/shared/update-config.js'), 'utf8')).ModuleEngineUpdateConfig.keys;
    assert.deepEqual(Array.from(config.keys.slice(0, -1), key => key.kid), Array.from(originalKeys, key => key.kid));
    const testKey = config.keys.at(-1);
    assert.match(fs.readFileSync(path.join(copy, 'src/shared/update-config.js'), 'utf8'), /^\/\* Signed-update settings/, 'the explanatory header is kept');
    const expired = Date.now() >= Date.parse(JSON.parse(fs.readFileSync(path.join(root, 'rules/threat-policy.json'), 'utf8')).expiresAt);
    if (expired) { assert.match(fails('publish-threats', '--key', key), /already expired/, 'an expired list is never published'); return; }
    // Windows prints the folder with a backslash.
    assert.match(run('publish-threats', '--key', key), /^Signed updates[\\/]threats: \d+ hosts, reviewed \d{4}-\d{2}-\d{2}/);
    const folder = path.join(copy, 'updates/threats');
    assert.deepEqual(fs.readdirSync(folder).sort(), ['threat-evidence.json', 'threat-evidence.sig', 'threat-policy.json', 'threats.json']);
    for (const file of ['threats.json', 'threat-policy.json', 'threat-evidence.json']) assert.ok(fs.readFileSync(path.join(folder, file)).equals(fs.readFileSync(path.join(root, 'rules', file))), file + ' is copied byte for byte');
    const signature = fs.readFileSync(path.join(folder, 'threat-evidence.sig'), 'utf8');
    const publicKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: testKey.x, y: testKey.y }, format: 'jwk' });
    assert.ok(crypto.verify('sha256', fs.readFileSync(path.join(folder, 'threat-evidence.json')), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature.trim(), 'base64')));
    const originalRules = fs.readFileSync(path.join(folder, 'threats.json'));
    fs.appendFileSync(path.join(copy, 'rules/threats.json'), ' ');
    assert.match(fails('publish-threats', '--key', key), /does not match/);
    assert.deepEqual(fs.readFileSync(path.join(folder, 'threats.json')), originalRules);
    assert.equal(fs.readFileSync(path.join(folder, 'threat-evidence.sig'), 'utf8'), signature, 'a rejected update preserves the signed feed');
    run('create-key', '--key', key, '--replace');
    const replaced = load(fs.readFileSync(path.join(copy, 'src/shared/update-config.js'), 'utf8')).ModuleEngineUpdateConfig;
    assert.equal(replaced.keys.length, 1);
    assert.notEqual(replaced.keys[0].x, testKey.x, '--replace drops the old key');
    assert.equal(replaced.threatSource, config.threatSource, 'changing keys keeps the source');
    run('set-source', '');
    assert.equal(load(fs.readFileSync(path.join(copy, 'src/shared/update-config.js'), 'utf8')).ModuleEngineUpdateConfig.threatSource, '');
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
    fs.rmSync(keys, { recursive: true, force: true });
  }
});
