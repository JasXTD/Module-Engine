#!/usr/bin/env node
/* Signing for ad and reported-threat updates. Offline: nothing is fetched or sent.

   node scripts/update-signing.cjs create-key [--key <file>] [--replace]
     Creates an ECDSA P-256 key pair. The private key is written outside the
     repository (default: ~/.module-engine/update-signing-key.pem) and must never
     be committed or shared. The public key is added to
     src/shared/update-config.js, which ships with the extension. --replace
     makes a new key and drops the old ones from the config.

   node scripts/update-signing.cjs protect-key [--key <file>]
     Encrypts an existing PKCS#8 key without rotating it. Back it up first.
     Windows uses current-user DPAPI by default. For portable encrypted PEM
     provide MODULE_ENGINE_SIGNING_PASSPHRASE at creation and signing time.

   node scripts/update-signing.cjs set-source <url>
     Sets the folder the extension checks, for example
     https://raw.githubusercontent.com/<owner>/Module-Engine/main/updates/threats/.
     An empty string ("") turns update checks off for the next build.

   node scripts/update-signing.cjs publish-threats [--key <file>] [--rules <dir>] [--out <dir>]
     Copies rules/threats.json, rules/threat-policy.json and
     rules/threat-evidence.json to the update folder (default: updates/threats),
     signs threat-evidence.json into threat-evidence.sig, and checks the complete
     update the way the extension will before writing the publishable files. */
'use strict';
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(root, 'src/shared/update-config.js');
const DEFAULT_KEY = path.join(os.homedir(), '.module-engine', 'update-signing-key.pem');
const THREAT_FILES = ['threats.json', 'threat-policy.json', 'threat-evidence.json'];
const DPAPI = 'MODULE-ENGINE-DPAPI-1\n';
const pkcs8 = { type: 'pkcs8', format: 'pem' };

// Keep key material off the command line and out of process diagnostics. Use
// the Windows system executable, no profile, and a fixed operation on stdin.
function windowsProtect(data, decrypt) {
  if (process.platform !== 'win32') throw new Error('This signing key needs its original Windows account.');
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); ' +
    '$bytes=[Security.Cryptography.ProtectedData]::' + (decrypt ? 'Unprotect' : 'Protect') +
    '($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Write([Convert]::ToBase64String($bytes))';
  try {
    const result = require('node:child_process').execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { input: data.toString('base64'), stdio: 'pipe', windowsHide: true, timeout: 15000 });
    if (!result.length) throw new Error();
    return Buffer.from(result.toString(), 'base64');
  } catch {
    throw new Error('Windows could not protect or unlock the signing key. Use the original Windows profile.');
  }
}

function unlock(bytes) {
  if (bytes.subarray(0, DPAPI.length).toString() === DPAPI) {
    const plain = windowsProtect(Buffer.from(bytes.subarray(DPAPI.length).toString(), 'base64'), true);
    try { return crypto.createPrivateKey(plain); } finally { plain.fill(0); }
  }
  if (!bytes.toString().startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----')) {
    // Preserve unattended publishing until the maintainer migrates this key.
    console.warn('The signing key is unencrypted. Back it up securely and run protect-key.');
    return crypto.createPrivateKey(bytes);
  }
  const passphrase = process.env.MODULE_ENGINE_SIGNING_PASSPHRASE;
  if (!passphrase) throw new Error('Set MODULE_ENGINE_SIGNING_PASSPHRASE to unlock this signing key.');
  return crypto.createPrivateKey({ key: bytes, passphrase });
}

function protect(key) {
  const passphrase = process.env.MODULE_ENGINE_SIGNING_PASSPHRASE;
  let encrypted;
  if (passphrase !== undefined || process.platform !== 'win32') {
    if (!passphrase || passphrase.length < 16 || Buffer.byteLength(passphrase) > 1024)
      throw new Error('Set MODULE_ENGINE_SIGNING_PASSPHRASE to a strong secret of at least 16 characters and at most 1024 bytes.');
    encrypted = Buffer.from(key.export({ ...pkcs8, cipher: 'aes-256-cbc', passphrase }));
  } else {
    const plain = Buffer.from(key.export(pkcs8));
    try { encrypted = Buffer.from(DPAPI + windowsProtect(plain, false).toString('base64') + '\n'); }
    finally { plain.fill(0); }
  }
  if (!unlock(encrypted).equals(key)) throw new Error('The encrypted key failed verification.');
  return encrypted;
}

