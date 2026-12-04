const { app, BrowserWindow, ipcMain, Tray, Menu, dialog, shell, Notification, safeStorage } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');
const crypto = require('crypto');
const { execSync } = require('child_process');

let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch (err) {
  console.warn('electron-updater unavailable:', err?.message || err);
}

// #20: Only allow MYTHICLOGS_API_URL override in unpackaged dev builds
const SITE_BASE_URL = (
  !app.isPackaged && process.env.MYTHICLOGS_API_URL
    ? process.env.MYTHICLOGS_API_URL
    : 'https://mythiclogs.com'
).replace(/\/+$/, '');

let mainWindow = null;
let tray = null;
let activeWatcher = null;
let dirWatcher = null;
let watcherFilePath = null;
let currentFileOffset = 0;
let isQuitting = false;
let updateTrayMenuFn = null;
let bnetPollTimer = null;
let updateCheckInterval = null;

let updateState = {
  status: 'idle', // 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'
  currentVersion: app.getVersion(),
  version: null,
  percent: 0,
  error: null,
};

function broadcastUpdateState(patch) {
  updateState = { ...updateState, ...patch, currentVersion: app.getVersion() };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update:status', updateState);
  }
  if (typeof updateTrayMenuFn === 'function') {
    updateTrayMenuFn();
  }
}

