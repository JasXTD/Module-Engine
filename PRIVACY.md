# Module Engine privacy policy

Updated 13 December 2026 for Module Engine 1.9.5 and its optional local helpers.

Module Engine requires no account and has no project telemetry or analytics. Its core features work without sending your settings, scripts or browsing activity to the developer. The optional connections described below have separate controls.

## Translation

Translator is off by default. The two browser engines process text on device. The browser may download language files. Module Engine asks before requesting a download for the browser's built-in LLM.

If you choose **Local LLM server**, **Test & save** sends the sample “Hola” to your local app. The extension saves its loopback address, model ID and a random connection identifier in local browser storage. Translation sends selected text or page passages, language instructions and the model ID to that app. Automatic translation includes new passages on the authorized site. Requests exclude cookies, browsing metadata such as page URLs, and API keys. The passages themselves may contain sensitive details or links. This option is unavailable in private tabs. Firefox requests website content permission where supported.

Only use a local server and model you trust. Allowing the extension’s origin can also permit requests from userscripts with network grants that cover that address. Translator’s site approvals only apply to Translator. Other software on the computer could listen on the same port, and the server may retain text or forward it to a cloud provider. Replacing or forgetting the server stops active server translations and removes their saved site and tab choices. It cannot retract previously sent text.

Module Engine does not save translation history. In **Local LLM server** mode, **Translate page once** takes a snapshot of readable text and places the results on the page. The site and its scripts can read those results, just as they can read in-page translations from the browser engines. Module Engine keeps originals in memory for restoration. A single pass does not monitor changes or authorize future pages.

**Private translation**, **Translate selection** and **Select A to B** send the requested text to the same local app and display the result in a separate extension tab that the source website cannot read. Reloading that tab does not repeat the request. Highlighting text alone sends nothing to the server.

**Auto-translate this site with local LLM** is off by default. Enabling it lets the site supply new text for translation while its tab is visible. To limit in-page server requests across tabs, the extension stores request times and input lengths in browser session storage. These records contain no text or site names.

For faster updates within the same document, page translation briefly reuses the model session and up to 256 short translations in memory. The cache clears after 30 seconds of inactivity, when page translation stops or when you leave the document. It is never shared with other pages or saved to browser storage.

For tab-specific translation, extension session storage keeps the tab ID, site origin (protocol, hostname and port), engine, languages and whether to translate subsequent pages automatically. Leaving the origin, closing the tab or disabling Translator clears the tab's choices.

If you choose **Always translate this site** or **Auto-translate this site with local LLM**, the extension saves that exact origin, engine and language pair in local browser storage for future visits. Server approvals also identify the saved connection. Private tabs neither save nor use these site defaults. **Restore original** pauses automatic translation in the current tab. Turn off the site switch or **Translator** to remove the saved site. The browser also stores your **Show translation notifications** preference locally. These settings exclude page paths, query strings and page text.

## Page protection

Scam and invisible frame checks run locally. The account access warning checks the requested permissions in the current authorization URL locally. These guards do not store or send the page text, account permission list or clipboard contents. The clipboard guard blocks scripted writes without reading your clipboard. Sites selected for Maximum Protection or Lockdown are stored with your extension settings and can be included in settings backups.

## Data kept in your browser

With a tab data grant, an isolated userscript can store an object for each tab in browser session storage. With the separate getTabs grant, it can read its saved objects and their tab IDs across matching sites. Regular tabs, private tabs and Firefox containers stay separate. Tab data is excluded from backups and expires on tab close, script disable or replacement, module shutdown or browser session end.

For a manual userscript run, the extension stores the script, tab and document identifiers and a one-way digest of the current authorization in browser session storage. This allows it to check later helper calls and prevent duplicate runs. The record excludes the page URL and text. A userscript notification can open a web link or select its sending tab when you click it. Cross-origin notification links require a matching `@connect` declaration.

Settings, custom filters, userscript source, cached dependencies, script values and activity records are stored locally in the browser. Both the Log and network capture exclude private-tab observations. Userscript errors from private or unidentified tabs are excluded from MCP diagnostics. Userscript downloads are unavailable in private tabs to prevent saves in regular download history. Optional network capture is off by default and records bounded request metadata, such as URLs, timing and errors. It does not capture request headers or bodies.

