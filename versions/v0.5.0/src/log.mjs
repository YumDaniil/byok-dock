/**
 * Безопасный лог: только белый список полей.
 * Метод, путь, статус, время, alias, модель. Никаких заголовков, тел,
 * промптов, ключей — даже если их случайно передать в объекте.
 */

const REQUEST_FIELDS = ['method', 'path', 'status', 'ms', 'alias', 'model'];

function clip(value, max = 200) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\r\n\t]+/g, ' ');
  return text.length > max ? text.slice(0, max) : text;
}

export function createLogger({ write, now = () => new Date() } = {}) {
  const writer = typeof write === 'function' ? write : (line) => process.stdout.write(`${line}\n`);
  return function log(entry = {}) {
    const safe = {
      time: now().toISOString(),
      level: entry.level === 'error' ? 'error' : 'info',
    };
    for (const field of REQUEST_FIELDS) {
      if (field === 'status') {
        const status = Number(entry.status);
        safe.status = Number.isFinite(status) ? status : 0;
      } else if (field === 'ms') {
        const ms = Number(entry.ms);
        safe.ms = Number.isFinite(ms) ? Math.round(ms * 10) / 10 : 0;
      } else {
        safe[field] = clip(entry[field]);
      }
    }
    writer(JSON.stringify(safe));
  };
}
