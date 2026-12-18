/* Module Engine lists page: view and edit the person's own domain lists in tables.
 * Every change goes through the background's verified settings update; values
 * are only ever set as text. */
"use strict";
const api = typeof browser !== "undefined" ? browser : chrome;
const byId = id => document.getElementById(id);
// Removal is exact here: one row removes one entry, never a covering parent.
const LISTS = {
  lockdownDomains: { add: domain => ({ type: "SET_SITE_LOCKDOWN", domain, enabled: true }), remove: domain => ({ type: "REMOVE_LOCKDOWN_SITE", domain }), removeLabel: "Remove" },
  maximumProtectionHosts: { add: domain => ({ type: "SET_SITE_MAXIMUM", domain, enabled: true }), remove: domain => ({ type: "SET_SITE_MAXIMUM", domain, enabled: false }), removeLabel: "Remove" },
  promptAllowedDomains: { add: domain => ({ type: "SET_SITE_PROMPTS", domain, allowed: true }), remove: domain => ({ type: "REMOVE_PROMPT_SITE", domain }), removeLabel: "Protect" },
  cosmeticPausedDomains: { add: domain => ({ type: "SET_SITE_COSMETICS", domain, paused: true }), remove: domain => ({ type: "REMOVE_COSMETIC_SITE", domain }), removeLabel: "Enable hiding" },
  allowedDomains: { add: domain => ({ type: "ADD_ALLOWED_DOMAIN", domain }), remove: domain => ({ type: "REMOVE_ALLOWED_DOMAIN", domain }), removeLabel: "Remove" },
  customBlockedDomains: { add: domain => ({ type: "ADD_CUSTOM_DOMAIN", domain }), remove: domain => ({ type: "REMOVE_CUSTOM_DOMAIN", domain }), removeLabel: "Unblock" },
  whitelistedDomains: { add: domain => ({ type: "SET_SITE_PAUSED", domain, paused: true }), remove: domain => ({ type: "REMOVE_PAUSED_SITE", domain }), removeLabel: "Resume" },
  popupBlockedDomains: { add: domain => ({ type: "SET_SITE_POPUPS", domain, blocked: true }), remove: domain => ({ type: "REMOVE_POPUP_SITE", domain }), removeLabel: "Remove" },
  strictGuardDomains: { add: domain => ({ type: "SET_SITE_STRICT", domain, enabled: true }), remove: domain => ({ type: "REMOVE_STRICT_SITE", domain }), removeLabel: "Remove" }
};
let settings = null;
let siteHosts = [];
let siteHostsError = "";
let flags = [];
let reasonText = {};
let busy = false;
let filterDraftDirty = false;
let filterDraftBase = "";
let networkDraftDirty = false;
let networkDraftBase = "";
let networkDraftValid = true;
let threatEvidence = null;
let threatEvidenceError = '';
// Which list the evidence on screen came from: 'bundled', or 'update:<review date>'.
let threatEvidenceKey = '';
let threatExpiryTimer = null;
let threatStatus = null;
let protectionVerified = false;
let checkingThreats = false;
let communityStatus = null;
let checkingLists = false;
// How scriptlet filters start ("early", "late" or "off"), from the background,
// and whether the optional userscript permission is granted.
let scriptletStatus = null;
let userScriptsGranted = null;
const isFirefox = /Firefox\//.test(navigator.userAgent);

async function checkUserScriptAccess() {
  try { userScriptsGranted = await api.permissions.contains({ permissions: ["userScripts"] }); } catch { userScriptsGranted = false; }
  render();
}
// Your own scriptlet rules can start before a page's scripts with userscript
// access; the lists' rules always start as each page loads.
function renderScriptlets() {
  const status = scriptletStatus, own = status?.own ?? 0, listed = Math.max(0, (status?.rules ?? 0) - own);
  const yours = `Your ${own.toLocaleString()} scriptlet ${own === 1 ? "rule starts" : "rules start"}`;
  const lists = listed ? ` The lists' ${listed.toLocaleString()} scriptlet ${listed === 1 ? "rule starts" : "rules start"} as each page loads.` : "";
  let text, access = false, details = false;
  if (!settings || !status) text = "Reading scriptlet status…";
  else if (!settings.enabled || !settings.cosmeticFiltering) text = "Scriptlet filters are paused with page hiding.";
  else if (!settings.scriptletFiltering) text = "Off: no scriptlet filter runs.";
  else if (status.mode === "off") text = "No scriptlet filters are in use. Add one to your custom hiding rules below.";
  else if (!own) text = `${lists.trim()} Your own scriptlet rules, from your custom hiding rules below, can start before a page's scripts.`;
  else if (status.mode === "early") text = `${yours} before each page's own scripts.${lists}`;
  else {
    text = `${yours} as each page loads, which can be after the page's first scripts. `;
    if (!userScriptsGranted) { text += "Allow userscript access so they start first."; access = true; }
    else if (isFirefox) text += "This version of Firefox cannot start them first.";
    else { text += "To start them first, turn on Allow User Scripts in this extension's details, then come back to this page."; details = true; }
    if (status.error) text += ` The browser refused the early start: ${status.error}`;
    text += lists;
  }
  byId("scriptletStatus").textContent = text;
  byId("scriptletAccess").hidden = !access;
  byId("scriptletDetails").hidden = !details;
  byId("scriptletActions").hidden = !access && !details;
  byId("scriptletAccess").disabled = byId("scriptletDetails").disabled = busy;
}