In Chrome and Edge store builds, opening the toolbar popup checks the current tab’s rule matches. The Log records the current site's hostname, tab ID, time, rule ID and blocking list. Detailed logging is a separate option that starts off. If enabled, it records client-blocked URLs, request types and initiating sites from regular tabs for this browser session. Credentials, query strings and fragments are removed, but paths may contain private information. These optional URL observations are excluded from MCP activity logs. The Log holds up to 1,000 entries locally. Turn off Detailed logging to stop new observations and use Clear log to remove existing entries.

## Downloads and userscripts

Enabled ad-list updates contact the project’s GitHub feed once per browser launch or extension reload, or when you select **Check for updates**. Requests omit cookies and the referrer. The maintainer’s push hook contacts the list publishers. Script installation and enabled update checks contact the script's configured hosts. Preparing dependencies downloads the resources named by the script. These hosts receive normal connection information, including your IP address. The extension's list updates, script update checks and dependency downloads omit cookies and referrer information.

While protection and **Reported Threats** are on, the extension checks the project's signed list on `raw.githubusercontent.com` once on browser launch or extension reload. You can also request a check on the Rules page. GitHub receives the feed file requests and your IP address. Each check uses the same four file addresses for everyone. Visited sites and browsing history stay on your device.

Enabled userscripts can read or change matching pages and may transmit information according to their code and granted access. Some helpers permit scoped cookie access or authenticated network requests. Review scripts, dependencies, site matches and requested permissions before enabling them. Third-party scripts and services have their own privacy practices.

The optional `GM_audio` or `GM.audio` grant lets an isolated script in the top frame observe whether its tab is audible or muted and change its mute state. It cannot read audio samples. The `@run-in` directive limits where a script runs. Scripts can infer that their allowed browsing context matched. Only grant private browsing access to scripts you trust. Passing a Blob or File as a local download or request target reads its bytes locally. A script with network access can still choose to upload data.

With `GM_infoContext`, an isolated script can identify private browsing and its Firefox container ID. The `window.postMessage` grant shares messages with other opted-in scripts on the same origin and in the same browsing context. Private-window creation and closing or focusing the current tab need separate grants and recent user activation.

## Optional MCP sharing

MCP is disconnected until you pair a local client and approve the information it may access. Depending on those scopes, shared information can include extension status, script source and metadata, diagnostic logs and captured network request metadata. Your client may forward it to its configured AI provider, whose privacy and retention practices also apply.

If you enable named calls on the server, approve them in MCP and share a particular document, the client can invoke its registered handlers. They may use the script's grants and return private data, including page content. Module Engine keeps a maximum of eight recent results and reports in memory per share. Stop sharing to revoke access and clear them. Previously started actions may still finish. Private and embedded documents cannot be shared.

Firefox requests optional data-sharing permission before connecting. Declining leaves MCP disconnected while the blocker and userscript manager remain available. Disconnecting, closing the connected extension page or revoking permission stops further sharing; it does not retract information already received by a client or service. See the [MCP guide](docs/MCP.md) for scopes and session controls.

## Backups and local helpers

Backup exports are unencrypted JSON files saved to a location you choose. They can contain script source, saved values and other private information. Module Engine does not upload them. Protect or delete exported files yourself; they remain separate from the browser's stored data.

The optional external-editor helper reads only the script file you select and transfers its contents to the extension after pairing. It does not browse directories, write files or execute scripts. Local helpers are not installed or started automatically.

## Your controls

You can disable updates or modules, remove scripts, clear logs, stop network capture and disconnect local helpers. Browser settings also let you remove the add-on and its data. Copies you export or share with third parties must be managed separately. Disabling a script stops future execution and live helper access; reload open pages to remove code that has already run.

## Website and support

The project website contains no analytics scripts or external page assets. It is hosted on GitHub Pages, where GitHub handles requests under its [privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).

For questions, open a [GitHub issue](https://github.com/JasXTD/Module-Engine/issues). Issues are public: do not include credentials, private backups or personal browsing logs. Information you choose to post there is handled by GitHub and is visible to the project's maintainers and other visitors.
