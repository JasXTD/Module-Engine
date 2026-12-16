/* Reversible prompt cleanup shared by the bundled page protections. Isolated world only. */
(() => {
  'use strict';
  const protectedContent = 'main,[role="main"],article,shreddit-post,shreddit-comment,form,textarea,[contenteditable="true"]';
  const modalSelector = 'dialog[open],[role="dialog"],[aria-modal="true"],[popover]';
  const overlaySelector = 'dialog,[role="dialog"],[aria-modal="true"],[popover]';
  const mainSelector = 'main,[role="main"]';
  const structure = overlaySelector + ',' + mainSelector;
  const batchElements = 4096, batchRoots = 64, batchActions = 64;
  const maxHidden = 64;
  const text = element => (element.textContent || '').slice(0, 4000).replace(/\s+/g, ' ').trim();
  const parentOf = element => element.parentElement || element.getRootNode().host;
  // Computed values that stop the page from scrolling or receiving input.
  const lockValue = (property, value) => property.startsWith('overflow-') ? /^(hidden|clip)$/.test(value) :
    property === 'position' ? value === 'fixed' : ['pointer-events', 'touch-action'].includes(property) && value === 'none';
  const LOCK_PROPERTIES = ['overflow-x', 'overflow-y', 'pointer-events', 'touch-action', 'position'];

  function create({ document: doc, isAlive = () => true, onProblem = () => {} }) {
    const win = doc.defaultView;
    // Keep named form controls from replacing methods used by the scanner.
    const nativeMatches = win.Element.prototype.matches;
    const query = win.Element.prototype.querySelector;
    const marker = 'data-module-engine-overlay-' + crypto.getRandomValues(new Uint32Array(2)).join('-');
    const hidden = new Map(), styles = new Map(), inert = new Map(), sheets = new Map();
    // Root styles seen while no prompt was hidden and no override was ours.
    // A site's permanent `overflow-x: hidden` or `touch-action: none` is not a
    // prompt lock and must survive the prompt.
    const baseline = new Map();
    let enabled = false, timer = null, rules = [], scanJob = null, rescan = false;
    const css = `[${marker}] { display: none !important; pointer-events: none !important; }`;
    const groups = new Map(), added = new Set(), changed = new Set();
    const indexLimit = 256;
    const indexAttributes = ['role', 'type', 'aria-label', 'value', 'aria-modal', 'popover'];
    let rebuild = true, index = new WeakMap(), observed = new WeakSet();
    const observer = new MutationObserver(records => {
      if (records.length && !records.some(record => record.target.isConnected)) return;
      if (!records.length) rebuild = true;
      collect(records);
      schedule();
    });
    const observe = root => {
      observer.observe(root, { subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['style', 'class', 'inert', 'open', 'hidden', ...indexAttributes, marker] });
      observed.add(root);
    };
    const visible = element => {
      const style = win.getComputedStyle(element);
      return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
    };
    const contains = (outer, inner) => {
      for (let node = inner; node; node = parentOf(node)) if (node === outer) return true;
      return false;
    };
    const promptOwner = (element, prompts) => {
      for (let node = element; node; node = parentOf(node)) if (prompts.has(node)) return node;
      return null;
    };
    const safe = element => element !== doc.documentElement && element !== doc.body && element !== doc.head &&
      !nativeMatches.call(element, protectedContent) && !query.call(element, protectedContent) && !element.shadowRoot?.querySelector(protectedContent);

    // The policies select controls by tag, role or type and read their labels.
    // Re-index just new subtrees and the ancestors whose text could have changed.
    // A burst beyond the queue budget gets a full scan, never a partial index.
    function collect(records) {
      if (rebuild) return;
      if (records.length > indexLimit) { rebuild = true; return; }
      for (const record of records) {
        if (record.type === 'attributes' && !indexAttributes.includes(record.attributeName)) continue;
        const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        if (target) changed.add(target);
        if (changed.size > indexLimit) { rebuild = true; return; }
        if (record.type !== 'childList') continue;
        if (record.addedNodes.length > indexLimit) { rebuild = true; return; }
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) added.add(node);
          if (added.size > indexLimit) { rebuild = true; return; }
        }
      }
    }

    function indexElement(node, selector) {
      if (!nativeMatches.call(node, selector)) { index.delete(node); return; }
      // With one action group a match outside the structural selectors
      // already identifies a control. A dialog or main may itself be one.
      const structural = nativeMatches.call(node, structure);
      const policies = [];
      for (const [actions, group] of groups) {
        if ((structural || groups.size > 1) && !nativeMatches.call(node, actions)) continue;
        // The live value of an input can change without any DOM mutation.
        if (node.localName === 'input') { policies.push(...group); continue; }
        // Share the normalized text only for this element in this pass.
        const label = group[0].label, value = label?.(node);
        for (const rule of group) if (rule.anchor(node, rule.label === label ? value : undefined)) policies.push(rule);
      }
      const modal = structural && nativeMatches.call(node, overlaySelector), main = structural && nativeMatches.call(node, mainSelector);
      if (policies.length || modal || main) index.set(node, { policies, modal, main });
      else index.delete(node);
    }

    // Only commit repairs after the last batch. Mutations behind the cursor
    // accumulate separately for a follow-up pass, without restarting this one.
    function* discover() {
      collect(observer.takeRecords());
      // Expand once per batch. Set iteration visits each shared ancestor once.
      if (!rebuild) for (const node of changed) {
        if (node.parentElement) changed.add(node.parentElement);
        if (changed.size > indexLimit) { rebuild = true; break; }
      }
      const inserted = new Set(added), dirty = new Set(changed);
      const roots = new Map([[doc, rebuild]]);
      if (rebuild) index = new WeakMap();
      added.clear(); changed.clear(); rebuild = false;
      const selector = [structure, ...groups.keys()].join(',');
      const modals = [], mains = [], matches = new Map(), overlays = new Map();
      let elements = 0, components = 0, actions = 0, yielded = false;
      // A live iterator survives removal of its current node while suspended.
      // Still look for open roots on unchanged hosts, since attaching a root
      // does not necessarily generate a mutation in the host document.
      for (const [root, reindex] of roots) {
        if (components === batchRoots) {
          yielded = true;
          yield;
          elements = components = actions = 0;
          overlays.clear();
        }
        components++;
        if (root !== doc && !root.host.isConnected) continue;
        const fresh = !observed.has(root);
        if (fresh) observe(root);
        const full = fresh || reindex;
        const walker = doc.createNodeIterator(root, 1);
        let node, branch = null;
        while ((node = walker.nextNode())) {
          if (!full && inserted.size) {
            if (branch && !branch.contains(node)) branch = null;
            if (!branch && inserted.has(node)) branch = node;
          }
          const shadow = node.shadowRoot;
          if (shadow && !roots.has(shadow)) roots.set(shadow, full || Boolean(branch));
          if (full || branch || dirty.has(node)) indexElement(node, selector);
          const entry = index.get(node);
          if (entry) {
            if (entry.modal) modals.push(node);
            if (entry.main) mains.push(node);
            let candidate = false;
            for (const rule of entry.policies) {
              if (!rule.anchor(node)) continue;
              if (!candidate && !overlayAncestor(node, overlays)) break;
              candidate = true;
              const popup = popupFor(node, rule);
              if (popup && matches.size < maxHidden) matches.set(popup, { rule, anchor: node });
            }
            if (candidate) actions++;
          }
          if (++elements >= batchElements || actions >= batchActions) {
            yielded = true;
            yield;
            elements = components = actions = 0;
            overlays.clear();
          }
        }
      }
      return { modals, mains, matches, yielded };
    }

    // Cheap pre-check before the text policy: only an action inside a fixed or
    // dialog-like container can belong to a prompt. Ordinary page controls such
    // as product-grid "Add to cart" buttons must not spend the candidate budget.
    function overlayAncestor(anchor, cache) {
      for (let node = anchor, depth = 0; node && depth < 10; node = parentOf(node), depth++) {
        if (node === doc.documentElement || node === doc.body) return false;
        let overlay = cache.get(node);
        if (overlay === undefined) cache.set(node, overlay = nativeMatches.call(node, overlaySelector) || win.getComputedStyle(node).position === 'fixed');
        if (overlay) return true;
      }
      return false;
    }

    function popupFor(anchor, rule) {
      let result = null;
      for (let node = anchor, depth = 0; node && depth < 10; node = parentOf(node), depth++) {
        if (!safe(node)) break;
        const scope = node.shadowRoot || node;
        if (!rule.matches(scope)) continue;
        const style = win.getComputedStyle(node), box = node.getBoundingClientRect();
        const overlay = nativeMatches.call(node, overlaySelector) || style.position === 'fixed' &&
          box.width >= (rule.small ? 200 : win.innerWidth * 0.4) && box.height >= (rule.small ? 60 : Math.min(200, win.innerHeight * 0.25));
        if (overlay && (visible(node) || hidden.has(node))) result = node;
      }
      return result;
    }

    function hide(element, owner = null, rule = null) {
      let record = hidden.get(element);
      // Ancillary scrims and nested dialogs share the same ownership budget.
      // Leave excess elements alone and retry when a slot is freed.
      if (!record && hidden.size >= maxHidden) return;
      if (!record) record = { modal: nativeMatches.call(element, 'dialog:modal'), open: element.localName === 'dialog' && element.open,
        popover: nativeMatches.call(element, ':popover-open'), owner, rule };
      if (rule) { record.rule = rule; record.owner = null; }
      // display:none alone leaves a modal dialog's native inertness active.
      if (element.localName === 'dialog' && element.open) element.close();
      if (nativeMatches.call(element, ':popover-open')) element.hidePopover();
      const root = element.getRootNode();
      let sheet = sheets.get(root);
      if (!sheet?.isConnected) {
        sheet = doc.createElement('style'); sheet.textContent = css;
        (root === doc ? doc.head || doc.documentElement : root).append(sheet);
        sheets.set(root, sheet);
      }
      if (sheet.textContent !== css) sheet.textContent = css;
      element.setAttribute(marker, '');
      hidden.set(element, record);
    }

    function restoreHidden(element, record) {
      element.removeAttribute(marker);
      if (!element.isConnected) return;
      if (record.open && !element.open) {
        if (record.modal) element.showModal();
        else element.show();
      }
      if (record.popover && element.hasAttribute('popover') && !nativeMatches.call(element, ':popover-open')) element.showPopover();
    }

    function setStyle(element, property, value) {
      let properties = styles.get(element);
      if (!properties) styles.set(element, properties = new Map());
      const saved = properties.get(property);
      const current = element.style.getPropertyValue(property), priority = element.style.getPropertyPriority(property);
      // A page edit after our last write becomes the new value to restore.
      if (!saved || current !== saved.value || priority !== 'important') properties.set(property, { before: current, priority, value });
      element.style.setProperty(property, value, 'important');
    }

    function restoreLocks(detached = false) {
      for (const [element, properties] of styles) {
        const owned = new Set();
        for (const [property, saved] of properties) {
          if (element.style.getPropertyValue(property) !== saved.value || element.style.getPropertyPriority(property) !== 'important') continue;
          owned.add(property);
          // Once the prompt is removed, do not reinstall its orphaned lock.
          if (detached) element.style.removeProperty(property);
          else if (saved.before) element.style.setProperty(property, saved.before, saved.priority);
          else element.style.removeProperty(property);
        }
        // Read every value before reapplying any override: overflow-x depends on overflow-y.
        const style = detached && owned.size && element.isConnected ? win.getComputedStyle(element) : null;
        const computed = Object.fromEntries(LOCK_PROPERTIES.map(property => [property, style?.getPropertyValue(property) || '']));
        for (const [property, saved] of properties) {
          // A leftover lock class keeps vertical scrolling locked. Horizontal
          // clipping or disabled touch panning alone is usually the site's layout.
          const classLock = owned.has(property) && lockValue(property, computed[property]) &&
            (!['overflow-x', 'touch-action'].includes(property) || lockValue('overflow-y', computed['overflow-y']));
          if (classLock) {
            // A leftover class can still lock the page after the prompt leaves.
            // Keep our override until that class changes, another modal opens,
            // or page hiding is paused; never remove the page's own classes.
            element.style.setProperty(property, saved.value, 'important');
            saved.before = ''; saved.priority = '';
          } else properties.delete(property);
        }
        if (!properties.size) styles.delete(element);
      }
      for (const [element, value] of inert) if (!element.hasAttribute('inert') && !detached) element.setAttribute('inert', value);
      inert.clear();
    }

    // Record root styles only while nothing is hidden or overridden by us and no
    // other modal is open, so the snapshot is the page's own resting state.
    function recordBaseline() {
      baseline.clear();
      for (const element of [doc.documentElement, doc.body].filter(Boolean)) {
        const style = win.getComputedStyle(element);
        baseline.set(element, Object.fromEntries(LOCK_PROPERTIES.map(property => [property, style.getPropertyValue(property)])));
      }
    }

    function unlock(mains) {
      for (const element of [doc.documentElement, doc.body].filter(Boolean)) {
        const style = win.getComputedStyle(element), resting = baseline.get(element);
        const locked = property => lockValue(property, style.getPropertyValue(property));
        // Common permanent layout values (hiding horizontal overflow, maps and
        // games disabling touch panning) are kept when the page already had them
        // at rest. Vertical, pointer and fixed-body locks are always released:
        // a deceptive page can apply them before it inserts its prompt.
        const layout = property => Boolean(resting && lockValue(property, resting[property]));
        const vertical = locked('overflow-y');
        if (vertical) setStyle(element, 'overflow-y', 'auto');
        // Clipping only the horizontal axis does not stop scrolling.
        if (vertical && locked('overflow-x') && !layout('overflow-x')) setStyle(element, 'overflow-x', 'auto');
        if (locked('pointer-events')) setStyle(element, 'pointer-events', 'auto');
        if (locked('touch-action') && !layout('touch-action')) setStyle(element, 'touch-action', 'auto');
        if (locked('position')) {
          const offset = /^-\d+(\.\d+)?px$/.test(style.top) ? -parseFloat(style.top) : win.scrollY;
          setStyle(element, 'position', 'static');
          setStyle(element, 'top', 'auto');
          win.scrollTo(win.scrollX, offset);
        }
      }
      // Only document roots and the main content's ancestors, never arbitrary
      // inert widgets. Some layouts have no semantic main element.
      const contentRoots = new Set([doc.documentElement, doc.body].filter(Boolean));
      for (const main of mains) {
        if (!main.isConnected || !nativeMatches.call(main, mainSelector)) continue;
        for (let node = main; node; node = parentOf(node)) contentRoots.add(node);
      }
      for (const node of contentRoots) if (node.hasAttribute('inert')) { inert.set(node, node.getAttribute('inert')); node.removeAttribute('inert'); }
    }

    function scan() {
      timer = null;
      if (!enabled) return;
      if (!isAlive()) { clear(); return; }
      try {
        scanJob ??= discover();
        const step = scanJob.next();
        if (!step.done) {
          timer = setTimeout(scan, 0);
          return;
        }
        scanJob = null;
        const { modals, mains, matches, yielded } = step.value;
        const desired = new Map();
        for (const [element, properties] of styles) if (!element.isConnected) {
          for (const [property, saved] of properties) if (element.style.getPropertyValue(property) === saved.value && element.style.getPropertyPriority(property) === 'important') {
            if (saved.before) element.style.setProperty(property, saved.before, saved.priority);
            else element.style.removeProperty(property);
          }
          styles.delete(element);
        }
        for (const [element, value] of inert) if (!element.isConnected) {
          if (!element.hasAttribute('inert')) element.setAttribute('inert', value);
          inert.delete(element);
        }
        for (const [root, sheet] of sheets) if (root !== doc && !root.host.isConnected) { sheet.remove(); sheets.delete(root); }
        // Closed native modals have no rectangle. Keep ownership only while the
        // same policy still matches. Keep these slots ahead of new candidates.
        for (const [element, record] of hidden) if (record.rule && element.isConnected && safe(element) &&
          record.rule.matches(element.shadowRoot || element)) {
          desired.set(element, record.rule);
        }
        // A page can move a button or reuse a dialog between batches, even
        // without a mutation event (for example, a scripted input value).
        for (const [popup, { rule, anchor }] of matches) {
          if (desired.size >= maxHidden) break;
          if (desired.has(popup) || !popup.isConnected || !anchor.isConnected || popup.ownerDocument !== doc) continue;
          if (yielded && (!nativeMatches.call(anchor, rule.selector) || !rule.anchor(anchor) || popupFor(anchor, rule) !== popup)) continue;
          desired.set(popup, rule);
        }
        const isOtherModal = element => element.isConnected && nativeMatches.call(element, modalSelector) &&
          !promptOwner(element, desired) && visible(element) &&
          (nativeMatches.call(element, ':modal,:popover-open,[role="dialog"]') || element.getAttribute('aria-modal') === 'true');
        // A login or other legitimate dialog can open behind the cursor.
        // Check direct changes now. Leave page locks alone until the queued
        // pass can check any newly inserted subtrees and oversized bursts.
        const otherModal = modals.some(isOtherModal) || rescan && ([...changed].some(isOtherModal) || [...added].some(isOtherModal));
        const deferUnlock = rescan && (rebuild || [...added].some(node => node.isConnected && (node.childElementCount || node.shadowRoot)));
        // A separate adjacent scrim must be empty, explicitly decorative and
        // cover the viewport. Never sweep up generic overlays elsewhere.
        const scrims = new Map();
        if (!otherModal) for (const popup of desired.keys()) for (const sibling of [popup.previousElementSibling, popup.nextElementSibling]) {
          if (!sibling || sibling.getAttribute('aria-hidden') !== 'true' || text(sibling) || sibling.children.length) continue;
          const box = sibling.getBoundingClientRect();
          if (win.getComputedStyle(sibling).position === 'fixed' && box.width >= win.innerWidth * 0.9 && box.height >= win.innerHeight * 0.9) {
            scrims.set(sibling, popup);
          }
        }
        for (const [element, record] of hidden) if (desired.size < maxHidden && !desired.has(element) &&
          record.owner && desired.has(record.owner) && element.isConnected && !otherModal &&
          (contains(record.owner, element) || element.getAttribute('aria-hidden') === 'true' && !text(element) && !element.children.length)) desired.set(element, null);
        for (const element of hidden.keys()) if (!desired.has(element)) {
          // Reused dialogs belong to the page again; do not reopen old contents.
          element.removeAttribute(marker); hidden.delete(element);
        }
        if (!desired.size) {
          restoreLocks(!otherModal);
          for (const sheet of sheets.values()) sheet.remove();
          sheets.clear();
          if (!otherModal && !styles.size && !hidden.size) recordBaseline();
          return;
        }
        // Reserve space for confirmed prompts before closing nested native
        // modals or hiding decorative siblings.
        for (const [popup, rule] of desired) hide(popup, null, rule);
        for (const dialog of modals) if (!hidden.has(dialog) && dialog.isConnected && nativeMatches.call(dialog, 'dialog[open],[popover]')) {
          const owner = promptOwner(parentOf(dialog), desired);
          if (owner) hide(dialog, owner);
        }
        for (const [sibling, popup] of scrims) if (hidden.has(popup)) hide(sibling, popup);
        if (otherModal) restoreLocks();
        else if (!deferUnlock) unlock(mains);
      } catch (error) {
        clear(); onProblem(error);
      } finally {
        // Keep label changes caused synchronously by a repair for the next
        // scan, without scheduling a loop from our own style/marker writes.
        if (enabled && !scanJob) {
          collect(observer.takeRecords());
          if (rescan) { rescan = false; schedule(); }
        }
      }
    }

    function schedule() {
      // One scan per mutation burst; no page polling or synthetic input events.
      if (!enabled) return;
      if (scanJob) rescan = true;
      else if (timer === null) timer = setTimeout(scan, 50);
    }
    function clear() {
      enabled = false;
      rules = [];
      groups.clear(); added.clear(); changed.clear(); rebuild = true;
      scanJob = null; rescan = false;
      index = new WeakMap(); observed = new WeakSet();
      observer.disconnect();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      restoreLocks();
      for (const sheet of sheets.values()) sheet.remove();
      sheets.clear();
      for (const [element, record] of hidden) restoreHidden(element, record);
      hidden.clear();
    }
    function setRules(next) {
      if (rules.length === next.length && rules.every((rule, i) => rule === next[i])) return;
      // Restore removed policies before re-evaluating the survivors. One engine
      // owns scroll/inert repairs, so overlapping protections cannot race.
      clear();
      rules = next.slice();
      for (const rule of rules) {
        if (!groups.has(rule.selector)) groups.set(rule.selector, []);
        groups.get(rule.selector).push(rule);
      }
      enabled = rules.length > 0;
      if (enabled) scan();
    }
    return Object.freeze({ setRules, clear });
  }
  globalThis.BlockAdsOverlays = Object.freeze({ create });
})();
