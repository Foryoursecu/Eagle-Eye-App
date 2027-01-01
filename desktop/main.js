const { app, BrowserWindow, shell, ipcMain, dialog } = require('electron');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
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

// Enable native Wayland IME on Ubuntu/GNOME so tablet on-screen keyboard pops up automatically
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-wayland-ime');
  app.commandLine.appendSwitch('wayland-text-input-version', '3');
}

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

// Strict allowlist downloader (follows GitHub HTTPS release redirects only)
const ALLOWED_UPDATE_PREFIX = 'https://github.com/Foryoursecu/Eagle-Eye-App/releases/download/';
function downloadUpdateFile(urlStr, destPath, onProgress, hops = 0) {
  return new Promise((resolve, reject) => {
    if (hops > 6) return reject(new Error('too-many-redirects'));
    if (!urlStr.startsWith('https://')) return reject(new Error('insecure-url'));
    const u = new URL(urlStr);
    const allowedHost = u.hostname === 'github.com'
      || u.hostname.endsWith('.githubusercontent.com');
    if (!allowedHost) return reject(new Error('disallowed-host'));
    https.get(urlStr, { headers: { 'User-Agent': 'EagleEye-Updater' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, urlStr).toString();
        return downloadUpdateFile(nextUrl, destPath, onProgress, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const total = Number(res.headers['content-length']) || 0;
      let done = 0;
      let lastPct = -1;
      const out = fs.createWriteStream(destPath);
      res.on('data', (chunk) => {
        done += chunk.length;
        if (total > 0) {
          const pct = Math.min(100, Math.floor((done / total) * 100));
          if (pct !== lastPct) { lastPct = pct; onProgress && onProgress({ phase: 'download', pct, done, total }); }
        } else if (done - lastPct > 512 * 1024) {
          lastPct = done;
          onProgress && onProgress({ phase: 'download', pct: -1, done, total: 0 });
        }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(destPath)));
      out.on('error', (err) => { try { fs.unlinkSync(destPath); } catch {} reject(err); });
      res.on('error', (err) => { try { fs.unlinkSync(destPath); } catch {} reject(err); });
    }).on('error', reject);
  });
}

ipcMain.handle('ee-relaunch', () => {
  app.relaunch();
  app.exit(0);
  return { ok: true };
});

ipcMain.handle('ee-install-update', async (event, payload) => {
  const { url, kind } = payload || {};
  if (!url || !String(url).startsWith(ALLOWED_UPDATE_PREFIX)) {
    return { ok: false, reason: 'رابط تحديث غير موثوق' };
  }
  const sender = event.sender;
  const emit = (d) => { try { if (!sender.isDestroyed()) sender.send('ee-update-progress', d); } catch {} };

  const ext = kind === 'deb' ? '.deb' : kind === 'appimage' ? '.AppImage' : kind === 'win' ? '.exe' : '';
  if (!ext) return { ok: false, reason: 'نوع ملف تحديث غير مدعوم' };
  const tmpPath = path.join(os.tmpdir(), `EagleEye-Update-${Date.now()}${ext}`);

  try {
    emit({ phase: 'download', pct: 0, done: 0, total: 0 });
    await downloadUpdateFile(url, tmpPath, emit);

    if (process.platform === 'linux' && kind === 'deb') {
      emit({ phase: 'install', pct: 100 });
      const code = await new Promise((resolve) => {
        const child = spawn('pkexec', ['apt-get', 'install', '-y', '--reinstall', tmpPath], { stdio: 'ignore' });
        child.on('error', () => resolve(-1));
        child.on('exit', (c) => resolve(c == null ? -1 : c));
      });
      try { fs.unlinkSync(tmpPath); } catch {}
      if (code === 0) {
        emit({ phase: 'done', pct: 100 });
        setTimeout(() => { app.relaunch(); app.exit(0); }, 700);
        return { ok: true, relaunching: true };
      }
      return { ok: false, reason: code === 126 || code === 127 ? 'تم إلغاء صلاحية التثبيت' : 'تعذر تثبيت الحزمة — جرّب أمر Terminal' };
    }

    if (process.platform === 'linux' && kind === 'appimage' && process.env.APPIMAGE) {
      emit({ phase: 'install', pct: 100 });
      const target = process.env.APPIMAGE;
      const stage = target + '.new';
      fs.copyFileSync(tmpPath, stage);
      fs.chmodSync(stage, 0o755);
      fs.renameSync(stage, target);
      try { fs.unlinkSync(tmpPath); } catch {}
      emit({ phase: 'done', pct: 100 });
      setTimeout(() => { app.relaunch({ execPath: target }); app.exit(0); }, 600);
      return { ok: true, relaunching: true };
    }

    if (process.platform === 'win32' && kind === 'win') {
      emit({ phase: 'install', pct: 100 });
      const openErr = await shell.openPath(tmpPath);
      if (openErr) return { ok: false, reason: openErr };
      emit({ phase: 'done', pct: 100 });
      setTimeout(() => app.exit(0), 1000);
      return { ok: true, relaunching: false, launchedInstaller: true };
    }

    try { await shell.openPath(tmpPath); } catch {}
    return { ok: true, relaunching: false, filePath: tmpPath };
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    return { ok: false, reason: (err && err.message) || 'update-error' };
  }
});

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
