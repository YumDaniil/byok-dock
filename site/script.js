/* BYOK Dock - главный сайт. Без внешних библиотек. */
(() => {
  'use strict';

  const root = document.documentElement;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const finePointer = window.matchMedia('(pointer: fine)');
  const $ = (sel, scope = document) => scope.querySelector(sel);
  const $$ = (sel, scope = document) => Array.from(scope.querySelectorAll(sel));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /* ------------------------------------------------------------------------
     Preloader
     ------------------------------------------------------------------------ */
  (function initPreloader() {
    const preloader = $('#preloader');
    const bar = $('#preloaderBar');
    const percent = $('#preloaderPercent');
    if (!preloader) return;
    document.body.classList.add('preloading');
    let finished = false;
    let progress = 0;
    const started = performance.now();
    const duration = reduceMotion.matches ? 120 : 900;

    const finish = () => {
      if (finished) return;
      finished = true;
      if (bar) bar.style.width = '100%';
      if (percent) percent.textContent = '100%';
      preloader.classList.add('is-done');
      document.body.classList.remove('preloading');
      window.setTimeout(() => { preloader.hidden = true; }, 650);
    };

    const tick = (now) => {
      if (finished) return;
      const t = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - t, 2.2);
      progress = Math.round(eased * 100);
      if (bar) bar.style.width = `${progress}%`;
      if (percent) percent.textContent = `${progress}%`;
      if (t < 1) requestAnimationFrame(tick);
    };

    requestAnimationFrame(tick);
    window.setTimeout(finish, duration + 260);
    // Страховка на случай, если загрузка/анимация где-то задержится.
    window.setTimeout(finish, 4200);
    window.addEventListener('load', () => {
      window.setTimeout(finish, reduceMotion.matches ? 60 : 120);
    }, { once: true });
  })();

  /* ------------------------------------------------------------------------
     Custom cursor
     ------------------------------------------------------------------------ */
  (function initCursor() {
    if (!finePointer.matches || reduceMotion.matches) return;
    const dot = $('#cursor');
    const ring = $('#cursorRing');
    const aura = $('#cursorAura');
    if (!dot || !ring) return;
    root.classList.add('has-cursor');
    let x = window.innerWidth / 2;
    let y = window.innerHeight / 2;
    let rx = x;
    let ry = y;
    let ax = x;
    let ay = y;
    let visible = false;

    const onMove = (event) => {
      x = event.clientX;
      y = event.clientY;
      if (!visible) {
        visible = true;
        dot.classList.add('is-active');
        ring.classList.add('is-active');
        if (aura) aura.classList.add('is-active');
      }
      dot.style.left = `${x}px`;
      dot.style.top = `${y}px`;
      if (aura) {
        aura.style.left = `${x}px`;
        aura.style.top = `${y}px`;
      }
      const target = event.target instanceof Element ? event.target.closest('a, button, summary, [data-tilt], input, textarea') : null;
      ring.classList.toggle('is-hover', Boolean(target));
      if (aura) aura.classList.toggle('is-hover', Boolean(target));
    };
    const onDown = () => ring.classList.add('is-down');
    const onUp = () => ring.classList.remove('is-down');
    const onLeave = () => {
      visible = false;
      dot.classList.remove('is-active');
      ring.classList.remove('is-active');
      if (aura) aura.classList.remove('is-active');
    };
    const loop = () => {
      rx += (x - rx) * 0.16;
      ry += (y - ry) * 0.16;
      ax += (x - ax) * 0.045;
      ay += (y - ay) * 0.045;
      if (visible) {
        ring.style.left = `${rx}px`;
        ring.style.top = `${ry}px`;
        if (aura) {
          aura.style.transform = `translate3d(${ax.toFixed(1)}px, ${ay.toFixed(1)}px, 0) translate(-50%, -50%)`;
        }
      }
      requestAnimationFrame(loop);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', onDown, { passive: true });
    window.addEventListener('pointerup', onUp, { passive: true });
    document.addEventListener('mouseleave', onLeave);
    requestAnimationFrame(loop);
  })();

  /* ------------------------------------------------------------------------
     Header, scroll progress, mobile menu, active nav
     ------------------------------------------------------------------------ */
  (function initHeader() {
    const header = $('#siteHeader');
    const bar = $('#scrollBar');
    const toggle = $('#menuToggle');
    const menu = $('#mobileMenu');
    let ticking = false;

    const update = () => {
      ticking = false;
      const y = window.scrollY || 0;
      if (header) header.classList.toggle('is-scrolled', y > 18);
      if (bar) {
        const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
        bar.style.width = `${Math.min(100, Math.max(0, (y / max) * 100))}%`;
      }
    };
    const requestUpdate = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    };
    window.addEventListener('scroll', requestUpdate, { passive: true });
    window.addEventListener('resize', requestUpdate, { passive: true });
    update();

    if (toggle && menu) {
      const setMenu = (open) => {
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-label', open ? 'Закрыть меню' : 'Открыть меню');
        menu.classList.toggle('is-open', open);
        menu.setAttribute('aria-hidden', String(!open));
        document.body.classList.toggle('menu-open', open);
        if (open) {
          const first = menu.querySelector('a');
          if (first) first.focus({ preventScroll: true });
        }
      };
      toggle.addEventListener('click', () => {
        setMenu(toggle.getAttribute('aria-expanded') !== 'true');
      });
      $$('a', menu).forEach((link) => link.addEventListener('click', () => setMenu(false)));
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
          setMenu(false);
          toggle.focus();
        }
      });
      window.addEventListener('resize', () => {
        if (window.innerWidth > 960 && toggle.getAttribute('aria-expanded') === 'true') setMenu(false);
      });
    }

    const navLinks = $$('.nav a[data-nav]');
    const sections = navLinks.map((link) => document.getElementById(link.dataset.nav)).filter(Boolean);
    if (navLinks.length && sections.length && 'IntersectionObserver' in window) {
      const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const id = entry.target.id;
          navLinks.forEach((link) => link.classList.toggle('is-active', link.dataset.nav === id));
        });
      }, { rootMargin: '-38% 0px -55% 0px', threshold: 0 });
      sections.forEach((section) => observer.observe(section));
    }
  })();

  /* ------------------------------------------------------------------------
     Reveal on scroll
     ------------------------------------------------------------------------ */
  (function initReveal() {
    const items = $$('[data-reveal]');
    if (!items.length) return;
    if (!('IntersectionObserver' in window) || reduceMotion.matches) {
      items.forEach((el) => el.classList.add('is-visible'));
      return;
    }
    const observer = new IntersectionObserver((entries, obs) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-visible');
        obs.unobserve(entry.target);
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.12 });
    items.forEach((el) => observer.observe(el));
  })();

  /* ------------------------------------------------------------------------
     Counters
     ------------------------------------------------------------------------ */
  (function initCounters() {
    const counters = $$('[data-count]');
    if (!counters.length) return;
    const render = (el, value) => {
      const target = Number(el.dataset.count) || 0;
      el.textContent = String(Math.max(0, Math.round(value)));
      if (value >= target) el.dataset.countDone = '1';
    };
    const animate = (el) => {
      const target = Number(el.dataset.count) || 0;
      if (reduceMotion.matches || !target) {
        el.textContent = String(target);
        return;
      }
      const start = performance.now();
      const duration = 1300;
      const step = (now) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - t, 3);
        render(el, target * eased);
        if (t < 1) requestAnimationFrame(step);
        else el.textContent = String(target);
      };
      requestAnimationFrame(step);
    };
    if (!('IntersectionObserver' in window)) {
      counters.forEach(animate);
      return;
    }
    const observer = new IntersectionObserver((entries, obs) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        animate(entry.target);
        obs.unobserve(entry.target);
      });
    }, { threshold: 0.55 });
    counters.forEach((el) => observer.observe(el));
  })();

  /* ------------------------------------------------------------------------
     Tilt + spotlight + magnetic buttons
     ------------------------------------------------------------------------ */
  (function initTilt() {
    if (!finePointer.matches || reduceMotion.matches) return;
    [...$$('[data-tilt]'), ...$$('.contact-card')].forEach((el) => {
      const max = Number(el.dataset.tiltMax) || 6;
      let frame = 0;
      const reset = () => {
        cancelAnimationFrame(frame);
        el.classList.remove('is-tilting');
        el.style.setProperty('--rx', '0deg');
        el.style.setProperty('--ry', '0deg');
      };
      el.addEventListener('pointermove', (event) => {
        if (event.pointerType === 'touch') return;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          const rect = el.getBoundingClientRect();
          const px = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
          const py = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
          el.classList.add('is-tilting');
          el.style.setProperty('--rx', `${((0.5 - py) * max).toFixed(2)}deg`);
          el.style.setProperty('--ry', `${((px - 0.5) * max).toFixed(2)}deg`);
          el.style.setProperty('--mx', `${(px * 100).toFixed(1)}%`);
          el.style.setProperty('--my', `${(py * 100).toFixed(1)}%`);
        });
      });
      el.addEventListener('pointerleave', reset);
    });

    const magneticEls = new Set([...$$('.magnetic'), ...$$('.platform-btn'), ...$$('.download-cta .btn')]);
    magneticEls.forEach((el) => {
      el.addEventListener('pointermove', (event) => {
        const rect = el.getBoundingClientRect();
        const dx = (event.clientX - (rect.left + rect.width / 2)) / rect.width;
        const dy = (event.clientY - (rect.top + rect.height / 2)) / rect.height;
        el.style.translate = `${(dx * 6).toFixed(1)}px ${(dy * 4).toFixed(1)}px`;
      });
      el.addEventListener('pointerleave', () => { el.style.translate = '0px 0px'; });
    });
  })();

  /* ------------------------------------------------------------------------
     Hero parallax (pointer) + click sparks + scroll glow
     ------------------------------------------------------------------------ */
  (function initHeroParallax() {
    if (reduceMotion.matches || !finePointer.matches) return;
    const hero = $('.hero');
    if (!hero) return;
    let tx = 0;
    let ty = 0;
    let cx = 0;
    let cy = 0;
    let frame = 0;
    const apply = () => {
      frame = 0;
      cx += (tx - cx) * 0.12;
      cy += (ty - cy) * 0.12;
      hero.style.setProperty('--hx', cx.toFixed(4));
      hero.style.setProperty('--hy', cy.toFixed(4));
      if (Math.abs(tx - cx) > 0.001 || Math.abs(ty - cy) > 0.001) frame = requestAnimationFrame(apply);
    };
    const kick = () => { if (!frame) frame = requestAnimationFrame(apply); };
    hero.addEventListener('pointermove', (event) => {
      const rect = hero.getBoundingClientRect();
      tx = Math.max(-0.5, Math.min(0.5, (event.clientX - rect.left) / rect.width - 0.5));
      ty = Math.max(-0.5, Math.min(0.5, (event.clientY - rect.top) / rect.height - 0.5));
      kick();
    }, { passive: true });
    hero.addEventListener('pointerleave', () => { tx = 0; ty = 0; kick(); }, { passive: true });
  })();

  (function initClickSparks() {
    const layer = $('#sparkLayer');
    if (!layer || reduceMotion.matches) return;
    const palette = ['#d7ff73', '#f2f5ec', '#9ec5ff', '#d7ff73'];
    const spawn = (event) => {
      const target = event.target instanceof Element ? event.target.closest('a.btn, button, .platform-card, .contact-card, .bento-card') : null;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const x = event.clientX || rect.left + rect.width / 2;
      const y = event.clientY || rect.top + rect.height / 2;
      const count = target.matches('.bento-card, .platform-card') ? 8 : 12;
      for (let i = 0; i < count; i += 1) {
        const spark = document.createElement('span');
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.7;
        const dist = 24 + Math.random() * 46;
        spark.className = 'spark';
        spark.style.left = `${x}px`;
        spark.style.top = `${y}px`;
        spark.style.background = palette[Math.floor(Math.random() * palette.length)];
        spark.style.setProperty('--dx', `${Math.cos(angle) * dist}px`);
        spark.style.setProperty('--dy', `${Math.sin(angle) * dist}px`);
        spark.style.setProperty('--s', `${(0.55 + Math.random() * 0.7).toFixed(2)}`);
        layer.appendChild(spark);
        window.setTimeout(() => spark.remove(), 760);
      }
      target.classList.add('is-pinged');
      window.setTimeout(() => target.classList.remove('is-pinged'), 520);
    };
    document.addEventListener('pointerdown', spawn, { passive: true });
  })();

  (function initScrollGlow() {
    if (reduceMotion.matches) return;
    const glow = $('.scroll-glow');
    if (!glow) return;
    let ticking = false;
    const update = () => {
      ticking = false;
      const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const p = Math.min(1, Math.max(0, (window.scrollY || 0) / max));
      root.style.setProperty('--scroll-p', p.toFixed(4));
      glow.style.transform = `translate3d(0, ${(p * 70).toFixed(1)}vh, 0)`;
    };
    window.addEventListener('scroll', () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    }, { passive: true });
    update();
  })();

  /* ------------------------------------------------------------------------
     Copy endpoint
     ------------------------------------------------------------------------ */
  (function initCopy() {
    $$('[data-copy]').forEach((button) => {
      const tip = $('.copy-tip', button);
      let timer = 0;
      const show = (label) => {
        button.classList.add('is-copied');
        if (tip) tip.textContent = label;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          button.classList.remove('is-copied');
          if (tip) tip.textContent = 'Скопировать';
        }, 1900);
      };
      button.addEventListener('click', async () => {
        const value = button.dataset.copy || '';
        try {
          if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(value);
          } else {
            const area = document.createElement('textarea');
            area.value = value;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            const ok = document.execCommand('copy');
            area.remove();
            if (!ok) throw new Error('copy failed');
          }
          show('Скопировано');
        } catch {
          show('Скопируйте вручную');
        }
      });
    });
  })();

  /* ------------------------------------------------------------------------
     Terminal demo (stops after the last line)
     ------------------------------------------------------------------------ */
  (function initTerminal() {
    const terminal = $('#terminalBody');
    if (!terminal) return;
    const lineEls = $$('[data-term-line]', terminal);
    if (!lineEls.length) return;
    const lines = lineEls.map((el) => ({ el, text: el.textContent, isCmd: el.classList.contains('term-line--cmd') }));
    const replay = $('#termReplay');
    if (reduceMotion.matches) {
      if (replay) replay.hidden = true;
      return;
    }

    lineEls.forEach((el) => { el.textContent = ''; });
    let started = false;
    let running = false;
    let seq = 0;

    const run = async (token) => {
      for (const line of lines) {
        if (token !== seq) return;
        if (!line.isCmd) await wait(240);
        const perChar = line.isCmd ? 26 : 9;
        for (let i = 1; i <= line.text.length; i += 1) {
          if (token !== seq) return;
          line.el.textContent = line.text.slice(0, i);
          await wait(perChar);
        }
        await wait(line.isCmd ? 340 : 180);
      }
    };

    const start = (force = false) => {
      if (!force && started) return;
      if (running) return;
      started = true;
      running = true;
      seq += 1;
      const token = seq;
      lineEls.forEach((el) => { el.textContent = ''; });
      if (replay) replay.disabled = true;
      run(token).catch(() => {
        if (token !== seq) return;
        // В случае сбоя просто показываем финальный текст.
        lineEls.forEach((el, i) => { el.textContent = lines[i].text; });
      }).finally(() => {
        if (token !== seq) return;
        running = false;
        if (replay) replay.disabled = false;
      });
    };

    if (replay) replay.addEventListener('click', () => start(true));

    if (!('IntersectionObserver' in window)) {
      start();
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        start();
        observer.disconnect();
      });
    }, { threshold: 0.25 });
    observer.observe(terminal);
  })();

  /* ------------------------------------------------------------------------
     Hero rotator + section dots
     ------------------------------------------------------------------------ */
  (function initRotator() {
    const word = $('#rotatorWord');
    if (!word || reduceMotion.matches) return;
    const words = ['Hermes Agent', 'OpenCode', 'Cline', 'Continue', 'Goose', 'LibreChat', 'Jan', 'Cherry Studio'];
    let index = 0;
    window.setInterval(() => {
      index = (index + 1) % words.length;
      word.classList.add('is-switching');
      window.setTimeout(() => {
        word.textContent = words[index];
        word.classList.remove('is-switching');
      }, 220);
    }, 2400);
  })();

  (function initSectionDots() {
    const dots = $$('.section-dots a[data-dot]');
    if (!dots.length) return;
    dots.forEach((dot) => {
      dot.addEventListener('click', (event) => {
        const id = dot.dataset.dot;
        const target = id ? document.getElementById(id) : null;
        if (!target) return;
        event.preventDefault();
        target.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'start' });
        if (history.replaceState) history.replaceState(null, '', `#${id}`);
      });
    });
    if (!('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const id = entry.target.id;
        dots.forEach((dot) => dot.classList.toggle('is-active', dot.dataset.dot === id));
      });
    }, { rootMargin: '-38% 0px -55% 0px', threshold: 0 });
    dots.forEach((dot) => {
      const section = dot.dataset.dot ? document.getElementById(dot.dataset.dot) : null;
      if (section) observer.observe(section);
    });
  })();

  /* ------------------------------------------------------------------------
     Hero particle field
     ------------------------------------------------------------------------ */
  (function initParticles() {
    const canvas = $('#heroCanvas');
    if (!canvas || reduceMotion.matches) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const hero = canvas.closest('.hero');
    let width = 0;
    let height = 0;
    let dpr = 1;
    let particles = [];
    let raf = 0;
    let running = true;
    const pointer = { x: -9999, y: -9999 };
    const palette = [
      [215, 255, 115],
      [236, 244, 229],
      [134, 180, 255],
      [236, 244, 229],
    ];

    const makeParticle = () => ({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.18,
      vy: (Math.random() - 0.5) * 0.18,
      r: Math.random() * 1.4 + 0.5,
      a: Math.random() * 0.45 + 0.14,
      c: palette[Math.floor(Math.random() * palette.length)],
    });

    const resize = () => {
      const rect = hero ? hero.getBoundingClientRect() : { width: window.innerWidth, height: window.innerHeight };
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.min(96, Math.max(30, Math.floor(width / 19)));
      particles = Array.from({ length: count }, makeParticle);
    };

    const draw = () => {
      if (!running) return;
      ctx.clearRect(0, 0, width, height);
      for (let i = 0; i < particles.length; i += 1) {
        const p = particles[i];
        p.x += p.vx;
        p.y += p.vy;
        if (p.x < -10) p.x = width + 10;
        if (p.x > width + 10) p.x = -10;
        if (p.y < -10) p.y = height + 10;
        if (p.y > height + 10) p.y = -10;
        if (pointer.x > -9000) {
          const dx = p.x - pointer.x;
          const dy = p.y - pointer.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < 15000 && d2 > 1) {
            const force = (1 - d2 / 15000) * 0.025;
            p.x += (dx / Math.sqrt(d2)) * force * 12;
            p.y += (dy / Math.sqrt(d2)) * force * 12;
          }
        }
        ctx.beginPath();
        ctx.fillStyle = `rgba(${p.c[0]}, ${p.c[1]}, ${p.c[2]}, ${p.a})`;
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();

        for (let j = i + 1; j < particles.length; j += 1) {
          const q = particles[j];
          const dx = p.x - q.x;
          const dy = p.y - q.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < 12500) {
            const alpha = (1 - d2 / 12500) * 0.12;
            ctx.beginPath();
            ctx.strokeStyle = `rgba(215, 255, 115, ${alpha.toFixed(3)})`;
            ctx.lineWidth = 0.7;
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(q.x, q.y);
            ctx.stroke();
          }
        }
        if (pointer.x > -9000) {
          const dx = p.x - pointer.x;
          const dy = p.y - pointer.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < 19000) {
            ctx.beginPath();
            ctx.strokeStyle = `rgba(215, 255, 115, ${((1 - d2 / 19000) * 0.22).toFixed(3)})`;
            ctx.lineWidth = 0.7;
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(pointer.x, pointer.y);
            ctx.stroke();
          }
        }
      }
      raf = requestAnimationFrame(draw);
    };

    const onPointerMove = (event) => {
      const rect = canvas.getBoundingClientRect();
      pointer.x = event.clientX - rect.left;
      pointer.y = event.clientY - rect.top;
    };
    const onPointerLeave = () => { pointer.x = -9999; pointer.y = -9999; };

    resize();
    draw();
    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(resize, 160);
    }, { passive: true });
    hero?.addEventListener('pointermove', onPointerMove, { passive: true });
    hero?.addEventListener('pointerleave', onPointerLeave, { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        running = false;
        cancelAnimationFrame(raf);
      } else if (!running) {
        running = true;
        raf = requestAnimationFrame(draw);
      }
    });
  })();

  /* ------------------------------------------------------------------------
     FAQ accordion + year
     ------------------------------------------------------------------------ */
  (function initFaq() {
    const items = $$('.faq-list details');
    items.forEach((item) => {
      item.addEventListener('toggle', () => {
        if (!item.open) return;
        items.forEach((other) => { if (other !== item) other.open = false; });
      });
    });
    const year = $('#year');
    if (year) year.textContent = String(new Date().getFullYear());
  })();
})();
