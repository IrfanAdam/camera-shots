/* ==========================================================================
   components.js — behaviour layer for the ds-* component set
   --------------------------------------------------------------------------
   Dependency-free IIFE. No build step, no framework, no globals except
   `window.DS`. Load with a plain <script src> (no type="module"):

       <script src="design-system/components.js?v=2.2.0" defer></script>
       <script>DS.init()</script>

   Every module is declarative-first: mark up with the documented attributes
   and `DS.init()` wires it, or call the factory directly for finer control.
   Init is idempotent — an element that already carries `data-ds-ready` is
   never bound twice, so a second `DS.init()` (after a re-render, say) adds
   no listeners and no instances.

   Contracts (mirrored in components.css and components.md):
     tabs     .ds-tabs[role=tablist] > [role=tab]  +  [role=tabpanel]
     menu     [data-ds-menu-trigger][aria-expanded] + [role=menu]
     dialog   <dialog class="ds-dialog"> or [data-ds-overlay]
     nav      [data-ds-nav] rail + [data-ds-nav-toggle="<rail-id>"]
              (one rail serves desktop and the ≤breakpoint-lg drawer)
     toast    [data-ds-toast][role=status|alert]
     copy     [data-ds-copy]
     switch   role=switch + aria-checked   (pure CSS, no JS needed)
     focus    :focus-visible ring lives in base.css

   Not implemented here, deliberately: field-clear (zero consumers today),
   caret comboboxes (engine's mention/slash popovers — page-local), the
   canvas rig, the chart. See components.md.

   Conventions:
     · state is an attribute, never a class: aria-expanded / aria-selected /
       aria-checked / hidden / data-ds-open
     · closed overlays are `hidden` + `inert`, never transform-only
     · focus is always restored to the invoker on Escape / select / close
     · prefers-reduced-motion disables smooth scrolling and self-animation
   ========================================================================== */
