const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, dialog, shell, Notification, nativeImage } = require('electron');
const { TcpTransferEngine, DEFAULT_TCP_PORT } = require('./tcp-transfer.cjs');
const { checkFirewallRule, addFirewallRule, getHotspotStatus, setHotspotEnabled } = require('./windows-helpers.cjs');
const { BleRadar } = require('./ble-radar.cjs');

let mainWindow = null;
let serverHandle = null;
let serverPort = 3000;
let tcpEngine = null;
let bleRadar = null;

const PROFILE_FILE = () => path.join(app.getPath('userData'), 'nexadrop-profile.json');
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'nexadrop-settings.json');

function loadJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {}
  return fallback;
}

function saveJson(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function getDownloadDir() {
  const settings = loadJson(SETTINGS_FILE(), {});
  if (settings.downloadDir && fs.existsSync(settings.downloadDir)) {
    return settings.downloadDir;
  }
  return app.getPath('downloads');
}

function getAppIcon() {
  const pngPath = path.join(__dirname, '../public/icon-512.png');
  const svgPath = path.join(__dirname, '../public/icon.svg');
  if (fs.existsSync(pngPath)) {
    return nativeImage.createFromPath(pngPath);
  }
  if (fs.existsSync(svgPath)) {
    return nativeImage.createFromPath(svgPath);
  }
  return undefined;
}

function getLocalIps() {
  const interfaces = os.networkInterfaces();
  const list = [];
  for (const [, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        list.push(addr.address);
      }
    }
  }
  return list;
}

function emitToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function walkFolder(dirPath, rootDir = dirPath, results = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFolder(fullPath, rootDir, results);
    } else if (entry.isFile()) {
      const stat = fs.statSync(fullPath);
      const relativePath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      results.push({
        id: `${relativePath}-${stat.size}`,
        name: entry.name,
        size: stat.size,
        type: 'application/octet-stream',
        relativePath,
        path: fullPath
      });
    }
  }
  return results;
}

async function startEmbeddedServer() {
  const serverModulePath = pathToFileURL(path.join(__dirname, '../server/index.js')).href;
  const { startServer } = await import(serverModulePath);
  serverHandle = await startServer({
    port: Number(process.env.PORT || 3000),
    tcpPort: DEFAULT_TCP_PORT,
    distDir: path.join(__dirname, '../dist'),
    publicDir: path.join(__dirname, '../public')
  });
  serverPort = serverHandle.port;
}

