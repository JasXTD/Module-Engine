/* Module Engine popup: render verified state and keep unsuccessful input available. */
"use strict";
const api = typeof browser !== "undefined" ? browser : chrome;
const { normalizeDomain, whitelistScope, domainMatches } = BlockAds;
const byId = id => document.getElementById(id);
const masterToggle = byId("masterToggle");
const statusText = byId("statusText");
const currentDomainEl = byId("currentDomain");
const siteWhitelistBtn = byId("siteWhitelistBtn");
// The button also holds its icons, so only its label text is replaced.
const siteWhitelistLabel = byId("siteWhitelistLabel");
const siteBadge = byId("siteBadge");
const masterState = byId("masterState");
const siteScope = byId("siteScope");
const errorPanel = byId("errorPanel");
const savedWarning = byId("savedWarning");
const retryButton = byId("retryButton");
const toggleAds = byId("toggleAds");
const toggleTrackers = byId("toggleTrackers");
const toggleThreats = byId("toggleThreats");
const threatStatusEl = byId("threatStatus");
const toggleCosmetic = byId("toggleCosmetic");
const toggleGenericCosmetic = byId("toggleGenericCosmetic");
const toggleProcedural = byId("toggleProcedural");
const toggleScriptlets = byId("toggleScriptlets");
const toggleNotificationPrompts = byId("toggleNotificationPrompts");
const toggleInstallPrompts = byId("toggleInstallPrompts");
const toggleDeceptiveButtons = byId("toggleDeceptiveButtons");
const toggleSitePrompts = byId("toggleSitePrompts");
const toggleMaximum = byId("toggleMaximum");
const togglePopups = byId("togglePopups");
const toggleStrictGuard = byId("toggleStrictGuard");
const toggleLockdown = byId("toggleLockdown");
const toggleCommunity = byId("toggleCommunity");
const communityStatusEl = byId("communityStatus");
let communityInfo = null;
const toggleFlags = byId("toggleFlags");
const flagStatusEl = byId("flagStatus");
let flagCount = null;
const popupScopeEl = byId("popupScope");
const scriptStatusEl = byId("scriptStatus");
const domainCountEl = byId("domainCount");
const tabs = [...document.querySelectorAll('[role="tab"]')];
const customBlockForm = byId("customBlockForm");
const customDomainInput = byId("customDomainInput");
const customDomainList = byId("customDomainList");
const allowForm = byId("allowForm");
const allowDomainInput = byId("allowDomainInput");
const allowDomainList = byId("allowDomainList");
let currentSettings = null;
let activeHostname = "";
let exactHostname = "";
let activeTabId = null;
let activeTabPrivate = false;
let strictStatusFor = null;
let pickerError = '';
let busy = false;
let lastError = "";
let quarantinedDomains = [];
let refreshPending = false;
let threatStatus = null;
// The lists in use, bundled or updated, from the background.
let communityStatus = null;

async function detectActiveTabDomain() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (tab?.url && /^https?:\/\//i.test(tab.url)) {
    try {
      activeHostname = normalizeDomain(tab.url);
      exactHostname = BlockAds.normalizeRequestHost(tab.url);
    } catch { activeHostname = exactHostname = ""; }
    activeTabId = tab.id;
    activeTabPrivate = tab.incognito;
  }
  currentDomainEl.textContent = activeHostname || "Browser / unsupported page";
  currentDomainEl.title = activeHostname;
}

