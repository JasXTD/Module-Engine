const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const context = vm.createContext({URL});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/blocking/network.js'),'utf8'),context);
const parse = text => JSON.parse(JSON.stringify(context.BlockAdsNetwork.parse(text)));

test('Firefox expands DNS names on both sides without changing the author’s filter or IP addresses', () => {
  const { firefoxRules, DNS_OFFSET } = context.BlockAdsNetwork;
  const original = { id: 41, condition: { urlFilter: '||cdn.test/images/a.b', requestDomains: ['cdn.test', '127.0.0.1'],
    excludedRequestDomains: ['static.cdn.test'], initiatorDomains: ['news.test'], excludedInitiatorDomains: ['shop.news.test'] } };
  const [base, dotted] = firefoxRules(original);
  assert.equal(base.condition.requestDomains.join(), 'cdn.test,cdn.test.,127.0.0.1');
  assert.equal(dotted.condition.excludedRequestDomains.join(), 'static.cdn.test,static.cdn.test.');
  assert.equal(dotted.condition.initiatorDomains.join(), 'news.test,news.test.');
  assert.equal(dotted.condition.excludedInitiatorDomains.join(), 'shop.news.test,shop.news.test.');
  assert.equal(dotted.condition.urlFilter, '||cdn.test./images/a.b');
  assert.equal(dotted.id, 41 + DNS_OFFSET);
  assert.equal(original.condition.requestDomains.length, 2);
  for (const urlFilter of ['||127.0.0.1/foo', '||name.*/foo', '||name.test./foo', '/foo.com/']) {
    assert.equal(firefoxRules({ condition: { urlFilter } }).length, 1);
  }
});

test('Firefox dotted groups match only literal host/path prefixes and retain neighbors after a signed removal', () => {
  const { firefoxStatic, DNS_OFFSET } = context.BlockAdsNetwork;
  const rows = ['||first.test/ad.js?', '||example.test/a+b', '||cdn.test/ad*'].map((urlFilter, i) =>
    ({ id: i + 1, priority: 1, action: { type: 'block' }, condition: { urlFilter } }));
  const { rules } = firefoxStatic(rows);
  assert.equal(rules.length, 3);
  const group = rules.find(rule => rule.id === DNS_OFFSET + 1);
  const pattern = new RegExp(group.condition.regexFilter, 'i');
  assert.equal(group.condition.requestDomains.join(), 'first.test,first.test.,example.test,example.test.');
  assert.ok(pattern.test('https://sub.first.test./ad.js?1'));
  assert.ok(pattern.test('https://example.test./a+b'));
  assert.ok(pattern.test('https://first.test/ad.js?'));
  for (const url of ['https://otherfirst.test./ad.js?', 'https://first.test./adXjs?', 'https://example.test./aaab']) {
    assert.equal(pattern.test(url), false, url);
  }
  const projected = firefoxStatic(rows, [1, 3]);
  assert.deepEqual(Array.from(projected.disable).sort(), [3, DNS_OFFSET + 1, DNS_OFFSET + 3]);
  assert.equal(projected.rules.length, 1);
  assert.equal(projected.rules[0].condition.requestDomains.join(), 'example.test,example.test.');
  assert.equal(firefoxStatic(rows, [1, 2]).rules.length, 0);
  assert.throws(() => firefoxStatic([{ ...rows[0], id: DNS_OFFSET }]), /ID range/);
});

test('dynamic resets are exclusions for matching blocks only and never allow requests', () => {
  const [global, nested, images] = parse(['dynamic * * 3p-script block', 'dynamic news.test * 3p-script noop',
    'dynamic video.news.test * 3p-script block', 'dynamic * static.test image block'].join('\n'));
  assert.deepEqual(global.condition, {resourceTypes:['script'],domainType:'thirdParty',excludedInitiatorDomains:['news.test']});
  assert.deepEqual(nested.condition, {resourceTypes:['script'],domainType:'thirdParty',initiatorDomains:['video.news.test']});
  assert.deepEqual(images.condition, {resourceTypes:['image'],requestDomains:['static.test']});
  for (const rule of [global,nested,images]) assert.equal(rule.action.type, 'block');
  assert.equal(parse('dynamic news.test * 3p-script noop').length, 0);
  assert.equal(context.BlockAdsNetwork.summary('dynamic news.test * 3p-script noop').count, 1);
  assert.ok(!parse('dynamic * * * block')[0].condition.resourceTypes.includes('main_frame'));
});

test('dynamic editor shares validation, preserves other lines and refuses ambiguous or oversized rules', () => {
  const {setDynamic} = context.BlockAdsNetwork;
  const old = '! my rule\n||cdn.example^$script';
  const rule = {site:'News.TEST',destination:'*',category:'3p-frame',action:'block'};
  const text = setDynamic(old, rule);
  assert.equal(text, old + '\ndynamic news.test * 3p-frame block');
  assert.equal(setDynamic(text, {...rule, action:'noop'}), old + '\ndynamic news.test * 3p-frame noop');
  assert.equal(setDynamic(text, {...rule, action:'remove'}), old);
  for (const line of ['* * 3p allow','* * 3p noop','example.test * __proto__ block','* https://x.test image block',
    'news.test * 3p-frame block','*.test * 3p block','* * script block more']) assert.throws(() => parse(text + '\ndynamic ' + line));
  assert.throws(() => setDynamic(old, {...rule, site:'x.test\n||other.test^'}));
  assert.throws(() => parse('dynamic * * 3p block\n' + Array.from({length:101}, (_,i) => 'dynamic s' + i + '.test * 3p noop').join('\n')), /100 site/);
});

