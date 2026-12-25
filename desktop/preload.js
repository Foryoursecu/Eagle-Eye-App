const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('EagleEyeDesktopPrinter', {
  printHtml: (title, html, mode) => ipcRenderer.invoke('ee-print-html', {
    title: String(title || 'Print'),
    html: String(html || ''),
    mode: String(mode || 'a4')
  })
});
