/* eslint-disable */
// @ts-nocheck
/**
 * The in-iframe snapshot-only chrome layered on top of the shared picker core
 * (`@piwitests/picker-dom`'s `installPickerOverlay`, run in `'postMessage'`
 * transport — see `snapshot-picker-document.ts`): pre-highlighting likely
 * elements, text search, extended inertness (nothing in a dead snapshot
 * should ever react), and reporting content height so the opaque-origin host
 * can size the iframe without reading its document.
 *
 * Authored as a self-contained function (no references to this module's
 * scope; all config passed as the single argument) and serialized into the
 * sandboxed DOM-snapshot iframe via `String(installSnapshotPickerExtras)`,
 * ahead of the shared core overlay in the same `<script>` tag.
 *
 * Lives in `shared/` (not `app/utils/`) so the document assembly that
 * serializes it can run both in the browser (demo `srcdoc`) and on the server
 * (the `dom-snapshot-frame` endpoint). `@ts-nocheck` because it is
 * browser-context DOM code that never executes in this module — it is only
 * ever stringified — which keeps the pure host-side helpers fully type-checked.
 */
export function installSnapshotPickerExtras() {
  var doc = document;
  var g = window;
  var Z = 2147483600;

  // ── Guidance: pre-highlight likely elements + text search ──────────────────
  // The host derives search hints from the healing result and drives a search
  // box; both find elements by visible text and outline them, so the user does
  // not have to hunt for the element the failing locator meant to hit.

  var hintBoxes = [];
  function clearHints() {
    for (var i = 0; i < hintBoxes.length; i++) {
      if (hintBoxes[i].parentNode) hintBoxes[i].parentNode.removeChild(hintBoxes[i]);
    }
    hintBoxes = [];
  }
  // Case and accents never matter, as in `foldText` (`#shared/utils/fold-text`), which this serialized code cannot import.
  function norm(s) {
    return (s || '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[\u00f8\u0142\u0111\u0127\u0131]/g, function (c) {
        return { '\u00f8': 'o', '\u0142': 'l', '\u0111': 'd', '\u0127': 'h', '\u0131': 'i' }[c];
      })
      .normalize('NFC');
  }
  function textMatches(hintText) {
    var q = norm(hintText);
    if (q.length < 2) return [];
    var all = doc.querySelectorAll(
      'button,a,[role],h1,h2,h3,h4,h5,h6,label,summary,input,textarea,select,option,span,li,td,th,p',
    );
    var exact = [];
    var partial = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var t = norm(el.textContent);
      if (!t) {
        var pl = norm((el.getAttribute && (el.getAttribute('placeholder') || el.getAttribute('aria-label'))) || '');
        if (pl && (pl === q || pl.indexOf(q) !== -1)) exact.push(el);
        continue;
      }
      if (t.length > 120) continue; // skip large containers
      if (t === q) exact.push(el);
      else if (t.indexOf(q) !== -1 && t.length < q.length + 30) partial.push(el);
    }
    return exact.concat(partial);
  }
  function box(el, color) {
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    var b = doc.createElement('div');
    b.__piwiHint = true;
    b.style.cssText =
      'position:fixed;pointer-events:none;z-index:' +
      (Z + 1) +
      ';box-sizing:border-box;border-radius:3px;' +
      'transition:opacity .3s;border:2px solid ' +
      color +
      ';box-shadow:0 0 0 3px ' +
      color +
      '55;' +
      'left:' +
      r.left +
      'px;top:' +
      r.top +
      'px;width:' +
      r.width +
      'px;height:' +
      r.height +
      'px;';
    doc.body.appendChild(b);
    hintBoxes.push(b);
    return b;
  }
  function scrollHostTo(el) {
    var r = el.getBoundingClientRect();
    g.parent.postMessage({ type: 'piwiScrollTo', y: r.top }, '*');
  }
  function highlightHints(hints) {
    clearHints();
    if (!hints || !hints.length) return;
    var best = null;
    for (var i = 0; i < hints.length; i++) {
      var h = hints[i];
      var matches = textMatches(h && h.text);
      for (var j = 0; j < Math.min(matches.length, 3); j++) {
        box(matches[j], '#f59e0b');
        if (!best) best = matches[j];
      }
    }
    if (best) scrollHostTo(best);
    // Fade after a few seconds so the outlines never obscure the pick target.
    setTimeout(function () {
      for (var i = 0; i < hintBoxes.length; i++) hintBoxes[i].style.opacity = '0';
    }, 2600);
    setTimeout(clearHints, 3000);
  }
  var searchMatches = [];
  var searchIdx = 0;
  function reportSearch() {
    g.parent.postMessage(
      { type: 'piwiSearchResult', count: searchMatches.length, index: searchMatches.length ? searchIdx : -1 },
      '*',
    );
  }
  function focusSearchMatch() {
    clearHints();
    var el = searchMatches[searchIdx];
    if (!el) return;
    box(el, '#7c3aed');
    scrollHostTo(el);
    reportSearch();
  }
  function doSearch(q) {
    searchMatches = textMatches(q);
    searchIdx = 0;
    if (!searchMatches.length) {
      clearHints();
      reportSearch();
      return;
    }
    focusSearchMatch();
  }
  function cycleSearch() {
    if (!searchMatches.length) return;
    searchIdx = (searchIdx + 1) % searchMatches.length;
    focusSearchMatch();
  }

  // The iframe rarely holds keyboard focus — the modal's focus-trap keeps it in
  // the parent — so the host forwards search/highlight guidance commands here.
  // Arrow/Esc key forwarding is the shared core overlay's own concern
  // (`piwiPickerKey`, handled by `installPickerOverlay` itself).
  function onParentMsg(e) {
    var d = e.data;
    if (!d || typeof d.type !== 'string') return;
    if (d.type === 'piwiHighlight') {
      try {
        highlightHints(d.hints);
      } catch (err) {}
    } else if (d.type === 'piwiSearch') {
      try {
        doSearch(d.q);
      } catch (err) {}
    } else if (d.type === 'piwiSearchNext') {
      try {
        cycleSearch();
      } catch (err) {}
    } else if (d.type === 'piwiClearHints') {
      try {
        clearHints();
      } catch (err) {}
    }
  }
  g.addEventListener('message', onParentMsg, false);

  // Every interaction the snapshot must swallow so it behaves as an inert
  // picture: a click must never navigate a link, submit a form, activate a
  // control, type into a field, or start a drag/selection. `mousemove`, `click`
  // and `keydown` are the shared core overlay's own concern; this list stays
  // installed for the whole picker lifetime, on top of the core's own (looser)
  // suppression — intentionally STRICTER than the reporter's live picker, which
  // runs on a real page the user may still want to interact with. Here the page
  // is a dead snapshot, so nothing should react.
  function stop(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  var INERT_EVENTS = [
    'mousedown',
    'mouseup',
    'pointerdown',
    'pointerup',
    'auxclick',
    'dblclick',
    'contextmenu',
    'submit',
    'beforeinput',
    'input',
    'change',
    'paste',
    'cut',
    'drop',
    'dragstart',
    'keypress',
    'keyup',
    'touchstart',
    'touchend',
  ];
  for (var i = 0; i < INERT_EVENTS.length; i++) doc.addEventListener(INERT_EVENTS[i], stop, true);

  g.__piwiSnapshotExtras = {
    onPick: function () {
      clearHints();
      stopFramePointer();
    },
    onClose: function () {
      clearHints();
      stopFramePointer();
      g.removeEventListener('message', onParentMsg, false);
      for (var i = 0; i < INERT_EVENTS.length; i++) doc.removeEventListener(INERT_EVENTS[i], stop, true);
    },
  };

  // ── Report full content height so the host can size the (opaque-origin)
  // iframe without reading its document. Replaces parent-side measurement. ────
  function reportHeight() {
    var h = Math.max(doc.documentElement ? doc.documentElement.scrollHeight : 0, doc.body ? doc.body.scrollHeight : 0);
    if (h > 0) g.parent.postMessage({ type: 'piwiContentHeight', height: h }, '*');
  }
  reportHeight();
  try {
    if (g.ResizeObserver) {
      var ro = new g.ResizeObserver(reportHeight);
      if (doc.documentElement) ro.observe(doc.documentElement);
      if (doc.body) ro.observe(doc.body);
    }
  } catch (err) {
    /* height stays at the recorded viewport */
  }

  // ── A child frame's pointer (`relayFramePointer`): the picker sees it on the iframe, which a click picks, and a note
  // says so, until the pointer leaves the frame or the picking ends. ────
  var frameNote = null;
  var framePicking = true;
  function stopFramePointer() {
    framePicking = false;
    hideFrameNote();
  }
  function hideFrameNote() {
    if (frameNote && frameNote.parentNode) frameNote.parentNode.removeChild(frameNote);
    frameNote = null;
  }
  function showFrameNote(frame) {
    var r = frame.getBoundingClientRect();
    if (!frameNote) {
      frameNote = doc.createElement('div');
      frameNote.__piwiHint = true;
      frameNote.setAttribute('role', 'status');
      frameNote.setAttribute('data-piwi-frame-note', '');
      frameNote.textContent = 'Inside a frame: a click picks the frame itself.';
      frameNote.style.cssText =
        'all:initial;position:fixed;pointer-events:none;z-index:' +
        (Z + 2) +
        ';font:12px/1.4 system-ui,sans-serif;color:#fff;background:#3b0764;padding:2px 6px;border-radius:4px;';
      doc.body.appendChild(frameNote);
    }
    // Below the frame, clear of the label the picker writes above what it outlines.
    frameNote.style.left = Math.max(0, r.left) + 'px';
    frameNote.style.top = Math.max(0, Math.min(r.bottom + 6, g.innerHeight - 24)) + 'px';
  }
  g.addEventListener('message', function (event) {
    var data = event.data;
    if (!framePicking || !data || data.type !== 'piwiFramePointer') return;
    if (data.event === 'leave') return hideFrameNote();
    if (data.event !== 'mousemove' && data.event !== 'click') return;
    var frames = doc.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].contentWindow !== event.source) continue;
      var r = frames[i].getBoundingClientRect();
      var x = r.left + (Number(data.x) || 0);
      var y = r.top + (Number(data.y) || 0);
      showFrameNote(frames[i]);
      frames[i].dispatchEvent(
        new MouseEvent(data.event, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y }),
      );
      return;
    }
  });
  doc.addEventListener(
    'mousemove',
    function (event) {
      if (!event.target || event.target.tagName !== 'IFRAME') hideFrameNote();
    },
    true,
  );
}

