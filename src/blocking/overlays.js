/* Reversible prompt cleanup shared by the bundled page protections. Isolated world only. */
(() => {
  'use strict';
  const protectedContent = 'main,[role="main"],article,shreddit-post,shreddit-comment,form,textarea,[contenteditable="true"]';
  const modalSelector = 'dialog[open],[role="dialog"],[aria-modal="true"],[popover]';
  const overlaySelector = 'dialog,[role="dialog"],[aria-modal="true"],[popover]';
  const mainSelector = 'main,[role="main"]';
  const structure = overlaySelector + ',' + mainSelector;
  const batchElements = 1024, batchRoots = 32, batchActions = 32, batchHosts = 4096;
  const batchMs = 3;
  // Standard HTML shadow hosts, plus custom elements (names containing '-').
  const shadowTags = new Set('article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span'.split(' '));
  const maxHidden = 64;
  const text = element => (element.textContent || '').slice(0, 4000).replace(/\s+/g, ' ').trim();
  // Computed values that stop the page from scrolling or receiving input.
  const lockValue = (property, value) => property.startsWith('overflow-') ? /^(hidden|clip)$/.test(value) :
    property === 'position' ? value === 'fixed' : ['pointer-events', 'touch-action'].includes(property) && value === 'none';
  const LOCK_PROPERTIES = ['overflow-x', 'overflow-y', 'pointer-events', 'touch-action', 'position'];

  function create({ document: doc, isAlive = () => true, onProblem = () => {} }) {
    const win = doc.defaultView;
    // Keep named form controls from replacing methods used by the scanner.
    const nativeMatches = win.Element.prototype.matches;
    const query = win.Element.prototype.querySelector;
    const rootOf = win.Node.prototype.getRootNode;
    const parent = Object.getOwnPropertyDescriptor(win.Node.prototype, 'parentElement').get;
    const parentOf = element => parent.call(element) || rootOf.call(element).host;
    const marker = 'data-module-engine-overlay-' + crypto.getRandomValues(new Uint32Array(2)).join('-');
    const hidden = new Map(), styles = new Map(), inert = new Map(), sheets = new Map();
    // Root styles seen while no prompt was hidden and no override was ours.
    // A site's permanent `overflow-x: hidden` or `touch-action: none` is not a
    // prompt lock and must survive the prompt.
    const baseline = new Map();
    let enabled = false, maximum = false, timer = null, rules = [], scanJob = null, rescan = false;
    let guardFrames = false, hasFrames = false;
    const frameEvents = ['transitionend', 'transitioncancel', 'animationend', 'animationcancel'];
    const protectedFrames = new Set();
    const now = () => win.performance?.now() ?? 0;
    const css = `[${marker}] { display: none !important; pointer-events: none !important; }`;
    const groups = new Map(), added = new Set(), changed = new Set();
    const queueLimit = 2048, parentStepLimit = 32768;
    const indexAttributes = ['role', 'type', 'aria-label', 'value', 'aria-modal', 'popover'];
    const index = new Map(), hosts = new Set();
    let rebuild = true, removed = false, observed = new WeakSet(), recheck = new WeakSet();
    const inPage = node => {
      // A light-DOM root already tells us both connection and document.
      // An observed shadow root can outlive its host's time on this page.
      const root = rootOf.call(node);
      return root === doc || (observed.has(root) && node.isConnected && node.ownerDocument === doc);
    };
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
      // Bound a callback's work even when the same elements move repeatedly.
      if (records.length > queueLimit) { rebuild = true; return; }
      let remaining = queueLimit, removalBudget = queueLimit;
      for (const record of records) {
        if (record.type === 'attributes' && !indexAttributes.includes(record.attributeName)) continue;
        const target = record.target.nodeType === 1 ? record.target : parent.call(record.target);
        const children = record.type === 'childList';
        if (children && !removed) {
          const gone = record.removedNodes;
          const count = gone?.length || 0;
          removalBudget -= count;
          if (removalBudget < 0) removed = true;
          for (let i = 0; !removed && i < count; i++) removed = gone[i].nodeType === 1;
        }
        // A queued branch will be read in its current state, including any
        // later labels and descendants. Removals still require pruning.
        if (target && added.has(target)) continue;
        // Text alone cannot turn a plain wrapper into a control. A role,
        // type or other selector attribute change can, even during a scan.
        if (target) {
          changed.add(target);
          if (record.type === 'attributes') recheck.add(target);
        }
        if (changed.size > queueLimit) { rebuild = true; return; }
        if (!children) continue;
        const nodes = record.addedNodes, count = nodes.length;
        remaining -= count;
        if (remaining < 0) { rebuild = true; return; }
        for (let i = 0; i < count; i++) {
          const node = nodes[i];
          if (node.nodeType === 1) added.add(node);
          if (added.size > queueLimit) { rebuild = true; return; }
        }
      }
    }

    function indexElement(node, selector) {
      if (!nativeMatches.call(node, selector)) { index.delete(node); recheck.delete(node); return; }
      if (guardFrames && node.localName === 'iframe') {
        index.set(node, { frame: true });
        return;
      }
      // Keep all potential controls here, even those with ordinary labels.
      // The index below holds only live candidates and structural elements.
      recheck.add(node);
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

    // Keep this hot loop out of the discovery generator. A large player can
    // have thousands of potential hosts even on a progress-only update.
    function checkHosts(cursor, roots, prune, deadline) {
      for (let count = 1; count <= batchHosts; count++) {
        const host = cursor.next().value;
        if (!host) return true;
        if (prune && !inPage(host)) hosts.delete(host);
        else {
          const shadow = host.shadowRoot;
          if (shadow) { roots.add(shadow); hosts.delete(host); }
        }
        if (count % 256 === 0 && now() >= deadline) return false;
      }
      return false;
    }

    // Only commit repairs after the last batch. Mutations behind the cursor
    // accumulate separately for a follow-up pass, without restarting this one.
    function* discover() {
      let deadline = now() + batchMs;
      collect(observer.takeRecords());
      // Snapshot before the first yield. New mutations belong to the next
      // pass, including changes to nodes already behind the cursor.
      let full = rebuild, yielded = false;
      const roots = new Set(full ? undefined : added), dirty = new Set(full ? undefined : changed);
      const prune = removed;
      added.clear(); changed.clear(); rebuild = removed = false;
      // Expand shared label ancestors once. Deduplicate inserted branches
      // without doing unlimited parent walks on a deeply nested document.
      let steps = 0;
      for (const node of dirty) {
        const ancestor = parent.call(node);
        if (ancestor && !roots.has(ancestor)) dirty.add(ancestor);
        if (dirty.size > queueLimit) { full = true; break; }
        if (++steps % 64 === 0 && now() >= deadline) {
          yielded = true;
          yield;
          deadline = now() + batchMs;
        }
      }
      for (const node of roots) {
        if (full) break;
        let ancestor = node;
        do {
          if (++steps > parentStepLimit) { full = true; break; }
          if (steps % 64 === 0 && now() >= deadline) {
            yielded = true;
            yield;
            deadline = now() + batchMs;
          }
          ancestor = parent.call(ancestor);
        } while (ancestor && !roots.has(ancestor));
        if (ancestor || !inPage(node)) roots.delete(node);
      }
      if (full) {
        index.clear(); hosts.clear(); dirty.clear();
        roots.clear(); roots.add(doc);
      }
      const frameTargets = guardFrames ? new Set() : null;
      const selector = [structure, ...groups.keys()].join(',') + (guardFrames ? ',iframe' : '');
      const modals = [], mains = [], matches = new Map(), overlays = new Map();
      let elements = 0, components = 0, actions = 0;
      // attachShadow on an existing element need not produce a mutation.
      // Check just potential hosts, without walking their unchanged trees.
      const cursor = hosts.values();
      while (!checkHosts(cursor, roots, prune, deadline)) {
        yielded = true;
        yield;
        deadline = now() + batchMs;
      }
      // A live iterator survives removal of its current node while suspended.
      for (const root of roots) {
        if (components === batchRoots) {
          yielded = true;
          yield;
          deadline = now() + batchMs;
          elements = components = 0;
        }
        components++;
        if (root !== doc && (!root.isConnected || root.ownerDocument !== doc)) continue;
        if (root.nodeType !== 1 && !observed.has(root)) observe(root);
        const walker = doc.createNodeIterator(root, 1);
        let node;
        while ((node = walker.nextNode())) {
          dirty.delete(node);
          indexElement(node, selector);
          const tag = node.localName;
          if (typeof tag === 'string' && (shadowTags.has(tag) || tag.includes('-'))) {
            const shadow = node.shadowRoot;
            if (shadow) roots.add(shadow);
            else hosts.add(node);
          }
          if (++elements >= batchElements || elements % 32 === 0 && now() >= deadline) {
            yielded = true;
            yield;
            deadline = now() + batchMs;
            elements = components = 0;
          }
        }
      }
      for (const node of dirty) {
        if (recheck.has(node) && inPage(node)) indexElement(node, selector);
        if (++elements >= batchElements || elements % 32 === 0 && now() >= deadline) {
          yielded = true;
          yield;
          deadline = now() + batchMs;
          elements = 0;
        }
      }
      // Layout and input values can change without changing the indexed label.
      // Recheck all live candidates and modal ownership on every pass.
      hasFrames = false;
      for (const [node, entry] of index) {
        if (!inPage(node)) { index.delete(node); continue; }
        if (entry.frame) {
          hasFrames = true;
          checkFrame(node, frameTargets);
          if (++elements >= batchElements || elements % 8 === 0 && now() >= deadline) {
            yielded = true;
            yield;
            deadline = now() + batchMs;
            elements = 0;
          }
          continue;
        }
        if (entry.modal) modals.push(node);
        if (entry.main) mains.push(node);
        let candidate = false;
        for (const rule of entry.policies) {
          if (!nativeMatches.call(node, rule.selector) || !rule.anchor(node)) continue;
          if (!candidate && !overlayAncestor(node, overlays)) break;
          candidate = true;
          const popup = popupFor(node, rule);
          if (popup && matches.size < maxHidden) matches.set(popup, { rule, anchor: node });
        }
        if (candidate) actions++;
        if (++elements >= batchElements || actions >= batchActions || (candidate || elements % 32 === 0) && now() >= deadline) {
          yielded = true;
          yield;
          deadline = now() + batchMs;
          elements = actions = 0;
          overlays.clear();
        }
      }
      return { modals, mains, matches, yielded, frameTargets };
    }

    // An invisible frame still takes real pointer and keyboard input. Its
    // transparent wrapper can intercept the same click after the frame stops.
    // Only include plain, single-child wrappers, never a content container.
    function checkFrame(frame, targets) {
      let opacity = 1, wrapper = true;
      for (let node = frame, depth = 0; node && depth < 12; node = parentOf(node), depth++) {
        const style = win.getComputedStyle(node);
        if (node !== frame) wrapper &&= node.localName === 'div' && node.childNodes.length === 1 &&
          !node.shadowRoot && !node.hasAttribute('role') && !node.isContentEditable;
        opacity *= Number(style.opacity ?? 1);
        if (opacity <= 0.05) {
          targets.add(frame);
          if (wrapper) targets.add(node);
          return;
        }
      }
    }
    function frameAnimation(event) {
      if (hasFrames && event.isTrusted && (event.type.startsWith('animation') || event.propertyName === 'opacity')) schedule();
    }

    // Cheap pre-check before the text policy: only an action inside a fixed or
    // dialog-like container can belong to a prompt. Ordinary page controls such
    // as product-grid "Add to cart" buttons must not spend the candidate budget.
    function overlayAncestor(anchor, cache) {
      for (let node = anchor, depth = 0; node && depth < (maximum ? 20 : 10); node = parentOf(node), depth++) {
        if (node === doc.documentElement || node === doc.body) return false;
        let overlay = cache.get(node);
        if (overlay === undefined) cache.set(node, overlay = nativeMatches.call(node, overlaySelector) || win.getComputedStyle(node).position === 'fixed');
        if (overlay) return true;
      }
      return false;
    }

    function popupFor(anchor, rule) {
      let result = null;
      for (let node = anchor, depth = 0; node && depth < (maximum ? 20 : 10); node = parentOf(node), depth++) {
        if (!safe(node)) break;
        const scope = node.shadowRoot || node;
        if (!rule.matches(scope)) continue;
        const style = win.getComputedStyle(node), box = node.getBoundingClientRect();
        const overlay = nativeMatches.call(node, overlaySelector) || style.position === 'fixed' &&
          (!rule.centered || box.left <= win.innerWidth / 2 && box.right >= win.innerWidth / 2 &&
            box.top <= win.innerHeight / 2 && box.bottom >= win.innerHeight / 2) &&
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
        baseline.set(element, { 'overflow-x': style.getPropertyValue('overflow-x'), 'touch-action': style.getPropertyValue('touch-action') });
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
        const { modals, mains, matches, yielded, frameTargets } = step.value;
        if (frameTargets) {
          for (const node of protectedFrames) if (!inPage(node) || !frameTargets.has(node)) {
            node.removeAttribute('inert');
            protectedFrames.delete(node);
          }
          for (const node of frameTargets) if (inPage(node) && !node.hasAttribute('inert')) {
            node.setAttribute('inert', '');
            protectedFrames.add(node);
          }
        }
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
        // A site can reopen the very same native dialog that we closed.
        // Its marker still suppresses layout until we release ownership.
        let manual = false;
        for (const rule of rules) if (rule.keepOpen) {
          // Treat a site's known dialog host and any matching card inside
          // it as one popup, including for the manual-open exemption.
          const host = rule.findDialog?.();
          if (host && safe(host)) {
            for (const [element, owner] of desired) {
              if (owner === rule && contains(host, element)) desired.delete(element);
            }
            if (desired.size < maxHidden) desired.set(host, rule);
          }
          const candidates = [];
          for (const [element, owner] of desired) if (owner === rule &&
            (!hidden.has(element) || nativeMatches.call(element, 'dialog[open],:popover-open'))) candidates.push(element);
          const keep = rule.keepOpen(candidates);
          if (keep && desired.get(keep) === rule) { desired.delete(keep); manual = true; }
        }
        const isOtherModal = element => element.isConnected && nativeMatches.call(element, modalSelector) &&
          !promptOwner(element, desired) && visible(element) &&
          (nativeMatches.call(element, ':modal,:popover-open,[role="dialog"]') || element.getAttribute('aria-modal') === 'true');
        // A login or other legitimate dialog can open behind the cursor.
        // Check direct changes now. Leave page locks alone until the queued
        // pass can check any newly inserted subtrees and oversized bursts.
        const otherModal = manual || modals.some(isOtherModal) || rescan && ([...changed].some(isOtherModal) || [...added].some(isOtherModal));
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
      else if (timer === null) timer = setTimeout(scan, maximum ? 25 : 50);
    }
    function flush() {
      if (!enabled || scanJob) return;
      // discover() drains pending observer records, including unrelated page
      // changes. Keep the normal work budget and never restart a yielded scan.
      if (timer !== null) clearTimeout(timer);
      scan();
    }
    function reset(next) {
      enabled = false;
      if (guardFrames) {
        for (const type of frameEvents) win.removeEventListener(type, frameAnimation, true);
        for (const frame of protectedFrames) frame.removeAttribute('inert');
        protectedFrames.clear();
        guardFrames = hasFrames = false;
      }
      // Rebuilding the index for an unrelated policy must not erase a
      // user's decision to open a dialog managed by a surviving policy.
      for (const rule of rules) if (!next.includes(rule)) rule.stop?.();
      rules = [];
      groups.clear(); added.clear(); changed.clear(); rebuild = true;
      scanJob = null; rescan = false;
      index.clear(); hosts.clear(); removed = false; observed = new WeakSet(); recheck = new WeakSet();
      observer.disconnect();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      restoreLocks();
      for (const sheet of sheets.values()) sheet.remove();
      sheets.clear();
      for (const [element, record] of hidden) restoreHidden(element, record);
      hidden.clear();
    }
    function clear() { reset([]); }
    function setRules(next, deeper = false, frames = false) {
      if (maximum === deeper && guardFrames === frames && rules.length === next.length && rules.every((rule, i) => rule === next[i])) return;
      // Restore removed policies before re-evaluating the survivors. One engine
      // owns scroll/inert repairs, so overlapping protections cannot race.
      const previous = rules;
      reset(next);
      maximum = deeper === true;
      guardFrames = frames === true;
      if (guardFrames) for (const type of frameEvents) win.addEventListener(type, frameAnimation, true);
      rules = next.slice();
      for (const rule of rules) {
        if (!previous.includes(rule)) rule.start?.();
        if (!groups.has(rule.selector)) groups.set(rule.selector, []);
        groups.get(rule.selector).push(rule);
      }
      enabled = rules.length > 0 || guardFrames;
      if (enabled) scan();
    }
    return Object.freeze({ setRules, clear, flush });
  }
  globalThis.BlockAdsOverlays = Object.freeze({ create });
})();
