/** Arguments for `showPauseBar`. */
export interface PauseBarArg {
  /** Where the test is paused, as `login.spec.ts:42`. */
  place: string;
  /** The attempt, 1-based, when the test is retried; null on the first attempt. */
  attempt: number | null;
  /** The call about to run, as `click`, or as Playwright titles it: `Click getByRole('button', { name: 'Pay' })`. */
  action: string;
  /** The locator the call runs on, as source; null when unknown or already in `action`. */
  locator: string | null;
  /** Whether the editor that started the run can record from here: the bar then offers Record. */
  record?: boolean;
  /** Whether the test can end here, skipped: the bar then offers End the test. */
  end?: boolean;
  /**
   * The test failed here (`action` says how) and its page is held before it closes: the bar says so and offers
   * Resume, which lets the test end as it failed, Pick a locator and Record, without Step and Finish.
   */
  failure?: boolean;
}

/**
 * What the pause bar answers in `__piwiPauseState`: `resume` runs on to the next breakpoint, `step` pauses before the
 * next call, `pick` opens the element picker and shows the bar again after it, `record` records steps in the page for the
 * editor to write before the paused line, and shows the bar again once the recording stops, `finish` pauses no more in
 * this test, `end` ends the test there, skipped.
 */
export type PauseChoice = 'resume' | 'step' | 'pick' | 'record' | 'finish' | 'end';

/**
 * Runs inside the browser via `evaluate()` — shows a bar fixed at the top of
 * the page while a test is paused before a call: where it is paused, the
 * attempt, the call and its locator, and its buttons (Record when the editor can record, End the test when the
 * test can end there). The choice lands in
 * `__piwiPauseState` (see `PauseChoice`), polled from Node; Esc resumes, but in a
 * dialog, a menu or an open popup of the page, and while the bar is inert. The page under the bar stays live.
 * Must stay fully self-contained.
 */