/**
 * A child frame's pointer, told to its parent as `piwiFramePointer` (a move or a click, where in the frame, or `leave`
 * as it leaves the frame), and its own child frames' told on in its parent's terms: the picker of the page sees each on
 * the iframe that holds it. Serialized with `String(...)`, never run in this module.
 */
export function relayFramePointer() {
  var tell = function (type, x, y) {
    parent.postMessage({ type: 'piwiFramePointer', event: type, x: x, y: y }, '*');
  };
  document.addEventListener(
    'mousemove',
    function (event) {
      tell('mousemove', event.clientX, event.clientY);
    },
    true,
  );
  document.addEventListener(
    'click',
    function (event) {
      tell('click', event.clientX, event.clientY);
    },
    true,
  );
  document.addEventListener('mouseout', function (event) {
    if (!event.relatedTarget) tell('leave', 0, 0);
  });
  addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.type !== 'piwiFramePointer') return;
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      if (frames[i].contentWindow !== event.source) continue;
      var r = frames[i].getBoundingClientRect();
      tell(data.event, r.left + (Number(data.x) || 0), r.top + (Number(data.y) || 0));
      return;
    }
  });
}

/**
 * Applies, in the snapshot iframe, the live state the renderer could only mark
 * (`renderedAttributes` in `server/utils/dom-snapshot-render.ts` writes the
 * `data-piwi-*` markers): the custom elements the page had defined, so its
 * `:defined` styles match; modal dialogs and open popovers in the top layer;
 * every element's scroll offsets; a box over the action's target; a dot
 * where the mouse was, with the element under it styled as `:hover`; and, on
 * the failure-time snapshot, what the reporter read at test end
 * (`data-piwi-page-state`): the focused element styled as `:focus`, the
 * hovered one as `:hover`, a text selection highlighted, indeterminate
 * checkboxes. It runs
 * first in both the picker and the read-only documents, so the picker overlay
 * installs over the page as it was. A browser without declarative shadow DOM
 * gets its shadow roots attached here too. The page's own scroll offset can't
 * apply in a frame as tall as its content, so it goes to the host as
 * `piwiScrollTo`, right after the frame's height; an open modal dialog or
 * popover goes instead, being what the page showed on top. A child frame
 * (`child`), whose iframe keeps the size the page gave it, scrolls its own
 * document. Serialized with `String(...)`, like the scripts around it.
 */