function initAutoUpdater() {
  if (!autoUpdater || !app.isPackaged) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    broadcastUpdateState({ status: 'checking', error: null });
  });

  autoUpdater.on('update-available', (info) => {
    broadcastUpdateState({
      status: 'available',
      version: info?.version || null,
      percent: 0,
      error: null,
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    broadcastUpdateState({
      status: 'downloading',
      percent: Math.min(100, Math.max(0, Math.round(progress?.percent || 0))),
      error: null,
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    const nextVer = info?.version || updateState.version;
    broadcastUpdateState({
      status: 'downloaded',
      version: nextVer,
      percent: 100,
      error: null,
    });
    try {
      if (Notification.isSupported()) {
        new Notification({
          title: 'MythicLogs Uploader Update Ready',
          body: `Version ${nextVer || 'latest'} has been downloaded. Click "Restart & Install" when your raid pull finishes.`,
        }).show();
      }
    } catch {}
  });

  autoUpdater.on('update-not-available', (info) => {
    broadcastUpdateState({
      status: 'not-available',
      version: info?.version || null,
      percent: 0,
      error: null,
    });
  });

  autoUpdater.on('error', (err) => {
    broadcastUpdateState({
      status: 'error',
      error: err?.message ? String(err.message).slice(0, 220) : 'Update check failed.',
    });
  });

  // Initial background check 10s after launch, then every 4 hours
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(() => {});
  }, 10000);

  if (updateCheckInterval) clearInterval(updateCheckInterval);
  updateCheckInterval = setInterval(() => {
    autoUpdater.checkForUpdates().catch(() => {});
  }, 4 * 60 * 60 * 1000);
}

async function triggerUpdateCheck() {
  if (!autoUpdater || !app.isPackaged) {
    return { ok: false, error: 'Auto-update is available in the installed Windows app.' };
  }
  try {
    broadcastUpdateState({ status: 'checking', error: null });
    await autoUpdater.checkForUpdates();
    return { ok: true, state: updateState };
  } catch (err) {
    const message = err?.message ? String(err.message).slice(0, 220) : 'Update check failed.';
    broadcastUpdateState({ status: 'error', error: message });
    return { ok: false, error: message };
  }
}

// Active raid session state
let currentSessionName = 'The Venomous Abyss — Mythic Progression';
let autoUploadEnabled = true;
let sessionPullsCount = 0;
// Live logging: every line the game appends goes through the shared parser, and each pull
// is sent to the site the moment it ends.
let liveParser = null;
let liveReady = false;
let livePriming = false;
let liveRemainder = '';
let liveDecoder = null;
let liveGeneration = 0;
let liveUploadChain = Promise.resolve();
let livePollTimer = null;
let retryQueueTimer = null;
let retryBackoffMs = 5000;
const retryQueueFilePath = path.join(app.getPath('userData'), 'live_retry_queue.json');

// Ensure only a single instance of MythicLogs Desktop Client runs at once
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// Persistent Settings Path
const settingsFilePath = path.join(app.getPath('userData'), 'mythiclogs_settings.json');

// Default Settings
const defaultSettings = {
  openAtLogin: true,
  openMinimized: false,
  minimizeOnClose: true,
  autoLogging: true,
  uploaderToken: '',
  battleTag: '',
  certifiedGuilds: [],
  selectedGuildKey: 'personal',
  currentGuild: 'Personal Log',
  currentRealm: '',
  currentRegion: 'EU',
  selectedRaidMode: 'Primary Progression (Mythic)',
  selectedVisibility: 'public',
  sessionName: 'The Venomous Abyss — Mythic Progression',
  logPath: 'C:\\Program Files (x86)\\World of Warcraft\\_retail_\\Logs\\WoWCombatLog.txt',
  recentUploads: [],
};

function canEncryptTokens() {
  try {
    return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
  } catch {
    return false;
  }
}

function encryptTokenForDisk(token) {
  if (!token || !canEncryptTokens()) return '';
  try {
    return safeStorage.encryptString(String(token)).toString('base64');
  } catch (err) {
    console.error('safeStorage.encryptString failed:', err);
    return '';
  }
}

function decryptTokenFromDisk(encoded) {
  if (!encoded || !canEncryptTokens()) return '';
  try {
    return safeStorage.decryptString(Buffer.from(String(encoded), 'base64'));
  } catch (err) {
    console.error('safeStorage.decryptString failed:', err);
    return '';
  }
}

function loadSettings() {
  try {
    if (fs.existsSync(settingsFilePath)) {
      const data = JSON.parse(fs.readFileSync(settingsFilePath, 'utf8'));
      const merged = { ...defaultSettings, ...data };
      let needsMigrationSave = false;

      if (typeof data.uploaderTokenEnc === 'string' && data.uploaderTokenEnc.length > 0) {
        merged.uploaderToken = decryptTokenFromDisk(data.uploaderTokenEnc);
      } else if (typeof data.uploaderToken === 'string' && data.uploaderToken.length > 0) {
        // Legacy plaintext token: transparently migrate to OS-encrypted safeStorage on disk
        merged.uploaderToken = data.uploaderToken;
        needsMigrationSave = canEncryptTokens();
      }
      delete merged.uploaderTokenEnc;

      // Never retain legacy uncertified placeholder guild names without a signed uploaderToken
      if (!merged.uploaderToken) {
        merged.selectedGuildKey = 'personal';
        merged.currentGuild = 'Personal Log';
        merged.certifiedGuilds = [];
      }
      if (needsMigrationSave) {
        saveSettings(merged);
      }
      return merged;
    }
  } catch (err) {
    console.error('Failed to load settings:', err);
  }
  return { ...defaultSettings };
}

function saveSettings(settings) {
  try {
    fs.mkdirSync(path.dirname(settingsFilePath), { recursive: true });
    const toDisk = { ...settings };
    delete toDisk.uploaderTokenEnc;
    if (toDisk.uploaderToken) {
      if (canEncryptTokens()) {
        const enc = encryptTokenForDisk(toDisk.uploaderToken);
        if (enc) {
          toDisk.uploaderTokenEnc = enc;
        }
      }
      // #20: Never write plaintext uploaderToken to disk (keep in memory only if DPAPI unavailable)
      toDisk.uploaderToken = '';
    }
    fs.writeFileSync(settingsFilePath, JSON.stringify(toDisk, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save settings:', err);
  }
}

// #12: Strip decrypted uploaderToken before sending settings to renderer IPC
function getSafeRendererSettings(settings = appSettings) {
  const { uploaderToken, uploaderTokenEnc, ...rest } = settings || {};
  return {
    ...rest,
    hasToken: Boolean(uploaderToken),
  };
}

// #12 + #20: Restrict log file mutation/open operations to local WoWCombatLog*.txt inside Logs folder
function isUncPath(p) {
  return /^(\\\\|\/\/)/.test(String(p || '').trim());
}

function isAllowedCombatLogPath(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return false;
  if (isUncPath(candidatePath)) return false;
  const resolved = path.resolve(candidatePath);
  const base = path.basename(resolved);
  if (!/^wowcombatlog.*\.txt$/i.test(base)) return false;
  const configuredDir = path.dirname(path.resolve(appSettings.logPath || defaultSettings.logPath));
  const targetDir = path.dirname(resolved);
  return targetDir.toLowerCase() === configuredDir.toLowerCase();
}

let appSettings = { ...defaultSettings };

function stopBnetPolling() {
  if (bnetPollTimer) {
    clearInterval(bnetPollTimer);
    bnetPollTimer = null;
  }
}

function applyCertifiedAccount(uploaderToken, account) {
  const guilds = Array.isArray(account?.certifiedGuilds) ? account.certifiedGuilds : [];
  const allowedGuilds = guilds.filter((g) => g && g.canUpload);

  let nextKey = appSettings.selectedGuildKey || '';
  let chosen = allowedGuilds.find((g) => g.key === nextKey);
  if (!chosen && nextKey !== 'personal') {
    chosen = allowedGuilds[0] || null;
    nextKey = chosen ? chosen.key : 'personal';
  }

  appSettings.uploaderToken = uploaderToken;
  appSettings.battleTag = account?.battleTag || '';
  appSettings.certifiedGuilds = guilds;
  appSettings.selectedGuildKey = nextKey;
  appSettings.currentGuild = chosen ? chosen.guildName : 'Personal Log';
  appSettings.currentRealm = chosen ? chosen.realm : '';
  appSettings.currentRegion = chosen ? chosen.region : account?.region || 'EU';

  if (chosen && Array.isArray(chosen.raidModes) && chosen.raidModes.length > 0) {
    if (!chosen.raidModes.includes(appSettings.selectedRaidMode)) {
      appSettings.selectedRaidMode = chosen.raidModes[0];
    }
  }

  saveSettings(appSettings);

  const payload = {
    authenticated: Boolean(uploaderToken),
    battleTag: appSettings.battleTag,
    certifiedGuilds: appSettings.certifiedGuilds,
    selectedGuildKey: appSettings.selectedGuildKey,
    currentGuild: appSettings.currentGuild,
    currentRealm: appSettings.currentRealm,
    currentRegion: appSettings.currentRegion,
    selectedRaidMode: appSettings.selectedRaidMode,
  };
  mainWindow?.webContents.send('auth:updated', payload);
  return payload;
}

function getActiveCertifiedGuild() {
  if (!appSettings.uploaderToken || appSettings.selectedGuildKey === 'personal') {
    return null;
  }
  const guilds = Array.isArray(appSettings.certifiedGuilds) ? appSettings.certifiedGuilds : [];
  return guilds.find((g) => g.key === appSettings.selectedGuildKey && g.canUpload) || null;
}

async function verifyUploadWithServer(uploadMeta) {
  const isPersonal = appSettings.selectedGuildKey === 'personal' || !uploadMeta.guild || uploadMeta.guild === 'Personal Log';

  if (!isPersonal) {
    const certGuild = getActiveCertifiedGuild();
    if (!appSettings.uploaderToken || !certGuild) {
      return {
        success: false,
        error: 'Not certified to upload for this guild. Sign in with Battle.net to verify your character & rank.',
      };
    }
  }

  if (!appSettings.uploaderToken) {
    // #7: Never report fake success when unauthenticated — require Battle.net sign-in to upload
    return {
      success: false,
      localOnly: true,
      error: 'Sign in with Battle.net to upload logs to MythicLogs.',
    };
  }

  try {
    const res = await fetch(`${SITE_BASE_URL}/api/desktop/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${appSettings.uploaderToken}`,
      },
      body: JSON.stringify(uploadMeta),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.report?.id) {
      return {
        success: false,
        error: data.error || `Server rejected upload (HTTP ${res.status}).`,
      };
    }
    return {
      success: true,
      certifiedIdentity: data.certifiedIdentity || appSettings.battleTag,
      serverReport: data.report,
    };
  } catch (err) {
    // #7: Never fake "Upload complete" when offline — report explicit network failure
    return {
      success: false,
      offline: true,
      error: `Not uploaded — could not reach MythicLogs (${err instanceof Error ? err.message : 'Network error'}).`,
    };
  }
}

// Find the most recently modified WoWCombatLog*.txt file in a WoW Logs directory
// (Modern WoW Retail creates timestamped files like WoWCombatLog-112526_201432.txt)
function findLatestCombatLogInDir(logsDir) {
  try {
    if (!logsDir || !fs.existsSync(logsDir)) return null;
    const entries = fs.readdirSync(logsDir);
    let newest = null;
    for (const name of entries) {
      const lower = name.toLowerCase();
      if (!lower.startsWith('wowcombatlog') || !lower.endsWith('.txt')) continue;
      if (lower.includes('_archived_')) continue;
      const fullPath = path.join(logsDir, name);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        if (!newest || st.mtimeMs > newest.mtimeMs) {
          newest = { path: fullPath, sizeBytes: st.size, mtimeMs: st.mtimeMs };
        }
      } catch {
        // ignore unreadable entry
      }
    }
    return newest;
  } catch {
    return null;
  }
}

// Multi-drive deep scanning for WoW Retail logs
function detectWoWPath() {
  const drives = ['C', 'D', 'E', 'F', 'G', 'H'];
  const subDirs = [
    'Program Files (x86)\\World of Warcraft\\_retail_\\Logs',
    'Program Files\\World of Warcraft\\_retail_\\Logs',
    'World of Warcraft\\_retail_\\Logs',
    'Games\\World of Warcraft\\_retail_\\Logs',
    'Battle.net\\World of Warcraft\\_retail_\\Logs',
    'WoW\\_retail_\\Logs',
  ];

  // 1. Try Windows Registry query for Blizzard Battle.net installs
  try {
    const regCmd = 'reg query "HKLM\\SOFTWARE\\WOW6432Node\\Blizzard Entertainment\\World of Warcraft" /v "InstallPath" 2>nul';
    const output = execSync(regCmd, { encoding: 'utf8', timeout: 1500 });
    const match = output.match(/InstallPath\s+REG_SZ\s+(.+)/i);
    if (match && match[1]) {
      const regInstallPath = match[1].trim();
      const logDir = path.join(regInstallPath, '_retail_', 'Logs');
      const latest = findLatestCombatLogInDir(logDir);
      if (latest) {
        return { path: latest.path, exists: true, folderExists: true, sizeBytes: latest.sizeBytes, autoDetected: true, source: 'Windows Registry' };
      }
      if (fs.existsSync(path.join(regInstallPath, '_retail_'))) {
        return {
          path: path.join(logDir, 'WoWCombatLog.txt'),
          exists: false,
          folderExists: fs.existsSync(logDir),
          sizeBytes: 0,
          autoDetected: true,
          source: 'Windows Registry',
        };
      }
    }
  } catch {
    // Registry query failed, proceed to disk probe
  }

  // 2. Probe drives directly for the newest existing WoWCombatLog*.txt
  let bestFound = null;
  for (const drive of drives) {
    for (const sub of subDirs) {
      const logsDir = `${drive}:\\${sub}`;
      const latest = findLatestCombatLogInDir(logsDir);
      if (latest && (!bestFound || latest.mtimeMs > bestFound.mtimeMs)) {
        bestFound = latest;
      }
    }
  }
  if (bestFound) {
    return { path: bestFound.path, exists: true, folderExists: true, sizeBytes: bestFound.sizeBytes, autoDetected: true, source: 'Drive Scan' };
  }

  // 3. Probe drives for WoW _retail_ directory even if no combat log exists yet
  for (const drive of drives) {
    for (const sub of subDirs) {
      const logsDir = `${drive}:\\${sub}`;
      const retailDir = path.dirname(logsDir);
      if (fs.existsSync(retailDir)) {
        return {
          path: path.join(logsDir, 'WoWCombatLog.txt'),
          exists: false,
          folderExists: fs.existsSync(logsDir),
          sizeBytes: 0,
          autoDetected: true,
          source: 'WoW Directory Match',
        };
      }
    }
  }

  const fallback = appSettings.logPath || defaultSettings.logPath;
  const fallbackDirLatest = findLatestCombatLogInDir(path.dirname(fallback));
  if (fallbackDirLatest) {
    return {
      path: fallbackDirLatest.path,
      exists: true,
      folderExists: true,
      sizeBytes: fallbackDirLatest.sizeBytes,
      autoDetected: false,
      source: 'Configured Folder',
    };
  }
  const exists = fs.existsSync(fallback);
  return {
    path: fallback,
    exists,
    folderExists: fs.existsSync(path.dirname(fallback)),
    sizeBytes: exists ? fs.statSync(fallback).size : 0,
    autoDetected: false,
    source: 'Configured Path',
  };
}

function updateWindowsStartupRegistry(openAtLogin, openMinimized) {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(openAtLogin),
      openAsHidden: Boolean(openMinimized),
      args: openMinimized ? ['--minimized', '--hidden'] : [],
    });
  } catch (err) {
    console.error('Failed to configure Windows startup registry:', err);
  }
}