// A slow page must never hold up the popup controls. Ask the top document
// once per settings snapshot and ignore replies after a new snapshot arrives.
async function showStrictCoverage(settings, strictScope, paused, locked) {
  if (strictStatusFor === settings) return;
  strictStatusFor = settings;
  const info = byId("strictGuardScope");
  const inherited = strictScope && strictScope !== activeHostname;
  function show(warning = "") {
    const parent = inherited && !locked ? `Turning this off changes ${strictScope} and its subdomains` : "";
    info.classList.toggle("warning", Boolean(warning));
    info.textContent = paused ? "Inactive while protection is paused"
      : [warning, parent].filter(Boolean).join(" ") || "Also blocks new tabs, windows and downloads from this page";
  }
  if (paused || !strictScope) return show();
  show(locked ? "Protection unconfirmed. Reload the page to apply Lockdown." : "Protection unconfirmed. Reload the page to apply Strict mode.");
  if (activeTabId === null) return;
  let result;
  try {
    const [frame] = await api.scripting.executeScript({
      target: { tabId: activeTabId, frameIds: [0] }, world: "ISOLATED", injectImmediately: true,
      func: () => typeof globalThis.moduleEngineStrictCoverage === "function" ? globalThis.moduleEngineStrictCoverage() : null
    });
    result = frame?.result;
    if (!result || typeof result.host !== "string" || normalizeDomain(result.host) !== activeHostname) return;
  } catch {
    // Already-open pages, restricted tabs and a navigation can leave no receiver.
    return;
  }
  if (settings !== currentSettings || typeof result.limited !== "boolean") return;
  if (Boolean(locked) !== Boolean(result.locked)) return show("Protection unconfirmed. Reload the page after changing Lockdown.");
  if (locked && result.limited) return show("Limited protection. A service worker may bypass Lockdown. Forms, frames or downloads may still work.");
  show(result.limited ? "Limited protection. A service worker may bypass the sandbox. Some tabs or downloads may still open." : "");
}

// The website theme belongs to Appearance, not protection: its switch follows
// that setting and stays usable whatever the blocker's state.
const theme = globalThis.ModuleEngineTheme;
const websiteThemeRow = byId("websiteThemeRow");
const toggleWebsiteTheme = byId("toggleWebsiteTheme");
const websiteThemeScope = byId("websiteThemeScope");
let themeReady = false, themeSaving = false, themeError = "";
function renderWebsiteTheme() {
  const value = theme.current();
  const scope = activeHostname ? whitelistScope(activeHostname, value.websiteExceptions) : "";
  websiteThemeRow.hidden = !themeReady || !value.websites;
  toggleWebsiteTheme.checked = Boolean(activeHostname) && !scope;
  toggleWebsiteTheme.disabled = !themeReady || themeSaving || !activeHostname;
  websiteThemeScope.textContent = themeError || (!activeHostname ? "Available on HTTP(S) pages"
    : scope ? `Off for ${scope} and its subdomains. Turning it on removes that exception.`
    : value.mode === "light" ? "Applies when the theme is dark" : "Turn off to keep this site's own colours");
}
toggleWebsiteTheme.addEventListener("change", async () => {
  const value = theme.current();
  if (!themeReady || !activeHostname) return;
  // On removes every exception covering this site, as Resume does for site pauses.
  const websiteExceptions = toggleWebsiteTheme.checked
    ? value.websiteExceptions.filter(domain => !domainMatches(activeHostname, domain))
    : [...value.websiteExceptions, activeHostname];
  themeSaving = true; themeError = ""; renderWebsiteTheme();
  try { await theme.save({ ...value, websiteExceptions }); }
  catch (error) { themeError = "Could not save: " + (error?.message || error); }
  themeSaving = false; renderWebsiteTheme();
});
theme.subscribe(renderWebsiteTheme);
void theme.ready.then(result => {
  themeReady = result.ok;
  if (!result.ok) themeError = "Appearance unavailable: " + result.error;
  renderWebsiteTheme();
});

