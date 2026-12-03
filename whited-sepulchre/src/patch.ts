// 只对设置里的域名注册注入（background 动态注册），文件本体不再判断域名
(() => {
  if (window.top !== window) return;

  /* ================= 离焦守卫 ================= */
  Object.defineProperty(Document.prototype, 'hasFocus', {
    value: () => true, configurable: true, writable: true,
  });

  const DOC_STATE: ReadonlyArray<readonly [string, string | boolean]> = [
    ['hidden', false], ['visibilityState', 'visible'],
    ['webkitHidden', false], ['webkitVisibilityState', 'visible'],
  ];
  for (const [k, v] of DOC_STATE) {
    Object.defineProperty(Document.prototype, k, { get: () => v, configurable: true });
  }

  const DROP = new Set(['blur', 'visibilitychange', 'pagehide', 'webkitvisibilitychange']);
  const nativeAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (
    this: EventTarget, type: string, fn: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions,
  ): void {
    if (DROP.has(type)) return;
    nativeAdd.call(this, type, fn, opts);
  };
  for (const t of ['onblur', 'onfocus', 'onvisibilitychange', 'onpagehide']) {
    Object.defineProperty(window, t, { get: () => null, set: () => { /* 吞掉 */ }, configurable: true });
  }

  /* ================= 网页全屏 ================= */
  let styleEl: HTMLStyleElement | null = null;
  const CSS =
    '.__web_fs{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;' +
    'z-index:2147483647!important;margin:0!important;padding:0!important;background:#000!important}' +
    '.__web_fs video,.__web_fs iframe{width:100%!important;height:100%!important;object-fit:contain!important}';

  const ensureStyle = (): void => {
    if (styleEl) return;
    const root = document.head || document.documentElement || document.body;
    if (!root) return;
    styleEl = document.createElement('style');
    styleEl.textContent = CSS;
    root.appendChild(styleEl);
  };
  ensureStyle();

  let fake: Element | null = null;
  let box: Element | null = null;
  let home: { parent: Element; next: Node | null } | null = null;

  const fire = (el: Element): void => {
    for (const t of ['fullscreenchange', 'webkitfullscreenchange']) {
      el.dispatchEvent(new Event(t, { bubbles: true }));
    }
  };

  // position:fixed 会被祖先的 transform / filter / contain 重新定位，
  // 命中时把容器搬到 body 下，失全屏再放回原位
  const PAINT = /paint|layout|strict|content/;
  const paintAncestor = (el: Element): Element | null => {
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.transform !== 'none' || s.filter !== 'none' || s.perspective !== 'none' ||
          (s.backdropFilter && s.backdropFilter !== 'none') ||
          (s.contain && PAINT.test(s.contain)) ||
          /transform|filter|perspective/.test(s.willChange || '')) return p;
    }
    return null;
  };

  const pickHost = (el: Element): Element => {
    const p = el.parentElement;
    const t = el.tagName;
    return (t === 'VIDEO' || t === 'IFRAME') && p && p !== document.body && p !== document.documentElement
      ? p : el;
  };

  const enter = (el: Element): void => {
    ensureStyle();
    if (fake) leave();
    box = pickHost(el);
    if (paintAncestor(box)) {
      home = { parent: box.parentElement ?? document.body, next: box.nextSibling };
      (document.body || document.documentElement).appendChild(box);
    }
    fake = el;
    box.classList.add('__web_fs');
    fire(el);
  };

  const leave = (): void => {
    if (!fake || !box) return;
    const e = fake;
    box.classList.remove('__web_fs');
    if (home) {
      home.parent.insertBefore(box, home.next && home.next.parentNode === home.parent ? home.next : null);
      home = null;
    }
    fake = box = null;
    fire(e);
  };

  for (const n of ['requestFullscreen', 'webkitRequestFullscreen', 'webkitRequestFullScreen']) {
    if (n in Element.prototype) {
      Object.defineProperty(Element.prototype, n, {
        configurable: true, writable: true,
        value: function (this: Element): Promise<void> { enter(this); return Promise.resolve(); },
      });
    }
  }
  for (const n of ['exitFullscreen', 'webkitExitFullscreen', 'webkitCancelFullScreen']) {
    if (n in Document.prototype) {
      Object.defineProperty(Document.prototype, n, {
        configurable: true, writable: true,
        value: function (this: Document): Promise<void> { leave(); return Promise.resolve(); },
      });
    }
  }
  for (const n of ['fullscreenElement', 'webkitFullscreenElement', 'webkitCurrentFullScreenElement']) {
    if (n in Document.prototype) {
      Object.defineProperty(Document.prototype, n, { configurable: true, get: () => fake });
    }
  }
  for (const n of ['fullscreenEnabled', 'webkitFullscreenEnabled']) {
    if (n in Document.prototype) {
      Object.defineProperty(Document.prototype, n, { configurable: true, get: () => true });
    }
  }

  // 原生全屏由浏览器自己吃 Esc，网页全屏得自己收
  window.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape' && fake) { leave(); e.stopPropagation(); }
  }, true);
})();