(function () {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.DS && window.DS.__ds) return;

  /* 2.1.0 adds DS.nav (the media-aware rail drawer); everything in 2.0.0 is
     unchanged, so a page that never opts in behaves exactly as before. */
  /* 2.2.0 adds the rail-dot mover (self-booting; pages are data-ds-manual). */
  /* 2.2.2 adds DS.stick (self-booting is-stuck for every .ds-stick). */
  var VERSION = '2.2.2';

  /* ---------------------------------------------------------------- tokens */
  /* Durations are read from CSS so the design layer owns the number. The
     fallback is the policy floor for an un-authored toast (10s: enough time
     to be spoken once); an authored token or an explicit option may be
     shorter — the author then owns the trade-off. */
  var DEFAULT_TOAST_MS = 10000;
  var TYPEAHEAD_MS = 500;
  var TOAST_TOKENS = ['--ds-toast-duration', '--toast-duration', '--motion-duration-toast'];

  /* ------------------------------------------------------------- internals */
  var seq = 0;
  var instances = 0;
  var liveListeners = 0;
  var byElement = new WeakMap();
  var openOverlays = [];
  var openMenus = [];

  function uid(prefix) {
    seq += 1;
    return prefix + '-' + seq;
  }

  function isEl(node) {
    return !!node && node.nodeType === 1;
  }

  /* Bind a listener and return an unbind function that is safe to call twice.
     Every binding in this file goes through here so `DS.debug.stats()` can
     prove re-init leaks nothing. */
  function on(target, type, handler, opts) {
    if (!target || !target.addEventListener) return function () {};
    target.addEventListener(type, handler, opts || false);
    liveListeners += 1;
    var live = true;
    return function off() {
      if (!live) return;
      live = false;
      target.removeEventListener(type, handler, opts || false);
      liveListeners -= 1;
    };
  }

  function emit(el, name, detail) {
    if (!isEl(el)) return true;
    var ev;
    try {
      ev = new CustomEvent(name, { bubbles: true, cancelable: true, detail: detail || {} });
    } catch (err) {
      ev = document.createEvent('CustomEvent');
      ev.initCustomEvent(name, true, true, detail || {});
    }
    return el.dispatchEvent(ev);
  }

  function attr(el, name, value) {
    if (!isEl(el)) return null;
    if (value === undefined) return el.getAttribute(name);
    if (value === null) el.removeAttribute(name);
    else el.setAttribute(name, value);
    return value;
  }

  function show(el) {
    if (!isEl(el)) return;
    el.removeAttribute('hidden');
    el.setAttribute('aria-hidden', 'false');
  }

  function hide(el) {
    if (!isEl(el)) return;
    el.setAttribute('hidden', '');
    el.setAttribute('aria-hidden', 'true');
  }

  function reducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (err) {
      return false;
    }
  }

  function focusEl(el) {
    if (!isEl(el) || typeof el.focus !== 'function') return false;
    try {
      el.focus({ preventScroll: true });
    } catch (err) {
      el.focus();
    }
    return document.activeElement === el;
  }

  function isVisible(el) {
    if (!isEl(el)) return false;
    if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[inert]')) return false;
    var cs = window.getComputedStyle(el);
    if (!cs || cs.display === 'none' || cs.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  }

  var FOCUSABLE = [
    'a[href]',
    'area[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    'iframe',
    'summary',
    'audio[controls]',
    'video[controls]',
    '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])'
  ].join(',');

  function focusables(root) {
    if (!isEl(root)) return [];
    var nodes = root.querySelectorAll(FOCUSABLE);
    var out = [];
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].disabled) continue;
      if (nodes[i].tabIndex < 0 && !nodes[i].hasAttribute('contenteditable')) continue;
      if (!isVisible(nodes[i])) continue;
      out.push(nodes[i]);
    }
    return out;
  }

  function parseMs(raw) {
    if (!raw) return null;
    var m = /^([0-9]*\.?[0-9]+)\s*(ms|s)?$/i.exec(String(raw).trim());
    if (!m) return null;
    var n = parseFloat(m[1]);
    if (!isFinite(n) || n <= 0) return null;
    return /^s$/i.test(m[2] || '') ? n * 1000 : n;
  }

  function readDuration(el, keys, fallback) {
    var cs = null;
    try {
      cs = window.getComputedStyle(el);
    } catch (err) {
      return fallback;
    }
    for (var i = 0; i < keys.length; i += 1) {
      if (!cs || typeof cs.getPropertyValue !== 'function') break;
      var parsed = parseMs(cs.getPropertyValue(keys[i]));
      if (parsed !== null) return parsed;
    }
    return fallback;
  }

  /* ================================================================ TABS ===
     Roving tabindex: exactly one tab is in the tab order, the selected one.
     Arrow keys move selection and focus (automatic activation, matching the
     pitch page, the only tab set in the tree that already does this right).
     Panels get `hidden`; their aria-labelledby points back at the tab.
     ======================================================================= */
  function Tabs(root, options) {
    if (!isEl(root)) throw new Error('DS.tabs: root element required');
    if (byElement.has(root)) return byElement.get(root);

    var opts = options || {};
    var orientation = opts.orientation || attr(root, 'data-ds-orientation') ||
      attr(root, 'aria-orientation') || 'horizontal';
    var onChange = typeof opts.onChange === 'function' ? opts.onChange : null;
    var offs = [];
    var api;
    var index = 0;

    attr(root, 'role', attr(root, 'role') || 'tablist');
    attr(root, 'aria-orientation', orientation === 'vertical' ? 'vertical' : 'horizontal');

    function tabs() {
      var list = root.querySelectorAll('[role="tab"]');
      return Array.prototype.filter.call(list, function (t) {
        return t.closest('[role="tablist"]') === root;
      });
    }

    function panels() {
      var scope = opts.panelScope || root.getAttribute('data-ds-panel-scope');
      var host = scope ? document.querySelector(scope) : root.parentElement || root;
      return Array.prototype.slice.call(host.querySelectorAll('[role="tabpanel"]'));
    }

    function panelFor(tab, all, idx) {
      var id = tab.getAttribute('aria-controls');
      if (id) {
        var found = document.getElementById(id);
        if (found) return found;
      }
      var scopeSel = attr(tab, 'data-ds-panel');
      if (scopeSel) {
        var scoped = document.querySelector(scopeSel);
        if (scoped) return scoped;
      }
      var own = tab.querySelector('[role="tabpanel"]');
      if (own) return own;
      return all[idx] || null;
    }

    function wire() {
      var all = tabs();
      var pans = panels();
      Array.prototype.forEach.call(all, function (tab, i) {
        if (!tab.id) tab.id = uid('ds-tab');
        var panel = panelFor(tab, pans, i);
        if (panel) {
          if (!panel.id) panel.id = uid('ds-tabpanel');
          attr(tab, 'aria-controls', panel.id);
          attr(panel, 'role', 'tabpanel');
          attr(panel, 'aria-labelledby', tab.id);
          attr(panel, 'tabindex', panel.getAttribute('tabindex') === null ? '0' : panel.getAttribute('tabindex'));
        }
        if (!tab.hasAttribute('aria-selected')) attr(tab, 'aria-selected', 'false');
        if (!tab.hasAttribute('tabindex')) attr(tab, 'tabindex', '-1');
      });
    }

    function apply(active, focus, source) {
      var all = tabs();
      var pans = panels();
      if (!all.length) return;
      var next = Math.max(0, Math.min(all.length - 1, active));
      index = next;
      Array.prototype.forEach.call(all, function (tab, i) {
        var selected = i === next;
        attr(tab, 'aria-selected', selected ? 'true' : 'false');
        attr(tab, 'tabindex', selected ? '0' : '-1');
        var panel = panelFor(tab, pans, i);
        if (panel) {
          if (selected) {
            panel.removeAttribute('hidden');
            panel.removeAttribute('inert');
          } else {
            panel.setAttribute('hidden', '');
          }
        }
      });
      if (focus) focusEl(all[next]);
      emit(root, 'ds:tabchange', { index: next, tab: all[next], id: all[next].id, source: source || 'api' });
      if (onChange) onChange(all[next], next);
    }

    function indexOf(node) {
      return Array.prototype.indexOf.call(tabs(), node);
    }

    wire();
    var initial = opts.selected !== undefined ? opts.selected : 0;
    var all = tabs();
    for (var i = 0; i < all.length; i += 1) {
      if (all[i].getAttribute('aria-selected') === 'true') { initial = i; break; }
    }
    apply(initial, false, 'init');

    offs.push(on(root, 'click', function (ev) {
      var tab = ev.target && ev.target.closest ? ev.target.closest('[role="tab"]') : null;
      if (!tab || !root.contains(tab)) return;
      var i = indexOf(tab);
      if (i < 0) return;
      ev.preventDefault();
      apply(i, false, 'pointer');
    }));

    offs.push(on(root, 'keydown', function (ev) {
      var tab = ev.target && ev.target.closest ? ev.target.closest('[role="tab"]') : null;
      if (!tab || !root.contains(tab)) return;
      var keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
      if (keys.indexOf(ev.key) < 0) return;
      var all = tabs();
      var i = indexOf(tab);
      if (i < 0) return;
      var vertical = orientation === 'vertical';
      var next = i;
      if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = all.length - 1;
      else if (ev.key === 'ArrowLeft') { if (vertical) return; next = (i - 1 + all.length) % all.length; }
      else if (ev.key === 'ArrowRight') { if (vertical) return; next = (i + 1) % all.length; }
      else if (ev.key === 'ArrowUp') { if (!vertical) return; next = (i - 1 + all.length) % all.length; }
      else if (ev.key === 'ArrowDown') { if (!vertical) return; next = (i + 1) % all.length; }
      ev.preventDefault();
      apply(next, true, 'keyboard');
    }));

    api = {
      el: root,
      select: function (which, focus) {
        var i = typeof which === 'number' ? which : indexOf(typeof which === 'string' ? document.getElementById(which) : which);
        if (i >= 0) apply(i, !!focus, 'api');
        return i;
      },
      next: function () { apply((index + 1) % tabs().length, true, 'api'); },
      prev: function () { var n = tabs().length; apply((index - 1 + n) % n, true, 'api'); },
      get index() { return index; },
      tabs: tabs,
      destroy: function () {
        offs.forEach(function (off) { off(); });
        offs = [];
        byElement.delete(root);
        root.removeAttribute('data-ds-ready');
      }
    };

    byElement.set(root, api);
    attr(root, 'data-ds-ready', '');
    instances += 1;
    return api;
  }

  /* ============================================================ MENUBUTTON ==
     Reference implementation is engine's #cardMenu: aria-expanded on the
     trigger, roving focus in the panel, Escape returns focus, outside
     pointerdown closes, one open at a time.
     ======================================================================= */
  function MenuButton(trigger, panel, options) {
    if (!isEl(trigger)) throw new Error('DS.menu: trigger required');
    if (!isEl(panel)) throw new Error('DS.menu: panel required');
    if (byElement.has(trigger) && byElement.get(trigger)) return byElement.get(trigger);

    var opts = options || {};
    var offs = [];
    var typeahead = '';
    var typeTimer = 0;
    var closeTimer = 0;
    var api;
    var isOpen = false;

    attr(trigger, 'aria-haspopup', opts.haspopup || 'menu');
    if (!trigger.hasAttribute('aria-expanded')) attr(trigger, 'aria-expanded', 'false');
    if (!panel.id) panel.id = uid('ds-menu');
    attr(trigger, 'aria-controls', panel.id);
    attr(panel, 'role', attr(panel, 'role') || 'menu');
    attr(panel, 'tabindex', panel.getAttribute('tabindex') === null ? '-1' : panel.getAttribute('tabindex'));
    if (isOpen === false) hide(panel);

    /* Surfaces menus name their current surface: a `.ds-smenu__btn` trigger
       takes its label from the panel item carrying [aria-current], so the
       trigger reads Wiki / Pitch / Engine / Design System instead of the
       generic word. One shared rule — every page binds through MenuButton,
       so all four inherit it; any other menu keeps its own trigger label. */
    try {
      if (trigger.classList && trigger.classList.contains('ds-smenu__btn')) {
        var currentItem = panel.querySelector('[aria-current]');
        var labelSlot = trigger.querySelector('.ds-btn__label');
        if (currentItem && labelSlot) {
          var surfaceName = (currentItem.textContent || '').replace(/\s+/g, ' ').trim();
          if (surfaceName) labelSlot.textContent = surfaceName;
        }
      }
    } catch (labelErr) { /* label stays generic */ }

    function items() {
      var list = panel.querySelectorAll('[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]');
      return Array.prototype.filter.call(list, function (it) {
        return !it.disabled && it.getAttribute('aria-disabled') !== 'true' && isVisible(it);
      });
    }

    function focusItem(i) {
      var list = items();
      if (!list.length) return;
      var target = list[Math.max(0, Math.min(list.length - 1, i))];
      focusEl(target);
    }

    function place() {
      if (!opts.anchor && !trigger.hasAttribute('data-ds-menu-anchor')) return;
      var r = trigger.getBoundingClientRect();
      var spaceBelow = window.innerHeight - r.bottom;
      var est = Math.min(panel.offsetHeight || 220, 320);
      var flip = spaceBelow < est && r.top > spaceBelow;
      attr(panel, 'data-ds-placement', (flip ? 'top' : 'bottom') + '-' + (opts.placement === 'start' ? 'start' : 'end'));
      panel.style.setProperty('--ds-menu-x', Math.round(r.left) + 'px');
      panel.style.setProperty('--ds-menu-y', Math.round(flip ? r.top : r.bottom) + 'px');
    }

    function open(source, focusIndex) {
      if (isOpen) return;
      /* one open menu at a time */
      openMenus.slice().forEach(function (other) { if (other !== api) other.close(); });
      isOpen = true;
      show(panel);
      attr(panel, 'data-ds-open', '');
      attr(trigger, 'aria-expanded', 'true');
      place();
      focusItem(focusIndex || 0);
      openMenus.push(api);
      emit(panel, 'ds:menuopen', { source: source || 'api', trigger: trigger });
    }

    function close(reason, restore) {
      if (!isOpen) return;
      isOpen = false;
      hide(panel);
      attr(panel, 'data-ds-open', null);
      attr(trigger, 'aria-expanded', 'false');
      var at = openMenus.indexOf(api);
      if (at >= 0) openMenus.splice(at, 1);
      if (restore !== false) focusEl(trigger);
      emit(panel, 'ds:menuclose', { reason: reason || 'api', restore: restore !== false });
    }

    function toggle() {
      if (isOpen) close('trigger', true);
      else open('trigger', 0);
    }

    offs.push(on(trigger, 'click', function (ev) {
      ev.preventDefault();
      toggle();
    }));

    offs.push(on(trigger, 'keydown', function (ev) {
      if (ev.key === 'ArrowDown' || ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar') {
        ev.preventDefault();
        if (!isOpen) open('keyboard', 0);
        else focusItem(0);
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        open('keyboard', items().length - 1);
      } else if (ev.key === 'Escape' && isOpen) {
        ev.preventDefault();
        close('escape', true);
      }
    }));

    offs.push(on(panel, 'keydown', function (ev) {
      var list = items();
      var at = list.indexOf(document.activeElement);
      if (ev.key === 'ArrowDown') { ev.preventDefault(); focusItem((at + 1 + list.length) % list.length); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); focusItem((at - 1 + list.length) % list.length); }
      else if (ev.key === 'Home') { ev.preventDefault(); focusItem(0); }
      else if (ev.key === 'End') { ev.preventDefault(); focusItem(list.length - 1); }
      else if (ev.key === 'Escape') { ev.preventDefault(); close('escape', true); }
      else if (ev.key === 'Tab') { close('tab', false); }
      else if (ev.key.length === 1 && /\S/.test(ev.key) && opts.typeahead !== false) {
        typeahead += ev.key.toLowerCase();
        window.clearTimeout(typeTimer);
        typeTimer = window.setTimeout(function () { typeahead = ''; }, TYPEAHEAD_MS);
        var hit = list.filter(function (it) {
          return (it.textContent || '').trim().toLowerCase().indexOf(typeahead) === 0;
        })[0];
        if (hit) { ev.preventDefault(); focusEl(hit); }
      }
    }));

    offs.push(on(panel, 'click', function (ev) {
      var item = ev.target && ev.target.closest ? ev.target.closest('[role^="menuitem"]') : null;
      if (!item || !panel.contains(item)) return;
      if (item.hasAttribute('data-ds-keep-open')) return;
      emit(panel, 'ds:menuselect', { item: item, value: attr(item, 'data-value') });
      if (opts.onSelect) opts.onSelect(item, ev);
      close('select', true);
    }));

    offs.push(on(document, 'pointerdown', function (ev) {
      if (!isOpen) return;
      var t = ev.target;
      if (panel.contains(t) || trigger.contains(t)) return;
      close('outside', false);
    }, true));

    offs.push(on(document, 'keydown', function (ev) {
      if (!isOpen) return;
      if (ev.key === 'Escape') { ev.preventDefault(); close('escape', true); }
    }, true));

    offs.push(on(panel, 'focusout', function () {
      window.clearTimeout(closeTimer);
      closeTimer = window.setTimeout(function () {
        if (!isOpen) return;
        var a = document.activeElement;
        if (panel.contains(a) || trigger.contains(a)) return;
        close('focusout', false);
      }, 0);
    }));

    api = {
      el: trigger,
      panel: panel,
      open: open,
      close: close,
      toggle: toggle,
      get isOpen() { return isOpen; },
      destroy: function () {
        offs.forEach(function (off) { off(); });
        offs = [];
        window.clearTimeout(closeTimer);
        window.clearTimeout(typeTimer);
        var at = openMenus.indexOf(api);
        if (at >= 0) openMenus.splice(at, 1);
        byElement.delete(trigger);
        trigger.removeAttribute('data-ds-ready');
        panel.removeAttribute('data-ds-ready');
      }
    };

    byElement.set(trigger, api);
    byElement.set(panel, api);
    attr(trigger, 'data-ds-ready', '');
    attr(panel, 'data-ds-ready', '');
    instances += 1;
    return api;
  }

  /* ================================================================ TOAST ===
     One node, one live region. `role=status aria-live=polite aria-atomic`
     for informational, `role=alert aria-live=assertive` for errors. Timer
     pauses while the pointer or focus is on the toast.
     ======================================================================= */
  function Toast(el, options) {
    if (!isEl(el)) throw new Error('DS.toast: element required');
    if (byElement.has(el)) return byElement.get(el);

    var opts = options || {};
    var offs = [];
    var timer = 0;
    var remaining = 0;
    var started = 0;
    var api;

    function live(politeness) {
      var politenessValue = politeness === 'assertive' ? 'assertive' : 'polite';
      attr(el, 'role', politenessValue === 'assertive' ? 'alert' : 'status');
      attr(el, 'aria-live', politenessValue);
      attr(el, 'aria-atomic', 'true');
    }

    function clear() {
      window.clearTimeout(timer);
      timer = 0;
      remaining = 0;
      started = 0;
    }

    function arm(ms) {
      clear();
      remaining = ms;
      started = Date.now();
      if (!ms || ms < 0) return;
      timer = window.setTimeout(function () {
        timer = 0;
        api.hide('timeout');
      }, ms);
    }

    function pause() {
      if (!timer) return;
      window.clearTimeout(timer);
      timer = 0;
      remaining = Math.max(0, remaining - (Date.now() - started));
    }

    function resume() {
      if (timer || !remaining) return;
      arm(remaining);
    }

    api = {
      el: el,
      show: function (message, showOpts) {
        var cfg = showOpts || {};
        live(cfg.politeness || opts.politeness || attr(el, 'data-ds-politeness'));
        if (message !== undefined && message !== null) {
          var body = el.querySelector('[data-ds-toast-message]') || el.querySelector('.ds-toast__message');
          if (body) body.textContent = String(message);
          else el.textContent = String(message);
        }
        el.removeAttribute('hidden');
        attr(el, 'data-ds-open', '');
        attr(el, 'data-ds-visible', '');
        var duration = cfg.timeout;
        if (duration === undefined || duration === null) {
          duration = readDuration(el, TOAST_TOKENS, opts.timeout === undefined ? DEFAULT_TOAST_MS : opts.timeout);
        }
        if (cfg.persistent) arm(0);
        else arm(Math.max(0, duration));
        emit(el, 'ds:toast', { message: message, politeness: cfg.politeness || opts.politeness || 'polite' });
        return api;
      },
      hide: function (reason) {
        clear();
        el.setAttribute('hidden', '');
        attr(el, 'data-ds-open', null);
        attr(el, 'data-ds-visible', null);
        emit(el, 'ds:toasthide', { reason: reason || 'api' });
      },
      pause: pause,
      resume: resume,
      destroy: function () {
        clear();
        offs.forEach(function (off) { off(); });
        offs = [];
        byElement.delete(el);
        el.removeAttribute('data-ds-ready');
      }
    };

    live(opts.politeness || attr(el, 'data-ds-politeness'));
    if (el.hasAttribute('hidden') === false && !el.hasAttribute('data-ds-open')) el.setAttribute('hidden', '');
    attr(el, 'data-ds-ready', '');

    offs.push(on(el, 'mouseenter', pause));
    offs.push(on(el, 'mouseleave', resume));
    offs.push(on(el, 'focusin', pause));
    offs.push(on(el, 'focusout', function (ev) {
      if (el.contains(ev.relatedTarget)) return;
      resume();
    }));

    byElement.set(el, api);
    instances += 1;
    return api;
  }

  /* ------------------------------------------------------------- announce */
  var liveRegion = null;

  function region(politeness) {
    var id = politeness === 'assertive' ? 'ds-live-assertive' : 'ds-live-polite';
    var node = document.getElementById(id);
    if (!node) {
      node = document.createElement('div');
      node.id = id;
      node.className = 'ds-sr-only';
      /* base.css owns .ds-sr-only; these inline declarations keep the region
         silent even if the stylesheet is not linked yet (a raw style attribute
         in JS is not a design value). */
      node.setAttribute('style', 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0');
      document.body.appendChild(node);
    }
    attr(node, 'role', politeness === 'assertive' ? 'alert' : 'status');
    attr(node, 'aria-live', politeness === 'assertive' ? 'assertive' : 'polite');
    attr(node, 'aria-atomic', 'true');
    return node;
  }

  function announce(message, options) {
    if (message === undefined || message === null) return null;
    var opts = options || {};
    var politeness = opts.politeness === 'assertive' ? 'assertive' : 'polite';
    var node = region(politeness);
    /* clearing first makes an identical repeat re-announce in every AT */
    node.textContent = '';
    var text = String(message);
    window.setTimeout(function () { node.textContent = text; }, 30);
    var clearAfter = opts.timeout === undefined ? 10000 : opts.timeout;
    if (clearAfter > 0) {
      window.setTimeout(function () {
        if (node.textContent === text) node.textContent = '';
      }, clearAfter + 30);
    }
    return node;
  }

  /* ============================================================== OVERLAY ===
     Works for a native <dialog> (top layer + ::backdrop, focused via
     showModal) and for a plain element ([data-ds-overlay], e.g. a drawer).
     The trap and the Escape/backdrop handling are ours in both cases so the
     behaviour is identical and testable without real key events.
     ======================================================================= */
  function Overlay(el, options) {
    if (!isEl(el)) throw new Error('DS.overlay: element required');
    if (byElement.has(el)) return byElement.get(el);

    var opts = options || {};
    var offs = [];
    var isOpen = false;
    var invoker = null;
    var inerted = [];
    var api;
    var isDialog = typeof el.showModal === 'function' && el.tagName === 'DIALOG';

    function box() {
      return el.querySelector('[data-ds-dialog-box],.ds-dialog__box,.ds-dialog__panel,.ds-sheet__panel') || el;
    }

    function label() {
      var sel = attr(el, 'data-ds-label');
      if (sel) {
        var node = document.querySelector(sel);
        if (node) {
          if (!node.id) node.id = uid('ds-label');
          attr(el, 'aria-labelledby', node.id);
          return true;
        }
      }
      if (el.getAttribute('aria-labelledby')) {
        var target = document.getElementById(el.getAttribute('aria-labelledby'));
        if (target) return true;
      }
      if (el.getAttribute('aria-label')) return true;
      var heading = el.querySelector('h1,h2,h3,h4,[data-ds-title]');
      if (heading) {
        if (!heading.id) heading.id = uid('ds-title');
        attr(el, 'aria-labelledby', heading.id);
        return true;
      }
      if (opts.label) {
        attr(el, 'aria-label', opts.label);
        return true;
      }
      return false;
    }

    function inertBackground() {
      inerted = [];
      var top = el;
      while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
      var kids = document.body.children;
      for (var i = 0; i < kids.length; i += 1) {
        var kid = kids[i];
        if (kid === top || kid.tagName === 'SCRIPT' || kid.tagName === 'STYLE' || kid.tagName === 'LINK') continue;
        if (kid.contains(el)) continue;
        inerted.push({ el: kid, had: kid.hasAttribute('inert') });
        kid.setAttribute('inert', '');
      }
    }

    function releaseBackground() {
      inerted.forEach(function (rec) {
        if (!rec.had && !rec.el.contains(el)) rec.el.removeAttribute('inert');
      });
      inerted = [];
    }

    function trap(ev) {
      var list = focusables(el);
      if (!list.length) { ev.preventDefault(); focusEl(el); return; }
      var first = list[0];
      var last = list[list.length - 1];
      var active = document.activeElement;
      if (!el.contains(active)) {
        ev.preventDefault();
        focusEl(ev.shiftKey ? last : first);
        return;
      }
      if (ev.shiftKey && (active === first || active === el)) {
        ev.preventDefault();
        focusEl(last);
      } else if (!ev.shiftKey && active === last) {
        ev.preventDefault();
        focusEl(first);
      }
    }

    function onKey(ev) {
      if (!isOpen) return;
      /* only the top-most overlay answers keys; stacked overlays must not
         both trap the same Tab and move focus twice */
      if (openOverlays[openOverlays.length - 1] !== api) return;
      if (ev.key === 'Escape' || ev.key === 'Esc') {
        /* an open menu inside the overlay consumes Escape first */
        if (openMenus.length) return;
        if (attr(el, 'data-ds-esc') === 'off') return;
        ev.preventDefault();
        close('escape');
      } else if (ev.key === 'Tab') {
        trap(ev);
      }
    }

    function open(openOpts) {
      if (isOpen) return api;
      var cfg = openOpts || {};
      invoker = cfg.invoker || document.activeElement;
      if (!el.id) el.id = uid('ds-overlay');
      attr(el, 'role', 'dialog');
      attr(el, 'aria-modal', 'true');
      label();
      if (isDialog) {
        /* `hidden` would survive showModal() and keep the dialog at
           display:none — clear it first */
        el.removeAttribute('hidden');
        try {
          if (!el.open) el.showModal();
        } catch (err) {
          el.setAttribute('open', '');
        }
      } else {
        el.removeAttribute('hidden');
        el.removeAttribute('inert');
      }
      el.setAttribute('aria-hidden', 'false');
      attr(el, 'data-ds-open', '');
      isOpen = true;
      inertBackground();
      var target = null;
      if (cfg.initialFocus) {
        target = typeof cfg.initialFocus === 'string' ? el.querySelector(cfg.initialFocus) : cfg.initialFocus;
      }
      if (!target) target = el.querySelector('[data-ds-autofocus]') || focusables(el)[0] || el;
      if (target === el && el.tabIndex < 0) attr(el, 'tabindex', '-1');
      focusEl(target);
      openOverlays.push(api);
      emit(el, 'ds:open', { invoker: invoker, id: el.id });
      return api;
    }

    function close(reason) {
      if (!isOpen) return api;
      var proceed = emit(el, 'ds:beforeclose', { reason: reason || 'api' });
      if (proceed === false) return api;
      isOpen = false;
      if (isDialog) {
        try {
          if (el.open) el.close();
        } catch (err) {
          el.removeAttribute('open');
        }
        el.setAttribute('hidden', '');
      } else {
        el.setAttribute('hidden', '');
        el.setAttribute('inert', '');
      }
      el.setAttribute('aria-hidden', 'true');
      attr(el, 'data-ds-open', null);
      releaseBackground();
      var at = openOverlays.indexOf(api);
      if (at >= 0) openOverlays.splice(at, 1);
      var back = invoker;
      invoker = null;
      if (back && isEl(back) && document.contains(back) && back !== document.body) focusEl(back);
      emit(el, 'ds:close', { reason: reason || 'api' });
      return api;
    }

    if (!isDialog) {
      hide(el);
      /* closed = hidden AND inert, never transform-only */
      el.setAttribute('inert', '');
    } else if (!el.hasAttribute('open')) el.setAttribute('hidden', '');
    attr(el, 'data-ds-ready', '');
    /* static semantics, present before the first open: the gate asserts
       aria-modal implies role=dialog and a resolvable label */
    attr(el, 'role', 'dialog');
    attr(el, 'aria-modal', 'true');
    label();
    offs.push(on(document, 'keydown', onKey, true));
    offs.push(on(el, 'cancel', function (ev) {
      if (attr(el, 'data-ds-esc') === 'off') return;
      ev.preventDefault();
      close('escape');
    }));
    offs.push(on(el, 'click', function (ev) {
      if (attr(el, 'data-ds-static') !== null || attr(el, 'data-ds-backdrop') === 'off') return;
      if (ev.target !== el) return;
      var inner = box();
      if (inner !== el) {
        var r = inner.getBoundingClientRect();
        var x = ev.clientX;
        var y = ev.clientY;
        if (x || y) {
          var inside = x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
          if (inside) return;
        }
      }
      close('backdrop');
    }));
    offs.push(on(el, 'close', function () {
      /* a native dialog closed by the UA (form method=dialog) still restores */
      if (isOpen) close('native');
    }));

    api = {
      el: el,
      open: open,
      close: close,
      get isOpen() { return isOpen; },
      destroy: function () {
        if (isOpen) close('destroy');
        offs.forEach(function (off) { off(); });
        offs = [];
        byElement.delete(el);
        el.removeAttribute('data-ds-ready');
      }
    };

    byElement.set(el, api);
    instances += 1;
    return api;
  }

  /* =============================================================== NAV ====
     The rail as an off-canvas menu at --breakpoint-lg and below. ONE rail
     element serves both desktop and the drawer, so a page never duplicates
     nav markup.

     Markup (the only contract a page owes):
       <header>
         <button class="ds-navtoggle" data-ds-nav-toggle="nav-drawer"
                 aria-controls="nav-drawer" aria-expanded="false"
                 aria-label="Open menu" hidden>☰</button>
       </header>
       <nav class="ds-rail" id="nav-drawer" data-ds-nav aria-label="Sections">…
         <div class="ds-rail__foot">…cross-page links…</div>
       </nav>

     The toggle ships `hidden`: JS reveals it only while the mobile query
     matches, so a no-JS page keeps the visible static rail and never shows a
     hamburger that does nothing. Everything else is injected or attribute
     state — `.ds-navscrim` (a real close button, tabindex -1), `[data-ds-nav
     -ready]` on the rail, `[data-ds-open]` while open, `[hidden]`+`inert` when
     closed, `aria-expanded` on every toggle, `html[data-ds-nav-lock]` for the
     scroll lock.

     Why not Overlay()? A drawer is not a dialog: the rail is a <nav> landmark,
     and Overlay would stamp role="dialog" + aria-modal on it. Nav reuses the
     same primitives (focusables/focusEl/on/attr/emit/reducedMotion) and the
     same rules — closed is hidden + inert, Escape closes, focus returns to the
     invoker, Tab is trapped, background is inert — while staying media-aware:
     crossing back above the breakpoint tears every bit of drawer state down so
     the static rail is never left inert. */
  var NAV_LABEL_OPEN = 'Open menu';
  var NAV_LABEL_CLOSE = 'Close menu';

  /* the breakpoint lives in tokens.css (breakpoint.lg) so the CSS media query
     and the JS media query cannot drift; 900 is the documented fallback */
  function navBreakpointPx() {
    var raw = '';
    try {
      raw = window.getComputedStyle(document.documentElement).getPropertyValue('--breakpoint-lg');
    } catch (err) { raw = ''; }
    var m = /([0-9]*\.?[0-9]+)\s*px/.exec(raw || '');
    return m ? parseFloat(m[1]) : 900;
  }

  function Nav(el, options) {
    if (!isEl(el)) throw new Error('DS.nav: rail element required');
    if (byElement.has(el)) return byElement.get(el);

    var opts = options || {};
    var offs = [];
    var isOpen = false;
    var invoker = null;
    var inerted = [];
    var scrim = null;
    var closeBtn = null;
    var mq = null;
    var timer = 0;
    var api;

    if (!el.id) el.id = uid('nav-drawer');
    var bp = parseFloat(opts.breakpoint) || navBreakpointPx();

    scrim = document.createElement('button');
    scrim.type = 'button';
    scrim.className = 'ds-navscrim';
    scrim.setAttribute('tabindex', '-1');
    scrim.setAttribute('aria-label', NAV_LABEL_CLOSE);
    scrim.setAttribute('hidden', '');

    /* The drawer's own close control. A panel pinned to the inline-start edge
       has no visible way out: the opener is behind it and the scrim is a
       full-bleed dim, not a cue. Nav() therefore owns a 44×44 close button and
       puts it first in the panel, so it is the trap's first stop and the first
       thing a screen reader meets. Geometry and paint live in components.css
       §21 (`.ds-navclose`); the X is drawn with `currentColor`, never a literal. */
    closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ds-navclose';
    closeBtn.setAttribute('aria-label', NAV_LABEL_CLOSE);
    closeBtn.innerHTML = '<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24">'
      + '<path d="M6 6 18 18M18 6 6 18"/></svg>';

    function toggles() {
      var nodes = document.querySelectorAll('[data-ds-nav-toggle]');
      var out = [];
      for (var i = 0; i < nodes.length; i += 1) {
        var v = attr(nodes[i], 'data-ds-nav-toggle');
        if (v === el.id || v === '#' + el.id) out.push(nodes[i]);
      }
      return out;
    }

    function mobile() {
      return !!(mq && mq.matches);
    }

    function syncToggles() {
      var isMobile = mobile();
      toggles().forEach(function (t) {
        attr(t, 'aria-controls', el.id);
        attr(t, 'aria-expanded', isOpen ? 'true' : 'false');
        attr(t, 'aria-label', isOpen ? NAV_LABEL_CLOSE : (attr(t, 'data-ds-label-open') || NAV_LABEL_OPEN));
        if (isMobile) t.removeAttribute('hidden');
        else t.setAttribute('hidden', '');
      });
    }

    function lockScroll(lock) {
      var root = document.documentElement;
      if (lock) root.setAttribute('data-ds-nav-lock', '');
      else root.removeAttribute('data-ds-nav-lock');
    }

    /* inert every sibling of the rail's ancestor chain: header, main, footer —
       everything except the drawer and its own ancestors. */
    function inertOutside() {
      releaseOutside();
      var node = el;
      while (node && node !== document.body && node.parentElement) {
        var parent = node.parentElement;
        var kids = parent.children;
        for (var i = 0; i < kids.length; i += 1) {
          var kid = kids[i];
          if (kid === node || kid === scrim) continue;
          if (kid.tagName === 'SCRIPT' || kid.tagName === 'STYLE' || kid.tagName === 'LINK') continue;
          inerted.push({ el: kid, had: kid.hasAttribute('inert') });
          kid.setAttribute('inert', '');
        }
        node = parent;
      }
    }

    function releaseOutside() {
      inerted.forEach(function (rec) {
        if (!rec.had) rec.el.removeAttribute('inert');
      });
      inerted = [];
    }

    /* Motion: the slide is CSS, so the duration is the token's. Reduced motion
       zeroes --motion-duration-slow in base.css, which makes this synchronous
       and keeps the gate deterministic. */
    function settleMs() {
      try {
        var ms = parseMs(window.getComputedStyle(el).getPropertyValue('--motion-duration-slow'));
        return ms === null ? 0 : ms;
      } catch (err) { return 0; }
    }

    function afterMove(fn) {
      if (timer) { window.clearTimeout(timer); timer = 0; }
      var ms = reducedMotion() ? 0 : settleMs();
      if (!ms) { fn(); return; }
      timer = window.setTimeout(function () { timer = 0; fn(); }, ms + 30);
    }

    function trap(ev) {
      var list = focusables(el);
      if (!list.length) { ev.preventDefault(); focusEl(el); return; }
      var first = list[0];
      var last = list[list.length - 1];
      var active = document.activeElement;
      if (!el.contains(active)) {
        ev.preventDefault();
        focusEl(ev.shiftKey ? last : first);
        return;
      }
      if (ev.shiftKey && (active === first || active === el)) {
        ev.preventDefault();
        focusEl(last);
      } else if (!ev.shiftKey && active === last) {
        ev.preventDefault();
        focusEl(first);
      }
    }

    function onKey(ev) {
      if (!isOpen || !mobile()) return;
      if (ev.key === 'Escape' || ev.key === 'Esc') {
        if (openMenus.length) return;
        ev.preventDefault();
        close('escape');
      } else if (ev.key === 'Tab') {
        trap(ev);
      }
    }

    function open(openOpts) {
      if (isOpen || !mobile()) return api;
      var cfg = openOpts || {};
      invoker = cfg.invoker || document.activeElement;
      el.removeAttribute('hidden');
      el.removeAttribute('inert');
      scrim.removeAttribute('hidden');
      if (scrim.parentNode !== document.body) document.body.appendChild(scrim);
      isOpen = true;
      lockScroll(true);
      inertOutside();
      syncToggles();
      /* the open transform is painted a frame after `hidden` is dropped, so the
         slide actually runs instead of snapping (reduced motion skips both) */
      window.requestAnimationFrame(function () { if (isOpen) attr(el, 'data-ds-open', ''); });
      var target = el.querySelector('[data-ds-autofocus]');
      if (!target) {
        /* prefer the current section item — but only one that is actually
           focusable (a foot's current surface may be a plain span) */
        var currents = el.querySelectorAll('[aria-current="page"]');
        for (var i = 0; i < currents.length && !target; i += 1) {
          if (currents[i].matches(FOCUSABLE)) target = currents[i];
        }
      }
      if (!target) target = focusables(el)[0] || el;
      if (target === el && el.tabIndex < 0) attr(el, 'tabindex', '-1');
      focusEl(target);
      emit(el, 'ds:navopen', { invoker: invoker, id: el.id });
      return api;
    }

    function close(reason) {
      if (!isOpen) return api;
      var proceed = emit(el, 'ds:beforeclose', { reason: reason || 'api' });
      if (proceed === false) return api;
      isOpen = false;
      attr(el, 'data-ds-open', null);
      if (scrim) scrim.setAttribute('hidden', '');
      releaseOutside();
      lockScroll(false);
      syncToggles();
      var back = invoker;
      invoker = null;
      if (back && isEl(back) && document.contains(back) && !back.closest('[inert]')) focusEl(back);
      afterMove(function () {
        if (isOpen) return;
        el.setAttribute('hidden', '');
        el.setAttribute('inert', '');
      });
      emit(el, 'ds:close', { reason: reason || 'api' });
      return api;
    }

    function toggle(cfg) {
      return isOpen ? close('toggle') : open(cfg);
    }

    /* crossing back above the breakpoint: destroy the drawer state, keep the
       static rail — never leave it hidden or inert on desktop */
    function toStatic() {
      if (timer) { window.clearTimeout(timer); timer = 0; }
      isOpen = false;
      attr(el, 'data-ds-nav-mode', null);
      el.removeAttribute('data-ds-open');
      el.removeAttribute('hidden');
      el.removeAttribute('inert');
      releaseOutside();
      lockScroll(false);
      if (scrim) scrim.setAttribute('hidden', '');
      /* the close control belongs to the drawer only: a static rail has no
         overlay to dismiss, so the button leaves the DOM with the mode */
      if (closeBtn && closeBtn.parentNode === el) el.removeChild(closeBtn);
      syncToggles();
    }

    function toMobile() {
      /* no opener in the DOM yet: keep the rail static rather than hide it
         behind a menu nothing can open. api.sync() re-checks after a render. */
      if (!toggles().length) return;
      if (!isOpen) {
        el.setAttribute('hidden', '');
        el.setAttribute('inert', '');
      }
      /* first child on purpose: the trap starts here and so does the panel */
      if (closeBtn && closeBtn.parentNode !== el) el.insertBefore(closeBtn, el.firstElementChild);
      /* the mode attribute is what turns the shared CSS into a drawer (§21) */
      attr(el, 'data-ds-nav-mode', 'drawer');
      syncToggles();
    }

    function onMedia() {
      if (mobile()) toMobile();
      else toStatic();
    }

    try {
      if (window.matchMedia) mq = window.matchMedia('(max-width:' + bp + 'px)');
    } catch (err) { mq = null; }
    if (!mq) throw new Error('DS.nav: matchMedia required');

    attr(el, 'data-ds-nav', '');
    document.body.appendChild(scrim);
    /* ready first: the drawer rules require it, so no mobile styling can apply
       before the module owns the rail */
    attr(el, 'data-ds-nav-ready', '');
    attr(el, 'data-ds-ready', '');
    if (mobile()) toMobile();
    syncToggles();
    offs.push(mq.addEventListener
      ? on(mq, 'change', onMedia)
      : on(mq, 'addListener', onMedia));

    toggles().forEach(function (t) {
      attr(t, 'aria-controls', el.id);
      offs.push(on(t, 'click', function (ev) {
        ev.preventDefault();
        if (!mobile()) return;
        toggle({ invoker: t });
      }));
    });

    offs.push(on(scrim, 'click', function () { close('scrim'); }));
    /* same close path as Escape and the scrim: focus returns to the toggle */
    offs.push(on(closeBtn, 'click', function () { close('close-button'); }));
    offs.push(on(document, 'keydown', onKey, true));
    offs.push(on(el, 'click', function (ev) {
      if (!isOpen) return;
      var hit = ev.target && ev.target.closest ? ev.target.closest('a[href],.ds-rail__item') : null;
      if (!hit || !el.contains(hit)) return;
      if (hit.hasAttribute('data-ds-nav-keep-open')) return;
      /* a rail item IS navigation — an in-page anchor, a section switch, a
         cross-page link — so the drawer gets out of the way */
      close('navigate');
    }));

    api = {
      el: el,
      open: open,
      close: close,
      toggle: toggle,
      sync: onMedia,
      breakpoint: bp,
      get isOpen() { return isOpen; },
      destroy: function () {
        close('destroy');
        offs.forEach(function (off) { off(); });
        offs = [];
        if (timer) { window.clearTimeout(timer); timer = 0; }
        toStatic();
        attr(el, 'data-ds-nav-ready', null);
        el.removeAttribute('data-ds-ready');
        if (scrim && scrim.parentNode) scrim.parentNode.removeChild(scrim);
        byElement.delete(el);
      }
    };

    byElement.set(el, api);
    instances += 1;
    return api;
  }

  /* ========================================================= FOCUS PRESERVE ==
     For renderers that rewrite innerHTML (wiki draw(), pitch setRail(),
     engine's field painters). Snapshot the focused node by key, then by
     ordinal, then fall back to the container itself.
     ======================================================================= */
  function focusSignature(node, root) {
    var all = root.querySelectorAll('[data-ds-key],[data-key],[data-id],button,a[href],[tabindex],input,select,textarea');
    var index = Array.prototype.indexOf.call(all, node);
    return {
      key: node.getAttribute('data-ds-key') || node.getAttribute('data-key') || node.getAttribute('data-id') || node.id || '',
      tag: node.tagName,
      role: node.getAttribute('role') || '',
      index: index,
      label: (node.textContent || '').trim().slice(0, 40)
    };
  }

  function findBySignature(sig, root) {
    var all = root.querySelectorAll('[data-ds-key],[data-key],[data-id],button,a[href],[tabindex],input,select,textarea');
    if (sig.key) {
      for (var i = 0; i < all.length; i += 1) {
        var k = all[i].getAttribute('data-ds-key') || all[i].getAttribute('data-key') || all[i].getAttribute('data-id') || all[i].id || '';
        if (k === sig.key) return all[i];
      }
    }
    if (sig.index >= 0 && sig.index < all.length && all[sig.index].tagName === sig.tag) {
      if (!sig.label || (all[sig.index].textContent || '').trim().slice(0, 40) === sig.label) return all[sig.index];
    }
    for (var j = 0; j < all.length; j += 1) {
      if (all[j].tagName === sig.tag && sig.label && (all[j].textContent || '').trim().slice(0, 40) === sig.label) return all[j];
    }
    return null;
  }

  function focusPreserve(root, render) {
    var host = isEl(root) ? root : document.body;
    var active = document.activeElement;
    var sig = active && host.contains(active) && active !== host ? focusSignature(active, host) : null;
    var out = typeof render === 'function' ? render() : undefined;
    if (!sig) return out;
    var target = findBySignature(sig, host);
    if (!target && host.hasAttribute('tabindex')) target = host;
    if (target) focusEl(target);
    return out;
  }

  /* ================================================================== COPY ===
     Clipboard with the execCommand fallback every page already hand-rolls,
     plus a polite announcement so the copy is not silent to a screen reader.
     ======================================================================= */
  function legacyCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.setAttribute('tabindex', '-1');
    area.setAttribute('style', 'position:fixed;top:0;left:-9999px;opacity:0');
    document.body.appendChild(area);
    var ok = false;
    try {
      area.select();
      area.setSelectionRange(0, area.value.length);
      ok = document.execCommand ? document.execCommand('copy') : false;
    } catch (err) {
      ok = false;
    }
    document.body.removeChild(area);
    return ok;
  }

  function resolveCopyText(source) {
    if (typeof source !== 'string') return '';
    var first = source.charAt(0);
    if (first === '#' || first === '.' || first === '[') {
      var target = document.querySelector(source);
      if (target) return (target.textContent || '').trim();
    }
    return source;
  }

  function copy(text, btn) {
    var value = String(text === undefined || text === null ? '' : text);
    var message = (isEl(btn) && (attr(btn, 'data-ds-copy-message') || attr(btn, 'data-copied'))) || 'Copied to clipboard';
    function settle(ok) {
      announce(ok ? message : 'Copy failed', { politeness: 'polite' });
      if (isEl(btn)) emit(btn, 'ds:copied', { ok: ok, text: value });
      return ok;
    }
    var nav = window.navigator || {};
    if (nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      return nav.clipboard.writeText(value).then(
        function () { return settle(true); },
        function () { return settle(legacyCopy(value)); }
      );
    }
    return Promise.resolve(settle(legacyCopy(value)));
  }

  /* ============================================================ RAIL DOT ===
     One moving dot per vertical rail. Split by contract: CSS owns the
     `.ds-rail__dot` paint (size, ink, the transition on transform — and the
     prefers-reduced-motion jump, which needs no JS: with no transition the
     transform write below lands instantly); this module owns behaviour:
       · ensure: every nav.ds-rail / .toc / .ds-tabsub__nav gets exactly one
         <span class="ds-rail__dot" aria-hidden="true">, appended once
       · moveDot(nav): centre the dot on the rail's live item —
         nav.querySelector([aria-current],[aria-selected]) — via viewport
         rects (item-centre minus rail-top, never offsetTop: offsetTop is
         measured against the offsetParent, so any positioned wrapper
         between item and rail would shift the dot), written as a
         transform so the CSS transition glides it from the old item to
         the new one
       · triggers, all rAF-throttled through schedule(): rail-link click,
         scrollspy re-marks (caught as aria mutations), ds:specfilter /
         ds:tabchange (pill + panel switches), ds:navopen (drawer open),
         hashchange, resize, load/fonts (layout settle) and
         DOMContentLoaded
     Self-booting: the wiki/pitch/gallery pages all carry data-ds-manual,
     so this cannot ride DS.init(). Idempotent, dependency-free. The dot is
     a child of the rail, so pill pruning (display:none links are skipped
     when resolving the live item) and drawer mode (fixed panel, hidden
     rail hides the dot) keep working with no special cases.
     ======================================================================= */
  var RAILDOT_SELECTOR = 'nav.ds-rail, .toc, .ds-tabsub__nav';
  var raildotQueued = false;

  function raildotCurrent(nav) {
    var items = nav.querySelectorAll('[aria-current="page"],[aria-current="true"],[aria-selected="true"]');
    for (var i = 0; i < items.length; i += 1) {
      var it = items[i];
      if (it.style && it.style.display === 'none') continue;
      if (it.hasAttribute('hidden')) continue;
      if (!it.getClientRects().length) continue;
      return it;
    }
    return null;
  }

  function ensureRailDot(nav) {
    if (!isEl(nav)) return null;
    var dot = null;
    var kids = nav.children;
    for (var i = 0; i < kids.length; i += 1) {
      if (kids[i].classList && kids[i].classList.contains('ds-rail__dot')) { dot = kids[i]; break; }
    }
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'ds-rail__dot';
      dot.setAttribute('aria-hidden', 'true');
      nav.appendChild(dot);
    }
    /* Structural anchors only — paint stays in CSS. Absolute keeps the dot
       out of the flex flow (and clear of :first-child/:last-child layout
       rules); top:0 is the origin moveRailDot measures from. */
    if (dot.style.position !== 'absolute') dot.style.position = 'absolute';
    if (!dot.style.top) dot.style.top = '0px';
    if (dot.style.pointerEvents !== 'none') dot.style.pointerEvents = 'none';
    /* offsetTop is measured against the offsetParent: a static rail would
       hand the dot a farther ancestor, so pin the rail itself. */
    try {
      if (window.getComputedStyle(nav).position === 'static') nav.style.position = 'relative';
    } catch (err) { /* no-op */ }
    return dot;
  }

  function moveRailDot(nav) {
    if (!isEl(nav)) return;
    var dot = ensureRailDot(nav);
    if (!dot) return;
    var active = raildotCurrent(nav);
    if (!active || !nav.getClientRects().length) {
      dot.style.opacity = '0';
      return;
    }
    dot.style.opacity = '1';
    /* Rect-anchored, never offsetTop: offsetTop is measured against the
       item's offsetParent, which need not be the rail — any positioned
       wrapper between the two (a list or group a reshape pins) silently
       shifts the dot off the active item. Viewport rects have no such
       frame: item-centre minus rail-top is exact in every offsetParent
       chain, plus the rail's own scrollTop so the dot stays glued when the
       rail scrolls internally, minus clientTop so the rail's own hairline
       does not cost a pixel. */
    var nr = nav.getBoundingClientRect();
    var ar = active.getBoundingClientRect();
    var y = (ar.top + ar.height / 2) - nr.top - (nav.clientTop || 0) + (nav.scrollTop || 0);
    dot.style.transform = 'translateY(' + y + 'px) translateY(-50%)';
  }

  function moveAllRailDots() {
    var navs = document.querySelectorAll(RAILDOT_SELECTOR);
    for (var i = 0; i < navs.length; i += 1) {
      try { moveRailDot(navs[i]); } catch (err) { /* one bad rail never stops the rest */ }
    }
  }

  function scheduleRailDots() {
    if (raildotQueued) return;
    raildotQueued = true;
    var done = false;
    function run() {
      if (done) return;
      done = true;
      raildotQueued = false;
      moveAllRailDots();
    }
    if (window.requestAnimationFrame) window.requestAnimationFrame(run);
    /* Safety net: rAF never fires while the page is hidden (background tab,
       stalled frame), which would park every pending move forever. The flag
       keeps the coalescing — whichever fires first wins, the other no-ops. */
    window.setTimeout(run, 100);
  }

  function bootRailDots() {
    moveAllRailDots();
    document.addEventListener('click', function (ev) {
      var t = ev.target;
      if (t && t.closest && t.closest(RAILDOT_SELECTOR)) scheduleRailDots();
    });
    document.addEventListener('ds:specfilter', scheduleRailDots);
    document.addEventListener('ds:tabchange', scheduleRailDots);
    /* the drawer is a listed trigger, not an incidental one: opening it
       re-lays the rail out, so re-measure on the open event itself rather
       than leaning on the hidden-attribute mutation arriving first. */
    document.addEventListener('ds:navopen', scheduleRailDots);
    window.addEventListener('hashchange', scheduleRailDots);
    window.addEventListener('resize', scheduleRailDots, { passive: true });
    window.addEventListener('load', scheduleRailDots);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(scheduleRailDots, function () { /* no-op */ });
    }
    if (window.MutationObserver) {
      var mo = new window.MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i += 1) {
          var target = muts[i].target;
          if (!target || !target.closest) continue;
          /* the dot's own writes must not re-trigger the mover */
          if (target.closest('.ds-rail__dot')) continue;
          if (target.closest(RAILDOT_SELECTOR)) { scheduleRailDots(); return; }
        }
      });
      mo.observe(document.documentElement, {
        subtree: true, childList: true, attributes: true,
        attributeFilter: ['aria-current', 'aria-selected', 'style', 'hidden', 'class']
      });
    } else {
      window.addEventListener('scroll', scheduleRailDots, { passive: true, capture: true });
    }
    document.addEventListener('DOMContentLoaded', moveAllRailDots, { once: true });
  }

  bootRailDots();

  /* ===================================================== TAB MOVERS ===
     Sliding current marks for horizontal tabs — the rail dot's contract
     turned sideways. Three kinds, one engine; CSS owns paint (components.css
     §5b, segmented paint gallery-local until it ships), this module owns
     behaviour:
       · ensure: every underline / pill tablist and every .ds-segmented gets
         exactly one <span aria-hidden="true">, appended once
       · move: seat the mark on the list's live tab — [aria-selected], or
         [aria-pressed] for the pill filter row and toggles — via viewport
         rects (item minus list-top/left, never offsetLeft: offsetLeft is
         measured against the offsetParent, so any positioned wrapper
         between item and list would shift the mark), plus the list's own
         scroll (the underline row scrolls on x) so the mark stays glued,
         written as transform + explicit size so the CSS transition glides
         it from the old tab to the new one
       · triggers, all rAF-throttled through schedule(): tab clicks,
         ds:tabchange / ds:specfilter (panel + filter switches), ds:navopen,
         hashchange, resize, load/fonts (layout settle) and
         DOMContentLoaded
     Self-booting and idempotent like the dot. An unpainted mover (a
     .ds-segmented on a page without the gallery paint) is an invisible
     span, so other surfaces are safe. Reduced motion needs no JS: with no
     transition the writes below land instantly.
     ======================================================================= */
  var TABMOVER_KINDS = [
    { list: '.ds-tabs[data-variant="underline"]', mover: 'ds-tabs__ink', flag: 'has-ink',
      live: '[aria-selected="true"]', size: 'w' },
    { list: '.ds-tabs[data-variant="pill"]', mover: 'ds-tabs__fill', flag: 'has-fill',
      live: '[aria-selected="true"],[aria-pressed="true"]', size: 'wh' },
    { list: '.ds-segmented', mover: 'ds-segmented__thumb', flag: 'has-thumb',
      live: '[aria-selected="true"],[aria-pressed="true"]', size: 'wh' }
  ];
  var TABMOVER_LISTS = '.ds-tabs[data-variant="underline"],.ds-tabs[data-variant="pill"],.ds-segmented';
  var TABMOVER_SPANS = '.ds-tabs__ink,.ds-tabs__fill,.ds-segmented__thumb';
  var tabmoverQueued = false;

  function tabmoverLive(list, sel) {
    var items = null;
    try { items = list.querySelectorAll(sel); } catch (err) { return null; }
    for (var i = 0; i < items.length; i += 1) {
      var it = items[i];
      if (it.style && it.style.display === 'none') continue;
      if (it.hasAttribute('hidden')) continue;
      if (!it.getClientRects().length) continue;
      return it;
    }
    return null;
  }

  function ensureTabMover(list, kind) {
    if (!isEl(list)) return null;
    var mover = null;
    var kids = list.children;
    for (var i = 0; i < kids.length; i += 1) {
      if (kids[i].classList && kids[i].classList.contains(kind.mover)) { mover = kids[i]; break; }
    }
    if (!mover) {
      mover = document.createElement('span');
      mover.className = kind.mover;
      mover.setAttribute('aria-hidden', 'true');
      list.appendChild(mover);
    }
    if (!list.classList.contains(kind.flag)) list.classList.add(kind.flag);
    /* Structural anchors only — paint stays in CSS. Absolute keeps the mark
       out of the flex flow (and clear of :first-child/:last-child layout
       rules); left 0 is the inline origin the mover measures from. The
       underline ink anchors to the list's block-end (CSS bottom:0), so it
       must never also pin top — an over-constrained top wins and the mark
       would jump to the row's top edge. */
    if (mover.style.position !== 'absolute') mover.style.position = 'absolute';
    if (kind.size === 'w') { mover.style.top = 'auto'; }
    else if (!mover.style.top) mover.style.top = '0px';
    if (!mover.style.left) mover.style.left = '0px';
    if (mover.style.pointerEvents !== 'none') mover.style.pointerEvents = 'none';
    /* offsetLeft is measured against the offsetParent: a static list would
       hand the mark a farther ancestor, so pin the list itself. */
    try {
      if (window.getComputedStyle(list).position === 'static') list.style.position = 'relative';
    } catch (err) { /* no-op */ }
    return mover;
  }

  function moveTabMover(list, kind) {
    if (!isEl(list)) return;
    var mover = ensureTabMover(list, kind);
    if (!mover) return;
    var active = tabmoverLive(list, kind.live);
    if (!active || !list.getClientRects().length) {
      mover.style.opacity = '0';
      return;
    }
    mover.style.opacity = '1';
    var nr = list.getBoundingClientRect();
    var ar = active.getBoundingClientRect();
    var x = (ar.left - nr.left) + (list.scrollLeft || 0);
    if (kind.size === 'w') {
      mover.style.transform = 'translateX(' + x + 'px)';
      mover.style.width = ar.width + 'px';
      return;
    }
    var y = (ar.top - nr.top) + (list.scrollTop || 0);
    mover.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    mover.style.width = ar.width + 'px';
    mover.style.height = ar.height + 'px';
  }

  function moveAllTabMovers() {
    for (var k = 0; k < TABMOVER_KINDS.length; k += 1) {
      var kind = TABMOVER_KINDS[k];
      var lists = document.querySelectorAll(kind.list);
      for (var i = 0; i < lists.length; i += 1) {
        try { moveTabMover(lists[i], kind); } catch (err) { /* one bad list never stops the rest */ }
      }
    }
  }

  function scheduleTabMovers() {
    if (tabmoverQueued) return;
    tabmoverQueued = true;
    var done = false;
    function run() {
      if (done) return;
      done = true;
      tabmoverQueued = false;
      moveAllTabMovers();
    }
    if (window.requestAnimationFrame) window.requestAnimationFrame(run);
    /* Safety net: rAF never fires while the page is hidden (background tab,
       stalled frame), which would park every pending move forever. The flag
       keeps the coalescing — whichever fires first wins, the other no-ops. */
    window.setTimeout(run, 100);
  }

  function bootTabMovers() {
    moveAllTabMovers();
    /* the underline row scrolls on x (phone overflow, keyboard-driven
       scrollIntoView): a list scroll moves every item rect without firing
       any observed mutation, so track it directly — schedule() coalesces
       the burst and the rAF write glues the mark back each frame. */
    try {
      var watched = document.querySelectorAll(TABMOVER_LISTS);
      for (var w = 0; w < watched.length; w += 1) {
        watched[w].addEventListener('scroll', scheduleTabMovers, { passive: true });
      }
    } catch (err) { /* no-op */ }
    document.addEventListener('click', function (ev) {
      var t = ev.target;
      if (t && t.closest && t.closest(TABMOVER_LISTS)) scheduleTabMovers();
    });
    document.addEventListener('ds:specfilter', scheduleTabMovers);
    document.addEventListener('ds:tabchange', scheduleTabMovers);
    document.addEventListener('ds:navopen', scheduleTabMovers);
    window.addEventListener('hashchange', scheduleTabMovers);
    window.addEventListener('resize', scheduleTabMovers, { passive: true });
    window.addEventListener('load', scheduleTabMovers);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(scheduleTabMovers, function () { /* no-op */ });
    }
    if (window.MutationObserver) {
      var mo = new window.MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i += 1) {
          var target = muts[i].target;
          if (!target || !target.closest) continue;
          /* the movers' own writes must not re-trigger the engine */
          if (target.closest(TABMOVER_SPANS)) continue;
          if (target.closest(TABMOVER_LISTS)) { scheduleTabMovers(); return; }
        }
      });
      mo.observe(document.documentElement, {
        subtree: true, childList: true, attributes: true,
        attributeFilter: ['aria-current', 'aria-selected', 'aria-pressed', 'style', 'hidden', 'class']
      });
    } else {
      window.addEventListener('scroll', scheduleTabMovers, { passive: true, capture: true });
    }
    document.addEventListener('DOMContentLoaded', moveAllTabMovers, { once: true });
  }

  bootTabMovers();

  /* ================================================================ STICK ===
     Shared sticky-bar stuck state (shell.css §S4): every `.ds-stick`
     condenses past the top via `.is-stuck`. Self-booting like the rail-dot
     and tab movers — pages carry data-ds-manual, so this never waits for
     DS.init(). Idempotent: bars collect once, one scroll listener total.
     Pages keep only their own offset measurement (e.g. pitch --p-stick);
     no page-local scroll listener toggles is-stuck. */
  var stickBars = [];
  var stickBooted = false;
  var stickTick = false;
  function syncStick() {
    stickTick = false;
    var y = (typeof window.scrollY === 'number') ? window.scrollY : (window.pageYOffset || 0);
    for (var i = 0; i < stickBars.length; i += 1) {
      var bar = stickBars[i];
      if (bar && bar.isConnected !== false) bar.classList.toggle('is-stuck', y > 0);
    }
  }
  function scheduleStick() {
    if (stickTick) return;
    stickTick = true;
    if (window.requestAnimationFrame) window.requestAnimationFrame(syncStick);
    else window.setTimeout(syncStick, 16);
  }
  function collectStickBars() {
    var bars = document.querySelectorAll('.ds-stick');
    var changed = false;
    Array.prototype.forEach.call(bars, function (bar) {
      if (stickBars.indexOf(bar) === -1) { stickBars.push(bar); changed = true; }
    });
    return changed;
  }
  function bootStick() {
    if (stickBooted) { collectStickBars(); syncStick(); return; }
    stickBooted = true;
    collectStickBars();
    if (!stickBars.length) return;
    syncStick();
    on(window, 'scroll', scheduleStick, { passive: true });
    document.addEventListener('DOMContentLoaded', function () {
      collectStickBars();
      syncStick();
    }, { once: true });
  }

  bootStick();

  /* ================================================================ INIT ==== */
  function ready(el) {
    return isEl(el) && el.hasAttribute('data-ds-ready');
  }

  function markAll(el, list) {
    attr(el, 'data-ds-ready', '');
    (list || []).forEach(function (node) { if (isEl(node)) attr(node, 'data-ds-ready', ''); });
  }

  function init(root) {
    var scope = isEl(root) ? root : document;
    var fresh = [];

    /* tabs */
    var tabRoots = scope.querySelectorAll('[data-ds-tabs],.ds-tabs,[role="tablist"]');
    Array.prototype.forEach.call(tabRoots, function (el) {
      if (ready(el)) return;
      if (!el.querySelector('[role="tab"]') && !el.hasAttribute('data-ds-tabs')) return;
      if (el.closest('[data-ds-ready]') && !el.hasAttribute('data-ds-tabs') && !el.matches('.ds-tabs')) return;
      try { fresh.push(Tabs(el, { orientation: attr(el, 'data-ds-orientation') || undefined })); } catch (err) { /* no-op */ }
    });

    /* menus */
    var triggers = scope.querySelectorAll('[data-ds-menu-trigger]');
    Array.prototype.forEach.call(triggers, function (trigger) {
      if (ready(trigger)) return;
      var sel = attr(trigger, 'aria-controls');
      var panel = sel ? document.getElementById(sel) : null;
      if (!panel) {
        var byAttr = attr(trigger, 'data-ds-menu');
        if (byAttr) panel = document.querySelector(byAttr.charAt(0) === '#' ? byAttr : '#' + byAttr);
      }
      if (!panel) panel = trigger.parentElement ? trigger.parentElement.querySelector('[role="menu"]') : null;
      if (!panel) return;
      try { fresh.push(MenuButton(trigger, panel, { anchor: true, typeahead: attr(trigger, 'data-ds-typeahead') !== 'off' })); } catch (err) { /* no-op */ }
    });

    /* nav drawer — the media-aware rail (§21) */
    var navRoots = scope.querySelectorAll('[data-ds-nav]');
    Array.prototype.forEach.call(navRoots, function (el) {
      if (ready(el)) return;
      try {
        Nav(el, { breakpoint: attr(el, 'data-ds-breakpoint') });
        fresh.push(el);
      } catch (err) { /* one malformed rail must not stop the rest */ }
    });

    /* overlays / dialogs */
    var overlays = scope.querySelectorAll('[data-ds-dialog],[data-ds-overlay],dialog.ds-dialog,.ds-dialog');
    Array.prototype.forEach.call(overlays, function (el) {
      if (ready(el)) return;
      if (el.tagName === 'DIALOG' && !el.classList.contains('ds-dialog') && !el.hasAttribute('data-ds-dialog')) return;
      try {
        Overlay(el, { label: attr(el, 'data-ds-label-text') || null });
        fresh.push(el);
      } catch (err) { /* one malformed overlay must not stop the rest */ }
    });

    /* declarative openers / closers */
    Array.prototype.forEach.call(scope.querySelectorAll('[data-ds-open]'), function (btn) {
      if (ready(btn)) return;
      var id = attr(btn, 'data-ds-open');
      var target = document.getElementById(id);
      if (!target) return;
      var api = byElement.get(target);
      if (!api) return;
      markAll(btn);
      on(btn, 'click', function (ev) {
        ev.preventDefault();
        api.open({ invoker: btn });
      });
      fresh.push(api);
    });

    Array.prototype.forEach.call(scope.querySelectorAll('[data-ds-close]'), function (btn) {
      if (ready(btn)) return;
      var host = btn.closest('[data-ds-dialog],[data-ds-overlay],.ds-dialog,dialog');
      var api = host ? byElement.get(host) : null;
      if (!api) return;
      markAll(btn);
      on(btn, 'click', function (ev) {
        ev.preventDefault();
        api.close('button');
      });
      fresh.push(api);
    });

    /* toasts */
    Array.prototype.forEach.call(scope.querySelectorAll('[data-ds-toast]'), function (el) {
      if (ready(el)) return;
      try { fresh.push(Toast(el, {})); } catch (err) { /* no-op */ }
    });

    /* copy buttons */
    Array.prototype.forEach.call(scope.querySelectorAll('[data-ds-copy]'), function (btn) {
      if (ready(btn)) return;
      markAll(btn);
      on(btn, 'click', function (ev) {
        ev.preventDefault();
        copy(resolveCopyText(attr(btn, 'data-ds-copy')), btn);
      });
      fresh.push(btn);
    });

    return fresh;
  }

  /* ================================================================ PUBLIC == */
  var DS = {
    __ds: true,
    version: VERSION,
    init: init,
    tabs: Tabs,
    menu: function (trigger, panel, options) {
      if (isEl(panel)) return MenuButton(trigger, panel, options);
      /* DS.menu(panelOrTrigger, options) */
      if (isEl(trigger)) {
        var panelEl = document.getElementById(attr(trigger, 'aria-controls') || '') ||
                      (trigger.parentElement ? trigger.parentElement.querySelector('[role="menu"]') : null);
        if (!panelEl) throw new Error('DS.menu: panel not found for trigger');
        return MenuButton(trigger, panelEl, panel || {});
      }
      throw new Error('DS.menu: trigger required');
    },
    overlay: Overlay,
    dialog: Overlay,
    nav: Nav,
    toast: function (target, options) {
      if (isEl(target)) return Toast(target, options);
      var cfg = options || {};
      var host = document.getElementById('ds-toast-region') || document.body;
      var node = document.createElement('div');
      node.className = 'ds-toast';
      node.setAttribute('data-ds-toast', '');
      var body = document.createElement('span');
      body.className = 'ds-toast__message';
      body.setAttribute('data-ds-toast-message', '');
      body.textContent = String(target === undefined ? '' : target);
      node.appendChild(body);
      if (cfg.action) {
        var action = document.createElement('button');
        action.type = 'button';
        action.className = 'ds-toast__action ds-btn ds-btn--xs';
        action.textContent = cfg.action.label || 'Undo';
        action.addEventListener('click', function () {
          if (cfg.action.onClick) cfg.action.onClick();
          api.hide('action');
        });
        node.appendChild(action);
      }
      host.appendChild(node);
      var api = Toast(node, cfg);
      api.show(target, cfg);
      return api;
    },
    announce: announce,
    copy: copy,
    railDot: { sync: scheduleRailDots, move: moveRailDot, all: moveAllRailDots },
    stick: { sync: syncStick, schedule: scheduleStick },
    focusPreserve: focusPreserve,
    prefersReducedMotion: reducedMotion,
    focusables: focusables,
    debug: {
      stats: function () {
        return {
          version: VERSION,
          listeners: liveListeners,
          instances: instances,
          ready: document.querySelectorAll('[data-ds-ready]').length,
          openOverlays: openOverlays.length,
          openMenus: openMenus.length
        };
      },
      /** assert the top-most open overlay contains focus (ds:focuscheck) */
      focuscheck: function () {
        var top = openOverlays[openOverlays.length - 1];
        if (!top) return { ok: true, reason: 'no overlay open' };
        var active = document.activeElement;
        var inside = !!top.el && top.el.contains(active);
        var result = { ok: inside, active: active ? active.tagName + (active.id ? '#' + active.id : '') : null };
        emit(document, 'ds:focuscheck', result);
        return result;
      }
    }
  };

  /* the single global this file creates */
  window.DS = DS;

  /* auto-init after parse unless the page opts out (data-ds-manual) */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      if (!document.documentElement.hasAttribute('data-ds-manual')) init();
    }, { once: true });
  } else if (!document.documentElement.hasAttribute('data-ds-manual')) {
    init();
  }
}());