export function restoreSnapshotState(child) {
  var doc = document;
  var g = window;

  // The document and every open shadow root in it.
  var roots = [doc];
  for (var r = 0; r < roots.length; r++) {
    var templates = roots[r].querySelectorAll('template[shadowrootmode]');
    for (var t = 0; t < templates.length; t++) {
      var host = templates[t].parentNode;
      try {
        if (host && host.nodeType === 1 && !host.shadowRoot) {
          host.attachShadow({ mode: 'open' }).appendChild(templates[t].content);
          templates[t].remove();
        }
      } catch (err) {}
    }
    var all = roots[r].querySelectorAll('*');
    for (var a = 0; a < all.length; a++) if (all[a].shadowRoot) roots.push(all[a].shadowRoot);
  }
  function each(selector, apply) {
    var found = [];
    for (var i = 0; i < roots.length; i++) {
      var matches = roots[i].querySelectorAll(selector);
      for (var j = 0; j < matches.length; j++) found.push(matches[j]);
    }
    for (var k = 0; k < found.length; k++) {
      try {
        apply(found[k]);
      } catch (err) {}
    }
    return found;
  }

  var names = ((doc.body && doc.body.getAttribute('data-piwi-custom-elements')) || '').split(',');
  for (var n = 0; n < names.length; n++) {
    try {
      if (names[n] && g.customElements && !g.customElements.get(names[n])) {
        g.customElements.define(names[n], class extends HTMLElement {});
      }
    } catch (err) {}
  }

  // A modal stays open: no Escape, no close request.
  doc.addEventListener(
    'cancel',
    function (e) {
      e.preventDefault();
    },
    true,
  );
  // Inert while it opens, so it focuses nothing and keyboard focus stays in the host page.
  var modals = each('dialog[data-piwi-modal]', function (el) {
    el.removeAttribute('open');
    el.inert = true;
    try {
      el.showModal();
    } catch (err) {
      el.setAttribute('open', '');
    }
    el.inert = false;
  });
  // Manual, so neither a click nor another popover dismisses it.
  var popovers = each('[data-piwi-popover-open]', function (el) {
    el.setAttribute('popover', 'manual');
    el.showPopover();
  });

  // The action's target: a box over it in the top layer, placed again whenever the layout or a scroll moves it.
  var targets = each('[data-piwi-target]', function () {});
  var targetMarks = [];
  function markTargets() {
    for (var i = 0; i < targets.length; i++) {
      var mark = targetMarks[i];
      if (!mark) {
        mark = doc.createElement('div');
        mark.setAttribute('data-piwi-target-mark', '');
        mark.setAttribute('aria-hidden', 'true');
        doc.documentElement.appendChild(mark);
        targetMarks[i] = mark;
        try {
          mark.setAttribute('popover', 'manual');
          mark.showPopover();
        } catch (err) {}
      }
      var r = targets[i].getBoundingClientRect();
      mark.style.cssText =
        'position:fixed;inset:auto;left:' +
        (r.left - 3) +
        'px;top:' +
        (r.top - 3) +
        'px;width:' +
        (r.width + 6) +
        'px;height:' +
        (r.height + 6) +
        'px;margin:0;padding:0;box-sizing:border-box;overflow:visible;' +
        'border:2px solid #0ea5e9;border-radius:4px;background:rgba(14,165,233,0.18);' +
        'box-shadow:0 0 0 3px rgba(14,165,233,0.35);pointer-events:none;z-index:2147483646;' +
        (r.width > 0 || r.height > 0 ? '' : 'display:none;');
    }
  }
  if (targets.length) {
    doc.addEventListener('scroll', markTargets, true);
    g.addEventListener('resize', markTargets);
    g.addEventListener('load', markTargets);
    try {
      var watcher = new ResizeObserver(markTargets);
      watcher.observe(doc.documentElement);
      for (var w = 0; w < targets.length; w++) watcher.observe(targets[w]);
    } catch (err) {}
  }

  var page = { x: 0, y: 0 };
  function scroll() {
    each('[data-piwi-scroll-top],[data-piwi-scroll-left]', function (el) {
      var top = Number(el.getAttribute('data-piwi-scroll-top')) || 0;
      var left = Number(el.getAttribute('data-piwi-scroll-left')) || 0;
      if (!child && (el === doc.documentElement || el === doc.body)) {
        page = { x: left, y: top };
        return;
      }
      el.scrollTop = top;
      el.scrollLeft = left;
    });
  }
  scroll();
  markTargets();
  // Images change scroll heights as they load, so the offsets apply again then.
  g.addEventListener('load', scroll);

  // A pseudo-class can't be set from a script, so each rule using one gets a
  // copy, right after it and as specific, that reads a marker attribute instead.
  var PSEUDO_CLASSES = [
    [/:hover(?![-\w])/g, '[data-piwi-hover]'],
    [/:focus-visible(?![-\w])/g, '[data-piwi-focus-visible]'],
    [/:focus-within(?![-\w])/g, '[data-piwi-focus-within]'],
    [/:focus(?![-\w])/g, '[data-piwi-focus]'],
  ];
  function mirror(rules, owner) {
    for (var i = rules.length - 1; i >= 0; i--) {
      var rule = rules[i];
      if (rule.selectorText === undefined) {
        if (rule.cssRules) mirror(rule.cssRules, rule);
        continue;
      }
      var copy = rule.cssText;
      for (var p = 0; p < PSEUDO_CLASSES.length; p++) copy = copy.replace(PSEUDO_CLASSES[p][0], PSEUDO_CLASSES[p][1]);
      if (copy === rule.cssText) continue;
      try {
        owner.insertRule(copy, i + 1);
      } catch (err) {}
    }
  }
  function mirrorStyleSheets() {
    for (var i = 0; i < roots.length; i++) {
      var sheets = roots[i].styleSheets || [];
      for (var j = 0; j < sheets.length; j++) {
        try {
          mirror(sheets[j].cssRules, sheets[j]);
        } catch (err) {}
      }
    }
  }
  // The element itself, then up through its ancestors and shadow hosts.
  function markUp(el, attr) {
    for (; el; el = el.parentElement || (el.parentNode && el.parentNode.host)) el.setAttribute(attr, '');
  }
  // A rule the page's own rules come after, in the root (document or shadow root) holding `el`: first in the root's
  // first style sheet, which adds no element a locator could count, else in a style element of its own, first.
  function addStyle(el, css) {
    var root = el.getRootNode ? el.getRootNode() : doc;
    try {
      var first = root.styleSheets && root.styleSheets[0];
      if (first && !first.disabled && !first.media.length) {
        first.insertRule(css, 0);
        return;
      }
    } catch (err) {}
    var style = doc.createElement('style');
    style.textContent = css;
    if (root === doc) (doc.head || doc.documentElement).prepend(style);
    else root.prepend(style);
  }

  // What the page was doing at test end, as the reporter read it: elements by
  // element path (`@piwitests/core/page-interaction`), text by offset.
  var state = null;
  try {
    state = JSON.parse(doc.documentElement.getAttribute('data-piwi-page-state') || 'null');
  } catch (err) {}
  function resolvePath(path) {
    var node = null;
    var levels = String(path).split('|');
    for (var l = 0; l < levels.length; l++) {
      node = l === 0 ? doc : node && node.shadowRoot;
      var steps = levels[l].split('/');
      for (var st = 0; st < steps.length && node; st++) {
        var step = steps[st].split(':');
        var count = 0;
        var found = null;
        for (var k = 0; k < node.children.length && !found; k++) {
          if (node.children[k].localName === step[0] && ++count === Number(step[1])) found = node.children[k];
        }
        node = found;
      }
    }
    return node;
  }
  var SKIPPED_TEXT = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'];
  function textAt(point) {
    var el = point && resolvePath(point.path);
    if (!el) return null;
    var walker = doc.createTreeWalker(el, 4);
    var left = point.offset;
    var last = null;
    for (var text = walker.nextNode(); text; text = walker.nextNode()) {
      if (SKIPPED_TEXT.indexOf(text.parentElement && text.parentElement.tagName) !== -1) continue;
      last = text;
      if (left <= text.data.length) return [text, left];
      left -= text.data.length;
    }
    return last ? [last, last.data.length] : [el, 0];
  }
  var focused = state && state.focus && resolvePath(state.focus.path);
  if (focused) {
    focused.setAttribute('data-piwi-focus', '');
    markUp(focused, 'data-piwi-focus-within');
    if (state.focus.visible) {
      focused.setAttribute('data-piwi-focus-visible', '');
      // The browser's own focus ring, which no page stylesheet holds.
      addStyle(
        focused,
        '[data-piwi-focus-visible]{outline:2px solid #2563eb;outline:auto 1px -webkit-focus-ring-color}',
      );
    }
  }
  var hoveredEl = state && state.hover && resolvePath(state.hover);
  if (hoveredEl) markUp(hoveredEl, 'data-piwi-hover');
  var boxes = (state && state.indeterminate) || [];
  for (var b = 0; b < boxes.length; b++) {
    var box = resolvePath(boxes[b]);
    if (box) box.indeterminate = true;
  }
  var from = state && state.selection && textAt(state.selection.start);
  var to = state && state.selection && textAt(state.selection.end);
  if (from && to) {
    try {
      var range = doc.createRange();
      range.setStart(from[0], from[1]);
      range.setEnd(to[0], to[1]);
      // A highlight, which a click in the frame can't clear; else the selection itself.
      if (g.CSS && g.CSS.highlights && g.Highlight) {
        g.CSS.highlights.set('piwi-selection', new g.Highlight(range));
        addStyle(doc.documentElement, '::highlight(piwi-selection){background-color:#b4d5fe;color:inherit}');
      } else {
        g.getSelection().removeAllRanges();
        g.getSelection().addRange(range);
      }
    } catch (err) {}
  }

  // The mouse where the last pointer action left it: a dot, and the element
  // under it marked hovered with its ancestors, unless the reporter read the
  // hovered element itself. The frame first has the recorded viewport's
  // height, so a point below it waits for the host to grow the frame to its
  // content.
  var pointer = (doc.documentElement.getAttribute('data-piwi-pointer') || '').split(',');
  var pointed = pointer.length !== 2;
  function hitAt(x, y) {
    var el = doc.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      var inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }
  function point() {
    var x = Number(pointer[0]) + page.x;
    var y = Number(pointer[1]) + page.y;
    if (pointed || !(x >= 0 && y >= 0 && x <= g.innerWidth && y <= g.innerHeight)) return;
    pointed = true;
    if (!hoveredEl) markUp(hitAt(x, y), 'data-piwi-hover');
    var dot = doc.createElement('div');
    dot.id = '__piwi_pointer';
    dot.style.cssText =
      'position:fixed;inset:auto;left:' +
      (x - 7) +
      'px;top:' +
      (y - 7) +
      'px;width:14px;height:14px;margin:0;padding:0;box-sizing:border-box;overflow:visible;' +
      'border:2px solid #fff;border-radius:50%;background:#ef4444;box-shadow:0 0 0 1px #b91c1c;' +
      'pointer-events:none;z-index:2147483647;';
    doc.documentElement.appendChild(dot);
    // In the top layer, so a modal dialog doesn't cover it.
    try {
      dot.setAttribute('popover', 'manual');
      dot.showPopover();
    } catch (err) {}
  }
  if (state || !pointed) mirrorStyleSheets();
  if (!pointed) {
    point();
    g.addEventListener('resize', point);
    g.addEventListener('load', point);
  }

  // The height goes first, so the host's canvas is tall enough to scroll to y.
  setTimeout(function () {
    var onTop = modals[0] || popovers[0];
    var y = onTop ? onTop.getBoundingClientRect().top : page.y;
    if (y <= 0) return;
    var height = Math.max(doc.documentElement.scrollHeight, (doc.body && doc.body.scrollHeight) || 0);
    g.parent.postMessage({ type: 'piwiContentHeight', height: height }, '*');
    g.parent.postMessage({ type: 'piwiScrollTo', y: y }, '*');
  }, 0);
}

