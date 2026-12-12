/** Arguments for `showPickerChoices`. */
export interface PickerChoicesArg {
  failing: string | null;
  choices: Array<{ locator: string; score: number }>;
}

/**
 * Runs inside the browser via `evaluate()` — replaces the pick overlay with a
 * confirmation panel listing the ranked replacement locators. The chosen index
 * lands in `__piwiPickChoice` (-1 = skipped), polled from Node. While it shows,
 * `__piwiChoiceCleanup` takes it out of the page unanswered (a pick that ended
 * under it). Must stay fully self-contained.
 */
export function showPickerChoices(arg: PickerChoicesArg): void {
  const g = globalThis as any;
  const doc = g.document;
  if (!doc || !doc.body) {
    g.__piwiPickChoice = -1;
    return;
  }
  const Z = 2147483600;
  // The page's rules reach none of the list's elements, short of an `!important` one: the outermost one starts from
  // the initial values, each one inside it from the browser's defaults, before its own style.
  const OWN = 'all:initial;box-sizing:border-box;';
  const INSIDE = 'all:revert;box-sizing:border-box;';

  // An `__piwi` id, as every element Piwi adds to a page has: Pick on the image leaves Piwi's own out.
  const wrap = doc.createElement('div');
  wrap.id = '__piwi_picker_choices';
  wrap.style.cssText =
    OWN +
    `position:fixed;inset:0;z-index:${Z + 3};background:rgba(0,0,0,.45);` +
    'display:flex;align-items:center;justify-content:center;font:13px/1.5 system-ui,sans-serif;';
  const panel = doc.createElement('div');
  panel.style.cssText =
    INSIDE +
    'background:#111827;color:#f9fafb;border-radius:10px;padding:20px;' +
    'max-width:640px;width:90vw;max-height:70vh;overflow:auto;box-shadow:0 8px 40px rgba(0,0,0,.5);';
  // Syntax-highlight a locator expression, in the palette read on this panel's
  // dark background (self-contained — this whole function is serialized into
  // the page). Kept in sync by hand with `syntax-highlight.ts` and the copy in
  // overlay-element.ts: each must stay self-contained, since each is
  // serialized independently.
  const hlLocator = (expr: string): string => {
    const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const re =
      /('(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|([A-Za-z_$][\w$]*)(?=\s*\()|([A-Za-z_$][\w$]*)(?=\s*:)|(true|false|null|\d+)|([{}(),.])/g;
    let html = '';
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(expr)) !== null) {
      if (m.index > last) html += escHtml(expr.slice(last, m.index));
      const color = m[1] ? '#86efac' : m[2] ? '#d8b4fe' : m[3] ? '#93c5fd' : m[4] ? '#fcd34d' : '#9ca3af';
      html += `<span style="${INSIDE}color:${color}">${escHtml(m[0])}</span>`;
      last = re.lastIndex;
    }
    if (last < expr.length) html += escHtml(expr.slice(last));
    return html;
  };
  const title = doc.createElement('div');
  title.style.cssText = INSIDE + 'font-weight:600;margin-bottom:4px;';
  title.textContent = arg.failing ? 'Pick a replacement locator' : 'Pick a locator';
  const sub = doc.createElement('div');
  sub.style.cssText = INSIDE + 'color:#9ca3af;margin-bottom:12px;';
  if (arg.failing) {
    sub.innerHTML = `Replaces <code style="${INSIDE}font-family:ui-monospace,Menlo,monospace">${hlLocator(arg.failing)}</code> — ranked by stability score.`;
  } else {
    sub.textContent = 'For the element you picked — ranked by stability score.';
  }
  panel.appendChild(title);
  panel.appendChild(sub);

  const cleanup = () => {
    doc.removeEventListener('keydown', onKey, true);
    wrap.remove();
    if (g.__piwiChoiceCleanup === cleanup) delete g.__piwiChoiceCleanup;
  };
  const done = (choice: number) => {
    g.__piwiPickChoice = choice;
    cleanup();
  };
  const onKey = (e: any) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    done(-1);
  };

  arg.choices.forEach((c, i) => {
    const btn = doc.createElement('button');
    btn.style.cssText =
      INSIDE +
      'display:flex;justify-content:space-between;align-items:center;gap:12px;width:100%;' +
      'text-align:left;background:#0b1120;color:#f3f4f6;border:1px solid #374151;border-radius:6px;' +
      'padding:8px 12px;margin:0 0 8px;cursor:pointer;font:13px/1.55 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;';
    const code = doc.createElement('span');
    code.innerHTML = hlLocator(c.locator);
    code.style.cssText = INSIDE + 'word-break:break-all;';
    const score = doc.createElement('span');
    score.textContent = String(c.score);
    score.style.cssText = INSIDE + 'color:#c4b5fd;flex-shrink:0;font-variant-numeric:tabular-nums;';
    btn.appendChild(code);
    btn.appendChild(score);
    btn.addEventListener('click', (e: any) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      done(i);
    });
    panel.appendChild(btn);
  });

  const skip = doc.createElement('button');
  skip.style.cssText =
    INSIDE + 'background:none;border:none;color:#9ca3af;cursor:pointer;padding:6px 0 0;font:12px system-ui,sans-serif;';
  skip.textContent = 'Skip — keep the failure as-is (Esc)';
  skip.addEventListener('click', (e: any) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    done(-1);
  });
  panel.appendChild(skip);

  doc.addEventListener('keydown', onKey, true);
  g.__piwiChoiceCleanup = cleanup;
  wrap.appendChild(panel);
  // A modal dialog the page opened sits in the top layer and makes the rest of the page inert: Piwi's nodes go at
  // the end of the topmost one, unless it lays out `position: fixed` children in its own box (a transform, a filter,
  // containment…), and move as the page opens or closes a dialog, or takes one out of the document with them, to
  // where the page then lets them take input. Their clicks end at their roots: the page's listeners in the bubble
  // phase, a dialog's that closes on a click outside it among them, never see one. A modal dialog in an open shadow
  // root (a web component's) counts as one in the document. Kept in sync by hand with the copies in
  // overlay-element.ts and overlay-anchors.ts: each must stay self-contained, since each is serialized independently.
  // The open shadow roots in `node`'s tree, nested ones included.
  const openShadowRoots = (node: any): any[] => {
    if (typeof node?.querySelectorAll !== 'function') return [];
    const found: any[] = [];
    for (const el of [node, ...Array.from(node.querySelectorAll('*') as ArrayLike<any>)]) {
      if (el.shadowRoot) found.push(el.shadowRoot, ...openShadowRoots(el.shadowRoot));
    }
    return found;
  };
  // The modal dialogs in `root` itself, none where the browser knows no `:modal`.
  const modalsIn = (root: any): any[] => {
    try {
      return Array.from(root.querySelectorAll('dialog:modal') as ArrayLike<any>);
    } catch {
      return [];
    }
  };
  // The element a point of the viewport hits, inside the open shadow roots it hits.
  const deepAt = (x: number, y: number): any => {
    let at = doc.elementFromPoint(x, y);
    while (at?.shadowRoot) {
      const inner = at.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === at) break;
      at = inner;
    }
    return at;
  };
  // Whether `node` shows inside `modal`, across shadow roots and slots.
  const holds = (modal: any, node: any): boolean => {
    for (let n = node; n; n = n.assignedSlot ?? n.parentNode ?? n.host) if (n === modal) return true;
    return false;
  };
  const mount = (...nodes: any[]) => {
    // The watch follows the document and each open shadow root once it is found: those in the page as it starts,
    // those a later change adds, those a focus moves into, and, by a scan once a second while the page shows, those
    // attached to an element already in the page (a custom element defined late), which make no change the watch sees.
    // A root whose host leaves the page is let go. A node taken out on its own (its overlay's cleanup) stays out, and
    // once all are, the watch ends.
    const watched = { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] };
    const roots = new Set<any>();
    const watch = new g.MutationObserver((records: any[]) => {
      if (!kept().length) return stop();
      let modal = false;
      let removed = false;
      for (const r of records) {
        for (const added of Array.from(r.addedNodes as ArrayLike<any>)) {
          if (!nodes.includes(added) && adopt(openShadowRoots(added))) modal = true;
        }
        if (r.removedNodes.length) removed = true;
      }
      if (removed && prune()) modal = true;
      if (modal || records.some((r) => r.type === 'attributes') || !kept().every((node) => node.isConnected)) move();
    });
    // Watches the roots of `list` not watched yet; whether one of them holds a modal dialog.
    const adopt = (list: any[]): boolean => {
      let modal = false;
      for (const root of list) {
        if (roots.has(root)) continue;
        roots.add(root);
        watch.observe(root, watched);
        if (modalsIn(root).length) modal = true;
      }
      return modal;
    };
    const onFocus = (e: any) => {
      if (!kept().length) return stop();
      const path: any[] = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (adopt(path.filter((node) => node && node.nodeType === 11 && node.host))) move();
    };
    // Lets go of the roots whose host left the page (found again, a root is watched again); whether there was one.
    const prune = (): boolean => {
      let gone = false;
      for (const root of roots) {
        if (root.host && !root.host.isConnected) {
          roots.delete(root);
          gone = true;
        }
      }
      return gone;
    };
    const sweep = g.setInterval(() => {
      if (!kept().length) return stop();
      if (doc.hidden) return;
      if (adopt(openShadowRoots(doc))) move();
    }, 1000);
    const stop = () => {
      watch.disconnect();
      g.clearInterval(sweep);
      doc.removeEventListener('focusin', onFocus, true);
    };
    const kept = () => nodes.filter((node) => node.parentNode);
    const topModal = (): any => {
      const modals = [...roots].flatMap(modalsIn);
      if (modals.length < 2) return modals[0] ?? null;
      // The top layer's order is not the document's. The topmost dialog's backdrop covers the viewport, and a
      // backdrop hits as its dialog: the dialogs holding what the viewport's middle hits, else those holding what the
      // middle of their own box hits; the innermost of those.
      const holding = (x: number, y: number) => {
        const at = deepAt(x, y);
        return modals.filter((modal) => !!at && holds(modal, at));
      };
      const innermost = (list: any[]) => list.filter((modal) => !list.some((o) => o !== modal && holds(modal, o)));
      const middle = innermost(holding(g.innerWidth / 2, g.innerHeight / 2));
      if (middle.length) return middle[middle.length - 1];
      const own = innermost(
        modals.filter((modal) => {
          const r = modal.getBoundingClientRect();
          return holding(r.left + r.width / 2, r.top + r.height / 2).includes(modal);
        }),
      );
      return own[own.length - 1] ?? modals[modals.length - 1];
    };
    const mountParent = (): any => {
      const modal = topModal();
      if (!modal) return doc.body;
      const s = g.getComputedStyle(modal);
      const holdsFixed =
        s.transform !== 'none' ||
        s.perspective !== 'none' ||
        s.filter !== 'none' ||
        /\b(paint|layout|strict|content)\b/.test(s.contain) ||
        /\b(transform|perspective|filter)\b/.test(s.willChange);
      return holdsFixed ? doc.body : modal;
    };
    const move = () => {
      const to = mountParent();
      for (const node of kept()) if (node.parentNode !== to) to.appendChild(node);
    };
    adopt([doc, ...openShadowRoots(doc)]);
    const parent = mountParent();
    for (const node of nodes) {
      parent.appendChild(node);
      for (const type of [
        'click',
        'dblclick',
        'auxclick',
        'contextmenu',
        'pointerdown',
        'pointerup',
        'mousedown',
        'mouseup',
      ]) {
        node.addEventListener(type, (e: any) => e.stopPropagation());
      }
    }
    doc.addEventListener('focusin', onFocus, true);
  };
  mount(wrap);
}
