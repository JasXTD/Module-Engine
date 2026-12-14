/* Native offline extension test. Inference uses fixtures, including a real
 * loopback HTTP server. No language files or web content are fetched.
 * node tests/translator-browser.cjs chrome   (or edge, firefox) */
'use strict';
const { strict: assert } = require('node:assert');
const fs = require('node:fs/promises'), path = require('node:path'), http = require('node:http'), os = require('node:os');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { chromium, firefox, navigationContextError, userScriptsToggle } = require('./browser-smoke.cjs');
const { files } = require('../scripts/extension-files.cjs');
const { manifestFor, checkReferences } = require('../scripts/package-extension.cjs');
const name = process.argv[2] || 'chrome';
const withUserscript = process.argv.includes('--userscript');
const html = `<!doctype html><html lang="es"><meta charset="utf-8"><title>Translation fixture</title>
<style>body{margin:22px;font:18px/1.5 system-ui}p{margin:15px 0}</style>
<main>
<p id="start">Fuera. <span id="a">Buenos días</span></p>
<p id="middle">Abrir <b>el libro</b> ahora.</p>
<p id="end"><span id="b">Hasta mañana</span> Fin.</p>
<p id="keep" translate="no">Privado</p>
<p hidden>Secreto</p><div class="ad-slot" id="ad">Anuncio</div>
<form><label>Usuario<input value="Nombre"></label></form><pre>Ejemplo</pre>
<div contenteditable="true">Borrador</div><button id="live">Comprobar</button>
</main><script>
  window.clicks=0;document.getElementById("live").onclick=()=>window.clicks++;
  // Page scripts have their own globals, even with identical names.
  window.Translator = {create(){window.leaked=true}};
  window.LanguageModel = {create(){window.leaked=true}};
</script></html>`;

function testModels() {
  const log = globalThis.fixture = { texts: [], pairs: [], closed: 0 };
  const phrases = new Map([
    ['Abrir ⟦1⟧el libro⟦2⟧ ahora.', 'Open ⟦1⟧the book⟦2⟧ now.'],
    ['他把書⟦1⟧還⟦2⟧給我了。', 'He ⟦1⟧returned⟦2⟧ the book to me.'],
    ['Visitar ⟦1⟧la tienda⟦2⟧ hoy', 'Bad ⟦2⟧order⟦1⟧ here'],
    ['Parte ⟦1⟧anterior', 'Outdated ⟦1⟧answer'],
    ['Parte ⟦1⟧nueva', 'New ⟦1⟧part']
  ]);
  globalThis.LanguageDetector = {
    async availability() { return 'available'; },
    async create() {
      return { async detect() { return [{detectedLanguage:'es', confidence:0.99}]; }, destroy() { log.closed++; } };
    }
  };
  globalThis.Translator = {
    async availability() { return log.unavailable ? 'unavailable' : 'available'; },
    async create({ sourceLanguage, targetLanguage }) {
      log.pairs.push([sourceLanguage, targetLanguage]);
      return {
        async translate(text) {
          log.texts.push(text);
          if (log.cost) await new Promise(resolve => setTimeout(resolve, log.cost));
          if (log.hold || log.texts.length === log.holdAt) await new Promise(resolve => { log.release = resolve; });
          return log.markup ? '<b>text only</b>' : phrases.get(text) || 'EN ' + text;
        },
        destroy() { log.closed++; }
      };
    }
  };
  log.prompts = [];
  log.clonesClosed = 0;
  globalThis.LanguageModel = {
    async availability() { return log.llmStatus || 'available'; },
    async create() {
      log.llmCreated = (log.llmCreated || 0) + 1;
      return {
        async clone() {
          return {
            async prompt(text) {
              log.prompts.push(text);
              if (log.holdLLM) await new Promise(resolve => { log.releaseLLM = resolve; });
              return JSON.stringify({ translation: log.markup ? '<b>text only</b>' : 'LLM ' + text });
            },
            destroy() { log.clonesClosed++; }
          };
        },
        destroy() { log.llmClosed = (log.llmClosed || 0) + 1; }
      };
    }
  };
}

async function until(label, probe, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await probe();
    if (result) return result;
    await wait(50);
  }
  throw new Error('Timed out waiting for ' + label);
}

// Enable a passive listener in a real messaging-enabled USER_SCRIPT world in
// this disposable Chromium profile. It counts ports and never reads a payload.
async function installObserver(b) {
  assert(['chrome','edge'].includes(name));
  const manager = await b.open(await b.evaluate('api.runtime.getURL("src/ui/manager/manager.html")'));
  const grant = await until('userscript permission button', () => b.evaluate(`(() => {
    const el = document.getElementById('grantAccess');
    if (!el || el.disabled) return;
    el.scrollIntoView({block:'center',behavior:'instant'});
    const r = el.getBoundingClientRect();
    if (r.width) return {x:r.x+8,y:r.y+8};
  })()`, manager));
  await b.clickAt(grant.x,grant.y,manager);
  await until('userscript permission', () => b.evaluate("chrome.permissions.contains({permissions:['userScripts']})",manager));
  const details = await b.open(name+'://extensions/?id='+b.id);
  const toggle = userScriptsToggle(name);
  const point = await until('Allow User Scripts switch', () => b.evaluate(toggle,details));
  await b.clickAt(point.x,point.y,details);
  if (name === 'edge') await until('switch enabled',async () => (await b.evaluate(toggle,details))?.checked);
  await b.front(manager);
  await until('userscript world access', () => b.evaluate(
    '(async()=>{try{await chrome.userScripts.getScripts();return true;}catch{return false;}})()',manager));
  function observe() {
    const counters = document.documentElement.dataset;
    counters.incoming = '0';
    chrome.runtime.onConnect.addListener(port => {
      if (port.name === 'observer-control') counters.control = 'ready';
      else counters.incoming = String(Number(counters.incoming) + 1);
    });
  }
  const registration = {
    id:'translator-observer', matches:['http://127.0.0.1/translator*'], runAt:'document_end',
    world:'USER_SCRIPT', worldId:'translator-observer', js:[{code:'('+observe.toString()+')()'}]
  };
  await b.evaluate(`(async () => {
    const script = ${JSON.stringify(registration)};
    await chrome.userScripts.configureWorld({worldId:script.worldId,messaging:true});
    await chrome.userScripts.register([script]);
  })()`,manager);
  await b.closePage(details);
  await b.closePage(manager);
}