function protectExisting(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--key')) throw new Error('Use protect-key [--key <file>].');
  const target = option(args, '--key', DEFAULT_KEY);
  requireOutsideRepository(target, root);
  const file = path.join(fs.realpathSync.native(path.dirname(target)), path.basename(target));
  requireOutsideRepository(file, fs.realpathSync.native(root));
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('The private key must be a regular file with no other links.');
  const previous = fs.readFileSync(file);
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  let staged = false;
  try {
    const header = '-----BEGIN PRIVATE KEY-----';
    if (previous.subarray(0, header.length).toString() !== header) throw new Error('Expected an unencrypted PKCS#8 key. No files were changed.');
    const protectedBytes = protect(crypto.createPrivateKey(previous));
    fs.writeFileSync(temp, protectedBytes, { flag: 'wx', mode: 0o600, flush: true });
    staged = true;
    if (!fs.readFileSync(temp).equals(protectedBytes)) throw new Error('The encrypted key could not be verified on disk.');
    const now = fs.lstatSync(file, { bigint: true });
    if (now.dev !== stat.dev || now.ino !== stat.ino || now.nlink !== 1n || !fs.readFileSync(file).equals(previous))
      throw new Error('The private key changed before replacement.');
    fs.renameSync(temp, file);
    staged = false;
  } finally {
    previous.fill(0);
    if (staged) fs.rmSync(temp, { force: true });
  }
  console.log('Protected the existing signing key. The public key and update feeds are unchanged.');
}

