import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { findIconPath, iconCandidates } from '../src/app-icon.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const windowsDir = path.resolve(here, '..');
const assetsDir = path.join(windowsDir, 'assets');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_SIZES = [16, 32, 48, 64, 128, 256];

let crcTable = null;

function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function validatePng(buffer, label) {
  assert.ok(buffer.length > 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE), `${label}: сигнатура PNG`);
  let pos = 8;
  let ihdr = null;
  let sawIend = false;
  const idat = [];
  while (pos + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;
    assert.ok(dataEnd + 4 <= buffer.length, `${label}: блок ${type} не выходит за файл`);
    const data = buffer.subarray(dataStart, dataEnd);
    assert.equal(buffer.readUInt32BE(dataEnd), crc32(buffer.subarray(pos + 4, dataEnd)), `${label}: CRC блока ${type}`);
    if (type === 'IHDR') {
      assert.equal(length, 13, `${label}: длина IHDR`);
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    pos = dataEnd + 4;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }
  assert.ok(ihdr, `${label}: нет IHDR`);
  assert.ok(sawIend, `${label}: нет IEND`);
  assert.equal(pos, buffer.length, `${label}: лишние байты после IEND`);
  assert.equal(ihdr.compression, 0);
  assert.equal(ihdr.filter, 0);
  assert.equal(ihdr.interlace, 0);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ihdr.colorType];
  assert.ok(channels, `${label}: неизвестный colorType ${ihdr.colorType}`);
  const idatData = Buffer.concat(idat);
  assert.ok(idatData.length > 0, `${label}: нет IDAT`);
  const raw = zlib.inflateSync(idatData);
  const bytesPerPixel = Math.ceil((channels * ihdr.bitDepth) / 8);
  assert.equal(
    raw.length,
    ihdr.height * (1 + ihdr.width * bytesPerPixel),
    `${label}: распакованные строки PNG`,
  );
  return ihdr;
}

test('icon.png: логотип 512x512 RGBA, корректный PNG', () => {
  const file = path.join(assetsDir, 'icon.png');
  assert.ok(fs.existsSync(file), 'windows/assets/icon.png на месте');
  const buffer = fs.readFileSync(file);
  const info = validatePng(buffer, 'icon.png');
  assert.equal(info.width, 512);
  assert.equal(info.height, 512);
  assert.equal(info.bitDepth, 8);
  assert.equal(info.colorType, 6, 'RGBA');
  assert.equal(buffer.length, 25160, 'icon.png — перерисованный логотип, не старый файл');
});

test('icon.ico: 6 PNG-кадров 16…256, заголовок и 256x256 разбираются', () => {
  const file = path.join(assetsDir, 'icon.ico');
  assert.ok(fs.existsSync(file), 'windows/assets/icon.ico на месте');
  const ico = fs.readFileSync(file);
  assert.ok(ico.length > 1024);
  assert.equal(ico.readUInt16LE(0), 0, 'ICONDIR.reserved');
  assert.equal(ico.readUInt16LE(2), 1, 'ICONDIR.type = icon');
  const count = ico.readUInt16LE(4);
  assert.equal(count, ICO_SIZES.length, 'число кадров ICO');
  const sizes = [];
  const frames = new Map();
  let expectedOffset = 6 + count * 16;
  for (let i = 0; i < count; i += 1) {
    const base = 6 + i * 16;
    const width = ico[base] === 0 ? 256 : ico[base];
    const height = ico[base + 1] === 0 ? 256 : ico[base + 1];
    assert.equal(width, ICO_SIZES[i], `кадр ${i}: ширина`);
    assert.equal(height, ICO_SIZES[i], `кадр ${i}: высота`);
    assert.equal(ico[base + 2], 0, 'colorCount');
    assert.equal(ico[base + 3], 0, 'reserved');
    assert.equal(ico.readUInt16LE(base + 4), 1, 'planes');
    assert.equal(ico.readUInt16LE(base + 6), 32, 'bitCount');
    const bytes = ico.readUInt32LE(base + 8);
    const offset = ico.readUInt32LE(base + 12);
    assert.ok(bytes > 0, `кадр ${width}: размер`);
    assert.equal(offset, expectedOffset, `кадр ${width}: смещение подряд`);
    assert.ok(offset + bytes <= ico.length, `кадр ${width}: в границах файла`);
    const png = ico.subarray(offset, offset + bytes);
    const info = validatePng(png, `ICO ${width}x${height}`);
    assert.equal(info.width, width, `PNG внутри ICO ${width}: ширина`);
    assert.equal(info.height, height, `PNG внутри ICO ${width}: высота`);
    assert.equal(info.colorType, 6, `PNG внутри ICO ${width}: RGBA`);
    sizes.push(width);
    frames.set(width, png);
    expectedOffset = offset + bytes;
  }
  assert.deepEqual(sizes, ICO_SIZES, 'ICO содержит 16, 32, 48, 64, 128 и 256');
  assert.equal(expectedOffset, ico.length, 'ICO без лишних байтов');
  const frame256 = frames.get(256);
  assert.ok(frame256, 'кадр 256x256 присутствует');
  const info256 = validatePng(frame256, 'ICO 256x256 standalone');
  assert.equal(info256.width, 256);
  assert.equal(info256.height, 256);
  assert.ok(frame256.length > 1000, '256x256 — полноценный PNG');
});

