<p align="center">
  <img src="icons/icon128.png" alt="Module Engine icon" width="128" height="128">
</p>

<h1 align="center">Module Engine</h1>

<p align="center">
  <strong>Local ad blocking and userscripts, each with its own switch.</strong><br>
  A modular, open-source browser extension for Chrome, Edge and Firefox.
</p>

<p align="center">
  <strong><a href="https://jasxtd.github.io/Module-Engine/#install">Install Module Engine</a></strong><br>
  <a href="https://chromewebstore.google.com/detail/module-engine/nenkcgabkannbbenodjfgpigjfbdblhj"><img src="docs/store-badges/chrome-web-store.png" alt="Install Module Engine from the Chrome Web Store" width="159"></a>
  <a href="https://addons.mozilla.org/en-US/firefox/addon/module-engine/"><img src="docs/store-badges/firefox-add-ons.png" alt="Install Module Engine from Firefox Add-ons" width="129"></a>
  <a href="https://microsoftedge.microsoft.com/addons/detail/module-engine/kaabheghgaldfepafmoahhmaldnboklf"><img src="docs/store-badges/microsoft-edge-add-ons.png" alt="Install Module Engine from Microsoft Edge Add-ons" width="171"></a>
</p>

<p align="center">
  <a href="https://jasxtd.github.io/Module-Engine/">Website</a> ·
  <a href="#features">Features</a> ·
  <a href="#getting-started">Install</a> ·
  <a href="#using-the-modules">Quick start</a> ·
  <a href="#translator">Translator</a> ·
  <a href="#strict-mode">Strict mode</a> ·
  <a href="docs/USER_GUIDE.md">User guide</a> ·
  <a href="#how-it-compares">Comparison</a> ·
  <a href="PRIVACY.md">Privacy</a>
</p>

<p align="center">
  <strong>Chrome &amp; Edge 121+ · Firefox 142+</strong> · MIT-licensed source
</p>

Module Engine blocks ads and trackers using the browser's Manifest V3 APIs and bundled filters. Run userscripts on sites you choose, translate a passage or a whole page, and turn on extra protection for sites that open unwanted tabs or downloads.

## Getting started

Install Module Engine from the official store for your browser.