function renderUI() {
  const settings = currentSettings;
  showDefaultTab();
  document.body.setAttribute("aria-busy", String(busy));
  // Tabs only change what is on screen, so they stay usable while a command runs.
  for (const element of document.querySelectorAll('input, button:not([role="tab"])')) {
    if (!element.closest('#translator')) element.disabled = busy || !settings || element.dataset.commandBusy === 'true';
  }
  renderWebsiteTheme();
  retryButton.disabled = busy;
  errorPanel.textContent = lastError;
  errorPanel.hidden = !lastError;
  byId('pickerError').textContent = pickerError;
  byId('pickerError').hidden = !pickerError;
  retryButton.hidden = !lastError;
  savedWarning.hidden = quarantinedDomains.length === 0;
  savedWarning.textContent = quarantinedDomains.length
    ? `Invalid saved entries were preserved separately and are not active: ${quarantinedDomains.join("; ")}. Add a corrected hostname below.` : "";
  statusText.classList.toggle("failed", Boolean(lastError));
  if (!settings) {
    statusText.textContent = lastError ? "Protection not verified" : "Checking protection…";
    masterState.textContent = "";
    siteBadge.hidden = true;
    byId("strictGuardRow").hidden = true;
    return;
  }
  masterToggle.checked = settings.enabled;
  masterState.textContent = settings.enabled ? "On" : "Off";
  toggleAds.checked = settings.rulesets.ads_ruleset;
  toggleTrackers.checked = settings.rulesets.trackers_ruleset;
  toggleThreats.checked = settings.rulesets.threats_ruleset && Boolean(threatStatus?.available);
  toggleThreats.disabled = busy || !settings.enabled || !threatStatus?.available;
  // A list past its expiry is unavailable only when the person asked for that;
  // otherwise it keeps blocking and shows the date it expired.
  threatStatusEl.textContent = threatStatus?.error ? "Unavailable — retry the protection check" : !threatStatus?.available
    ? "Evidence expired — update required"
    : `${threatStatus.count} exact hosts · ${Date.parse(threatStatus.expiresAt) <= Date.now() ? "expired" : "expires"} ${threatStatus.expiresAt.slice(0, 10)} UTC`;
  toggleCosmetic.checked = settings.cosmeticFiltering;
  toggleGenericCosmetic.checked = settings.genericCosmeticFiltering;
  toggleGenericCosmetic.disabled = busy || !settings.enabled || !settings.cosmeticFiltering;
  toggleProcedural.checked = settings.proceduralFiltering;
  toggleNotificationPrompts.checked = settings.notificationPromptBlocking;
  toggleInstallPrompts.checked = settings.deceptivePromptBlocking;
  toggleDeceptiveButtons.checked = settings.deceptiveButtonBlocking;
  toggleProcedural.disabled = busy || !settings.enabled || !settings.cosmeticFiltering;
  toggleScriptlets.checked = settings.scriptletFiltering;
  toggleScriptlets.disabled = busy || !settings.enabled || !settings.cosmeticFiltering;
  toggleCommunity.checked = settings.rulesets.community_ruleset;
  const updated = communityStatus?.source === "update" && communityStatus.lists.length ? communityStatus : null;
  const lists = updated?.lists || communityInfo?.lists || [];
  communityStatusEl.title = lists.map(list => list.title).join(", ");
  communityStatusEl.textContent = !updated && !communityInfo ? "Snapshot details unavailable" : !lists.length ? "No list snapshot is built"
    : `${lists[0].title}${lists.length > 1 ? " + " + (lists.length - 1) + " more" : ""} · ${(updated || communityInfo).networkRules.toLocaleString()} rules · ` +
      `${(lists[0].lastModified || "").replace(/ \d\d:\d\d.*$/, "")}${updated ? " · updated" : ""}`;
  toggleFlags.checked = settings.flagSuspects;
  flagStatusEl.classList.toggle("has-flags", Boolean(flagCount));
  flagStatusEl.textContent = !settings.flagSuspects ? "Off: ad-like servers that get through are not flagged"
    : flagCount === null ? "Flags ad-like servers that got through, for you to review"
    : flagCount ? `${flagCount} flagged for review: open Rules` : "Nothing flagged for review";
  for (const input of [toggleAds, toggleTrackers, toggleCommunity, toggleCosmetic, toggleFlags, toggleNotificationPrompts, toggleInstallPrompts, toggleDeceptiveButtons]) {
    input.disabled = busy || !settings.enabled;
  }
  const scope = activeHostname ? whitelistScope(activeHostname, settings.whitelistedDomains) : "";
  const promptScope = activeHostname ? whitelistScope(activeHostname, settings.promptAllowedDomains) : "";
  const promptsEnabled = settings.notificationPromptBlocking || settings.deceptivePromptBlocking || settings.deceptiveButtonBlocking;
  toggleSitePrompts.checked = !promptScope;
  toggleSitePrompts.disabled = busy || !settings.enabled || !activeHostname || Boolean(scope) || !promptsEnabled;
  const locked = activeHostname && whitelistScope(activeHostname, settings.lockdownDomains || []);
  toggleLockdown.checked = Boolean(locked);
  toggleLockdown.disabled = busy || !settings.enabled || !activeHostname || Boolean(scope);
  byId("lockdownScope").textContent = locked
    ? "Covers " + locked + " and subdomains. Blocks third-party scripts and frames, forms, new windows and downloads. Reload after changing."
    : "Blocks third-party scripts and frames, forms, new windows and downloads. May break videos or sign-in.";
  toggleMaximum.checked = Boolean(locked || exactHostname && settings.maximumProtectionHosts?.includes(exactHostname));
  toggleMaximum.disabled = !exactHostname || toggleSitePrompts.disabled || Boolean(promptScope) || Boolean(locked);
  byId("maximumScope").textContent = !exactHostname ? "Available on HTTP(S) pages"
    : !settings.enabled || scope ? "Inactive while protection is paused"
    : !promptsEnabled || promptScope ? "Requires prompt or button protection on this site"
    : (locked ? "Included in Lockdown." : `Deeper checks on ${exactHostname} only. Uses more CPU.`) +
      (settings.deceptiveButtonBlocking ? " Guards invisible frames and blocks page clipboard writes after reload." : "");
  // The site note below these switches asks for a reload, so they do not repeat it.
  byId('promptScope').textContent = !activeHostname ? "Available on HTTP(S) pages"
    : scope ? "Inactive while this site is paused"
    : !promptsEnabled ? "Turn on a prompt or button filter under All sites to use this"
    : promptScope ? `Prompts and buttons allowed on ${promptScope} and its subdomains`
    : "Turn off to allow prompts and buttons on a trusted site";
  // The same "covered by this domain or a parent" lookup as site pauses.
  const popupScope = locked || (activeHostname ? whitelistScope(activeHostname, settings.popupBlockedDomains) : "");
  togglePopups.checked = Boolean(popupScope);
  togglePopups.disabled = busy || !settings.enabled || !activeHostname || Boolean(locked);
  popupScopeEl.textContent = !activeHostname ? "Available on HTTP(S) pages"
    : scope ? "Inactive while this site is paused"
    : popupScope ? `On for ${popupScope} and its subdomains`
    : "Stops pop-ups, frame takeovers and scripted page changes";
  const strictScope = locked || (activeHostname ? whitelistScope(activeHostname, settings.strictGuardDomains) : "");
  byId("strictGuardRow").hidden = !popupScope;
  toggleStrictGuard.checked = Boolean(strictScope);
  toggleStrictGuard.disabled = busy || !settings.enabled || !popupScope || Boolean(scope) || Boolean(locked);
  void showStrictCoverage(settings, strictScope, !settings.enabled || Boolean(scope), locked);
  const customNetworkBlocks = BlockAdsNetwork.parse(settings.customNetworkFilters ?? "").some(rule => rule.action.type === "block");
  const anyFilters = Boolean(popupScope) || settings.cosmeticFiltering || promptsEnabled && !promptScope || settings.customBlockedDomains.length > 0 || customNetworkBlocks ||
    settings.rulesets.ads_ruleset || settings.rulesets.trackers_ruleset || settings.rulesets.community_ruleset || (settings.rulesets.threats_ruleset && threatStatus?.available);
  statusText.textContent = lastError ? "Check protection status" : busy ? "Applying changes…" :
    !settings.enabled ? "Protection paused" : scope ? "Paused on this site" :
    anyFilters ? "Filtering enabled" : "No filters enabled";
  statusText.classList.toggle("paused", !settings.enabled || Boolean(scope) || !anyFilters);
  // This site's state at a glance; hidden when the state is unverified or there is no site.
  const sitePaused = !settings.enabled || Boolean(scope);
  siteBadge.hidden = !activeHostname || Boolean(lastError);
  siteBadge.textContent = sitePaused ? "Paused" : anyFilters ? "Filtering" : "No filters";
  siteBadge.className = "badge" + (sitePaused ? " paused" : anyFilters ? " active" : "");
  siteWhitelistBtn.disabled = busy || !settings.enabled || !activeHostname;
  byId('pickElement').disabled = busy || !settings.enabled || !settings.cosmeticFiltering || !activeHostname || activeTabId === null || Boolean(scope) || Boolean(whitelistScope(activeHostname, settings.cosmeticPausedDomains));
  siteWhitelistBtn.classList.toggle("whitelisted", Boolean(scope));
  siteWhitelistLabel.textContent = scope
    ? scope.length > 40 ? "Resume site filtering" : `Resume on ${scope}`
    : "Pause on this site";
  siteWhitelistBtn.title = scope ? `Resume filtering for ${scope} and its subdomains` : "Pause filtering for this domain and its subdomains";
  siteScope.textContent = scope
    ? `Paused for ${scope} and its subdomains. Resume removes the matching exceptions for this whole scope. Reload the page after changing this setting.`
    : activeHostname ? "Only Maximum Protection excludes subdomains. Reload after changes." : "Site controls are available on supported HTTP(S) pages.";
  renderDomainList(customDomainList, settings.customBlockedDomains, "Unblock", "REMOVE_CUSTOM_DOMAIN");
  renderDomainList(allowDomainList, settings.allowedDomains, "Stop always allowing", "REMOVE_ALLOWED_DOMAIN");
  domainCountEl.textContent = (settings.customBlockedDomains.length + settings.allowedDomains.length) || "";
}