/**
 * Each canvas of the page drawn from the screencast frame nearest the snapshot, as Playwright's trace viewer draws it:
 * a snapshot holds no canvas's pixels, so a canvas whose place in the page's viewport was recorded
 * (`data-piwi-canvas-rect`, read and taken off) shows a checkerboard under the frame's image cropped to that place,
 * once the image loaded; one placed past the viewport's right or bottom edge stays blank. With no image, or one that
 * does not load, every canvas shows the checkerboard alone. The image comes from `data-piwi-screencast` on the top
 * document (with `data-piwi-viewport`, the viewport it shows), or, in a child frame (`child`), from its parent's
 * `piwiScreencast` message, and goes on to each child frame holding a canvas. Serialized with `String(...)`, never run
 * in this module.
 */
export function drawSnapshotCanvases(child) {
  try {
    var doc = document;
    var roots = [doc];
    for (var r = 0; r < roots.length; r++) {
      var all = roots[r].querySelectorAll('*');
      for (var a = 0; a < all.length; a++) if (all[a].shadowRoot) roots.push(all[a].shadowRoot);
    }
    var find = function (selector) {
      var found = [];
      for (var i = 0; i < roots.length; i++) {
        var matches = roots[i].querySelectorAll(selector);
        for (var j = 0; j < matches.length; j++) found.push(matches[j]);
      }
      return found;
    };
    var canvases = find('canvas');
    var frames = find('iframe').filter(function (frame) {
      return /canvas/i.test(frame.getAttribute('srcdoc') || '');
    });
    if (!canvases.length && !frames.length) return;
    var places = canvases.map(function (canvas) {
      var rect = (canvas.getAttribute('data-piwi-canvas-rect') || '').split(',').map(Number);
      canvas.removeAttribute('data-piwi-canvas-rect');
      return rect.length === 4 && !rect.some(isNaN) ? rect : null;
    });

    var checkerboard = function (canvas) {
      var context = canvas.getContext('2d');
      if (!context) return null;
      var tile = doc.createElement('canvas');
      tile.width /= Math.floor(tile.width / 24);
      tile.height /= Math.floor(tile.height / 24);
      var paint = tile.getContext('2d');
      paint.fillStyle = 'lightgray';
      paint.fillRect(0, 0, tile.width, tile.height);
      paint.fillStyle = 'white';
      paint.fillRect(0, 0, tile.width / 2, tile.height / 2);
      paint.fillRect(tile.width / 2, tile.height / 2, tile.width, tile.height);
      context.fillStyle = context.createPattern(tile, 'repeat');
      context.fillRect(0, 0, canvas.width, canvas.height);
      return context;
    };
    var failed = function () {
      for (var i = 0; i < canvases.length; i++) {
        try {
          checkerboard(canvases[i]);
        } catch (err) {}
      }
    };

    var done = false;
    var draw = function (src, width, height) {
      if (done) return;
      done = true;
      var usable = typeof src === 'string' && src.indexOf('data:image/') === 0 && width > 0 && height > 0;
      var send = function (frame) {
        try {
          var message = usable
            ? { type: 'piwiScreencast', src: src, width: width, height: height }
            : { type: 'piwiScreencast', src: null };
          frame.contentWindow.postMessage(message, '*');
        } catch (err) {}
      };
      for (var f = 0; f < frames.length; f++) {
        frames[f].addEventListener('load', send.bind(null, frames[f]));
        send(frames[f]);
      }
      if (!canvases.length) return;
      if (!usable) return failed();
      var image = new Image();
      image.onload = function () {
        for (var i = 0; i < canvases.length; i++) {
          try {
            var rect = places[i];
            if (!rect) continue;
            var left = rect[0] / width;
            var top = rect[1] / height;
            var right = rect[2] / width;
            var bottom = rect[3] / height;
            if (left > 1 || top > 1) continue;
            var canvas = canvases[i];
            var context = checkerboard(canvas);
            if (!context) continue;
            var w = image.naturalWidth;
            var h = image.naturalHeight;
            context.drawImage(
              image,
              left * w,
              top * h,
              (right - left) * w,
              (bottom - top) * h,
              0,
              0,
              canvas.width,
              canvas.height,
            );
          } catch (err) {}
        }
      };
      image.onerror = failed;
      image.src = src;
    };

    if (child) {
      addEventListener('message', function (event) {
        var data = event.data;
        if (event.source !== parent || !data || data.type !== 'piwiScreencast') return;
        draw(data.src, Number(data.width), Number(data.height));
      });
    } else {
      var root = doc.documentElement;
      var size = (root.getAttribute('data-piwi-viewport') || '').split('x');
      draw(root.getAttribute('data-piwi-screencast'), Number(size[0]), Number(size[1]));
    }
  } catch (err) {}
}