// The EasyList snapshots in use, bundled or updated, and the last check.
function renderFilterLists() {
  const status=communityStatus, updates=status?.updates;
  byId('communityListUpdates').checked=Boolean(settings?.communityListUpdates);
  byId('communityListUpdates').disabled=busy || !settings;
  byId('checkFilterLists').disabled=busy || checkingLists || !status?.lists.length || !updates?.configured;
  if (!status) { byId('filterListsStatus').textContent='Reading list details…'; byId('filterListsCheck').textContent=''; return; }
  // uBlock identifies each snapshot by its commit date.
  const names=status.lists.map(list => !list.version
    ? `${list.title} of ${(list.lastModified || '').replace(/ \d\d:\d\d.*$/, '') || 'this version'}`
    : `${list.title} ${list.version || ''}`.trim());
  const lists=names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
  byId('filterListsStatus').textContent=!status.lists.length ? `List details are unavailable. ${updates.notice}`.trim()
    : `${lists} · ${(status.networkRules ?? 0).toLocaleString()} network rules · ${status.source === 'update'
      ? `updated: ${status.changed.disabled.toLocaleString()} bundled rules switched off, ${status.changed.added.toLocaleString()} added` +
        (status.changed.ads ? ` · Ads layer updated to ${status.changed.ads.toLocaleString()} rules` : '')
      : 'bundled with this version'}.`;
  const when=updates.checkedAt ? new Date(updates.checkedAt).toLocaleString() : '';
  const last=checkingLists ? 'Checking now…' : !updates.checkedAt ? 'Not checked yet.'
    : updates.result === 'error' ? `The last check, ${when}, failed: ${updates.error}`
    : updates.result === 'installed' ? `The last check, ${when}, installed newer lists.`
    : `The last check on ${when} returned no newer signed revision.`;
  const off=!updates.enabled ? ' Automatic updates are off.' : !settings?.enabled || !(settings.rulesets.community_ruleset || settings.rulesets.ads_ruleset) ? ' Automatic checks need protection and either Ads or Community lists on at launch.' : '';
  byId('filterListsCheck').textContent=`${last}${off}${updates.freshness ? ' '+updates.freshness : ''}${updates.notice && status.lists.length ? ' '+updates.notice : ''}`;
}

// Automatic updates: where they come from, the last check and the Check button.
function renderThreatUpdates() {
  const updates=threatStatus?.updates, text=byId('threatUpdateStatus');
  byId('threatUpdateTools').hidden=!updates?.configured;
  byId('checkThreatUpdate').disabled=busy || checkingThreats;
  if (!updates) { text.textContent=''; return; }
  if (!updates.configured) {
    text.textContent=updates.error || 'This version has no update address, so it uses the list bundled with it.';
    return;
  }
  const when=updates.checkedAt ? new Date(updates.checkedAt).toLocaleString() : '';
  const last=checkingThreats ? 'Checking now…' : !updates.checkedAt ? 'Not checked yet.'
    : updates.result === 'error' ? `The last check, ${when}, failed: ${updates.error}`
    : updates.result === 'installed' ? `The last check, ${when}, installed a newer list.`
    : `The last check on ${when} returned no newer signed revision.`;
  const stale = Date.parse(threatStatus.expiresAt) <= Date.now() ? ' The signed threat review has expired.' : '';
  text.textContent=`Signed updates from ${updates.host}, checked on browser launch or extension reload while Reported Threats is on. ${last}${stale}${updates.notice ? ' '+updates.notice : ''}`;
}

