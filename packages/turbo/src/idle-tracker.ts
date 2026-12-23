// The page side of the fail-fast hook: an init script that keeps count of what could still change the page, and
// `globalThis.__piwiTurboIdle(ms)`: false while something can within `ms` milliseconds, else a number that changes
// each time something happened in the page since.
export const IDLE_TRACKER = `(() => {
  const g = globalThis;
  if (g.__piwiTurboIdle) return;
  // Taken before the page, its libraries or Playwright's fake clock replace them.
  const { performance, Promise, MutationObserver } = g;
  const now = () => performance.now();
  const then = Promise.prototype.then;
  const addListener = g.EventTarget.prototype.addEventListener;
  const listen = (target, event, listener, options) => addListener.call(target, event, listener, options);
  const timeouts = new Map();
  const repeating = new Set();
  const frames = new Set();
  const idleCallbacks = new Set();
  const live = new Set();
  const playing = new Set();
  const shadowRoots = new Set();
  const known = new WeakSet();
  let requests = 0;
  let pending = 0;
  // Counts what happened: a page that is idle twice with another count in between was not idle.
  let changes = 0;
  let serviceWorkerListener = false;
  const changed = () => { changes++; };
  const begin = () => { changes++; pending++; };
  const settle = () => { changes++; pending--; };
  // The promise the page gets rejects as the one it tracks does, so an unhandled rejection is still reported.
  const track = (result) => {
    if (!(result instanceof Promise)) return result;
    begin();
    return then.call(result, (value) => { settle(); return value; }, (error) => { settle(); throw error; });
  };
  const trackMethods = (target, names) => {
    if (!target) return;
    for (const name of names) {
      const method = target[name];
      if (typeof method !== 'function') continue;
      target[name] = function () { return track(method.apply(this, arguments)); };
    }
  };
  const prototypeOf = (name) => g[name] && g[name].prototype;
  // Work the page can wait on with no request, timer or frame of its own.
  trackMethods(prototypeOf('SubtleCrypto'), ['encrypt', 'decrypt', 'sign', 'verify', 'digest', 'generateKey', 'deriveKey', 'deriveBits', 'importKey', 'exportKey', 'wrapKey', 'unwrapKey']);
  trackMethods(prototypeOf('CacheStorage'), ['open', 'match', 'has', 'delete', 'keys']);
  trackMethods(prototypeOf('Cache'), ['match', 'matchAll', 'add', 'addAll', 'put', 'delete', 'keys']);
  trackMethods(prototypeOf('StorageManager'), ['getDirectory', 'estimate', 'persist', 'persisted']);
  trackMethods(prototypeOf('FileSystemDirectoryHandle'), ['getFileHandle', 'getDirectoryHandle', 'removeEntry', 'resolve']);
  trackMethods(prototypeOf('FileSystemFileHandle'), ['getFile', 'createWritable', 'createSyncAccessHandle']);
  trackMethods(prototypeOf('FileSystemWritableFileStream'), ['write', 'seek', 'truncate', 'close']);
  trackMethods(prototypeOf('Response'), ['text', 'json', 'arrayBuffer', 'blob', 'formData', 'bytes']);
  trackMethods(prototypeOf('Blob'), ['text', 'arrayBuffer', 'bytes']);
  trackMethods(prototypeOf('ReadableStream'), ['pipeTo']);
  trackMethods(prototypeOf('ReadableStreamDefaultReader'), ['read']);
  trackMethods(prototypeOf('HTMLImageElement'), ['decode']);
  trackMethods(prototypeOf('OffscreenCanvas'), ['convertToBlob']);
  trackMethods(prototypeOf('OfflineAudioContext'), ['startRendering']);
  trackMethods(prototypeOf('Worklet'), ['addModule']);
  trackMethods(prototypeOf('ServiceWorkerContainer'), ['register', 'getRegistration', 'getRegistrations']);
  trackMethods(prototypeOf('Scheduler'), ['postTask', 'yield']);
  trackMethods(prototypeOf('LockManager'), ['request', 'query']);
  trackMethods(prototypeOf('Clipboard'), ['read', 'readText', 'write', 'writeText']);
  trackMethods(prototypeOf('Permissions'), ['query']);
  trackMethods(prototypeOf('MediaDevices'), ['getUserMedia', 'getDisplayMedia', 'enumerateDevices']);
  trackMethods(prototypeOf('CredentialsContainer'), ['get', 'create', 'store']);
  trackMethods(prototypeOf('CookieStore'), ['get', 'getAll', 'set', 'delete']);
  trackMethods(prototypeOf('Element'), ['requestFullscreen']);
  trackMethods(g.Notification, ['requestPermission']);
  trackMethods(g, ['createImageBitmap', 'fetch']);
  if (g.Atomics && g.Atomics.waitAsync) {
    const waitAsync = g.Atomics.waitAsync;
    g.Atomics.waitAsync = function () {
      const result = waitAsync.apply(this, arguments);
      if (result.async) result.value = track(result.value);
      return result;
    };
  }
  trackMethods(g.WebAssembly, ['compile', 'instantiate', 'compileStreaming', 'instantiateStreaming']);
  // Work that ends with an event: an IndexedDB request until it succeeds or fails, a transaction until it completes
  // or aborts, a file read.
  const until = (target, events) => {
    begin();
    let open = true;
    const end = () => { if (open) { open = false; settle(); } };
    for (const event of events) listen(target, event, end, { once: true });
    return target;
  };
  if (g.IDBFactory) {
    for (const name of ['open', 'deleteDatabase']) {
      const method = g.IDBFactory.prototype[name];
      g.IDBFactory.prototype[name] = function () { return until(method.apply(this, arguments), ['success', 'error']); };
    }
  }
  if (g.IDBDatabase) {
    const transaction = g.IDBDatabase.prototype.transaction;
    g.IDBDatabase.prototype.transaction = function () { return until(transaction.apply(this, arguments), ['complete', 'abort', 'error']); };
  }
  if (g.FileReader) {
    for (const name of ['readAsText', 'readAsDataURL', 'readAsArrayBuffer', 'readAsBinaryString']) {
      const method = g.FileReader.prototype[name];
      g.FileReader.prototype[name] = function () { method.apply(this, arguments); until(this, ['loadend']); };
    }
  }
  // Work that ends with a callback.
  const trackCallbacks = (target, name, positions) => {
    const method = target && target[name];
    if (typeof method !== 'function') return;
    target[name] = function (...args) {
      let open = true;
      const end = () => { if (open) { open = false; settle(); } };
      for (const position of positions) {
        const callback = args[position];
        if (typeof callback === 'function') args[position] = function () { end(); return callback.apply(this, arguments); };
      }
      const result = method.apply(this, args);
      begin();
      return result;
    };
  };
  trackCallbacks(prototypeOf('HTMLCanvasElement'), 'toBlob', [0]);
  trackCallbacks(prototypeOf('Geolocation'), 'getCurrentPosition', [0, 1]);
  // A service worker can post to a page that listens to it at any time.
  if (g.ServiceWorkerContainer) {
    const proto = g.ServiceWorkerContainer.prototype;
    const addEventListener = proto.addEventListener;
    proto.addEventListener = function (type) {
      if (type === 'message') serviceWorkerListener = true;
      return addEventListener.apply(this, arguments);
    };
    const onmessage = Object.getOwnPropertyDescriptor(proto, 'onmessage');
    if (onmessage && onmessage.set) {
      Object.defineProperty(proto, 'onmessage', { ...onmessage, set(handler) { serviceWorkerListener = true; return onmessage.set.call(this, handler); } });
    }
  }
  const original = {
    setTimeout: g.setTimeout, clearTimeout: g.clearTimeout, setInterval: g.setInterval, clearInterval: g.clearInterval,
    requestAnimationFrame: g.requestAnimationFrame, cancelAnimationFrame: g.cancelAnimationFrame,
    requestIdleCallback: g.requestIdleCallback, cancelIdleCallback: g.cancelIdleCallback,
  };
  // A message to a port is on its way for a while, which only its receiver sees end: React's scheduler renders on such
  // messages. A timer behind the last one marks it as arrived.
  if (g.MessagePort) {
    const MESSAGE_MS = 100;
    const postMessage = g.MessagePort.prototype.postMessage;
    let waiting = false;
    let more = false;
    const arrived = () => {
      if (more) {
        more = false;
        original.setTimeout.call(g, arrived, MESSAGE_MS);
        return;
      }
      waiting = false;
      settle();
    };
    g.MessagePort.prototype.postMessage = function () {
      if (waiting) { changed(); more = true; }
      else {
        waiting = true;
        begin();
        original.setTimeout.call(g, arrived, MESSAGE_MS);
      }
      return postMessage.apply(this, arguments);
    };
  }
  const run = (handler, self, args) => (typeof handler === 'function' ? handler.apply(self, args) : (0, eval)(String(handler)));
  g.setTimeout = function (handler, delay, ...rest) {
    changed();
    const id = original.setTimeout.call(this, function () { changed(); timeouts.delete(id); return run(handler, this, arguments); }, delay, ...rest);
    timeouts.set(id, now() + Math.max(0, Number(delay) || 0));
    return id;
  };
  g.setInterval = function (handler, delay, ...rest) {
    const id = original.setInterval.call(this, handler, delay, ...rest);
    repeating.add(id);
    return id;
  };
  g.clearTimeout = g.clearInterval = function (id) {
    timeouts.delete(id);
    repeating.delete(id);
    return original.clearTimeout.call(this, id);
  };
  if (original.requestAnimationFrame) {
    g.requestAnimationFrame = function (callback) {
      changed();
      const id = original.requestAnimationFrame.call(this, (time) => { frames.delete(id); callback(time); });
      frames.add(id);
      return id;
    };
    g.cancelAnimationFrame = function (id) { frames.delete(id); return original.cancelAnimationFrame.call(this, id); };
  }
  if (original.requestIdleCallback) {
    g.requestIdleCallback = function (callback, options) {
      changed();
      const id = original.requestIdleCallback.call(this, (deadline) => { idleCallbacks.delete(id); callback(deadline); }, options);
      idleCallbacks.add(id);
      return id;
    };
    g.cancelIdleCallback = function (id) { idleCallbacks.delete(id); return original.cancelIdleCallback.call(this, id); };
  }
  if (g.AbortSignal && g.AbortSignal.timeout) {
    const timeout = g.AbortSignal.timeout;
    g.AbortSignal.timeout = function (ms) {
      const signal = timeout.apply(this, arguments);
      const key = {};
      timeouts.set(key, now() + Math.max(0, Number(ms) || 0));
      listen(signal, 'abort', () => { changed(); timeouts.delete(key); }, { once: true });
      return signal;
    };
  }
  if (g.XMLHttpRequest) {
    const send = g.XMLHttpRequest.prototype.send;
    g.XMLHttpRequest.prototype.send = function () {
      let open = true;
      const end = () => { if (open) { open = false; requests--; changed(); } };
      requests++;
      changed();
      listen(this, 'loadend', end, { once: true });
      try { return send.apply(this, arguments); }
      catch (error) { end(); throw error; }
    };
  }
  for (const name of ['WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource', 'Worker', 'SharedWorker', 'BroadcastChannel', 'RTCPeerConnection', 'AudioContext']) {
    if (!g[name]) continue;
    g[name] = new Proxy(g[name], { construct(target, args, newTarget) {
      const instance = Reflect.construct(target, args, newTarget);
      live.add(instance);
      return instance;
    } });
  }
  // A terminated worker and a closed channel or connection post nothing more.
  for (const [name, method] of [['Worker', 'terminate'], ['BroadcastChannel', 'close'], ['RTCPeerConnection', 'close'], ['WebTransport', 'close']]) {
    const proto = prototypeOf(name);
    if (!proto || typeof proto[method] !== 'function') continue;
    const end = proto[method];
    proto[method] = function () { live.delete(this); return end.apply(this, arguments); };
  }
  // Media that plays outside the document, and shadow trees, which the document's own queries leave out.
  if (g.HTMLMediaElement) {
    const play = g.HTMLMediaElement.prototype.play;
    g.HTMLMediaElement.prototype.play = function () { playing.add(this); return play.apply(this, arguments); };
  }
  if (g.Element && g.Element.prototype.attachShadow) {
    const attachShadow = g.Element.prototype.attachShadow;
    g.Element.prototype.attachShadow = function () {
      const root = attachShadow.apply(this, arguments);
      known.add(root);
      shadowRoots.add(new WeakRef(root));
      return root;
    };
  }
  const busyTree = (root) => {
    if (root.getAnimations && root.getAnimations().some((a) => a.pending || a.playState === 'running')) return true;
    // An SVG animation says neither when it starts nor that it has ended: one in the page may always have more to do.
    if (root.querySelector('animate, set, animateMotion, animateTransform')) return true;
    for (const media of root.querySelectorAll('video, audio')) if (!media.paused) return true;
    // A shadow tree the page's HTML declares goes through no call to attachShadow: an open one is found on its host.
    for (const element of root.querySelectorAll('*'))
      if (element.shadowRoot && !known.has(element.shadowRoot)) {
        known.add(element.shadowRoot);
        shadowRoots.add(new WeakRef(element.shadowRoot));
      }
    return false;
  };
  // What reaches the page from outside: a message, a navigation in the document, another tab's storage.
  for (const event of ['message', 'storage', 'popstate', 'hashchange', 'scroll', 'load', 'resize', 'toggle'])
    listen(g, event, changed, { capture: true, passive: true });
  // A change to the document counts too. It is watched only once the page looks idle, until the first change.
  let observer;
  let observing = false;
  const observe = () => {
    if (observing && observer.takeRecords().length) changed();
    if (observing) return;
    observer ||= new MutationObserver(() => { changed(); observing = false; observer.disconnect(); });
    observing = true;
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  };
  g.__piwiTurboIdle = (ms) => {
    if (document.readyState !== 'complete') return false;
    if (requests > 0 || pending > 0 || repeating.size || frames.size || idleCallbacks.size) return false;
    if (serviceWorkerListener && navigator.serviceWorker && navigator.serviceWorker.controller) return false;
    for (const instance of live) {
      if (g.AudioContext && instance instanceof g.AudioContext) {
        if (instance.state === 'running') return false;
        continue;
      }
      // A worker, a channel and a connection can always post a message; a socket or event source until it is closed.
      if (!('readyState' in instance) || instance.readyState !== (instance instanceof g.WebSocket ? 3 : 2)) return false;
    }
    const horizon = now() + ms;
    for (const due of timeouts.values()) if (due <= horizon) return false;
    // The page is about to load again, or another one in its place.
    if (document.querySelector('meta[http-equiv="refresh" i]')) return false;
    if (busyTree(document)) return false;
    for (const ref of shadowRoots) {
      const root = ref.deref();
      if (!root) shadowRoots.delete(ref);
      else if (root.host.isConnected && busyTree(root)) return false;
    }
    for (const media of playing) {
      if (media.paused || media.ended) playing.delete(media);
      else return false;
    }
    if (g.speechSynthesis && (g.speechSynthesis.speaking || g.speechSynthesis.pending)) return false;
    if (document.fonts && document.fonts.status === 'loading') return false;
    observe();
    return changes;
  };
})();`;
