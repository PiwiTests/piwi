// The stage: draws one frame of the cut from what the renderer computed for it (`lib/cut-plan.mjs`), the windows cut
// from the master's frame on Piwi's background, the pointer, the click rings, the key strip, the parts' rail and the
// cards; and, in the renderer's other passes, a subtitle's plate alone or the contact sheet.
(() => {
  /** The stage's frame bar, a window's corner and its label, in master pixels (the plan's `TITLE_BAR`). */
  let sizes = { bar: 64, radius: 24, label: 26 };
  const dpr = window.devicePixelRatio || 1;
  const master = new Image();
  let shown = null;
  const windows = new Map();
  const $ = (id) => document.getElementById(id);
  const snap = (v) => Math.round(v * dpr) / dpr;

  /**
   * A window's frame on the stage: its bar with its name, and the canvas its content is drawn on, or for the agent's
   * panel the page the stage writes it in.
   */
  function windowFor(id, name) {
    if (!windows.has(id)) {
      const element = document.createElement('div');
      element.className = 'window';
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.textContent = name;
      const canvas = document.createElement('canvas');
      const panel = document.createElement('div');
      panel.className = 'agent';
      element.append(bar, canvas, panel);
      $('windows').append(element);
      windows.set(id, { element, bar, canvas, panel, context: canvas.getContext('2d') });
    }
    return windows.get(id);
  }

  /**
   * The agent's chat: its messages and tool calls, the newest at the bottom above its input box, the oldest leaving at
   * the top; a call runs until its answer came back, then shows it, and the code it wrote as added lines.
   */
  function drawAgent(panel, agent, scale) {
    const element = (tag, className, content = '') =>
      Object.assign(document.createElement(tag), { className, textContent: content });
    const text = JSON.stringify(agent.entries.map((e) => [e.kind, e.text, e.tool, e.done, e.result]));
    if (panel.dataset.text !== text) {
      panel.dataset.text = text;
      const chat = element('div', 'chat');
      for (const entry of agent.entries) {
        if (entry.kind === 'user') chat.append(element('div', 'message user', entry.text));
        else if (entry.kind === 'reply') {
          const reply = element('div', 'message reply');
          reply.append(element('span', 'who', 'Agent'), element('p', 'text', entry.text));
          chat.append(reply);
        } else {
          const call = element('div', `call ${entry.done ? 'done' : 'running'}`);
          const head = element('div', 'head');
          head.append(
            element('span', 'mark', entry.done ? '✓' : '●'),
            element('code', 'tool', entry.tool),
            element('span', 'detail', entry.detail ?? ''),
          );
          if (entry.done && entry.result) head.append(element('span', 'result', entry.result));
          call.append(head);
          if (entry.done && entry.code?.length) {
            const diff = element('pre', 'diff');
            for (const line of entry.code) diff.append(element('span', 'added', `+ ${line.trim()}`));
            call.append(diff);
          }
          chat.append(call);
        }
      }
      const input = element('div', 'input');
      input.append(element('span', 'typed'), element('span', 'send', '↵'));
      panel.replaceChildren(chat, input);
    }
    panel.style.fontSize = `${44 * scale}px`;
    [...panel.querySelector('.chat').children].forEach((item, i) => {
      item.style.opacity = String(agent.entries[i].opacity);
    });
    // The box clips the text's start (right to left); the text itself, in an isolate, reads left to right.
    const typed = panel.querySelector('.input .typed');
    const prompt = document.createElement('bdi');
    prompt.textContent = agent.input || 'Ask the agent…';
    typed.replaceChildren(prompt);
    typed.classList.toggle('placeholder', !agent.input);
  }

  async function load(frame) {
    if (frame === null || frame === shown) return;
    master.src = `master/${frame}.jpg`;
    await master.decode();
    shown = frame;
  }

  function drawWindows(state) {
    const visible = new Set();
    state.windows.forEach((w, z) => {
      visible.add(w.id);
      const { element, bar, canvas, panel, context } = windowFor(w.id, w.name);
      const frame = {
        x: snap(w.frame.x),
        y: snap(w.frame.y),
        width: snap(w.frame.width),
        height: snap(w.frame.height),
      };
      Object.assign(element.style, {
        display: 'block',
        left: `${frame.x}px`,
        top: `${frame.y}px`,
        width: `${frame.width}px`,
        height: `${frame.height}px`,
        opacity: String(w.opacity),
        zIndex: String(z + 1),
        borderRadius: `${sizes.radius * state.scale}px`,
      });
      const barHeight = snap(w.content.y - w.frame.y);
      Object.assign(bar.style, { height: `${barHeight}px`, fontSize: `${sizes.label * state.scale}px` });
      if (w.agent) {
        canvas.style.display = 'none';
        Object.assign(panel.style, {
          display: 'flex',
          top: `${barHeight}px`,
          height: `${frame.height - barHeight}px`,
        });
        drawAgent(panel, w.agent, state.scale);
        return;
      }
      panel.style.display = 'none';
      canvas.style.display = 'block';
      const width = Math.round(w.content.width * dpr);
      const height = Math.round(w.content.height * dpr);
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      Object.assign(canvas.style, {
        top: `${barHeight}px`,
        width: `${width / dpr}px`,
        height: `${height / dpr}px`,
      });
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      if (shown !== null)
        context.drawImage(master, w.crop.x, w.crop.y, w.crop.width, w.crop.height, 0, 0, width, height);
    });
    for (const [id, { element }] of windows) if (!visible.has(id)) element.style.display = 'none';
  }

  function drawPointer(state) {
    const pointer = $('pointer');
    if (!state.pointer) {
      pointer.style.display = 'none';
      return;
    }
    const { x, y, opacity, pressed } = state.pointer;
    Object.assign(pointer.style, {
      display: 'block',
      opacity: String(opacity),
      transform: `translate(${x - 3}px, ${y - 2}px) scale(${pressed ? 0.88 : 1})`,
    });
  }

  function drawRings(state) {
    const rings = $('rings');
    while (rings.children.length < state.rings.length) {
      const ring = document.createElement('div');
      ring.className = 'ring';
      rings.append(ring);
    }
    [...rings.children].forEach((ring, i) => {
      const r = state.rings[i];
      if (!r) {
        ring.style.display = 'none';
        return;
      }
      const size = 18 + r.progress * 70;
      Object.assign(ring.style, {
        display: 'block',
        left: `${r.x - size / 2}px`,
        top: `${r.y - size / 2}px`,
        width: `${size}px`,
        height: `${size}px`,
        opacity: String(r.opacity),
      });
    });
  }

  function drawKeys(state) {
    const keys = $('keys');
    if (!state.keys) {
      keys.style.display = 'none';
      return;
    }
    const text = JSON.stringify([state.keys.caps, state.keys.label]);
    if (keys.dataset.text !== text) {
      keys.dataset.text = text;
      keys.replaceChildren();
      state.keys.caps.forEach((cap, i) => {
        if (i) keys.append(Object.assign(document.createElement('span'), { className: 'plus', textContent: '+' }));
        const kbd = Object.assign(document.createElement('kbd'), { textContent: cap });
        if (cap === 'Agent') kbd.className = 'agent';
        keys.append(kbd);
      });
      if (state.keys.label) {
        keys.append(
          Object.assign(document.createElement('span'), { className: 'label', textContent: state.keys.label }),
        );
      }
    }
    Object.assign(keys.style, {
      display: 'flex',
      opacity: String(state.keys.opacity),
      bottom: state.keys.bottom === null ? '' : `${state.keys.bottom}px`,
    });
  }

  /** Where part `number` stands against the part shown, `current`: done, current or next. */
  const place = (number, current) => (number < current ? 'done' : number === current ? 'current' : 'next');

  /** Marks each of `items` (one a part, in order) done, current or next against the part `current`. */
  function markParts(items, current) {
    [...items].forEach((item, i) => {
      const where = place(i + 1, current);
      item.className = `part ${where}`;
      item.querySelector('.n').textContent = where === 'done' ? '✓' : String(i + 1);
    });
  }

  function drawRail(state) {
    const rail = $('rail');
    if (!state.rail) {
      rail.style.display = 'none';
      return;
    }
    const { part, progress, beat, opacity } = state.rail;
    markParts(rail.children, part);
    [...rail.children].forEach((item, i) => {
      const where = place(i + 1, part);
      item.querySelector('.fill').style.width = `${where === 'done' ? 100 : where === 'current' ? progress * 100 : 0}%`;
      const title = item.querySelector('.beat');
      if (where === 'current' && beat) {
        title.textContent = beat.title;
        Object.assign(title.style, { display: 'block', opacity: String(beat.opacity) });
      } else title.style.display = 'none';
    });
    Object.assign(rail.style, { display: 'flex', opacity: String(opacity) });
  }

  /** A card's lines, each as it is read, the one read last bright and the ones before it dimmed. */
  function drawCardLines(list, lines) {
    if (list.children.length !== lines.length) {
      list.replaceChildren(
        ...lines.map((line) => Object.assign(document.createElement('li'), { textContent: line.text })),
      );
    }
    const read = lines.filter((line) => line.opacity > 0).length;
    [...list.children].forEach((item, i) => {
      item.style.opacity = String(lines[i].opacity);
      item.classList.toggle('earlier', i < read - 1);
    });
  }

  function drawLabels(state) {
    drawRail(state);
    const fast = $('fast');
    if (state.fast) {
      fast.textContent = `▶▶ ×${state.fast.rate}`;
      Object.assign(fast.style, { display: 'block', opacity: String(state.fast.opacity) });
    } else fast.style.display = 'none';
    for (const id of ['title', 'intro', 'end', 'part']) {
      const card = $(`card-${id}`);
      const shown = state.cards.find((c) => c.id === id);
      const opacity = shown?.opacity ?? 0;
      Object.assign(card.style, { display: opacity > 0 ? 'flex' : 'none', opacity: String(opacity) });
      for (const child of card.children) child.style.opacity = String(shown?.content ?? 1);
      if (id === 'part' && shown) {
        const items = card.querySelector('.contents').children;
        card.querySelector('.eyebrow').textContent = `Part ${shown.part} of ${items.length}`;
        card.classList.toggle('single', shown.part > 1);
        markParts(items, shown.part);
      }
      if (id === 'intro' && shown) drawCardLines(card.querySelector('.lines'), shown.lines);
    }
  }

  window.stage = {
    /**
     * The title card's line, the story's parts (`{ title, what }`) for the rail and their card, the end card's credit
     * and the sizes of the stage's frames.
     */
    setup({ title, frame, parts = [], credit = '' }) {
      $('card-title').querySelector('.line').textContent = title;
      $('card-end').querySelector('.credit').textContent = credit;
      const element = (tag, className, text = '') =>
        Object.assign(document.createElement(tag), { className, textContent: text });
      $('rail').replaceChildren(
        ...parts.map((part) => {
          const item = element('div', 'part');
          const label = element('div', 'label');
          label.append(element('span', 'n'), element('span', 'name', part.title), element('span', 'beat'));
          const bar = element('div', 'bar');
          bar.append(element('div', 'fill'));
          item.append(label, bar);
          return item;
        }),
      );
      $('card-part')
        .querySelector('.contents')
        .replaceChildren(
          ...parts.map((part) => {
            const item = element('li', 'part');
            item.append(element('span', 'n'), element('span', 'name', part.title), element('p', 'what', part.what));
            return item;
          }),
        );
      sizes = { ...sizes, ...frame };
      return document.fonts.ready;
    },

    /** Draws `state`, once its master frame is decoded. */
    async draw(state) {
      await load(state.frame);
      drawWindows(state);
      drawPointer(state);
      drawRings(state);
      drawKeys(state);
      drawLabels(state);
    },

    /** Shows a subtitle's plate alone, its `rows` one under the other, on a transparent page; none without rows. */
    plate(rows) {
      document.documentElement.className = 'plate';
      const plate = $('plate');
      plate.replaceChildren(...rows.flatMap((row, i) => (i ? [document.createElement('br'), row] : [row])));
      plate.style.visibility = rows.length ? 'visible' : 'hidden';
    },

    /**
     * Shows the contact sheet in `grid` (the plan's `sheetLayout`): each item's image (`src`) above its caption (its
     * `number` when it has one, its `title`, its `time`).
     */
    async sheet(items, grid) {
      document.documentElement.className = 'sheet';
      const sheet = $('sheet');
      Object.assign(sheet.style, {
        gridTemplateColumns: `repeat(${grid.columns}, minmax(0, 1fr))`,
        gap: `${grid.gapY}px ${grid.gapX}px`,
        padding: `${grid.pad}px`,
      });
      sheet.replaceChildren(
        ...items.map((item) => {
          const figure = document.createElement('figure');
          const img = Object.assign(document.createElement('img'), { src: item.src });
          img.style.borderWidth = `${grid.border}px`;
          const caption = document.createElement('figcaption');
          Object.assign(caption.style, { marginTop: `${grid.captionGap}px`, lineHeight: `${grid.captionLine}px` });
          const name = [item.number, item.title].filter(Boolean).join(' · ');
          caption.append(Object.assign(document.createElement('b'), { textContent: name }));
          caption.append(` · ${item.time}`);
          figure.append(img, caption);
          return figure;
        }),
      );
      await Promise.all([...sheet.querySelectorAll('img')].map((img) => img.decode()));
    },
  };
})();
