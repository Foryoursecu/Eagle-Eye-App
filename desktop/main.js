const { app, BrowserWindow, shell, ipcMain, dialog } = require('electron');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8'
};

const PORT = 45789;
let server = null;

function getWebRoot() {
  const bundled = path.join(__dirname, 'www');
  return fs.existsSync(path.join(bundled, 'index.html')) ? bundled : path.join(__dirname, '..');
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const safeRel = path.normalize(reqPath === '/' ? '/index.html' : reqPath).replace(/^(\.\.[\/\\])+/, '');
      let filePath = path.join(rootDir, safeRel);
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(rootDir, 'index.html');
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    srv.on('error', reject);
    srv.listen(PORT, '127.0.0.1', () => resolve(srv));
  });
}

// Native Windows Print Dialog bridge (avoids Chromium "This app doesn't support print preview")
ipcMain.handle('ee-print-html', async (event, payload) => {
  const { title, html, mode } = payload || {};
  const tmpFile = path.join(os.tmpdir(), `ee_print_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.html`);
  let printWin = null;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { if (printWin && !printWin.isDestroyed()) printWin.destroy(); } catch {}
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
  };

  try {
    fs.writeFileSync(tmpFile, String(html || ''), 'utf8');
    printWin = new BrowserWindow({
      show: false,
      title: String(title || 'Print'),
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true
      }
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('print-load-timeout')), 15000);
      printWin.webContents.once('did-finish-load', () => {
        clearTimeout(timer);
        setTimeout(resolve, 200);
      });
      printWin.webContents.once('did-fail-load', (_e, _code, desc) => {
        clearTimeout(timer);
        reject(new Error(desc || 'load-failed'));
      });
      printWin.loadFile(tmpFile).catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const is58 = mode === 'receipt58';
    const is80 = mode === 'receipt80';
    const printOpts = {
      silent: false,
      printBackground: true,
      margins: { marginType: (is58 || is80) ? 'none' : 'default' },
      pageSize: is58 ? { width: 58000, height: 297000 }
              : is80 ? { width: 80000, height: 297000 }
              : 'A4'
    };

    const result = await new Promise((resolve) => {
      printWin.webContents.print(printOpts, (success, failureReason) => {
        if (success) resolve({ ok: true });
        else resolve({ ok: false, reason: failureReason || 'cancelled' });
      });
    });
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    return { ok: false, reason: (err && err.message) || 'print-error' };
  }
});

// Direct native PDF export via Electron printToPDF + Save Dialog
ipcMain.handle('ee-save-pdf', async (event, payload) => {
  const { title, html, mode } = payload || {};
  const tmpFile = path.join(os.tmpdir(), `ee_pdf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.html`);
  let printWin = null;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { if (printWin && !printWin.isDestroyed()) printWin.destroy(); } catch {}
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
  };

  try {
    const safeName = String(title || 'invoice').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').trim() || 'invoice';
    const parentWin = BrowserWindow.fromWebContents(event.sender) || undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(parentWin, {
      title: 'حفظ الفاتورة كملف PDF',
      defaultPath: safeName.endsWith('.pdf') ? safeName : `${safeName}.pdf`,
      filters: [{ name: 'PDF Documents', extensions: ['pdf'] }]
    });
    if (canceled || !filePath) return { ok: false, reason: 'cancelled' };

    fs.writeFileSync(tmpFile, String(html || ''), 'utf8');
    printWin = new BrowserWindow({
      show: false,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('pdf-load-timeout')), 15000);
      printWin.webContents.once('did-finish-load', () => {
        clearTimeout(timer);
        setTimeout(resolve, 220);
      });
      printWin.webContents.once('did-fail-load', (_e, _code, desc) => {
        clearTimeout(timer);
        reject(new Error(desc || 'load-failed'));
      });
      printWin.loadFile(tmpFile).catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const pdfData = await printWin.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      preferCSSPageSize: true
    });
    fs.writeFileSync(filePath, pdfData);
    cleanup();
    try { await shell.openPath(filePath); } catch {}
    return { ok: true, filePath };
  } catch (err) {
    cleanup();
    return { ok: false, reason: (err && err.message) || 'pdf-error' };
  }
});

async function createWindow() {
  const rootDir = getWebRoot();
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon-512.png';
  const iconPath = path.join(rootDir, 'icons', iconFile);
  const appOrigin = `http://localhost:${PORT}`;

  try {
    if (!server) server = await startStaticServer(rootDir);
  } catch (err) {
    console.warn('Static server fallback:', err.message);
  }

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 620,
    title: 'EagleEye - نظام إدارة الحسابات والمبيعات',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  // Open WhatsApp and external links in the user's default browser / WhatsApp Desktop
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      if (!url.startsWith(appOrigin)) {
        shell.openExternal(url);
        return { action: 'deny' };
      }
    }
    return { action: 'allow' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if ((url.startsWith('http://') || url.startsWith('https://')) && !url.startsWith(appOrigin)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  win.loadURL(`${appOrigin}/index.html`);
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (server) {
    try { server.close(); } catch {}
    server = null;
  }
  if (process.platform !== 'darwin') app.quit();
});
