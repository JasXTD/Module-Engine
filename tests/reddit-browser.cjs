/* Native input and extension settings on locally authored Reddit-shaped DOM.
 * The disposable package aliases only /reddit-fixture on 127.0.0.1 to Reddit.
 * No Reddit URL, asset, script, DNS lookup or network connection is used. */
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

async function aliasFixture(extension) {
  const file = path.join(extension, 'src/blocking/reddit.js');
  const original = await fs.readFile(file, 'utf8');
  const needle = 'hostname = doc.location.hostname,';
  if (original.split(needle).length !== 2) throw new Error('Reddit fixture alias no longer matches the factory');
  const modified = original.replace(needle, 'hostname = doc.location.hostname === "127.0.0.1" && doc.location.pathname === "/reddit-fixture" ? "www.reddit.com" : doc.location.hostname,');
  await fs.writeFile(file, modified);
  return { file: 'src/blocking/reddit.js', purpose: 'Only the factory hostname defaults to www.reddit.com on the owned loopback /reddit-fixture route',
    originalSha256: createHash('sha256').update(original).digest('hex'), fixtureSha256: createHash('sha256').update(modified).digest('hex') };
}

async function verify({ browser, page: existing, send, state, until, check, temporary }) {
  const origin = await browser.evaluate('location.origin', existing);
  const page = await browser.open(origin + '/reddit-fixture');
  const evaluate = expression => browser.evaluate(expression, page);
  const wait = expression => until(browser, expression, page);
  const patch = async values => {
    const response = await send({ type: 'UPDATE_SETTINGS', patch: values });
    if (!response.ok) throw new Error(response.error);
  };
  const capture = async name => {
    if (!browser.send) return; // Chromium page captures; Firefox uses DOM/native input evidence.
    const image = await browser.send('Page.captureScreenshot', { format: 'png' }, page);
    await fs.writeFile(path.join(temporary, `reddit-${name}.png`), Buffer.from(image.data, 'base64'));
  };
  const start = (await state()).settings;
  const promo = '<h2>Get the best of Reddit in the app</h2><p>Editors\u2019 Choice</p><button>Get the Reddit App</button>';
  const setup = async (kind = 'fixed', extra = '') => {
    await patch({ cosmeticFiltering: false });
    await wait('![...document.querySelectorAll("style")].find(s=>s.textContent.includes("ins.adsbygoogle"))');
    await evaluate(`(() => {
      document.documentElement.removeAttribute('style'); document.body.removeAttribute('style');
      document.body.innerHTML = ${JSON.stringify('<style>html{scroll-behavior:auto}body{margin:0}main{min-height:4000px;padding:32px}#read{position:relative;z-index:0}.promotion{position:fixed;inset:0;z-index:20;background:#172023ed;color:white;padding:30vh 15vw 0}.scrim{position:fixed;inset:0;z-index:10;background:#0009}dialog::backdrop{background:#0009}</style><main id="content"><button id="read">Read comments</button><article id="comment">Ordinary Reddit comment</article><section inert id="unrelated-inert"><button>Unavailable widget</button></section><div class="ad-slot" id="reddit-ad">Local ad canary</div></main>')};
      window.reads = 0; document.getElementById('read').onclick = () => window.reads++;
      const app = document.createElement(${JSON.stringify(kind === 'dialog' ? 'dialog' : 'div')});
      app.id = 'app-promo'; app.className = 'promotion'; app.innerHTML = ${JSON.stringify(promo)};
      document.body.append(app);
      if (${JSON.stringify(kind)} === 'dialog') app.showModal();
      else app.setAttribute('role', 'dialog');
      document.documentElement.style.overflow = 'hidden'; document.body.style.overflow = 'hidden';
      document.getElementById('content').setAttribute('inert','');
      ${extra}
      scrollTo(0,0); return true;
    })()`);
  };
  const hidden = () => wait('getComputedStyle(document.getElementById("app-promo")).display === "none"');
  const clickComment = async (verifyTarget = false) => {
    await evaluate('(scrollTo(0,0), true)');
    if (verifyTarget) await wait(`(() => {
      const button = document.getElementById('read'), r = button.getBoundingClientRect();
      return scrollY === 0 && document.elementFromPoint(r.x+r.width/2, r.y+r.height/2) === button;
    })()`);
    const point = await evaluate('(() => { const r = document.getElementById("read").getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()');
    await browser.clickAt(point.x, point.y, page);
  };
  try {
    await patch({ enabled: true, cosmeticPausedDomains: [], whitelistedDomains: [], genericCosmeticFiltering: true });
    await setup('fixed');
    await clickComment();
    check(await evaluate('window.reads === 0 && getComputedStyle(document.documentElement).overflowY === "hidden" && document.getElementById("content").inert'),
      'Reddit baseline reproduces blocked clicks, an inert main area and a root scroll lock');
    await capture('before');
    await patch({ cosmeticFiltering: true }); await hidden();
    await clickComment();
    check(await evaluate('window.reads === 1 && !document.getElementById("content").inert && document.getElementById("unrelated-inert").inert'),
      'Reddit repair restores a native pointer click and main content while preserving an unrelated inert widget');
    await capture('after');
    await browser.pressKey('PageDown', page);
    await wait('scrollY > 100');
    check(true, 'Reddit repair restores scrolling from native PageDown input');
    check(await evaluate('document.getElementById("comment").textContent === "Ordinary Reddit comment" && getComputedStyle(document.getElementById("reddit-ad")).display === "none"'),
      'Reddit comments survive and the existing cosmetic ad canary remains hidden');

    for (const values of [{ cosmeticFiltering: false }, { enabled: false }, { cosmeticPausedDomains: ['127.0.0.1'] }, { whitelistedDomains: ['127.0.0.1'] }]) {
      await patch(values);
      await wait('getComputedStyle(document.getElementById("app-promo")).display !== "none"');
      check(await evaluate('document.getElementById("content").inert && getComputedStyle(document.documentElement).overflowY === "hidden"'),
        'Reddit repair reverses its changes for ' + Object.keys(values)[0]);
      await patch({ enabled: true, cosmeticFiltering: true, cosmeticPausedDomains: [], whitelistedDomains: [] }); await hidden();
    }
    await patch({ genericCosmeticFiltering: false, proceduralFiltering: false }); await hidden();
    check(true, 'Reddit repair uses the site Page hiding control independently of generic and advanced filters');
    await patch({ genericCosmeticFiltering: true, proceduralFiltering: true });

    // A different modal must retain its native inertness and its page lock.
    await evaluate(`(() => { const d = document.createElement('dialog'); d.id='login'; d.innerHTML='<h2>Log in to Reddit</h2><form><input aria-label="Username"></form>'; document.body.append(d); d.showModal(); document.body.style.overflow='hidden'; return true; })()`);
    await wait('getComputedStyle(document.body).overflowY === "hidden"');
    check(await evaluate('document.getElementById("login").matches(":modal") && getComputedStyle(document.getElementById("login")).display !== "none"'),
      'Reddit login dialog stays visible, modal and scroll-locked');
    await evaluate('(document.getElementById("login").close(), document.getElementById("login").remove(), true)');
    await wait('!document.getElementById("content").inert && getComputedStyle(document.body).overflowY !== "hidden"');

    // Newly mounted prompts are handled by the real content-script observer.
    await evaluate('(document.getElementById("app-promo").remove(), true)');
    await wait('document.body.style.overflowY !== "auto"');
    check(await evaluate('getComputedStyle(document.documentElement).overflowY !== "hidden" && !document.getElementById("content").inert'),
      'Removing the repaired prompt does not reinstall its orphaned scroll or inert lock');
    await evaluate(`(() => { const app=document.createElement('div'); app.id='app-promo'; app.className='promotion'; app.innerHTML=${JSON.stringify(promo)}; document.body.append(app); document.body.style.overflow='hidden'; return true; })()`);
    await hidden();
    check(await evaluate('getComputedStyle(document.body).overflowY !== "hidden"'), 'A dynamically inserted app prompt is hidden and unlocked');

    await setup('dialog');
    check(await evaluate('document.getElementById("app-promo").matches(":modal")'), 'Native Reddit app-modal baseline enters the browser top layer');
    await patch({ cosmeticFiltering: true }); await hidden(); await clickComment();
    check(await evaluate('!document.getElementById("app-promo").open && window.reads === 1'),
      'Native app modal is closed, releasing browser-owned inertness as well as its backdrop');
    await evaluate('(dispatchEvent(new PageTransitionEvent("pagehide", {persisted:true})), document.getElementById("app-promo").showModal(), true)');
    await wait('!document.getElementById("app-promo").open');
    check(true, 'A synthetic lifecycle event cannot stop repair when the page reopens the native app modal');
    await patch({ cosmeticFiltering: false });
    await wait('document.getElementById("app-promo").matches(":modal")');
    check(true, 'Pausing restores the app dialog in its original modal mode');

    await setup('fixed', 'const scrim=document.createElement("div"); scrim.id="scrim"; scrim.className="scrim"; scrim.setAttribute("aria-hidden","true"); app.before(scrim);');
    await patch({ cosmeticFiltering: true }); await hidden();
    await wait('getComputedStyle(document.getElementById("scrim")).display === "none"');
    check(true, 'An adjacent empty decorative fullscreen scrim is hidden with its app prompt');
    await evaluate('(document.getElementById("scrim").textContent="Ordinary reused content", true)');
    await wait('getComputedStyle(document.getElementById("scrim")).display !== "none"');
    check(true, 'A scrim reused for ordinary content is released');

    await setup('fixed', 'document.body.style.position="fixed"; document.body.style.top="-240px"; document.body.style.pointerEvents="none";');
    await patch({ cosmeticFiltering: true }); await hidden();
    check(await evaluate('getComputedStyle(document.body).position !== "fixed" && getComputedStyle(document.body).pointerEvents !== "none" && scrollY >= 240'),
      'Fixed-body locking and pointer suppression are released without losing the stored scroll offset');
    await evaluate('(document.body.style.pointerEvents="auto", document.body.style.color="rgb(1, 2, 3)", true)');
    await patch({ cosmeticFiltering: false });
    await wait('getComputedStyle(document.getElementById("app-promo")).display !== "none"');
    check(await evaluate('document.body.style.pointerEvents === "auto" && document.body.style.color === "rgb(1, 2, 3)"'),
      'Pausing preserves newer page style edits and unrelated declarations');

    await setup('fixed', 'document.documentElement.inert=true; const css=document.createElement("style"); css.textContent="body.app-locked{overflow:hidden;pointer-events:none}"; document.body.append(css); document.body.classList.add("app-locked");');
    await patch({ cosmeticFiltering: true }); await hidden();
    check(await evaluate('!document.documentElement.inert && getComputedStyle(document.body).pointerEvents !== "none"'),
      'Document-root inertness and class-based locks are released for the app prompt');
    await evaluate('(document.getElementById("app-promo").remove(), true)');
    await wait('!document.querySelector("h2") && ![...document.querySelectorAll("style")].some(s => s.textContent.includes("data-module-engine-overlay-"))');
    check(await evaluate('getComputedStyle(document.body).overflowY !== "hidden" && getComputedStyle(document.body).pointerEvents !== "none" && document.body.classList.contains("app-locked")'),
      'An orphaned class lock stays neutralized after prompt removal without deleting page classes');
    await evaluate('(document.body.classList.remove("app-locked"), true)');
    await wait('!document.body.style.overflowY && !document.body.style.pointerEvents');
    check(true, 'Removing the page lock class releases the remaining owned overrides');

    // Open shadow DOM gets its own stylesheet; page-wide CSS cannot reach it.
    await setup('fixed', 'const host=document.createElement("section"); host.id="shadow-host"; document.body.append(host); host.attachShadow({mode:"open"}).append(app); app.style.cssText="position:fixed;inset:0;z-index:20";');
    await patch({ cosmeticFiltering: true });
    await wait('getComputedStyle(document.getElementById("shadow-host").shadowRoot.querySelector("#app-promo")).display === "none"');
    await clickComment();
    check(await evaluate('window.reads === 1'), 'An app prompt in an open shadow root is hidden and main-page clicks work');
    await evaluate('(document.getElementById("shadow-host").shadowRoot.querySelector("h2").textContent="Ordinary content", true)');
    await wait('getComputedStyle(document.getElementById("shadow-host").shadowRoot.querySelector("#app-promo")).display !== "none"');
    await evaluate('(document.getElementById("shadow-host").shadowRoot.querySelector("h2").textContent="Get the best of Reddit in the app", true)');
    await wait('getComputedStyle(document.getElementById("shadow-host").shadowRoot.querySelector("#app-promo")).display === "none"');
    check(true, 'Mutations inside an existing open shadow root release and re-hide a reused app prompt');

    await setup('fixed', 'app.innerHTML="<h2>Log in to Reddit</h2><button>Continue</button>";');
    await patch({ cosmeticFiltering: true });
    await wait('[...document.querySelectorAll("style")].find(s=>s.textContent.includes("ins.adsbygoogle"))');
    check(await evaluate('getComputedStyle(document.getElementById("app-promo")).display !== "none" && document.getElementById("content").inert'),
      'An ordinary login overlay is not mistaken for the app promotion');
    await evaluate(`(document.getElementById('app-promo').remove(), document.getElementById('content').innerHTML += ${JSON.stringify('<section><h2>Get the best of Reddit in the app</h2><button>Get the Reddit App</button></section>')}, true)`);
    await patch({ cosmeticFiltering: false }); await wait('![...document.querySelectorAll("style")].find(s=>s.textContent.includes("ins.adsbygoogle"))');
    await patch({ cosmeticFiltering: true }); await wait('[...document.querySelectorAll("style")].find(s=>s.textContent.includes("ins.adsbygoogle"))');
    check(await evaluate('getComputedStyle(document.querySelector("main section:last-child")).display !== "none"'),
      'An inline discussion of the app is preserved rather than hiding the comments container');

    // Same headline in the sidebar, identical automatic and user-opened dialogs.
    const signup = '<div>Join the most real place on the internet</div><button>Get Started</button><a href="/login">I already have an account</a>';
    await setup('fixed', `
      app.remove(); document.getElementById('content').inert=false;
      document.documentElement.style.overflow = document.body.style.overflow = '';
      document.body.insertAdjacentHTML('afterbegin',
        '<header style="position:fixed;top:0;right:0;z-index:1"><button id="signup"><span>Sign Up</span></button>' +
        '<button id="signin" aria-label="Log In">Account</button></header>' +
        '<aside id="sidebar"><h2>Join the most real place on the internet</h2><button>Continue with Email</button></aside>');
      const gate = document.createElement('dialog');
      gate.innerHTML = ${JSON.stringify(signup)}; window.gate = gate;
      const host = document.createElement('section'); document.body.append(host); host.attachShadow({mode:'open'}).append(gate);
      window.openGate = () => { document.body.style.overflow='hidden'; gate.showModal(); };
      window.authClicks = [];
      document.getElementById('signup').onclick = document.getElementById('signin').onclick = event => {
        authClicks.push([event.currentTarget.id, event.isTrusted]); window.openGate();
      };
    `);
    await patch({ cosmeticFiltering: true });
    await wait('getComputedStyle(document.getElementById("reddit-ad")).display === "none"');
    await clickComment();
    await evaluate('(window.openGate(),true)');
    const closed = '!gate.open && getComputedStyle(document.body).overflowY !== "hidden"';
    await wait(closed);
    await clickComment();
    check(await evaluate('window.reads === 2 && document.querySelector("#sidebar button").getClientRects().length > 0'),
      'An automatic signup modal releases clicks while the sidebar remains visible');
    await browser.pressKey('PageDown', page); await wait('scrollY > 100');
    check(true, 'Scrolling works after the automatic signup prompt closes');
    const signupVisible = 'gate.matches(":modal") && gate.getClientRects().length > 0 && getComputedStyle(document.body).overflowY === "hidden"';
    const proveManual = async (id, description) => {
      const input = await evaluate('window.authClicks.at(-1)');
      check(input?.[0] === id && input[1], 'Native input reached the ' + id + ' control');
      try { await wait(signupVisible); } catch (error) {
        const details = await evaluate('({open:gate.open,modal:gate.matches(":modal"),display:getComputedStyle(gate).display,overflow:getComputedStyle(document.body).overflowY})');
        throw new Error('Manual ' + id + ' failed ' + JSON.stringify(details), { cause: error });
      }
      // A separate app promotion acts as a barrier to prove another scan finished.
      await patch({ notificationPromptBlocking: !start.notificationPromptBlocking });
      await evaluate(`(() => { const app=document.createElement("div"); app.id="app-promo"; app.className="promotion";
        app.innerHTML=${JSON.stringify(promo)}; document.body.append(app); return true; })()`);
      await hidden();
      check(await evaluate(signupVisible), description);
      await evaluate('(document.getElementById("app-promo").remove(), gate.close(), document.body.style.overflow="", true)');
      await wait('![...document.querySelectorAll("style")].some(s=>s.textContent.includes("data-module-engine-overlay-"))');
      await patch({ notificationPromptBlocking: start.notificationPromptBlocking });
    };
    const point = await evaluate(`(() => {
      const target = document.querySelector("#signup span"), r = target.getBoundingClientRect();
      const x = r.x + r.width/2, y = r.y + r.height/2;
      return { x, y, ready: document.elementFromPoint(x,y) === target };
    })()`);
    check(point.ready, 'The fixed Sign Up control is clickable from the scrolled page');
    await browser.clickAt(point.x, point.y, page);
    await proveManual('signup', 'A native Sign Up click reopens the same signup dialog and preserves its modal lock');
    await evaluate('(document.getElementById("signin").focus(),true)');
    await browser.pressKey('Enter', page);
    await proveManual('signin', 'Keyboard login with an accessible label keeps the same manual dialog open');
    await evaluate('(document.getElementById("signup").click(),true)');
    await wait(closed);
    check(true, 'A scripted signup click cannot exempt an automatic reopening after manual dismissal');

    // Reddit's desktop upsell can have no box of its own. Its actions are
    // light-DOM children displayed through a slot in the open shadow dialog.
    await setup('fixed', `
      app.remove(); document.getElementById('content').inert=false;
      document.documentElement.style.overflow = document.body.style.overflow = '';
      const shell = document.createElement('shreddit-app'); document.body.append(shell);
      const locks = document.createElement('style');
      locks.textContent = 'body.rpl-scroll-lock {overflow:hidden!important} .rpl-dialog {display:contents}';
      document.body.append(locks);
      window.firstScrollDone = false;
      window.addEventListener('scroll', function showOffer() {
        // setup() also scrolls back to the top after the preceding fixture.
        if (scrollY <= 0) return;
        window.removeEventListener('scroll', showOffer);
        document.addEventListener('scrollend', () => { window.firstScrollDone = true; }, {once:true});
        const offer = document.createElement('div');
        offer.id = 'desktop-dynamic-upsell-dialog'; offer.className = 'rpl-dialog';
        offer.innerHTML = ${JSON.stringify(signup)};
        offer.attachShadow({mode:'open'}).innerHTML =
          '<div role="dialog" class="dialog dialog-open" style="position:fixed;inset:0;background:#000a;z-index:20"><slot></slot></div>';
        shell.append(offer); window.offer = offer;
        document.body.classList.add('rpl-scroll-lock'); document.getElementById('content').inert = true;
      });
    `);
    await patch({ cosmeticFiltering: true });
    await wait('getComputedStyle(document.getElementById("reddit-ad")).display === "none"');
    check(await evaluate('scrollY === 0 && !window.offer'), 'The Reddit upsell only mounts after scrolling down');
    await browser.pressKey('PageDown', page);
    await wait('!!window.offer');
    const unlocked = 'getComputedStyle(offer).display === "none" && getComputedStyle(document.body).overflowY !== "hidden" && !document.getElementById("content").inert';
    await wait(unlocked);
    // The prompt can disappear before PageDown finishes moving the target.
    await wait('window.firstScrollDone');
    await evaluate(`(document.addEventListener('click', e => {window.landing = [e.target.id, e.clientY, scrollY];}, {capture:true, once:true}),true)`);
    await clickComment(true);
    const result = await evaluate('({reads:window.reads,landing:window.landing,y:scrollY,top:document.getElementById("read").getBoundingClientRect().top})');
    check(result.reads === 1, 'A slotted desktop signup prompt inserted on scroll releases clicks' +
      (result.reads === 1 ? '' : ' ' + JSON.stringify(result)));
    check(await evaluate('document.body.classList.contains("rpl-scroll-lock")'), 'Reddit keeps its original page lock class');
    await browser.pressKey('PageDown', page); await wait('scrollY > 100');
    check(true, 'A second scroll works after the desktop upsell appears');
    await patch({ cosmeticFiltering: false });
    await wait('getComputedStyle(offer).display === "contents" && getComputedStyle(document.body).overflowY === "hidden"');
    await patch({ cosmeticFiltering: true }); await wait(unlocked);
    check(true, 'Page hiding reversibly releases the desktop upsell and its scroll lock');
    await evaluate(`(offer.shadowRoot.querySelector('.dialog').classList.remove('dialog-open'),
      document.body.classList.remove('rpl-scroll-lock'), true)`);
    await wait('getComputedStyle(offer).display === "contents" && !document.body.style.overflowY');
    check(true, 'A closed upsell host is released when Reddit retires the prompt');
    await evaluate(`(() => {
      const button = document.createElement('button'); button.textContent = 'Sign Up';
      button.onclick = () => {
        offer.shadowRoot.querySelector('.dialog').classList.add('dialog-open');
        document.body.classList.add('rpl-scroll-lock');
        const app = document.createElement('div'); app.className = 'promotion'; app.id = 'app-promo';
        app.innerHTML = ${JSON.stringify(promo)}; document.body.append(app);
      };
      document.body.prepend(button); button.focus(); return true;
    })()`);
    await browser.pressKey('Enter', page); await hidden();
    check(await evaluate('getComputedStyle(offer).display === "contents" && offer.querySelector("button").getClientRects().length && getComputedStyle(document.body).overflowY === "hidden"'),
      'A deliberate signup in the same desktop dialog stays open and keeps its own scroll lock');
    await evaluate('(document.body.classList.remove("rpl-scroll-lock"), true)');

    await setup('fixed', `
      app.removeAttribute('role'); app.innerHTML=${JSON.stringify(signup)};
      app.style.cssText='inset:50% auto auto 50%;transform:translate(-50%,-50%);width:36vw;height:48vh;padding:0';
      const side=app.cloneNode(true); side.id='side-card'; side.style.left='18%'; document.body.append(side);
      const scrim=document.createElement('div'); scrim.className='scrim'; scrim.setAttribute('aria-hidden','true'); app.before(scrim);
    `);
    await patch({ cosmeticFiltering: true }); await hidden();
    await wait('getComputedStyle(document.querySelector(".scrim")).display === "none"');
    check(await evaluate('document.getElementById("side-card").getClientRects().length > 0'),
      'An off-center sidebar card with identical title and actions stays visible');
    check(await evaluate('!document.getElementById("content").inert && getComputedStyle(document.getElementById("reddit-ad")).display === "none"'),
      'A narrow centered signup card and backdrop are hidden without disabling ad hiding');
    await patch({ cosmeticPausedDomains: ['127.0.0.1'] });
    await wait('getComputedStyle(document.getElementById("app-promo")).display !== "none" && getComputedStyle(document.querySelector(".scrim")).display !== "none"');
    check(await evaluate('document.getElementById("content").inert'), 'Pausing site hiding restores the signup card, dimming and page lock');
    await patch({ cosmeticPausedDomains: [] }); await hidden();
    await evaluate(`(document.getElementById("app-promo").insertAdjacentHTML("beforeend", '<form><input autocomplete="username"></form>'), true)`);
    await wait('getComputedStyle(document.getElementById("app-promo")).display !== "none"');
    check(true, 'Reusing the hidden card for a login form releases it even when all promotional labels remain');

    await setup('fixed');
    await patch({ cosmeticFiltering: true }); await hidden();
    await evaluate(`(() => {
      const box = document.createElement("section"); box.id = "oversized";
      box.innerHTML = "<span></span>".repeat(20001) + ${JSON.stringify('<div id="late-promo" class="promotion" role="dialog">' + promo + '</div>')};
      document.body.append(box);
      return true;
    })()`);
    await wait('getComputedStyle(document.getElementById("late-promo")).display === "none"');
    check(await evaluate('getComputedStyle(document.getElementById("app-promo")).display === "none" && !document.getElementById("content").inert'),
      'A second promotion past 20,000 elements is hidden without losing the original repair');
    await evaluate('document.querySelector("#late-promo h2").textContent = "Ordinary content"');
    await wait('getComputedStyle(document.getElementById("late-promo")).display !== "none"');
    await evaluate('document.getElementById("oversized").remove(), document.querySelector("#app-promo h2").textContent = "Ordinary content"');
    await wait('getComputedStyle(document.getElementById("app-promo")).display !== "none"');
    await evaluate('document.querySelector("#app-promo h2").textContent = "Get the best of Reddit in the app"');
    await hidden();
    await clickComment();
    check(await evaluate('window.reads === 1'), 'The repaired page remains usable after shrinking without a settings toggle');

    // Native extension on a different local route has no fixture hostname alias.
    const other = await browser.open(origin + '/not-reddit');
    try {
      await browser.evaluate(`(document.body.innerHTML=${JSON.stringify('<div id="other" style="position:fixed;inset:0">' + promo + '</div>')}, true)`, other);
      await until(browser, '[...document.querySelectorAll("style")].find(s=>s.textContent.includes("ins.adsbygoogle"))', other);
      check(await browser.evaluate('getComputedStyle(document.getElementById("other")).display !== "none"', other),
        'A matching-looking popup on a non-Reddit site is left untouched');
    } finally { await browser.closePage(other); }
  } finally {
    await patch({ enabled: start.enabled, cosmeticFiltering: start.cosmeticFiltering, whitelistedDomains: start.whitelistedDomains,
      notificationPromptBlocking: start.notificationPromptBlocking,
      cosmeticPausedDomains: start.cosmeticPausedDomains, genericCosmeticFiltering: start.genericCosmeticFiltering, proceduralFiltering: start.proceduralFiltering });
    await browser.closePage(page);
  }
}
module.exports = { aliasFixture, verify };