test('network rules retain destination, resource, party and initiating-frame scope', () => {
  const [rule] = parse('||WWW.Cdn.Example.test/sponsor/*$script,xhr,third-party,domain=news.example.test|~shop.news.example.test,match-case');
  assert.deepEqual(rule, {priority:4,action:{type:'block'},condition:{
    requestDomains:['www.cdn.example.test'],urlFilter:'||www.cdn.example.test/sponsor/*',
    resourceTypes:['script','xmlhttprequest'],domainType:'thirdParty',
    initiatorDomains:['news.example.test'],excludedInitiatorDomains:['shop.news.example.test'],isUrlFilterCaseSensitive:true
  }});
});
test('absolute URL anchors retain scheme, port, path and ending boundary', () => {
  assert.equal(parse('|https://WWW.example.test:8443/App.js|$script')[0].condition.urlFilter,'|https://www.example.test:8443/App.js|');
  assert.equal(parse('|https://bücher.example:443/a%20b*')[0].condition.urlFilter,'|https://xn--bcher-kva.example/a%20b*');
  assert.equal(parse('|wss://stream.example.test/socket$websocket')[0].condition.resourceTypes[0],'websocket');
});
test('request exceptions never become whole-page allowAllRequests rules', () => {
  const [rule] = parse('@@||cdn.example.test/player.js$document');
  assert.equal(rule.action.type,'allow');
  assert.deepEqual(rule.condition.resourceTypes,['main_frame']);
  assert.equal(rule.priority,4);
});
test('type complements and party aliases preserve their intended conditions', () => {
  assert(!parse('||example.test^$~script')[0].condition.resourceTypes.includes('script'));
  assert(parse('||example.test^')[0].condition.resourceTypes.includes('main_frame'));
  for(const option of ['third-party','3p','~first-party','~1p']) assert.equal(parse('||example.test^$'+option)[0].condition.domainType,'thirdParty');
  for(const option of ['first-party','1p','~third-party','~3p']) assert.equal(parse('||example.test^$'+option)[0].condition.domainType,'firstParty');
  assert.deepEqual(parse('||example.test^$domain=~www.site.test')[0].condition.excludedInitiatorDomains,['www.site.test']);
});
test('normalization preserves www and international host scope', () => {
  assert.deepEqual(parse('||www.bücher.example^$domain=WWW.BÜCHER.EXAMPLE')[0].condition.initiatorDomains,['www.xn--bcher-kva.example']);
  assert.deepEqual(parse('||127.0.0.1^')[0].condition.requestDomains,['127.0.0.1']);
  assert.deepEqual(parse('||localhost^')[0].condition.requestDomains,['localhost']);
});
test('blank lines, comments and duplicate equivalent rules do not consume extra rules', () => {
  assert.deepEqual(parse('! private local comment\r\n\n'),[]);
  assert.equal(parse('||example.test^$script,image\n||EXAMPLE.test^$image,script').length,1);
});
for(const [name,lines] of Object.entries({
  'unsupported syntax':['/tracker[0-9]+/','*$script','example.test##.ad','||example.test^$redirect=noopjs','||example.test^$removeparam=token','||example.test^$important','||example.test^$badfilter','!#include https://example.test/list','[Adblock Plus 2.0]'],
  'ambiguous or injected patterns':['||example.test','||*example.test^','||example.test*^','||com^','||127.1^','||[::1]^','||example.test:443^','|file://host/path','|https://user:secret@example.test/a','|https://%65xample.test/a','|https://example.test:99999/a','||example.test/a|b','||example.test/a||','||example.test/a#fragment','||example.test/a\\b','||example.test/café','||example.test/a%xx','||example.test/a\u0000b','||example.test^$script$domain=site.test'],
  'contradictory or empty options':['||example.test^$','||example.test^$script,','||example.test^$xhr,xmlhttprequest','||example.test^$script,~script','||example.test^$1p,3p','||example.test^$match-case,match-case','||example.test^$domain=','||example.test^$domain=site.test|','||example.test^$domain=site.test|~site.test','||example.test^$domain=site.test,domain=other.test','||example.test^$domain=https://site.test','||example.test^$~match-case','||example.test^$to=site.test']
})) test('network parser rejects '+name+' before returning any rule', () => {
  for(const line of lines) assert.throws(()=>parse('! header\n||valid.example.test^\n'+line),/Line 3:/,line);
});
test('network parser enforces bounded input, rules, lines and domain scopes', () => {
  assert.throws(()=>parse(null),/text/);
  assert.throws(()=>parse('!'.repeat(100001)),/100,000/);
  assert.throws(()=>parse('||example.test/'+'a'.repeat(2000)),/2,000/);
  const lines=Array.from({length:500},(_,i)=>`||host${i}.example.test^`);
  assert.equal(parse(lines.join('\n')).length,500);
  assert.throws(()=>parse([...lines,'||extra.example.test^'].join('\n')),/500/);
  assert.throws(()=>parse('||example.test^$domain='+Array.from({length:101},(_,i)=>`s${i}.test`).join('|')),/100 initiating/);
});
