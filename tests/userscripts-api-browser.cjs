/* Native GM API compatibility, isolated profiles, owned loopback fixtures only. */
'use strict';
const fs = require('node:fs/promises'), path = require('node:path');
const { createHash } = require('node:crypto');
const { installClipboardSink } = require('./userscripts-desktop-browser.cjs');
async function install(extension, evidence) {
  await installClipboardSink(extension, evidence);
  const file = path.join(extension, 'manifest.json'), before = await fs.readFile(file);
  const manifest = JSON.parse(before), helpers = ['clipboardWrite', 'downloads', 'notifications'];
  if (evidence.browser !== 'firefox') helpers.push('offscreen');
  manifest.optional_permissions = manifest.optional_permissions.filter(value => !helpers.includes(value));
  manifest.permissions.push(...helpers);
  const after = JSON.stringify(manifest), hash = data => createHash('sha256').update(data).digest('hex');
  await fs.writeFile(file, after);
  evidence.fixtureOverrides['manifest.json'] = { sourceHash: hash(before), fixtureHash: hash(after) };
  // Headless profiles cannot press an OS toast. Use the real notifications
  // API, then deliver only the click signal for our three named test toasts.
  const name = 'src/userscripts/userscripts-actions.js', actions = path.join(extension, name);
  const original = await fs.readFile(actions, 'utf8');
  const fixture = original.replace('if (!alive(job) || job.removeRequested) {',
    'if (details.tag?.startsWith("offline-click-")) clicked(id);\n      $&');
  if (fixture === original) throw new Error('Could not instrument offline notification clicks.');
  await fs.writeFile(actions, fixture);
  evidence.fixtureOverrides[name] = { sourceHash:hash(original), fixtureHash:hash(fixture) };
  evidence.notificationClick = 'Simulated native onClicked delivery after real notifications.create';
}
async function run({ b, manager, send, check, until, browse, scriptSource, fixtureState, temp, evidence, port }) {
  const install = async (name, metadata, body, sourceURL, scope = 'api-test') => {
    const source = scriptSource(name, metadata, body).replace('127.0.0.1/*', '127.0.0.1/' + scope + '*');
    const result = await send({ type: sourceURL ? 'US_APPLY_SOURCE' : 'US_SAVE', source, sourceURL });
    if (!result.ok) throw new Error(name + ': ' + result.error);
    const script = result.scripts.find(item => item.id === result.selectedId);
    const enabled = await send({ type: 'US_ENABLE', id: script.id, revision: script.revision, enabled: true });
    if (!enabled.ok) throw new Error(name + ': ' + enabled.error);
    return enabled.scripts.find(item => item.id === script.id);
  };
  // Count native connections in the extension, without changing the injected runtime.
  const event = '(globalThis.browser||chrome).runtime.onUserScriptConnect';
  await install('On-demand HTTP', '// @grant GM.xmlHttpRequest\n// @grant GM_addStyle\n// @connect self\n', '(' + function onDemand() {
    GM_addStyle('h1{color:#222}');
    document.addEventListener('read-bytes', async () => {
      const request = url => GM.xmlHttpRequest({ url, anonymous: true, responseType: 'arraybuffer' });
      const bytes = await request('/usnet/bytes.bin');
      const blocked = await request(location.origin.replace('127.0.0.1', 'localhost') + '/usnet/bytes.bin')
        .then(() => false, error => /@connect/.test(error.message));
      document.body.dataset.bytes = [blocked, ...new Uint8Array(bytes.response)].join(',');
    }, { once: true });
    document.body.dataset.idle = typeof GM.xmlHttpRequest;
  }.toString() + ')()', undefined, 'on-demand');
  await b.evaluate('(()=>{window.httpPorts=0;window.countPort=()=>{window.httpPorts++};' + event + '.addListener(window.countPort)})()', manager);
  const idle = await browse('/on-demand');
  try {
    check('Style script started with HTTP available', await until('document.body.dataset.idle', idle) === 'function');
    const before = await b.evaluate('window.httpPorts', manager);
    await b.evaluate('document.dispatchEvent(new Event("read-bytes"))', idle);
    check('Delayed first HTTP request returns bytes and respects @connect',
      await until('document.body.dataset.bytes', idle) === 'true,0,1,127,128,255');
    const after = await b.evaluate('window.httpPorts', manager);
    evidence.httpPorts = { before, after };
    check('HTTP opens one native port on first use only', before === 0 && after === 1);
  } finally {
    await b.evaluate(event + '.removeListener(window.countPort)', manager);
    await b.closePage(idle);
  }
  await install('Normal scope', '// @grant none\n// @run-in normal-tabs\n// @antifeature ads Offline sample\n// @noframes\n',
    'document.body.dataset.normal=String(GM_info.script.noframes && GM_info.script.antifeature[0]);');
  await install('Private scope', '// @grant GM_infoContext\n// @grant GM.download\n// @connect self\n// @run-in incognito-tabs\n', `
    GM.download({url:'/usnet/bytes.bin',name:'fixture.bin',anonymous:true}).then(
      () => document.body.dataset.private='unexpected save',
      error => document.body.dataset.private=GM_info.isIncognito && error.error==='not_permitted' && /non-private/.test(error.details) ? 'ran' : 'unexpected denial'
    );`);
  if (!process.argv.includes('--no-private')) {
    const url = JSON.stringify('http://127.0.0.1:' + port + '/api-test-private');
    const id = await b.evaluate('chrome.windows.create({url:' + url + ',incognito:true}).then(w=>w.id)', manager);
    try {
      const tab = await until('chrome.tabs.query({windowId:' + id + '}).then(tabs=>tabs.find(t=>t.incognito&&t.status==="complete"&&t.url===' + url + ')?.id)');
      const markers = await until('chrome.scripting.executeScript({target:{tabId:' + tab +
        '},func:()=>document.body.dataset.private&&[document.body.dataset.private,!!document.body.dataset.normal]}).then(r=>r[0].result)');
      check('Private tab runs only the private script and refuses anonymous downloads', markers[0] === 'ran' && !markers[1]);
    } finally { await b.evaluate('chrome.windows.remove(' + id + ')', manager); }
  }
  const link = 'http://127.0.0.1:' + port + '/usnet/linked.user.js';
  const linked = await install('Linked script', '// @grant GM.getValue\n// @run-in normal-tabs\n',
    'GM.getValue("key","ok").then(v=>{document.body.dataset.update=[v,GM_info.scriptWillUpdate,GM.info.script.options.check_for_updates].join(",")});',link);
  const probe = await browse('/api-test-info');
  check('Scoped script runs GM helpers and reports automatic update policy', await until('document.body.dataset.update',probe) === 'ok,true,true');
  await b.closePage(probe);
  check('Disabled automatic installs for the test profile', (await send({type:'US_UPDATE_SETTINGS',settings:{autoApply:false}})).ok);
  const revised = await browse('/api-test-info');
  check('Update metadata refreshed on a new document', await until('document.body.dataset.update',revised) === 'ok,false,true');
  await b.closePage(revised);
  check('Removed linked script', (await send({type:'US_DELETE',id:linked.id,revision:linked.revision})).ok);
  const denied = await send({type:'US_SAVE',source:scriptSource('Page audio','// @grant GM.audio\n// @inject-into page\n')});
  check('Page-world audio is denied', !denied.ok && /isolated/.test(denied.error));
  await install('GM API compatibility', ['GM.audio', 'GM_audio', 'GM.setClipboard', 'GM_setClipboard', 'GM_notification','GM.notification','GM_download',
    'GM.xmlHttpRequest', 'GM.download', 'GM.openInTab'].map(grant => '// @grant ' + grant + '\n').join('') +
    '// @connect self\n// @noframes\n', '(' + exercise.toString() + ')()');
  let held;
  fixtureState.holdStream = response => { held = response; };
  const page = await browse('/api-test');
  check('Normal tab runs scoped source with disclosure metadata', await until('document.body.dataset.normal', page) === 'ads Offline sample');
  check('Private-only source skipped', !await b.evaluate('document.body.dataset.private', page));
  const expect = async (key, value) => {
    const got = await until('document.body.dataset.failure || document.body.dataset.' + key, page);
    if (got !== value) throw new Error(key + ' expected ' + value + ', received ' + got);
    check('Verified ' + key, true);
  };
  await expect('audio', 'true:false');
  await expect('clipboard', '1');
  await expect('notification', '1');
  await expect('dismissed', 'false');
  await expect('downloadCodes','not_whitelisted,not_succeeded');
  await expect('blob', '0,1,127,128,255');
  await expect('file', 'done');
  check('Saved the exact generated file bytes', (await fs.readFile(path.join(temp, 'exports', 'generated.bin'))).equals(Buffer.from([0, 1, 127, 128, 255])));
  for (const item of ['stream', 'partial']) {
    try {
      await expect(item + 'First', item === 'stream' ? '65,226' : 'A');
      check(item + ' delivered data before the server finished', held && !held.writableEnded && !held.destroyed);
    } finally { held?.end(Buffer.from([0x82, 0xac, 66])); held = undefined; }
    await expect(item, item === 'stream' ? '130,172,66' : 'A€B');
  }
  await expect('cancelled', 'yes');
  if (!held?.destroyed) await require('node:events').once(held,'close',{signal:AbortSignal.timeout(3000)});
  check('Cancelling the reader stopped the HTTP transfer', held.destroyed && !held.writableFinished);
  const tabs = '(globalThis.browser||chrome).tabs.query({})';
  for (const child of ['default','parent']) {
    await b.evaluate('document.dispatchEvent(new Event("open-' + child + '"))', page);
    const result = await until(tabs + '.then(list=>{const parent=list.find(t=>t.url?.endsWith("/api-test")), child=list.find(t=>t.url?.endsWith("/api-child-' + child + '"));return child?.url&&parent&&{active:child.active,parent:child.openerTabId===parent.id,same:child.windowId===parent.windowId}})', manager);
    check('Tab defaults and opener for ' + child, result.same && !result.active && result.parent === (child === 'parent'));
    await b.evaluate('document.dispatchEvent(new Event("close-child"))', page);
    await expect(child + 'Closed', 'yes');
  }
  await expect('finished', 'yes');
  check('Clipboard writes stayed in the test sink', await until('(globalThis.browser||chrome).storage.local.get("__offlineClipboard").then(r=>r.__offlineClipboard?.length===2)',manager));
  await checkCompatibility({ b, manager, send, check, until, browse, scriptSource, port, evidence });
  await checkNewAPIs({b,manager,send,check,until,browse,scriptSource,evidence});
  check('Blocking stays enabled', (await send({ type: 'GET_STATE' })).settings.enabled);
  check('Local ad canary is still blocked', await b.evaluate('new Promise(resolve=>{const script=document.createElement("script");script.onload=()=>resolve(false);script.onerror=()=>resolve(true);script.src="http://localhost:'+port+'/ad.js";document.head.append(script)})',page));
  check('No unexpected proxy errors', !evidence.proxyErrors.length);
}
async function checkCompatibility({ b, manager, send, check, until, browse, scriptSource, port, evidence }) {
  const { assets } = require('./userscripts-network-fixtures.cjs');
  const { clickManager } = require('./userscripts-compatibility.cjs');
  const api = '(globalThis.browser||chrome)', base = 'http://127.0.0.1:' + port;
  const pin = (name,bits) => createHash('sha'+bits).update(assets['/usnet/'+name][1]).digest('base64');
  const requireLine = '// @require ' + base + '/usnet/first.js#sha256-' + pin('first.js',256) + ';sha512=' + pin('first.js',512);
  const meta = [requireLine, '// @resource style ' + base + '/usnet/style.css#sha384-' + pin('style.css',384),
    '// @run-at context-menu','// @run-in normal-tabs','// @name:fr Manuel','// @description:fr Local','// @exclude *blocked*',
    '// @connect self','// @grant GM.getValue','// @grant GM.getResourceText','// @grant GM.xmlHttpRequest','// @grant GM.notification'].join('\n')+'\n';
  const source = scriptSource('Popup fixture',meta,'('+manualExercise.toString()+')()').replace('127.0.0.1/*','127.0.0.1/manual*');
  let reply = await send({type:'US_SAVE',source});
  if (!reply.ok) throw new Error(reply.error);
  const id = reply.selectedId;
  for (const type of ['US_PREPARE_ASSETS','US_ENABLE']) {
    reply = await send({type,id,revision:reply.scripts.find(s=>s.id===id).revision,enabled:true});
    if (!reply.ok) throw new Error(type + ': ' + reply.error);
  }
  check('Manual scripts have no automatic injection', await b.evaluate(api+'.userScripts.getScripts().then(r=>!r.some(s=>s.id.includes("'+id+'")))',manager));
  const page = await browse('/manual'), popup = b.popup;
  const tabId = await until(api+'.tabs.query({}).then(t=>t.find(x=>x.url?.endsWith("/manual"))?.id)');
  const list = () => send({type:'US_MENU_LIST',tabId});
  const refresh = () => b.evaluate('(activeTabId='+tabId+',activeHostname="127.0.0.1",renderUI(),showDefaultTab(),refreshScriptCommands())',popup);
  const navigate = async path => {
    await b.navigate(page,base+path);
    await until('location.href==='+JSON.stringify(base+path)+' && document.readyState==="complete"',page);
    await until(api+'.tabs.get('+tabId+').then(t=>t.status==="complete"&&t.url==='+JSON.stringify(base+path)+')');
  };
  const [entry] = (await list()).commands;
  check('Only enabled matching scripts offer Run once',entry?.manual?.id===id);
  const run = {type:'US_RUN_ONCE',tabId,...entry.manual};
  check('Manager cannot issue a popup run',!(await send(run)).ok);
  await refresh();
  check('Synthetic popup clicks ignored',await b.evaluate('(()=>{const button=document.querySelector("#scriptCommandList button");button.click();return !button.disabled})()',popup));
  await navigate('/manual?blocked');
  const expired = await b.evaluate(api+'.runtime.sendMessage('+JSON.stringify(run)+')',popup);
  check('Stale popup after navigation and excluded document refused',!expired.ok && !(await list()).commands.length);
  await navigate('/manual');
  await refresh();
  check('Fresh document has a visible popup button',await b.evaluate('!!document.querySelector("#scriptCommandList button")?.getClientRects().length',popup));
  check('No execution before a trusted click',await b.evaluate('!document.body.dataset.started && typeof offlineLibrary==="undefined"',page));
  await clickManager({b,manager:popup,until,evidence},'#scriptCommandList button');
  const status = await until('document.getElementById("scriptCommandError").textContent',popup);
  if (!status.startsWith('Started ')) throw new Error('Manual launch failed: '+status);
  const result = await until('document.body.dataset.failed || document.body.dataset.manual',page);
  if (result!=='ok') throw new Error('Manual script: '+result);
  check('Verified dependency bytes, metadata, real JSON requests and GM storage in a manual isolated world',
    await b.evaluate('typeof offlineLibrary==="undefined" && typeof GM==="undefined"',page));
  check('No second manual run in this document',!(await list()).commands.length);
  const complete = await until('document.body.dataset.failed || document.body.dataset.notified',page);
  if (complete!=='ok') throw new Error('Notification: '+complete);
  const child = await until(api+'.tabs.query({}).then(t=>t.find(x=>x.url?.endsWith("/notification-follow"))?.id)');
  check('Click callback and cancellation, opening a fixed link and returning to the originating tab',complete==='ok' &&
    await b.evaluate(api+'.tabs.query({}).then(t=>t.filter(x=>x.url?.includes("/notification-")).length===1 && t.find(x=>x.id==='+tabId+').active)',manager));
  await b.evaluate(api+'.tabs.remove('+child+')',manager);
  await b.closePage(page);
  const frameSource = scriptSource('Frame choice','// @grant GM_registerMenuCommand\n',
    'GM_registerMenuCommand("Frame choice",()=>document.body.dataset.chosen="yes",{clickedFrame:true,id:"same",autoClose:false});GM_registerMenuCommand("Merged",e=>document.body.dataset.key=e instanceof KeyboardEvent?e.key:"mouse",{autoClose:false,title:"Match"});')
    .replace('127.0.0.1/*','127.0.0.1/compat/*');
  const saved = await send({type:'US_SAVE',source:frameSource});
  check('Frame menu enabled',(await send({type:'US_ENABLE',id:saved.selectedId,revision:saved.scripts.find(s=>s.id===saved.selectedId).revision,enabled:true})).ok);
  const frames = await browse('/compat/frames');
  const frameTab = await until(api+'.tabs.query({}).then(t=>t.find(x=>x.url?.endsWith("/compat/frames"))?.id)');
  const commands = await until(api+'.runtime.sendMessage({type:"US_MENU_LIST",tabId:'+frameTab+'}).then(r=>r.commands?.length===3&&r.commands.find(c=>c.caption==="Merged")?.members?.length===2&&r.commands)');
  const selected = commands.find(c=>c.frameId!==0&&c.clickedFrame);
  check('Frame menu flag preserved',commands.filter(c=>c.clickedFrame).length===2);
  check('Selected the specific child frame',(await send({type:'US_MENU_RUN',tabId:frameTab,connectionId:selected.connectionId,menuId:selected.id})).ok);
  await until('frames[0].document.body.dataset.chosen==="yes"',frames);
  check('Matching parent command did not fire',!await b.evaluate('!!document.body.dataset.chosen',frames));
  await b.evaluate('(activeTabId='+frameTab+',activeHostname="127.0.0.1",renderUI(),showDefaultTab(),refreshScriptCommands())',popup);
  await until('[...document.querySelectorAll("#scriptCommandList button")].some(btn=>btn.textContent.includes("Merged"))',popup);
  await b.evaluate('[...document.querySelectorAll("#scriptCommandList button")].find(btn=>btn.textContent.includes("Merged")).focus()',popup);
  await b.pressKey('Enter',popup);
  check('One keyboard command delivers KeyboardEvent to both matching frames',
    await until('document.body.dataset.key==="Enter" && frames[0].document.body.dataset.key==="Enter"',frames));
  await b.closePage(frames);
}
async function checkNewAPIs({ b, manager, send, check, until, browse, scriptSource, evidence }) {
  const api = '(globalThis.browser||chrome)';
  const setup = async (name, grants, code, scope) => {
    const source = scriptSource(name, grants.map(g => '// @grant ' + g + '\n').join('') + '// @noframes\n', code)
      .replace('127.0.0.1/*','127.0.0.1/eight-' + scope + '*');
    const saved = await send({ type:'US_SAVE', source });
    if (!saved.ok) throw new Error(saved.error);
    const script = saved.scripts.find(s => s.id === saved.selectedId);
    const enabled = await send({type:'US_ENABLE', id:script.id, revision:script.revision, enabled:true});
    if (!enabled.ok) throw new Error(enabled.error);
  };
  const click = async (target, id) => {
    const point = await until('(()=>{const e=document.getElementById('+JSON.stringify(id)+');if(!e||e.disabled)return null;e.scrollIntoView({block:"center",behavior:"instant"});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()',target);
    await b.clickAt(point.x,point.y,target);
  };
  const tab = path => until(api+'.tabs.query({}).then(t=>t.find(x=>x.url?.endsWith('+JSON.stringify(path)+'))?.id)',manager);
  for (const grant of ['window.close','window.focus','window.postMessage','GM.mcp','GM_infoContext','GM_openInTabIncognito']) {
    const result = await send({type:'US_SAVE',source:scriptSource('Reject '+grant,'// @grant '+grant+'\n// @inject-into auto\n')});
    check('Reject page fallback for '+grant,!result.ok && /isolated/.test(result.error));
  }
  await setup('Script messages one',['window.postMessage','GM_infoContext','GM.mcp','GM_mcp'], '('+function sender() {
    const d = document.body.dataset;
    d.context = [GM.info.isIncognito, GM_info.userAgent === navigator.userAgent, GM_info.platform.browserName,
      !GM.info.userAgentData || !('getHighEntropyValues' in GM.info.userAgentData)].join(',');
    window.addEventListener('tampermonkey:message',event=>{
      if (event.data === 'self') d.self = 'sync';
      if (event.data === 'reply') d.reply = event.source;
      if (event.data === 'spoof') d.spoof = 'bad';
    });
    window.postMessage('self','tampermonkey:self');
    d.sync = d.self || 'no';
    document.addEventListener('broadcast',()=>window.postMessage({message:'test'},'tampermonkey:*'));
    GM_mcp.register({sum:{description:'Adds two values',inputSchema:{type:'object'},handle({params,report}) {
      d.called = String(Number(d.called || 0)+1);
      report({ok:true}); GM.mcp.report({standalone:true}); return params.a+params.b;
    }}}).then(remove=>{d.ready='yes';document.addEventListener('remove',()=>remove().then(()=>{d.removed='yes';}));},error=>{d.ready=error.message;});
  }.toString()+')()', 'a');
  await setup('Script messages two',['window.postMessage'], '('+function receiver() {
    const d=document.body.dataset;
    window.addEventListener('tampermonkey:message',event=>{
      if (event.data?.message!=='test') return;
      d.heard = event.source;
      window.postMessage('reply',event.source);
    });
    d.ready='yes';
  }.toString()+')()', 'b');
  const first = await browse('/eight-a'), second = await browse('/eight-b');
  for (const target of [first,second]) {
    const ready = await until('document.body.dataset.ready',target);
    check('Private script channel ready '+ready,ready==='yes');
  }
  check('Isolated GM_info platform and privacy context',
    await b.evaluate('document.body.dataset.context',first)==='false,true,'+evidence.browser+',true');
  check('Synchronous self messaging',await b.evaluate('document.body.dataset.sync==="sync"',first));
  await b.evaluate('(()=>{window.heard=0;window.addEventListener("tampermonkey:message",()=>window.heard++);window.dispatchEvent(new MessageEvent("tampermonkey:message",{data:"spoof"}));document.dispatchEvent(new Event("broadcast"));})()',first);
  const self = await until('document.body.dataset.heard',second), reply = await until('document.body.dataset.reply',first);
  check('Cross-script broadcast and targeted reply use distinct opaque IDs', [self,reply].every(s=>/^tampermonkey:[a-f0-9-]{36}$/.test(s)) && self!==reply);
  check('Page scripts cannot inject or observe replies',await b.evaluate('window.heard===1&&!document.body.dataset.spoof&&typeof GM==="undefined"',first));
  await b.closePage(second);
  const { processClient } = require('./mcp-client.cjs');
  const client = await processClient({allowHandlers:true,transport:process.argv.includes('--mcp-http')?'http':'stdio'});
  try {
    await client.initialize();
    const debug=await b.open(await b.evaluate(api+'.runtime.getURL("src/ui/mcp/debug.html")',manager));
    const {pairingCode}=await client.tool('connection');
    await b.evaluate('(()=>{document.getElementById("pairingCode").value='+JSON.stringify(pairingCode)+';for(const id of ["shareScripts","shareLogs"])document.getElementById(id).checked=false;document.getElementById("shareHandlers").checked=true;})()',debug);
    await click(debug,'connect');
    await require('./mcp-browser.cjs').approveMCPData(b,debug,evidence);
    await until('document.getElementById("handlerChoice").options.length===2',debug);
    const call=()=>client.tool('script_call',{name:'sum',params:'{"a":4,"b":5}'});
    check('MCP pairing alone does not allow handler calls',!(await call()).ok && !await b.evaluate('!!document.body.dataset.called',first));
    await b.evaluate('(()=>{const c=document.getElementById("handlerChoice");c.selectedIndex=1;c.dispatchEvent(new Event("change"));})()',debug);
    await click(debug,'allowHandlers');
    await until('!document.getElementById("stopHandlers").disabled',debug);
    const handlers=await client.tool('script_handlers');
    check('MCP sees only named handlers of the selected document',handlers.ok && handlers.handlers.length===1 && handlers.handlers[0].name==='sum');
    const sum=await call();
    check('Real local agent round trip invokes one selected handler',sum.ok && sum.value===9 && await b.evaluate('document.body.dataset.called==="1"',first));
    const results=await client.tool('script_results');
    check('Handler reports and standalone reports are scoped to this session',results.ok && results.results.some(item=>item.report?.ok&&item.callId===sum.callId) && results.results.some(item=>item.report?.standalone));
    await click(debug,'stopHandlers');
    await until('document.getElementById("stopHandlers").disabled',debug);
    check('Stopping access drops results and calls',!(await call()).ok && !(await client.tool('script_results')).ok);
    await click(debug,'disconnect');
    await b.closePage(debug);
    await b.evaluate('document.dispatchEvent(new Event("remove"))',first);
    await until('document.body.dataset.removed',first);
  } finally { await client.close(); }
  await b.closePage(first);
  await setup('Scoped window controls',['window.focus','window.close','GM.openInTab','GM_openInTabIncognito','GM.getValue'], '('+function control(){
    const d=document.body.dataset;
    const action=location.pathname.split('-').at(-1);
    const button = document.createElement('button'); button.id='control'; button.textContent=action;
    document.body.prepend(button);
    button.addEventListener('click',()=>{
      if(action==='private') {
        const handle=GM.openInTab('/private-destination',{incognito:true,active:true});
        handle.onclose=()=>{d.closed='yes';};
        const watch = setInterval(()=>{ if(handle.closed) {clearInterval(watch);d.settled='yes';} },25);
      } else if (action==='focus') document.addEventListener('finish-focus',()=>window.focus(),{once:true});
      else window.close();
      d.attempt='yes';
    });
    if(action==='close') {
      window.close();
      GM.getValue('check').then(()=>{d.stillOpen='yes';});
    }
  }.toString()+')()', 'control-');
  const focus=await browse('/eight-control-focus'), focusId=await tab('/eight-control-focus');
  await click(focus,'control');
  await until('document.body.dataset.attempt',focus);
  await b.evaluate(api+'.tabs.getCurrent().then(tab=>'+api+'.tabs.update(tab.id,{active:true}))',manager);
  await until(api+'.tabs.get('+focusId+').then(tab=>!tab.active)',manager);
  await b.evaluate('document.dispatchEvent(new Event("finish-focus"))',focus);
  check('Trusted focus reactivated its own background tab',await until(api+'.tabs.get('+focusId+').then(tab=>tab.active)',manager));
  await b.closePage(focus);
  const canPrivate=await b.evaluate(api+'.extension.isAllowedIncognitoAccess()',manager);
  check('Disposable profile private access matches test', canPrivate === !process.argv.includes('--no-private'));
  const priv=await browse('/eight-control-private');
  await click(priv,'control');
  if (canPrivate) {
    const privateId=await tab('/private-destination');
    check('Trusted private link opened a real private window',await b.evaluate(api+'.tabs.get('+privateId+').then(t=>t.incognito&&!t.openerTabId)',manager));
    await b.evaluate(api+'.tabs.remove('+privateId+')',manager);
    await until('document.body.dataset.closed',priv);
  } else {
    await until('document.body.dataset.settled',priv);
    check('Private access refused and handle closed',!await b.evaluate(api+'.tabs.query({}).then(t=>t.some(x=>x.url?.endsWith("/private-destination")))',manager));
  }
  await b.closePage(priv);
  const closing=await browse('/eight-control-close'), closeId=await tab('/eight-control-close');
  check('No automatic tab close without user activation',await until('document.body.dataset.stillOpen',closing)==='yes');
  await click(closing,'control');
  check('Trusted close removed only its own tab',await until(api+'.tabs.query({}).then(t=>!t.some(x=>x.id==='+closeId+'))',manager));
}
async function manualExercise() {
  const d = document.body.dataset;
  d.started = 'yes';
  try {
    const m = GM.info.script;
    if (offlineLibrary.value!==41 || !(await GM.getResourceText('style')).includes('✓')) throw new Error('assets');
    if (m.name_i18n.fr!=='Manuel' || m.description_i18n.fr!=='Local' || m['run-at']!=='context-menu' ||
        m['run-in'][0]!=='normal-tabs' || GM.info.sandboxMode!=='dom' || GM.info.downloadMode!=='disabled') throw new Error('metadata');
    d.step = 'getValue';
    if (await GM.getValue('missing',123)!==123) throw new Error('getValue');
    for (const data of [{text:'✓',nested:[false,1]},['ok',null]]) {
      d.step = 'request '+JSON.stringify(data);
      const states = [];
      const response = await GM.xmlHttpRequest({url:'/usnet/json',method:'POST',data,anonymous:true,fetch:true,responseType:'json',
        onreadystatechange:r=>states.push(r.readyState)});
      if (response.response.body!==JSON.stringify(data) || response.response.contentType!=='application/json' || states.join()!=='4')
        throw new Error('JSON response '+JSON.stringify(response.response)+' states '+states);
    }
    d.manual = 'ok';
    const click = async (tag, details) => {
      const clicked = await GM.notification({text:'Local fixture',silent:true,tag:'offline-click-'+tag,...details});
      if (!clicked) throw new Error('Click promise did not resolve true');
    };
    let cancelled = false;
    await click('cancel',{url:'/notification-cancel',onclick:e=>{e.preventDefault();cancelled=e.defaultPrevented;}});
    if (!cancelled) throw new Error('preventDefault');
    await click('link',{url:'/notification-follow'});
    await click('highlight',{highlight:true});
    d.notified = 'ok';
  } catch (error) { d.failed = d.step + ': ' + error.message; }
}
async function exercise() {
  const d = document.body.dataset;
  try {
    let child;
    for (const key of ['default', 'parent']) document.addEventListener('open-' + key, () => {
      child = GM.openInTab('/api-child-' + key, key === 'default' ? undefined : { setParent: true, insert: true, loadInBackground: true });
      child.onclose = () => { d[key + 'Closed'] = 'yes'; };
    });
    document.addEventListener('close-child', () => child.close());
    const changes = [];
    let heard;
    const heardBoth = new Promise(resolve => { heard = resolve; });
    const listener = event => { if ('muted' in event) { changes.push(!!event.muted); if (changes.length === 2) heard(); } };
    await GM.audio.addStateChangeListener(listener);
    await GM.audio.setMute({ isMuted: true });
    if (!(await GM.audio.getState()).isMuted) throw new Error('The tab did not mute');
    await new Promise((resolve, reject) => GM_audio.setMute({ isMuted: false }, error => error ? reject(new Error(error)) : resolve()));
    if ((await new Promise(resolve => GM_audio.getState(resolve))).isMuted) throw new Error('The tab stayed muted');
    let copied = 0;
    GM_setClipboard('offline', {type:'text', mimetype:'text/plain'}, () => copied++);
    await GM.setClipboard('<b>offline</b>', {type:'html', mimetype:'text/html'});
    d.clipboard = copied;
    await heardBoth;
    d.audio = changes.join(':');
    await GM.audio.removeStateChangeListener(listener);
    let closed = 0;
    await new Promise(resolve => GM_notification({ text:'Module Engine local test', silent:true, timeout:200 }, () => { closed++; resolve(); }));
    d.notification = closed;
    const dismissed = GM.notification({text:'Offline userscript test',silent:true,timeout:200});
    if (typeof dismissed.remove !== 'function') throw new Error('Missing notification handle');
    d.dismissed = String(await dismissed);
    const rejected = await new Promise(resolve=>GM_download({url:'/usnet/bytes.bin',name:'unsafe.exe',onerror:resolve}));
    const failed = await GM.download('/usnet/missing','missing.bin').then(()=>null,error=>error);
    if (!failed?.details || !rejected.details) throw new Error('Missing download details');
    d.downloadCodes = rejected.error+','+failed.error;
    const bytes = new Uint8Array([0, 1, 127, 128, 255]);
    const response = await GM.xmlHttpRequest({url:new Blob([bytes]), responseType:'arraybuffer'});
    d.blob = new Uint8Array(response.response).join(',');
    await GM.download(new File([bytes], 'example.bin'), 'generated.bin');
    d.file = 'done';
    let read;
    const transfer = GM.xmlHttpRequest({ url:'/usnet/held-stream', anonymous:true, responseType:'stream',
      onloadstart: event => {
        read = (async () => {
          const reader = event.response.getReader(), first = await reader.read();
          d.streamFirst = Array.from(first.value).join(',');
          const tail = [];
          for (;;) { const chunk = await reader.read(); if (chunk.done) break; tail.push(...chunk.value); }
          return tail.join(',');
        })().catch(error => { d.failure = 'reader ' + error.message; });
      } });
    await transfer;
    d.stream = await read;
    const text = await GM.xmlHttpRequest({url:'/usnet/held-stream', anonymous:true,
      onprogress: event => { if (event.responseText && !d.partialFirst) d.partialFirst = event.responseText; } });
    d.partial = text.responseText;
    let cancel;
    const pending = GM.xmlHttpRequest({ url:'/usnet/held-stream', anonymous:true, responseType:'stream',
      onloadstart: event => {
        const reader = event.response.getReader();
        cancel = reader.read().then(() => reader.cancel());
      } });
    const aborted = await pending.then(() => false, error => /abort/i.test(error.message));
    await cancel;
    d.cancelled = aborted ? 'yes' : 'no';
    d.finished = 'yes';
  } catch (error) { d.failure = error.message; }
}
module.exports = { install, run };
