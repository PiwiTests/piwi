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
  const topModal = (): any => {
    let modals: any[] = [];
    try {
      for (const root of [doc, ...openShadowRoots(doc)]) {
        modals.push(...Array.from(root.querySelectorAll('dialog:modal') as ArrayLike<any>));
      }
    } catch {
      modals = [];
    }
    if (modals.length < 2) return modals[0] ?? null;
    // The top layer's order is not the document's. The topmost dialog's backdrop covers the viewport, and a backdrop
    // hits as its dialog: the dialogs holding what the viewport's middle hits, else those holding what the middle of
    // their own box hits; the innermost of those.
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
  const mount = (...nodes: any[]) => {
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
    // A node taken out on its own (its overlay's cleanup) stays out, and once all are, the watch ends. The watch
    // reaches into each open shadow root, those the page adds later included.
    const watched = { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] };
    const watch = new g.MutationObserver((records: any[]) => {
      const kept = nodes.filter((node) => node.parentNode);
      if (!kept.length) {
        watch.disconnect();
        return;
      }
      let rooted = false;
      for (const r of records) {
        for (const added of Array.from(r.addedNodes as ArrayLike<any>)) {
          for (const root of openShadowRoots(added)) {
            watch.observe(root, watched);
            rooted = true;
          }
        }
      }
      if (!rooted && !records.some((r) => r.type === 'attributes') && kept.every((node) => node.isConnected)) return;
      const to = mountParent();
      for (const node of kept) if (node.parentNode !== to) to.appendChild(node);
    });
    for (const root of [doc, ...openShadowRoots(doc)]) watch.observe(root, watched);
  };
  mount(wrap);
}
