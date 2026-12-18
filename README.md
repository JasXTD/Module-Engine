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
  <a href="#recent-changes">Recent changes</a> ·
  <a href="#install-from-source-for-development">Test locally</a> ·
  <a href="#using-the-modules">Quick start</a> ·
  <a href="#translator">Translator</a> ·
  <a href="#lockdown">Lockdown</a> ·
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

Your browser updates store installations after each release is approved. This README describes the current source. To try changes before they reach the stores, [test a local build](#install-from-source-for-development).

To run userscripts on Chrome or Edge, turn on **Allow User Scripts** in Module Engine's extension details. In versions without that switch, including Chrome before 138, turn on **Developer mode**.

## Recent changes

- **[Scam protection](#scam-protection)** now detects common ClickFix fake CAPTCHA prompts, fake antivirus and tech support alerts, and deceptive browser updates. These checks are on by default.
- **[Lockdown](#lockdown)** is a new optional mode for unfamiliar sites. You can turn it on before your first visit to block third-party scripts and frames, form submissions, new windows and downloads. It’s off by default.
- **Firefox filtering** now covers hostnames with a trailing dot, such as `example.com.`. Wildcard exceptions in community lists also respect Module Engine's protected domains across all three browsers.
- **Page protection** covers more pop-ups from embedded frames. The [Strict mode](#strict-mode) warning now appears on `www` sites when a service worker may limit protection.
- **Userscript reviews** flag broad `@connect` permissions and make hidden Unicode characters visible in names and warnings.
- **Userscript startup** [defers unused connections](docs/VERIFICATION.md#userscript-connection-timing--16-december-2026) until a script needs them. If a page stops responding during launch, the scope check times out so you can still disable the script.
- **Private browsing** keeps script errors out of MCP diagnostics. Module Engine also refuses `GM_download` and `GM.download` in private tabs to prevent entries in regular download history.
- **Filter-list updates** now show a warning in **Rules** if any signed ad-list snapshot is at least 90 days old or its date cannot be verified. Existing ad rules stay active. Reported Threats has a separate review expiry.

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
- **Page protection** blocks deceptive play and download buttons, checks for [scam prompts](#scam-protection) and warns about some sensitive account access requests. [Compare protection settings](#lockdown)
- **Signed list updates** check once on browser launch or extension reload when enabled. Open **Rules** to check manually or change the settings for ad filters and the optional Reported Threats list. [Coverage and limits](docs/USER_GUIDE.md#controls-and-scope)
- **Userscript manager:** create, import, organize and update scripts with reviewed site scopes and permissions, local values and cached dependencies. [Supported APIs](docs/USER_GUIDE.md#modules-and-userscripts).
- **Editor tools:** syntax highlighting, error checks, metadata suggestions, tags, execution order and optional external-file editing.
- **Appearance:** system, light or dark themes, custom accent colours and optional dark website styling.
- **Backup & restore:** export settings and scripts to local JSON; preview a replacement before restoring. Restored scripts start disabled.
- **Local diagnostics** include extension events, tab rule matches in Chrome and Edge, optional network metadata capture and JSON export.
- **Optional MCP** lets you share approved diagnostics with a local client and review proposed script changes. The server is read-only by default and runs on Node.js without extra packages. [Named script calls](docs/MCP.md#named-script-calls) require a separate server option and explicit approval for one running script. [MCP setup](docs/MCP.md)

See the [user guide](docs/USER_GUIDE.md) for controls, permissions and compatibility details.

## Install from source for development

Run the commands below from the repository root with **Node.js 22+**. Load the generated build for your browser. Loading the repository root skips the browser-specific manifest and filtering rules.

For a previously published version, download a [release package](https://github.com/JasXTD/Module-Engine/releases/latest). Chrome and Edge share the **chromium** ZIP. Firefox uses the **firefox** ZIP.

### Chrome and Edge

The unpacked development build shows the request and matching rule together under **Log → Blocked servers**. If you already have the current build in the folder below, skip the build command.

```sh
node scripts/package-extension.cjs unpacked --out dist/security-review-preview/chrome-unpacked
```

1. Open `chrome://extensions` or `edge://extensions`.
2. Enable **Developer mode**. If you have another copy of Module Engine enabled in this profile, disable it for the test.
3. Select **Load unpacked** and choose `dist/security-review-preview/chrome-unpacked`.
4. Refresh the websites you want to test and open **Module Engine** from the toolbar.

**Already loaded a copy?** Reload reads the folder you originally selected. The packager requires a new output folder, so rebuild with a fresh path such as `--out dist/next`. Copy its contents into the loaded folder, select **Reload** on the extensions page and refresh your open websites. Without `--out`, the default build path is `dist/v<version>/chrome-unpacked`.

[Chrome instructions](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world#reload-the-extension) · [Edge instructions](https://learn.microsoft.com/en-us/microsoft-edge/extensions/getting-started/extension-sideloading#locally-updating-an-extension-reload)

### Firefox

```sh
node scripts/package-extension.cjs build --out dist/security-review-preview
```

1. Extract `dist/security-review-preview/module-engine-<version>-firefox.zip` into a fresh folder.
2. Open `about:debugging#/runtime/this-firefox` and select **Load Temporary Add-on**.
3. Choose `manifest.json` inside the extracted folder.

After updating the extracted files, select **Reload** and refresh open websites. Firefox removes [temporary add-ons](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/) on restart.

## Using the modules

Ad blocking and userscripts have separate switches. Userscripts start disabled.

### Translator

On an HTTPS page, open **Module Engine → This site** and turn on **Translator**. It starts with **Auto-detect → English**. You can use the browser's translator or built-in AI where available. Translate the page, highlight a passage, or choose **Select A to B** and click the first and last paragraphs.

If you [connect your own local LLM server](docs/USER_GUIDE.md#connect-your-own-local-llm), each option sends the text to your local app. The connector needs no API key and installs no software.

- **Translate page once** is the default. It replaces the current text in place. New text and later visits need another click. Choose **Restore original** to undo it.
- **Private translation** shows the result in a separate extension tab. **Translate selection** and **Select A to B** also use that tab.
- **Auto-translate this site with local LLM** translates new text and future visits for the exact site you approve. Enable it only on sites you trust.

The site and its scripts can change the source text and read translations displayed on the page. Choose **Private translation** to keep the result off the site.

**Review [userscript network access](docs/USER_GUIDE.md#userscript-http-requests) before connecting.** Allowing the extension's origin on your server can also allow requests from userscripts with HTTP or download access to that address. Those scripts can contact the server independently of Translator's site approvals.

### Scam protection

**Never paste a command into Windows Run or a terminal to prove you’re human.** A [ClickFix scam](https://www.microsoft.com/en-us/security/blog/2026/12/08/clickfix-campaign-targets-crypto-users-with-ai-coding-agent/) can disguise those instructions as a CAPTCHA.

Module Engine hides matching popups and blocks suspicious buttons when it recognizes both the instructions and the action. It checks for fake verification steps, virus alerts that pressure you to call support, and urgent requests to install a browser update. On some sign-in pages, it also warns when an app requests sensitive access such as reading your email or files. You decide whether to approve.

To manage these checks, open **All sites → Prompt & button protection**. Both **Install and scam prompts** and **Deceptive actions** are on by default. They can miss unfamiliar wording, other languages and permissions that don’t appear in the authorization URL. [How the checks work](docs/USER_GUIDE.md#notification-and-install-prompts)

### Lockdown

**Lockdown is off by default.** Use it when you want to read an unfamiliar site with fewer ways for the page to open tabs, start downloads or submit forms.

| Setting | What it does |
| --- | --- |
| Default protection | Blocks ads and trackers and checks for common scam prompts and deceptive buttons. |
| [Maximum Protection](docs/USER_GUIDE.md#maximum-protection) | Checks more deeply on one exact hostname. With **Deceptive actions** enabled, it also blocks scripted clipboard writes and clicks on nearly invisible frames. |
| [Strict mode](#strict-mode) | Restricts new tabs, windows and downloads. You can enable it independently of Maximum Protection. |
| **Lockdown** | Combines Strict mode and enabled Maximum Protection checks. It also blocks third-party scripts and frames and restricts form submissions. |

- **Before visiting**, add the domain under **Rules → Lockdown**. It covers the displayed domain and its subdomains.
- **On an open page**, turn on **This site → Lockdown** in the popup and reload. Turn it off and reload to return to your previous settings.

Lockdown can add loading time or break embedded videos, sign-in and checkout. The site's own scripts can still run and read what you type. If the popup shows **Limited protection**, some actions may still get through. [Coverage, exceptions and service worker limits](docs/USER_GUIDE.md#lockdown)

### Strict mode

Open **This site → Site settings**, turn on **Block pop-ups and redirects**, then enable **Strict mode** and reload the page. It restricts new tabs, windows and downloads from the site and its frames. Ordinary same-tab links still work.

**Limited protection** means a site's service worker may have supplied the page without the browser sandbox. Module Engine still checks links, form submissions and download clicks. Some actions can get through, including a download returned by a same-tab link. If a trusted sign-in or download is blocked, turn off Strict mode and reload. [How protection works](docs/USER_GUIDE.md#controls-and-scope)

### Userscripts

1. Open **Modules & scripts**, allow userscript access and turn on the module.
2. Create a script, import a `.user.js` file or choose **Install from URL**.
3. Review the code, site matches and requested access. Save the script, then prepare and review any dependencies.
4. Enable **Run this script** and reload a matching page.

Scripts can listen for URL changes, keep separate data for each tab and use `@run-in` to select regular tabs, private tabs or specific Firefox containers. With the appropriate grants, they can [control tab audio](docs/USER_GUIDE.md#tab-audio), [exchange messages](docs/USER_GUIDE.md#script-messages) and [respond to notification clicks](docs/USER_GUIDE.md#clipboard-notifications-and-downloads).

Check `@connect` before enabling network or cookie access. For example, `@connect co.uk` covers unrelated sites across that suffix. Without `@connect`, HTTP and download grants allow requests to any HTTP(S) destination, including local services.

The library holds up to 32 scripts. Saving code changes pauses the script until you enable it again. After disabling a script, reload open pages to remove code that has already run.

[Editing and organization](docs/USER_GUIDE.md#editing-and-organizing-scripts) · [Installs and updates](docs/USER_GUIDE.md#installing-and-updating-scripts) · [Compatibility and APIs](docs/USER_GUIDE.md#modules-and-userscripts)

## Logs, network capture and MCP

In Chrome and Edge, open **Module Engine** from the toolbar on a website, then open **Log**. The store build shows **Blocked** rows for verified Module Engine rules on that tab. Turn on **Detailed logging** to see new client-blocked URLs in regular tabs until you turn it off or close the browser. **Client** rows can come from other blockers. A request can appear in both views, so their counts cannot be added together.

Open **Modules & scripts → Network** for optional request/response metadata capture. Choose all regular traffic or one regular tab, then **Start new capture**. Filter requests, inspect timing/errors, pause the live view or export filtered JSON. Capture is local, off by default and bounded; it does not collect headers or bodies. See [network capture and its limits](docs/USER_GUIDE.md#network-log).

**MCP** is a sidebar entry as well as a button on Modules & scripts. Approve **Captured network request metadata** to let an agent use `module_engine_get_network_log`. Start capture yourself in a separate Network tab; the MCP tool can only read sanitized metadata. See [network approval and filters](docs/MCP.md#reading-captured-network-requests).

## How it compares

Module Engine combines built-in ad blocking with a userscript manager. You can use either module on its own or run both together. The [project site](https://jasxtd.github.io/Module-Engine/#compare) has more detailed comparisons.

| Extension | Built-in ad blocking | Userscript manager | Chrome and Edge | Firefox | Licence |
| --- | --- | --- | --- | --- | --- |
| **Module Engine** | Yes | Yes | Yes, Manifest V3 | Yes | MIT |
| [Violentmonkey](https://violentmonkey.github.io/) | No | Yes | Yes, Manifest V3 on Chrome | Yes | MIT |
| [Tampermonkey](https://www.tampermonkey.net/) | No | Yes | Yes, Manifest V3 | Yes | Closed source |
| [Greasemonkey](https://github.com/greasemonkey/greasemonkey) | No | Yes | No | Yes | MIT |
| [uBlock Origin](https://github.com/gorhill/uBlock) | Yes | No | Requires Manifest V2 | Yes | GPLv3 |
| [uBlock Origin Lite](https://github.com/uBlockOrigin/uBOL-home) | Yes | No | Yes, Manifest V3 | Yes | GPLv3 |

- **[Dynamic filtering](docs/USER_GUIDE.md#dynamic-filtering).** Match requests by site, destination and resource type. You can block third-party scripts globally and choose **Skip inherited block** on one site. Other filters still apply. [uBlock Origin](https://github.com/gorhill/uBlock/wiki/Dynamic-filtering%3A-rule-syntax) also supports an explicit `allow` action.
- **Page filtering.** Module Engine can [hide a whole card by its “Sponsored” label](docs/USER_GUIDE.md#cosmetic-filtering) and run [supported `##+js` scriptlets](docs/USER_GUIDE.md#scriptlet-filters) from lists or custom rules. uBlock Origin also supports [trusted scriptlets](https://github.com/gorhill/uBlock/wiki/Resources-Library) and, on Firefox, [HTML filtering](https://github.com/gorhill/uBlock/wiki/Static-filter-syntax#html-filters) before the browser parses the page.
- **Filter updates.** Module Engine can receive signed rule updates between releases. When enabled, it checks once at browser startup or extension reload. [uBlock Origin Lite](https://github.com/uBlockOrigin/uBOL-home/wiki/Frequently-asked-questions-%28FAQ%29#when-do-filter-lists-update) ships its rules with each extension update.
- **Userscript compatibility.** Module Engine supports `GM_*` and `GM.*` APIs for storage, requests, notifications and downloads. Use `@run-in` to target regular tabs, private tabs or numbered Firefox containers. Check the [supported grants and metadata](docs/USER_GUIDE.md#modules-and-userscripts) before importing a script.
- **Script sync.** Tampermonkey and Violentmonkey can sync scripts across browsers. In Module Engine, you can transfer scripts and their saved values manually with [Backup & restore](docs/USER_GUIDE.md#backup--restore).

Module Engine converts supported filters from [seven community lists](lists/README.md#community-list-snapshots-browser-only-layer). The maintainer’s pre-push check refreshes EasyList, EasyList China, EasyPrivacy and four uBlock lists (main, Privacy, Badware risks and Quick fixes).

## Browser support and verification

Module Engine supports Chrome and Edge 121 and later, and Firefox 142 and later.

On **16 December 2026**, **957 Node tests**, **311 PowerShell assertions** and **8 Python tests** passed during the security review. The browser suites passed **3,851 checks** using local test pages and isolated profiles on Windows.

| Browser | Checks passed |
| --- | ---: |
| Chrome 159 | 1,296 |
| Edge 159 | 1,296 |
| Firefox 162 | 1,259 |

These checks covered filtering, Strict mode, userscript permissions, private windows, signed list updates and package loading. Counts include repeated checks across browsers. [Test commands and earlier results](docs/VERIFICATION.md)

In a separate Chrome and Edge test, a userscript received an empty control connection and **zero Translator connections**. Tests used fixed server replies to check access and cancellation across all three browsers. Translation quality was outside the test scope. [Translator test details](docs/VERIFICATION.md#local-llm-translation-and-userscripts--14-december-2026)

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