function createWindow() {
  const icon = getAppIcon();
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 720,
    minHeight: 560,
    title: 'NexaDrop — by Nexa Tech',
    icon,
    backgroundColor: '#05070D',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  if (process.env.NEXADROP_DEV_URL) {
    mainWindow.loadURL(process.env.NEXADROP_DEV_URL);
  } else {
    mainWindow.loadURL(`http://localhost:${serverPort}`);
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpc() {
  ipcMain.handle('system:info', async () => {
    const ips = getLocalIps();
    return {
      app: 'NexaDrop',
      vendor: 'Nexa Tech',
      platform: os.platform(),
      hostname: os.hostname(),
      serverPort,
      tcpPort: DEFAULT_TCP_PORT,
      localIps: ips,
      primaryUrl: ips[0] ? `http://${ips[0]}:${serverPort}` : `http://localhost:${serverPort}`,
      downloadDir: getDownloadDir(),
      tcp: tcpEngine ? tcpEngine.getStatus() : { listening: false, port: DEFAULT_TCP_PORT },
      ble: bleRadar ? bleRadar.getStatus() : { available: false, scanning: false }
    };
  });

  ipcMain.handle('profile:load', () => loadJson(PROFILE_FILE(), null));
  ipcMain.handle('profile:save', (_e, profile) => saveJson(PROFILE_FILE(), profile));
  ipcMain.handle('profile:clear', () => {
    try {
      if (fs.existsSync(PROFILE_FILE())) fs.unlinkSync(PROFILE_FILE());
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('downloads:getDir', () => getDownloadDir());
  ipcMain.handle('downloads:chooseDir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose NexaDrop Save Folder',
      defaultPath: getDownloadDir(),
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return getDownloadDir();
    const chosen = res.filePaths[0];
    const settings = loadJson(SETTINGS_FILE(), {});
    settings.downloadDir = chosen;
    saveJson(SETTINGS_FILE(), settings);
    return chosen;
  });

  ipcMain.handle('shell:openPath', (_e, targetPath) => {
    if (targetPath && fs.existsSync(targetPath)) return shell.openPath(targetPath);
    return '';
  });
  ipcMain.handle('shell:showItemInFolder', (_e, targetPath) => {
    if (targetPath && fs.existsSync(targetPath)) shell.showItemInFolder(targetPath);
  });

  ipcMain.handle('dialog:pickFiles', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Files to Drop',
      properties: ['openFile', 'multiSelections']
    });
    if (res.canceled) return [];
    return res.filePaths.map((fp) => {
      const stat = fs.statSync(fp);
      return {
        id: `${fp}-${stat.size}`,
        name: path.basename(fp),
        size: stat.size,
        type: 'application/octet-stream',
        relativePath: '',
        path: fp
      };
    });
  });

  ipcMain.handle('dialog:pickFolder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Folder to Drop',
      properties: ['openDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return [];
    const rootDir = res.filePaths[0];
    const folderName = path.basename(rootDir);
    const walked = walkFolder(rootDir, rootDir, []);
    return walked.map((f) => ({
      ...f,
      relativePath: `${folderName}/${f.relativePath}`
    }));
  });

  ipcMain.handle('tcp:authorize', (_e, payload) => {
    if (!tcpEngine) return { ok: false };
    tcpEngine.authorizeOffer(payload.offerId, {
      files: payload.files || [],
      totalBytes: payload.totalBytes || 0,
      saveDir: getDownloadDir()
    });
    return { ok: true, port: DEFAULT_TCP_PORT, saveDir: getDownloadDir() };
  });

  ipcMain.handle('tcp:revoke', (_e, offerId) => {
    if (tcpEngine) tcpEngine.revokeOffer(offerId);
    return { ok: true };
  });

  ipcMain.handle('tcp:sendFiles', async (_e, payload) => {
    if (!tcpEngine) throw new Error('TCP engine not initialized');
    return tcpEngine.sendFiles(payload);
  });

  ipcMain.handle('tcp:status', () => (tcpEngine ? tcpEngine.getStatus() : { listening: false }));

  ipcMain.handle('notify:show', (_e, { title, body }) => {
    if (Notification.isSupported()) {
      const n = new Notification({
        title: title || 'NexaDrop',
        body: body || '',
        icon: getAppIcon()
      });
      n.on('click', () => {
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.focus();
        }
      });
      n.show();
      return true;
    }
    return false;
  });

  ipcMain.handle('win:checkFirewall', () => checkFirewallRule(DEFAULT_TCP_PORT));
  ipcMain.handle('win:addFirewall', () => addFirewallRule(DEFAULT_TCP_PORT));
  ipcMain.handle('win:hotspotStatus', () => getHotspotStatus());
  ipcMain.handle('win:hotspotToggle', (_e, enable) => setHotspotEnabled(enable));
  ipcMain.handle('ble:status', () => (bleRadar ? bleRadar.getStatus() : { available: false }));
}

app.whenReady().then(async () => {
  app.setAppUserModelId('com.nexatech.nexadrop');

  tcpEngine = new TcpTransferEngine({
    port: DEFAULT_TCP_PORT,
    getDownloadDir,
    onEvent: emitToRenderer
  });
  await tcpEngine.start();

  bleRadar = new BleRadar();
  bleRadar.start().catch(() => {});

  await startEmbeddedServer();
  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', async () => {
  if (tcpEngine) tcpEngine.stop();
  if (bleRadar) bleRadar.stop();
  if (serverHandle) {
    try {
      await serverHandle.close();
    } catch {}
  }
});