function option(args, name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} needs a value.`);
  return path.resolve(args[index + 1]);
}
function requireOutsideRepository(file, repository) {
  const relative = path.relative(repository, file);
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    throw new Error('Keep the private key outside the repository, so it can never be committed.');
  }
}

// Resolve existing ancestors before creating directories, including Windows junctions.
function resolveKeyDirectory(directory) {
  try { return fs.realpathSync.native(directory); }
  catch (error) {
    const parent = path.dirname(directory);
    if (error.code !== 'ENOENT' || parent === directory) throw error;
    return path.join(resolveKeyDirectory(parent), path.basename(directory));
  }
}

// The update modules, run the way the extension runs them. Uint8Array is shared
// with this realm, as in the extension, because evidence.js checks instanceof.
function loadModules(configText = fs.readFileSync(CONFIG_FILE, 'utf8')) {
  const context = { crypto: globalThis.crypto, Uint8Array, TextDecoder, TextEncoder, URL, AbortController, setTimeout, clearTimeout, atob, console };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(configText, context, { filename: 'update-config.js' });
  for (const file of ['src/shared/shared.js', 'src/blocking/evidence.js', 'src/background/threat-updates.js', 'src/background/community-updates.js']) vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  return context;
}
const readConfig = () => { const { threatSource, adSource, keys } = loadModules().ModuleEngineUpdateConfig; return { threatSource, adSource, keys: [...keys] }; };

function writeConfig({ threatSource, adSource, keys }) {
  const header = fs.readFileSync(CONFIG_FILE, 'utf8').match(/^\/\*[\s\S]*?\*\/\r?\n/)?.[0] || '';
  const lines = keys.map(key => `    Object.freeze(${JSON.stringify({ kid: key.kid, kty: 'EC', crv: 'P-256', x: key.x, y: key.y })})`);
  const text = `${header}globalThis.ModuleEngineUpdateConfig = Object.freeze({
  adSource: ${JSON.stringify(adSource || '')},
  threatSource: ${JSON.stringify(threatSource)},
  keys: Object.freeze([
${lines.join(',\n')}${lines.length ? '\n' : ''}  ])
});
`;
  // Refuse to write a file the extension could not load.
  if (JSON.stringify(loadModules(text).ModuleEngineUpdateConfig.keys) !== JSON.stringify(keys.map(key => ({ kid: key.kid, kty: 'EC', crv: 'P-256', x: key.x, y: key.y })))) {
    throw new Error('The generated update config did not read back as written.');
  }
  fs.writeFileSync(CONFIG_FILE, text);
}

function createKey(args) {
  const requested = option(args, '--key', DEFAULT_KEY), replace = args.includes('--replace');
  requireOutsideRepository(requested, root);
  const repository = fs.realpathSync.native(root);
  const keyFile = path.join(resolveKeyDirectory(path.dirname(requested)), path.basename(requested));
  requireOutsideRepository(keyFile, repository);
  const existing = fs.lstatSync(keyFile, { bigint: true, throwIfNoEntry: false });
  if (existing && !replace) throw new Error(`${keyFile} already exists. Pass --replace to make a new key; updates signed with the old key then stop being accepted by builds without it.`);
  if (existing && (!existing.isFile() || existing.nlink !== 1n)) throw new Error('The private key destination must be a regular file with no other links.');
  const config = readConfig();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const encrypted = protect(privateKey);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  // Exclusive creation prevents a concurrent overwrite. Replace through the checked
  // file handle to preserve the existing key's permissions, including Windows ACLs.
  const fd = fs.openSync(keyFile, existing ? 'r+' : 'wx', 0o600);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || (existing && (opened.dev !== existing.dev || opened.ino !== existing.ino))) {
      throw new Error('The private key destination changed before writing.');
    }
    requireOutsideRepository(fs.realpathSync.native(keyFile), repository);
    fs.writeFileSync(fd, encrypted);
    if (existing) fs.ftruncateSync(fd, encrypted.length);
  } finally { fs.closeSync(fd); }
  const jwk = publicKey.export({ format: 'jwk' }), kid = new Date().toISOString().slice(0, 10) + '-' + crypto.randomBytes(3).toString('hex');
  writeConfig({ ...config, keys: [...(replace ? [] : config.keys), { kid, x: jwk.x, y: jwk.y }] });
  console.log(`Private key: ${keyFile}\nPublic key ${kid} added to ${path.relative(root, CONFIG_FILE)}. Commit that file; never commit or share the private key, and keep a backup of it.`);
}

function setSource(args) {
  if (args.length !== 1) throw new Error('Pass one address, or "" to turn update checks off.');
  const threatSource = args[0] ? loadModules().ModuleEngineThreatUpdates.sourceUrl(args[0]) : '';
  writeConfig({ ...readConfig(), threatSource });
  console.log(threatSource ? `Builds now check ${threatSource}` : 'Builds no longer check for reported-threat updates.');
}

async function publishThreats(args) {
  const keyFile = option(args, '--key', DEFAULT_KEY), out = option(args, '--out', path.join(root, 'updates', 'threats'));
  if (!fs.existsSync(keyFile)) throw new Error(`No private key at ${keyFile}. Run create-key first, or pass --key.`);
  const privateKey = unlock(fs.readFileSync(keyFile));
  const input = option(args, '--rules', path.join(root, 'rules'));
  const payload = Object.fromEntries(THREAT_FILES.map(name => [name, fs.readFileSync(path.join(input, name))]));
  const evidence = payload['threat-evidence.json'];
  const signature = crypto.sign('sha256', evidence, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  const { ModuleEngineThreatUpdates } = loadModules();
  const result = await ModuleEngineThreatUpdates.check({ rules: payload['threats.json'], policy: payload['threat-policy.json'], evidence, signature });
  fs.mkdirSync(out, { recursive: true });
  for (const [name, bytes] of Object.entries(payload)) fs.writeFileSync(path.join(out, name), bytes);
  fs.writeFileSync(path.join(out, 'threat-evidence.sig'), signature + '\n');
  console.log(`Signed ${path.relative(root, out) || out}: ${result.catalog.domains.length} hosts, reviewed ${result.policy.reviewedAt.slice(0, 10)}, expires ${result.policy.expiresAt.slice(0, 10)}.`);
  console.log('The signed files are ready locally. Extensions accept a deployed list with a newer review date.');
}

// Authenticate cached publisher metadata before using a local snapshot or
// carrying existing threat observations into a newly signed revision.
async function verifyBase(command, args) {
  const checkout = option(args, '--checkout', root);
  const read = name => fs.readFileSync(path.join(checkout, name));
  const { ModuleEngineCommunityUpdates: ads, ModuleEngineThreatUpdates: threats, ModuleEngineUpdateConfig: config } = loadModules();
  if (command === 'verify-ad-base') {
    const manifest = await ads.verifyManifest(JSON.parse(read('rules/' + ads.MANIFEST)), config.keys);
    const digest = crypto.createHash('sha256').update(read('rules/community-info.json')).digest('hex');
    if (manifest.files['community-info.json'] !== digest) throw new Error('Cached ad-list metadata differs from the signed manifest.');
    return;
  }
  const files = {};
  for (const [kind, name] of Object.entries(threats.FILES)) {
    const bytes = read('updates/threats/' + name);
    if (kind !== 'signature' && !bytes.equals(read('rules/' + name))) throw new Error('Bundled and signed threat files differ: ' + name);
    files[kind] = kind === 'signature' ? bytes.toString('utf8') : bytes;
  }
  await threats.verify(files, config.keys);
  if (!require('node:util').isDeepStrictEqual(JSON.parse(files.evidence).catalog, JSON.parse(read('lists/reported-threats.json')))) {
    throw new Error('The source threat catalog differs from the signed evidence. Review and sign the intended catalog before pushing.');
  }
}

// The manifest signs existing compiled JSON. Its revision advances only when
// these bytes change. An unchanged push can reuse the exact existing signature.
async function publishAds(args) {
  const { ModuleEngineCommunityUpdates: ads, ModuleEngineUpdateConfig: config } = loadModules();
  const rules = option(args, '--rules', path.join(root, 'rules'));
  const previous = option(args, '--previous', path.join(root, 'rules', ads.MANIFEST));
  const out = path.join(rules, ads.MANIFEST);
  const files = {};
  for (const [name, limit] of Object.entries(ads.FILES)) {
    const bytes = fs.readFileSync(path.join(rules, name));
    if (!bytes.length || bytes.length > limit) throw new Error('Invalid asset size: ' + name);
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (['ads.json', 'community.json'].includes(name) && !ads.validRules(data, name === 'ads.json')) throw new Error('Unsupported rules in ' + name);
    files[name] = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  let revision = 1;
  if (fs.existsSync(previous)) {
    const bytes = fs.readFileSync(previous);
    const last = await ads.verifyManifest(JSON.parse(bytes), config.keys);
    if (Object.keys(files).every(name => files[name] === last.files[name])) {
      if (previous !== out) fs.writeFileSync(out, bytes);
      return;
    }
    revision = last.revision + 1;
  }
  const payload = { format: 'module-engine-ad-lists-v1', revision, files };
  const key = unlock(fs.readFileSync(option(args, '--key', DEFAULT_KEY)));
  const signature = crypto.sign('sha256', Buffer.from(JSON.stringify(payload)), { key, dsaEncoding: 'ieee-p1363' }).toString('base64');
  const envelope = { payload, signature };
  await ads.verifyManifest(envelope, config.keys);
  fs.writeFileSync(out, JSON.stringify(envelope, null, 2) + '\n');
  console.log('Prepared signed ad-list revision ' + revision + '.');
}

(async () => {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'create-key') createKey(args);
  else if (command === 'protect-key') protectExisting(args);
  else if (command === 'set-source') setSource(args);
  else if (command === 'verify-ad-base' || command === 'verify-threat-base') await verifyBase(command, args);
  else if (command === 'publish-ads') await publishAds(args);
  else if (command === 'publish-threats') await publishThreats(args);
  else throw new Error('Use create-key, protect-key, set-source, publish-threats or publish-ads. See the comment at the top of this file.');
})().catch(error => { console.error(error.message); process.exit(1); });
