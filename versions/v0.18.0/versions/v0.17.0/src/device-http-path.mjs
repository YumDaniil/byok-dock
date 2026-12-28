/**
 * Белый список путей, которые основной может проксировать к серверу
 * удалённого устройства через защищённый канал (v0.8.0).
 * Только UI и /api/* + /health; чат-API (/v1, /p) не проксируется.
 */
export function isAllowedProxyPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  if (!rawPath || rawPath.length > 2048) return false;
  if (!rawPath.startsWith('/')) return false;
  const lowered = rawPath.toLowerCase();
  if (rawPath.includes('://') || rawPath.includes('\\') || rawPath.includes('..') || rawPath.includes('\0')) return false;
  if (lowered.includes('%2e') || lowered.includes('%2f') || lowered.includes('%5c') || lowered.includes('%00')) return false;
  if (/[\u0000-\u0020\u007f]/.test(rawPath)) return false;
  const pathname = rawPath.split('?')[0];
  if (pathname === '/' || pathname === '/health' || pathname === '/index.html' || pathname === '/ui.css' || pathname === '/ui.js') return true;
  if (!pathname.startsWith('/api/')) return false;
  if (pathname.includes('//')) return false;
  return true;
}

export function isAllowedProxyMethod(method) {
  return method === 'GET' || method === 'POST' || method === 'DELETE';
}
