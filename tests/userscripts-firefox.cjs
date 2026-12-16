/* Firefox native userscript permission and compatibility, safely offline. */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { firefox } = require('./browser-smoke.cjs');
const { clickManager, runCompatibility, files, scriptSource } = require('./userscripts-compatibility.cjs');
const { fixtureHandler } = require('./userscripts-network-fixtures.cjs');
const { runAssetsAndNetwork } = require('./userscripts-assets-network.cjs');
const { executionFixture, runExecution } = require('./userscripts-execution-browser.cjs');
const { pageFixture, runPage } = require('./userscripts-page-browser.cjs');
const root = path.resolve(__dirname, '..');
(async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'module-engine-userscripts-firefox-')), extension = path.join(temp, 'extension');
  await fs.mkdir(extension);
  for (const file of files) await fs.cp(path.join(root, file), path.join(extension, file), { recursive: true });
  const evidence = { browser: 'firefox', temp, started: new Date().toISOString(), checks: [], hashes: {}, deniedRequests: 0, proxyErrors: [] };
  for (const file of files) evidence.hashes[file] = createHash('sha256').update(await fs.readFile(path.join(extension, file))).digest('hex');
  const loadTest = process.argv.includes('--load-only'), disableTest = process.argv.includes('--disable-only');
  const nativeClicks = process.argv.includes('--notification-clicks-only');
  if (nativeClicks) await require('./userscripts-notifications-browser.cjs').prepare(extension, evidence);
  else if (disableTest) await require('./userscripts-disable-browser.cjs').prepare(extension, evidence);
  else if (loadTest) await require('./userscripts-load-browser.cjs').prepare(extension, evidence);
  else if (process.argv.includes('--extended-api-only')) await require('./userscripts-api-browser.cjs').install(extension, evidence);
  else if (process.argv.includes('--cancellation-only')) await require('./userscripts-cancellation-browser.cjs').install(extension, evidence);
  else if (!['--backup-only', '--navigation-only', '--network-log-only', '--layout-only', '--editor-only', '--install-only', '--matching-only', '--execution-only', '--mcp-only', '--page-only', '--scriptlets-only', '--lifecycle-only'].some(flag => process.argv.includes(flag))) await require('./userscripts-desktop-browser.cjs').installClipboardSink(extension, evidence);
  await fs.mkdir(path.join(temp, 'exports'));
  const aliasState = {};
  const { forwardMatching, runMatching } = require('./userscripts-matching-browser.cjs');
  const proxy = http.createServer((request, response) => { if (forwardMatching(request, response, aliasState, evidence)) return; evidence.deniedRequests++; response.writeHead(403); response.end('Offline test'); });
  proxy.on('connect', (_request, socket) => {
    socket.on('error', error => { if (!['ECONNRESET', 'EPIPE'].includes(error.code)) evidence.proxyErrors.push(error.message); });
    evidence.deniedRequests++; socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  proxy.on('clientError', (_error, socket) => socket.destroy());
  const fixtureState = { hits: [], aborted: 0 }, route = fixtureHandler(fixtureState);
  const secondOrigin = http.createServer((request, response) => { if (!route(request, response)) { response.writeHead(404); response.end(); } });
  await new Promise(resolve => secondOrigin.listen(0, '127.0.0.1', resolve));
  let port;
  const fixtures = http.createServer((request, response) => {
    if (loadTest && require('./page-load-browser.cjs').serve(request, response)) return;
    if (request.url === '/lifecycle/discard') {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><script>parent.removed++; frameElement.remove()</script>');
      return;
    }
    if (require('./scriptlets-browser.cjs').serve(request, response)) return;
    if (require('./network-log-browser.cjs').networkLogFixture(request, response, fixtureState)) return;
    if (pageFixture(request, response)) return;
    if (executionFixture(request, response)) return;
    if (route(request, response)) return;
    if (request.url === '/ad.js') { response.writeHead(200, { 'Content-Type': 'text/javascript' }); response.end('window.fixtureAd=true;'); return; }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end('<!doctype html><html><head><script>window.startObserved=document.documentElement.dataset.startMarker;window.pageErrors=[];addEventListener("error",e=>pageErrors.push(String(e.message)));</script></head><body><h1>Owned offline fixture</h1>' +
      '<script src="http://localhost:' + port + '/ad.js"></script>' + (request.url === '/compat/frames' ? '<iframe src="/compat/child"></iframe>' : '') + '</body></html>');
  });
  await Promise.all([new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve)), new Promise(resolve => fixtures.listen(0, '127.0.0.1', resolve))]);
  port = fixtures.address().port;
  let b, manager;
  const check = (name, result) => { assert.ok(result, name); evidence.checks.push(name); };
  const until = async (expression, target = manager) => {
    for (let i = 0; i < 160; i++) { const value = await b.evaluate(expression, target); if (value) return value; await new Promise(resolve => setTimeout(resolve, 50)); }
    throw new Error('Timed out: ' + expression);
  };
  const send = message => b.evaluate('browser.runtime.sendMessage(' + JSON.stringify(message) + ')', manager);
  const click = id => clickManager({ b, manager, until, evidence }, '#' + id);
  try {
    b = await firefox(extension, path.join(temp, 'profile'), proxy.address().port, { ruleFeedback: false, downloadDirectory: path.join(temp, 'exports'), headless: !nativeClicks,
      enableInIncognito: process.argv.includes('--extended-api-only') && !process.argv.includes('--no-private') });
    evidence.version = b.version;
    if (process.argv.includes('--extended-api-only')) evidence.installErrors = await b.consoleErrors();
    manager = await b.open('moz-extension://' + b.id + '/src/ui/manager/manager.html');
    await until('!document.getElementById("refresh").disabled');
    check('Firefox keeps userscripts optional and initially off', !(await send({ type: 'US_LIST' })).enabled);
    check('Firefox has no automatic userscript permission grant', !(await b.evaluate("browser.permissions.contains({permissions:['userScripts']})", manager)));
    await click('grantAccess');
    for (let i = 0; i < 100; i++) {
      if (await b.evaluate("browser.permissions.contains({permissions:['userScripts']})", manager)) break;
      const prompt = await b.userscriptPermissionPrompt(true);
      evidence.permissionPrompt = prompt;
      if (prompt.accepted) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await until("browser.permissions.contains({permissions:['userScripts']})");
    check('Firefox manager button grants native userscript access', (await send({ type: 'US_LIST' })).available);
    await click('userscriptsEnabled');
    await until("browser.runtime.sendMessage({type:'US_LIST'}).then(r=>r.active)");
    check('Firefox native userScripts module is active', (await send({ type: 'US_LIST' })).active);
    check('Offline ad canary configured', (await send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'localhost' })).ok);
    const browse = pathname => b.open('http://127.0.0.1:' + port + pathname);
    if (nativeClicks) {
      await require('./userscripts-notifications-browser.cjs').run({ b, manager, send, check, until, browse, scriptSource, fixtureState, evidence, port });
      check('No Firefox extension errors during notification clicks', !(await b.consoleErrors()).length);
      evidence.success = true; evidence.focus = 'notification-clicks-only'; return;
    }
    if (disableTest) {
      await require('./userscripts-disable-browser.cjs').run({ b, manager, send, check, until, browse, scriptSource, fixtureState, evidence, click });
      check('No Firefox extension errors during disable trials', !(await b.consoleErrors()).length);
      evidence.success = true; evidence.focus = 'disable-only'; return;
    }
    if (loadTest) {
      await require('./userscripts-load-browser.cjs').run({ b, manager, send, check, until, browse, scriptSource, port, evidence });
      evidence.success = true; evidence.focus = 'load-only'; return;
    }
    if (process.argv.includes('--extended-api-only')) {
      await require('./userscripts-api-browser.cjs').run({ b, manager, send, check, until, browse, scriptSource, fixtureState, temp, evidence, port });
      check('No Firefox extension console errors during API checks', !(await b.consoleErrors()).length);
      evidence.success = true; evidence.focus = 'extended-api-only'; return;
    }
    if (process.argv.includes('--cancellation-only')) {
      await require('./userscripts-cancellation-browser.cjs').run({ b, manager, send, check, until, browse, scriptSource, fixtureState, temp, evidence });
      check('No Firefox extension console errors during cancellation', !(await b.consoleErrors()).length);
      evidence.success = true; evidence.focus = 'cancellation-only'; return;
    }
    const recordConsole = async stage => { (evidence.consoleStages ||= []).push({stage, errors: await b.consoleErrors()}); };
    // The first parser script discards its own frame while the extension is
    // reading the theme and filtering settings. Leave a live sibling as a control.
    const checkPageLifecycle = async () => {
      const previous = await b.evaluate('browser.storage.local.get("appearance")', manager);
      await b.evaluate('browser.storage.local.set({appearance:{mode:"light",websites:true}})', manager);
      const target = await browse('/lifecycle/parent');
      try {
        await b.evaluate(`(() => {
          window.removed = 0;
          for (let i = 0; i < 12; i++) document.body.append(Object.assign(document.createElement('iframe'), {src:'/lifecycle/discard'}));
          document.body.append(Object.assign(document.createElement('iframe'), {id:'survivor', src:'/lifecycle/live'}));
        })()`, target);
        await until('window.removed === 12 && document.querySelectorAll("iframe").length === 1', target);
        check('All twelve short-lived frames ran and unloaded', true);
        await until(`(() => {
          const frame = document.querySelector('#survivor').contentDocument;
          return frame?.readyState === 'complete' && [...frame.querySelectorAll("style")].find(s=>s.textContent.includes("ins.adsbygoogle")) &&
            frame.documentElement.getAttribute('data-module-engine-dark') === 'off';
        })()`, target);
        check('Surviving frame receives the theme and filtering decisions and still blocks ads',
          await b.evaluate("document.querySelector('#survivor').contentWindow.fixtureAd === undefined", target));
        await recordConsole('discarded frames');
        check('No extension errors after rapid frame removal', evidence.consoleStages.at(-1).errors.length === 0);

        const tabId = await b.evaluate(`browser.tabs.query({}).then(tabs => tabs.find(tab => tab.url === 'http://127.0.0.1:${port}/lifecycle/parent').id)`, manager);
        const hasPicker = `browser.storage.session.get('elementPickerSessions').then(data => Boolean(data.elementPickerSessions?.[${tabId}]))`;
        check('Picker opens with a live session', (await send({ type:'START_PICKER', tabId })).ok && await b.evaluate(hasPicker, manager));
        await b.navigate(target, 'http://127.0.0.1:' + port + '/lifecycle/next');
        await until(hasPicker + '.then(active => !active)');
        check('Navigation revokes the picker session', true);

        // Close an embedded Rules view in the same task as two real refreshes.
        await b.evaluate(`(() => {
          const frame = document.createElement('iframe');
          frame.id = 'closingRules';
          frame.src = browser.runtime.getURL('src/ui/lists/lists.html');
          document.body.append(frame);
          return true;
        })()`, manager);
        await until(`document.getElementById('closingRules').contentDocument?.getElementById('customFilters')?.disabled === false`);
        check('Rules view starts both refreshes just before removal', await b.evaluate(`(() => {
          const frame = document.getElementById('closingRules');
          const view = frame.contentWindow;
          void view.execute({type:'GET_STATE'});
          void view.refreshFlags();
          frame.remove();
          return true;
        })()`, manager));
        check('Settings remain available after closing Rules', (await send({ type:'GET_STATE' })).ok);
      } finally {
        await b.closePage(target);
        await b.evaluate('appearance' in previous ? 'browser.storage.local.set(' + JSON.stringify(previous) + ')' : 'browser.storage.local.remove("appearance")', manager);
      }
      await recordConsole('picker and Rules');
      check('No extension errors after leaving the picker or closing Rules', evidence.consoleStages.at(-1).errors.length === 0);
    };
    if (process.argv.includes('--lifecycle-only')) {
      await checkPageLifecycle();
      check('Deny proxy has no unexpected socket errors', evidence.proxyErrors.length === 0);
      evidence.success = true; evidence.focus = 'lifecycle-only'; return;
    }
    // With browser access allowed, scriptlet filters are registered for document start.
    // The fixture's frame comes from localhost, so the ad canary is lifted meanwhile.
    const scriptlets = async () => {
      check('Ad canary lifted for the scriptlet fixture frame', (await send({ type: 'REMOVE_CUSTOM_DOMAIN', domain: 'localhost' })).ok);
      try {
        await require('./scriptlets-browser.cjs').verify({ open: url => b.open(url), evaluate: (expression, target) => b.evaluate(expression, target),
          wait: (expression, target) => until(expression, target), close: target => b.closePage(target), send, check: (condition, description) => check(description, condition),
          origin: 'http://127.0.0.1:' + port, frameOrigin: 'http://localhost:' + port, early: true, listsUrl: 'moz-extension://' + b.id + '/src/ui/lists/lists.html' });
      } finally { check('Ad canary restored after the scriptlet checks', (await send({ type: 'ADD_CUSTOM_DOMAIN', domain: 'localhost' })).ok); }
    };
    if (process.argv.includes('--scriptlets-only')) {
      await scriptlets();
      const errors = await b.consoleErrors();
      check('No uncaught Firefox errors during scriptlet checks', errors.length === 0);
      // Every uncaught script error, including the page's: an aborted script must not be one.
      // First prove the reader sees an ordinary uncaught page error.
      const canary = await b.open('http://127.0.0.1:' + port + '/scriptlets/frame');
      await b.evaluate("(setTimeout(() => { throw new Error('module-engine-page-canary'); }), true)", canary);
      let seen = false;
      for (let i = 0; i < 100 && !seen; i++) {
        seen = (await b.scriptErrors()).some(error => error.text.includes('module-engine-page-canary'));
        if (!seen) await new Promise(resolve => setTimeout(resolve, 50));
      }
      check('The Firefox error reader sees an uncaught page error', seen);
      await b.closePage(canary);
      check('No aborted script reached the Firefox console', !(await b.scriptErrors()).some(error => error.text.includes('ModuleEngine')));
      evidence.success = true; evidence.focus = 'scriptlets-only'; return;
    }
    if (process.argv.includes('--backup-only')) {
      await require('./backup-browser.cjs').runBackup({ b, manager, send, check, until, browse, scriptSource, evidence, temp, port });
      evidence.success = true; evidence.focus = 'backup-only'; return;
    }
    if (process.argv.includes('--navigation-only')) {
      await require('./navigation-browser.cjs').runNavigation({ b, manager, send, check, until, browse, scriptSource, evidence, temp });
      evidence.success = true; evidence.focus = 'navigation-only'; return;
    }
    if (process.argv.includes('--network-log-only')) {
      await require('./network-log-browser.cjs').runNetworkLog({ b, manager, send, check, until, browse, scriptSource, evidence, temp, port, fixtureState });
      evidence.success=true; evidence.focus='network-log-only'; return;
    }
    if (process.argv.includes('--layout-only')) {
      await require('./userscripts-layout-browser.cjs').runLayout({ b, manager, send, check, until, browse, scriptSource, evidence, temp, click, port, aliasState, fixtureState,
        base:'http://127.0.0.1:'+port, other:'http://127.0.0.1:'+secondOrigin.address().port });
      await scriptlets();
      await recordConsole('layout'); evidence.success=true; evidence.focus='layout-only'; return;
    }
    if (process.argv.includes('--page-only')) {
      await runPage({ b, manager, send, check, until, browse, scriptSource, evidence, temp, click });
      evidence.success = true; evidence.focus = 'page-only'; return;
    }
    if (process.argv.includes('--mcp-only')) {
      await require('./mcp-browser.cjs').runMCPTransports({ b, manager, send, check, until, browse, scriptSource, evidence, temp, fixtureState });
      check('Deny proxy has no unexpected socket errors', evidence.proxyErrors.length === 0);
      evidence.success = true; evidence.focus = 'mcp-only'; return;
    }
    if (process.argv.includes('--api-only')) {
      await runCompatibility({ b, manager, send, check, until, browse, scriptSource, temp, evidence });
      await runAssetsAndNetwork({ b, manager, send, check, until, browse, scriptSource, temp, evidence, fixtureState,
        base: 'http://127.0.0.1:' + port, other: 'http://127.0.0.1:' + secondOrigin.address().port });
      evidence.extensionErrors = await b.consoleErrors();
      check('No uncaught Firefox API errors', evidence.extensionErrors.length === 0);
      check('Deny proxy has no unexpected socket errors', evidence.proxyErrors.length === 0);
      evidence.success = true; evidence.focus = 'api-only'; return;
    }
    if (!['--editor-only', '--install-only', '--desktop-only', '--matching-only'].some(flag => process.argv.includes(flag))) {
      await runExecution({ b, manager, send, check, until, browse, scriptSource, evidence, click, temp });
      await recordConsole('execution');
      check('Deny proxy has no unexpected socket errors', evidence.proxyErrors.length === 0);
      if (process.argv.includes('--execution-only')) { evidence.success = true; evidence.focus = 'execution-only'; return; }
    }
    if (!['--editor-only', '--install-only', '--desktop-only'].some(flag => process.argv.includes(flag))) {
      await runMatching({ b, manager, send, check, until, port, aliasState, evidence });
      evidence.extensionErrors = await b.consoleErrors(); check('No uncaught Firefox matching errors', evidence.extensionErrors.length === 0);
      check('Deny proxy has no unexpected socket errors', evidence.proxyErrors.length === 0);
      if (process.argv.includes('--matching-only')) { evidence.success = true; evidence.focus = 'matching-only'; return; }
      await checkPageLifecycle();
    }
    if(!process.argv.includes('--desktop-only')&&!process.argv.includes('--install-only')) await require('./userscripts-editor-browser.cjs').runEditor({b,manager,send,check,until,browse,scriptSource,click,temp,evidence});
    await recordConsole('editor');
    if(process.argv.includes('--editor-only')) {
      evidence.extensionErrors=await b.consoleErrors();check('No uncaught Firefox editor errors',evidence.extensionErrors.length===0);
      check('Deny proxy has no unexpected socket errors',evidence.proxyErrors.length===0);
      evidence.success=true;evidence.focus='editor-only';return;
    }
    if (!process.argv.includes('--desktop-only')) await require('./userscripts-install-browser.cjs').runInstallation({ b, manager, send, check, until, browse, temp, evidence, fixtureState, base: 'http://127.0.0.1:' + port });
    await recordConsole('installation');
    if (process.argv.includes('--install-only')) {
      evidence.extensionErrors = await b.consoleErrors(); check('No uncaught Firefox installation errors', evidence.extensionErrors.length === 0);
      check('Deny proxy has no unexpected socket errors', evidence.proxyErrors.length === 0); evidence.success = true; evidence.focus = 'install-only'; return;
    }
    if(!process.argv.includes('--desktop-only')) {
      await runCompatibility({ b, manager, send, check, until, browse, scriptSource, temp, evidence });
      await recordConsole('compatibility');
      await require('./userscripts-helpers-browser.cjs').runHelpers({ b, manager, send, check, until, browse, scriptSource, evidence });
      await recordConsole('tab helpers');
      await scriptlets();
      await recordConsole('scriptlets');
    }
    if (!process.argv.includes('--skip-desktop')) await require('./userscripts-desktop-browser.cjs').runDesktop({ b, manager, send, check, until, browse, scriptSource, evidence, temp, fixtureState, click, base: 'http://127.0.0.1:' + port });
    await recordConsole('desktop and transfers');
    if(process.argv.includes('--desktop-only')) { evidence.success=true; evidence.focus='desktop-only'; return; }
    await runAssetsAndNetwork({ b, manager, send, check, until, browse, scriptSource, temp, evidence, fixtureState,
      base: 'http://127.0.0.1:' + port, other: 'http://127.0.0.1:' + secondOrigin.address().port });
    evidence.extensionErrors = await b.consoleErrors();
    check('No uncaught extension errors during Firefox compatibility checks', evidence.extensionErrors.length === 0);
    check('Deny proxy has no unexpected socket errors', evidence.proxyErrors.length === 0);
    evidence.success = true;
  } catch (error) {
    evidence.success = false; evidence.error = error.stack; process.exitCode = 1;
    if (b) {
      evidence.events = b.events; evidence.extensionErrors = await b.consoleErrors().catch(() => []);
      evidence.permissionPrompt = await b.userscriptPermissionPrompt().catch(error => ({ error: error.message }));
      if (manager) evidence.ui = await b.evaluate('document.body.innerText', manager).catch(() => null);
    }
  } finally {
    if (b) { try { await b.close(); evidence.cleanup = { browserClosed: true }; } catch (error) { evidence.success = false; evidence.cleanup = { error: error.message }; process.exitCode = 1; } }
    fixtures.closeAllConnections(); proxy.closeAllConnections(); secondOrigin.closeAllConnections();
    await new Promise(resolve => secondOrigin.close(resolve));
    await Promise.all([new Promise(resolve => fixtures.close(resolve)), new Promise(resolve => proxy.close(resolve))]);
    evidence.finished = new Date().toISOString();
    await fs.writeFile(path.join(temp, 'evidence.json'), JSON.stringify(evidence, null, 2));
    console.log(JSON.stringify({ browser: 'firefox', success: evidence.success, checks: evidence.checks.length, error: evidence.error, evidence: path.join(temp, 'evidence.json') }, null, 2));
  }
})();