function createWindow() {
  Menu.setApplicationMenu(null);

  const isStartedMinimized =
    process.argv.includes('--minimized') ||
    process.argv.includes('--hidden') ||
    app.getLoginItemSettings().wasOpenedAsHidden;

  mainWindow = new BrowserWindow({
    width: 1120,
    height: 720,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#141720',
    icon: path.join(__dirname, '../public/app-icon.ico'),
    frame: false,
    autoHideMenuBar: true,
    show: !isStartedMinimized,
    title: 'MythicLogs Desktop Uploader',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  const devServerUrl = 'http://localhost:5173/desktop.html';
  if (!app.isPackaged && process.env.NODE_ENV === 'development') {
    mainWindow.loadURL(devServerUrl).catch(() => {
      const desktopHtmlPath = path.join(__dirname, '../dist/desktop.html');
      if (fs.existsSync(desktopHtmlPath)) {
        mainWindow.loadFile(desktopHtmlPath);
      }
    });
  } else {
    const desktopHtmlPath = path.join(__dirname, '../dist/desktop.html');
    mainWindow.loadFile(desktopHtmlPath).catch((err) => {
      console.error('Failed to load desktop.html:', err);
    });
  }

  // #12: Block popups and external navigations in the renderer window
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    const allowedDev = !app.isPackaged && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(targetUrl);
    if (!targetUrl.startsWith('file://') && !allowedDev) {
      event.preventDefault();
    }
  });

  // #20: F12 DevTools shortcut enabled only in unpackaged dev builds
  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'F12' && input.type === 'keyDown') {
        mainWindow.webContents.toggleDevTools();
        event.preventDefault();
      }
    });
  }

  mainWindow.on('close', (event) => {
    if (!isQuitting && appSettings.minimizeOnClose) {
      event.preventDefault();
      mainWindow.hide();
      if (tray) {
        tray.displayBalloon?.({
          title: 'MythicLogs Running in System Tray',
          content: 'Live combat log watcher continues running in the background.',
        });
      }
    }
  });
}