test('package.json: win.icon = icon.ico, linux.icon = icon.png, ресурсы для окна/трея', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(windowsDir, 'package.json'), 'utf8'));
  assert.equal(pkg.build.win.icon, 'assets/icon.ico');
  assert.equal(pkg.build.linux.icon, 'assets/icon.png');
  assert.ok(fs.existsSync(path.join(windowsDir, pkg.build.win.icon)), 'win.icon существует');
  assert.ok(fs.existsSync(path.join(windowsDir, pkg.build.linux.icon)), 'linux.icon существует');
  assert.ok(pkg.build.files.includes('assets/**/*'), 'assets попадают в app (window icon в asar)');
  const extra = pkg.build.extraResources.find((item) => item && item.from === 'assets/icon.png');
  assert.ok(extra, 'icon.png в extraResources');
  assert.equal(extra.to, 'icon.png', 'resources/icon.png для трея и упакованного окна');
  assert.equal(pkg.build.linux.executableName, 'byok-dock');
  assert.equal(pkg.build.linux.desktop?.entry?.Name, 'BYOK Dock');
  assert.match(pkg.build.linux.desktop.entry.Categories, /Utility;/);
});

test('main.mjs: окно и трей используют новый icon.png, путь верен в упаковке', () => {
  const main = fs.readFileSync(path.join(windowsDir, 'src', 'main.mjs'), 'utf8');
  assert.match(main, /import \{ findIconPath \} from '\.\/app-icon\.mjs'/);
  assert.match(main, /function appIconPath\(\)/);
  assert.match(main, /resourcesPath: process\.resourcesPath \|\| ''/);
  assert.match(main, /icon: appIconPath\(\)/, 'BrowserWindow.icon');
  assert.match(main, /nativeImage\.createFromPath\(appIconPath\(\)\)/, 'Tray icon');
  assert.doesNotMatch(main, /icon: path\.join\(app\.getAppPath\(\), 'assets', 'icon\.png'\)/, 'старый путь окна не остался');

  const packaged = '/opt/BYOK Dock/resources';
  const candidates = iconCandidates({
    resourcesPath: packaged,
    appPath: '/opt/BYOK Dock/resources/app.asar',
    windowsDir,
  });
  assert.equal(candidates[0], path.join(packaged, 'icon.png'), 'в упаковке первым берётся resources/icon.png');
  assert.equal(
    findIconPath({
      resourcesPath: packaged,
      appPath: '/opt/BYOK Dock/resources/app.asar',
      windowsDir,
    }, (candidate) => candidate === path.join(packaged, 'icon.png')),
    path.join(packaged, 'icon.png'),
  );
});

test('app-icon: запасные пути для dev и ручного запуска находят реальный icon.png', () => {
  const real = path.join(assetsDir, 'icon.png');
  assert.equal(findIconPath({ windowsDir }), real);
  assert.equal(
    findIconPath({ appPath: windowsDir }),
    real,
    'dev: app.getAppPath()/assets/icon.png',
  );
  assert.equal(
    findIconPath({ resourcesPath: '/missing/resources', appPath: windowsDir, windowsDir }),
    real,
    'нет resources/icon.png — переходим к assets/icon.png',
  );
  assert.equal(findIconPath({ resourcesPath: '/missing/resources' }, () => false), null);
});