- [Chrome Web Store](https://chromewebstore.google.com/detail/module-engine/nenkcgabkannbbenodjfgpigjfbdblhj)
- [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/module-engine/)
- [Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/module-engine/kaabheghgaldfepafmoahhmaldnboklf)

Your browser updates store installations after each release is approved. This README describes the current source, which may include changes still awaiting release. [Test a local build](#install-from-source-for-development).

To run userscripts on Chrome or Edge, turn on **Allow User Scripts** in Module Engine's extension details. In versions without that switch, including Chrome before 138, turn on **Developer mode**.

## Screenshots

![Modules & scripts with ad blocking and userscripts both active, two sample scripts in the library and one open in the editor](docs/screenshots/modules.png)

| Toolbar popup | Rules |
| :---: | :---: |
| <img src="docs/screenshots/popup.png" width="300" alt="The toolbar popup on example.com, open on its This site tab, with site controls, Translator and site settings"> | <img src="docs/screenshots/lists.png" alt="The Rules page, with filter-list updates, custom request filters and page hiding"> |

![Appearance, with the theme, accent colour and dark-website settings](docs/screenshots/appearance.png)

These show the dark theme with the default lime accent in Chrome. The scripts are samples, and the popup is shown as it appears on `example.com`.

## Features

- **Independent modules:** control ad blocking and userscripts separately, with per-site exceptions.
- **[Translator](#translator)** translates selected text, a range of paragraphs or a whole page using a supported browser engine or your own local LLM server.
- **Ad and tracker blocking:** seven community lists, [dynamic filtering](docs/USER_GUIDE.md#dynamic-filtering), custom network rules, page hiding and a visual element picker.
- **Page protection** reduces pop-ups, unwanted prompts and deceptive play and download buttons. [Strict mode](#strict-mode) also restricts new tabs, windows and downloads on sites you choose.
- **Signed list updates** run once on browser launch or extension reload. You can switch ad filter updates and the optional Reported Threats list on or off under **Rules**. [Coverage and limits](docs/USER_GUIDE.md#controls-and-scope)
- **Userscript manager:** create, import, organize and update scripts with reviewed site scopes and permissions, local values and cached dependencies. [Supported APIs](docs/USER_GUIDE.md#modules-and-userscripts).
- **Editor tools:** syntax highlighting, error checks, metadata suggestions, tags, execution order and optional external-file editing.
- **Appearance:** system, light or dark themes, custom accent colours and optional dark website styling.
- **Backup & restore:** export settings and scripts to local JSON; preview a replacement before restoring. Restored scripts start disabled.
- **Local diagnostics** include extension events, tab rule matches in Chrome and Edge, optional network metadata capture and JSON export.
- **Optional MCP** lets you share approved diagnostics with a local client and review proposed script changes. The server is read-only by default and runs on Node.js without extra packages. [Named script calls](docs/MCP.md#named-script-calls) require a separate server option and explicit approval for one running script. [MCP setup](docs/MCP.md)

See the [user guide](docs/USER_GUIDE.md) for controls, permissions and compatibility details.

## Install from source for development

To test a store build, download a [release package](https://github.com/JasXTD/Module-Engine/releases/latest) or run `node scripts/package-extension.cjs build` (Node.js 22+). Extract the **chromium** ZIP for Chrome or Edge, or the **firefox** ZIP for Firefox.

### Chrome and Edge

For **Log → Blocked servers**, run `node scripts/package-extension.cjs unpacked` from the source folder with Node.js 22+. Load the folder it prints, `dist/v<version>/chrome-unpacked`. Only the development build receives the exact request and rule together.

1. Open `chrome://extensions` or `edge://extensions`.
2. Enable **Developer mode**.
3. Select **Load unpacked** and choose the folder containing `manifest.json`.
4. Open **Module Engine** from the extensions menu.

**To update an unpacked copy**, build into a fresh folder with `node scripts/package-extension.cjs unpacked --out dist/next` and copy its contents into the folder you loaded. On the extensions page, select **Reload** on Module Engine, then refresh open websites. Reload reads that folder. It does not fetch changes from GitHub. [Chrome instructions](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#reload-the-extension) · [Edge instructions](https://learn.microsoft.com/en-us/microsoft-edge/extensions/getting-started/extension-sideloading#locally-updating-an-extension-reload)

### Firefox

Use the extracted **firefox** ZIP. Packaging generates the Firefox rules for hostnames with a final DNS dot and applies protected-domain exclusions to older signed filter lists. Loading the repository root skips these steps.

1. Open `about:debugging#/runtime/this-firefox`.
2. Select **Load Temporary Add-on**.
3. Choose the folder's `manifest.json`.

After updating the extracted files, select **Reload** and refresh open websites. Firefox removes [temporary add-ons](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/) on restart.

## Using the modules

Ad blocking and userscripts have separate switches. Userscripts start disabled.

### Translator

On an HTTPS page, open **Module Engine → This site** and turn on **Translator**. It starts with **Auto-detect → English**. You can use the browser's translator or built-in AI where available. Translate the page, highlight a passage, or choose **Select A to B** and click the first and last paragraphs.

If you [connect your own local LLM server](docs/USER_GUIDE.md#connect-your-own-local-llm), each option sends the text to your local app. The connector needs no API key and installs no software.

- **Translate page once** is the default. It replaces the current text in place. New text and later visits need another click. Choose **Restore original** to undo it.
- **Private translation** shows the result in a separate extension tab. **Translate selection** and **Select A to B** also use that tab.
- **Auto-translate this site with local LLM** translates new text and future visits for the exact site you approve. Enable it only on sites you trust.

The local model connection is isolated from userscripts. The site and its scripts can still change the source text and read translations displayed on the page. Choose **Private translation** to keep the result off the site.

### Strict mode

Open **This site → Site settings**, turn on **Block pop-ups and redirects**, then enable **Strict mode** and reload the page. It restricts new tabs, windows and downloads from the site and its frames. Ordinary same-tab links still work.

**Limited protection** means a site's service worker may have supplied the page without the browser sandbox. Module Engine still checks links, form submissions and download clicks. Some actions can get through, including a download returned by a same-tab link. If a trusted sign-in or download is blocked, turn off Strict mode and reload. [How protection works](docs/USER_GUIDE.md#controls-and-scope)

### Userscripts

1. Open **Modules & scripts**, allow userscript access and turn on the module.
2. Create a script, import a `.user.js` file or choose **Install from URL**.
3. Review the code, site matches and requested access. Save the script, then prepare and review any dependencies.
4. Enable **Run this script** and reload a matching page.

Scripts can listen for URL changes, log to the developer console and keep separate data for each tab. The library holds up to 32 scripts. Saving code changes pauses the script until you enable it again. After disabling a script, reload open pages to remove code that has already run.

[Editing and organization](docs/USER_GUIDE.md#editing-and-organizing-scripts) · [Installs and updates](docs/USER_GUIDE.md#installing-and-updating-scripts) · [Compatibility and APIs](docs/USER_GUIDE.md#modules-and-userscripts)

## Logs, network capture and MCP

In Chrome and Edge, open **Module Engine** from the toolbar on a website, then open **Log**. The store build shows **Blocked** rows for verified Module Engine rules on that tab. Turn on **Detailed logging** to see new client-blocked URLs in regular tabs until you turn it off or close the browser. **Client** rows can come from other blockers. A request can appear in both views, so their counts cannot be added together.

Open **Modules & scripts → Network** for optional request/response metadata capture. Choose all regular traffic or one regular tab, then **Start new capture**. Filter requests, inspect timing/errors, pause the live view or export filtered JSON. Capture is local, off by default and bounded; it does not collect headers or bodies. See [network capture and its limits](docs/USER_GUIDE.md#network-log).

**MCP** is a sidebar entry as well as a button on Modules & scripts. Approve **Captured network request metadata** to let an agent use `module_engine_get_network_log`. Start capture yourself in a separate Network tab; the MCP tool can only read sanitized metadata. See [network approval and filters](docs/MCP.md#reading-captured-network-requests).

## How it compares

Module Engine is the only one of these extensions that both blocks ads and runs userscripts. This was checked against each project's own pages and recent reporting on 18 November 2026. The [project site](https://jasxtd.github.io/Module-Engine/#compare) has the detailed tables and sources.

| Extension | Blocks ads | Runs userscripts | Chrome and Edge | Firefox | Licence |
| --- | --- | --- | --- | --- | --- |
| **Module Engine** | Yes | Yes | Yes, Manifest V3 | Yes | MIT |
| Violentmonkey | No | Yes | Yes; Chrome build is Manifest V3 | Yes | MIT |
| Tampermonkey | No | Yes | Yes, Manifest V3 | Yes | Closed source |
| Greasemonkey | No | Yes | No | Yes | MIT |
| uBlock Origin | Yes | No | No longer (Manifest V2) | Yes | GPLv3 |
| uBlock Origin Lite | Yes | No | Yes, Manifest V3 | Yes | GPLv3 |

The others go further in their own areas:

- uBlock Origin supports more scriptlets, more advanced dynamic rules and HTML response filtering. Module Engine converts supported filters from seven lists and offers site and global blocking controls.
- uBlock Origin Lite refreshes its rules with every store release.
- Tampermonkey and Violentmonkey support cloud sync. Module Engine supports `@run-in` for normal tabs, private tabs and numbered Firefox containers. Check the [supported grants and metadata](docs/USER_GUIDE.md#modules-and-userscripts) for compatibility limits.

The maintainer’s Git push refreshes EasyList, EasyList China, EasyPrivacy and four uBlock lists (main, Privacy, Badware risks and Quick fixes).

## Browser support and verification

Module Engine supports Chrome and Edge 121 and later, and Firefox 142 and later.

On **15 December 2026**, all **871 Node tests** passed for the seven-list build. The converted network rules kept all 70,465 earlier conditions. [Browser checks and page-load measurements](docs/VERIFICATION.md#seven-community-lists--15-december-2026)

On **14 December 2026**, all **853 Node tests** passed. The offline browser suites passed **184 Strict mode checks** (62 in Chrome, 62 in Edge and 60 in Firefox), **616 headless Chrome userscript checks** and **37 package checks** across the three browsers.

In Chrome and Edge, a test userscript received an empty control connection and **zero Translator connections**. We used fixed server replies in all three browsers to test access and cancellation. Translation quality was outside the test scope. [Test details and earlier results](docs/VERIFICATION.md)

## Privacy and limits

- **Local storage:** no telemetry. Settings, scripts, values and logs are stored in the browser. Exported backups are unencrypted local JSON files.
- **Downloads:** enabled ad and threat updates contact the project feed. Script updates and dependency preparation contact the script’s configured hosts.
- **Userscripts:** enabled scripts can access matching pages and transmit data according to their code and granted access. Review scripts and dependencies first.
- **Optional MCP:** approved information goes to your local client, which may forward it to its configured AI provider.
- **Limits:** filtering can miss ads or affect legitimate pages. The optional reported-threat list uses dated evidence and is not comprehensive malware protection.

[Privacy policy](PRIVACY.md) · [Permissions](docs/USER_GUIDE.md#permissions) · [MCP sharing](docs/MCP.md)

## Documentation

- [Project site](https://jasxtd.github.io/Module-Engine/): a one-page overview, install steps and the comparison with other extensions.
- [User guide](docs/USER_GUIDE.md): modules, controls, custom filters, permissions and the element picker.
- [Development](docs/DEVELOPMENT.md): source organization, rule builds and local working files.
- [Releasing](docs/RELEASING.md): store and Firefox packages, and how installed copies update.
- [Verification](docs/VERIFICATION.md): dated results, offline test commands and explicit live-test opt-ins.
- [List contracts and provenance](lists/README.md): reviewed inputs, bundled snapshots and generated rules.
- [Project history](docs/history/README.md): dated reviews and preserved version notes.

## Development quick start

Extension source lives in `src/`, grouped into background coordination, blocking, userscripts, UI and shared code. The packager reads the root `manifest.json` and generates a [browser-specific package](#install-from-source-for-development). See the [project layout and development guide](docs/DEVELOPMENT.md).

The tests use installed **Node.js 22+** and **PowerShell 7+**, with no third-party test packages. Run these from the repository root:

```powershell
node --test tests/*.test.cjs
pwsh -NoProfile -File tests/cosmetic-rules.test.ps1
pwsh -NoProfile -File tests/rules.test.ps1
pwsh -NoProfile -File tests/threat-rules.test.ps1
pwsh -NoProfile -File tests/requested-ad-hosts.test.ps1
```

Browser test commands and offline isolation details are in [Verification](docs/VERIFICATION.md#verification). Raw output in `.artifacts/` and `verification/`, and design drafts in `design/`, stay local and are ignored by Git. Required rule-build evidence lives in `lists/evidence/`.

## Attribution and licensing

Module Engine's own source is released under the [MIT License](LICENSE). The bundled third-party parts keep their own licences:

- **EasyList, EasyList China and EasyPrivacy**, by the EasyList authors: their snapshots in `lists/community/`, and their part of the community rules, site hiding data and generic stylesheets generated from the snapshots. These are under the [EasyList licence](https://easylist.to/pages/licence.html), GPL-3.0-or-later or CC BY-SA 3.0. Their source headers and [snapshot catalog](lists/community-lists.json) identify the upstream sources and hashes.
- **uBlock filters**, by the uBlock Origin authors ([uBlockOrigin/uAssets](https://github.com/uBlockOrigin/uAssets)): the main, Privacy, Badware risks and Quick fixes snapshots in `lists/community/ublock-*.txt` and their contributions to the generated rules and stylesheets. The package includes all four snapshots under the [GNU GPL version 3](https://github.com/uBlockOrigin/uAssets/blob/master/LICENSE). The snapshot catalog records the commit and each snapshot’s hash.
- **Public Suffix List data**, in `vendor/publicsuffix/`: MPL-2.0, with its [licence](vendor/publicsuffix/LICENSE) and provenance beside it.
- **Acorn**, in `vendor/acorn/`: MIT, with its [licence](vendor/acorn/LICENSE).

The browser store badges come from [Google](https://developer.chrome.com/docs/webstore/branding), [Mozilla](https://extensionworkshop.com/documentation/publish/promoting-your-extension/), and [Microsoft](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/add-ons-badge).

The preserved [project overview](docs/history/PROJECT-NOTES-2026-11-08.md#previous-project-overview) records the earlier references and attribution notes.
