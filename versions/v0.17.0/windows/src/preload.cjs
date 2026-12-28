const { contextBridge, ipcRenderer } = require('electron');

/**
 * Мост локального веб-UI к Electron-оболочке.
 * Повторяет интерфейс WKWebView-моста macOS: window.webkit.messageHandlers.byokdock.postMessage
 * возвращает Promise с ответом; window.__BYOK_APP__ сообщает UI, что это приложение.
 */
contextBridge.exposeInMainWorld('__BYOK_APP__', true);
contextBridge.exposeInMainWorld('webkit', {
  messageHandlers: {
    byokdock: {
      postMessage: (payload) => ipcRenderer.invoke('byok-bridge', payload),
    },
  },
});
