#!/usr/bin/env node
// Независимая проверка единого логотипа BYOK Dock: сайт, веб-UI, macOS, Windows/Linux.
// Только stdlib, Node ESM. Ничего не меняет; exit 1 при расхождениях.
// Запуск: node scripts/check-brand-icons.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rel = (p) => path.join(root, p);

const passed = [];
const skipped = [];
const errors = [];

function pass(name) {
  passed.push(name);
}
function skip(name, reason) {
  skipped.push(`${name} — ${reason}`);
}
function fail(name, detail) {
  errors.push(`${name} — ${detail}`);
}

function readText(relPath) {
  return fs.readFileSync(rel(relPath), 'utf8');
}
function readBuf(relPath) {
  return fs.readFileSync(rel(relPath));
}

// --- Мини-разбор SVG: атрибуты тегов в нижнем регистре, без привязки к порядку/кавычкам ---
function svgTags(svg, tag) {
  const out = [];
  const re = new RegExp(`<${tag}\\b([^>]*)>`, 'gi');
  for (const m of svg.matchAll(re)) {
    const attrs = {};
    const are = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    for (const a of m[1].matchAll(are)) {
      attrs[a[1].toLowerCase()] = (a[2] ?? a[3]).trim();
    }
    out.push(attrs);
  }
  return out;
}
const eq = (a, b) => String(a ?? '').trim().toLowerCase() === String(b).toLowerCase();

// Эталон логотипа из site/favicon.svg.
function checkSvgLogo(svg, label) {
  const problems = [];
  const need = (cond, msg) => {
    if (!cond) problems.push(msg);
  };

  const rects = svgTags(svg, 'rect');
  need(
    rects.some((r) => eq(r.width, '64') && eq(r.height, '64') && eq(r.rx, '16') && eq(r.fill, '#07090a')),
    'нет rect 64x64 rx=16 fill=#07090a'
  );
  need(
    rects.some(
      (r) =>
        eq(r.x, '7') &&
        eq(r.y, '7') &&
        eq(r.width, '50') &&
        eq(r.height, '50') &&
        eq(r.rx, '14') &&
        eq(r.fill, '#d7ff73')
    ),
    'нет rect x=7 y=7 50x50 rx=14 fill=#d7ff73'
  );

  const paths = svgTags(svg, 'path');
  need(
    paths.some(
      (p) =>
        p.d === 'M19 39V28M32 39V18M45 39V30' &&
        eq(p.stroke, '#0b0e08') &&
        eq(p['stroke-width'], '4.4') &&
        eq(p['stroke-linecap'], 'round')
    ),
    "нет path d='M19 39V28M32 39V18M45 39V30' stroke=#0b0e08 stroke-width=4.4 linecap=round"
  );

  const circles = svgTags(svg, 'circle');
  need(
    circles.some((c) => eq(c.cx, '32') && eq(c.cy, '46') && eq(c.r, '3.6') && eq(c.fill, '#0b0e08')),
    "нет circle cx=32 cy=46 r=3.6 fill=#0b0e08"
  );

  for (const color of ['#07090a', '#d7ff73', '#0b0e08']) {
    need(svg.toLowerCase().includes(color), `нет цвета ${color}`);
  }

  return problems;
}

// 1. site/favicon.svg — эталон.
try {
  const svg = readText('site/favicon.svg');
  const problems = checkSvgLogo(svg, 'site/favicon.svg');
  if (problems.length) fail('site/favicon.svg', problems.join('; '));
  else pass('site/favicon.svg — эталонные цвета и геометрия');
} catch (err) {
  fail('site/favicon.svg', `не читается: ${err.message}`);
}

