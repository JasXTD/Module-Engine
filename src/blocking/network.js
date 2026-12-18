/* Original, deliberately bounded custom request-filter compiler. Input is data. */
(() => {
  'use strict';
  const TYPES = Object.freeze(['main_frame','sub_frame','stylesheet','script','image','font','object','xmlhttprequest','ping','media','websocket','other']);
  const OPTIONS = Object.freeze({document:'main_frame',subdocument:'sub_frame',stylesheet:'stylesheet',script:'script',image:'image',font:'font',object:'object',xmlhttprequest:'xmlhttprequest',xhr:'xmlhttprequest',ping:'ping',media:'media',websocket:'websocket',other:'other'});
  const LIMITS = Object.freeze({text:100000,line:2000,rules:500,domains:100});
  // Same priority as Always Allowed (allow wins a tie), below reported threats
  // and explicit domain blocks. Custom exceptions affect matching requests only.
  const PRIORITY = 4;
  function hostname(value) {
    if (!value || /[\s/\\:@?#*^|%]/u.test(value)) throw new Error('Use a hostname without a scheme, port or wildcard.');
    let host;
    try { host = new URL('https://' + value).hostname.toLowerCase().replace(/\.$/, ''); }
    catch { throw new Error('Invalid hostname.'); }
    if (host.length > 253 || (!host.includes('.') && host !== 'localhost') ||
        host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        (/^[0-9.]+$/.test(host) && value.replace(/\.$/,'') !== host)) {
      throw new Error('Use a DNS hostname, localhost or a full dotted IPv4 address; IPv6 is unsupported.');
    }
    return host;
  }
  function patternCondition(pattern) {
    let host, filter;
    if (/[\s\\#<>"]/u.test(pattern)) throw new Error('URL patterns cannot contain spaces, backslashes, fragments or markup.');
    if (pattern.startsWith('||')) {
      const match = /^\|\|([^/^|]+)([\^/].*)$/.exec(pattern);
      if (!match) throw new Error('Use ||host^ or ||host/path*. A hostname boundary is required.');
      host = hostname(match[1]);
      filter = '||' + host + match[2];
    } else {
      const match = /^\|(https?|wss?):\/\/([^/]+)(\/.*)$/.exec(pattern);
      if (!match || /[@%\\]/.test(match[2])) throw new Error('Use ||host^ or an anchored HTTP(S)/WS(S) URL such as |https://host/path.');
      let url;
      try { url = new URL(match[1] + '://' + match[2] + '/'); }
      catch { throw new Error('Invalid URL authority or port.'); }
      host = hostname(url.hostname);
      filter = '|' + url.protocol + '//' + host + (url.port ? ':' + url.port : '') + match[3];
    }
    const tail = filter.slice(filter.startsWith('||') ? 2 : 1);
    if (/[^\x21-\x7e]/.test(filter) || /\|(?!$)/.test(tail) || /%(?![0-9a-f]{2})/i.test(filter)) {
      throw new Error('Encode non-ASCII URL paths and literal percent signs; | is allowed only at the end of a pattern.');
    }
    // A second host condition prevents a domain-looking substring elsewhere in
    // a URL from expanding the intended destination scope.
    return {requestDomains:[host],urlFilter:filter};
  }
  function compileLine(line) {
    const exception = line.startsWith('@@');
    const parts = (exception ? line.slice(2) : line).split('$');
    if (parts.length > 2 || (parts.length === 2 && !parts[1])) throw new Error('Use one nonempty $option list; encode a literal dollar sign as %24.');
    const condition = patternCondition(parts[0]);
    const includeTypes = new Set(), excludeTypes = new Set(), seen = new Set();
    let party, sites, matchCase = false;
    for (const option of parts.length === 2 ? parts[1].split(',') : []) {
      const negative = option.startsWith('~'), name = negative ? option.slice(1) : option;
      if (Object.hasOwn(OPTIONS, name)) {
        const type = OPTIONS[name];
        if (seen.has('type:' + type)) throw new Error('Repeated or contradictory resource type: ' + name);
        seen.add('type:' + type); (negative ? excludeTypes : includeTypes).add(type);
      } else if (['third-party','3p','first-party','1p'].includes(name)) {
        if (party) throw new Error('Use only one first/third-party condition.');
        const third = ['third-party','3p'].includes(name) !== negative;
        party = third ? 'thirdParty' : 'firstParty';
      } else if (option === 'match-case') {
        if (seen.has(option)) throw new Error('Repeated match-case option.');
        seen.add(option); matchCase = true;
      } else if (option.startsWith('domain=')) {
        if (sites) throw new Error('Use only one domain= option.');
        const values = option.slice(7).split('|');
        if (values.length > LIMITS.domains) throw new Error('At most 100 initiating sites are allowed per rule.');
        sites = {include:[],exclude:[]};
        const used = new Set();
        for (const value of values) {
          const excluded = value.startsWith('~'), host = hostname(excluded ? value.slice(1) : value);
          if (used.has(host)) throw new Error('Repeated or contradictory initiating site: ' + host);
          used.add(host); sites[excluded ? 'exclude' : 'include'].push(host);
        }
      } else throw new Error('Unsupported option: ' + (option || '(empty)') + '. Nothing was applied.');
    }
    condition.resourceTypes = TYPES.filter(type => (!includeTypes.size || includeTypes.has(type)) && !excludeTypes.has(type));
    if (!condition.resourceTypes.length) throw new Error('The resource-type selection is empty.');
    if (party) condition.domainType = party;
    if (sites?.include.length) condition.initiatorDomains = sites.include.sort();
    if (sites?.exclude.length) condition.excludedInitiatorDomains = sites.exclude.sort();
    if (matchCase) condition.isUrlFilterCaseSensitive = true;
    return {priority:PRIORITY,action:{type:exception ? 'allow' : 'block'},condition};
  }
  // A cell applies to one initiating site, destination and resource category.
  // A site can drop an inherited block without creating an allow rule (which
  // could override unrelated filters). Decisions in other cells still apply.
  const categories = Object.freeze({
    '3p-script':['Third-party scripts', 'script', 'thirdParty'],
    '3p-frame':['Third-party frames', 'sub_frame', 'thirdParty'],
    '3p':['All third-party resources', null, 'thirdParty'],
    '1p-script':['First-party scripts', 'script', 'firstParty'],
    image:['Images', 'image'], media:['Media', 'media'], xhr:['Fetch and XHR', 'xmlhttprequest'],
    '*':['All subresources']
  });
  const scope = name => name === '*' ? '*' : hostname(name);
  function cell(site, destination, category, action) {
    if (!Object.hasOwn(categories, category) || !['block','noop'].includes(action) || (site === '*' && action === 'noop')) {
      throw new Error('Choose a supported request type and a block or site-specific reset.');
    }
    return {site:scope(site), destination:scope(destination), category, action};
  }
  const keyFor = ({site,destination,category}) => [site,destination,category].join(' ');
  function compileCells(cells, rules) {
    for (const entry of cells.values()) {
      if (entry.action !== 'block') continue;
      const {site,destination,category} = entry;
      const [, type, party] = categories[category];
      const condition = {resourceTypes:type ? [type] : TYPES.slice(1)};
      if (party) condition.domainType = party;
      if (destination !== '*') condition.requestDomains = [destination];
      if (site !== '*') condition.initiatorDomains = [site];
      const except = [];
      for (const other of cells.values()) {
        if (other.action === 'noop' && other.category === category && other.destination === destination &&
            (site === '*' || other.site.endsWith('.' + site))) except.push(other.site);
      }
      if (except.length > LIMITS.domains) throw new Error('At most 100 site resets are allowed per dynamic block.');
      if (except.length) condition.excludedInitiatorDomains = except.sort();
      rules.push({priority:PRIORITY,action:{type:'block'},condition});
    }
  }
  function read(text) {
    if (typeof text !== 'string' || text.length > LIMITS.text) throw new Error('Custom network filters must be text of at most 100,000 characters.');
    const rules = [], seen = new Set(), cells = new Map();
    for (const [index, raw] of text.split('\n').entries()) {
      const line = raw.trim();
      try {
        if (line.startsWith('!#')) throw new Error('Preprocessor directives and remote includes are unsupported.');
        if (!line || line.startsWith('!')) continue;
        if (line.length > LIMITS.line) throw new Error('A filter may contain at most 2,000 characters.');
        if (line.startsWith('dynamic ')) {
          const fields = line.split(/\s+/);
          if (fields.length !== 5) throw new Error('Use dynamic site destination type block or noop.');
          const entry = cell(...fields.slice(1)), key = keyFor(entry);
          if (cells.has(key)) throw new Error('Repeated dynamic rule for ' + key + '.');
          cells.set(key, {...entry,index});
        } else {
          const rule = compileLine(line), key = JSON.stringify(rule);
          if (seen.has(key)) continue;
          seen.add(key); rules.push(rule);
        }
        if (rules.length + cells.size > LIMITS.rules) throw new Error('At most 500 custom network rules are allowed.');
      } catch (error) { throw new Error('Line ' + (index + 1) + ': ' + error.message); }
    }
    return {rules,cells};
  }
  function parse(text) {
    const {rules,cells} = read(text);
    compileCells(cells, rules);
    return rules;
  }
  function setDynamic(text, {site,destination,category,action}) {
    const remove = action === 'remove';
    const key = keyFor(cell(site, destination, category, remove ? 'block' : action));
    const existing = read(text).cells.get(key);
    const lines = text ? text.split('\n') : [];
    if (remove && !existing) throw new Error('That dynamic rule is no longer saved.');
    lines.splice(existing?.index ?? lines.length, existing ? 1 : 0, ...(remove ? [] : ['dynamic ' + key + ' ' + action]));
    const next = lines.join('\n');
    parse(next);
    return next;
  }
  function summary(text) {
    const {rules,cells} = read(text);
    return {count:rules.length + cells.size, dynamic:[...cells.values()]};
  }
  const labels = Object.freeze(Object.fromEntries(Object.entries(categories).map(([key,[label]]) => [key,label])));
  // Older signed snapshots predate the host-boundary check in both list
  // converters. Tighten these exceptions without rewriting their signed bytes.
  function protectExceptions(rules, reviewed, sites) {
    const protectedHosts = [...new Set([...reviewed.domains.filter(item => item.category !== 'unverified'), ...sites]
      .map(item => item.domain))].sort();
    let changed = 0;
    for (const { action, condition } of rules) {
      if (action.type !== 'allow' || !condition.urlFilter?.startsWith('||') ||
          /^\|\|[a-z0-9.-]+(?=[\^/:?|]|$)/i.test(condition.urlFilter)) continue;
      const existing = new Set(condition.excludedRequestDomains || []);
      if (protectedHosts.every(host => existing.has(host))) continue;
      condition.excludedRequestDomains = [...new Set([...existing, ...protectedHosts])].sort();
      changed++;
    }
    return changed;
  }

  // Firefox treats the final DNS root dot as part of the hostname. Expand
  // parsed host fields, never path text, wildcards or numeric IP addresses.
  const dnsNames = host => /^[0-9.]+$/.test(host) || host.endsWith('.') ? [host] : [host, host + '.'];
  const DNS_OFFSET = 500000;
  function firefoxRules(rule) {
    const condition = { ...rule.condition };
    for (const field of ['requestDomains','excludedRequestDomains','initiatorDomains','excludedInitiatorDomains']) {
      if (condition[field]) condition[field] = condition[field].flatMap(dnsNames);
    }
    const result = [{ ...rule, condition }];
    const match = /^(\|\||\|(?:https?|wss?):\/\/)([a-z0-9.-]+)(?=[/^:?|]|$)/i.exec(condition.urlFilter || '');
    if (match && dnsNames(match[2]).length === 2) {
      const urlFilter = match[0] + '.' + condition.urlFilter.slice(match[0].length);
      result.push({ ...rule, ...(rule.id && { id: rule.id + DNS_OFFSET }), condition: { ...condition, urlFilter } });
    }
    return result;
  }
  // Group both DNS spellings of simple literal block prefixes to avoid
  // thousands of extra per-request checks. All other conditions stay intact.
  // Rebuild a group under a dynamic ID when a signed change removes a member.
  function firefoxStatic(rules, disabled = null) {
    const output = [], disable = new Set(disabled);
    const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let batch = [];
    function flush() {
      if (!batch.length) return;
      const id = DNS_OFFSET + batch[0].id;
      if (disabled) {
        const keep = batch.filter(row => !disable.has(row.id));
        if (keep.length === batch.length) { batch = []; return; }
        // Only the shared rule has a native ID. Replace it with the survivors.
        for (const row of batch) disable.delete(row.id);
        disable.add(id);
        batch = keep;
      }
      if (batch.length) {
        const requestDomains = [...new Set(batch.flatMap(row => dnsNames(row.host)))];
        const regexFilter = '^[a-z][a-z0-9+.-]*://(?:[^/?#@]*@)?(?:[^./:@?#]+\\.)*(?:' +
          batch.map(row => escape(row.host) + '\\.?/' + escape(row.path)).join('|') + ')';
        output.push({ id, priority: 1, action: { type: 'block' }, condition: { requestDomains, regexFilter } });
      }
      batch = [];
    }
    for (const rule of rules) {
      if (rule.id >= DNS_OFFSET) throw new Error('DNS rule ID range exhausted.');
      const [base, dotted] = firefoxRules(rule);
      const match = dotted && rule.priority === 1 && rule.action.type === 'block' && Object.keys(rule.condition).length === 1 &&
        /^\|\|([a-z0-9.-]+)\/([^*^|]{0,100})$/i.exec(base.condition.urlFilter);
      if (match) {
        batch.push({ id: rule.id, host: match[1], path: match[2] });
        if (batch.length === 16) flush();
      } else if (!disabled) {
        output.push(base);
        if (dotted) output.push(dotted);
      } else if (dotted && disable.has(rule.id)) disable.add(dotted.id);
    }
    flush();
    return { rules: output, disable: [...disable] };
  }
  // Firefox package builds and later signed updates must route the same native
  // ID to the same ruleset, including grouped and dotted-host replacements.
  const communityPart = (id, count) => (id - 1) % count;
  globalThis.BlockAdsNetwork = Object.freeze({parse, summary, protectExceptions, dnsNames, firefoxRules, firefoxStatic, communityPart, DNS_OFFSET, setDynamic, labels, LIMITS, TYPES, PRIORITY});
})();
