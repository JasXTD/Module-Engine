/* Real controls and local network requests, always in the disposable offline profile. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

function serve(req, res) {
  const url = new URL(req.url, 'http://fixture.invalid');
  if (!url.pathname.startsWith('/protection/') && url.pathname !== '/oauth2/v2.0/authorize') return false;
  res.setHeader('Cache-Control', 'no-store');
  if (url.pathname.endsWith('.js')) {
    res.setHeader('Content-Type', 'application/javascript');
    res.end(url.pathname.endsWith('other.js') ? 'window.otherLoaded=true' : 'window.ownLoaded=true');
  } else if (url.pathname === '/protection/form') {
    res.writeHead(204); res.end();
  } else if (url.pathname === '/protection/file') {
    res.writeHead(200, {'Content-Type':'text/csv','Content-Disposition':'attachment; filename="local.csv"'});
    res.end('test,1\n');
  } else if (url.pathname === '/protection/page') {
    const other = 'http://localhost:' + req.socket.localPort, tag = url.search;
    if (!/^\?(normal|maximum|locked|paused|restored)$/.test(tag)) throw Error('Unexpected protection fixture mode');
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy',"object-src 'none'; base-uri 'none'");
    res.end(`<!doctype html><title>Local protection checks</title>
      <style>body{font:16px system-ui}button,a{display:inline-block;padding:10px}
      #hit{position:relative;width:200px;height:60px}#hit button, #mask, #trap{position:absolute;inset:0;width:100%;height:100%;border:0}
      #mask{opacity:.01}.prompt{position:fixed;top:15%;left:5%;width:400px;min-height:150px;background:white}</style>
      <script>window.hits=[];window.rewrites=0;window.forms=0;
      document.addEventListener('copy',()=>rewrites++);
      window.addEventListener('click',e=>hits.push(e.target.id),true);
      document.addEventListener('submit',()=>forms++);</script>
      <script src="/protection/own.js${tag}"></script><script src="${other}/protection/other.js${tag}"></script>
      <main><div id="ad" class="ad-leaderboard">Ad</div>
      <section>Verify you are human. Open the Run dialog and paste the verification text. <button id="verify">Verify</button></section>
      <section>Your computer is infected. Call support immediately. <button id="support">Call now</button></section>
      <section>Critical Chrome update required. <button id="update">Download now</button></section>
      <section>Verify you are human. <button id="ordinary">Verify</button></section>
      <div id="hit"><button id="real">Read</button><div id="mask"><iframe id="trap" src="/protection/frame${tag}"></iframe></div></div>
      <form action="/protection/form${tag}" method="post"><button id="submit">Save</button></form>
      <a id="blank" target="_blank" href="/protection/next${tag}">Open help</a>
      <a id="save" download="local.csv" href="/protection/file${tag}">Save local CSV</a>
      <iframe id="outside" src="${other}/protection/embedded${tag}"></iframe>
      <video id="player" muted playsinline></video></main>
      <script>
      const canvas=document.createElement('canvas'), player=document.getElementById('player');
      player.srcObject=canvas.captureStream(5); canvas.getContext('2d').fillRect(0,0,10,10);
      window.started=player.play().then(()=>true);
      </script>`);
  } else {
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end('<!doctype html><title>Local destination</title><div id="ad" class="ad-leaderboard">Ad</div><button id="continue">Continue</button><script>window.received=0;document.onclick=()=>received++</script>');
  }
  return true;
}

async function verify({browser:b, until, check, send, origin, requests, temporary, downloadDirectory}) {
  const domain = '127.0.0.1';
  const change = async message => { const response = await send(message); if (!response.ok) throw Error(response.error); };
  const wait = (code, target) => until(b, code, target);
  const click = async (page, id) => {
    await b.front(page);
    const point = await b.evaluate(`(async()=>{
      const el=document.getElementById(${JSON.stringify(id)});
      el.scrollIntoView({block:'center',behavior:'instant'});
      await new Promise(requestAnimationFrame);
      const rect=el.getBoundingClientRect();return [rect.left+rect.width/2,rect.top+rect.height/2];
    })()`,page);
    await b.clickAt(...point,page);
  };
  const open = async mode => {
    const page = await b.open(origin + '/protection/page?' + mode);
    await wait('document.readyState==="complete" && window.ownLoaded===true',page);
    check(await b.evaluate('started.then(()=>!player.paused)',page), mode+' retains first-party scripts and local video playback');
    const external = mode !== 'locked';
    check(await b.evaluate('!!window.otherLoaded',page) === external &&
      requests.includes('/protection/other.js?'+mode) === external &&
      requests.includes('/protection/embedded?'+mode) === external,mode+' third-party scripts and frames checked at the server');
    if (mode !== 'paused') await wait('getComputedStyle(document.getElementById("ad")).display==="none"',page);
    return page;
  };
  const notice = 'document.querySelector("[data-module-engine-button-notice]")';
  const popup = b.popup;
  let page = await open('normal');
  check(await b.evaluate('!document.getElementById("trap").inert',page), 'Normal leaves iframe behavior alone');
  for (const [id,reason] of [['verify','verification'],['support','support'],['update','update']]) {
    await click(page,id);
    check(await b.evaluate(`!hits.includes("${id}") && ${notice}?.dataset.moduleEngineButtonNotice === "${reason}"`,page),
      reason+' inline button blocked before page handlers with specific feedback');
  }
  await click(page,'ordinary');
  check(await b.evaluate('hits.includes("ordinary")',page),'ordinary verification remains usable');
  for (const id of ['verify','support','update']) {
    await b.evaluate(`(()=>{const box=document.getElementById('${id}').parentNode.cloneNode(true);box.id='overlay-${id}';box.className='prompt';document.body.append(box)})()`,page);
    await wait(`getComputedStyle(document.getElementById('overlay-${id}')).display==='none'`,page);
    check(true,id+' dialog inserted after load is hidden');
  }
  await change({type:'SET_SITE_PROMPTS',domain,allowed:true});
  await wait('getComputedStyle(document.getElementById("overlay-verify")).display!=="none"',page);
  check(await b.evaluate('getComputedStyle(document.getElementById("ad")).display==="none"',page),'prompt exception releases the dialog without turning off ad hiding');
  await change({type:'SET_SITE_PROMPTS',domain,allowed:false});
  await b.closePage(page);
  for (const [scope, warn] of [['openid+profile+email',false],['openid+Mail.Read',true]]) {
    page = await b.open(origin+'/oauth2/v2.0/authorize?client_id=local&scope='+scope);
    await wait('getComputedStyle(document.getElementById("ad")).display==="none"',page);
    if (warn) await wait(notice+'?.dataset.moduleEngineButtonNotice==="consent"',page);
    check(await b.evaluate('!!'+notice,page)===warn,'permission warning decision for '+scope);
    await click(page,'continue');
    check(await b.evaluate('received===1',page),'sign-in remains interactive '+scope);
    await b.closePage(page);
  }
  await change({type:'SET_SITE_MAXIMUM',domain,enabled:true});
  await wait('!busy && currentSettings.maximumProtectionHosts.includes("127.0.0.1")',popup);
  page=await open('maximum');
  await wait('document.getElementById("trap").inert',page);
  await click(page,'real');
  check(await b.evaluate('hits.includes("real") && document.getElementById("trap").contentWindow.received===0',page),
    'transparent frame cannot steal native pointer input');
  await b.evaluate('(document.getElementById("mask").style.opacity="1",true)',page);
  await wait('!document.getElementById("trap").inert',page);
  await click(page,'real');
  check(await b.evaluate('document.getElementById("trap").contentWindow.received===1',page),'restored visible frame can receive input again');
  // Illegal receivers ensure a missing hook can never write the real system clipboard.
  const clipboard = `(async()=>{
    const event=new Event('copy',{cancelable:true,bubbles:true});
    document.dispatchEvent(event);
    if(event.defaultPrevented || rewrites || Document.prototype.execCommand.call({},'copy')!==false) return false;
    for(const win of [window,document.getElementById('trap').contentWindow]){
      for(const method of ['write','writeText']){
        const fn=win.Clipboard?.prototype[method];
        if(!fn && method==='write') continue;
        try {await fn.call({},method==='write'?[]:'local test');return false}
        catch(e){if(e.name!=='NotAllowedError'||!e.message.includes('Module Engine'))return false}
      }
    }
    return true;
  })()`;
  check(await b.evaluate(clipboard,page),'Maximum stops clipboard API and legacy copy replacements without cancelling native copy');
  await change({type:'SET_SITE_MAXIMUM',domain,enabled:false});
  // The test keeps the popup open across storage edits. Let its GET_STATE
  // settle before replacing the document and its Firefox message channel.
  await wait('!busy && !currentSettings.maximumProtectionHosts.length',popup);
  await b.front(page);
  await b.reload(popup);
  await wait('currentDomain.textContent==="127.0.0.1" && !busy && !toggleLockdown.disabled',popup);
  await click(popup,'toggleLockdown');
  await wait('!busy && toggleLockdown.checked && currentSettings.lockdownDomains.includes("127.0.0.1")',popup);
  check(await b.evaluate('toggleStrictGuard.checked && toggleStrictGuard.disabled && togglePopups.checked && toggleMaximum.checked',popup),'Lockdown shows its inherited protections');
  await b.closePage(page);
  page=await open('locked');
  check(await b.evaluate(clipboard,page),'Lockdown enables clipboard protection without an explicit Maximum entry');
  const tabs = () => b.evaluate('api.tabs.query({}).then(t=>t.length)');
  const before=await tabs();
  for(const id of ['submit','blank','save']) await click(page,id);
  check(await b.evaluate('forms===0 && hits.includes("submit") && hits.includes("blank") && hits.includes("save")',page),
    'form submission stopped and all three real activations exercised');
  await b.evaluate('(HTMLFormElement.prototype.submit.call(document.querySelector("form")),true)',page);
  await b.front(page); await b.reload(popup);
  await wait('!!currentSettings && strictStatusFor===currentSettings && !busy && toggleLockdown.checked && strictGuardScope.textContent.includes("Also blocks") && !strictGuardScope.classList.contains("warning")',popup);
  check(await b.evaluate('document.documentElement.scrollWidth<=innerWidth',popup),'Lockdown popup fits and verifies the reloaded guard');
  await b.screenshot(path.join(temporary,'lockdown.png'),popup);
  check(await tabs()===before && !requests.some(u=>/^\/protection\/(?:next|file|form)\?locked$/.test(u)) &&
    !(await fs.readdir(downloadDirectory)).some(name=>name.endsWith('.csv')), 'Lockdown prevents forms, new tabs and downloads from reaching the server');
  await b.evaluate("navigator.serviceWorker.register('/guard/worker/sw.js').then(()=>true)", page);
  await wait("navigator.serviceWorker.getRegistration('/guard/worker/').then(reg=>reg?.active?.state==='activated')",page);
  await b.closePage(page);
  page=await b.open(origin+'/guard/worker/generated');
  check(await b.evaluate('document.title==="generated" && !!navigator.serviceWorker.controller',page),
    'service worker supplied a locked page without a network sandbox');
  await b.front(page);await b.reload(popup);
  await wait('!busy && toggleLockdown.checked && strictGuardScope.textContent.includes("Limited protection")',popup);
  check(await b.evaluate('strictGuardScope.textContent.includes("Lockdown")',popup),'worker page shows limited Lockdown coverage');
  check(await b.evaluate(`(() => {
    const form=document.querySelector('form');
    return !form.dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));
  })()`,page),'isolated fallback still cancels the worker page form');
  await b.closePage(page);
  await change({type:'SET_SITE_PAUSED',domain,paused:true});
  page=await open('paused');
  check(await b.evaluate('(document.dispatchEvent(new Event("copy")),rewrites===1)',page),'pause restores page copy handlers');
  await b.closePage(page);
  await change({type:'SET_SITE_PAUSED',domain,paused:false});
  const rules=await b.open(await b.evaluate('api.runtime.getURL("src/ui/lists/lists.html#listLockdown")'));
  await wait('!busy && !!document.querySelector("#listLockdown tbody button")',rules);
  await b.evaluate('(document.querySelector("#listLockdown tbody button").id="removeEntry",true)',rules);
  await click(rules,'removeEntry');
  await wait('!busy && !settings.lockdownDomains.length',rules);
  await b.closePage(rules);
  page=await open('restored');
  await click(page,'submit');
  await wait('forms===1',page);
  check(await b.evaluate('!document.getElementById("trap").inert',page),'Rules removal restores ordinary forms and frame handling');
  await b.closePage(page);
}
module.exports={serve,verify};