// 2. public/index.html — favicon (data URI) и inline SVG .brand-mark.
try {
  const html = readText('public/index.html');
  const problems = [];

  const link = html.match(/<link\b[^>]*\brel=["']icon["'][^>]*>/i)?.[0];
  if (!link) {
    problems.push('нет <link rel="icon">');
  } else {
    // Кавычки внутри data URI (одинарные в SVG) не должны обрывать значение href.
    const hrefAttr = link.match(/\bhref=(?:"([^"]*)"|'([^']*)')/i);
    const href = hrefAttr ? (hrefAttr[1] ?? hrefAttr[2]) : undefined;
    if (!href) {
      problems.push('у <link rel="icon"> нет href');
    } else if (!href.startsWith('data:image/svg+xml')) {
      problems.push('favicon не является data:image/svg+xml');
    } else {
      const comma = href.indexOf(',');
      let svg = href.slice(comma + 1);
      try {
        svg = decodeURIComponent(svg);
      } catch (err) {
        problems.push(`favicon data URI не декодируется: ${err.message}`);
      }
      for (const p of checkSvgLogo(svg, 'favicon')) problems.push(`favicon: ${p}`);
    }
  }

  const mark = html.match(
    /<span\b[^>]*\bclass=["'][^"']*\bbrand-mark\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i
  )?.[1];
  if (!mark) {
    problems.push('нет .brand-mark');
  } else {
    for (const p of checkSvgLogo(mark, '.brand-mark')) problems.push(`.brand-mark: ${p}`);
  }

  if (problems.length) fail('public/index.html', problems.join('; '));
  else pass('public/index.html — favicon и .brand-mark совпадают с эталоном');
} catch (err) {
  fail('public/index.html', `не читается: ${err.message}`);
}

// 3. public/ui.css — .brand-mark без подложки и рамки (где-то есть правило с обоими свойствами).
try {
  const css = readText('public/ui.css');
  let found = false;
  const re = /(?:^|[^\w-])\.brand-mark\s*\{([^}]*)\}/g;
  for (const m of css.matchAll(re)) {
    const decl = {};
    for (const part of m[1].split(';')) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      decl[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim().toLowerCase();
    }
    if (decl.background === 'transparent' && /^0(?:px)?$/.test(decl.border ?? '')) {
      found = true;
      break;
    }
  }
  if (found) pass('public/ui.css — правило .brand-mark с background: transparent и border: 0');
  else fail('public/ui.css', 'нет правила .brand-mark одновременно с background: transparent и border: 0');
} catch (err) {
  fail('public/ui.css', `не читается: ${err.message}`);
}

// 4. macos/Resources/AppIcon.icns — сигнатура icns и не пуст.
try {
  const buf = readBuf('macos/Resources/AppIcon.icns');
  if (buf.length === 0) fail('macos/Resources/AppIcon.icns', 'файл пуст');
  else if (buf.length < 4 || buf.toString('latin1', 0, 4) !== 'icns')
    fail('macos/Resources/AppIcon.icns', `неверная сигнатура: ${JSON.stringify(buf.toString('latin1', 0, 4))}`);
  else pass(`macos/Resources/AppIcon.icns — сигнатура icns, ${buf.length} байт`);
} catch (err) {
  fail('macos/Resources/AppIcon.icns', `не читается: ${err.message}`);
}

// 5. scripts/make-macos-icon.swift — цвета сайта и отсутствие старого янтарного ключа.
try {
  const src = readText('scripts/make-macos-icon.swift');
  // Комментарии не считаем кодом: в шапке может быть пояснение «без янтарного ключа».
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const colorRe = (r, g, b) =>
    new RegExp(
      `\\b${r}(?:\\.0+)?\\s*\\/\\s*255(?:\\.0+)?\\b[^\\n]*?\\b${g}(?:\\.0+)?\\s*\\/\\s*255(?:\\.0+)?\\b[^\\n]*?\\b${b}(?:\\.0+)?\\s*\\/\\s*255(?:\\.0+)?\\b`
    );
  const problems = [];
  for (const [r, g, b] of [
    [7, 9, 10],
    [215, 255, 115],
    [11, 14, 8],
  ]) {
    if (!colorRe(r, g, b).test(code)) problems.push(`нет цвета ${r}/255, ${g}/255, ${b}/255`);
  }
  for (const [token, re] of [
    ['amber', /amber/i],
    ['янтар', /янтар/i],
    ['ringPath', /ringPath/i],
  ]) {
    if (re.test(code)) problems.push(`осталось упоминание «${token}»`);
  }
  if (problems.length) fail('scripts/make-macos-icon.swift', problems.join('; '));
  else pass('scripts/make-macos-icon.swift — цвета сайта, старого ключа нет');
} catch (err) {
  fail('scripts/make-macos-icon.swift', `не читается: ${err.message}`);
}

// 6. windows/assets/icon.png — PNG 512x512 по IHDR.
try {
  const buf = readBuf('windows/assets/icon.png');
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24) fail('windows/assets/icon.png', `слишком короткий файл (${buf.length} байт)`);
  else if (!buf.subarray(0, 8).equals(sig)) fail('windows/assets/icon.png', 'неверная PNG-сигнатура');
  else if (buf.toString('latin1', 12, 16) !== 'IHDR')
    fail('windows/assets/icon.png', 'сразу после сигнатуры нет IHDR');
  else {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width !== 512 || height !== 512)
      fail('windows/assets/icon.png', `ожидалось 512x512, получено ${width}x${height}`);
    else pass('windows/assets/icon.png — PNG 512x512');
  }
} catch (err) {
  fail('windows/assets/icon.png', `не читается: ${err.message}`);
}