function renderThreatEvidence(filter) {
  const section=byId('threatEvidence'), body=section.querySelector('tbody');
  body.replaceChildren();
  renderThreatUpdates();
  byId('retireExpiredThreats').checked=Boolean(settings?.retireExpiredThreats);
  byId('retireExpiredThreats').disabled=busy || !settings;
  const status=byId('threatEvidenceStatus');
  if (!threatEvidence) {
    status.textContent=threatEvidenceError || 'Reading bundled evidence…';
    section.querySelector('details').hidden=true;
    return;
  }
  section.querySelector('details').hidden=false;
  const {catalog,policy}=threatEvidence;
  section.querySelector('.count').textContent=`(${catalog.domains.length})`;
  const expired=Date.parse(policy.expiresAt) <= Date.now();
  // Expired evidence stops the layer only when the person asked for that.
  if (expired && settings?.retireExpiredThreats) status.textContent=protectionVerified && threatStatus && !threatStatus.available
    ? 'Evidence expired. Reported-threat filtering is inactive.'
    : 'Evidence expired. The reported-threat layer is retired at the next protection check.';
  // An update can share the bundled list's expiry, so match the review date too.
  else if (!protectionVerified || !threatStatus || threatStatus.error || threatStatus.expiresAt !== policy.expiresAt ||
      threatStatus.reviewedAt !== policy.reviewedAt) status.textContent='Protection status is unavailable or not verified. Evidence remains visible for review.';
  else if (!settings.rulesets.threats_ruleset) status.textContent='Reported Threats is off. Turn it on in the popup to block these hosts; the evidence stays visible for review.';
  else if (!settings.enabled || !threatStatus.available) status.textContent='Reported-threat filtering is inactive. Evidence remains visible for review.';
  else status.textContent=expired
    ? 'Evidence expired. The reported-threat rules stay in use until a newer list replaces them; individual site pauses still apply.'
    : 'Reported-threat rules are enabled; individual site pauses still apply.';
  byId('threatEvidenceDates').textContent=`Reviewed ${catalog.reviewedOn} · ${expired ? 'expired' : 'expires'} ${policy.expiresAt.replace('T',' ').replace('Z',' UTC')} · ${threatEvidence.source === 'update' ? 'signed update' : 'bundled with this version'}. Observation dates retain the precision of the reports.`;
  const sources=new Map(catalog.sources.map(source=>[source.id,source]));
  const shown=catalog.domains.filter(item=>matches([item.host,item.host.replaceAll('.','[.]'),item.observedOn,item.role,item.section,sources.get(item.sourceId).publisher],filter));
  for (const item of shown) {
    const row=document.createElement('tr'), source=sources.get(item.sourceId);
    addCell(row,item.host.replaceAll('.','[.]'));
    addCell(row,item.observedOn); addCell(row,item.role);
    const cell=addCell(row,''), link=document.createElement('a');
    link.textContent=source.publisher; link.href=source.url; link.target='_blank'; link.rel='noopener noreferrer';
    cell.append(link,document.createTextNode(' · '+source.publishedOn));
    addCell(row,item.section); body.append(row);
  }
  section.querySelector('.empty').hidden=shown.length > 0;
}

// Evidence for the list in use: the bundled files, or the installed signed update
// the background chose. Either is checked here again before it is shown.
async function loadThreatEvidence() {
  const key=threatStatus?.source === 'update' ? 'update:'+threatStatus.reviewedAt : 'bundled';
  if (key === threatEvidenceKey) return;
  threatEvidenceKey=key;
  let evidence=null, error='';
  try {
    let files;
    if (key === 'bundled') {
      files=await Promise.all(['threat-evidence.json','threats.json','threat-policy.json'].map(async file=>{
        const response=await fetch(api.runtime.getURL('rules/'+file));
        if (!response.ok) throw new Error(`Could not read ${file}.`);
        return new Uint8Array(await response.arrayBuffer());
      }));
    } else {
      const saved=(await api.storage.local.get('threatUpdate')).threatUpdate;
      if (!saved) throw new Error('The installed update could not be read.');
      files=[saved.evidence,saved.rules,saved.policy].map(text=>new TextEncoder().encode(text));
    }
    evidence={...(await BlockAdsEvidence.verify(...files)),source:key === 'bundled' ? 'bundled' : 'update'};
  } catch (problem) { error='Evidence details unavailable: '+problem.message; }
  // Another list may have been chosen while this one loaded.
  if (key !== threatEvidenceKey) return;
  threatEvidence=evidence; threatEvidenceError=error;
  render();
  // Refresh the display at the evidence deadline, even while this page is idle.
  clearTimeout(threatExpiryTimer);
  const expiry=Date.parse(evidence?.policy.expiresAt);
  if (Number.isFinite(expiry) && expiry > Date.now()) {
    const refreshExpiry=()=>{
      const delay=expiry-Date.now();
      if (delay <= 0) { render(); void run({type:'GET_STATE'}); }
      else threatExpiryTimer=setTimeout(refreshExpiry,Math.min(delay,2147483647));
    };
    refreshExpiry();
  }
}