export function showPauseBar(arg: PauseBarArg): void {
  const g = globalThis as any;
  const doc = g.document;
  delete g.__piwiPauseState;
  if (!doc || !doc.body) {
    g.__piwiPauseState = 'resume';
    return;
  }
  if (typeof g.__piwiPauseCleanup === 'function') g.__piwiPauseCleanup();
  const Z = 2147483600;
  // The page's rules reach none of the bar's elements, short of an `!important` one: the outermost one starts from
  // the initial values, each one inside it from the browser's defaults, before its own style.
  const OWN = 'all:initial;box-sizing:border-box;';
  const INSIDE = 'all:revert;box-sizing:border-box;';

  const bar = doc.createElement('div');
  bar.id = '__piwi-pause-bar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Piwi: test paused');
  bar.style.cssText =
    OWN +
    `position:fixed;top:0;left:0;right:0;z-index:${Z + 4};display:flex;align-items:center;gap:12px;` +
    'flex-wrap:wrap;padding:8px 12px;background:#111827;color:#f9fafb;border-bottom:2px solid #a78bfa;' +
    'box-shadow:0 4px 20px rgba(0,0,0,.35);font:13px/1.5 system-ui,sans-serif;';

  const where = doc.createElement('div');
  where.style.cssText = INSIDE + 'font-weight:600;white-space:nowrap;';
  where.textContent = `${arg.failure ? 'Failed at' : 'Paused at'} ${arg.place}${arg.attempt ? ` · attempt ${arg.attempt}` : ''}`;
  const what = doc.createElement('code');
  what.style.cssText =
    INSIDE +
    'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#d8b4fe;' +
    'font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;';
  what.textContent = arg.locator ? `${arg.action} · ${arg.locator}` : arg.action;
  what.title = what.textContent;
  bar.appendChild(where);
  bar.appendChild(what);

  const done = (choice: string) => {
    cleanup();
    g.__piwiPauseState = choice;
  };
  // Esc pressed in a dialog, a list box or a menu of the page, on a control whose popup is open (a combobox's list, a
  // menu button's menu), or while the page shows a modal dialog, closes it: it leaves the test paused. An open
  // disclosure (an accordion's toggle) has no popup to close.
  // The key's path crosses the open shadow roots it comes through, and a modal dialog may be in one (a web
  // component's).
  const pageTakesEscape = (e: any): boolean => {
    const path: any[] = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    const elements = path.filter((node: any) => node && node.nodeType === 1);
    const el = elements[0];
    if (el && !bar.contains(el) && typeof el.matches === 'function') {
      const open = 'dialog[open],[role="dialog"],[role="alertdialog"],[role="listbox"],[role="menu"]';
      if (elements.some((node: any) => node.matches(open))) return true;
      const popup = '[aria-expanded="true"]:is([role="combobox"],[aria-haspopup]:not([aria-haspopup="false"]))';
      if (el.matches(popup)) return true;
    }
    const holdsModal = (root: any): boolean => {
      if (root.querySelector('dialog:modal')) return true;
      for (const node of Array.from(root.querySelectorAll('*') as ArrayLike<any>)) {
        if (node.shadowRoot && holdsModal(node.shadowRoot)) return true;
      }
      return false;
    };
    try {
      return holdsModal(doc);
    } catch {
      return false;
    }
  };
  const onKey = (e: any) => {
    // An inert bar takes no key: Escape is the page's then.
    if (e.key !== 'Escape' || bar.inert || pageTakesEscape(e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    done('resume');
  };
  const cleanup = () => {
    doc.removeEventListener('keydown', onKey, true);
    bar.remove();
    delete g.__piwiPauseCleanup;
  };

  type PauseButton = [label: string, choice: string, hint: string, primary: boolean];
  // Each control's glyph on a 16 × 16 grid, drawn with the text's color: a stroke, or `fill:` for a filled shape.
  const glyphs: Record<string, string[]> = {
    resume: ['fill:M5 3.2v9.6l7.5-4.8z'],
    step: ['M3 9.5a5 5 0 0 1 10 0', 'M11 7.7l2 2 2-2', 'fill:M6.9 13a1.1 1.1 0 1 0 2.2 0a1.1 1.1 0 1 0-2.2 0z'],
    finish: ['M8 11V3', 'M5 6l3-3 3 3', 'M4 13.5h8'],
    end: ['M2.5 8a5.5 5.5 0 1 0 11 0a5.5 5.5 0 1 0-11 0z', 'M4.1 4.1l7.8 7.8'],
    pick: ['M2.5 8a5.5 5.5 0 1 0 11 0a5.5 5.5 0 1 0-11 0z', 'fill:M6.5 8a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0z'],
    record: ['fill:M3.5 8a4.5 4.5 0 1 0 9 0a4.5 4.5 0 1 0-9 0z'],
  };
  const SVG = 'http://www.w3.org/2000/svg';
  const glyph = (choice: string) => {
    const svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('data-piwi-glyph', choice);
    // Inline styles, as the bar's other elements have, so that no rule of the page sizes or paints the glyph.
    svg.style.cssText = 'flex:none;display:block;width:14px;height:14px;margin:0;padding:0;overflow:visible;';
    for (const part of glyphs[choice] ?? []) {
      const path = doc.createElementNS(SVG, 'path');
      const filled = part.startsWith('fill:');
      path.setAttribute('d', filled ? part.slice(5) : part);
      path.style.cssText = filled
        ? 'fill:currentColor;stroke:none;'
        : 'fill:none;stroke:currentColor;stroke-width:1.5px;stroke-linecap:round;stroke-linejoin:round;';
      svg.appendChild(path);
    }
    return svg;
  };
  // The controls first, in the editors' and the Runs window's order (Resume, Step, Finish, End the test), then, past a
  // divider, the code the stop can write.
  const steering: PauseButton[] = [
    arg.failure
      ? ['Resume', 'resume', 'Let the test end as it failed (Esc)', true]
      : ['Resume', 'resume', 'Run on to the next breakpoint (Esc)', true],
    ...(arg.failure ? [] : [['Step', 'step', 'Pause again before the next call', false] as PauseButton]),
    ...(arg.failure
      ? []
      : [
          [
            'Finish',
            'finish',
            'Run the test on without stopping at a breakpoint again in this attempt',
            false,
          ] as PauseButton,
        ]),
    ...(arg.end && !arg.failure
      ? [['End the test', 'end', 'Skip the rest of this test: it is reported as skipped', false] as PauseButton]
      : []),
  ];
  const code: PauseButton[] = [
    ['Pick a locator', 'pick', 'Pick an element on the page and confirm a locator for it', false],
    ...(arg.record
      ? [
          [
            'Record',
            'record',
            'Record steps in this page: the editor writes them before this line',
            false,
          ] as PauseButton,
        ]
      : []),
  ];
  const buttons: Array<PauseButton | 'divider'> = [...steering, 'divider', ...code];
  for (const entry of buttons) {
    if (entry === 'divider') {
      const divider = doc.createElement('span');
      divider.setAttribute('aria-hidden', 'true');
      divider.style.cssText = INSIDE + 'width:1px;align-self:stretch;margin:2px 4px;background:#374151;';
      bar.appendChild(divider);
      continue;
    }
    const [label, choice, hint, primary] = entry;
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.appendChild(glyph(choice));
    btn.appendChild(doc.createTextNode(label));
    btn.title = hint;
    btn.style.cssText =
      INSIDE +
      'display:inline-flex;align-items:center;gap:6px;border-radius:6px;padding:4px 12px 4px 10px;cursor:pointer;' +
      'font:600 12px/1.5 system-ui,sans-serif;' +
      (primary
        ? 'background:#7c3aed;color:#fff;border:1px solid #7c3aed;'
        : 'background:#1f2937;color:#f3f4f6;border:1px solid #374151;');
    btn.addEventListener('click', (e: any) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      done(choice);
    });
    bar.appendChild(btn);
  }

  g.__piwiPauseCleanup = cleanup;
  doc.addEventListener('keydown', onKey, true);
  doc.body.appendChild(bar);
}

/**
 * Runs inside the browser — true once the pause bar answered, or once it is
 * gone without an answer (the page navigated): the host shows it again then.
 * Must stay fully self-contained.
 */
export function pauseAnswered(): boolean {
  const g = globalThis as any;
  if (g.__piwiPauseState !== undefined) return true;
  return !g.document?.getElementById('__piwi-pause-bar');
}

/**
 * Runs inside the browser — reads the pause bar's answer and removes every
 * trace of it; null when it gave none. Must stay fully self-contained.
 */
export function takePauseState(): string | null {
  const g = globalThis as any;
  const state = g.__piwiPauseState;
  if (typeof g.__piwiPauseCleanup === 'function') g.__piwiPauseCleanup();
  delete g.__piwiPauseCleanup;
  delete g.__piwiPauseState;
  return typeof state === 'string' ? state : null;
}