/**
 * A child frame's in-frame script, after `restoreSnapshotState`: the frame is as inert as the page around it, so a
 * click on a link or a button, or a submit, leaves the recorded document in place. Serialized with `String(...)`, never
 * run in this module.
 */
export function inertSnapshotFrame() {
  document.addEventListener(
    'click',
    function (event) {
      var target = event.target && event.target.closest && event.target.closest('a,area,button,[type=submit]');
      if (target) event.preventDefault();
    },
    true,
  );
  document.addEventListener(
    'submit',
    function (event) {
      event.preventDefault();
    },
    true,
  );
}

/**
 * The read-only variant's in-iframe script: no picking overlay, just make the
 * snapshot inert (no navigation, no submits) and report its content height over
 * `postMessage` so the host can size the opaque-origin iframe. Kept here (with
 * the picker extras, `@ts-nocheck`) because it is browser-context code that only
 * ever runs after being serialized with `String(...)` — never in this module.
 */
export function readonlySnapshotScript() {
  var post = function () {
    var docEl = document.documentElement;
    var height = Math.max(docEl.scrollHeight, docEl.offsetHeight, (document.body && document.body.scrollHeight) || 0);
    parent.postMessage({ type: 'piwiContentHeight', height: height }, '*');
  };
  // Neutralize anything that would navigate or mutate away from the snapshot.
  document.addEventListener(
    'click',
    function (event) {
      var anchor = event.target && event.target.closest && event.target.closest('a,button,[type=submit]');
      if (anchor) event.preventDefault();
    },
    true,
  );
  document.addEventListener(
    'submit',
    function (event) {
      event.preventDefault();
    },
    true,
  );
  if (document.readyState === 'complete' || document.readyState === 'interactive') post();
  else document.addEventListener('DOMContentLoaded', post);
  addEventListener('load', post);
  try {
    new ResizeObserver(function () {
      post();
    }).observe(document.documentElement);
  } catch (err) {
    /* ResizeObserver may be unavailable — the load handler still reports once. */
  }
}
