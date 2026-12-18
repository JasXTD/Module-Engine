/* Conservative English prompt policies; no host verdicts, downloads or telemetry. */
(() => {
  'use strict';
  const actions = 'a,button,[role="button"],input[type="button"],input[type="submit"]';
  const normalize = (value, limit) => typeof value === 'string' && value.length <= limit
    ? value.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase() : '';
  const label = element => normalize(element.localName === 'input' ? element.value : element.textContent || element.getAttribute('aria-label'), 160);
  const installAction = value => /^(?:(?:click|tap) (?:here )?to )?(?:install|update|download|add|enable)\b/.test(value);
  const allowAction = value => /^(?:allow|enable|turn on|yes)(?:$|[ !.,])/.test(value);
  const scamAction = value => typeof value === 'string' && value.length <= 160 &&
    /^(?:verify|confirm|copy|run|continue|complete verification|i'?m (?:not a robot|human)|call|contact|remove|scan|clean|fix|protect|update|download|install|get update)\b/i.test(value);
  const advice = /\b(?:don't|do not|never|avoid|beware|scam|malicious|fake)\b/;

  // Require a specific claim AND a related action. Never inspect clipboard data.
  function scamReason(message, action) {
    const text = normalize(message, 4000), button = normalize(action, 160);
    return text && !advice.test(text) ? scamKind(text, [button]) : '';
  }

  // A dialog can have dozens of actions. Check each claim once per dialog.
  function scamKind(text, buttons) {
    if (!buttons.some(scamAction)) return '';
    const verify = /\b(?:captcha|human|not a robot|security (?:check|verification)|verify (?:your|you))\b/.test(text);
    if (verify && /\b(?:win(?:dows)?(?: key)?\s*\+\s*r|run (?:box|dialog|window)|powershell|terminal|command prompt)\b/.test(text) &&
        /\b(?:paste|ctrl\s*\+\s*v|control\s*\+\s*v|command\s*\+\s*v)\b/.test(text) &&
        buttons.some(button => /^(?:verify|confirm|copy|run|continue|complete verification|i'?m (?:not a robot|human))\b/.test(button))) return 'verification';

    if (/\b(?:your (?:pc|computer|device|system|windows|browser) (?:has been |is )?(?:infected|blocked|locked|compromised|at risk)|(?:virus(?:es)?|threats?|malware) (?:have been |has been )?(?:detected|found)|windows defender (?:security )?(?:alert|warning))\b/.test(text) &&
        buttons.some(button => /^(?:call|contact|remove|scan|clean|fix|protect|download|install)\b/.test(button)) &&
        /\b(?:call|support|toll[- ]free|immediately|right now|remove (?:all |the )?(?:threats|viruses))\b/.test(text + ' ' + buttons.join(' '))) return 'support';

    if (buttons.some(button => /^(?:update|download|install|get update)\b/.test(button)) && /\b(?:chrome|firefox|edge|safari|browser)\b/.test(text) &&
        (/\b(?:critical|urgent|mandatory|required)\b.{0,36}\bupdate\b/.test(text) ||
         /\b(?:outdated|out[- ]of[- ]date|update required)\b/.test(text) && /\b(?:continue|watch|play|access|proceed|immediately)\b/.test(text))) return 'update';
    return '';
  }

  function classify(message, labels) {
    const text = normalize(message, 4000);
    if (!text || !Array.isArray(labels) || labels.length > 64) return [];
    const buttons = labels.map(value => normalize(value, 160));
    // Explanations and warnings are not prompts. Missing a disguised prompt is
    // preferable to removing advice telling someone how to avoid one.
    if (advice.test(text)) return [];
    const notification = buttons.some(allowAction) && (
      /\bnotifications?\b/.test(text) && /\b(?:allow|enable|turn on|subscribe|get|receive)\b/.test(text) ||
      /\b(?:click|press|tap)\s+["']?allow\b/.test(text) && /\b(?:human|robot|continue|watch|download|verify)\b/.test(text)
    );
    const component = /\b(?:codec(?: pack)?|(?:media|video) player|player update|(?:browser )?extension|(?:browser )?add-on|plug-?in)\b/.test(text);
    const gate = /\b(?:to|before you can|in order to)\s+(?:continue|proceed|play|watch|stream|view|download|access|unlock)\b/.test(text) ||
      /\b(?:required|needed|missing|out[- ]of[- ]date|outdated)\b/.test(text) && /\b(?:video|playback|movie|stream|play|watch)\b/.test(text);
    const install = component && gate && buttons.some(installAction);
    const scam = !install && scamKind(text, buttons);
    return [notification && 'notification', install && 'install', scam && 'scam'].filter(Boolean);
  }

  function promptText(scope, click = false) {
    // Keep text boundaries even on closed dialogs. Bound elements as well
    // as text nodes so empty markup cannot turn a click into a full-page walk.
    const walker = scope.ownerDocument.createTreeWalker(scope, click ? 5 : 4);
    const parts = [];
    let node, length = 0, count = 0;
    while ((node = walker.nextNode())) {
      if (++count > 256) return '';
      if (node.nodeType !== 3) continue;
      if (node.parentElement?.closest('script,style,template,noscript')) continue;
      length += node.data.length + 1;
      if (length > 4000) return '';
      parts.push(node.data);
    }
    return parts.join(' ');
  }
  const controls = Object.freeze({ selector: actions, label });
  const policy = kind => Object.freeze({
    small: true,
    ...controls,
    anchor: (element, value = label(element)) => kind === 'notification' ? allowAction(value) : installAction(value) || scamAction(value),
    matches: scope => {
      const buttons = scope.querySelectorAll(actions);
      if (buttons.length > 64) return false;
      const matches = classify(promptText(scope), Array.from(buttons, label));
      return matches.includes(kind) || kind === 'install' && matches.includes('scam');
    }
  });
  globalThis.BlockAdsPrompts = Object.freeze({ classify, controls, promptText, scamAction, scamReason,
    notification: policy('notification'), install: policy('install') });
})();