function selectTab(tab, focus = false) {
  // Each panel starts at its top; the panels share one scrolling area.
  if (tab.getAttribute("aria-selected") !== "true") document.querySelector(".scroll").scrollTop = 0;
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
    byId(item.getAttribute("aria-controls")).hidden = !selected;
  }
  if (focus) tab.focus();
}
// The popup opens on This site for a website and on All sites elsewhere, until
// a tab is chosen. It waits for the active-tab lookup, so it never shows All
// sites first and then flips to This site on a website.
let tabChosen = false, siteChecked = false;
function showDefaultTab() {
  if (siteChecked && !tabChosen) selectTab(byId(activeHostname ? "tabSite" : "tabAllSites"));
}
for (const tab of tabs) {
  tab.addEventListener("click", () => { tabChosen = true; selectTab(tab); });
  tab.addEventListener("keydown", event => {
    const index = tabs.indexOf(tab);
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    tabChosen = true;
    selectTab(tabs[(next + tabs.length) % tabs.length], true);
  });
}

function renderDomainList(list, domains, removeLabel, removeType) {
  list.replaceChildren();
  for (const domain of domains) {
    const li = document.createElement("li");
    li.className = "domain-item";
    const span = document.createElement("span");
    span.textContent = domain;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn-remove";
    button.textContent = "✕";
    button.title = `${removeLabel} ${domain}`;
    button.setAttribute("aria-label", `${removeLabel} ${domain}`);
    button.disabled = busy;
    button.addEventListener("click", () => runCommand({ type: removeType, domain }));
    li.append(span, button);
    list.appendChild(li);
  }
}

