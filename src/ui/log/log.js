/* Module Engine Log page and session-local capture controls.
 * Entries contain page-controlled URLs, so they are only ever set as text. */
"use strict";
const api = typeof browser !== "undefined" ? browser : chrome;
const byId = id => document.getElementById(id);
const KIND_LABELS = { blocked: "Blocked", client: "Client", event: "Event", error: "Error" };
let entries = [];
let allowedDomains = [];
let blockLogging = false;
let tabRuleLogging = false;
let detailsEnabled = false;
let revision = 0;
let loading = false;
const isAllowed = host => allowedDomains.some(domain => BlockAds.domainMatches(host, domain));

function addCell(row, text, className) {
  const cell = document.createElement("td");
  cell.textContent = text;
  if (className) cell.className = className;
  row.append(cell);
  return cell;
}

// Today's entries show the time alone; older ones add the date. The tooltip keeps both.
function timeLabel(time) {
  const date = new Date(time);
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString()
    : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

// A small tag, coloured for the layers that never yield to the allow list.
function tag(text, className = "") {
  const element = document.createElement("span");
  element.className = `tag ${className}`.trim();
  element.textContent = text;
  return element;
}
const layerTag = layer => tag(layer, layer === "Reported threat" ? "tag-threat" : layer === "Custom block" ? "tag-custom" : "");

// "notice" reflects the latest refresh; "actionNotice" keeps the result of a button.
function showNotice(text, isError = false, id = "notice") {
  const notice = byId(id);
  notice.textContent = text;
  notice.classList.toggle("error", isError);
  notice.hidden = !text;
}

function render() {
  const filter = byId("kindFilter");
  const anyBlocked = entries.some(entry => entry.kind === "blocked" && entry.host);
  byId("blockedServers").hidden = !blockLogging && !anyBlocked;
  filter.querySelector('[value="blocked"]').hidden = !blockLogging && !tabRuleLogging && !anyBlocked;
  filter.querySelector('[value="client"]').hidden = !detailsEnabled && !entries.some(entry => entry.kind === "client");
  if (filter.selectedOptions[0]?.hidden) filter.value = "";
  const kind = filter.value;
  const text = byId("textFilter").value.trim().toLowerCase();
  const matchesText = entry => !text || [entry.site, entry.tabSite, entry.host, entry.path, entry.message, entry.layer,
    entry.url, entry.type, entry.ruleId, entry.rulesetId, entry.tabId, entry.error]
    .some(value => String(value || "").toLowerCase().includes(text));

  const servers = new Map();
  for (const entry of entries) {
    if (entry.kind !== "blocked" || !entry.host || !matchesText(entry)) continue;
    const item = servers.get(entry.host) || { host: entry.host, count: 0, layers: new Set(), sites: new Set() };
    item.count++;
    item.layers.add(entry.layer);
    if (entry.site) item.sites.add(entry.site);
    servers.set(entry.host, item);
  }
  const summary = byId("summaryTable").tBodies[0];
  summary.replaceChildren();
  for (const item of [...servers.values()].sort((a, b) => b.count - a.count || a.host.localeCompare(b.host))) {
    const row = document.createElement("tr");
    addCell(row, item.host || "(unknown)", "server");
    addCell(row, String(item.count), "count");
    addCell(row, "", "layers").append(...[...item.layers].map(layerTag));
    addCell(row, [...item.sites].sort().join(", ") || "(unknown)", "sites");
    // An allowed domain does not override reported threats or the person's own blocks.
    const action = addCell(row, "", "action");
    if (item.layers.has("Reported threat")) action.textContent = "Reported threat: stays blocked";
    else if (item.layers.has("Custom block")) {
      const link = document.createElement("a");
      link.href = "../lists/lists.html#listBlocked";
      link.textContent = "Remove it from Custom Blocked Domains";
      action.append(link);
    } else if (item.host && isAllowed(item.host)) action.append(tag("Always allowed now", "tag-allowed"));
    else if (item.host) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Allow";
      button.title = `Allow ${item.host} through ad, tracker, community and custom request filters`;
      button.addEventListener("click", () => allowServer(item.host, button));
      action.append(button);
    }
    if (item.layers.has("Custom request filter")) {
      const link = document.createElement("a");
      link.href = "../lists/lists.html#requestFiltering";
      link.textContent = "Edit custom request filters";
      action.append(document.createElement("br"), link);
    }
    summary.append(row);
  }
  byId("summaryCount").textContent = servers.size ? `(${servers.size})` : "";
  byId("summaryEmpty").textContent = anyBlocked ? "No blocked servers match the filter." : "No blocked requests recorded yet.";
  byId("summaryEmpty").hidden = servers.size > 0;

  const filtered = Boolean(kind || text);
  const shown = entries.filter(entry => (!kind || entry.kind === kind) && matchesText(entry)).reverse();
  const body = byId("entryTable").tBodies[0];
  body.replaceChildren();
  for (const entry of shown) {
    const row = document.createElement("tr");
    addCell(row, timeLabel(entry.time), "time").title = new Date(entry.time).toLocaleString();
    addCell(row, KIND_LABELS[entry.kind] || String(entry.kind), `kind kind-${entry.kind}`);
    const site = addCell(row, entry.site || entry.tabSite || "", "site");
    if (entry.tabSite) site.title = `Tab ${entry.tabId} when checked · ${entry.tabSite}`;
    const details = addCell(row, entry.kind === "blocked" ? entry.host || "" : entry.message || "", "details");
    if (entry.kind === "client") {
      details.textContent = entry.url;
      details.append(" ", tag(entry.type || "request", "tag-type"));
      details.title = entry.error;
    } else if (entry.kind === "blocked" && !entry.host) {
      details.textContent = `Rule #${entry.ruleId}`;
      details.title = entry.rulesetId;
    } else if (entry.kind === "blocked") {
      const path = document.createElement("span");
      path.className = "path";
      path.append(entry.path || "", " ", tag(entry.type || "request", "tag-type"));
      if (entry.ruleId) path.append(` · Rule #${entry.ruleId}`);
      details.append(path);
    }
    const layer = addCell(row, entry.kind === "client" ? "Source unknown" : "", "layer");
    if (entry.layer) layer.append(layerTag(entry.layer));
    body.append(row);
  }
  byId("entryCount").textContent = filtered ? `(${shown.length} of ${entries.length})` : `(${entries.length})`;
  byId("entryEmpty").textContent = entries.length ? "No entries match the filter." : "Nothing logged yet.";
  byId("entryEmpty").hidden = shown.length > 0;
}

