const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('EagleEyeDesktopPrinter', {
  printHtml: (title, html, mode) => ipcRenderer.invoke('ee-print-html', {
    title: String(title || 'Print'),
    html: String(html || ''),
    mode: String(mode || 'a4')
  }),
  savePdf: (title, html, mode) => ipcRenderer.invoke('ee-save-pdf', {
    title: String(title || 'Invoice'),
    html: String(html || ''),
    mode: String(mode || 'a4')
  })
});

contextBridge.exposeInMainWorld('EagleEyeUpdater', {
  platform: process.platform,
  isAppImage: !!process.env.APPIMAGE,
  installUpdate: (url, kind) => ipcRenderer.invoke('ee-install-update', {
    url: String(url || ''),
    kind: String(kind || '')
  }),
  onProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_e, data) => cb(data);
    ipcRenderer.on('ee-update-progress', listener);
    return () => ipcRenderer.removeListener('ee-update-progress', listener);
  },
  relaunch: () => ipcRenderer.invoke('ee-relaunch')
});