async function runCommand(message, preserveError = false) {
  if (busy) return false;
  busy = true;
  if (!preserveError) lastError = "";
  renderUI();
  let successful = false;
  try {
    const response = await api.runtime.sendMessage(message);
    if (response?.settings) currentSettings = response.settings;
    threatStatus = response?.threatStatus || null;
    if (response?.communityStatus) communityStatus = response.communityStatus;
    quarantinedDomains = response?.quarantinedDomains || [];
    if (!response?.ok) throw new Error(response?.error || "The extension did not return a verified state.");
    if (threatStatus?.error) lastError = threatStatus.error;
    successful = true;
  } catch (error) {
    lastError = error.message || String(error);
  } finally {
    busy = false;
    renderUI();
    if (refreshPending) {
      refreshPending = false;
      // Another popup may have committed while this one was waiting.
      void runCommand({ type: "GET_STATE" }, true);
    }
  }
  return successful;
}
const updateSettings = patch => runCommand({ type: "UPDATE_SETTINGS", patch });
byId('pickElement').addEventListener('click', async () => {
  if (busy || activeTabId === null) return;
  busy = true; pickerError = ''; renderUI();
  try {
    const response = await api.runtime.sendMessage({type:'START_PICKER', tabId:activeTabId});
    if (!response?.ok) throw new Error(response?.error || 'The picker did not open.');
  } catch (error) { pickerError = error.message || String(error); }
  finally { busy = false; renderUI(); if (refreshPending) { refreshPending = false; void runCommand({type:'GET_STATE'}, true); } }
});
masterToggle.addEventListener("change", () => updateSettings({ enabled: masterToggle.checked }));
toggleAds.addEventListener("change", () => updateSettings({ rulesets: { ads_ruleset: toggleAds.checked } }));
toggleTrackers.addEventListener("change", () => updateSettings({ rulesets: { trackers_ruleset: toggleTrackers.checked } }));
toggleThreats.addEventListener("change", () => updateSettings({ rulesets: { threats_ruleset: toggleThreats.checked } }));
toggleCosmetic.addEventListener("change", () => updateSettings({ cosmeticFiltering: toggleCosmetic.checked }));
toggleGenericCosmetic.addEventListener("change", () => updateSettings({ genericCosmeticFiltering: toggleGenericCosmetic.checked }));
toggleProcedural.addEventListener("change", () => updateSettings({ proceduralFiltering: toggleProcedural.checked }));
toggleScriptlets.addEventListener("change", () => updateSettings({ scriptletFiltering: toggleScriptlets.checked }));
toggleNotificationPrompts.addEventListener("change", () => updateSettings({ notificationPromptBlocking: toggleNotificationPrompts.checked }));
toggleInstallPrompts.addEventListener("change", () => updateSettings({ deceptivePromptBlocking: toggleInstallPrompts.checked }));
toggleDeceptiveButtons.addEventListener("change", () => updateSettings({ deceptiveButtonBlocking: toggleDeceptiveButtons.checked }));
toggleSitePrompts.addEventListener("change", () => {
  if (currentSettings && activeHostname) runCommand({ type: "SET_SITE_PROMPTS", domain: activeHostname, allowed: !toggleSitePrompts.checked });
});
toggleMaximum.addEventListener("change", () => {
  if (currentSettings && exactHostname) runCommand({ type: "SET_SITE_MAXIMUM", domain: exactHostname, enabled: toggleMaximum.checked });
});
toggleCommunity.addEventListener("change", () => updateSettings({ rulesets: { community_ruleset: toggleCommunity.checked } }));
toggleFlags.addEventListener("change", () => updateSettings({ flagSuspects: toggleFlags.checked }));