function createTray() {
  const iconPath = path.join(__dirname, '../public/app-icon.ico');
  if (!fs.existsSync(iconPath)) return;

  tray = new Tray(iconPath);
  tray.setToolTip(`MythicLogs Desktop Uploader (v${app.getVersion()})`);

  updateTrayMenuFn = (isWatching = Boolean(activeWatcher)) => {
    const updateMenuItem =
      updateState.status === 'downloaded'
        ? {
            label: `Restart & Install v${updateState.version || 'Update'}`,
            click: () => {
              isQuitting = true;
              stopBnetPolling();
              stopWatcher();
              if (autoUpdater) autoUpdater.quitAndInstall(false, true);
            },
          }
        : {
            label:
              updateState.status === 'checking'
                ? 'Checking for Updates...'
                : updateState.status === 'downloading'
                ? `Downloading Update (${updateState.percent}%)...`
                : 'Check for Updates',
            enabled: updateState.status !== 'checking' && updateState.status !== 'downloading',
            click: () => {
              triggerUpdateCheck();
            },
          };

    const contextMenu = Menu.buildFromTemplate([
      {
        label: `MythicLogs Uploader v${app.getVersion()}`,
        enabled: false,
      },
      {
        label: `Session: ${currentSessionName.slice(0, 30)}`,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: 'Open Uploader Window',
        click: () => {
          if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: isWatching ? '● Live Watcher: Active' : '○ Live Watcher: Standby',
        enabled: false,
      },
      {
        label: 'Split Current Combat Log',
        click: () => {
          splitLogFile(watcherFilePath || appSettings.logPath);
        },
      },
      {
        label: 'Open WoW Logs Folder',
        click: () => {
          const targetFile = watcherFilePath || appSettings.logPath;
          if (targetFile) {
            const dir = path.dirname(targetFile);
            if (fs.existsSync(dir)) shell.openPath(dir);
          }
        },
      },
      { type: 'separator' },
      updateMenuItem,
      { type: 'separator' },
      {
        label: 'Quit MythicLogs Completely',
        click: () => {
          isQuitting = true;
          stopBnetPolling();
          stopWatcher();
          app.quit();
        },
      },
    ]);

    tray.setContextMenu(contextMenu);
  };

  updateTrayMenuFn(false);

  tray.on('click', () => {
    if (mainWindow) {
      if (mainWindow.isVisible() && mainWindow.isFocused()) {
        mainWindow.hide();
      } else {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    }
  });
}

// Start watching active combat log + Logs directory for newly created WoWCombatLog-*.txt files
function startWatcher(options = {}) {
  stopWatcher();

  let filePath = options.filePath || appSettings.logPath;
  currentSessionName = options.sessionName || appSettings.sessionName || defaultSettings.sessionName;
  autoUploadEnabled = options.autoUpload !== undefined ? options.autoUpload : appSettings.autoLogging;

  const dirPath = path.dirname(filePath);
  // If pointing to default WoWCombatLog.txt or missing file, auto-pick newest timestamped WoWCombatLog-*.txt in dir
  if (!fs.existsSync(filePath) || path.basename(filePath).toLowerCase() === 'wowcombatlog.txt') {
    const latest = findLatestCombatLogInDir(dirPath);
    if (latest) {
      filePath = latest.path;
      appSettings.logPath = filePath;
      saveSettings(appSettings);
    }
  }

  watcherFilePath = filePath;

  try {
    // Always watch Logs directory to automatically switch when WoW creates a new timestamped WoWCombatLog-*.txt
    if (fs.existsSync(dirPath)) {
      dirWatcher = fs.watch(dirPath, (_eventType, changedFile) => {
        if (!changedFile) return;
        const lower = changedFile.toLowerCase();
        if (!lower.startsWith('wowcombatlog') || !lower.endsWith('.txt') || lower.includes('_archived_')) return;
        const candidatePath = path.join(dirPath, changedFile);
        if (candidatePath.toLowerCase() !== (watcherFilePath || '').toLowerCase() && fs.existsSync(candidatePath)) {
          startWatcher({ filePath: candidatePath, sessionName: currentSessionName, autoUpload: autoUploadEnabled });
        }
      });
      // #11: Prevent uncaught error if Logs folder is renamed or removed
      dirWatcher.on('error', (err) => {
        console.warn('Directory watcher error:', err?.message || err);
      });
    }

    if (fs.existsSync(filePath)) {
      const stats = fs.statSync(filePath);
      currentFileOffset = stats.size;
      void initLiveParser(filePath, stats.size);
      activeWatcher = fs.watch(filePath, (eventType) => {
        if (eventType === 'change') {
          readNewLines(filePath);
        }
      });
      activeWatcher.on('error', (err) => {
        console.warn('File watcher error:', err?.message || err);
      });
      // #11: 2-second poll fallback so Windows buffered file writes never stall live tailing
      if (livePollTimer) clearInterval(livePollTimer);
      livePollTimer = setInterval(() => {
        if (watcherFilePath && liveReady) {
          readNewLines(watcherFilePath);
        }
      }, 2000);
      updateTrayMenuFn?.(true);
      mainWindow?.webContents.send('watcher:status', { watching: true, mode: 'file', filePath, fileSize: stats.size });
      return {
        success: true,
        watching: true,
        mode: 'file',
        filePath,
        fileSize: stats.size,
        sessionName: currentSessionName,
        message: `Live watching ${path.basename(filePath)} (${Math.round(stats.size / 1024)} KB).`,
      };
    }

    if (fs.existsSync(dirPath)) {
      updateTrayMenuFn?.(true);
      mainWindow?.webContents.send('watcher:status', { watching: true, mode: 'directory-wait', filePath, fileSize: 0 });
      return {
        success: true,
        watching: true,
        mode: 'directory-wait',
        filePath,
        fileSize: 0,
        sessionName: currentSessionName,
        message: 'Watching Logs folder — waiting for WoW to create WoWCombatLog-*.txt (/combatlog).',
      };
    }

    updateTrayMenuFn?.(false);
    return {
      success: false,
      watching: false,
      error: `Logs folder not found at ${dirPath}. Open WoW Setup to select your _retail_\\Logs directory.`,
    };
  } catch (err) {
    updateTrayMenuFn?.(false);
    return { success: false, watching: false, error: err.message };
  }
}

// Reads what is already in the log (without uploading its pulls) so the parser knows the
// zone, the map and spell names, then switches to live mode.
async function initLiveParser(filePath, primeBytes) {
  const generation = ++liveGeneration;
  liveReady = false;
  liveParser = null;
  liveRemainder = '';
  liveDecoder = new (require('string_decoder').StringDecoder)('utf8');
  try {
    const core = await import(pathToFileURL(path.join(__dirname, 'combatLogCore.mjs')).href);
    if (generation !== liveGeneration) return;
    // #11: Record in-progress pulls while priming, decide emission at ENCOUNTER_END, and drop finished pulls from RAM
    const parser = core.createCombatLogParser({
      shouldIncludePull: () => true,
      shouldEmitPull: () => !livePriming,
      retainPulls: false,
      onPull: (pull) => {
        if (generation === liveGeneration) queueLivePull(pull, filePath);
      },
    });
    livePriming = true;
    if (primeBytes > 0) {
      await new Promise((resolve) => {
        let rest = '';
        const stream = fs.createReadStream(filePath, { encoding: 'utf8', start: 0, end: primeBytes - 1, highWaterMark: 1024 * 1024 });
        stream.on('data', (chunk) => {
          const lines = (rest + chunk).split('\n');
          rest = lines.pop() || '';
          for (let i = 0; i < lines.length; i++) parser.processLine(lines[i]);
        });
        stream.on('end', () => {
          liveRemainder = rest;
          resolve();
        });
        stream.on('error', () => resolve());
      });
    }
    if (generation !== liveGeneration) return;
    livePriming = false;
    liveParser = parser;
    liveReady = true;
    // Pick up anything written while the file was being read.
    readNewLines(filePath);
  } catch (err) {
    console.error('Live parser failed to start:', err);
    mainWindow?.webContents.send('combat:event', { type: 'warn', text: 'Live logging could not start: ' + (err?.message || err) });
  }
}

function loadRetryQueue() {
  try {
    if (fs.existsSync(retryQueueFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(retryQueueFilePath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {}
  return [];
}

function saveRetryQueue(items) {
  try {
    fs.mkdirSync(path.dirname(retryQueueFilePath), { recursive: true });
    fs.writeFileSync(retryQueueFilePath, JSON.stringify(items.slice(-25)), 'utf8');
  } catch {}
}

function enqueueRetryPull(pull, filePath) {
  const queue = loadRetryQueue();
  queue.push({ pull, filePath, queuedAt: Date.now() });
  saveRetryQueue(queue);
  scheduleRetryFlush();
}

function scheduleRetryFlush() {
  if (retryQueueTimer) return;
  retryQueueTimer = setTimeout(() => {
    retryQueueTimer = null;
    void flushRetryQueue();
  }, retryBackoffMs);
}

async function flushRetryQueue() {
  if (!appSettings.uploaderToken) return;
  const queue = loadRetryQueue();
  if (queue.length === 0) {
    retryBackoffMs = 5000;
    return;
  }
  const remaining = [];
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const ok = await uploadLivePull(item.pull, item.filePath, { fromRetryQueue: true });
    if (!ok) {
      remaining.push(...queue.slice(i));
      break;
    }
  }
  saveRetryQueue(remaining);
  if (remaining.length > 0) {
    retryBackoffMs = Math.min(60000, retryBackoffMs * 2);
    scheduleRetryFlush();
  } else {
    retryBackoffMs = 5000;
  }
}

function queueLivePull(pull, filePath) {
  liveUploadChain = liveUploadChain.then(() => uploadLivePull(pull, filePath)).catch((err) => {
    console.error('Live pull upload failed:', err);
  });
}

async function uploadLivePull(pull, filePath, opts = {}) {
  const outcome = pull.isKill ? 'Defeated (Kill)' : `Wipe at ${pull.wipePercentage ?? '?'}%`;
  if (!autoUploadEnabled && !opts.fromRetryQueue) return true;
  if (!appSettings.uploaderToken) {
    mainWindow?.webContents.send('combat:event', {
      type: 'warn',
      text: `${pull.bossName} pull ${pull.pullNumber} was not sent: sign in with Battle.net to log live.`,
    });
    return false;
  }

  const certGuild = getActiveCertifiedGuild();
  const targetGuild = certGuild ? certGuild.guildName : 'Personal Log';
  const targetRealm = certGuild ? certGuild.realm : '';
  const targetRegion = certGuild ? certGuild.region : appSettings.currentRegion || 'EU';

  const raid = resolveRaidZoneFromBoss(pull.bossName);
  if (raid) pull.zoneName = raid;
  pull.players.forEach((pl) => {
    if (!pl.realm) pl.realm = targetRealm || '';
  });

  // One report per combat log file and session title; survives an app restart.
  const saved = appSettings.liveReport;
  const reuseId =
    saved && saved.filePath === filePath && saved.sessionName === currentSessionName && saved.guild === targetGuild ? saved.id : undefined;

  try {
    const res = await fetch(`${SITE_BASE_URL}/api/desktop/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${appSettings.uploaderToken}` },
      body: JSON.stringify({
        reportId: reuseId,
        reportTitle: currentSessionName,
        guild: targetGuild,
        realm: targetRealm,
        region: targetRegion,
        raidMode: appSettings.selectedRaidMode,
        visibility: appSettings.selectedVisibility,
        livePull: pull,
        liveMeta: {
          zone: pull.zoneName,
          // The raid night is the date in the log, even when a pull ends after midnight.
          date: ((liveParser && liveParser.logDate) || new Date()).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.report?.id) {
      if (res.status >= 500 && !opts.fromRetryQueue) {
        enqueueRetryPull(pull, filePath);
      }
      mainWindow?.webContents.send('combat:event', {
        type: 'warn',
        text: `Live upload of ${pull.bossName} pull ${pull.pullNumber} failed: ${data.error || 'HTTP ' + res.status}${res.status >= 500 ? ' (queued for retry)' : ''}`,
      });
      return false;
    }

    const reportId = data.report.id;
    const reportUrl = `${SITE_BASE_URL}/report/${encodeURIComponent(reportId)}`;
    appSettings.liveReport = { id: reportId, filePath, sessionName: currentSessionName, guild: targetGuild };
    const record = {
      id: reportId,
      title: currentSessionName,
      fileName: path.basename(filePath),
      guild: targetGuild,
      certifiedIdentity: data.certifiedIdentity || '',
      raidMode: appSettings.selectedRaidMode,
      visibility: appSettings.selectedVisibility,
      pullsCount: data.report.pullsCount,
      killsCount: data.report.killsCount,
      reportUrl,
      uploadedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    const existingUploads = Array.isArray(appSettings.recentUploads) ? appSettings.recentUploads : [];
    appSettings.recentUploads = [record, ...existingUploads.filter((u) => u.id !== reportId)].slice(0, 20);
    saveSettings(appSettings);

    mainWindow?.webContents.send('combat:fight-uploaded', {
      pullNumber: pull.pullNumber,
      bossName: pull.bossName,
      difficulty: pull.difficulty,
      isKill: pull.isKill,
      outcome,
      guild: targetGuild,
      sessionName: currentSessionName,
      time: new Date().toLocaleTimeString(),
      reportUrl,
    });
    mainWindow?.webContents.send('combat:event', { type: 'info', text: `Live report updated (${data.report.pullsCount} pulls): ${reportUrl}` });

    if (Notification.isSupported()) {
      new Notification({
        title: pull.isKill ? `${pull.bossName} Defeated!` : `${pull.bossName} — ${outcome}`,
        body: `Pull #${pull.pullNumber} added to the live report (${targetGuild})`,
      }).show();
    }
    return true;
  } catch (err) {
    // #11: Network blip — persist pull to disk retry queue so raid data is never lost
    if (!opts.fromRetryQueue) {
      enqueueRetryPull(pull, filePath);
    }
    mainWindow?.webContents.send('combat:event', {
      type: 'warn',
      text: `Live upload of ${pull.bossName} pull ${pull.pullNumber} failed (${err instanceof Error ? err.message : 'network error'}) — queued for retry.`,
    });
    return false;
  }
}

function stopWatcher() {
  liveGeneration++;
  liveReady = false;
  liveParser = null;
  if (livePollTimer) {
    clearInterval(livePollTimer);
    livePollTimer = null;
  }
  if (activeWatcher) {
    try {
      activeWatcher.close();
    } catch {
      // ignore close errors
    }
    activeWatcher = null;
  }
  if (dirWatcher) {
    try {
      dirWatcher.close();
    } catch {
      // ignore close errors
    }
    dirWatcher = null;
  }
  updateTrayMenuFn?.(false);
  mainWindow?.webContents.send('watcher:status', { watching: false });
  return { success: true, watching: false };
}

function difficultyLabelFromId(diffId) {
  const clean = String(diffId || '').trim();
  if (clean === '16') return 'Mythic';
  if (clean === '15') return 'Heroic';
  if (clean === '14') return 'Normal';
  if (clean === '17') return 'LFR';
  return 'Mythic';
}

// Read new appended lines and detect encounters
function readNewLines(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    // Until the existing part of the file has been read, leave new data where it is.
    if (!liveReady) return;
    const stats = fs.statSync(filePath);
    if (stats.size < currentFileOffset) {
      currentFileOffset = 0;
      liveRemainder = '';
    }

    if (stats.size > currentFileOffset) {
      const bytesToRead = stats.size - currentFileOffset;
      const buffer = Buffer.alloc(bytesToRead);
      const fd = fs.openSync(filePath, 'r');
      fs.readSync(fd, buffer, 0, bytesToRead, currentFileOffset);
      fs.closeSync(fd);

      currentFileOffset = stats.size;
      // Keep an unfinished last line (and any split multi-byte character) for the next read.
      const chunk = liveRemainder + (liveDecoder ? liveDecoder.write(buffer) : buffer.toString('utf8'));
      const lines = chunk.split('\n');
      liveRemainder = lines.pop() || '';

      for (const line of lines) {
        if (!line.trim()) continue;
        if (liveParser) liveParser.processLine(line);

        if (line.includes('ENCOUNTER_START')) {
          const parts = line.split(',');
          const bossName = parts[2]?.replace(/"/g, '') || 'Unknown Boss';
          const difficultyText = difficultyLabelFromId(parts[3]);

          mainWindow?.webContents.send('combat:fight-start', {
            bossName,
            difficulty: difficultyText,
            time: new Date().toLocaleTimeString(),
            raw: line,
          });

          if (Notification.isSupported()) {
            new Notification({
              title: `Encounter Started: ${bossName}`,
              body: `${difficultyText} • Streaming to: ${currentSessionName}`,
              silent: true,
            }).show();
          }
        }

        if (line.includes('ENCOUNTER_END')) {
          const parts = line.split(',');
          const bossName = parts[2]?.replace(/"/g, '') || 'Boss';
          const difficultyText = difficultyLabelFromId(parts[3]);
          const success = parts[5]?.trim() === '1';
          const outcome = success ? 'Defeated (Kill)' : 'Wipe';
          sessionPullsCount++;

          // The pull itself is uploaded by the live parser (uploadLivePull) once it has been parsed.
          void bossName;
          void difficultyText;
          void outcome;
        }
      }
    }
  } catch (err) {
    console.error('Error tailing combat log:', err);
  }
}

function resolveRaidZoneFromBoss(bossName = '') {
  const b = String(bossName || '').toLowerCase();
  if (!b) return '';
  const venomousBosses = [
    "nek'zali", 'soulcoiler', 'entombed sentinels', 'lost explorers',
    'vashnik', 'sszorak', 'twin fangs', 'coiled altar', "ula'tek", 'ulatek',
  ];
  if (venomousBosses.some((k) => b.includes(k))) return 'The Venomous Abyss';
  if (b.includes('nymrissa') || b.includes('wavecaller') || b.includes('tidebound')) return 'The Tidebound Grotto';
  if (b.includes("kith'ix") || b.includes('kithix')) return "The Unbinding of Kith'ix";
  return '';
}

function isIgnoredZoneName(zone = '') {
  const z = String(zone || '').trim().toUpperCase();
  if (!z || z === 'UNKNOWN AREA' || z === 'UNKNOWN') return true;
  return false;
}

// Stream-inspect a combat log file for Manual Upload without loading whole file into RAM
async function inspectLogFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { success: false, error: `Combat log file not found at: ${filePath || 'unspecified path'}` };
  }

  const stats = fs.statSync(filePath);
  if (!stats.isFile()) {
    return { success: false, error: 'Selected path is a folder, not a .txt / .log combat log file.' };
  }

  return new Promise((resolve) => {
    const encounters = [];
    let openEncounter = null;
    let lineCount = 0;
    let latestZone = '';
    let encounterZone = '';
    let remainder = '';

    const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 256 * 1024 });

    stream.on('data', (chunk) => {
      const combined = remainder + chunk;
      const lines = combined.split('\n');
      remainder = lines.pop() || '';

      for (const line of lines) {
        lineCount++;
        if (line.includes('ZONE_CHANGE')) {
          const zParts = line.split(',');
          const candidateZone = zParts[2]?.replace(/"/g, '').trim();
          if (candidateZone && !isIgnoredZoneName(candidateZone)) {
            latestZone = candidateZone;
          }
        }
        if (line.includes('ENCOUNTER_START')) {
          const spaceIdx = line.indexOf('  ');
          const timePart = spaceIdx > 0 ? line.slice(0, spaceIdx).trim() : '';
          const payload = spaceIdx > 0 ? line.slice(spaceIdx + 2) : line;
          const parts = payload.split(',');
          const bossName = parts[2]?.replace(/"/g, '').trim() || 'Boss Encounter';
          const mappedRaid = resolveRaidZoneFromBoss(bossName);
          if (mappedRaid) {
            encounterZone = mappedRaid;
          } else if (latestZone && !encounterZone) {
            encounterZone = latestZone;
          }
          openEncounter = {
            encounterId: parts[1]?.trim() || '0',
            bossName,
            difficulty: difficultyLabelFromId(parts[3]),
            groupSize: parseInt(parts[4]?.trim() || '20', 10) || 20,
            startTime: timePart.split(' ')[1]?.split('.')[0] || timePart || '00:00:00',
          };
        } else if (line.includes('ENCOUNTER_END')) {
          // #6: Skip orphan ENCOUNTER_END lines with no matching ENCOUNTER_START so pull IDs match combatLogCore 1:1
          if (!openEncounter) continue;
          const spaceIdx = line.indexOf('  ');
          const timePart = spaceIdx > 0 ? line.slice(0, spaceIdx).trim() : '';
          const payload = spaceIdx > 0 ? line.slice(spaceIdx + 2) : line;
          const parts = payload.split(',');
          const bossName = parts[2]?.replace(/"/g, '').trim() || openEncounter?.bossName || 'Boss Encounter';
          const mappedRaid = resolveRaidZoneFromBoss(bossName);
          if (mappedRaid) encounterZone = mappedRaid;
          const difficulty = difficultyLabelFromId(parts[3] || openEncounter?.difficulty);
          const groupSize = parseInt(parts[4]?.trim() || String(openEncounter?.groupSize || 20), 10) || 20;
          const isKill = parts[5]?.trim() === '1';
          const durationMs = parseInt(parts[6]?.trim() || '0', 10) || 0;
          const totalSec = Math.max(1, Math.round(durationMs / 1000));
          const mins = Math.floor(totalSec / 60);
          const secs = totalSec % 60;
          const durationFormatted = durationMs > 0
            ? `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
            : 'Logged';

          encounters.push({
            id: `enc-${encounters.length + 1}-${parts[1]?.trim() || '0'}`,
            pullNumber: encounters.length + 1,
            bossName,
            difficulty,
            groupSize,
            isKill,
            durationFormatted,
            startTime: openEncounter?.startTime || timePart.split(' ')[1]?.split('.')[0] || '--:--',
          });
          openEncounter = null;
        }
      }
    });

    stream.on('end', () => {
      if (remainder.trim()) lineCount++;
      const mappedFromBoss = encounters.map((e) => resolveRaidZoneFromBoss(e.bossName)).find(Boolean) || '';
      const fallbackZone = encounters[0]?.bossName ? `${encounters[0].bossName} Raid` : 'Retail Raid Log';
      resolve({
        success: true,
        filePath,
        fileName: path.basename(filePath),
        sizeBytes: stats.size,
        lastModified: stats.mtime.toISOString(),
        lineCount,
        zoneName: mappedFromBoss || encounterZone || latestZone || fallbackZone,
        encounters,
      });
    });

    stream.on('error', (err) => {
      resolve({ success: false, error: err.message });
    });
  });
}

// Stream-parse a WoW combat log file into a full web-compatible LogReport for selected encounters.
// The engine lives in combatLogCore.mjs and is shared with the website uploader.
async function parseCombatLogToReport(filePath, selectedIds, meta) {
  const selectedSet = Array.isArray(selectedIds) && selectedIds.length > 0 ? new Set(selectedIds) : null;
  let core;
  try {
    core = await import(pathToFileURL(path.join(__dirname, 'combatLogCore.mjs')).href);
  } catch (err) {
    console.error('Failed to load combat log engine:', err);
    return null;
  }
  const parser = core.createCombatLogParser({
    // Encounter ids match inspectLogFile(): enc-<pull counter>-<encounter id>
    shouldIncludePull: (index, encounterId) => !selectedSet || selectedSet.has(`enc-${index}-${encounterId}`),
  });

  return new Promise((resolve) => {
    let remainder = '';
    const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 1024 * 1024 });

    stream.on('data', (chunk) => {
      const lines = (remainder + chunk).split('\n');
      remainder = lines.pop() || '';
      for (let i = 0; i < lines.length; i++) parser.processLine(lines[i]);
    });

    stream.on('end', () => {
      if (remainder) parser.processLine(remainder);
      const result = parser.finish();
      const pulls = result.pulls;
      const mappedRaid = pulls.map((p) => resolveRaidZoneFromBoss(p.bossName)).find(Boolean) || '';
      const resolvedZone = mappedRaid || meta.zoneName || result.zoneName || pulls[0]?.bossName || 'Midnight Raid';
      pulls.forEach((p) => {
        const perBossRaid = resolveRaidZoneFromBoss(p.bossName);
        if (perBossRaid) p.zoneName = perBossRaid;
        p.players.forEach((pl) => {
          if (!pl.realm) pl.realm = meta.realm || '';
        });
      });
      const date = result.logDate || new Date();
      resolve({
        id: meta.reportId,
        title: meta.title,
        zone: resolvedZone,
        date: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        guild: meta.guild,
        realm: meta.realm,
        region: meta.region,
        uploadedBy: meta.uploadedBy,
        pulls,
      });
    });

    stream.on('error', () => {
      resolve(null);
    });
  });
}

function splitLogFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { success: false, error: 'WoWCombatLog.txt does not exist yet at that path.' };
  }

  try {
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const newPath = path.join(dir, `${base}_archived_${timestamp}${ext}`);

    fs.renameSync(filePath, newPath);
    fs.writeFileSync(filePath, '');
    currentFileOffset = 0;

    return { success: true, archivedPath: newPath };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

async function readSafeJson(res) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('application/json')) {
    return null;
  }
  try {
    return await res.json();
  } catch {
    return null;
  }
}

// ============================================================================
// IPC Handlers: Battle.net Guild Uploader Certification
// ============================================================================
ipcMain.handle('auth:start-bnet', async () => {
  stopBnetPolling();
  try {
    const res = await fetch(`${SITE_BASE_URL}/api/desktop/auth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    const data = await readSafeJson(res);
    if (!res.ok || !data) {
      return {
        ok: false,
        error: data?.error || 'MythicLogs certification service is updating — please try again in a few seconds.',
      };
    }
    const deviceCode = data.deviceCode;
    if (!deviceCode) {
      return { ok: false, error: 'Missing device handshake code from server.' };
    }

    const authUrl = `${SITE_BASE_URL}/?desktop_link=${encodeURIComponent(deviceCode)}`;
    await shell.openExternal(authUrl);

    const startedAt = Date.now();
    bnetPollTimer = setInterval(async () => {
      if (Date.now() - startedAt > 5 * 60 * 1000) {
        stopBnetPolling();
        mainWindow?.webContents.send('auth:updated', { pollingExpired: true });
        return;
      }

      try {
        const pollRes = await fetch(
          `${SITE_BASE_URL}/api/desktop/auth/poll?code=${encodeURIComponent(deviceCode)}`
        );
        if (pollRes.status === 404) {
          stopBnetPolling();
          return;
        }
        if (!pollRes.ok) return;
        const pollData = await readSafeJson(pollRes);
        if (pollData && pollData.status === 'complete' && pollData.uploaderToken) {
          stopBnetPolling();
          applyCertifiedAccount(pollData.uploaderToken, pollData.account);
          if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
          }
          if (Notification.isSupported()) {
            new Notification({
              title: 'MythicLogs Guild Certification Verified',
              body: `Connected as ${pollData.account?.battleTag || 'Battle.net User'}.`,
            }).show();
          }
        }
      } catch {
        // Ignore transient network poll error
      }
    }, 2000);

    return { ok: true, polling: true };
  } catch (err) {
    return {
      ok: false,
      error: `Unable to reach ${SITE_BASE_URL}: ${err instanceof Error ? err.message : 'Network error'}`,
    };
  }
});

ipcMain.handle('auth:cancel-bnet', () => {
  stopBnetPolling();
  return { ok: true };
});

ipcMain.handle('auth:apply-token', async (_event, rawToken) => {
  const token = String(rawToken || '').trim();
  if (!token) {
    return { ok: false, error: 'Paste a valid MythicLogs Uploader Key.' };
  }
  try {
    const res = await fetch(`${SITE_BASE_URL}/api/desktop/verify`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error || 'Invalid or expired Uploader Key.' };
    }
    const updated = applyCertifiedAccount(token, data);
    return { ok: true, ...updated };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Verification request failed.' };
  }
});

ipcMain.handle('auth:refresh', async () => {
  if (!appSettings.uploaderToken) {
    return { ok: false, authenticated: false };
  }
  try {
    const res = await fetch(`${SITE_BASE_URL}/api/desktop/verify`, {
      headers: { Authorization: `Bearer ${appSettings.uploaderToken}` },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      appSettings.uploaderToken = '';
      appSettings.battleTag = '';
      appSettings.certifiedGuilds = [];
      appSettings.selectedGuildKey = 'personal';
      appSettings.currentGuild = 'Personal Log';
      saveSettings(appSettings);
      return { ok: false, authenticated: false, expired: true };
    }
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error || 'Unable to refresh certification.' };
    }
    const updated = applyCertifiedAccount(appSettings.uploaderToken, data);
    return { ok: true, ...updated };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Offline — using cached certification.' };
  }
});

ipcMain.handle('auth:logout', () => {
  stopBnetPolling();
  appSettings.uploaderToken = '';
  appSettings.battleTag = '';
  appSettings.certifiedGuilds = [];
  appSettings.selectedGuildKey = 'personal';
  appSettings.currentGuild = 'Personal Log';
  appSettings.currentRealm = '';
  saveSettings(appSettings);
  return { ok: true };
});

// ============================================================================
// IPC Handlers: Settings, Watcher & Upload
// ============================================================================
ipcMain.handle('app:get-settings', () => {
  return getSafeRendererSettings(appSettings);
});

const ALLOWED_RENDERER_SETTING_KEYS = new Set([
  'openAtLogin',
  'openMinimized',
  'minimizeOnClose',
  'autoLogging',
  'selectedGuildKey',
  'selectedRaidMode',
  'selectedVisibility',
  'sessionName',
  'logPath',
]);

ipcMain.handle('app:save-settings', (_event, newSettings) => {
  // #12: Strict allow-list of UI preference keys (renderer cannot overwrite uploaderToken or certifiedGuilds)
  const safePatch = {};
  if (newSettings && typeof newSettings === 'object') {
    for (const key of Object.keys(newSettings)) {
      if (ALLOWED_RENDERER_SETTING_KEYS.has(key)) {
        safePatch[key] = newSettings[key];
      }
    }
  }
  if (safePatch.selectedGuildKey !== undefined) {
    if (safePatch.selectedGuildKey === 'personal' || !appSettings.uploaderToken) {
      safePatch.selectedGuildKey = 'personal';
      safePatch.currentGuild = 'Personal Log';
      safePatch.currentRealm = '';
    } else {
      const match = (appSettings.certifiedGuilds || []).find(
        (g) => g.key === safePatch.selectedGuildKey && g.canUpload
      );
      if (match) {
        safePatch.currentGuild = match.guildName;
        safePatch.currentRealm = match.realm;
        safePatch.currentRegion = match.region;
      } else {
        delete safePatch.selectedGuildKey;
        delete safePatch.currentGuild;
      }
    }
  }

  appSettings = { ...appSettings, ...safePatch };
  if (safePatch.autoLogging !== undefined) {
    autoUploadEnabled = Boolean(safePatch.autoLogging);
  }
  saveSettings(appSettings);
  updateWindowsStartupRegistry(appSettings.openAtLogin, appSettings.openMinimized);
  return getSafeRendererSettings(appSettings);
});

ipcMain.handle('app:set-startup-settings', (_event, { openAtLogin, openMinimized }) => {
  appSettings.openAtLogin = Boolean(openAtLogin);
  appSettings.openMinimized = Boolean(openMinimized);
  saveSettings(appSettings);
  updateWindowsStartupRegistry(appSettings.openAtLogin, appSettings.openMinimized);
  return { success: true };
});

ipcMain.handle('app:set-minimize-on-close', (_event, enabled) => {
  appSettings.minimizeOnClose = Boolean(enabled);
  saveSettings(appSettings);
  return { success: true };
});

ipcMain.handle('app:detect-wow-path', () => {
  const result = detectWoWPath();
  if (result.autoDetected && result.path) {
    appSettings.logPath = result.path;
    saveSettings(appSettings);
  }
  return result;
});

ipcMain.handle('app:browse-log-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select World of Warcraft Combat Log (.txt / .log)',
    filters: [
      { name: 'WoW Combat Logs', extensions: ['txt', 'log'] },
      { name: 'All Files', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });

  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('app:browse-log-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select World of Warcraft Logs Folder',
    properties: ['openDirectory'],
  });

  if (result.canceled || result.filePaths.length === 0) return null;
  const folder = result.filePaths[0];
  const fullLogPath = folder.toLowerCase().endsWith('.txt') ? folder : path.join(folder, 'WoWCombatLog.txt');
  appSettings.logPath = fullLogPath;
  saveSettings(appSettings);
  return fullLogPath;
});

ipcMain.handle('app:inspect-log-file', async (_event, filePath) => {
  return inspectLogFile(filePath || appSettings.logPath);
});

ipcMain.handle('app:upload-log-file', async (_event, payload) => {
  const targetPath = payload?.filePath || appSettings.logPath;
  if (!targetPath || !fs.existsSync(targetPath)) {
    return { success: false, error: 'Selected combat log file could not be read from disk.' };
  }

  // Resolve target guild strictly through certified guilds
  const wantsGuild = payload?.guildKey && payload.guildKey !== 'personal';
  const certGuild = wantsGuild
    ? (appSettings.certifiedGuilds || []).find((g) => g.key === payload.guildKey && g.canUpload)
    : getActiveCertifiedGuild();

  if (wantsGuild && !certGuild) {
    return {
      success: false,
      error: 'You must sign in with Battle.net and hold an authorized guild rank to upload guild logs.',
    };
  }

  try {
    mainWindow?.webContents.send('upload:progress', { percent: 20, stage: 'Indexing combat log stream...' });
    const inspected = await inspectLogFile(targetPath);
    if (!inspected.success) {
      return { success: false, error: inspected.error || 'Failed to inspect combat log.' };
    }

    const selectedCount = Array.isArray(payload?.selectedIds)
      ? payload.selectedIds.length
      : inspected.encounters.length;
    const killsInSelection = Array.isArray(payload?.selectedIds)
      ? inspected.encounters.filter((e) => payload.selectedIds.includes(e.id) && e.isKill).length
      : inspected.encounters.filter((e) => e.isKill).length;

    const hashId = crypto
      .createHash('sha1')
      .update(`${targetPath}:${inspected.sizeBytes}:${Date.now()}`)
      .digest('hex')
      .slice(0, 12);
    const reportId = `ml-${hashId}`;
    const title = payload?.reportTitle || inspected.zoneName || path.basename(targetPath);
    const targetGuildName = certGuild ? certGuild.guildName : 'Personal Log';
    const targetRealm = certGuild ? certGuild.realm : '';
    const targetRegion = certGuild ? certGuild.region : appSettings.currentRegion || 'EU';
    const raidMode = payload?.raidMode || appSettings.selectedRaidMode || 'Primary Progression (Mythic)';
    const visibility = payload?.visibility || appSettings.selectedVisibility || 'public';

    mainWindow?.webContents.send('upload:progress', { percent: 50, stage: 'Parsing player damage, healing & deaths...' });
    const parsedReport = await parseCombatLogToReport(targetPath, payload?.selectedIds, {
      reportId,
      title,
      zoneName: inspected.zoneName,
      guild: targetGuildName,
      realm: targetRealm,
      region: targetRegion,
      uploadedBy: appSettings.battleTag || 'Raider',
    });

    // #7: Abort if parser produced no pulls instead of uploading an empty report
    if (!parsedReport || !Array.isArray(parsedReport.pulls) || parsedReport.pulls.length === 0) {
      return { success: false, error: 'No valid boss pulls were parsed from the selected encounters.' };
    }

    mainWindow?.webContents.send('upload:progress', { percent: 75, stage: 'Verifying Battle.net guild certification & publishing...' });

    const verifyRes = await verifyUploadWithServer({
      reportId,
      reportTitle: title,
      guild: targetGuildName,
      realm: targetRealm,
      region: targetRegion,
      raidMode,
      visibility,
      pullsCount: parsedReport.pulls.length,
      killsCount: killsInSelection,
      parsedReport,
    });

    if (!verifyRes.success || !verifyRes.serverReport?.id) {
      return { success: false, error: verifyRes.error || 'Upload did not complete on the server.' };
    }

    mainWindow?.webContents.send('upload:progress', { percent: 95, stage: 'Finalizing report...' });
    await new Promise((r) => setTimeout(r, 150));

    const confirmedId = verifyRes.serverReport.id;
    const record = {
      id: confirmedId,
      title,
      fileName: path.basename(targetPath),
      guild: targetGuildName,
      certifiedIdentity: verifyRes.certifiedIdentity || '',
      raidMode,
      visibility,
      pullsCount: parsedReport.pulls.length,
      killsCount: killsInSelection,
      sizeBytes: inspected.sizeBytes,
      reportUrl: `${SITE_BASE_URL}/report/${encodeURIComponent(confirmedId)}`,
      uploadedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    const existingUploads = Array.isArray(appSettings.recentUploads) ? appSettings.recentUploads : [];
    appSettings.recentUploads = [record, ...existingUploads].slice(0, 20);
    saveSettings(appSettings);

    mainWindow?.webContents.send('upload:progress', { percent: 100, stage: 'Upload complete!' });
    return { success: true, report: record };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Manual upload failed.' };
  }
});

ipcMain.handle('watcher:start', (_event, options) => {
  return startWatcher(options || {});
});

ipcMain.handle('watcher:stop', () => {
  return stopWatcher();
});

ipcMain.handle('watcher:update-session-name', (_event, sessionName) => {
  currentSessionName = sessionName;
  appSettings.sessionName = sessionName;
  saveSettings(appSettings);
  updateTrayMenuFn?.();
  return { success: true, sessionName };
});

ipcMain.handle('app:split-log-file', (_event, filePath) => {
  const target = filePath || appSettings.logPath;
  if (!isAllowedCombatLogPath(target)) {
    return { success: false, error: 'Split is only allowed on WoWCombatLog*.txt files inside your configured Logs folder.' };
  }
  return splitLogFile(target);
});

ipcMain.handle('app:purge-log-file', (_event, filePath) => {
  const target = filePath || appSettings.logPath;
  if (!isAllowedCombatLogPath(target)) {
    return { success: false, error: 'Purge is only allowed on WoWCombatLog*.txt files inside your configured Logs folder.' };
  }
  if (target && fs.existsSync(target)) {
    try {
      fs.writeFileSync(target, '');
      currentFileOffset = 0;
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }
  return { success: false, error: 'WoWCombatLog.txt does not exist yet at that path.' };
});

ipcMain.handle('app:open-folder', (_event, targetPath) => {
  const resolved = targetPath || appSettings.logPath;
  if (!resolved) return { success: false, error: 'No path configured.' };
  // #20: Reject UNC network paths (\\server\share)
  if (isUncPath(resolved)) {
    return { success: false, error: 'Network (UNC) paths are not allowed.' };
  }
  const dir = resolved.toLowerCase().endsWith('.txt') || resolved.toLowerCase().endsWith('.log')
    ? path.dirname(resolved)
    : resolved;
  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    shell.showItemInFolder(resolved);
    return { success: true, opened: resolved };
  }
  if (fs.existsSync(dir)) {
    shell.openPath(dir);
    return { success: true, opened: dir };
  }
  return { success: false, error: `Directory does not exist yet: ${dir}` };
});

ipcMain.handle('updater:get-state', () => {
  return updateState;
});

ipcMain.handle('updater:check', async () => {
  return triggerUpdateCheck();
});

ipcMain.handle('updater:install', () => {
  if (!autoUpdater || !app.isPackaged) {
    return { ok: false, error: 'Updater not active.' };
  }
  isQuitting = true;
  stopBnetPolling();
  stopWatcher();
  autoUpdater.quitAndInstall(false, true);
  return { ok: true };
});

ipcMain.handle('app:open-external', (_event, url) => {
  // #20: Allow https:// external URLs only
  if (typeof url === 'string' && url.startsWith('https://')) {
    shell.openExternal(url);
    return true;
  }
  return false;
});

ipcMain.on('window:minimize', () => {
  mainWindow?.minimize();
});

ipcMain.on('window:maximize', () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow?.maximize();
  }
});

ipcMain.on('window:close', () => {
  if (appSettings.minimizeOnClose && !isQuitting) {
    mainWindow?.hide();
  } else {
    isQuitting = true;
    stopBnetPolling();
    app.quit();
  }
});

ipcMain.on('window:quit', () => {
  isQuitting = true;
  stopBnetPolling();
  stopWatcher();
  app.quit();
});

if (gotSingleInstanceLock) {
  app.whenReady().then(() => {
    appSettings = loadSettings();
    createTray();
    createWindow();
    updateWindowsStartupRegistry(appSettings.openAtLogin, appSettings.openMinimized);
    initAutoUpdater();
    if (appSettings.uploaderToken) {
      setTimeout(() => void flushRetryQueue(), 6000);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopBnetPolling();
    stopWatcher();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
