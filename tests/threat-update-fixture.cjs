/* Offline reported-threat fixtures with reserved hostnames and throwaway keys.
   Their size and timeline stay independent of the real feed. */
'use strict';
const crypto = require('node:crypto');
const DAY = 86400000;

function keyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, jwk: { kid: 'test-' + crypto.randomBytes(3).toString('hex'), kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } };
}

const stamp = time => new Date(time).toISOString().replace('.000Z', 'Z');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sign = (bytes, privateKey) => crypto.sign('sha256', bytes, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64') + '\n';

function bundledFiles({ reviewedOn = '2026-10-18', observedOn = '2026-09-01', hosts = 24 } = {}) {
  const source = { id: 'fixture', publisher: 'Volexity', url: 'https://www.volexity.com/blog/fixture/', publishedOn: observedOn };
  const domains = Array.from({ length: hosts }, (_, i) => ({
    host: 'reported-' + (i + 1) + '.example', match: 'exact', sourceId: source.id, observedOn, role: 'malware-delivery', section: 'Test fixture'
  }));
  const catalog = { schemaVersion: 1, reviewKind: 'passive-dated-threat-reports', reviewedOn, maxAgeDays: 180, sources: [source], domains };
  const resourceTypes = ['main_frame','sub_frame','stylesheet','script','image','font','object','xmlhttprequest','ping','media','websocket','other'];
  const rules = domains.map(({ host }, i) => ({
    id: i + 1, priority: 5, action: { type: 'block' },
    condition: { regexFilter: '^(http|https|ws|wss)://([^/@]*@)?' + host.replaceAll('.', '\\.') + '\\.?(:[0-9]+)?/', resourceTypes }
  }));
  const earliest = Date.parse(observedOn);
  const policy = { schemaVersion: 1, ruleCount: hosts, evidenceFrom: stamp(earliest), reviewedAt: reviewedOn + 'T00:00:00Z',
    expiresAt: stamp(earliest + catalog.maxAgeDays * DAY) };
  const rulesBytes = Buffer.from(JSON.stringify(rules, null, 2) + '\n');
  const policyBytes = Buffer.from(JSON.stringify(policy) + '\n');
  const evidenceBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, rulesSha256: sha256(rulesBytes), policySha256: sha256(policyBytes), catalog }, null, 2) + '\n');
  return { 'threats.json': rulesBytes, 'threat-policy.json': policyBytes, 'threat-evidence.json': evidenceBytes };
}

function updateFolder({ privateKey, ...options }) {
  const files = bundledFiles(options);
  return { ...files, 'threat-evidence.sig': Buffer.from(sign(files['threat-evidence.json'], privateKey)) };
}

// A copy with one byte of a file flipped, which the evidence hashes must catch.
function tamper(folder, name, at = 40) {
  const copy = { ...folder, [name]: Buffer.from(folder[name]) };
  copy[name][at] ^= 0x01;
  return copy;
}

module.exports = { keyPair, bundledFiles, updateFolder, tamper };
