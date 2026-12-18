/* Explicit runtime inventory shared by release and native test packages. */
'use strict';
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '..');
// Never infer a release input from a directory listing or a downloaded catalog.
// Keep source archives without a .git directory buildable too.
const group = (dir, names) => names.trim().split(/\s+/).map(name => dir + '/' + name);
const files = Object.freeze([
  'manifest.json', 'LICENSE', 'docs/MCP.md',
  ...group('lists/community', 'ublock-filters.txt ublock-privacy.txt ublock-badware.txt ublock-quick-fixes.txt'),
  'vendor/acorn/acorn.js', 'vendor/acorn/LICENSE',
  'vendor/publicsuffix/LICENSE', 'vendor/publicsuffix/provenance.json', 'vendor/publicsuffix/suffixes.js',
  ...group('icons', 'icon16.png icon48.png icon128.png'),
  ...group('rules', 'ad-list-update.json ads.json community-cosmetic.json community-generic-excepted.css community-generic.css ' +
    'community-info.json community.json malware.json reviewed-domains.json site-ad-hosts-info.json threat-evidence.json threat-policy.json threats.json trackers.json'),
  'src/appearance/website-theme.js',
  ...group('src/background', 'background.js backup-runtime.js community-updates.js debug-runtime.js modules.js network-log.js threat-updates.js'),
  ...group('src/blocking', 'buttons.js clipboard-guard.js community-lists.js content.js cosmetic.js evidence.js flags.js generic-static.js lockdown.js network.js notification-guard.js ' +
    'overlays.js picker-core.js picker.js popups.js procedural.js prompts.js reddit.js scriptlets.js strict-guard.js youtube-fallback.js youtube.js'),
  ...group('src/shared', 'appearance-settings.js backup.js debug-protocol.js page-requests.js shared.js translator-server.js update-config.js'),
  ...group('src/translator', 'page.js translation.js'),
  ...group('src/userscripts', 'clipboard.html clipboard.js userscripts-actions.js userscripts-core.js userscripts-lint.js userscripts-matching.js ' +
    'userscripts-network.js userscripts-offscreen.js userscripts-page.js userscripts-runtime.js userscripts-updates.js userscripts-xhr.js'),
  ...['appearance', 'backup', 'log', 'manager', 'network', 'popup'].flatMap(page =>
    ['css', 'html', 'js'].map(ext => 'src/ui/' + page + '/' + page + '.' + ext)),
  ...group('src/ui/lists', 'lists.html lists.js'),
  ...group('src/ui/manager', 'userscripts-completion.js userscripts-editor-worker.js userscripts-editor.js userscripts-external.js'),
  ...group('src/ui/mcp', 'debug.css debug.html debug.js'),
  'src/ui/popup/translator.js',
  ...group('src/ui/shared', 'navigation.js script-review.css script-review.js theme.js ui.css'),
  ...group('src/ui/translator', 'reader.css reader.html reader.js')
]);
for (const file of files) {
  const target = path.join(root, file);
  let current = root;
  for (const part of file.split('/')) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error('Extension packages cannot follow links: ' + file);
    if (current === target ? !stat.isFile() : !stat.isDirectory()) throw new Error('Unexpected extension package entry: ' + file);
  }
}
module.exports = { files };