async function verify(b, url, dir, otherOrigin, releaseImage, llm) {
  if (withUserscript) await installObserver(b);
  const page = await b.open(url);
  const read = expression => b.evaluate(expression, page);
  // For polls only: a read that lands while its page commits a reload or navigation
  // gives no result yet. Any other error still fails at once.
  const poll = async (expression, target = page) => {
    try { return await b.evaluate(expression, target); }
    catch (error) { if (navigationContextError(error)) return false; throw error; }
  };
  const [tab] = await b.evaluate('api.tabs.query({active:true,currentWindow:true}).then(tabs=>tabs.map(t=>({id:t.id,url:t.url})))');
  assert.equal(tab.url, url);
  const isolated = func => b.evaluate('chrome.scripting.executeScript({target:{tabId:' + tab.id + '},func:' + func.toString() + '}).then(r=>r[0].result)');
  // An unrelated listener in the target document must never be offered a
  // Translator port. Count connections only, without reading their data.
  async function watchPorts() {
    if (withUserscript) {
      await until('userscript observer', () => read('document.documentElement.dataset.incoming === "0"'));
      // A harmless, empty control port proves that the listener actually receives broadcasts.
      await b.evaluate('chrome.tabs.connect('+tab.id+',{name:"observer-control"});true');
      await until('userscript control port', () => read('document.documentElement.dataset.control === "ready"'));
    }
    await isolated(() => {
      globalThis.inboundPorts = 0;
      chrome.runtime.onConnect.addListener(() => { globalThis.inboundPorts++; });
    });
  }
  async function checkPorts() {
    if (withUserscript) assert.equal(await read('document.documentElement.dataset.incoming'),'0','Userscript received a port');
    assert.equal(await isolated(() => globalThis.inboundPorts), 0,
      'Manual translation must not open a port to the whole document');
  }
  const card = () => isolated(() => {
    const host = document.querySelector('html > div[translate="no"]');
    const root = host && chrome.dom.openOrClosedShadowRoot(host);
    if (!root) return null;
    const button = root.getElementById('action').getBoundingClientRect();
    return { status: root.getElementById('status').textContent, text: root.getElementById('text').textContent,
      children: root.getElementById('text').childElementCount, x: button.x + button.width / 2, y: button.y + button.height / 2 };
  });
  let popup;
  const inPopup = expr => b.evaluate(expr, popup);
  const panel = async () => {
    if (name === 'firefox') {
      // BiDi cannot inspect toolbar panels. Load the packaged popup in a
      // background extension tab while the fixture is the selected website.
      // Use a packaged asset while changing focus. A temporary about:blank
      // document may inherit website content scripts and unload mid-read.
      popup = await b.open(await b.evaluate('api.runtime.getURL("icons/icon16.png")'));
      await b.front(page);
      await b.navigate(popup,await b.evaluate('location.href'));
      popup.extensionPage = true;
      await until('Firefox translator toggle', () => inPopup('document.getElementById("translateEnabled")?.disabled === false'));
      await b.front(popup);
      return;
    }
    await b.front(page);
    if (popup) await until('previous popup closing', async () =>
      !(await b.send('Target.getTargets', {})).targetInfos.some(t => t.targetId === popup.id));
    await b.evaluate('chrome.action.openPopup()');
    const target = await until('native popup', async () => (await b.send('Target.getTargets', {})).targetInfos.find(t =>
      t.targetId !== b.popup.id && t.url.endsWith('/src/ui/popup/popup.html')));
    const { sessionId } = await b.send('Target.attachToTarget', {targetId:target.targetId,flatten:true});
    popup = {id:target.targetId,session:sessionId};
    await until('translator toggle', () => inPopup('!document.getElementById("translateEnabled")?.disabled && document.getElementById("translateEnabled") !== null'));
    assert(await inPopup('document.documentElement.scrollWidth<=innerWidth'));
  };
  async function press(id) {
    const box = await inPopup('(()=>{const el=document.getElementById(' + JSON.stringify(id) + ');if(!el||el.hidden||el.disabled)return null;el.scrollIntoView({block:"nearest",behavior:"instant"});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
    if (!box?.x || !box?.y) {
      const status = await inPopup('document.getElementById("translateStatus").textContent');
      assert.fail(id + ' should be available. Popup status was ' + status + ' / ' + JSON.stringify(await b.consoleErrors?.()));
    }
    await b.clickAt(box.x,box.y,popup);
  }
  async function setNotifications(enabled) {
    const checkbox = 'document.getElementById("translateNotifications")';
    await until('notification switch ready', () => inPopup('!' + checkbox + '.disabled'));
    assert.equal(await inPopup(checkbox + '.checked'), !enabled);
    await press('translateNotifications');
    await until('notification setting saved', async () =>
      await inPopup('!' + checkbox + '.disabled && ' + checkbox + '.checked === ' + enabled) &&
      await b.evaluate('chrome.storage.local.get("showTranslationNotifications").then(x=>x.showTranslationNotifications)') === enabled);
    await inPopup('Promise.all(' + checkbox + '.getAnimations({subtree:true}).map(a=>a.finished)).then(()=>true)');
  }
  async function screenshot(target,file) {
    const {data} = await b.send('Page.captureScreenshot',{format:'png'},target);
    await fs.writeFile(path.join(dir,file+'.png'),Buffer.from(data,'base64'));
  }
  const clickText = async id => {
    const r = await read('document.getElementById("'+id+'").getBoundingClientRect().toJSON()');
    await b.clickAt(r.x+5,r.y+r.height/2,page);
  };
  async function drag(reverse = false) {
    await b.front(page);
    // Starting inside the old selection drags its contents instead.
    await b.clickAt(8,8,page);
    const points = await read('["a","b"].map(id=>{const r=document.getElementById(id).getBoundingClientRect();return {x:Math.round(id==="a"?r.left+1:r.right-1),y:Math.round(r.top+r.height/2)}})');
    const [first,last] = reverse ? points.reverse() : points;
    const move = (type, pos, pressed) => b.send('Input.dispatchMouseEvent',{...pos,type,button:type==='mouseMoved'&&!pressed?'none':'left',
      buttons:pressed?1:0,clickCount:type==='mouseMoved'?0:1},page);
    await move('mouseMoved',first,false);
    await move('mousePressed',first,true);
    for(let i=1;i<=6;i++) await move('mouseMoved',{x:first.x+(last.x-first.x)*i/6,y:first.y+(last.y-first.y)*i/6},true);
    await move('mouseReleased',last,false);
  }
  const choose = async (id, code) => {
    await inPopup('(()=>{const el=document.getElementById("'+id+'");el.value="'+code+'";el.dispatchEvent(new Event("change"));return true})()');
    await until('language choice', () => inPopup('!document.getElementById("'+id+'").disabled && document.getElementById("'+id+'").value==="'+code+'"'));
  };
  const settings = () => b.evaluate('api.storage.local.get(["translatorServer","translatorSites"])');
  async function reloadManual() {
    const probe = () => b.evaluate('api.scripting.executeScript({target:{tabId:'+tab.id+'},func:()=>globalThis.ModuleEngineTranslator?.run("status")}).then(r=>r[0])');
    const old = (await probe()).documentId;
    await read('globalThis.preReload=true');
    await b.reload(page);
    await until('new document in manual mode', async () => {
      if (!await poll('!globalThis.preReload && document.readyState==="complete"')) return false;
      const next = await probe();
      return next.documentId !== old && next.result?.enabled && !next.result.follow;
    });
  }
  async function privateReader() {
    const file = 'src/ui/translator/reader.html';
    return until('private reader',async () => {
      if (name === 'firefox') return b.extensionTab(file);
      const target = (await b.send('Target.getTargets',{})).targetInfos.find(item => item.url.endsWith('/'+file));
      if (!target) return;
      const {sessionId} = await b.send('Target.attachToTarget',{targetId:target.targetId,flatten:true});
      return {id:target.targetId,session:sessionId};
    });
  }
  async function privateResult(label) {
    const reader = await privateReader();
    const text = await until('private translation',async () => {
      const state = await b.evaluate('document.getElementById("status")?.textContent || ""',reader);
      if (/expired|changed|cannot|unavailable|failed|try again|select readable/i.test(state)) throw new Error(state);
      if (state === 'Translation complete') return b.evaluate('document.getElementById("result").textContent',reader);
    });
    assert.equal(await b.evaluate('document.getElementById("result").childElementCount',reader),0);
    if (name === 'firefox') await b.screenshot(path.join(dir,label+'.png'),reader);
    else await screenshot(reader,label);
    const count = llm.requests.length;
    await b.reload(reader);
    await until('spent private request', () => poll('document.getElementById("status")?.textContent.includes("expired")',reader));
    assert.equal(llm.requests.length,count);
    await b.closePage(reader);
    await b.front(page);
    return text;
  }
  await panel();
  await press('translateEnabled');
  await until('engines ready', async () => {
    const failure = await inPopup('document.querySelector("#translateStatus.error")?.textContent || ""');
    if (failure) throw new Error(failure);
    return inPopup('!document.getElementById("translateEngine").disabled && !document.getElementById("translateControls").hidden');
  });
  await choose('translateEngine','server');
  assert(await inPopup('document.getElementById("translatePage").disabled && document.getElementById("serverDetails").open'));
  assert.equal(llm.requests.length,0);
  const fill = (id, text) => inPopup('(()=>{const el=document.getElementById("'+id+'");el.value='+JSON.stringify(text)+';el.dispatchEvent(new Event("input"));return true})()');
  await fill('serverAddress','https://invalid.example/v1');
  await fill('serverModel','fixture:local');
  await press('serverSave');
  await until('remote URL rejected', () => inPopup('document.getElementById("serverStatus").classList.contains("error")'));
  assert.equal(llm.requests.length,0);
  await fill('serverAddress','http://localhost:'+llm.port+'/v1');
  if (name !== 'firefox') await screenshot(popup,'server-setup');
  await press('serverSave');
  if (name === 'firefox') {
    await until('website content consent', async () =>
      await inPopup('api.permissions.contains({data_collection:["websiteContent"]})') ||
      (await b.userscriptPermissionPrompt(true,'mcp-data')).accepted);
  }
  await until('sample accepted', async () => {
    const error = await inPopup('document.querySelector("#serverStatus.error")?.textContent || ""');
    if (error) throw new Error(error);
    return inPopup('!document.getElementById("translatePage").disabled');
  });
  assert.equal(llm.requests.length,1);
  assert.equal(llm.requests[0].body.messages[1].content,'Hola');
  assert.equal((await settings()).translatorServer.address,'http://127.0.0.1:'+llm.port+'/v1');
  assert(await inPopup('!document.getElementById("serverDetails").open && document.documentElement.scrollWidth <= innerWidth'));
  if (name !== 'firefox') await screenshot(popup,'server-saved');
  assert(await inPopup('!document.getElementById("translateAlways").checked && document.getElementById("translateServerScope").hidden===false'));
  assert.equal(await inPopup('document.getElementById("translatePage").textContent'),'Translate page once');
  assert(await inPopup('!document.getElementById("translatePrivate").hidden'));
  await choose('translateFrom','zh-Hant');
  await read('document.getElementById("a").textContent="早安"');
  const readers = () => b.evaluate('api.tabs.query({}).then(tabs=>tabs.filter(t=>t.url===api.runtime.getURL("src/ui/translator/reader.html")).length)');
  await watchPorts();
  // Change a later passage during the first model response, then add new
  // text after completion. Neither change belongs to this click.
  await read(`(()=>{
    const overflow=document.createElement("div");
    overflow.id="overflow";
    overflow.textContent="Oversized passage ".repeat(17000);
    document.body.append(overflow,"Beyond snapshot");
    const edit=new MutationObserver(()=>{
      edit.disconnect();
      document.getElementById("middle").firstChild.data="Changed during translation ";
      document.body.append("Added during translation");
    });
    edit.observe(document.getElementById("start"),{subtree:true,characterData:true});
    return true;
  })()`);
  await press('translatePage');
  if (name === 'firefox') await b.front(page);
  await until('one-time page translation', () => read('document.getElementById("end").textContent.includes("LOCAL")'));
  assert.equal(await readers(),0);
  await checkPorts();
  assert.equal(await read('document.getElementById("a").textContent'),'Good morning');
  assert.equal(await read('document.querySelector("#start").childElementCount'),1);
  assert.match(await read('document.querySelector("#start").textContent'),/<b>text only<\/b>/);
  assert.equal(await read('document.getElementById("middle").textContent'),'Changed during translation el libro ahora.');
  assert.equal(await read('document.getElementById("keep").textContent'),'Privado');
  assert(await read('document.getElementById("overflow").textContent.startsWith("Oversized passage")'));
  assert.equal((await settings()).translatorSites?.[new URL(url).origin],undefined);
  const onceCount = llm.requests.length;
  await read('document.getElementById("overflow").remove()');
  await read('document.body.append("Added after translation")');
  await read('document.getElementById("b").textContent="Updated by site"');
  await wait(500);
  assert.equal(llm.requests.length,onceCount);
  assert.doesNotMatch(JSON.stringify(llm.requests),/Changed during|Added during|Added after|Updated by site|Oversized passage|Beyond snapshot/);
  await panel();
  assert(!await inPopup('document.getElementById("translateAlways").checked'));
  await press('translateRestore');
  await until('Restore after a single pass', () => inPopup('document.getElementById("translateRestore").hidden && !document.getElementById("translatePage").disabled'));
  assert.equal(await read('document.getElementById("a").textContent'),'早安');
  assert.equal(await read('document.getElementById("b").textContent'),'Updated by site');
  // Cancelling a second click must stop HTTP and restore any partial edits.
  await read('document.getElementById("a").textContent="Wait here"');
  await press('translatePage');
  if (name === 'firefox') await b.front(page);
  await until('pending once request', () => llm.waiting);
  await b.pressKey('Escape',page);
  await until('one-time cancellation', () => llm.cancelled);
  assert.equal(await read('document.getElementById("start").textContent'),'Fuera. Wait here');
  llm.waiting = llm.cancelled = false;
  // An in-flight pass must not follow the tab into the next document,
  // even when the replacement page is at exactly the same URL.
  await panel();
  await press('translatePage');
  if (name === 'firefox') await b.front(page);
  await until('pending before navigation', () => llm.waiting);
  const beforeReload = llm.requests.length;
  await reloadManual();
  await until('cancelled by navigation', () => llm.cancelled);
  assert.equal(llm.requests.length,beforeReload);
  assert.equal(await read('document.getElementById("a").textContent'),'Buenos días');
  llm.waiting = llm.cancelled = false;
  console.log('In-place default, one snapshot, no reader or automatic access, edits, undo and cancellation passed.');
  await watchPorts();
  await read('document.getElementById("a").textContent="早安"');
  await panel();
  await press('translatePrivate');
  const onePage = await privateResult('reader-page');
  await checkPorts();
  assert.match(onePage,/早安/);
  assert.match(onePage,/Hasta mañana/);
  assert.doesNotMatch(onePage,/Privado|Secreto|Usuario|Borrador/);
  assert.equal(await read('document.getElementById("a").textContent'),'早安');
  const manualCount = llm.requests.length;
  await read('document.getElementById("a").textContent="Manual change"');
  if (name !== 'firefox') {
    await drag();
    await b.clickAt(8,8,page);
  }
  await wait(500); // Beyond the production 250 ms mutation debounce.
  assert.equal(llm.requests.length,manualCount);
  await reloadManual();
  assert.equal(llm.requests.length,manualCount);
  assert.equal((await settings()).translatorSites?.[new URL(url).origin],undefined);
  const selectFirst = () => read('(()=>{ const range=document.createRange();range.selectNodeContents(document.getElementById("a"));getSelection().removeAllRanges();getSelection().addRange(range);return true; })()');
  await watchPorts();
  await selectFirst();
  await panel();
  assert.equal(llm.requests.length,manualCount);
  await press('translateSelected');
  assert.equal(await privateResult('reader-selection'),'LOCAL Buenos días');
  await checkPorts();
  assert.equal(llm.requests.length,manualCount+1);
  await read('document.getElementById("a").textContent="Wait here"');
  await selectFirst();
  await panel();
  await press('translateSelected');
  const pendingReader = await privateReader();
  await until('pending private request', () => llm.waiting);
  const stop = await b.evaluate('document.getElementById("stop").getBoundingClientRect().toJSON()',pendingReader);
  await b.clickAt(stop.x+8,stop.y+8,pendingReader);
  await until('private HTTP abort', () => llm.cancelled);
  await until('reader cancellation', () => b.evaluate('document.getElementById("status").textContent==="Translation stopped."',pendingReader));
  assert.equal(await b.evaluate('document.getElementById("result").textContent',pendingReader),'');
  await b.closePage(pendingReader);
  await b.front(page);
  llm.waiting = llm.cancelled = false;
  await read('getSelection().removeAllRanges()');
  await read('document.getElementById("a").textContent="早安"');
  await panel();
  if (name !== 'firefox') {
    const beforePick = llm.requests.length;
    await press('translateRange');
    await until('pending range selection', async () => (await card())?.status.includes('first paragraph'));
    await b.closePage(await privateReader());
    await until('closing the reader stops range selection', async () => !await isolated(() => ModuleEngineTranslator.run('status').working));
    assert.equal(llm.requests.length,beforePick);
    await panel();
    await press('translateRange');
    await until('server range active', async () => (await card())?.status.includes('first paragraph'));
    await clickText('start');
    await clickText('end');
    const result = await privateResult('reader-range');
    await checkPorts();
    assert.match(result,/LOCAL Fuera\. 早安/);
    assert.match(result,/Hasta mañana Fin\./);
    assert.equal(await read('document.getElementById("a").textContent'),'早安');
    await b.pressKey('Escape',page);
    await panel();
  }
  await press('translateAlways');
  if (name === 'firefox') await b.front(page);
  await until('local server translation', () => read('document.getElementById("a").textContent==="Good morning"'));
  await until('last passage', () => read('document.getElementById("end").textContent.includes("LOCAL")'));
  await checkPorts();
  if (withUserscript) console.log('Userscript received control ports but no manual, private or automatic Translator ports.');
  assert.equal(await read('document.getElementById("keep").textContent'),'Privado');
  assert.equal(await read('document.querySelector("#middle b").textContent'),'el libro');
  assert.equal(await read('document.querySelector("#start").childElementCount'),1);
  assert.match(await read('document.getElementById("start").textContent'),/<b>text only<\/b>/);
  for (const { headers, body, route, method } of llm.requests) {
    assert.equal(route,'/v1/chat/completions');
    assert.equal(method,'POST');
    assert(!headers.cookie && !headers.authorization && !headers.referer);
    assert.equal(body.model,'fixture:local');
    assert.equal(body.stream,false);
    assert.deepEqual(body.messages.map(m => m.role),['system','user']);
    assert.doesNotMatch(JSON.stringify(body),/Privado|Secreto|Borrador|Usuario|Ejemplo|127\.0\.0\.1/);
  }
  assert.match(llm.requests[1].body.messages[0].content,/from (?:Traditional Chinese|Chinese \(Traditional\)) into English/);
  const saved = await settings();
  assert.equal(saved.translatorSites[new URL(url).origin].serverId,saved.translatorServer.id);
  assert.equal(saved.translatorSites[new URL(url).origin].serverAuto,true);
  assert.doesNotMatch(JSON.stringify(saved),/早安|Fuera/);
  await panel();
  await press('translateRestore');
  await until('automatic translation paused', () => inPopup('document.getElementById("translateRestore").hidden && !document.getElementById("translatePage").disabled'));
  assert.equal(await read('document.getElementById("a").textContent'),'早安');
  assert.equal(await inPopup('document.getElementById("translatePage").textContent'),'Translate in place');
  await press('translatePage');
  if (name === 'firefox') await b.front(page);
  await until('automatic translation resumed', () => read('document.getElementById("end").textContent.includes("LOCAL")'));
  assert.equal(await read('document.getElementById("a").textContent'),'Good morning');
  // A site can change its text while another tab is active. Do not send it
  // until the user returns. Revocation must also restore the other tab.
  const second = await b.open(url + '/other-view');
  await until('second tab uses explicit server consent',()=>b.evaluate('document.getElementById("end")?.textContent.includes("LOCAL")',second));
  const backgroundCount = llm.requests.length;
  await read('document.getElementById("a").textContent="Background update"');
  await wait(500);
  assert.equal(llm.requests.length,backgroundCount);
  await b.front(page);
  await until('foreground translation resumes',()=>read('document.getElementById("a").textContent==="LOCAL Background update"'));
  await b.reload(page);
  await until('server resumes after reload', () => poll('document.getElementById("a")?.textContent==="LOCAL Buenos días"'));
  await read('document.getElementById("a").textContent="Wait here"');
  await until('pending request', () => llm.waiting);
  await b.pressKey('Escape',page);
  await until('HTTP abort', () => llm.cancelled);
  assert.equal(await read('document.getElementById("a").textContent'),'Wait here');
  await panel();
  assert.equal(await inPopup('document.getElementById("translateEngine").value'),'server');
  assert(await inPopup('document.getElementById("translateAlways").checked'));
  await press('translateAlways');
  await until('server opt-out',async () => !Object.keys((await settings()).translatorSites).length && await inPopup('!document.getElementById("translateAlways").disabled'));
  assert(!await inPopup('document.getElementById("translateAlways").checked'));
  await until('revocation restores second tab',()=>b.evaluate('document.getElementById("a").textContent==="Buenos días"',second));
  const offCount = llm.requests.length;
  await b.closePage(popup);
  await b.front(second);
  await b.evaluate('document.getElementById("a").textContent="After opt-out"',second);
  await wait(500);
  assert.equal(llm.requests.length,offCount);
  await b.closePage(second);
  await b.front(page);
  await reloadManual();
  await panel();
  await until('manual mode after opt-out', () => inPopup('!document.getElementById("translateAlways").checked && !document.getElementById("translatePage").disabled'));
  assert.equal(llm.requests.length,offCount);
  await press('serverSummary');
  await fill('serverModel','fixture:unavailable');
  await press('serverSave');
  await until('failed server test', () => inPopup('document.querySelector("#serverStatus.error")?.textContent.includes("HTTP 404")'));
  assert.equal((await settings()).translatorServer.id,saved.translatorServer.id);
  assert.equal((await settings()).translatorServer.model,'fixture:local');
  assert(await inPopup('document.getElementById("translatePage").disabled'));
  await press('serverForget');
  await until('connector removed', async () => (await settings()).translatorServer === null && await inPopup('!document.getElementById("translateEnabled").disabled'));
  assert.deepEqual((await settings()).translatorSites,{});
  assert(await inPopup('document.getElementById("translatePage").disabled'));
  await press('translateEnabled');
  await until('server mode off', () => inPopup('document.getElementById("translateControls").hidden'));
  await b.closePage(popup);
  console.log('Local API setup, private snapshot, no replay, opt-in, dynamic translation, reload, cancellation, opt-out and forgetting passed.');
  if (name === 'firefox') assert.deepEqual(await b.consoleErrors(),[]);
  else assert(!b.events.some(event=>event.method==='Runtime.exceptionThrown'));
  if (name === 'firefox' || process.argv.includes('--server-only') ||
      !await b.evaluate('Boolean(globalThis.Translator?.create || globalThis.LanguageModel?.create)')) return;
  await read('globalThis.preReload=true');
  await b.reload(page);
  await until('original document', () => poll('!globalThis.preReload && document.readyState==="complete" && document.getElementById("a")?.textContent==="Buenos días"'));
  await panel();
  assert(await inPopup('!document.getElementById("translateEnabled").checked'));
  assert(await isolated(() => !globalThis.ModuleEngineTranslator));
  const native = await isolated(async () => ({
    spanish: await globalThis.Translator?.availability({sourceLanguage:'es',targetLanguage:'en'}),
    malay: await globalThis.Translator?.availability({sourceLanguage:'ms',targetLanguage:'en'}),
    llm: Boolean(globalThis.LanguageModel?.create)
  }));
  console.log('Native browser availability',native);
  await press('translateEnabled');
  await until('enabled', () => inPopup('!document.getElementById("translateControls").hidden && !document.getElementById("translatePage").disabled'));
  assert.equal(await inPopup('document.getElementById("translateTo").value'), 'en');
  assert(await inPopup('document.getElementById("translateNotifications").checked'));
  assert.equal(await inPopup('document.getElementById("translateEngine").value'), native.spanish ? 'browser' : 'llm');
  assert(await inPopup('document.getElementById("translatePrivate").hidden && document.getElementById("translateAutoScope").hidden'));
  assert.equal(await inPopup('document.getElementById("translateEngine").options[1].disabled'), !native.llm);
  assert(await inPopup('document.getElementById("translatePage").getBoundingClientRect().bottom < innerHeight'));
  await screenshot(popup,'popup');
  // Check the real unsupported-pair path without initiating any download.
  if (native.malay === 'unavailable') {
    await choose('translateFrom','ms');
    await b.closePage(popup);
    await drag();
    await until('native language unavailable',async () => (await card())?.status.includes('language pair is unavailable'));
    await b.clickAt(8,8,page);
    await panel();
    assert.equal(await inPopup('document.getElementById("translateFrom").value'),'ms');
    await choose('translateFrom','auto');
  }
  if (native.llm) {
    await choose('translateEngine','llm');
    await choose('translateFrom','es');
    await screenshot(popup,'llm-native');
    await b.closePage(popup);
    await drag();
    const result = await until('native LLM status', async () => {
      const view = await card();
      return view && (view.text || /Download the browser|Local LLM (unavailable|check timed out)/.test(view.status)) && view;
    }, 23000);
    console.log('Native local LLM result before fixtures',result.status,result.text);
    if (result.text) assert.match(result.text,/good morning/i);
    await screenshot(page,'llm-status');
    await b.pressKey('Escape',page);
    await panel();
    await choose('translateFrom','auto');
  }
  await isolated(testModels);
  assert.deepEqual(await isolated(() => fixture.pairs), []);
  await b.closePage(popup);
  await panel();
  if (await inPopup('document.getElementById("translateEngine").value !== "browser"')) await choose('translateEngine','browser');
  await b.closePage(popup);
  for (const reverse of [false,true]) {
    await drag(reverse);
    const translated = await until('translated selection', async () => (await card())?.text);
    assert.equal(translated.replace(/\s+/g,' ').trim(),'EN Buenos días Abrir el libro ahora. Hasta mañana');
    assert.equal(await read('document.getElementById("a").textContent'), 'Buenos días');
    if (!reverse) await screenshot(page,'selection');
    await b.clickAt(8,8,page);
    assert.equal(await card(),null);
  }
  console.log('Selection works in both directions across styled paragraphs and dismisses on an outside click.');
  assert.deepEqual(await isolated(() => fixture.pairs),[['es','en'],['es','en']]);
  await read('(()=>{const range=document.createRange();range.selectNodeContents(document.querySelector("b"));getSelection().removeAllRanges();getSelection().addRange(range);return true})()');
  assert.equal(await card(), null, 'a programmatic selection cannot trigger translation');
  await panel();
  await choose('translateTo','fr');
  await press('translateSelected');
  await until('existing selection', async () => (await card())?.text === 'EN el libro');
  assert.deepEqual(await isolated(() => fixture.pairs.at(-1)),['es','fr']);
  await panel();
  await choose('translateTo','en');
  await press('translateRange');
  await until('select first paragraph', async () => (await card())?.status.includes('first paragraph'));
  await clickText('b');
  await until('first selected', async () => (await card())?.status.includes('A selected'));
  await clickText('a');
  const passage = await until('A to B', async () => (await card())?.text);
  assert.equal(passage.replace(/\s+/g,' ').trim(),'EN Fuera. Buenos días Abrir el libro ahora. Hasta mañana Fin.');
  await b.pressKey('Escape',page);
  assert.equal(await card(),null);

  await panel();
  await press('translatePage');
  await until('whole page', async () => (await card())?.status.includes('Page translated'));
  assert.equal(await read('document.getElementById("a").textContent'),'EN Buenos días');
  assert.equal(await read('document.getElementById("middle").textContent'),'Open the book now.');
  assert.equal(await read('document.querySelector("b").textContent'),'the book');
  assert.equal(await isolated(() => fixture.texts.filter(t => t === 'Abrir ⟦1⟧el libro⟦2⟧ ahora.').length),1);
  assert.equal(await read('getComputedStyle(document.getElementById("ad")).display'),'none');
  assert(!await read('Boolean(window.leaked)'));
  assert(!/Privado|Secreto|Nombre|Ejemplo|Borrador|Comprobar|Usuario|Anuncio/.test((await isolated(() => fixture.texts)).join(' ')));
  await read('document.getElementById("a").firstChild.data="Site edit"');
  await read('document.querySelector("form").append(document.querySelector("b").firstChild)');
  await panel();
  await press('translateRestore');
  await until('restored', () => read('document.getElementById("b").textContent === "Hasta mañana"'));
  assert.equal(await read('document.querySelector("form").lastChild.data'),'the book');
  await read('document.querySelector("b").textContent="el libro"');
  assert.equal(await read('document.getElementById("a").textContent'),'Site edit');
  await read('document.getElementById("a").textContent="Buenos días"');
  await b.closePage(popup);
  console.log('Two-click selection, whole page, exclusions, restoration, site edits and ad hiding passed.');

  await read(`(() => {
    document.querySelector('main').insertAdjacentHTML('afterbegin',
      '<section id="phrases"><p id="chinese">他把書<a href="#target" id="return"><strong>還</strong></a>給我了。</p>' +
      '<p id="fallback">Visitar <a href="#shop">la tienda</a> hoy</p>' +
      '<p>Antes<br>Después<span translate="no">Oculto</span>Final</p>' +
      '<p>Uno<span lang="fr">Deux</span>Tres</p><p>Primero ⟦1⟧<i>Segundo</i></p></section>');
    window.originalLink = document.getElementById('return');
    originalLink.addEventListener('click', event => { event.preventDefault(); window.linkWorked = true; });
  })()`);
  const offset = await isolated(() => { ModuleEngineTranslator.run('page'); return fixture.texts.length; });
  await until('contextual page translation', async () => (await card())?.status.includes('Page translated'));
  assert.equal(await read('document.getElementById("chinese").textContent'),'He returned the book to me.');
  assert(await read('originalLink===document.getElementById("return") && originalLink.getAttribute("href")==="#target" && originalLink.firstChild.tagName==="STRONG" && originalLink.textContent==="returned"'));
  assert.equal(await read('document.querySelector("#fallback a").textContent'),'EN la tienda');
  assert.equal(await read('document.getElementById("fallback").textContent'),'EN Visitar EN la tienda EN hoy');
  const calls = (await isolated(() => fixture.texts)).slice(offset);
  assert.deepEqual(calls.filter(t => /他|還|給/.test(t)),['他把書⟦1⟧還⟦2⟧給我了。']);
  for (const text of ['Antes','Después','Final','Uno','Deux','Tres','Primero ⟦1⟧','Segundo']) assert(calls.includes(text),text);
  assert(!calls.some(t => t.includes('Oculto')));
  await clickText('return');
  assert(await read('window.linkWorked'));
  await isolated(() => { fixture.hold = true; fixture.release = null; });
  await read('document.getElementById("phrases").insertAdjacentHTML("afterbegin","<p id=changing>Parte <em>anterior</em></p>")');
  await until('pending grouped request', () => isolated(() => !!fixture.release));
  assert.equal(await isolated(() => fixture.texts.at(-1)),'Parte ⟦1⟧anterior');
  await read('document.querySelector("#changing em").firstChild.data="nueva"');
  await isolated(() => { fixture.hold = false; fixture.release(); fixture.release = null; });
  await until('fresh paragraph after a site edit', () => read('document.getElementById("changing").textContent==="New part"'));
  assert.equal(await isolated(() => fixture.texts.at(-1)),'Parte ⟦1⟧nueva');
  await isolated(() => ModuleEngineTranslator.run('restore'));
  assert.equal(await read('document.getElementById("changing").textContent'),'Parte nueva');
  assert.equal(await read('document.getElementById("chinese").textContent'),'他把書還給我了。');
  assert(await read('originalLink===document.getElementById("return") && originalLink.textContent==="還"'));
  await read('document.getElementById("phrases").remove()');
  console.log('Inline context, clickable links, boundary fallback, site edits and undo passed.');

  // Use fixed request latency to measure page scheduling independently of
  // language pack downloads, browser startup and translation quality.
  await isolated(() => {
    const list = document.createElement('section');
    list.id = 'long-page';
    for (let i = 0; i < 120; i++) {
      const p = document.createElement('p');
      p.textContent = i < 80 ? 'Artículo número ' + i : ' '.repeat(i - 79) + 'Leer más';
      list.append(p);
    }
    document.body.append(list);
    list.children[67].scrollIntoView({block:'center'});
    const visible = list.children[67];
    fixture.cost = 8;
    const begin = performance.now(), count = fixture.texts.length;
    const observer = new MutationObserver(() => {
      if (visible.textContent === 'EN Artículo número 67' && !fixture.visible) {
        fixture.visible = Math.round(performance.now() - begin);
        fixture.firstCalls = fixture.texts.length - count;
      }
      if (list.lastChild.textContent.trim() === 'EN Leer más' &&
          [...list.children].every(p => p.textContent.trim().startsWith('EN '))) {
        fixture.pageTime = { firstVisibleMs:fixture.visible, firstCalls:fixture.firstCalls,
          totalMs:Math.round(performance.now() - begin), calls:fixture.texts.length - count };
        observer.disconnect();
      }
    });
    observer.observe(list, { subtree:true, characterData:true });
    ModuleEngineTranslator.run('page');
  });
  const timing = await until('long page benchmark', () => isolated(() => fixture.pageTime));
  console.log('120 paragraphs, simulated 8 ms per translation',timing);
  await isolated(() => {
    fixture.cost = 0;
    ModuleEngineTranslator.run('restore');
    document.getElementById('long-page').remove();
    scrollTo(0,0);
  });
  assert(timing.firstCalls < 20, 'translate the visible passage before finishing the rest');
  assert(timing.calls < 100, 'reuse repeated labels regardless of surrounding whitespace');

  // Both limits used to abort the whole job, including on later view updates.
  for (const [count, size] of [[5100, 0], [320, 1000]]) {
    const incremental = size > 0;
    if (incremental) {
      await isolated(() => ModuleEngineTranslator.run('page'));
      await until('small page before expansion', async () => (await card())?.status.includes('Page translated'));
    }
    const initial = await isolated(() => fixture.texts.length);
    await read(`(() => {
      const list = document.createElement('section');
      list.id = 'oversized';
      for (let i=0; i<${count}; i++) {
        const p = document.createElement('p');
        p.textContent = 'Pregunta ' + i + ' ' + 'a'.repeat(${size});
        list.append(p);
      }
      document.body.append(list);
      list.lastChild.scrollIntoView({block:'center'});
    })()`);
    if (!incremental) await isolated(() => ModuleEngineTranslator.run('page'));
    const result = await until('large page at the end', async () => {
      const state = await card();
      return state && /scroll|too much text|too large|exceeds/i.test(state.status) && state.status;
    });
    assert.match(result,/scroll/i);
    await until('last paragraph beyond the page limit', () => read('document.getElementById("oversized").lastChild.textContent.startsWith("EN Pregunta")'));
    assert(await isolated(() => fixture.texts.length) - initial < 100, 'avoid translating thousands of distant passages');
    await read('document.getElementById("oversized").firstChild.scrollIntoView({block:"center"})');
    await until('translate on scroll', () => read('document.getElementById("oversized").firstChild.textContent.startsWith("EN Pregunta 0 ")'));
    assert(await isolated(() => ModuleEngineTranslator.run('status').follow));
    await isolated(() => ModuleEngineTranslator.run('restore'));
    assert(await read('[...document.getElementById("oversized").children].every(p=>p.textContent.startsWith("Pregunta "))'));
    assert.equal(await read('document.getElementById("a").textContent'),'Buenos días');
    await read('document.getElementById("oversized").remove(); scrollTo(0,0)');
  }
  console.log('Large pages translate near the viewport, including the last paragraph, and restore correctly.');

  await panel();
  await choose('translateFrom','ms');
  await choose('translateEngine','llm');
  assert(await inPopup('document.getElementById("translatePage").disabled && document.getElementById("translateFrom").value==="ms"'));
  await choose('translateFrom','auto');
  assert(await inPopup('!document.getElementById("translatePage").disabled'));
  await screenshot(popup,'llm-popup');
  await isolated(() => { fixture.llmStatus = 'downloadable'; });
  await b.closePage(popup);
  await drag();
  await until('download consent on drag', async () => (await card())?.status.includes('Download the browser'));
  await isolated(() => {
    chrome.dom.openOrClosedShadowRoot(document.querySelector('html > div[translate="no"]')).getElementById('action').click();
  });
  assert(await isolated(() => !fixture.llmCreated), 'synthetic clicks must not authorize a download');
  await b.pressKey('Escape', page);
  assert.equal(await card(), null);
  await panel();
  await press('translateRange');
  await until('LLM range start', async () => (await card())?.status.includes('first paragraph'));
  await clickText('a');
  await clickText('b');
  await until('download consent on range', async () => (await card())?.status.includes('Download the browser'));
  const consent = await card();
  assert(await isolated(() => !fixture.llmCreated));
  await b.clickAt(consent.x, consent.y, page);
  const llmRange = await until('LLM range', async () => (await card())?.text);
  await isolated(() => { fixture.llmStatus = 'available'; });
  assert.equal(llmRange.replace(/\s+/g,' ').trim(),'LLM Fuera. Buenos días Abrir el libro ahora. Hasta mañana Fin.');
  assert.equal((await card()).status,'Local LLM → English');
  await panel();
  assert.equal(await inPopup('document.getElementById("translateEngine").value'), 'llm');
  await press('translatePage');
  await until('LLM page', async () => (await card())?.status.includes('Page translated'));
  assert.equal(await read('document.getElementById("a").textContent'),'LLM Buenos días');
  assert(await isolated(() => fixture.prompts.includes('Abrir ⟦1⟧el libro⟦2⟧ ahora.')));
  assert.equal(await read('document.getElementById("keep").textContent'),'Privado');
  assert.equal(await read('getComputedStyle(document.getElementById("ad")).display'),'none');
  assert(!await read('Boolean(window.leaked)'));
  const llmCounts = await isolated(() => [fixture.llmCreated, fixture.prompts.length]);
  await read('document.querySelector("main").insertAdjacentHTML("beforeend","<p id=more>Buenos días</p><p id=new>Otro texto</p>")');
  await until('new LLM passage', () => read('document.getElementById("new").textContent==="LLM Otro texto"'));
  assert.equal(await read('document.getElementById("more").textContent'),'LLM Buenos días');
  assert.deepEqual(await isolated(() => [fixture.llmCreated, fixture.prompts.length]),[llmCounts[0],llmCounts[1]+1]);
  assert(await isolated(() => fixture.llmCreated === fixture.llmClosed + 1 && fixture.clonesClosed === fixture.prompts.length));
  await read('document.getElementById("more").remove(); document.getElementById("new").remove()');
  await panel();
  await setNotifications(false);
  await until('existing page card hidden', async () => !await card());
  assert.equal(await read('document.getElementById("a").textContent'),'LLM Buenos días');
  assert(await isolated(() => ModuleEngineTranslator.run('status').follow));
  assert(await inPopup('!document.getElementById("translateRestore").hidden'));
  await screenshot(popup,'notifications-off');
  await choose('translateFrom','es');
  assert(await isolated(() => fixture.llmCreated === fixture.llmClosed));
  assert.equal(await read('document.getElementById("a").textContent'),'Buenos días');
  await isolated(() => { fixture.llmStatus = 'downloadable'; });
  await press('translatePage');
  await until('silent mode still requests consent', async () => (await card())?.status.includes('Download the browser'));
  const approve = await card();
  await b.clickAt(approve.x,approve.y,page);
  await until('silent LLM page', () => isolated(() => {
    const state = ModuleEngineTranslator.run('status');
    return state.translated && !state.working;
  }));
  assert.equal(await card(),null);
  await isolated(() => { fixture.llmStatus = 'available'; });
  await panel();
  assert(!await inPopup('document.getElementById("translateNotifications").checked'));
  await press('translateRestore');
  await until('silent page restored', () => read('document.getElementById("a").textContent==="Buenos días"'));
  await b.closePage(popup);
  await isolated(() => { fixture.markup = true; });
  await drag();
  await until('LLM literal output', async () => (await card())?.text === '<b>text only</b>');
  assert.equal((await card()).children,0);
  assert.equal((await card()).status,'Local LLM · Spanish → English');
  await isolated(() => { fixture.markup = false; fixture.holdLLM = true; });
  await drag(true);
  await until('in-flight prompt', () => isolated(() => !!fixture.releaseLLM));
  await panel();
  await choose('translateEngine','browser');
  await choose('translateFrom','auto');
  assert(await inPopup('!document.querySelector("#translateFrom option[value=ms]").disabled'));
  await b.closePage(popup);
  await isolated(() => { fixture.releaseLLM(); });
  await until('cancelled prompt cleanup', () => isolated(() => fixture.llmClosed === fixture.llmCreated));
  assert.equal(await card(), null);
  console.log('Fixture local LLM passed selection, A to B, page, restore, text-only output and engine switch cancellation.');

  await isolated(() => { fixture.markup = true; });
  await drag();
  assert.equal(await until('text-only result', async () => (await card())?.text),'<b>text only</b>');
  assert.equal((await card()).children,0);
  await isolated(() => { fixture.markup = false; fixture.unavailable = true; });
  await drag(true);
  await until('unsupported pair',async () => (await card())?.status.includes('unavailable'));
  await panel();
  await press('translatePage');
  await until('silent mode still reports page errors',async () => (await card())?.status.includes('unavailable'));
  await isolated(() => { fixture.unavailable = false; fixture.hold = true; });
  await drag();
  await until('in-flight model', () => isolated(() => !!fixture.release));
  await panel();
  await press('translateEnabled');
  await until('off', () => inPopup('document.getElementById("translateControls").hidden'));
  await b.closePage(popup);
  const count = await isolated(() => {fixture.release();return fixture.texts.length;});
  await drag(true);
  assert.equal(await card(),null);
  assert.equal(await isolated(() => fixture.texts.length), count);
  await clickText('live');
  assert.equal(await read('window.clicks'),1);
  console.log('Text-only output, unavailable languages, cancellation, disabled state and ordinary clicks passed.');

  await panel();
  await press('translateEnabled');
  await until('enabled again', () => inPopup('!document.getElementById("translateFrom").disabled'));
  await choose('translateFrom','es');
  await isolated(() => {
    fixture.hold = false;
    fixture.release = null;
    fixture.holdAt = fixture.texts.length + 2;
  });
  await press('translatePage');
  await until('second result blocked', () => isolated(() => Boolean(fixture.release)));
  assert.equal(await card(),null,'silent mode hides in-progress page translation');
  assert(await read('document.getElementById("start").textContent.startsWith("EN ")'));
  await b.pressKey('Escape',page);
  await isolated(() => { fixture.release(); });
  assert.equal(await read('document.getElementById("start").textContent'),'Fuera. Buenos días');
  assert.equal(await isolated(() => ModuleEngineTranslator.run('status').follow),false);
  console.log('Hiding notices preserves the page, undo, download consent, errors, selected text and cancellation.');

  // Install only the model doubles on subsequent local documents. The
  // extension has to restore its own settings and inject its actual scripts.
  const nextPage = url + '/next/';
  const session = () => b.evaluate('chrome.storage.session.get("translatorTabs").then(x=>x.translatorTabs?.['+tab.id+'] || null)');
  const visit = async next => {
    await b.send('Page.navigate',{url:next},page);
    await until('document '+next, () => poll('location.href === '+JSON.stringify(next)+' && document.readyState === "complete"'));
  };
  await panel();
  await setNotifications(true);
  await press('translatePage');
  await until('page mode saved', async () => (await session())?.follow && (await card())?.status.includes('Page translated'));
  assert.deepEqual(await session(),{ origin:new URL(url).origin, engine:'browser', from:'es', to:'en', follow:true });
  await visit(nextPage + 'second');
  try {
    await until('same-site page translated', () => read('document.getElementById("a")?.textContent==="EN Buenos días"'));
  } catch (error) {
    console.log('Navigation state',await session(),await card(),await isolated(() => ({
      status:globalThis.ModuleEngineTranslator?.run('status'), calls:globalThis.fixture?.texts, href:location.href
    })),b.events.filter(e => e.method==='Runtime.exceptionThrown').slice(-2));
    throw error;
  }
  assert.deepEqual(await isolated(() => fixture.pairs),[['es','en']]);
  const firstBatch = await isolated(() => fixture.texts.length);
  await read('document.getElementById("a").textContent="  Buenos días "');
  await until('cached text with new spacing', () => read('document.getElementById("a").textContent==="  EN Buenos días "'));
  assert.equal(await isolated(() => fixture.texts.length), firstBatch);
  await read('history.pushState({}, "", "?view"); document.getElementById("a").textContent="Otra vista";' +
    'document.querySelector("main").insertAdjacentHTML("beforeend","<p id=extra>Nuevo párrafo</p><p translate=no>Privado</p>"); true');
  await until('dynamic view', () => read('document.getElementById("extra").textContent==="EN Nuevo párrafo"'));
  assert.equal(await read('document.getElementById("a").textContent'),'EN Otra vista');
  assert.equal(await read('document.getElementById("b").textContent'),'EN Hasta mañana');
  assert.deepEqual(await isolated(() => fixture.pairs),[['es','en']]);
  assert.equal(await isolated(() => fixture.texts.length), firstBatch + 2);
  assert(!await isolated(() => fixture.texts.some(t => t.startsWith('EN ') || t.includes('Privado'))));
  const undo = await card();
  await b.clickAt(undo.x,undo.y,page);
  await until('auto mode stopped', async () => (await session())?.follow === false);
  assert.equal(await isolated(() => fixture.closed),1);
  assert.equal(await read('document.getElementById("a").textContent'),'Otra vista');
  await visit(nextPage + 'third');
  await until('selection mode resumed', () => isolated(() => globalThis.ModuleEngineTranslator?.run('status').enabled));
  assert.equal(await read('document.getElementById("a").textContent'),'Buenos días');
  assert.deepEqual(await isolated(() => fixture.texts),[]);
  await panel();
  assert.equal(await inPopup('document.getElementById("translateFrom").value'),'es');
  await setNotifications(false);
  await press('translatePage');
  await until('automatic translation re-enabled', async () => (await session())?.follow);
  await visit(nextPage + 'silent');
  await until('silent navigation', () => read('document.getElementById("a")?.textContent==="EN Buenos días"'));
  await read('document.getElementById("a").textContent="Nueva página"');
  await until('silent dynamic update', () => read('document.getElementById("a").textContent==="EN Nueva página"'));
  assert.equal(await card(),null);
  await isolated(() => { fixture.hold = true; });
  await read('document.getElementById("b").textContent="Otra frase"');
  await until('active request on reused session', () => isolated(() => !!fixture.release));
  assert.equal(await isolated(() => fixture.pairs.length),1);
  await isolated(() => {
    ModuleEngineTranslator.run('restore');
    fixture.hold = false;
    fixture.release();
  });
  await until('cancelled session closed', () => isolated(() => fixture.closed === 1));
  assert.equal(await read('document.getElementById("b").textContent'),'Otra frase');
  assert.equal(await read('document.getElementById("a").textContent'),'Nueva página');
  await panel();
  await setNotifications(true);
  await press('translatePage');
  await until('notices restored', async () => (await card())?.status.includes('Page translated'));
  await visit(otherOrigin);
  await until('origin change clears session', async () => !await session());
  assert(!await isolated(() => Boolean(globalThis.ModuleEngineTranslator)));
  await visit(nextPage + 'return');
  await panel();
  assert(!await inPopup('document.getElementById("translateEnabled").checked'));
  const sites = () => b.evaluate('chrome.storage.local.get("translatorSites").then(x=>x.translatorSites || {})');
  assert.deepEqual(await sites(),{});
  await press('translateEnabled');
  await until('site default available', () => inPopup('!document.getElementById("translateAlways").disabled'));
  assert(!await inPopup('document.getElementById("translateAlways").checked'));
  await choose('translateFrom','es');
  await setNotifications(false);
  await press('translateAlways');
  await until('chosen site saved', async () => (await sites())[new URL(url).origin]);
  assert.deepEqual(await sites(),{ [new URL(url).origin]:{engine:'browser',from:'es',to:'en'} });
  await until('chosen site translated immediately', () => read('document.getElementById("a").textContent==="EN Buenos días"'));
  assert.equal(await card(),null);
  await visit(otherOrigin);
  assert(!await isolated(() => Boolean(globalThis.ModuleEngineTranslator)));
  await b.send('Page.navigate',{url:nextPage+'saved'},page);
  await until('saved site translated before image loads', () => poll(
    'document.readyState==="interactive" && document.getElementById("a")?.textContent==="EN Buenos días"'));
  await releaseImage();
  await until('image released', () => read('document.readyState==="complete"'));
  assert.deepEqual(await isolated(() => fixture.pairs),[['es','en']]);
  await panel();
  assert(await inPopup('document.getElementById("translateAlways").checked && !document.getElementById("translateNotifications").checked'));
  assert.equal(await inPopup('document.getElementById("translateFrom").value'),'es');
  await screenshot(popup,'saved-site');
  await press('translateRestore');
  await until('pause this tab only', async () => (await session())?.follow === false);
  await b.closePage(popup);
  await visit(nextPage + 'paused');
  await until('paused tab ready', () => isolated(() => globalThis.ModuleEngineTranslator?.run('status').enabled));
  assert.equal(await read('document.getElementById("a").textContent'),'Buenos días');
  const fresh = await b.open(nextPage + 'new-tab');
  await until('new tab uses site default', () => b.evaluate('document.getElementById("a")?.textContent==="EN Buenos días"',fresh));
  await b.closePage(fresh);
  await panel();
  await press('translateAlways');
  await until('site default removed', async () => !Object.keys(await sites()).length);
  await b.closePage(popup);
  await visit(otherOrigin);
  await visit(nextPage + 'forgotten');
  await panel();
  assert(!await inPopup('document.getElementById("translateEnabled").checked'));
  await b.closePage(popup);
  console.log('Chosen site translated on return and in a new tab. Tab pause, origin isolation and forgetting the site passed.');
  assert(!b.events.some(e=>e.method==='Runtime.exceptionThrown'), 'no uncaught exceptions');
  console.log('Progressive rollback, same-origin follow, dynamic views, Restore and origin isolation passed.');
}

(async () => {
  const root = path.resolve(__dirname,'..');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'module-translator-'));
  const extension = path.join(dir,'extension');
  const source = require('../manifest.json');
  const manifest = manifestFor(name === 'firefox' ? 'firefox' : 'chromium', source);
  if (name !== 'firefox') manifest.permissions = source.permissions;
  checkReferences(manifest,files);
  manifest.content_scripts.push({ matches:['http://127.0.0.1/translator/next/*'], js:['test-models.js'], run_at:'document_start' });
  for (const file of files) {
    const destination = path.join(extension,file);
    await fs.mkdir(path.dirname(destination),{recursive:true});
    if (file === 'manifest.json') await fs.writeFile(destination,JSON.stringify(manifest));
    else await fs.copyFile(path.join(root,file),destination);
  }
  const deny = http.createServer((req,res)=>{ res.writeHead(403,{Connection:'close'}); res.end(); });
  deny.on('connect',(req,socket)=>{ socket.on('error',()=>{}); socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); });
  deny.on('clientError',(_,socket)=>socket.destroy());
  await fs.writeFile(path.join(extension,'test-models.js'),'('+testModels.toString()+')();');
  let image;
  const fixturePage = (req,res) => {
    if (req.url === '/held.png') { image = res; return; }
    res.setHeader('Content-Type','text/html;charset=utf-8');
    res.end(req.url === '/translator/next/saved' ? html.replace('</main>','<img src="/held.png"></main>') : html);
  };
  const local = http.createServer(fixturePage), other = http.createServer(fixturePage);
  const llm = { requests:[] };
  const chat = http.createServer(async (req,res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    llm.requests.push({headers:req.headers,method:req.method,route:req.url,body});
    if (body.model === 'fixture:unavailable') return res.writeHead(404).end('private model error');
    const text = body.messages[1].content;
    if (text === 'Wait here') {
      llm.waiting = true;
      res.on('close', () => { llm.cancelled = true; });
      return;
    }
    const content = text === '早安' ? 'Good morning' : text === 'Fuera.' ? '<b>text only</b>' : 'LOCAL ' + text;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
  });
  const servers = [deny,local,other,chat];
  for (const server of servers) { server.listen(0,'127.0.0.1'); await once(server,'listening'); }
  llm.port = chat.address().port;
  let b;
  try {
    b = await (name === 'firefox' ? firefox : chromium)(extension,path.join(dir,'profile'),deny.address().port);
    console.log(name,b.version.product || b.version.browserVersion,dir);
    await verify(b,'http://127.0.0.1:'+local.address().port+'/translator',dir,
      'http://127.0.0.1:'+other.address().port+'/other', async () => {
        await until('held image request', () => image);
        image.writeHead(204).end();
      }, llm);
  } finally {
    for (const server of servers) { server.closeAllConnections(); server.close(); }
    if (b) await b.close();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
