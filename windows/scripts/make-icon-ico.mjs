#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

/**
 * Сборка многоразмерного ICO из windows/assets/icon.png (логотип BYOK Dock).
 *
 * Размеры: 16, 32, 48, 64, 128, 256. Каждый кадр — PNG (поддерживается
 * Windows Vista/7+ и electron-builder). Уменьшение делает sips (macOS),
 * сам ICO собирается стандартной библиотекой Node без зависимостей:
 *   node windows/scripts/make-icon-ico.mjs
 *   node windows/scripts/make-icon-ico.mjs --source path/to/icon.png --out path/to/icon.ico
 */
export const ICO_SIZES = [16, 32, 48, 64, 128, 256];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngSize(buffer) {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Файл не является PNG');
  }
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('В PNG нет первого блока IHDR');
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export function buildIco(frames) {
  if (!Array.isArray(frames) || frames.length === 0 || frames.length > 0xffff) {
    throw new Error('Нужен хотя бы один кадр ICO');
  }
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(frames.length, 4);
  const entries = [];
  let offset = 6 + frames.length * 16;
  for (const frame of frames) {
    const { size, png } = frame;
    if (!Number.isInteger(size) || size < 1 || size > 256) {
      throw new Error(`Недопустимый размер кадра ICO: ${size}`);
    }
    const actual = pngSize(png);
    if (actual.width !== size || actual.height !== size) {
      throw new Error(`Кадр ${size}x${size} содержит PNG ${actual.width}x${actual.height}`);
    }
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size === 256 ? 0 : size, 0);
    entry.writeUInt8(size === 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2); // palette colors
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }
  return Buffer.concat([header, ...entries, ...frames.map((frame) => frame.png)]);
}

function renderSize(source, size, dir) {
  const out = path.join(dir, `icon-${size}.png`);
  execFileSync('sips', ['-z', String(size), String(size), source, '--out', out], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const png = fs.readFileSync(out);
  const actual = pngSize(png);
  if (actual.width !== size || actual.height !== size) {
    throw new Error(`sips вернул ${actual.width}x${actual.height} вместо ${size}x${size}`);
  }
  return { size, png };
}

function parseArgs(argv) {
  const args = { source: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--source' && argv[i + 1]) args.source = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') args.help = true;
    else throw new Error(`Неизвестный аргумент: ${argv[i]}`);
  }
  return args;
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const windowsDir = path.resolve(here, '..');
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node windows/scripts/make-icon-ico.mjs [--source icon.png] [--out icon.ico]');
    return;
  }
  const source = path.resolve(args.source || path.join(windowsDir, 'assets', 'icon.png'));
  const out = path.resolve(args.out || path.join(windowsDir, 'assets', 'icon.ico'));
  if (!fs.existsSync(source)) throw new Error(`Не найден исходник: ${source}`);
  const sourceSize = pngSize(fs.readFileSync(source));
  if (sourceSize.width !== sourceSize.height || sourceSize.width < ICO_SIZES[ICO_SIZES.length - 1]) {
    throw new Error(`Исходник должен быть квадратным PNG не меньше 256x256, получено ${sourceSize.width}x${sourceSize.height}`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'byok-ico-'));
  try {
    const frames = ICO_SIZES.map((size) => renderSize(source, size, tmp));
    const ico = buildIco(frames);
    fs.writeFileSync(out, ico);
    console.log(`ICO готов: ${out} (${ico.length} байт, размеры: ${ICO_SIZES.join(', ')})`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