async function request(type, details = {}) {
  const response = await api.runtime.sendMessage({ type, ...details });
  if (!response?.ok) throw new Error(response?.error || "The extension did not complete the request.");
  return response;
}

async function allowServer(host, button) {
  if (!confirm(`Always allow ${host} and its subdomains through ad, tracker, community and custom request filters on every site?`)) return;
  button.disabled = true;
  try {
    await request("ADD_ALLOWED_DOMAIN", { domain: host });
    showNotice(`${host} is now always allowed. Reload the page that needed it. You can undo this in the popup under Always Allowed Domains.`, false, "actionNotice");
    await refresh();
  } catch (error) {
    showNotice(`Could not allow ${host}: ${error.message || error}`, true, "actionNotice");
    button.disabled = false;
  }
}

async function refresh() {
  if (loading || byId("detailsToggle").disabled) return;
  loading = true;
  const atStart = revision;
  try {
    const response = await request("GET_LOG");
    if (atStart !== revision) return;
    entries = response.entries;
    allowedDomains = Array.isArray(response.allowedDomains) ? response.allowedDomains : [];
    blockLogging = response.blockLogging;
    tabRuleLogging = response.tabRuleLogging;
    byId("ruleLogging").hidden = !tabRuleLogging;
    byId("clientLogging").hidden = !response.clientLogging;
    detailsEnabled = response.detailsEnabled;
    byId("detailsToggle").checked = detailsEnabled;
    showNotice(response.ruleLogError || (blockLogging || tabRuleLogging ? "" :
      "This browser provides extension events and errors only."), Boolean(response.ruleLogError));
    render();
  } catch (error) {
    showNotice(`Could not read the log: ${error.message || error}`, true);
  } finally {
    loading = false;
  }
}

byId("kindFilter").addEventListener("change", render);
byId("textFilter").addEventListener("input", render);
byId("detailsToggle").addEventListener("change", async event => {
  const toggle = event.currentTarget;
  if (!event.isTrusted || toggle.disabled) { toggle.checked = detailsEnabled; return; }
  revision++;
  toggle.disabled = true;
  try {
    const result = await request("SET_LOG_DETAILS", { enabled: toggle.checked });
    detailsEnabled = result.detailsEnabled;
    showNotice("", false, "actionNotice");
    render();
  } catch (error) {
    showNotice(error.message, true, "actionNotice");
  } finally {
    toggle.checked = detailsEnabled;
    toggle.disabled = false;
  }
});
byId("clearButton").addEventListener("click", async () => {
  if (!confirm("Clear the Module Engine log?")) return;
  revision++;
  try {
    entries = (await request("CLEAR_LOG")).entries;
    render();
  } catch (error) {
    showNotice(`Could not clear the log: ${error.message || error}`, true);
  }
});
byId("exportButton").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(entries, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `module-engine-log-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
setInterval(() => {
  if (byId("liveToggle").checked && document.visibilityState === "visible" && document.documentElement.dataset.meSectionActive !== 'false') void refresh();
}, 2000);
addEventListener('module-engine-section-change', () => { if (document.documentElement.dataset.meSectionActive === 'true') void refresh(); });
void refresh();