// Count of servers waiting for a decision; a read failure leaves the generic text.
async function refreshFlagCount() {
  try {
    const response = await api.runtime.sendMessage({ type: "GET_FLAGS" });
    if (!response?.ok) throw new Error(response?.error || "No flags returned.");
    flagCount = response.flags.filter(flag => flag.status !== "ignored").length;
  } catch (error) {
    flagCount = null;
    console.warn("[Module Engine] Could not read flags:", error);
  }
  renderUI();
}
// A read-only summary: the userscript switch lives on the Modules & scripts page.
// A read failure leaves the generic text.
async function refreshScriptStatus() {
  try {
    const [state, library] = await Promise.all([api.runtime.sendMessage({ type: "MODULES_GET" }), api.runtime.sendMessage({ type: "US_LIST" })]);
    if (!state?.ok || !library?.ok) throw new Error(state?.error || library?.error || "No script status returned.");
    const module = state.modules.find(item => item.id === "userscripts");
    const label = !module || module.enabled === null || (module.enabled && module.error) ? "Needs attention" : module.active ? "Active" : "Off";
    scriptStatusEl.textContent = `${label} · ${library.scripts.filter(script => script.enabled).length} enabled · ${library.scripts.length} saved`;
  } catch (error) {
    console.warn("[Module Engine] Could not read script status:", error);
  }
}

