/* BYOK Dock - новогодние пасхалки. Самодостаточный файл: стили и логика внутри. */
(() => {
  'use strict';

  if (window.__byokNewYearEggsLoaded) return;
  window.__byokNewYearEggsLoaded = true;

  const W = window;
  const D = document;
  const STYLE_ID = 'ny-egg-style';
  const CLICK_WINDOW = 3000;
  const COUNTDOWN_WINDOW = 600;
  const KEY_WINDOW = 4000;

  const reducedMotion = typeof W.matchMedia === 'function'
    ? W.matchMedia('(prefers-reduced-motion: reduce)')
    : { matches: false };

  const nowMs = () => (
    W.performance && typeof W.performance.now === 'function'
      ? W.performance.now()
      : Date.now()
  );

  /* ------------------------------------------------------------------------
     Стили. Все классы, переменные и keyframes изолированы префиксом ny-egg-.
     ------------------------------------------------------------------------ */

  const CSS = `
    .ny-egg-toasts {
      position: fixed;
      left: 50%;
      bottom: max(18px, env(safe-area-inset-bottom, 0px));
      z-index: 10020;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
      width: min(92vw, 520px);
      transform: translateX(-50%);
      pointer-events: none;
    }
    .ny-egg-toast {
      max-width: 100%;
      padding: 10px 16px;
      border: 1px solid rgba(215, 255, 115, .28);
      border-radius: 16px;
      background: linear-gradient(135deg, rgba(15, 21, 16, .96), rgba(8, 12, 14, .96));
      color: #f2f5ec;
      box-shadow: 0 14px 36px rgba(0, 0, 0, .45), 0 0 24px rgba(215, 255, 115, .08);
      font-family: var(--font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-size: 13px;
      font-weight: 600;
      line-height: 1.35;
      text-align: center;
      -webkit-backdrop-filter: blur(12px);
      backdrop-filter: blur(12px);
      animation: ny-egg-toast-in .3s cubic-bezier(.16, 1, .3, 1) both;
      pointer-events: none;
    }
    .ny-egg-toast--out { animation: ny-egg-toast-out .28s ease both; }
    @keyframes ny-egg-toast-in {
      from { opacity: 0; transform: translateY(10px) scale(.97); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes ny-egg-toast-out {
      from { opacity: 1; transform: translateY(0); }
      to { opacity: 0; transform: translateY(6px); }
    }

    .ny-egg-banner {
      position: fixed;
      left: 50%;
      top: max(20px, env(safe-area-inset-top, 0px));
      z-index: 10021;
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      column-gap: 12px;
      align-items: center;
      width: min(92vw, 640px);
      padding: 15px 20px 14px;
      border: 1px solid rgba(255, 211, 110, .42);
      border-radius: 20px;
      background: linear-gradient(135deg, rgba(16, 20, 16, .97), rgba(8, 12, 12, .97));
      color: #f7f4e9;
      box-shadow: 0 22px 60px rgba(0, 0, 0, .55), 0 0 44px rgba(255, 211, 110, .12), inset 0 1px 0 rgba(255, 255, 255, .08);
      font-family: var(--font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      transform: translateX(-50%);
      animation: ny-egg-banner-in .46s cubic-bezier(.16, 1, .3, 1) both;
      pointer-events: none;
    }
    .ny-egg-banner--out { animation: ny-egg-banner-out .32s ease both; }
    .ny-egg-banner__ornament {
      grid-row: 1 / span 2;
      align-self: center;
      color: #ffd36e;
      font-size: 24px;
      line-height: 1;
      text-shadow: 0 0 18px rgba(255, 211, 110, .65);
    }
    .ny-egg-banner__title {
      margin: 0;
      font-size: clamp(17px, 2.8vw, 24px);
      font-weight: 760;
      line-height: 1.15;
      letter-spacing: -.025em;
    }
    .ny-egg-banner__sub {
      grid-column: 2;
      margin: 4px 0 0;
      color: #aeb8ad;
      font-size: 12.5px;
      line-height: 1.45;
    }
    @keyframes ny-egg-banner-in {
      from { opacity: 0; transform: translate(-50%, -18px) scale(.96); }
      to { opacity: 1; transform: translate(-50%, 0) scale(1); }
    }
    @keyframes ny-egg-banner-out {
      from { opacity: 1; transform: translate(-50%, 0) scale(1); }
      to { opacity: 0; transform: translate(-50%, -12px) scale(.97); }
    }

    .ny-egg-fx {
      position: fixed;
      inset: 0;
      z-index: 10019;
      overflow: hidden;
      pointer-events: none;
    }
    .ny-egg-burst {
      position: absolute;
      inset: 0;
      pointer-events: none;
    }
    .ny-egg-spark {
      position: absolute;
      left: 0;
      top: 0;
      width: var(--ny-egg-size, 5px);
      height: var(--ny-egg-size, 5px);
      border-radius: 50%;
      background: var(--ny-egg-color, #d7ff73);
      box-shadow: 0 0 10px var(--ny-egg-color, #d7ff73);
      opacity: 0;
      will-change: transform, opacity;
      animation: ny-egg-spark var(--ny-egg-dur, .8s) cubic-bezier(.16, .72, .24, 1) both;
    }
    .ny-egg-spark--snow { box-shadow: 0 0 8px rgba(224, 241, 255, .75); }
    @keyframes ny-egg-spark {
      0% { opacity: 1; transform: translate3d(var(--ny-egg-x), var(--ny-egg-y), 0) scale(.45); }
      70% { opacity: .95; }
      100% {
        opacity: 0;
        transform: translate3d(calc(var(--ny-egg-x) + var(--ny-egg-dx)), calc(var(--ny-egg-y) + var(--ny-egg-dy)), 0) scale(.7) rotate(var(--ny-egg-rot, 0deg));
      }
    }

    .brand.ny-egg-brand-pop .brand-mark { animation: ny-egg-brand-pop .78s cubic-bezier(.2, .8, .2, 1) both; }
    @keyframes ny-egg-brand-pop {
      0%, 100% { transform: rotate(0deg) scale(1); box-shadow: 0 0 26px rgba(215, 255, 115, .16); }
      35% { transform: rotate(-10deg) scale(1.12); box-shadow: 0 0 44px rgba(255, 211, 110, .6); }
      65% { transform: rotate(7deg) scale(1.04); box-shadow: 0 0 34px rgba(215, 255, 115, .45); }
    }

    .ny-gift.ny-egg-gift-open {
      animation: ny-egg-gift-pop 2.4s cubic-bezier(.2, .8, .2, 1) both;
      filter: drop-shadow(0 0 14px rgba(255, 211, 110, .8));
    }
    @keyframes ny-egg-gift-pop {
      0% { scale: 1; rotate: 0deg; }
      10% { scale: 1.14; rotate: -7deg; }
      20% { scale: .96; rotate: 6deg; }
      30% { scale: 1.1; rotate: -4deg; }
      40% { scale: 1.02; rotate: 2deg; }
      55% { scale: 1.06; rotate: -1deg; }
      100% { scale: 1; rotate: 0deg; }
    }

    .ny-tree.ny-egg-tree-cheer { animation: ny-egg-tree-cheer 1.5s ease-in-out both; }
    @keyframes ny-egg-tree-cheer {
      0%, 100% { filter: brightness(1) drop-shadow(0 0 0 rgba(255, 211, 110, 0)); }
      35% { filter: brightness(1.22) drop-shadow(0 0 18px rgba(255, 211, 110, .85)); }
      65% { filter: brightness(1.12) drop-shadow(0 0 10px rgba(215, 255, 115, .7)); }
    }

    [data-ny-nose].ny-egg-nose-sneeze {
      animation: ny-egg-nose-sneeze .9s cubic-bezier(.2, .8, .2, 1) both;
      transform-box: fill-box;
      transform-origin: center;
      will-change: transform;
    }
    @keyframes ny-egg-nose-sneeze {
      0%, 100% { transform: translate(0, 0) rotate(0deg) scale(1); }
      18% { transform: translate(9px, -13px) rotate(95deg) scale(1.1); }
      38% { transform: translate(-5px, 5px) rotate(190deg) scale(.95); }
      58% { transform: translate(9px, -9px) rotate(300deg) scale(1.08); }
      78% { transform: translate(-3px, 3px) rotate(380deg) scale(1); }
    }

    #ny-countdown.ny-egg-countdown-pop { animation: ny-egg-countdown-pop 1.1s cubic-bezier(.2, .8, .2, 1) both; }
    @keyframes ny-egg-countdown-pop {
      0%, 100% { scale: 1; filter: drop-shadow(0 0 0 rgba(255, 211, 110, 0)); }
      35% { scale: 1.08; filter: drop-shadow(0 0 16px rgba(255, 211, 110, .8)); }
      65% { scale: .98; filter: drop-shadow(0 0 10px rgba(215, 255, 115, .6)); }
    }

    #year.ny-egg-year-glow {
      color: #ffd36e;
      text-shadow: 0 0 10px rgba(255, 211, 110, .85), 0 0 24px rgba(255, 211, 110, .5);
      animation: ny-egg-year-glow 1.1s ease-in-out 2;
    }
    @keyframes ny-egg-year-glow {
      0%, 100% { opacity: 1; }
      50% { opacity: .72; text-shadow: 0 0 18px #ffd36e, 0 0 38px rgba(255, 211, 110, .75); }
    }
    .site-footer.ny-egg-footer-glow {
      box-shadow: inset 0 1px 0 rgba(255, 211, 110, .5), inset 0 48px 90px -56px rgba(255, 211, 110, .55);
      transition: box-shadow .45s ease;
    }

    .float-badge.ny-egg-badge-puff { animation: ny-egg-badge-puff .85s cubic-bezier(.2, .8, .2, 1) both; }
    @keyframes ny-egg-badge-puff {
      0%, 100% { scale: 1; filter: brightness(1); }
      35% { scale: 1.07; filter: brightness(1.22); }
      65% { scale: .97; filter: brightness(1.08); }
    }

    .dock-card.ny-egg-lights-on { animation: ny-egg-dock-glow 1.8s ease-in-out infinite alternate; }
    @keyframes ny-egg-dock-glow {
      from {
        box-shadow: 0 46px 110px rgba(0, 0, 0, .62), 0 0 0 1px rgba(215, 255, 115, .3), 0 0 42px rgba(215, 255, 115, .16), inset 0 1px 0 rgba(255, 255, 255, .12);
      }
      to {
        box-shadow: 0 46px 110px rgba(0, 0, 0, .58), 0 0 0 1px rgba(255, 211, 110, .38), 0 0 64px rgba(255, 211, 110, .22), inset 0 1px 0 rgba(255, 255, 255, .16);
      }
    }
    .dock-chip.ny-egg-lights-on {
      background: rgba(255, 211, 110, .16);
      border-color: rgba(255, 211, 110, .62);
      color: #ffe6a8;
    }
    .dock-chip.ny-egg-lights-on i {
      background: #ffd36e;
      box-shadow: 0 0 12px #ffd36e;
      animation: ny-egg-bulb-blink 1.1s ease-in-out infinite alternate;
    }
    .ny-egg-garland {
      position: absolute;
      top: -8px;
      left: 26px;
      right: 26px;
      z-index: 6;
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 16px;
      pointer-events: none;
    }
    .ny-egg-garland::before {
      content: "";
      position: absolute;
      left: 0;
      right: 0;
      top: 50%;
      height: 1px;
      background: linear-gradient(90deg, transparent, rgba(255, 211, 110, .55) 12%, rgba(215, 255, 115, .45) 88%, transparent);
    }
    .ny-egg-bulb {
      position: relative;
      z-index: 1;
      display: block;
      flex: 0 0 auto;
      width: 6px;
      height: 8px;
      border-radius: 50% 50% 45% 45%;
      background: var(--ny-egg-bulb, #d7ff73);
      box-shadow: 0 0 9px var(--ny-egg-bulb, #d7ff73), 0 0 20px rgba(255, 211, 110, .18);
      animation: ny-egg-bulb-blink 1.25s ease-in-out infinite alternate;
    }
    .ny-egg-bulb:nth-child(5n + 1) { --ny-egg-bulb: #d7ff73; }
    .ny-egg-bulb:nth-child(5n + 2) { --ny-egg-bulb: #ffd36e; }
    .ny-egg-bulb:nth-child(5n + 3) { --ny-egg-bulb: #86b4ff; }
    .ny-egg-bulb:nth-child(5n + 4) { --ny-egg-bulb: #ff9db5; }
    .ny-egg-bulb:nth-child(5n + 5) { --ny-egg-bulb: #f2f5ec; }
    .ny-egg-bulb:nth-child(2n) { animation-delay: -.45s; }
    .ny-egg-bulb:nth-child(3n) { animation-delay: -.9s; }
    @keyframes ny-egg-bulb-blink {
      from { opacity: .55; transform: scale(.86); }
      to { opacity: 1; transform: scale(1.12); }
    }

    @media (max-width: 720px) {
      .ny-egg-banner { padding: 13px 16px 12px; border-radius: 17px; }
      .ny-egg-banner__ornament { font-size: 20px; }
      .ny-egg-garland { left: 18px; right: 18px; }
    }

    @media (prefers-reduced-motion: reduce) {
      .ny-egg-toast,
      .ny-egg-toast--out,
      .ny-egg-banner,
      .ny-egg-banner--out,
      .ny-egg-spark,
      .ny-gift.ny-egg-gift-open,
      .ny-tree.ny-egg-tree-cheer,
      [data-ny-nose].ny-egg-nose-sneeze,
      #ny-countdown.ny-egg-countdown-pop,
      #year.ny-egg-year-glow,
      .float-badge.ny-egg-badge-puff,
      .brand.ny-egg-brand-pop .brand-mark,
      .dock-card.ny-egg-lights-on,
      .dock-chip.ny-egg-lights-on i,
      .ny-egg-bulb {
        animation: none !important;
      }
      .ny-egg-spark { display: none !important; }
      .ny-gift.ny-egg-gift-open { outline: 2px solid #ffd36e; outline-offset: 4px; }
      .dock-card.ny-egg-lights-on {
        box-shadow: 0 0 0 1px rgba(255, 211, 110, .38), 0 0 44px rgba(255, 211, 110, .2);
      }
      .site-footer.ny-egg-footer-glow { transition: none; }
    }
  `;

  function injectStyles() {
    if (D.getElementById(STYLE_ID)) return;
    const style = D.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (D.head || D.documentElement).appendChild(style);
  }

  injectStyles();

  /* ------------------------------------------------------------------------
     Таймеры и временные классы: всё учитывается, чтобы не копить хвосты.
     ------------------------------------------------------------------------ */

  const activeTimers = new Set();
  const transientClasses = new Map();

  function later(fn, ms) {
    const id = W.setTimeout(() => {
      activeTimers.delete(id);
      fn();
    }, ms);
    activeTimers.add(id);
    return id;
  }

  function cancelLater(id) {
    if (!id) return;
    W.clearTimeout(id);
    activeTimers.delete(id);
  }

  function flashClass(el, className, ms) {
    if (!el || !el.classList) return;
    let classes = transientClasses.get(el);
    if (!classes) {
      classes = new Map();
      transientClasses.set(el, classes);
    }
    const previous = classes.get(className);
    if (previous) cancelLater(previous);

    el.classList.remove(className);
    // Перезапуск CSS-анимации при повторном срабатывании.
    if (typeof el.getBoundingClientRect === 'function') el.getBoundingClientRect();
    el.classList.add(className);

    const timer = later(() => {
      el.classList.remove(className);
      const current = transientClasses.get(el);
      if (!current) return;
      current.delete(className);
      if (!current.size) transientClasses.delete(el);
    }, ms);
    classes.set(className, timer);
  }

  /* ------------------------------------------------------------------------
     Мягкий fallback: тост, баннер и искры, если window.BYOKNewYear ещё нет.
     ------------------------------------------------------------------------ */

  const prefersReduced = () => Boolean(reducedMotion && reducedMotion.matches);
  const FX_COLORS = ['#d7ff73', '#ffd36e', '#86b4ff', '#ff9db5', '#f2f5ec'];
  const SNOW_COLORS = ['#ffffff', '#dcecff', '#bfe0ff', '#d7ff73'];

  function ensureToastStack() {
    let stack = D.querySelector('.ny-egg-toasts');
    if (stack) return stack;
    if (!D.body) return null;
    stack = D.createElement('div');
    stack.className = 'ny-egg-toasts';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    D.body.appendChild(stack);
    return stack;
  }

  function fallbackToast(text, opts) {
    const stack = ensureToastStack();
    if (!stack) return;
    const item = D.createElement('div');
    item.className = 'ny-egg-toast';
    item.textContent = String(text);
    stack.appendChild(item);
    while (stack.children.length > 3) stack.firstElementChild.remove();

    const duration = opts && Number.isFinite(Number(opts.duration))
      ? Math.max(1200, Math.min(8000, Number(opts.duration)))
      : 2800;
    later(() => {
      item.classList.add('ny-egg-toast--out');
      later(() => { item.remove(); }, 320);
    }, duration);
  }

  let bannerState = null;

  function clearBanner() {
    if (!bannerState) return;
    cancelLater(bannerState.timer);
    bannerState.el.remove();
    bannerState = null;
  }

  function fallbackBanner(title, subtitle) {
    clearBanner();
    if (!D.body) return;
    const el = D.createElement('div');
    el.className = 'ny-egg-banner';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');

    const ornament = D.createElement('span');
    ornament.className = 'ny-egg-banner__ornament';
    ornament.setAttribute('aria-hidden', 'true');
    ornament.textContent = '✦';

    const titleEl = D.createElement('p');
    titleEl.className = 'ny-egg-banner__title';
    titleEl.textContent = String(title || '');

    el.appendChild(ornament);
    el.appendChild(titleEl);

    if (subtitle) {
      const subEl = D.createElement('p');
      subEl.className = 'ny-egg-banner__sub';
      subEl.textContent = String(subtitle);
      el.appendChild(subEl);
    }

    D.body.appendChild(el);
    const state = { el, timer: 0 };
    state.timer = later(() => {
      el.classList.add('ny-egg-banner--out');
      state.timer = later(() => {
        el.remove();
        if (bannerState === state) bannerState = null;
      }, 340);
    }, 3600);
    bannerState = state;
  }

  function ensureFxLayer() {
    let layer = D.querySelector('.ny-egg-fx');
    if (layer) return layer;
    if (!D.body) return null;
    layer = D.createElement('div');
    layer.className = 'ny-egg-fx';
    layer.setAttribute('aria-hidden', 'true');
    D.body.appendChild(layer);
    return layer;
  }

  function fallbackBurst(x, y, count, kind) {
    if (prefersReduced()) return;
    const layer = ensureFxLayer();
    if (!layer) return;

    const pageW = W.innerWidth || 0;
    const pageH = W.innerHeight || 0;
    const cx = Math.max(0, Math.min(pageW, Number.isFinite(x) ? x : pageW / 2));
    const cy = Math.max(0, Math.min(pageH, Number.isFinite(y) ? y : pageH / 2));
    const maxCount = kind === 'snow' ? 36 : 32;
    const total = Math.max(6, Math.min(maxCount, Math.round(Number(count)) || 20));
    const colors = kind === 'snow' ? SNOW_COLORS : FX_COLORS;

    const burst = D.createElement('div');
    burst.className = 'ny-egg-burst';

    for (let i = 0; i < total; i += 1) {
      const spark = D.createElement('span');
      spark.className = kind === 'snow' ? 'ny-egg-spark ny-egg-spark--snow' : 'ny-egg-spark';

      const angle = kind === 'snow'
        ? Math.random() * Math.PI * 2
        : (Math.PI * 2 * i) / total + Math.random() * 0.5;
      const distance = kind === 'snow' ? 26 + Math.random() * 70 : 34 + Math.random() * 88;
      const dx = Math.cos(angle) * distance;
      const dy = kind === 'snow'
        ? Math.abs(Math.sin(angle)) * distance + 18 + Math.random() * 30
        : Math.sin(angle) * distance + 18;

      spark.style.setProperty('--ny-egg-x', `${(cx + (Math.random() - 0.5) * 8).toFixed(1)}px`);
      spark.style.setProperty('--ny-egg-y', `${(cy + (Math.random() - 0.5) * 8).toFixed(1)}px`);
      spark.style.setProperty('--ny-egg-dx', `${dx.toFixed(1)}px`);
      spark.style.setProperty('--ny-egg-dy', `${dy.toFixed(1)}px`);
      spark.style.setProperty('--ny-egg-color', colors[Math.floor(Math.random() * colors.length)]);
      spark.style.setProperty('--ny-egg-size', `${(kind === 'snow' ? 3 + Math.random() * 3 : 2 + Math.random() * 3).toFixed(1)}px`);
      spark.style.setProperty('--ny-egg-dur', `${(kind === 'snow' ? 0.85 + Math.random() * 0.35 : 0.62 + Math.random() * 0.28).toFixed(2)}s`);
      spark.style.setProperty('--ny-egg-rot', `${Math.round((Math.random() - 0.5) * 220)}deg`);
      burst.appendChild(spark);
    }

    layer.appendChild(burst);
    later(() => { burst.remove(); }, 1300);
  }

  /* ------------------------------------------------------------------------
     Обёртки над API. Объект window.BYOKNewYear читается в момент вызова:
     он может появиться позже. Ошибки API не ломают страницу.
     ------------------------------------------------------------------------ */

  function apiFireworks(x, y, opts) {
    try {
      if (typeof window.BYOKNewYear?.fireworks === 'function') {
        const handled = window.BYOKNewYear?.fireworks?.(x, y, opts || {});
        return handled !== false;
      }
    } catch (_) { /* fallback ниже */ }
    return false;
  }

  function apiSnowBurst(x, y, count) {
    try {
      if (typeof window.BYOKNewYear?.snowBurst === 'function') {
        const handled = window.BYOKNewYear?.snowBurst?.(x, y, count);
        return handled !== false;
      }
    } catch (_) { /* fallback ниже */ }
    return false;
  }

  function apiSantaSleigh() {
    try {
      if (typeof window.BYOKNewYear?.santaSleigh === 'function') {
        const handled = window.BYOKNewYear?.santaSleigh?.();
        return handled !== false;
      }
    } catch (_) { /* без саней */ }
    return false;
  }

  function apiBlizzard(ms) {
    try {
      if (typeof window.BYOKNewYear?.blizzard === 'function') {
        const handled = window.BYOKNewYear?.blizzard?.(ms);
        return handled !== false;
      }
    } catch (_) { /* fallback ниже */ }
    return false;
  }

  function apiTreeSparkle() {
    try {
      if (typeof window.BYOKNewYear?.treeSparkle === 'function') {
        const handled = window.BYOKNewYear?.treeSparkle?.();
        return handled !== false;
      }
    } catch (_) { /* без искр */ }
    return false;
  }

  function apiToast(text, opts) {
    try {
      if (typeof window.BYOKNewYear?.toast === 'function') {
        const handled = window.BYOKNewYear?.toast?.(text, opts);
        return handled !== false;
      }
    } catch (_) { /* fallback ниже */ }
    return false;
  }

  function apiBanner(title, subtitle) {
    try {
      if (typeof window.BYOKNewYear?.banner === 'function') {
        const handled = window.BYOKNewYear?.banner?.(title, subtitle);
        return handled !== false;
      }
    } catch (_) { /* fallback ниже */ }
    return false;
  }

  function apiLightsMode(on) {
    try {
      if (typeof window.BYOKNewYear?.lightsMode === 'function') {
        window.BYOKNewYear?.lightsMode?.(on);
        return true;
      }
    } catch (_) { /* свой режим ниже */ }
    return false;
  }

  function playFireworks(x, y, opts) {
    if (!apiFireworks(x, y, opts || {})) fallbackBurst(x, y, 26, 'firework');
  }

  function playSnowBurst(x, y, count) {
    const total = Number.isFinite(Number(count)) ? Number(count) : 24;
    if (!apiSnowBurst(x, y, total)) fallbackBurst(x, y, total, 'snow');
  }

  function playBlizzard(ms) {
    if (!apiBlizzard(ms)) {
      const pageW = W.innerWidth || 0;
      const pageH = W.innerHeight || 0;
      playSnowBurst(pageW * 0.24, pageH * 0.32, 22);
      playSnowBurst(pageW * 0.76, pageH * 0.32, 22);
      playSnowBurst(pageW * 0.5, pageH * 0.42, 26);
    }
  }

  function playToast(text, opts) {
    if (!apiToast(text, opts)) fallbackToast(text, opts);
  }

  function playBanner(title, subtitle) {
    if (!apiBanner(title, subtitle)) fallbackBanner(title, subtitle);
  }

  /* ------------------------------------------------------------------------
     Геометрия и счётчики кликов.
     ------------------------------------------------------------------------ */

  function viewportCenter() {
    return { x: (W.innerWidth || 0) / 2, y: (W.innerHeight || 0) * 0.42 };
  }

  function centerOf(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return viewportCenter();
    const rect = el.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return viewportCenter();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }

  let clickState = new WeakMap();

  // holder - элемент (счётчик для конкретного элемента) или общий объект-хаб.
  function tapCount(holder, key, needed, onUnlock) {
    const now = nowMs();
    let map = clickState.get(holder);
    if (!map) {
      map = Object.create(null);
      clickState.set(holder, map);
    }
    let state = map[key];
    if (!state || now - state.first > CLICK_WINDOW) {
      if (state) cancelLater(state.timer);
      state = { count: 0, first: now, timer: 0 };
      map[key] = state;
    }

    state.count += 1;
    if (state.count >= needed) {
      if (state.timer) cancelLater(state.timer);
      delete map[key];
      onUnlock();
      return;
    }

    if (state.timer) cancelLater(state.timer);
    const remaining = Math.max(120, Math.ceil(CLICK_WINDOW - (now - state.first)));
    state.timer = later(() => {
      const current = clickState.get(holder);
      if (current && current[key] === state) delete current[key];
    }, remaining);
  }

  /* ------------------------------------------------------------------------
     Пасхалки.
     ------------------------------------------------------------------------ */

  const GIFT_PHRASES = [
    'Подарок открыт - внутри снег и немного конфетти.',
    'Сюрприз! Ключи остались у вас, а из коробки летит снег.',
    'В коробке только снежинки - зато самые свежие.',
    'Подарок раскрыт! Облако довольно, а ключи - у вас.',
    'Хлопушка! Осторожно, из подарка вылетел снег.',
    'Ещё один подарок! Санта знает, где вы храните ключи.',
  ];

  function giftPhrase(gift) {
    const gifts = Array.from(D.querySelectorAll('.ny-gift'));
    const index = gifts.indexOf(gift);
    return GIFT_PHRASES[(index >= 0 ? index : 0) % GIFT_PHRASES.length];
  }

  function triggerBrand(brand) {
    flashClass(brand, 'ny-egg-brand-pop', 850);
    apiSantaSleigh();
    playBanner('С Новым годом!', 'Санта уже паркует сани у вашего дока.');
  }

  function triggerGift(gift) {
    const { x, y } = centerOf(gift);
    flashClass(gift, 'ny-egg-gift-open', 2600);
    playSnowBurst(x, y, 28);
    playFireworks(x, y, {});
    playToast(giftPhrase(gift), { duration: 3200 });
  }

  function triggerTree(tree) {
    const { x, y } = centerOf(tree);
    flashClass(tree, 'ny-egg-tree-cheer', 1550);
    apiTreeSparkle();
    playFireworks(x, y, {});
    playBanner('Ёлка в снежном режиме', 'Огоньки зажглись, снежинки уже кружатся.');
  }

  function triggerNose(nose) {
    const { x, y } = centerOf(nose);
    flashClass(nose, 'ny-egg-nose-sneeze', 950);
    playSnowBurst(x, y, 22);
    playToast('Апчхи! Снеговик чихнул', { duration: 3000 });
  }

  function targetYear() {
    const countdown = D.querySelector('#ny-countdown');
    if (countdown) {
      const fromData = String(
        countdown.getAttribute('data-year')
        || countdown.getAttribute('data-ny-year')
        || countdown.getAttribute('data-target')
        || ''
      ).match(/\b(20\d{2})\b/);
      if (fromData) return fromData[1];

      const matches = String(countdown.textContent || '').match(/\b20\d{2}\b/g) || [];
      if (matches.length) {
        const current = new Date().getFullYear();
        const future = matches.find((value) => Number(value) > current);
        return future || matches[matches.length - 1];
      }
    }

    const footerYear = parseInt(String(D.querySelector('#year')?.textContent || '').trim(), 10);
    if (Number.isFinite(footerYear) && footerYear >= 2024) return String(footerYear + 1);
    return String(new Date().getFullYear() + 1);
  }

  let countdownLastEl = null;
  let countdownLastClick = 0;
  let countdownLastTrigger = 0;

  function triggerCountdown(countdown) {
    const now = nowMs();
    if (now - countdownLastTrigger < 500) return;
    countdownLastTrigger = now;
    const { x, y } = centerOf(countdown);
    flashClass(countdown, 'ny-egg-countdown-pop', 1150);
    playFireworks(x, y, {});
    playBanner(`${targetYear()} уже близко!`, 'Совсем скоро всё начнётся - снег уже кружится.');
  }

  let dockLightsOn = false;

  function removeOwnDockLights() {
    Array.from(D.querySelectorAll('.ny-egg-garland')).forEach((node) => node.remove());
    Array.from(D.querySelectorAll('.dock-card.ny-egg-lights-on, .dock-chip.ny-egg-lights-on'))
      .forEach((node) => node.classList.remove('ny-egg-lights-on'));
  }

  function applyOwnDockLights(on) {
    if (!on) {
      removeOwnDockLights();
      return;
    }
    const card = D.querySelector('.dock-card');
    const chip = D.querySelector('.dock-chip');
    if (chip) chip.classList.add('ny-egg-lights-on');
    if (!card) return;
    card.classList.add('ny-egg-lights-on');

    let garland = card.querySelector('.ny-egg-garland');
    if (!garland) {
      garland = D.createElement('div');
      garland.className = 'ny-egg-garland';
      garland.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < 11; i += 1) {
        const bulb = D.createElement('i');
        bulb.className = 'ny-egg-bulb';
        garland.appendChild(bulb);
      }
      card.appendChild(garland);
    }
  }

  function toggleDockLights() {
    dockLightsOn = !dockLightsOn;
    const handledByApi = apiLightsMode(dockLightsOn);
    if (handledByApi) removeOwnDockLights();
    else applyOwnDockLights(dockLightsOn);
    playToast(
      dockLightsOn ? 'Локальный снежный режим' : 'Локальный снежный режим выключен',
      { duration: 2800 }
    );
  }

  function triggerYear(yearEl) {
    const { x, y } = centerOf(yearEl);
    const footer = yearEl.closest('.site-footer') || D.querySelector('.site-footer');
    flashClass(yearEl, 'ny-egg-year-glow', 2250);
    if (footer) flashClass(footer, 'ny-egg-footer-glow', 2250);
    playFireworks(x, y, {});
    playBanner('С Новым годом!', 'Футер светится золотом, а ключи всё так же у вас.');
  }

  function triggerBadge(badge) {
    const { x, y } = centerOf(badge);
    flashClass(badge, 'ny-egg-badge-puff', 900);
    playSnowBurst(x, y, 26);
    playToast('0 ключей в облаке, зато снега много', { duration: 3200 });
  }

  /* ------------------------------------------------------------------------
     Клавиатурные секреты: 2027, снег, santa/санта, ↑↑↓↓.
     Раскладка учитывается и по event.key, и по event.code (ЙЦУКЕН).
     ------------------------------------------------------------------------ */

  const RU_BY_CODE = { KeyC: 'с', KeyY: 'н', KeyT: 'е', KeyU: 'г', KeyF: 'а', KeyN: 'т' };
  const KEY_PATTERNS = [
    { pattern: '2027', kind: 'newyear' },
    { pattern: 'снег', kind: 'snow' },
    { pattern: 'santa', kind: 'santa' },
    { pattern: 'санта', kind: 'santa' },
    { pattern: '↑↑↓↓', kind: 'santa' },
  ];

  let keyBuffer = '';
  let codeBuffer = '';
  let keyResetTimer = 0;

  function isEditableTarget(target) {
    const candidates = [target, D.activeElement];
    for (const candidate of candidates) {
      if (!(candidate instanceof Element)) continue;
      if (candidate.isContentEditable) return true;
      if (candidate.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true;
    }
    return false;
  }

  function resetKeyboardBuffer() {
    if (keyResetTimer) {
      cancelLater(keyResetTimer);
      keyResetTimer = 0;
    }
    keyBuffer = '';
    codeBuffer = '';
  }

  function scheduleKeyboardReset() {
    if (keyResetTimer) cancelLater(keyResetTimer);
    keyResetTimer = later(() => {
      keyBuffer = '';
      codeBuffer = '';
      keyResetTimer = 0;
    }, KEY_WINDOW);
  }

  function triggerKeyboardSecret(kind) {
    if (kind === 'newyear') {
      playBlizzard(4500);
      const center = viewportCenter();
      playFireworks(center.x, center.y, {});
      playBanner('С Новым годом!', '2027 уже на пороге - ключи, как всегда, у вас.');
      return;
    }
    if (kind === 'snow') {
      playBlizzard(3500);
      playToast('Снег пошёл', { duration: 3000 });
      return;
    }
    if (kind === 'santa') {
      apiSantaSleigh();
      playBanner('Санта уже в доке!', 'Припарковался у вашего LOCAL-порта.');
    }
  }

  function onKeyDown(event) {
    if (isEditableTarget(event.target)) {
      resetKeyboardBuffer();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.isComposing || event.keyCode === 229) return;

    const key = typeof event.key === 'string' ? event.key : '';
    if (!key) return;

    let token = '';
    if (key === 'ArrowUp') token = '↑';
    else if (key === 'ArrowDown') token = '↓';
    else if (key.length === 1) token = key.toLowerCase();
    if (!token) return;

    const codeToken = RU_BY_CODE[event.code] || token;
    keyBuffer = (keyBuffer + token).slice(-32);
    codeBuffer = (codeBuffer + codeToken).slice(-32);

    for (const entry of KEY_PATTERNS) {
      if (keyBuffer.endsWith(entry.pattern) || codeBuffer.endsWith(entry.pattern)) {
        resetKeyboardBuffer();
        triggerKeyboardSecret(entry.kind);
        return;
      }
    }

    scheduleKeyboardReset();
  }

  /* ------------------------------------------------------------------------
     Делегирование событий. capture + passive: видим клики раньше возможных
     stopPropagation, но не мешаем ссылкам, кнопкам, скроллу и форме.
     ------------------------------------------------------------------------ */

  const brandHub = {};
  const badgeHub = {};
  let localChipHub = null;

  function onDocumentClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const brand = target.closest('.brand');
    if (brand) {
      tapCount(brandHub, 'brand', 5, () => triggerBrand(brand));
      return;
    }

    const gift = target.closest('.ny-gift');
    if (gift) {
      tapCount(gift, 'gift', 3, () => triggerGift(gift));
      return;
    }

    const nose = target.closest('[data-ny-nose]');
    if (nose) {
      triggerNose(nose);
      return;
    }

    const tree = target.closest('.ny-tree');
    if (tree) {
      tapCount(tree, 'tree', 3, () => triggerTree(tree));
      return;
    }

    const countdown = target.closest('#ny-countdown');
    if (countdown) {
      const now = nowMs();
      if (countdownLastEl === countdown && now - countdownLastClick <= COUNTDOWN_WINDOW) {
        countdownLastEl = null;
        countdownLastClick = 0;
        triggerCountdown(countdown);
      } else {
        countdownLastEl = countdown;
        countdownLastClick = now;
      }
      return;
    }

    const chip = target.closest('.dock-chip');
    if (chip) {
      if (!localChipHub) localChipHub = {};
      tapCount(localChipHub, 'dock-lights', 3, toggleDockLights);
      return;
    }

    const yearEl = target.closest('#year');
    if (yearEl) {
      tapCount(yearEl, 'year', 5, () => triggerYear(yearEl));
      return;
    }

    const badge = target.closest('.float-badge');
    if (badge) {
      tapCount(badgeHub, 'badges', 3, () => triggerBadge(badge));
    }
  }

  function onDocumentDoubleClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const countdown = target.closest('#ny-countdown');
    if (countdown) triggerCountdown(countdown);
  }

  function onPageHide() {
    activeTimers.forEach((id) => W.clearTimeout(id));
    activeTimers.clear();

    transientClasses.forEach((classes, el) => {
      classes.forEach((_, className) => el.classList.remove(className));
    });
    transientClasses.clear();

    clickState = new WeakMap();
    countdownLastEl = null;
    countdownLastClick = 0;
    countdownLastTrigger = 0;
    resetKeyboardBuffer();
    bannerState = null;
    Array.from(D.querySelectorAll('.ny-egg-toasts, .ny-egg-banner, .ny-egg-fx'))
      .forEach((node) => node.remove());
  }

  D.addEventListener('click', onDocumentClick, { capture: true, passive: true });
  D.addEventListener('dblclick', onDocumentDoubleClick, { capture: true, passive: true });
  D.addEventListener('keydown', onKeyDown, { passive: true });
  W.addEventListener('pagehide', onPageHide);

  /* Один очень тихий намёк в консоли - без списка секретов на странице. */
  if (W.console && typeof W.console.log === 'function') {
    W.console.log(
      '%c❄ В доке спрятан снег. Наберите «снег», если не боитесь метели.',
      'color:#d7ff73;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;'
    );
  }
})();
