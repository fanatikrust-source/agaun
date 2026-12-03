const { app, BrowserWindow, shell, Menu, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { startServer } = require('./server');
const { startActivityWatcher } = require('./activity');

app.setName('Momy Chat');
app.setAppUserModelId('com.momychat.desktop');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let serverHandle = null;
let activityWatcher = null;
let lastActivity = null;

function iconPath() {
  return path.join(__dirname, 'assets', 'icon.ico');
}

function serverConfigPath() {
  return path.join(__dirname, 'server.txt');
}

function normalizeServer(value) {
  let v = String(value || '').trim();
  if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = 'http://' + v;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : '';
  } catch {
    return '';
  }
}

function configuredServer() {
  if (process.argv.includes('--local')) return '';
  const arg = process.argv.find(a => a.startsWith('--server='));
  if (arg) return normalizeServer(arg.slice('--server='.length));
  if (process.env.MOMY_SERVER) return normalizeServer(process.env.MOMY_SERVER);
  try {
    return normalizeServer(fs.readFileSync(serverConfigPath(), 'utf8'));
  } catch {
    return '';
  }
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 830,
    minWidth: 940,
    minHeight: 600,
    backgroundColor: '#0b0e14',
    icon: iconPath(),
    autoHideMenuBar: true,
    title: 'Momy Chat',
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadURL(url);

  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.webContents.on('did-finish-load', () => {
    if (lastActivity) mainWindow.webContents.send('activity', lastActivity);
  });

  const appOrigin = (() => {
    try { return new URL(url).origin; } catch { return ''; }
  })();

  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    try {
      if (appOrigin && new URL(target).origin === appOrigin) return { action: 'allow' };
    } catch {}
    shell.openExternal(target);
    return { action: 'deny' };
  });

  mainWindow.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => {
    const allowed = ['media', 'notifications', 'clipboard-sanitized-write'];
    callback(allowed.includes(permission));
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

async function boot() {
  const candidates = [8765, 8766, 8767, 8768];
  let lastError = null;
  for (const port of candidates) {
    try {
      serverHandle = await startServer(port);
      createWindow(configuredServer() || `http://127.0.0.1:${serverHandle.port}/`);
      activityWatcher = startActivityWatcher({
        onActivity(activity) {
          lastActivity = activity;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('activity', activity);
          }
        },
        onLog() {}
      });
      return;
    } catch (err) {
      lastError = err;
      if (err.code !== 'EADDRINUSE') break;
    }
  }
  dialog.showErrorBox('Momy Chat', `Не удалось запустить сервер: ${lastError ? lastError.message : 'неизвестная ошибка'}`);
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);

    ipcMain.handle('momy:set-server', (_event, value) => {
      if (!serverHandle) return { ok: false, error: 'Сервер ещё не запущен' };
      const localUrl = `http://127.0.0.1:${serverHandle.port}/`;
      const raw = String(value || '').trim();
      if (!raw) {
        try { fs.unlinkSync(serverConfigPath()); } catch {}
        if (mainWindow) mainWindow.loadURL(localUrl);
        return { ok: true, url: localUrl };
      }
      const url = normalizeServer(raw);
      if (!url) return { ok: false, error: 'Неверный адрес сервера' };
      try {
        fs.writeFileSync(serverConfigPath(), url);
      } catch (err) {
        return { ok: false, error: err.message };
      }
      if (mainWindow) mainWindow.loadURL(url);
      return { ok: true, url };
    });

    ipcMain.handle('momy:get-server', () => {
      const localUrl = serverHandle ? `http://127.0.0.1:${serverHandle.port}/` : '';
      return configuredServer() || localUrl;
    });

    boot();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    if (activityWatcher) activityWatcher.stop();
    if (serverHandle) serverHandle.close().catch(() => {});
  });
}
