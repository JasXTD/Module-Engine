/* Signed ad-list manifests and network rule differences for the bundled layers. */
(() => {
  'use strict';
  // Dynamic rule IDs for list changes: 1,000,001 and up. The person's own rules
  // count up from 1, and reported-threat updates use 900,001 to 900,999.
  const RULE_ID_BASE = 1000000;
  const RULE_ID_LIMIT = 1999999;
  const CORE_BASE = 2000000;
  const MANIFEST = 'ad-list-update.json';
  // These names are part of the extension protocol. A manifest cannot supply a URL.
  const FILES = Object.freeze({ 'ads.json': 512 * 1024, 'community.json': 8 * 1024 * 1024,
    'community-cosmetic.json': 8 * 1024 * 1024, 'community-info.json': 128 * 1024 });
  const MIN_SHARE = 0.5;
  const decode = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));

  async function verifyManifest(envelope, keys) {
    const payload = envelope?.payload;
    if (payload?.format !== 'module-engine-ad-lists-v1' || !Number.isSafeInteger(payload.revision) || payload.revision < 1 ||
        Object.keys(payload).length !== 3 || !payload.files || Object.keys(payload.files).length !== Object.keys(FILES).length ||
        !Object.keys(FILES).every(name => /^[0-9a-f]{64}$/.test(payload.files[name] || ''))) throw new Error('Invalid ad-list manifest.');
    if (!await ModuleEngineThreatUpdates.verifySignature(new TextEncoder().encode(JSON.stringify(payload)), envelope.signature, keys)) {
      throw new Error('The ad-list manifest is not signed by a trusted project key.');
    }
    return payload;
  }

  // The signed manifest authenticates community-info.json by hash. Its
  // per-source snapshot dates survive unchanged revisions and older clients.
  // A local check time is never evidence that a feed is fresh.
  function freshness(lists, now = Date.now()) {
    const times = lists.map(list => Date.parse(list.downloadedAtUtc));
    if (!times.length || times.some(value => !Number.isFinite(value) || value > now))
      return 'The age of these signed list snapshots could not be verified.';
    if (now - Math.min(...times) >= 90 * 86400000)
      return 'At least one signed list snapshot is 90 days old or older. Check the project for a newer release.';
    return '';
  }

  function newer(incoming, current) {
    if (incoming.revision < current.revision) throw new Error('The signed ad-list revision is older than the one in use.');
    if (incoming.revision > current.revision) return true;
    if (!Object.keys(FILES).every(name => current.files[name] === incoming.files[name])) throw new Error('Conflicting files for the same signed ad-list revision.');
    return false;
  }

  async function fetchManifest(base, keys) {
    const envelope = decode(await ModuleEngineThreatUpdates.download(base, MANIFEST, 4096));
    await verifyManifest(envelope, keys);
    return envelope;
  }

  async function fetchAsset(base, name, manifest, fetcher) {
    if (!Object.hasOwn(FILES, name)) throw new Error('Unknown ad-list file.');
    const bytes = await ModuleEngineThreatUpdates.download(base, name, FILES[name], fetcher);
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
    if (hash !== manifest.files[name]) throw new Error('The signed hash does not match ' + name + '.');
    return decode(bytes);
  }

  // Only the actions, priorities and conditions emitted by the packaged builders.
  function validRules(rules, core = false) {
    const keys = core ? ['urlFilter', 'regexFilter', 'resourceTypes', 'domainType'] :
      ['urlFilter', 'requestDomains', 'resourceTypes', 'excludedResourceTypes', 'domainType', 'initiatorDomains', 'excludedInitiatorDomains', 'excludedRequestDomains', 'isUrlFilterCaseSensitive'];
    const ids = new Set();
    return Array.isArray(rules) && rules.length > 0 && rules.length <= (core ? 5000 : 50000) && rules.every(rule => {
      if (!Number.isSafeInteger(rule?.id) || rule.id < 1 || ids.has(rule.id) || Object.keys(rule).length !== 4 ||
          !rule.action || Object.keys(rule.action).length !== 1 || !rule.condition || !Object.keys(rule.condition).length ||
          !Object.keys(rule.condition).every(k => keys.includes(k))) return false;
      const { urlFilter, regexFilter, requestDomains } = rule.condition;
      const patterned = typeof urlFilter === 'string' && urlFilter.length > 0;
      const scoped = core ? typeof regexFilter === 'string' && regexFilter.length > 0 :
        Array.isArray(requestDomains) && requestDomains.length > 0 && requestDomains.every(host => typeof host === 'string' && host.length > 0);
      if (patterned === scoped) return false;
      ids.add(rule.id);
      return core ? rule.action.type === 'block' && [1, 2, 4].includes(rule.priority) :
        (rule.action.type === 'block' && [1, 3].includes(rule.priority)) || (rule.action.type === 'allow' && rule.priority === 2);
    });
  }

  // Versions are timestamps (yyyymmddhhmm). Accept a set only when no list is
  // older than the one in use and at least one is newer, so a replayed or
  // stale copy changes nothing.
  function compareVersions(inUse, downloaded) {
    let newer = false;
    for (const list of downloaded) {
      const active = inUse.find(item => item.id === list.id);
      if (list.id.startsWith('ublock-')) {
        const before = Date.parse(active?.lastModified), after = Date.parse(list.lastModified);
        if (!Number.isFinite(after) || !Number.isFinite(before) || after < before) {
          throw new Error('Invalid or older snapshot for ' + list.title + '.');
        }
        if (after > before) newer = true;
        continue;
      }
      const current = active?.version || '';
      // Missing time digits denote the start of that interval. Midnight and
      // the same date without a time therefore compare equal.
      const previous = current.padEnd(14, '0'), incoming = list.version.padEnd(14, '0');
      if (current && incoming < previous) {
        throw new Error(`The downloaded ${list.title} (${list.version}) is older than the one in use (${current}).`);
      }
      if (!current || incoming > previous) newer = true;
    }
    return newer;
  }

  // Deterministic text for a rule's meaning, without its ID.
  const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
    : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    : JSON.stringify(value);
  const groupKey = rule => { const { requestDomains, ...rest } = rule.condition; return canonical({ priority: rule.priority, action: rule.action, condition: rest }); };
  const ruleKey = rule => canonical({ priority: rule.priority, action: rule.action, condition: rule.condition });

  // Which bundled rules to disable and which rules to add, so that the bundled
  // rules plus the change behave as the converted rules. Merged domain rules are
  // compared by domain: a dropped domain disables its bundled chunk and re-adds
  // the rest of that chunk, and new domains are added in chunks of 1,000.
  function difference(bundled, converted, { chunk = 1000 } = {}) {
    const bundledGroups = new Map(), convertedGroups = new Map(), bundledSingles = new Map(), convertedSingles = new Map();
    for (const rule of bundled) {
      if (!Array.isArray(rule.condition?.requestDomains)) { bundledSingles.set(ruleKey(rule), rule.id); continue; }
      const key = groupKey(rule);
      if (!bundledGroups.has(key)) bundledGroups.set(key, { rule, chunks: [], hosts: new Set() });
      const group = bundledGroups.get(key);
      group.chunks.push(rule);
      for (const host of rule.condition.requestDomains) group.hosts.add(host);
    }
    for (const rule of converted) {
      if (!Array.isArray(rule.condition?.requestDomains)) { convertedSingles.set(ruleKey(rule), rule); continue; }
      const key = groupKey(rule);
      if (!convertedGroups.has(key)) convertedGroups.set(key, { rule, hosts: new Set() });
      for (const host of rule.condition.requestDomains) convertedGroups.get(key).hosts.add(host);
    }
    const disable = [], add = [];
    const withDomains = (rule, hosts) => ({ priority: rule.priority, action: rule.action, condition: { requestDomains: hosts, ...(({ requestDomains, ...rest }) => rest)(rule.condition) } });
    const addHosts = (rule, hosts) => { for (let offset = 0; offset < hosts.length; offset += chunk) add.push(withDomains(rule, hosts.slice(offset, offset + chunk))); };
    for (const [key, group] of bundledGroups) {
      const kept = convertedGroups.get(key)?.hosts || new Set();
      for (const rule of group.chunks) {
        if (rule.condition.requestDomains.every(host => kept.has(host))) continue;
        disable.push(rule.id);
        const remaining = rule.condition.requestDomains.filter(host => kept.has(host));
        if (remaining.length) add.push(withDomains(rule, remaining));
      }
      addHosts(group.rule, [...kept].filter(host => !group.hosts.has(host)).sort());
    }
    for (const [key, group] of convertedGroups) if (!bundledGroups.has(key)) addHosts(group.rule, [...group.hosts].sort());
    for (const [key, id] of bundledSingles) if (!convertedSingles.has(key)) disable.push(id);
    for (const [key, rule] of convertedSingles) if (!bundledSingles.has(key)) add.push({ priority: rule.priority, action: rule.action, condition: rule.condition });
    if (RULE_ID_BASE + add.length > RULE_ID_LIMIT) throw new Error('The filter-list change is too large.');
    return { disable: disable.sort((a, b) => a - b), add: add.map((rule, index) => ({ id: RULE_ID_BASE + index + 1, ...rule })) };
  }

  // Refuses a conversion that lost most of the bundled rules or site hiding.
  function checkSize(info, bundledInfo) {
    for (const [key, label] of [['networkRules', 'network rules'], ['cosmeticSelectors', 'site hiding rules']]) {
      if (info[key] < bundledInfo[key] * MIN_SHARE) {
        throw new Error(`The new lists give ${info[key].toLocaleString('en')} ${label}, under half of the bundled ${bundledInfo[key].toLocaleString('en')}.`);
      }
    }
  }

  const isListRule = rule => rule.id > RULE_ID_BASE && rule.id <= RULE_ID_LIMIT;

  globalThis.ModuleEngineCommunityUpdates = Object.freeze({ RULE_ID_BASE, RULE_ID_LIMIT, CORE_BASE, MANIFEST, FILES,
    verifyManifest, freshness, newer, fetchManifest, fetchAsset, validRules, compareVersions, difference, checkSize, isListRule });
})();