// 7. windows/assets/icon.ico — если уже появился, проверить ICO (иначе мягко пропустить).
try {
  const icoPath = rel('windows/assets/icon.ico');
  if (!fs.existsSync(icoPath)) {
    skip('windows/assets/icon.ico', 'файла пока нет, проверка ICO пропущена');
  } else {
    const buf = fs.readFileSync(icoPath);
    const problems = [];
    if (buf.length < 6) {
      problems.push(`слишком короткий файл (${buf.length} байт)`);
    } else {
      const reserved = buf.readUInt16LE(0);
      const type = buf.readUInt16LE(2);
      const count = buf.readUInt16LE(4);
      if (reserved !== 0) problems.push(`reserved=${reserved}, ожидалось 0`);
      if (type !== 1) problems.push(`type=${type}, ожидалось 1 (ICO)`);
      if (count < 4) problems.push(`записей ${count}, ожидалось не меньше 4`);
      if (buf.length < 6 + count * 16)
        problems.push(`файл короче таблицы из ${count} записей`);

      const sizes = new Set();
      for (let i = 0; i < count && 6 + i * 16 + 16 <= buf.length; i++) {
        const w = buf[6 + i * 16];
        sizes.add(w === 0 ? 256 : w);
      }
      for (const size of [16, 32, 48, 64, 128, 256]) {
        if (!sizes.has(size)) problems.push(`нет записи ${size}x${size}`);
      }
    }
    if (problems.length) fail('windows/assets/icon.ico', problems.join('; '));
    else pass(`windows/assets/icon.ico — ICO, записей ${buf.readUInt16LE(4)}, размеры 16/32/48/64/128/256`);
  }
} catch (err) {
  fail('windows/assets/icon.ico', `не читается: ${err.message}`);
}

// 8. windows/package.json — win.icon на .ico или .png, linux.icon на .png.
try {
  const pkg = JSON.parse(readText('windows/package.json'));
  const problems = [];
  const winIcon = pkg?.build?.win?.icon;
  const linuxIcon = pkg?.build?.linux?.icon;
  if (typeof winIcon !== 'string' || !/\.(ico|png)$/i.test(winIcon))
    problems.push(`build.win.icon=${JSON.stringify(winIcon)}, ожидался путь на .ico или .png`);
  if (typeof linuxIcon !== 'string' || !/\.png$/i.test(linuxIcon))
    problems.push(`build.linux.icon=${JSON.stringify(linuxIcon)}, ожидался путь на .png`);
  if (problems.length) fail('windows/package.json', problems.join('; '));
  else pass(`windows/package.json — win.icon=${winIcon}, linux.icon=${linuxIcon}`);
} catch (err) {
  fail('windows/package.json', `не читается: ${err.message}`);
}

// --- Отчёт ---
console.log('BYOK Dock: проверка единого логотипа');
for (const line of passed) console.log(`  OK   ${line}`);
for (const line of skipped) console.log(`  SKIP ${line}`);
if (errors.length) {
  console.log(`\nОшибки (${errors.length}):`);
  for (const line of errors) console.log(`  FAIL ${line}`);
  console.log(`\nИтог: пройдено ${passed.length}, пропущено ${skipped.length}, ошибок ${errors.length}.`);
  process.exit(1);
}
console.log(`\nИтог: пройдено ${passed.length}, пропущено ${skipped.length}, ошибок 0.`);
process.exit(0);