function validateNetworkDraft() {
  try {
    const rules = BlockAdsNetwork.parse(byId("networkFilters").value);
    const blocks = rules.filter(rule => rule.action.type === "block").length;
    byId("networkStatus").textContent = `Unsaved draft: ${blocks} block rules and ${rules.length - blocks} request exceptions. Save to apply to future requests.`;
    networkDraftValid = true;
  } catch (error) {
    byId("networkStatus").textContent = error.message;
    networkDraftValid = false;
  }
  byId("networkStatus").classList.toggle("filter-error", !networkDraftValid);
}

function showNotice(text, isError = false) {
  const notice = byId("notice");
  notice.textContent = text;
  notice.classList.toggle("error", isError);
  notice.hidden = !text;
}

const covers = domain => /^[0-9.]+$/.test(domain) || !domain.includes(".") ? "This host only" : "Includes subdomains";
const matches = (values, filter) => !filter || values.some(value => String(value).toLowerCase().includes(filter));

// The label names the column when narrow screens stack a table's cells.
function addCell(row, text, label) {
  const cell = document.createElement("td");
  cell.textContent = text;
  if (label) cell.dataset.label = label;
  row.append(cell);
  return cell;
}

// Hostnames may wrap after a dot, never in the middle of a label.
function hostText(parent, host) {
  host.split(/(?<=\.)/).forEach((part, index) => {
    if (index) parent.append(document.createElement("wbr"));
    parent.append(part);
  });
  return parent;
}

// One value per line: a server's reasons, or the sites it was seen on.
function linesCell(row, values, label, hosts = false) {
  const cell = addCell(row, "", label);
  cell.className = "lines";
  for (const value of values) {
    const line = document.createElement("span");
    if (hosts) hostText(line, value); else line.textContent = value;
    cell.append(line);
  }
  return cell;
}