async function refreshScriptCommands() {
  const section = byId('scriptCommands'), list = byId('scriptCommandList'), error = byId('scriptCommandError');
  section.hidden = activeTabId === null;
  if (section.hidden) return;
  error.textContent = '';
  try {
    const response = await api.runtime.sendMessage({ type: 'US_MENU_LIST', tabId: activeTabId });
    if (!response?.ok) throw new Error(response?.error || 'Script commands unavailable.');
    list.replaceChildren();
    section.hidden = !response.active;
    if (section.hidden) return;
    for (const command of response.commands) {
      const button = document.createElement('button'), label = document.createElement('span'), script = document.createElement('small');
      button.type = 'button'; button.title = command.title || ''; button.accessKey = command.accessKey || '';
      label.textContent = command.caption;
      if (command.icon) { const icon = document.createElement('img'); icon.src = command.icon; icon.alt = ''; icon.width = 16; icon.height = 16; label.prepend(icon); }
      script.textContent = command.scriptName + (command.members?.length > 1 ? ' · ' + command.members.length + ' frames' : command.frameId ? ' · frame ' + command.frameId : command.clickedFrame ? ' · top frame' : '');
      button.append(label, script);
      const run = async event => {
        if (!event.isTrusted || button.disabled) return;
        if (event.type === 'keydown') {
          if (event.repeat || !['Enter', ' '].includes(event.key)) return;
          event.preventDefault();
        }
        button.disabled = true; button.dataset.commandBusy = 'true'; error.textContent = '';
        try {
          const result = await api.runtime.sendMessage(command.manual
            ? { type: 'US_RUN_ONCE', tabId: activeTabId, ...command.manual }
            : { type: 'US_MENU_RUN', tabId: activeTabId,
            connectionId: command.connectionId, menuId: command.id,
            members: command.members,
            event: { key: event.key || (event.detail === 0 ? command.accessKey : ''), altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey } });
          if (!result?.ok) throw new Error(result?.error || 'Script command unavailable.');
          if (command.manual) {
            button.remove();
            error.textContent = 'Started ' + command.scriptName + ' on this page.';
          } else if (result.autoClose) window.close();
        } catch (failure) { error.textContent = failure.message; }
        finally { button.dataset.commandBusy = 'false'; button.disabled = busy || !currentSettings; }
      };
      button.addEventListener('click', run);
      button.addEventListener('keydown', run);
      list.append(button);
    }
    if (!response.commands.length) error.textContent = 'No script commands on this page.';
  } catch (failure) { list.replaceChildren(); error.textContent = failure.message; }
}
byId('refreshScriptCommands').addEventListener('click', refreshScriptCommands);
togglePopups.addEventListener("change", () => {
  if (!currentSettings || !activeHostname) return;
  runCommand({ type: "SET_SITE_POPUPS", domain: activeHostname, blocked: togglePopups.checked });
});
toggleStrictGuard.addEventListener("change", () => {
  if (!currentSettings || !activeHostname) return;
  runCommand({ type: "SET_SITE_STRICT", domain: activeHostname, enabled: toggleStrictGuard.checked });
});
toggleLockdown.addEventListener("change", () => {
  if (currentSettings && activeHostname) runCommand({ type: "SET_SITE_LOCKDOWN", domain: activeHostname, enabled: toggleLockdown.checked });
});
siteWhitelistBtn.addEventListener("click", () => {
  if (!currentSettings || !activeHostname) return;
  runCommand({
    type: "SET_SITE_PAUSED", domain: activeHostname,
    paused: !whitelistScope(activeHostname, currentSettings.whitelistedDomains)
  });
});
customBlockForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (await runCommand({ type: "ADD_CUSTOM_DOMAIN", domain: customDomainInput.value })) {
    customDomainInput.value = "";
  }
});
allowForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (await runCommand({ type: "ADD_ALLOWED_DOMAIN", domain: allowDomainInput.value })) {
    allowDomainInput.value = "";
  }
});
retryButton.addEventListener("click", () => runCommand({ type: "GET_STATE" }));
api.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !["enabled", "rulesets", "cosmeticFiltering", "genericCosmeticFiltering", "proceduralFiltering", "scriptletFiltering", "cosmeticPausedDomains", "customCosmeticFilters", "customNetworkFilters", "flagSuspects", "whitelistedDomains", "customBlockedDomains", "popupBlockedDomains", "strictGuardDomains", "lockdownDomains", "allowedDomains", "threatStatus", "communityStatus", "notificationPromptBlocking", "deceptivePromptBlocking", "deceptiveButtonBlocking", "promptAllowedDomains", "maximumProtectionHosts"].some(key => key in changes)) return;
  if (busy) refreshPending = true;
  else void runCommand({ type: "GET_STATE" }, true);
});
(async () => {
  renderUI();
  try { await detectActiveTabDomain(); }
  catch { currentDomainEl.textContent = "Current page unavailable"; }
  // One tab-scoped lookup per toolbar invocation. Never poll rule history
  // on settings refreshes or while the Log is open.
  if (activeTabId !== null && activeTabPrivate === false && !api.runtime.getBrowserInfo &&
      api.declarativeNetRequest?.getMatchedRules && !api.declarativeNetRequest.onRuleMatchedDebug) {
    void api.runtime.sendMessage({ type: "LOG_TAB_RULES", tabId: activeTabId })
      .catch(() => { byId("logLink").title = "Log · Could not check this tab’s rules"; });
  }
  siteChecked = true;
  showDefaultTab();
  void ModuleEngineTranslatorPopup.attach(api, activeTabId, activeTabPrivate);
  try { communityInfo = await (await fetch(api.runtime.getURL("rules/community-info.json"))).json(); }
  catch { communityInfo = null; }
  await runCommand({ type: "GET_STATE" });
  await Promise.all([refreshFlagCount(), refreshScriptStatus(), refreshScriptCommands()]);
})();
