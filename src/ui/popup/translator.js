/* The popup handles settings and a fixed test phrase. It never receives page text. */
(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const toggle = byId('translateEnabled'), controls = byId('translateControls'), status = byId('translateStatus');
  const engine = byId('translateEngine'), note = byId('translateNote');
  const from = byId('translateFrom'), to = byId('translateTo');
  const page = byId('translatePage'), range = byId('translateRange');
  const privatePage = byId('translatePrivate'), autoScope = byId('translateAutoScope');
  const selected = byId('translateSelected'), restore = byId('translateRestore');
  const notifications = byId('translateNotifications'), notificationError = byId('translateNotificationError');
  const always = byId('translateAlways'), alwaysRow = byId('translateAlwaysRow');
  const alwaysLabel = byId('translateAlwaysLabel'), serverScope = byId('translateServerScope');
  const server = byId('translateServer'), details = byId('serverDetails'), summary = byId('serverSummary');
  const address = byId('serverAddress'), model = byId('serverModel'), serverStatus = byId('serverStatus');
  const save = byId('serverSave'), forget = byId('serverForget');
  const connector = ModuleEngineTranslationServer;
  const languages = ['ar', 'bg', 'zh', 'zh-Hant', 'hr', 'cs', 'da', 'nl', 'en', 'fi', 'fr', 'de', 'el', 'he',
    'hi', 'hu', 'id', 'it', 'ja', 'ko', 'ms', 'no', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'es', 'sv', 'th', 'tr', 'uk', 'vi'];
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  for (const code of languages) {
    const label = code === 'zh' ? 'Chinese (Simplified)' : names.of(code);
    from.add(new Option(label, code));
    to.add(new Option(label, code));
  }
  to.value = 'en';

  // This preference applies to all tabs. Reconfiguring the translator would
  // cancel a running translation and undo the current page.
  async function attachNotifications(api) {
    try {
      const saved = await api.storage.local.get('showTranslationNotifications');
      notifications.checked = saved.showTranslationNotifications !== false;
    } catch {
      notificationError.textContent = 'Could not read the notification setting. Reopen the popup to retry.';
      notificationError.hidden = false;
      return;
    }
    notifications.disabled = false;
    notifications.addEventListener('change', async () => {
      notifications.disabled = true;
      notificationError.hidden = true;
      try {
        await api.storage.local.set({ showTranslationNotifications: notifications.checked });
      } catch {
        notifications.checked = !notifications.checked;
        notificationError.textContent = 'Could not save the notification setting. Try again.';
        notificationError.hidden = false;
      } finally { notifications.disabled = false; }
    });
  }

  // This function runs in our isolated world, including on the first open,
  // before any listeners or model sessions have been installed.
  function inPage(command, options) {
    const engine = globalThis.ModuleEngineTranslator;
    if (!engine && command !== 'status') throw new Error('Page changed');
    return {
      origin: /^https?:$/.test(location.protocol) ? location.origin : null,
      translator: typeof globalThis.Translator?.create === 'function',
      llm: typeof globalThis.LanguageModel?.create === 'function',
      llmLanguages: globalThis.ModuleEngineTranslation?.llmLanguages,
      secure: isSecureContext,
      detector: typeof globalThis.LanguageDetector?.create === 'function',
      ...engine?.run(command, options)
    };
  }

  async function attach(api, tabId, privateTab) {
    if (tabId === null) {
      status.textContent = 'Open a website to translate.';
      return;
    }
    let target = { tabId, frameIds: [0] }, pending = false;
    let savedRule, savedSite = false, following = false, current, savedServer, needsConsent = false;
    function serverNotice(message, error = false) {
      serverStatus.hidden = !message;
      serverStatus.classList.toggle('error', error);
      serverStatus.textContent = message;
    }
    function showServer(config) {
      savedServer = config;
      address.value = config?.address || 'http://127.0.0.1:11434/v1';
      model.value = config?.model || '';
      details.open = !config;
      summary.textContent = config ? config.model + ' · Port ' + new URL(config.address).port : 'Set up your server';
    }
    const edited = () => address.value !== savedServer?.address || model.value !== savedServer?.model;
    const render = state => {
      current = state;
      toggle.checked = Boolean(state.enabled);
      controls.hidden = !state.enabled;
      const canConnect = state.secure && state.origin && !privateTab;
      toggle.disabled = !state.translator && !state.llm && !canConnect;
      if (toggle.disabled) {
        status.textContent = state.secure ? 'Translation is unavailable on this page.' : 'Open an HTTPS page to translate.';
        return;
      }
      engine.options[0].disabled = !state.translator;
      engine.options[1].disabled = !state.llm;
      engine.options[2].disabled = !canConnect;
      engine.value = state.engine || (state.translator ? 'browser' : state.llm ? 'llm' : 'server');
      const llm = engine.value === 'llm', external = engine.value === 'server';
      server.hidden = !external;
      forget.disabled = !savedServer;
      const needsSetup = external && (!canConnect || !savedServer || edited() || needsConsent || state.serverId !== savedServer.id);
      following = Boolean(state.follow);
      savedSite = external ? Boolean(savedRule?.engine === 'server' && savedRule.serverAuto === true &&
        savedRule.serverId === savedServer?.id) : Boolean(savedRule && savedRule.engine !== 'server');
      always.checked = savedSite;
      alwaysLabel.textContent = external ? 'Auto-translate this site with local LLM' : 'Always translate this site';
      always.setAttribute('aria-describedby', external ? 'translateServerScope translateAutoScope' : 'translateNote');
      page.setAttribute('aria-describedby', external ? 'translateServerScope' : 'translateNote');
      serverScope.hidden = privatePage.hidden = autoScope.hidden = !external;
      page.textContent = external ? (savedSite ? 'Translate in place' : 'Translate page once') : 'Translate page';
      note.textContent = external
        ? (savedSite ? 'Saved for this site only. Restore pauses this tab. ' : '') + 'Selections and A to B open in a private result tab.'
        : (savedSite ? 'Saved for future visits. Restore pauses this tab. ' : 'Translate page stays on in this tab. ') +
          (llm ? 'Local AI can make mistakes. Model downloads need confirmation.' : 'Your browser may download a language pack.');
      from.options[0].disabled = !llm && !external && !state.detector;
      from.options[0].text = llm || external ? 'Auto (model)' : state.detector ? 'Auto-detect' : 'Choose language';
      for (const option of [...from.options, ...to.options]) {
        if (option.value !== 'auto') option.disabled = llm && !state.llmLanguages?.includes(option.value);
      }
      from.value = state.from || 'auto';
      to.value = state.to || 'en';
      const invalidPair = from.selectedOptions[0].disabled || to.selectedOptions[0].disabled;
      always.disabled = !savedSite && (needsSetup || invalidPair || from.value === to.value || (state.working && !following));
      page.disabled = privatePage.disabled = range.disabled = selected.disabled = Boolean(state.working) || invalidPair || needsSetup ||
        (external && from.value === to.value);
      selected.hidden = !state.selection;
      restore.hidden = !state.translated && !state.working && !state.follow;
      restore.textContent = state.working ? 'Cancel translation' : 'Restore original';
      status.textContent = !state.enabled ? (external ? 'Use your own local LLM server' : 'On-device translation for this tab')
        : needsSetup ? 'Test and save your local server to translate.'
        : invalidPair ? (llm ? 'Choose languages supported by the local LLM.' : 'Choose a source language to begin.')
        : state.working ? 'Translation in progress'
        : state.follow ? 'Auto-translate on this site in this tab'
        : state.translated ? 'Page translated'
        : external ? (savedSite ? 'Automatic translation paused here' : 'Manual · Translate once on this page')
        : 'Drag across text to translate it.';
    };

    function lock() {
      pending = true;
      for (const el of [toggle, engine, from, to, page, privatePage, range, selected, restore, always, address, model, save, forget]) el.disabled = true;
    }
    function unlock() {
      pending = false;
      engine.disabled = from.disabled = to.disabled = restore.disabled = address.disabled = model.disabled = save.disabled = false;
    }
    async function saveConnection(remove) {
      if (pending || privateTab || !current?.origin) return;
      let reconfigure = false;
      lock();
      try {
        let config = null;
        if (!remove) {
          config = connector.settings(address.value, model.value);
          if (needsConsent) {
            if (!await api.permissions.request({ data_collection:['websiteContent'] })) {
              serverNotice('Firefox requires website content permission to send text to your app.', true);
              return;
            }
            needsConsent = false;
          }
          serverNotice('Testing with “Hola”…');
          await connector.translate(config, { from:'es', to:'en', text:'Hola' }, new AbortController());
        }
        const result = await api.runtime.sendMessage({ type:'TRANSLATOR_SERVER', tabId, origin:current.origin, server:config });
        if (!result?.ok) {
          serverNotice('Could not save server settings. Reopen the popup and try again.', true);
          return;
        }
        const changed = result.server?.id !== savedServer?.id;
        if (changed && savedRule?.engine === 'server') savedRule = undefined;
        showServer(result.server);
        serverNotice(remove ? 'Server forgotten.' : 'Server replied. Settings saved.');
        reconfigure = changed || !current.serverId;
      } catch (error) {
        serverNotice(connector.describe(error), true);
      } finally {
        unlock();
        if (!reconfigure) render(current);
      }
      if (reconfigure) await send('enable');
    }

    async function send(command, saveSite) {
      if (pending) return;
      lock();
      status.classList.remove('error');
      const options = { engine: engine.value, from: from.value, to: to.value };
      if (options.engine === 'server' && savedServer && !needsConsent) options.serverId = savedServer.id;
      if (options.engine === 'server' && saveSite === true) options.serverAuto = true;
      const remember = (origin, enabled, follow) => api.runtime.sendMessage({
        type:'TRANSLATOR_TAB', tabId, origin, enabled, follow, always:saveSite,
        resumeSite:options.serverAuto && savedSite, ...options
      }).catch(() => null);
      try {
        if (command === 'enable') {
          // Firefox resolves relative names against this nested popup URL.
          await api.scripting.executeScript({ target, files: ['/src/translator/translation.js', '/src/translator/page.js'] });
        }
        if (options.engine === 'server' && !options.serverAuto && ['page','private','selection','range'].includes(command)) {
          const once = command === 'page';
          const result = await api.runtime.sendMessage({ type:once ? 'TRANSLATOR_ONCE' : 'TRANSLATOR_READER',
            tabId, origin:current.origin, documentId:target.documentIds?.[0],
            mode:command === 'private' ? 'page' : command, ...options });
          if (result?.ok) window.close();
          else {
            render(current);
            serverNotice('Could not start translation. Check this tab and try again.', true);
          }
          return;
        }
        // The worker must see the page grant before it receives the first chunk.
        const authorizePage = command === 'page' && options.engine === 'server';
        if (authorizePage && !(await remember(current.origin, true, true))?.ok) {
          render(current);
          serverNotice('Could not enable page translation. Reopen the popup and retry.', true);
          return;
        }
        const [response] = await api.scripting.executeScript({ target, func: inPage, args: [command, options] });
        if (!response?.result) throw new Error('No translation state');
        // Never transfer a command to a replacement document in the same tab.
        if (response.documentId) target = { tabId, documentIds: [response.documentId] };
        const { enabled, origin, follow } = response.result;
        if (command === 'status' && saveSite === undefined && origin && !privateTab) {
          const local = await api.storage.local.get(['translatorSites', 'translatorServer']).catch(() => null);
          alwaysRow.hidden = !local;
          savedRule = local?.translatorSites?.[origin];
          if (typeof api.runtime.getBrowserInfo === 'function') {
            const { data_collection: consent } = await api.permissions.getAll();
            needsConsent = Array.isArray(consent) && !consent.includes('websiteContent');
          }
          showServer(local?.translatorServer);
          if (needsConsent) details.open = true;
        }
        if (origin && (saveSite !== undefined || ['enable', 'configure', 'page', 'restore', 'disable'].includes(command))) {
          if (!authorizePage && !(await remember(origin, enabled, follow))?.ok) {
            render(response.result);
            status.classList.add('error');
            status.textContent = 'Could not save the translator choice. Reopen the popup and try again.';
            return;
          }
          if (saveSite !== undefined) savedRule = saveSite ? options : undefined;
        }
        render(response.result);
        if (!server.hidden && (command === 'enable' || command === 'configure')) {
          server.scrollIntoView({ block:'nearest' });
        }
        if (['page', 'range', 'selection'].includes(command)) window.close();
      } catch {
        toggle.checked = false;
        controls.hidden = true;
        status.classList.add('error');
        status.textContent = 'Cannot access this page. Reopen the popup on a supported website.';
      } finally {
        unlock();
      }
    }

    save.addEventListener('click', () => saveConnection(false));
    forget.addEventListener('click', () => saveConnection(true));
    for (const input of [address, model]) input.addEventListener('input', () => {
      serverNotice(savedServer && edited() ? 'Your previous settings apply until you save.' : '');
      render(current);
    });
    toggle.addEventListener('change', () => {
      if (toggle.checked) void send('enable');
      else void send('disable', savedRule ? false : undefined);
    });
    always.addEventListener('change', () => {
      // A page already translated in this tab can be saved without rerunning it.
      if (always.checked) void send(following ? 'status' : 'page', true);
      else void send('restore', false);
    });
    for (const select of [engine, from, to]) select.addEventListener('change', () => send('configure'));
    page.addEventListener('click', () => send('page', savedSite ? true : undefined));
    privatePage.addEventListener('click', () => send('private'));
    range.addEventListener('click', () => send('range'));
    selected.addEventListener('click', () => send('selection'));
    restore.addEventListener('click', () => send('restore'));
    await Promise.all([send('status'), attachNotifications(api)]);
  }
  globalThis.ModuleEngineTranslatorPopup = Object.freeze({ attach });
})();