// Recent sightings read as "5 min ago"; the cell's tooltip keeps the exact time.
function ago(time) {
  const minutes = Math.round((Date.now() - time) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : new Date(time).toLocaleDateString();
}

// An empty table says whether the list is empty or the filter matches nothing in it.
function setEmpty(section, shown, total, filter, noMatch) {
  const empty = section.querySelector(".empty");
  empty.dataset.default ??= empty.textContent;
  empty.textContent = filter && total ? noMatch : empty.dataset.default;
  empty.hidden = shown > 0;
}

function decisionButton(label, title, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.disabled = busy;
  button.addEventListener("click", onClick);
  return button;
}

// Block and Allow change the person's lists, then drop the flag they answered.
async function decide(site, list) {
  const question = list === "block"
    ? `Block ${site} and its subdomains on every site?`
    : `Always allow ${site} and its subdomains on every site?`;
  if (!confirm(question)) return;
  const added = await run({ type: list === "block" ? "ADD_CUSTOM_DOMAIN" : "ADD_ALLOWED_DOMAIN", domain: site });
  if (added) await run({ type: "FLAG_ACTION", site, action: "remove" });
}

function serverCell(row, flag) {
  const cell = addCell(row, flag.site, "Server");
  const others = flag.hosts.filter(host => host !== flag.site);
  if (others.length) {
    const hosts = document.createElement("div");
    hosts.className = "muted";
    hosts.textContent = others.join(", ");
    cell.append(hosts);
  }
  cell.title = flag.samples.length ? `Examples:\n${flag.samples.join("\n")}` : "";
}

function renderFlags(filter) {
  const section = byId("flags");
  const why = flag => flag.reasons.map(reason => reasonText[reason] || reason).join("; ");
  const visible = flags.filter(flag => matches([flag.site, why(flag), ...flag.hosts, ...flag.pages], filter));
  const pending = visible.filter(flag => flag.status !== "ignored").sort((a, b) => b.lastSeen - a.lastSeen);
  const ignored = visible.filter(flag => flag.status === "ignored");
  const body = byId("flagTable").querySelector("tbody");
  body.replaceChildren();
  const reasons = flag => flag.reasons.map(reason => reasonText[reason] || reason);
  const decisions = (...buttons) => { const group = document.createElement("div"); group.className = "decisions"; group.append(...buttons); return group; };
  for (const flag of pending) {
    const row = document.createElement("tr");
    serverCell(row, flag);
    linesCell(row, reasons(flag), "Why flagged");
    linesCell(row, flag.pages, "Seen on", true);
    addCell(row, String(flag.count), "Times");
    addCell(row, ago(flag.lastSeen), "Last seen").title = new Date(flag.lastSeen).toLocaleString();
    addCell(row, "", "Decision").append(decisions(
      decisionButton("Block", `Add ${flag.site} to Custom Blocked Domains`, () => decide(flag.site, "block")),
      decisionButton("Allow", `Add ${flag.site} to Always Allowed Domains`, () => decide(flag.site, "allow")),
      decisionButton("Ignore", `Stop flagging ${flag.site} without blocking it`, () => run({ type: "FLAG_ACTION", site: flag.site, action: "ignore" }))));
    body.append(row);
  }
  const ignoredBody = byId("ignoredFlags").querySelector("tbody");
  ignoredBody.replaceChildren();
  for (const flag of ignored) {
    const row = document.createElement("tr");
    serverCell(row, flag);
    linesCell(row, reasons(flag), "Why flagged");
    linesCell(row, flag.pages, "Seen on", true);
    addCell(row, "", "Decision").append(decisions(decisionButton("Unignore", `Flag ${flag.site} again`, () => run({ type: "FLAG_ACTION", site: flag.site, action: "unignore" }))));
    ignoredBody.append(row);
  }
  const waiting = flags.filter(flag => flag.status !== "ignored").length;
  section.querySelector(".count").textContent = filter ? `(${pending.length} of ${waiting})` : `(${waiting})`;
  setEmpty(section, pending.length, waiting, filter, "No flagged servers match the filter.");
  byId("ignoredFlags").querySelector(".ignored-count").textContent = `(${ignored.length})`;
  byId("clearFlags").disabled = busy || !flags.length;
}

let renderedDynamicText;
function renderDynamic() {
  const disabled = busy || !settings || networkDraftDirty;
  for (const control of byId("dynamicForm").elements) control.disabled = disabled;
  if (networkDraftDirty) dynamicNotice("Save or discard your network filter draft before editing dynamic rules.");
  const body = byId("dynamicRows");
  if (renderedDynamicText === settings?.customNetworkFilters) {
    for (const button of body.querySelectorAll("button")) button.disabled = disabled;
    return;
  }
  renderedDynamicText = settings?.customNetworkFilters;
  const {count, dynamic:entries} = settings ? BlockAdsNetwork.summary(renderedDynamicText) : {dynamic:[]};
  byId("networkCount").textContent = settings ? "(" + count + ")" : "";
  byId("dynamicCount").textContent = settings ? "(" + entries.length + ")" : "";
  body.replaceChildren();
  for (const entry of entries) {
    const row = document.createElement("tr");
    addCell(row, entry.site === "*" ? "All sites" : entry.site, "Requesting site");
    addCell(row, entry.destination === "*" ? "Any" : entry.destination, "Destination");
    addCell(row, BlockAdsNetwork.labels[entry.category], "Resource");
    addCell(row, entry.action === "block" ? "Block" : "Skip inherited", "Action");
    const remove = decisionButton("Remove", "Remove this dynamic rule", () => saveDynamic({...entry, action:"remove"}));
    remove.disabled = disabled;
    addCell(row, "", "Manage").append(remove);
    body.append(row);
  }
}

function dynamicNotice(message, error = false) {
  byId("dynamicStatus").textContent = message;
  byId("dynamicStatus").classList.toggle("filter-error", error);
}

async function saveDynamic(entry) {
  if (!settings || busy || networkDraftDirty) return;
  const previous = settings.customNetworkFilters;
  let text;
  try { text = BlockAdsNetwork.setDynamic(previous, entry); }
  catch (error) { dynamicNotice(error.message, true); return; }
  if (await run({type:"SAVE_NETWORK_FILTERS", previous, text})) {
    dynamicNotice(entry.action === "remove" ? "Rule removed." : "Rule saved. Reload affected pages.");
    byId("networkStatus").textContent = "";
  } else dynamicNotice(byId("notice").textContent, true);
}

function render() {
  const filter = byId("filter").value.trim().toLowerCase();
  renderThreatEvidence(filter);
  renderFilterLists();
  renderDynamic();
  if (settings && !networkDraftDirty) {
    networkDraftBase = settings.customNetworkFilters;
    if (byId("networkFilters").value !== networkDraftBase) byId("networkFilters").value = networkDraftBase;
  }
  byId("networkActivity").textContent = !settings ? "Reading saved filters…" : settings.enabled
    ? "Saved filters apply to future requests. Reload a page to apply them to resources already loaded."
    : "Custom request filters are paused with the master switch.";
  byId("networkFilters").disabled = busy || !settings;
  byId("saveNetworkFilters").disabled = busy || !settings || !networkDraftDirty || !networkDraftValid;
  byId("discardNetworkFilters").disabled = busy || !settings || !networkDraftDirty;
  if (settings && !filterDraftDirty) {
    filterDraftBase = settings.customCosmeticFilters;
    if (byId("customFilters").value !== filterDraftBase) byId("customFilters").value = filterDraftBase;
  }
  byId("genericCosmetics").checked = Boolean(settings?.genericCosmeticFiltering);
  byId("proceduralFiltering").checked = Boolean(settings?.proceduralFiltering);
  byId("scriptletFiltering").checked = Boolean(settings?.scriptletFiltering);
  for (const id of ["genericCosmetics", "proceduralFiltering", "scriptletFiltering", "customFilters"]) byId(id).disabled = busy || !settings;
  renderScriptlets();
  for (const id of ["saveFilters", "discardFilters"]) byId(id).disabled = busy || !settings || !filterDraftDirty;
  renderFlags(filter);
  const pauses = new Set(settings?.whitelistedDomains);
  const promptExceptions = new Set(settings?.promptAllowedDomains);
  const strictSites = new Set(settings?.strictGuardDomains);
  const lockdownSites = new Set(settings?.lockdownDomains);
  const popupSites = new Set(settings?.popupBlockedDomains);
  for (const section of document.querySelectorAll("section[data-list]")) {
    const key = section.dataset.list;
    const entries = settings?.[key] || [];
    const shown = entries.filter(domain => matches([domain], filter));
    const body = section.querySelector("tbody");
    body.replaceChildren();
    for (const domain of shown) {
      const row = document.createElement("tr");
      const site = hostText(addCell(row, ""), domain);
      const maximum = key === "maximumProtectionHosts";
      if (maximum || key === "lockdownDomains" || key === "strictGuardDomains" || key === "popupBlockedDomains") {
        const paused = BlockAds.whitelistScope(domain, pauses);
        const strict = BlockAds.whitelistScope(domain, strictSites);
        const lockdown = BlockAds.whitelistScope(domain, lockdownSites);
        const owner = lockdown || strict || BlockAds.whitelistScope(domain, popupSites);
        const status = document.createElement("div");
        status.className = "muted";
        status.textContent = !protectionVerified ? "Protection not verified"
          : !settings.enabled ? "Inactive · Protection paused"
          : paused ? `Inactive · Paused on ${paused}`
          : maximum && BlockAds.whitelistScope(domain, promptExceptions) ? "Inactive · Site exception"
          : maximum && !(settings.notificationPromptBlocking || settings.deceptivePromptBlocking || settings.deceptiveButtonBlocking) ? "Inactive · Filters off"
          : maximum ? "Deeper checks active"
          : (lockdown ? "Lockdown" : strict ? "Strict mode" : "Standard mode") + (owner === domain ? " active" : ` via ${owner}`);
        site.append(status);
      }
      addCell(row, maximum ? "This host only" : covers(domain));
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = LISTS[key].removeLabel;
      button.setAttribute("aria-label", `${LISTS[key].removeLabel} ${domain}`);
      button.disabled = busy;
      button.addEventListener("click", () => run(LISTS[key].remove(domain)));
      addCell(row, "").append(button);
      body.append(row);
    }
    section.querySelector(".count").textContent = filter ? `(${shown.length} of ${entries.length})` : `(${entries.length})`;
    setEmpty(section, shown.length, entries.length, filter, "No entries match the filter.");
    for (const control of section.querySelectorAll("input, button")) control.disabled = busy || !settings;
  }
  const hostSection = byId("siteHosts");
  const hostBody = hostSection.querySelector("tbody");
  hostBody.replaceChildren();
  const shownHosts = siteHosts.filter(item => matches([item.domain, item.site, item.role], filter));
  for (const item of shownHosts) {
    const row = document.createElement("tr");
    [item.domain, item.site, item.role, item.observedOnUtc].forEach((value, index) => addCell(row, value, ["Domain", "Found on", "What it did", "Date (UTC)"][index]));
    hostBody.append(row);
  }
  hostSection.querySelector(".count").textContent = `(${siteHosts.length})`;
  // A read failure is reported as such, never presented as an empty list.
  const hostEmpty = hostSection.querySelector(".empty");
  hostEmpty.textContent = siteHostsError || (filter && siteHosts.length ? "No site-check hosts match the filter." : "No hosts from site checks.");
  hostEmpty.hidden = shownHosts.length > 0;
}

// Commands run one at a time, in order. They queue rather than being dropped, so
// a two-step decision (block, then remove the flag) survives a refresh that a
// list change triggers in between.
let pending = 0;
let queue = Promise.resolve();
function run(message) {
  pending++;
  busy = true;
  render();
  const result = queue.then(() => execute(message)).finally(() => {
    busy = --pending > 0;
    render();
  });
  queue = result.catch(() => {});
  return result;
}

async function execute(message) {
  try {
    const response = message.type === 'GET_STATE'
      ? await ModuleEnginePageRequests.rules(message) : await api.runtime.sendMessage(message);
    if (response?.cancelled) return false;
    if (response?.settings) settings = response.settings;
    if (response?.communityStatus) communityStatus = response.communityStatus;
    if (response?.scriptletStatus) scriptletStatus = response.scriptletStatus;
    if (response?.threatStatus) {
      threatStatus = response.threatStatus;
      void loadThreatEvidence();
    }
    if (response?.threatStatus || !response?.ok) protectionVerified = Boolean(response?.ok);
    if (response?.flags) {
      flags = response.flags;
      flagRefresh++; // a refresh started before this change would be stale
    }
    if (response?.reasons) reasonText = response.reasons;
    if (!response?.ok) throw new Error(response?.error || "The extension did not return a verified state.");
    showNotice("");
    return true;
  } catch (error) {
    protectionVerified = false;
    showNotice(error.message || String(error), true);
    return false;
  }
}

// Flags change about once a second while browsing. Refresh them without the busy
// state, so buttons never flicker disabled and swallow a click; newest result wins.
let flagRefresh = 0;
async function refreshFlags() {
  const id = ++flagRefresh;
  try {
    const response = await ModuleEnginePageRequests.rules({ type: "GET_FLAGS" });
    if (response?.cancelled) return;
    if (!response?.ok) throw new Error(response?.error || "The extension did not return the flags.");
    if (id !== flagRefresh) return;
    flags = response.flags;
    reasonText = response.reasons;
    render();
  } catch (error) {
    if (id === flagRefresh) showNotice(`Could not read the flags: ${error.message || error}`, true);
  }
}

for (const section of document.querySelectorAll("section[data-list]")) {
  const form = section.querySelector("form");
  const input = form.querySelector("input");
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (await run(LISTS[section.dataset.list].add(input.value))) input.value = "";
  });
}
byId("filter").addEventListener("input", render);
for (const [value, label] of Object.entries(BlockAdsNetwork.labels)) {
  byId("dynamicCategory").add(new Option(label, value));
}
byId("dynamicForm").addEventListener("submit", event => {
  event.preventDefault();
  void saveDynamic({site:byId("dynamicSite").value.trim(), destination:byId("dynamicDestination").value.trim(),
    category:byId("dynamicCategory").value, action:byId("dynamicAction").value});
});
byId("networkFilters").addEventListener("input", () => {
  networkDraftDirty = true;
  validateNetworkDraft(); render();
});
byId("discardNetworkFilters").addEventListener("click", () => {
  networkDraftDirty = false; networkDraftValid = true;
  dynamicNotice("");
  byId("networkStatus").classList.remove("filter-error");
  byId("networkStatus").textContent = "Loaded the saved network filters.";
  render();
});
byId("saveNetworkFilters").addEventListener("click", async () => {
  if (busy || !settings || !networkDraftDirty) return;
  validateNetworkDraft();
  if (!networkDraftValid) { render(); return; }
  const text = byId("networkFilters").value;
  if (await run({ type: "SAVE_NETWORK_FILTERS", text, previous: networkDraftBase })) {
    networkDraftDirty = false;
    dynamicNotice("");
    byId("networkStatus").textContent = "Network filters saved and verified. Reload affected pages.";
    byId("networkStatus").classList.remove("filter-error");
    render();
  } else {
    byId("networkStatus").textContent = byId("notice").textContent;
    byId("networkStatus").classList.add("filter-error");
  }
});
byId("genericCosmetics").addEventListener("change", () => run({ type: "UPDATE_SETTINGS", patch: { genericCosmeticFiltering: byId("genericCosmetics").checked } }));
byId("proceduralFiltering").addEventListener("change", () => run({ type: "UPDATE_SETTINGS", patch: { proceduralFiltering: byId("proceduralFiltering").checked } }));
byId("scriptletFiltering").addEventListener("change", () => run({ type: "UPDATE_SETTINGS", patch: { scriptletFiltering: byId("scriptletFiltering").checked } }));
byId("scriptletAccess").addEventListener("click", () => {
  // Request directly in the trusted gesture, before any asynchronous work.
  const permission = api.permissions.request({ permissions: ["userScripts"] });
  void (async () => {
    try { userScriptsGranted = await permission; } catch { userScriptsGranted = false; }
    await run({ type: "GET_STATE" });
  })();
});
byId("scriptletDetails").addEventListener("click", () => {
  void api.tabs.create({ url: (/Edg\//.test(navigator.userAgent) ? "edge" : "chrome") + "://extensions/?id=" + api.runtime.id });
});
// Access changes in the browser's own pages; check again on return.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || scriptletStatus?.mode !== "late" || !scriptletStatus.own) return;
  void checkUserScriptAccess();
  void run({ type: "GET_STATE" });
});
byId("customFilters").addEventListener("input", () => {
  filterDraftDirty = true;
  byId("filterStatus").textContent = "Unsaved draft. Save to apply it to open pages.";
  render();
});
byId("discardFilters").addEventListener("click", () => {
  filterDraftDirty = false;
  byId("filterStatus").textContent = "Loaded the saved filters.";
  render();
});
byId("saveFilters").addEventListener("click", async () => {
  const text = byId("customFilters").value;
  try {
    const probe = document.createDocumentFragment();
    const rules = BlockAdsCosmetic.parse(text, selector => {
      try { probe.querySelector(selector); return true; } catch { return false; }
    });
    if (await run({ type: "SAVE_COSMETIC_FILTERS", text, previous: filterDraftBase })) {
      filterDraftDirty = false;
      byId("filterStatus").textContent = `Saved ${rules.length} rules. Open pages update automatically` +
        (rules.some(rule => rule.scriptlet) ? "; reload them to apply scriptlet filters." : ".");
      render();
    } else byId("filterStatus").textContent = byId("notice").textContent;
  } catch (error) { byId("filterStatus").textContent = error.message; }
});
byId("communityListUpdates").addEventListener("change", event => {
  void run({ type: "UPDATE_SETTINGS", patch: { communityListUpdates: event.target.checked } });
});
byId("retireExpiredThreats").addEventListener("change", event => {
  void run({ type: "UPDATE_SETTINGS", patch: { retireExpiredThreats: event.target.checked } });
});
byId("checkFilterLists").addEventListener("click", async () => {
  checkingLists = true;
  render();
  try { await run({ type: "CHECK_LIST_UPDATES" }); }
  finally { checkingLists = false; render(); }
});
byId("checkThreatUpdate").addEventListener("click", async () => {
  checkingThreats = true;
  render();
  try { await run({ type: "CHECK_THREAT_UPDATE" }); }
  finally { checkingThreats = false; render(); }
});
byId("clearFlags").addEventListener("click", () => {
  if (confirm("Clear every flag, including ignored servers? Nothing is blocked or allowed by this.")) void run({ type: "FLAG_ACTION", action: "clear" });
});
// Refresh reads that may have been cancelled when Firefox cached the page.
addEventListener('pageshow', event => {
  if (event.isTrusted && event.persisted) { void run({ type: 'GET_STATE' }); void refreshFlags(); }
});
// Changes made in the popup, another page or by browsing appear here too.
api.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if ("adFlags" in changes) void refreshFlags();
  if (changes.protectionError?.newValue) { protectionVerified=false; render(); }
  if ([...Object.keys(LISTS), "enabled", "rulesets", "threatStatus", "communityStatus", "communityListUpdates", "retireExpiredThreats", "genericCosmeticFiltering", "proceduralFiltering", "scriptletFiltering", "cosmeticFiltering", "customCosmeticFilters", "customNetworkFilters", "notificationPromptBlocking", "deceptivePromptBlocking", "deceptiveButtonBlocking"].some(key => key in changes)) void run({ type: "GET_STATE" });
});
(async () => {
  render();
  void checkUserScriptAccess();
  await loadThreatEvidence();
  try {
    const response = await fetch(api.runtime.getURL("rules/community-info.json"));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const info = await response.json();
    byId("cosmeticSummary").textContent = `${(info.genericCosmeticSelectors || 0).toLocaleString()} generic selectors · ${(info.cosmeticSelectors || 0).toLocaleString()} site selectors · ${(info.proceduralCosmeticRules || 0).toLocaleString()} advanced rules. Site exceptions are respected.`;
  } catch { byId("cosmeticSummary").textContent = "Bundled coverage details are unavailable. Rebuild the rules and reload Module Engine."; }
  try {
    const response = await fetch(api.runtime.getURL("rules/site-ad-hosts-info.json"));
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data)) throw new Error("unexpected format");
    siteHosts = data;
  } catch (error) {
    siteHosts = [];
    // Say so, rather than presenting a read failure as an empty list.
    siteHostsError = `Could not read the site-check hosts (${error.message || error}). Rebuild the rules and reload Module Engine.`;
  }
  await run({ type: "GET_STATE" });
  await refreshFlags();
})();
