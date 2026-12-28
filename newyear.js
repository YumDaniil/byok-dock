/* BYOK Dock - новогоднее оформление (newyear.js)
   Снег, гирлянда, ёлка, подарки, снеговик, обратный отсчёт, Санта.
   Без библиотек, CDN и внешних картинок: только DOM, CSS и canvas.

   Публичный API (window.BYOKNewYear, доступен после DOMContentLoaded):
     fireworks(x, y, opts)   - залп искр в client-координатах; opts.count, opts.colors
     snowBurst(x, y, count)  - всплеск снежинок из точки
     santaSleigh(opts)       - пролёт саней Санты; opts.duration, opts.top
     blizzard(ms)            - усиленный снегопад на время (по умолчанию 4000 мс)
     treeSparkle()           - ёлка вспыхивает, огни ускоряются
     toast(text, opts)       - всплывающее сообщение; opts.duration (до 4000 мс)
     banner(title, subtitle, opts) - большое поздравление; opts.duration (4000-5000 мс)
     lightsMode(on)          - включить/выключить огни гирлянды и ёлки; без аргумента - текущее состояние
*/
(() => {
  'use strict';

  if (window.BYOKNewYear) return;

  const doc = document;
  const root = doc.documentElement;
  const TAU = Math.PI * 2;
  const reduceQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const PALETTE = ['#d7ff73', '#ffd97a', '#ff9db5', '#86b4ff', '#c7b8ff', '#ffffff'];
  const GOLD = ['#ffd97a', '#ffe6a3', '#d7ff73', '#ffffff'];
  const ICE = ['#ffffff', '#eef6f9', '#d9ecff', '#cfe6ff'];
  const CD_UNITS = [['d', 'дн'], ['h', 'ч'], ['m', 'мин'], ['s', 'сек']];

  const state = {
    ready: false,
    inited: false,
    reduce: !!(reduceQuery && reduceQuery.matches),
    lightsOn: true,
    hidden: !!doc.hidden,
    canvas: null,
    ctx: null,
    w: 0,
    h: 0,
    dpr: 1,
    snow: [],
    stars: [],
    sparks: [],
    burstSnow: [],
    flashes: [],
    wind: 0,
    blizzardUntil: 0,
    raf: 0,
    running: false,
    lastTime: 0,
    staticDrawn: false,
    reduceFxTimer: 0,
    countdownTimer: 0,
    countdownLast: '',
    cdEl: null,
    cdUnits: null,
    cdMode: '',
    badgeEl: null,
    santaTimer: 0,
    santaSafety: 0,
    santaActive: false,
    sleighEl: null,
    sparkleTimer: 0,
    listenersBound: false,
    banner: {
      el: null,
      closeBtn: null,
      titleEl: null,
      subEl: null,
      timer: 0,
      hideTimer: 0,
      isOpen: false,
      lastFocus: null,
      onKey: null
    }
  };

  /* ------------------------------------------------------------------------
     Утилиты
     ------------------------------------------------------------------------ */

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const rand = (min, max) => min + Math.random() * (max - min);
  const pick = (list) => list[(Math.random() * list.length) | 0];

  function compact(list, keep) {
    let write = 0;
    for (let i = 0; i < list.length; i++) {
      if (keep(list[i])) list[write++] = list[i];
    }
    list.length = write;
  }

  function prefersReduce() {
    return !!(reduceQuery && reduceQuery.matches);
  }

  function safeColors(input) {
    if (!Array.isArray(input)) return null;
    const out = [];
    for (let i = 0; i < input.length && out.length < 6; i++) {
      const value = input[i];
      if (typeof value === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(value)) out.push(value);
    }
    return out.length ? out : null;
  }

  /* ------------------------------------------------------------------------
     Инициализация
     ------------------------------------------------------------------------ */

  function init() {
    if (state.inited || !doc.body) return;
    state.inited = true;
    state.reduce = prefersReduce();
    state.hidden = !!doc.hidden;
    root.classList.add('ny-on');
    root.classList.toggle('ny-lights-off', !state.lightsOn);
    buildCanvas();
    buildAurora();
    buildFrost();
    buildGarland();
    buildHeroBadge();
    buildScene();
    buildSleigh();
    bindGlobal();
    state.ready = true;
    if (state.reduce) {
      staticRefresh();
    } else {
      startLoop();
    }
    scheduleCountdown();
    scheduleSanta(rand(9000, 14000));
  }

  function ensure() {
    if (state.ready) return true;
    if (!state.inited && doc.body && doc.readyState !== 'loading') init();
    return state.ready;
  }

  /* ------------------------------------------------------------------------
     Canvas: снег, звёзды, искры
     ------------------------------------------------------------------------ */

  function buildCanvas() {
    let canvas = doc.querySelector('canvas.ny-snow');
    if (!canvas) {
      canvas = doc.createElement('canvas');
      canvas.className = 'ny-snow';
      canvas.setAttribute('aria-hidden', 'true');
      doc.body.appendChild(canvas);
    }
    state.canvas = canvas;
    state.ctx = canvas.getContext('2d', { alpha: true });
    resizeCanvas();
  }

  function snowCount() {
    if (state.reduce) return state.w < 720 ? 20 : 46;
    if (state.w < 720) return 40;
    if (state.w < 1100) return 90;
    return 120;
  }

  function makeFlake(initial) {
    const crystal = Math.random() < 0.14;
    return {
      x: rand(0, state.w),
      y: initial ? rand(0, state.h) : rand(-30, -6),
      r: crystal ? rand(2.2, 3.4) : rand(0.8, 2.2),
      vy: rand(16, 46),
      vx: rand(-8, 8),
      sway: rand(6, 18),
      phase: rand(0, TAU),
      alpha: rand(0.35, 0.8),
      twinkle: rand(0.6, 1.5),
      crystal: crystal
    };
  }

  function buildSnow() {
    const count = snowCount();
    state.snow = [];
    for (let i = 0; i < count; i++) state.snow.push(makeFlake(true));
  }

  function buildStars() {
    const count = state.w < 720 ? 26 : 48;
    state.stars = [];
    for (let i = 0; i < count; i++) {
      const big = Math.random() < 0.14;
      state.stars.push({
        x: rand(0, state.w),
        y: rand(0, state.h * 0.56),
        r: big ? rand(1.2, 1.9) : rand(0.45, 1.1),
        phase: rand(0, TAU),
        speed: rand(0.6, 1.8),
        gold: Math.random() < 0.25,
        big: big
      });
    }
  }

  function resizeCanvas() {
    const canvas = state.canvas;
    const ctx = state.ctx;
    if (!canvas || !ctx) return;
    const w = Math.max(320, window.innerWidth || 320);
    const h = Math.max(320, window.innerHeight || 320);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const prevW = state.w;
    const prevH = state.h;
    const prevSnow = state.snow.length;
    const prevStars = state.stars.length;
    state.w = w;
    state.h = h;
    state.dpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const targetSnow = snowCount();
    if (!prevSnow || prevSnow !== targetSnow || Math.abs(prevW - w) > 90) buildSnow();
    if (!prevStars || Math.abs(prevW - w) > 90 || Math.abs(prevH - h) > 180) buildStars();
    if (state.reduce) {
      staticRefresh();
    } else if (state.ready && !state.hidden) {
      startLoop();
    }
  }

  function startLoop() {
    if (state.running || state.reduce || state.hidden || !state.ctx) return;
    state.running = true;
    state.lastTime = performance.now();
    state.raf = window.requestAnimationFrame(frame);
  }

  function stopLoop() {
    state.running = false;
    if (state.raf) window.cancelAnimationFrame(state.raf);
    state.raf = 0;
  }

  function frame(nowMs) {
    if (state.hidden) {
      state.running = false;
      return;
    }
    state.raf = window.requestAnimationFrame(frame);
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - state.lastTime) / 1000));
    state.lastTime = nowMs;
    const t = nowMs / 1000;
    const ctx = state.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, state.w, state.h);
    const fade = clamp(1 - (window.scrollY || 0) / (state.h * 0.85), 0, 1);
    paintStars(t, fade);
    paintSnow(t, dt, true);
    paintSparks(dt, true);
    paintBurstSnow(dt, true);
    paintFlashes(dt, true);
  }

  function staticRefresh() {
    const ctx = state.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, state.w, state.h);
    paintStars(0, 1);
    paintSnow(0, 0, false);
    paintSparks(0, false);
    paintBurstSnow(0, false);
    paintFlashes(0, false);
    state.staticDrawn = true;
  }

  function paintStars(t, fade) {
    const ctx = state.ctx;
    if (!ctx || fade <= 0.01) return;
    for (const star of state.stars) {
      const twinkle = 0.55 + 0.45 * Math.sin(t * star.speed + star.phase);
      const color = star.gold ? '#ffe2a1' : '#eef5ff';
      ctx.globalAlpha = fade * (0.3 + 0.6 * twinkle);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(star.x, star.y, star.r, 0, TAU);
      ctx.fill();
      if (star.big) {
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(0.6, star.r * 0.5);
        ctx.globalAlpha = fade * (0.18 + 0.45 * twinkle);
        ctx.beginPath();
        ctx.moveTo(star.x - star.r * 4, star.y);
        ctx.lineTo(star.x + star.r * 4, star.y);
        ctx.moveTo(star.x, star.y - star.r * 4);
        ctx.lineTo(star.x, star.y + star.r * 4);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  function paintSnow(t, dt, advance) {
    const ctx = state.ctx;
    if (!ctx) return;
    const w = state.w;
    const h = state.h;
    if (advance) {
      const target = performance.now() < state.blizzardUntil ? 1 : 0;
      state.wind += (target - state.wind) * Math.min(1, dt * 2.2);
    } else {
      state.wind = 0;
    }
    const mul = 1 + state.wind * 2.6;
    const windX = state.wind * Math.max(120, w * 0.18);
    for (const flake of state.snow) {
      if (advance) {
        flake.y += flake.vy * mul * dt;
        flake.x += (flake.vx * mul + Math.sin(t * flake.twinkle + flake.phase) * flake.sway + windX) * dt;
        if (flake.y > h + 10) {
          flake.y = -10;
          flake.x = rand(0, w);
        }
        if (flake.x > w + 12) flake.x -= w + 24;
        else if (flake.x < -12) flake.x += w + 24;
      }
      ctx.globalAlpha = flake.alpha * (0.75 + 0.25 * Math.sin(t * 1.3 + flake.phase));
      ctx.fillStyle = '#f1f8f5';
      if (flake.crystal) {
        const r = flake.r * 1.5;
        ctx.strokeStyle = '#f4fbff';
        ctx.lineWidth = Math.max(0.7, flake.r * 0.42);
        ctx.beginPath();
        ctx.moveTo(flake.x - r, flake.y);
        ctx.lineTo(flake.x + r, flake.y);
        ctx.moveTo(flake.x, flake.y - r);
        ctx.lineTo(flake.x, flake.y + r);
        ctx.moveTo(flake.x - r * 0.7, flake.y - r * 0.7);
        ctx.lineTo(flake.x + r * 0.7, flake.y + r * 0.7);
        ctx.moveTo(flake.x + r * 0.7, flake.y - r * 0.7);
        ctx.lineTo(flake.x - r * 0.7, flake.y + r * 0.7);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(flake.x, flake.y, flake.r, 0, TAU);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    if (advance && state.wind > 0.04) {
      ctx.strokeStyle = '#eef6f5';
      ctx.lineWidth = 1.2;
      for (let i = 0; i < 12; i++) {
        const seed = i * 97.13;
        const x = ((t * 480 + seed * 17) % (w + 200)) - 100;
        const y = ((seed * 53 + t * 120) % (h + 120)) - 60;
        ctx.globalAlpha = 0.2 * state.wind;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + 46, y - 18);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }
  }

  function paintSparks(dt, advance) {
    const ctx = state.ctx;
    if (!ctx) return;
    const list = state.sparks;
    if (advance && list.length) {
      for (const p of list) {
        const dragF = Math.exp(-p.drag * dt);
        p.vx *= dragF;
        p.vy = p.vy * dragF + p.gravity * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.life -= dt;
      }
      compact(list, (p) => p.life > 0);
    }
    if (!list.length) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    for (const p of list) {
      const k = clamp(p.life / p.max, 0, 1);
      const tail = p.tail || 0.04;
      ctx.globalAlpha = k * (0.45 + 0.55 * k);
      ctx.strokeStyle = p.color;
      ctx.lineWidth = Math.max(0.6, p.size * (0.4 + k * 0.6));
      ctx.beginPath();
      ctx.moveTo(p.x - p.vx * tail, p.y - p.vy * tail);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      if (p.big) {
        ctx.globalAlpha = k;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, Math.max(1, p.size), 0, TAU);
        ctx.fill();
      }
    }
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  function paintBurstSnow(dt, advance) {
    const ctx = state.ctx;
    if (!ctx) return;
    const list = state.burstSnow;
    if (advance && list.length) {
      for (const p of list) {
        const dragF = Math.exp(-p.drag * dt);
        p.vx *= dragF;
        p.vy = p.vy * dragF + 210 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.life -= dt;
      }
      compact(list, (p) => p.life > 0);
    }
    if (!list.length) return;
    for (const p of list) {
      const k = clamp(p.life / p.max, 0, 1);
      ctx.globalAlpha = k * 0.9;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * (0.6 + 0.4 * k), 0, TAU);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function paintFlashes(dt, advance) {
    const ctx = state.ctx;
    if (!ctx) return;
    const list = state.flashes;
    if (advance && list.length) {
      for (const flash of list) flash.life -= dt;
      compact(list, (flash) => flash.life > 0);
    }
    if (!list.length) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const flash of list) {
      const k = clamp(flash.life / flash.max, 0, 1);
      const gradient = ctx.createRadialGradient(flash.x, flash.y, 0, flash.x, flash.y, flash.r);
      gradient.addColorStop(0, 'rgba(255,255,255,' + (0.75 * k).toFixed(3) + ')');
      gradient.addColorStop(0.28, flash.color);
      gradient.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalAlpha = 0.5 * k;
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.arc(flash.x, flash.y, flash.r, 0, TAU);
      ctx.fill();
    }
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  /* ------------------------------------------------------------------------
     Обратный отсчёт
     ------------------------------------------------------------------------ */

  function buildCdMarkup(el) {
    let units = '';
    for (const unit of CD_UNITS) {
      units += '<span class="ny-cd__unit"><b data-ny-unit="' + unit[0] + '">00</b><i>' + unit[1] + '</i></span>';
    }
    el.innerHTML = '<span class="ny-cd__label">До Нового года</span><span class="ny-cd__units">' + units + '</span>';
    state.cdUnits = {};
    for (const unit of CD_UNITS) {
      state.cdUnits[unit[0]] = el.querySelector('[data-ny-unit="' + unit[0] + '"]');
    }
    state.cdMode = 'count';
  }

  function updateCountdown(force) {
    const el = state.cdEl || doc.getElementById('ny-countdown');
    if (!el) return;
    state.cdEl = el;
    const now = new Date();
    const year = now.getFullYear();
    const isHoliday = now.getMonth() === 0 && now.getDate() === 1;

    if (isHoliday) {
      if (!force && state.cdMode === 'cheer') return;
      el.classList.add('is-celebrating');
      el.setAttribute('aria-label', 'С Новым годом!');
      el.innerHTML = '<span class="ny-cd__cheer">С Новым годом!</span>';
      state.cdMode = 'cheer';
      state.countdownLast = 'cheer';
      return;
    }

    if (state.cdMode !== 'count' || !state.cdUnits || !state.cdUnits.d) buildCdMarkup(el);
    el.classList.remove('is-celebrating');
    el.setAttribute('aria-label', 'До Нового года');

    const target = new Date(year + 1, 0, 1, 0, 0, 0, 0);
    const diff = Math.max(0, target.getTime() - now.getTime());
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor(diff / 3600000) % 24;
    const minutes = Math.floor(diff / 60000) % 60;
    const seconds = Math.floor(diff / 1000) % 60;
    const key = days + '|' + hours + '|' + minutes + '|' + seconds;
    if (!force && key === state.countdownLast) return;
    state.countdownLast = key;

    const values = {
      d: String(days).padStart(2, '0'),
      h: String(hours).padStart(2, '0'),
      m: String(minutes).padStart(2, '0'),
      s: String(seconds).padStart(2, '0')
    };
    for (const unit of CD_UNITS) {
      const node = state.cdUnits[unit[0]];
      if (node && node.textContent !== values[unit[0]]) node.textContent = values[unit[0]];
    }
  }

  function scheduleCountdown() {
    window.clearTimeout(state.countdownTimer);
    state.countdownTimer = 0;
    if (state.hidden || !state.cdEl) return;
    state.countdownTimer = window.setTimeout(() => {
      state.countdownTimer = 0;
      updateCountdown(false);
      scheduleCountdown();
    }, 1000 - (Date.now() % 1000) + 30);
  }

  function buildHeroBadge() {
    let el = doc.getElementById('ny-countdown');
    if (!el) {
      const heroCopy = doc.querySelector('.hero .hero-copy') || doc.querySelector('.hero-copy');
      if (!heroCopy) return;
      const badge = doc.createElement('div');
      badge.className = 'ny-hero-badge';
      badge.setAttribute('data-ny-badge', '');
      badge.innerHTML =
        '<span class="ny-hero-badge__tag">' +
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.4l2.8 6.1 6.6.8-4.9 4.5 1.3 6.5L12 17l-5.8 3.3 1.3-6.5L2.6 9.3l6.6-.8z"/></svg>' +
          'С Новым годом' +
        '</span>' +
        '<span class="ny-cd" id="ny-countdown" role="timer" aria-live="off" aria-label="До Нового года"></span>';
      heroCopy.insertBefore(badge, heroCopy.firstChild);
      state.badgeEl = badge;
      el = badge.querySelector('#ny-countdown');
    }
    state.cdEl = el;
    updateCountdown(true);
    scheduleCountdown();
  }

  /* ------------------------------------------------------------------------
     Гирлянда и огни
     ------------------------------------------------------------------------ */

  function buildGarland() {
    const header = doc.querySelector('.site-header');
    const el = doc.createElement('div');
    el.className = 'ny-garland' + (header ? '' : ' ny-garland--fixed');
    el.setAttribute('aria-hidden', 'true');

    const W = 1200;
    const H = 44;
    const SWAGS = 8;
    const baseY = 6;
    const sag = 14;
    const swagW = W / SWAGS;
    let d = 'M0 ' + baseY;
    for (let i = 0; i < SWAGS; i++) {
      d += ' Q ' + (i * swagW + swagW / 2) + ' ' + (baseY + 28) + ' ' + ((i + 1) * swagW) + ' ' + baseY;
    }

    const colors = ['#ffd97a', '#d7ff73', '#ff9db5', '#86b4ff', '#fff1cf'];
    const count = 30;
    let bulbs = '';
    for (let i = 0; i < count; i++) {
      const left = 2 + i * (96 / (count - 1));
      const frac = ((left / 100) * SWAGS) % 1;
      const y = baseY + sag * Math.sin(Math.PI * frac);
      const top = (y / H) * 100;
      const color = colors[i % colors.length];
      const delay = (((i * 0.37) + ((i % 3) * 0.21)) % 2.4).toFixed(2);
      const speed = (2.2 + (i % 5) * 0.35).toFixed(2);
      bulbs += '<span class="ny-bulb" style="left:' + left.toFixed(2) + '%;top:' + top.toFixed(2) +
        '%;--c:' + color + ';--d:' + delay + 's;--s:' + speed + 's"></span>';
    }

    el.innerHTML =
      '<svg class="ny-garland__wire" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" aria-hidden="true">' +
        '<path d="' + d + '"/>' +
      '</svg>' + bulbs;

    if (header) header.appendChild(el);
    else doc.body.appendChild(el);
  }

  function doLightsMode(on) {
    state.lightsOn = !!on;
    root.classList.toggle('ny-lights-off', !state.lightsOn);
    return state.lightsOn;
  }

  /* ------------------------------------------------------------------------
     Северное сияние, морозные узоры, сцена
     ------------------------------------------------------------------------ */

  function buildAurora() {
    const hero = doc.querySelector('.hero');
    if (!hero || hero.querySelector('.ny-aurora')) return;
    const el = doc.createElement('div');
    el.className = 'ny-aurora';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML =
      '<span class="ny-aurora__band ny-aurora__band--one"></span>' +
      '<span class="ny-aurora__band ny-aurora__band--two"></span>' +
      '<span class="ny-aurora__band ny-aurora__band--three"></span>' +
      '<span class="ny-aurora__gold"></span>';
    const grid = hero.querySelector('.hero-grid');
    if (grid) hero.insertBefore(el, grid);
    else hero.appendChild(el);
  }

  function frostSvg() {
    return '<svg viewBox="0 0 260 260" aria-hidden="true" focusable="false">' +
      '<g fill="none" stroke="currentColor" stroke-linecap="round">' +
        '<path d="M-6 -6 C 40 22 82 34 128 28" stroke-width="2.4"/>' +
        '<path d="M-6 -6 C 22 40 34 82 28 128" stroke-width="2.4"/>' +
        '<path d="M-6 -6 C 56 62 96 92 118 140" stroke-width="1.6" opacity=".75"/>' +
        '<path d="M22 8 L16 30 M44 20 L38 44 M68 28 L62 54 M94 32 L90 58 M118 30 L118 58" stroke-width="1.4" opacity=".7"/>' +
        '<path d="M8 22 L30 16 M20 44 L44 38 M28 68 L54 62 M32 94 L58 90 M30 118 L58 118" stroke-width="1.4" opacity=".7"/>' +
        '<path d="M70 82 L92 96 L100 122 M92 96 L120 92 M96 118 L120 124" stroke-width="1.2" opacity=".55"/>' +
        '<path d="M150 40 L158 64 M170 48 L176 70" stroke-width="1.1" opacity=".4"/>' +
      '</g>' +
    '</svg>';
  }

  function buildFrost() {
    const corners = ['tl', 'tr', 'bl', 'br'];
    for (const corner of corners) {
      if (doc.querySelector('.ny-frost--' + corner)) continue;
      const el = doc.createElement('div');
      el.className = 'ny-frost ny-frost--' + corner;
      el.setAttribute('aria-hidden', 'true');
      el.innerHTML = frostSvg();
      doc.body.appendChild(el);
    }
  }

  const TREE_HTML = `
<div class="ny-tree" data-ny-tree>
  <svg viewBox="0 0 220 300" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="nyTreeA" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#2f765a"/><stop offset="1" stop-color="#174536"/>
      </linearGradient>
      <linearGradient id="nyTreeB" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#276349"/><stop offset="1" stop-color="#0f3025"/>
      </linearGradient>
      <linearGradient id="nyStarG" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#fff4c8"/><stop offset="1" stop-color="#ffc94d"/>
      </linearGradient>
    </defs>
    <ellipse cx="110" cy="288" rx="94" ry="11" fill="rgba(215,255,115,.08)"/>
    <rect x="99" y="246" width="22" height="40" rx="5" fill="#5a3f2a"/>
    <rect x="99" y="246" width="9" height="40" rx="4.5" fill="#6e4e35" opacity=".7"/>
    <path d="M110 44 L64 128 L156 128 Z" fill="url(#nyTreeA)"/>
    <path d="M110 86 L46 192 L174 192 Z" fill="url(#nyTreeA)"/>
    <path d="M110 132 L26 262 L194 262 Z" fill="url(#nyTreeB)"/>
    <path d="M64 128 Q78 114 92 122 Q104 112 118 121 Q132 112 144 122 Q150 117 156 128 Z" fill="#eef5ee" opacity=".92"/>
    <path d="M46 192 Q64 178 82 186 Q98 176 114 185 Q132 176 148 186 Q162 178 174 192 Z" fill="#eef5ee" opacity=".9"/>
    <path d="M26 262 Q48 246 70 255 Q92 244 112 254 Q134 244 156 255 Q176 246 194 262 Z" fill="#eef5ee" opacity=".9"/>
    <ellipse cx="96" cy="277" rx="52" ry="9" fill="#eef5ee" opacity=".92"/>
    <ellipse cx="158" cy="281" rx="34" ry="7" fill="#eef5ee" opacity=".65"/>
    <g>
      <circle class="ny-tlight" cx="110" cy="74" r="2.3" style="--d:0s"/>
      <circle class="ny-tlight" cx="94" cy="100" r="2.1" style="--d:.5s"/>
      <circle class="ny-tlight" cx="126" cy="100" r="2.1" style="--d:1s"/>
      <circle class="ny-tlight" cx="82" cy="132" r="2.3" style="--d:.2s"/>
      <circle class="ny-tlight" cx="110" cy="146" r="2.4" style="--d:.8s"/>
      <circle class="ny-tlight" cx="138" cy="132" r="2.3" style="--d:1.4s"/>
      <circle class="ny-tlight" cx="64" cy="176" r="2.2" style="--d:.6s"/>
      <circle class="ny-tlight" cx="92" cy="164" r="2.2" style="--d:1.7s"/>
      <circle class="ny-tlight" cx="128" cy="164" r="2.2" style="--d:.3s"/>
      <circle class="ny-tlight" cx="154" cy="180" r="2.2" style="--d:1.1s"/>
      <circle class="ny-tlight" cx="48" cy="220" r="2.4" style="--d:.9s"/>
      <circle class="ny-tlight" cx="78" cy="204" r="2.2" style="--d:1.5s"/>
      <circle class="ny-tlight" cx="110" cy="214" r="2.4" style="--d:.1s"/>
      <circle class="ny-tlight" cx="144" cy="206" r="2.2" style="--d:.7s"/>
      <circle class="ny-tlight" cx="172" cy="222" r="2.4" style="--d:1.3s"/>
      <circle class="ny-tlight" cx="68" cy="242" r="2.2" style="--d:.4s"/>
      <circle class="ny-tlight" cx="116" cy="240" r="2.4" style="--d:1.6s"/>
      <circle class="ny-tlight" cx="158" cy="244" r="2.2" style="--d:1s"/>
    </g>
    <g>
      <circle class="ny-orn" cx="96" cy="112" r="6" fill="#ffd97a" stroke="rgba(255,255,255,.35)" stroke-width="1" style="--d:.1s"/>
      <circle class="ny-orn" cx="128" cy="114" r="5" fill="#ff8e8e" style="--d:.9s"/>
      <circle class="ny-orn" cx="82" cy="166" r="6.5" fill="#9fc6ff" style="--d:.4s"/>
      <circle class="ny-orn" cx="114" cy="160" r="5.5" fill="#d7ff73" style="--d:1.2s"/>
      <circle class="ny-orn" cx="142" cy="174" r="6" fill="#ffd97a" style="--d:.7s"/>
      <circle class="ny-orn" cx="62" cy="234" r="7" fill="#ff8e8e" style="--d:.2s"/>
      <circle class="ny-orn" cx="94" cy="222" r="6" fill="#ffd97a" style="--d:1.5s"/>
      <circle class="ny-orn" cx="128" cy="236" r="7" fill="#c7b8ff" style="--d:.6s"/>
      <circle class="ny-orn" cx="160" cy="228" r="6" fill="#d7ff73" style="--d:1.1s"/>
      <circle class="ny-orn" cx="108" cy="196" r="5" fill="#ff8e8e" style="--d:1.9s"/>
    </g>
    <g class="ny-tree__star">
      <path d="M110 2 L116.2 15.4 L130.8 17.2 L120 27.4 L122.9 41.8 L110 35 L97.1 41.8 L100 27.4 L89.2 17.2 L103.8 15.4 Z" fill="url(#nyStarG)" stroke="rgba(255,255,255,.55)" stroke-width="1"/>
      <circle cx="110" cy="24" r="2.8" fill="#fff8dd" opacity=".9"/>
    </g>
  </svg>
</div>`;

  const GIFTS_HTML = `
<div class="ny-gifts">
  <div class="ny-gift ny-gift--one" data-ny-gift><span class="ny-gift__bow"></span></div>
  <div class="ny-gift ny-gift--two" data-ny-gift><span class="ny-gift__bow"></span></div>
  <div class="ny-gift ny-gift--three" data-ny-gift><span class="ny-gift__bow"></span></div>
</div>`;

  const SNOWMAN_HTML = `
<div class="ny-snowman" data-ny-snowman>
  <svg viewBox="0 0 120 170" aria-hidden="true" focusable="false">
    <defs>
      <radialGradient id="nySnowA" cx="38%" cy="28%" r="82%">
        <stop offset="0" stop-color="#ffffff"/><stop offset=".62" stop-color="#e7f0ee"/><stop offset="1" stop-color="#b7cdd0"/>
      </radialGradient>
      <radialGradient id="nySnowB" cx="40%" cy="26%" r="82%">
        <stop offset="0" stop-color="#fbfefc"/><stop offset="1" stop-color="#c3d6d6"/>
      </radialGradient>
    </defs>
    <ellipse cx="60" cy="164" rx="46" ry="7" fill="rgba(215,255,115,.1)"/>
    <path d="M33 86 L9 70 M11 71 L4 62 M10 72 L4 80" fill="none" stroke="#6a4a32" stroke-width="3.4" stroke-linecap="round"/>
    <path d="M87 84 L110 68 M108 69 L115 60 M109 70 L115 79" fill="none" stroke="#6a4a32" stroke-width="3.4" stroke-linecap="round"/>
    <circle cx="60" cy="126" r="37" fill="url(#nySnowA)"/>
    <circle cx="60" cy="82" r="27" fill="url(#nySnowB)"/>
    <circle cx="60" cy="44" r="20" fill="url(#nySnowA)"/>
    <g transform="rotate(-7 60 20)">
      <rect x="41" y="8" width="38" height="26" rx="3.5" fill="#1d2733"/>
      <rect x="35" y="28" width="50" height="7" rx="3.5" fill="#2b394a"/>
      <rect x="41" y="25" width="38" height="4" fill="#ffd97a" opacity=".85"/>
    </g>
    <circle cx="53" cy="41" r="2.6" fill="#141a1c"/>
    <circle cx="67" cy="41" r="2.6" fill="#141a1c"/>
    <circle cx="53.8" cy="40.2" r=".8" fill="#fff" opacity=".85"/>
    <circle cx="67.8" cy="40.2" r=".8" fill="#fff" opacity=".85"/>
    <polygon data-ny-nose class="ny-snowman__nose" points="60,45 86,50.5 60.5,53.5" fill="#ff9b3d" stroke="#e07a1c" stroke-width=".8"/>
    <path d="M50 56 Q60 62 70 56" fill="none" stroke="#1a2224" stroke-width="1.8" stroke-linecap="round" opacity=".8"/>
    <path d="M40 63 Q60 73 80 63 L83 72 Q60 82 37 72 Z" fill="#d7ff73"/>
    <path d="M74 71 L82 98 L74 101 L68 74 Z" fill="#b6ef3c"/>
    <path d="M80 94 L82 98 L74 101 L72 97 Z" fill="#8fc42a" opacity=".7"/>
    <circle cx="60" cy="86" r="2.6" fill="#1b2426" opacity=".85"/>
    <circle cx="60" cy="101" r="2.8" fill="#1b2426" opacity=".85"/>
    <circle cx="60" cy="118" r="3" fill="#1b2426" opacity=".85"/>
    <path d="M44 118 Q52 104 68 100" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" opacity=".35"/>
  </svg>
</div>`;

  function buildScene() {
    const hero = doc.querySelector('.hero');
    if (!hero || hero.querySelector('.ny-scene')) return;
    const scene = doc.createElement('div');
    scene.className = 'ny-scene';
    scene.setAttribute('aria-hidden', 'true');
    scene.innerHTML = TREE_HTML + GIFTS_HTML + SNOWMAN_HTML;
    hero.appendChild(scene);
  }

  /* ------------------------------------------------------------------------
     Сани Санты
     ------------------------------------------------------------------------ */

  const SLEIGH_SVG = `
<svg viewBox="0 0 440 150" aria-hidden="true" focusable="false">
  <defs>
    <g id="nyDeer">
      <path d="M24 58 L18 96 M42 58 L44 96 M74 58 L80 96 M92 58 L96 94" fill="none" stroke="#efe9d8" stroke-width="4.6" stroke-linecap="round"/>
      <ellipse cx="58" cy="52" rx="40" ry="17" fill="#efe9d8"/>
      <path d="M88 48 L104 20 L118 22 L120 34 L108 36 L98 64 Z" fill="#efe9d8"/>
      <path d="M112 20 L108 4 M108 6 L98 10 M108 6 L114 0 M114 18 L122 6 M120 8 L128 10" fill="none" stroke="#efe9d8" stroke-width="2.6" stroke-linecap="round"/>
      <circle cx="116" cy="27" r="2.4" fill="#141a1c"/>
      <circle cx="20" cy="42" r="6" fill="#efe9d8"/>
      <path d="M92 44 Q96 58 88 68" fill="none" stroke="#ffd97a" stroke-width="3"/>
      <circle cx="94" cy="64" r="4.2" fill="#ffd97a" stroke="#b8862b" stroke-width="1"/>
    </g>
  </defs>
  <g class="ny-sleigh__sparkle">
    <circle cx="6" cy="46" r="1.6" style="--d:.1s"/>
    <circle cx="18" cy="84" r="1.3" style="--d:.7s"/>
    <circle cx="2" cy="74" r="1.2" style="--d:1.2s"/>
    <circle cx="28" cy="112" r="1.4" style="--d:.4s"/>
  </g>
  <path d="M150 62 Q 200 78 250 68 M 254 68 Q 320 72 371 62" fill="none" stroke="#ffd97a" stroke-width="2" stroke-linecap="round" opacity=".75"/>
  <use href="#nyDeer" transform="translate(286 4) scale(.9)"/>
  <use href="#nyDeer" transform="translate(174 16) scale(.82)"/>
  <g transform="translate(4 26)">
    <path d="M8 96 Q4 104 18 106 L138 106 Q150 106 150 96" fill="none" stroke="#ffd97a" stroke-width="4.5" stroke-linecap="round"/>
    <path d="M18 106 Q10 113 3 108" fill="none" stroke="#ffd97a" stroke-width="4.5" stroke-linecap="round"/>
    <path d="M28 96 L32 80 M112 96 L108 82" fill="none" stroke="#ffd97a" stroke-width="4" stroke-linecap="round"/>
    <path d="M20 78 Q26 50 58 48 L112 44 Q132 44 136 60 L140 78 Q140 88 126 88 L34 88 Q20 88 20 78 Z" fill="#c7424c"/>
    <path d="M24 80 L138 80" fill="none" stroke="#ffd97a" stroke-width="3" opacity=".85"/>
    <path d="M20 78 Q8 74 10 62 Q12 52 24 54" fill="none" stroke="#ffd97a" stroke-width="4" stroke-linecap="round"/>
    <path d="M34 50 Q30 30 46 26 Q62 22 70 36 Q76 46 66 50 Z" fill="#d7ff73" opacity=".92"/>
    <g transform="translate(72 6)">
      <path d="M2 34 Q2 18 16 18 Q30 18 32 34 Z" fill="#c7424c"/>
      <circle cx="17" cy="12" r="9" fill="#ffd9bd"/>
      <path d="M8 12 Q8 22 17 24 Q26 22 26 12 Q22 18 17 19 Q12 18 8 12 Z" fill="#f6f8f4"/>
      <path d="M7 8 L17 0 L27 8 L26 12 L8 12 Z" fill="#b3353f"/>
      <path d="M7 9 L27 9" fill="none" stroke="#f6f8f4" stroke-width="3.4" stroke-linecap="round"/>
      <circle cx="17" cy="0" r="3" fill="#f6f8f4"/>
      <circle cx="24" cy="21" r="3" fill="#ffd9bd"/>
    </g>
  </g>
</svg>`;

  function buildSleigh() {
    if (state.sleighEl) return state.sleighEl;
    const el = doc.createElement('div');
    el.className = 'ny-sleigh';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '<div class="ny-sleigh__bob">' + SLEIGH_SVG + '</div>';
    doc.body.appendChild(el);
    state.sleighEl = el;
    return el;
  }

  function endSleigh() {
    state.santaActive = false;
    window.clearTimeout(state.santaSafety);
    state.santaSafety = 0;
    if (state.sleighEl) state.sleighEl.classList.remove('is-flying');
  }

  function doSantaSleigh(opts) {
    if (state.reduce) return false;
    const el = state.sleighEl || buildSleigh();
    if (!el || state.santaActive) return false;
    const o = opts && typeof opts === 'object' ? opts : {};
    const rawDuration = Number(o.duration);
    const duration = clamp(Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 11000, 4000, 22000);
    const rawTop = Number(o.top);
    const top = clamp(Number.isFinite(rawTop) ? rawTop : rand(2.5, 6.5), 1, 70);
    el.style.setProperty('--ny-sleigh-top', top + 'vh');
    el.style.setProperty('--ny-sleigh-dur', duration + 'ms');
    el.classList.remove('is-flying');
    void el.offsetWidth;
    el.classList.add('is-flying');
    state.santaActive = true;
    window.clearTimeout(state.santaSafety);
    state.santaSafety = window.setTimeout(endSleigh, duration + 700);
    return true;
  }

  function scheduleSanta(delay) {
    window.clearTimeout(state.santaTimer);
    state.santaTimer = 0;
    const ms = typeof delay === 'number' ? delay : rand(45000, 70000);
    state.santaTimer = window.setTimeout(() => {
      state.santaTimer = 0;
      if (state.hidden) {
        scheduleSanta(rand(15000, 25000));
        return;
      }
      if (!state.reduce && !state.santaActive) doSantaSleigh();
      scheduleSanta();
    }, ms);
  }

  /* ------------------------------------------------------------------------
     Эффекты и API
     ------------------------------------------------------------------------ */

  function spawnFirework(x, y, count, colors) {
    const flashRadius = Math.max(60, count * 2.4);
    state.flashes.push({ x: x, y: y, life: 0.32, max: 0.32, r: flashRadius, color: colors[0] });
    if (state.flashes.length > 10) state.flashes.splice(0, state.flashes.length - 10);
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * TAU;
      const ring = i % 3 === 0;
      const speed = ring ? rand(180, 310) : rand(50, 260);
      const life = rand(0.75, 1.55);
      state.sparks.push({
        x: x,
        y: y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - rand(0, 30),
        life: life,
        max: life,
        color: pick(colors),
        size: rand(1.1, 2.4),
        gravity: rand(110, 170),
        drag: rand(1.2, 1.9),
        tail: rand(0.03, 0.06),
        big: Math.random() < 0.12
      });
    }
    if (state.sparks.length > 900) state.sparks.splice(0, state.sparks.length - 900);
  }

  function scheduleStaticClear() {
    if (state.reduceFxTimer) window.clearTimeout(state.reduceFxTimer);
    state.reduceFxTimer = window.setTimeout(() => {
      state.reduceFxTimer = 0;
      if (!state.reduce) return;
      state.sparks.length = 0;
      state.burstSnow.length = 0;
      state.flashes.length = 0;
      staticRefresh();
    }, 650);
  }

  function doFireworks(x, y, opts) {
    if (!state.ctx) return false;
    const o = opts && typeof opts === 'object' ? opts : {};
    const colors = safeColors(o.colors) || PALETTE;
    const rawCount = Number(o.count);
    let count = clamp(Number.isFinite(rawCount) ? Math.round(rawCount) : 46, 4, 140);
    const nx = Number(x);
    const ny = Number(y);
    const px = clamp(Number.isFinite(nx) ? nx : state.w / 2, 0, state.w);
    const py = clamp(Number.isFinite(ny) ? ny : state.h / 2, 0, state.h);
    if (state.reduce) {
      count = Math.max(4, Math.round(count * 0.3));
      spawnFirework(px, py, count, colors);
      staticRefresh();
      scheduleStaticClear();
      return true;
    }
    spawnFirework(px, py, count, colors);
    startLoop();
    return true;
  }

  function doSnowBurst(x, y, count) {
    if (!state.ctx) return false;
    const rawCount = Number(count);
    let total = clamp(Number.isFinite(rawCount) ? Math.round(rawCount) : 26, 4, 90);
    const nx = Number(x);
    const ny = Number(y);
    const px = clamp(Number.isFinite(nx) ? nx : state.w / 2, 0, state.w);
    const py = clamp(Number.isFinite(ny) ? ny : state.h / 2, 0, state.h);
    if (state.reduce) total = Math.max(4, Math.round(total * 0.4));
    for (let i = 0; i < total; i++) {
      const angle = Math.random() * TAU;
      const speed = rand(40, 250);
      const life = rand(1, 1.9);
      state.burstSnow.push({
        x: px,
        y: py,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - rand(0, 40),
        life: life,
        max: life,
        r: rand(1.2, 3.2),
        color: pick(ICE),
        drag: rand(1, 1.6)
      });
    }
    if (state.burstSnow.length > 400) state.burstSnow.splice(0, state.burstSnow.length - 400);
    if (state.reduce) {
      staticRefresh();
      scheduleStaticClear();
      return true;
    }
    startLoop();
    return true;
  }

  function doBlizzard(ms) {
    if (state.reduce || !state.ctx) return false;
    const raw = Number(ms);
    const duration = clamp(Number.isFinite(raw) && raw > 0 ? raw : 4000, 400, 15000);
    state.blizzardUntil = performance.now() + duration;
    startLoop();
    return true;
  }

  function doTreeSparkle() {
    const tree = doc.querySelector('.ny-tree');
    if (!tree) return false;
    tree.classList.remove('is-sparkling');
    void tree.offsetWidth;
    tree.classList.add('is-sparkling');
    window.clearTimeout(state.sparkleTimer);
    state.sparkleTimer = window.setTimeout(() => tree.classList.remove('is-sparkling'), 2600);
    const rect = tree.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      doFireworks(rect.left + rect.width * 0.5, rect.top + rect.height * 0.26, { count: 22, colors: GOLD });
    }
    return true;
  }

  function ensureToastRegion() {
    let region = doc.querySelector('.ny-toast-region');
    if (!region) {
      region = doc.createElement('div');
      region.className = 'ny-toast-region';
      region.setAttribute('aria-live', 'polite');
      doc.body.appendChild(region);
    }
    return region;
  }

  function doToast(text, opts) {
    const message = String(text == null ? '' : text).trim().slice(0, 240);
    if (!message) return false;
    const region = ensureToastRegion();
    if (!region) return false;
    const o = opts && typeof opts === 'object' ? opts : {};
    const rawDuration = Number(o.duration);
    const duration = clamp(Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 2800, 1200, 4000);

    while (region.children.length >= 3) region.removeChild(region.firstElementChild);

    const el = doc.createElement('div');
    el.className = 'ny-toast';
    el.setAttribute('role', 'status');
    const span = doc.createElement('span');
    span.textContent = message;
    el.appendChild(span);
    region.appendChild(el);
    void el.offsetWidth;
    el.classList.add('is-in');

    window.setTimeout(() => {
      el.classList.remove('is-in');
      el.classList.add('is-out');
      window.setTimeout(() => {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 420);
    }, duration);
    return true;
  }

  function createBanner() {
    const b = state.banner;
    if (b.el) return b.el;
    const el = doc.createElement('div');
    el.className = 'ny-banner';
    el.hidden = true;
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('aria-labelledby', 'ny-banner-title');
    el.innerHTML =
      '<div class="ny-banner__panel">' +
        '<button class="ny-banner__close" type="button" aria-label="Закрыть поздравление">×</button>' +
        '<svg class="ny-banner__star" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.4l-6.1 3.4 1.4-6.8L2.2 9.3l6.9-.8z"/></svg>' +
        '<p class="ny-banner__kicker">BYOK DOCK / НОВЫЙ ГОД</p>' +
        '<h2 class="ny-banner__title" id="ny-banner-title"></h2>' +
        '<p class="ny-banner__subtitle" id="ny-banner-sub"></p>' +
        '<p class="ny-banner__hint">Клик или Esc - закрыть</p>' +
      '</div>';
    doc.body.appendChild(el);
    b.el = el;
    b.closeBtn = el.querySelector('.ny-banner__close');
    b.titleEl = el.querySelector('.ny-banner__title');
    b.subEl = el.querySelector('.ny-banner__subtitle');
    el.addEventListener('click', closeBanner);
    return el;
  }

  function closeBanner() {
    const b = state.banner;
    if (!b.el || !b.isOpen) return;
    b.isOpen = false;
    window.clearTimeout(b.timer);
    window.clearTimeout(b.hideTimer);
    b.el.classList.remove('is-open');
    b.el.setAttribute('aria-hidden', 'true');
    if (b.onKey) doc.removeEventListener('keydown', b.onKey);
    b.onKey = null;
    b.hideTimer = window.setTimeout(() => {
      if (!b.isOpen && b.el) b.el.hidden = true;
    }, 460);
    if (b.lastFocus && typeof b.lastFocus.focus === 'function' && doc.contains(b.lastFocus)) {
      try { b.lastFocus.focus({ preventScroll: true }); } catch (err) { /* noop */ }
    }
    b.lastFocus = null;
  }

  function doBanner(title, subtitle, opts) {
    const b = state.banner;
    const el = createBanner();
    if (!el) return false;
    const o = opts && typeof opts === 'object' ? opts : {};
    const rawDuration = Number(o.duration);
    const duration = clamp(Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 4600, 4000, 5000);
    const nextTitle = String(title == null || title === '' ? 'С Новым годом!' : title).slice(0, 120);
    const nextSubtitle = String(subtitle == null ? 'Пусть ключи остаются у вас, а идеи - при вас.' : subtitle).slice(0, 240);

    b.titleEl.textContent = nextTitle;
    b.subEl.textContent = nextSubtitle;
    b.subEl.hidden = !nextSubtitle;

    window.clearTimeout(b.timer);
    window.clearTimeout(b.hideTimer);
    if (!b.isOpen) {
      b.lastFocus = doc.activeElement && typeof doc.activeElement.focus === 'function' ? doc.activeElement : null;
      el.hidden = false;
      void el.offsetWidth;
      el.classList.add('is-open');
      el.setAttribute('aria-hidden', 'false');
      b.isOpen = true;
      b.onKey = (event) => {
        if (event.key === 'Escape' || event.key === 'Esc') {
          event.preventDefault();
          closeBanner();
        }
      };
      doc.addEventListener('keydown', b.onKey);
      window.setTimeout(() => {
        if (b.isOpen && b.closeBtn) {
          try { b.closeBtn.focus({ preventScroll: true }); } catch (err) { /* noop */ }
        }
      }, 70);
    }
    b.timer = window.setTimeout(closeBanner, duration);
    return true;
  }

  /* ------------------------------------------------------------------------
     События окна
     ------------------------------------------------------------------------ */

  function onVisibility() {
    state.hidden = !!doc.hidden;
    if (state.hidden) {
      stopLoop();
      window.clearTimeout(state.countdownTimer);
      state.countdownTimer = 0;
      window.clearTimeout(state.santaTimer);
      state.santaTimer = 0;
      return;
    }
    if (state.reduce) staticRefresh();
    else startLoop();
    updateCountdown(false);
    scheduleCountdown();
    if (!state.santaTimer) scheduleSanta(rand(12000, 22000));
  }

  function onReduceChange() {
    state.reduce = prefersReduce();
    if (state.reduce) {
      stopLoop();
      state.sparks.length = 0;
      state.burstSnow.length = 0;
      state.flashes.length = 0;
      staticRefresh();
    } else if (!state.hidden) {
      startLoop();
    }
  }

  let resizeRaf = 0;
  function onResize() {
    if (resizeRaf) window.cancelAnimationFrame(resizeRaf);
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = 0;
      resizeCanvas();
    });
  }

  function bindGlobal() {
    if (state.listenersBound) return;
    state.listenersBound = true;
    doc.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('resize', onResize, { passive: true });
    if (reduceQuery) {
      if (typeof reduceQuery.addEventListener === 'function') {
        reduceQuery.addEventListener('change', onReduceChange);
      } else if (typeof reduceQuery.addListener === 'function') {
        reduceQuery.addListener(onReduceChange);
      }
    }
  }

  /* ------------------------------------------------------------------------
     Публичный API
     ------------------------------------------------------------------------ */

  const api = {
    version: '1.0',
    fireworks(x, y, opts) {
      try {
        if (!ensure()) return false;
        return doFireworks(x, y, opts);
      } catch (err) {
        return false;
      }
    },
    snowBurst(x, y, count) {
      try {
        if (!ensure()) return false;
        return doSnowBurst(x, y, count);
      } catch (err) {
        return false;
      }
    },
    santaSleigh(opts) {
      try {
        if (!ensure()) return false;
        return doSantaSleigh(opts);
      } catch (err) {
        return false;
      }
    },
    blizzard(ms) {
      try {
        if (!ensure()) return false;
        return doBlizzard(ms);
      } catch (err) {
        return false;
      }
    },
    treeSparkle() {
      try {
        if (!ensure()) return false;
        return doTreeSparkle();
      } catch (err) {
        return false;
      }
    },
    toast(text, opts) {
      try {
        if (!ensure()) return false;
        return doToast(text, opts);
      } catch (err) {
        return false;
      }
    },
    banner(title, subtitle, opts) {
      try {
        if (!ensure()) return false;
        return doBanner(title, subtitle, opts);
      } catch (err) {
        return false;
      }
    },
    lightsMode(on) {
      try {
        if (!ensure()) return state.lightsOn;
        if (arguments.length === 0) return state.lightsOn;
        return doLightsMode(on);
      } catch (err) {
        return state.lightsOn;
      }
    }
  };

  window.BYOKNewYear = api;

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
