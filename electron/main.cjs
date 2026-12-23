const { app, BrowserWindow, ipcMain, Tray, Menu, dialog, shell, Notification, safeStorage } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');
const crypto = require('crypto');
const { execSync, spawn } = require('child_process');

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
  downloadedFile: null,
  expectedSha512: null,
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
  // R5-A: Never install unsigned updates silently on quit — installing always requires an explicit click
  autoUpdater.autoInstallOnAppQuit = false;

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
    const expectedSha512 =
      (Array.isArray(info?.files) && info.files[0]?.sha512) ||
      info?.sha512 ||
      null;
    const downloadedFile =
      (typeof info?.downloadedFile === 'string' && info.downloadedFile) ||
      autoUpdater?.downloadedUpdateHelper?.file ||
      autoUpdater?.downloadedUpdateHelper?._file ||
      autoUpdater?.installerPath ||
      null;
    broadcastUpdateState({
      status: 'downloaded',
      version: nextVer,
      percent: 100,
      error: null,
      downloadedFile,
      expectedSha512: expectedSha512 ? String(expectedSha512).trim() : null,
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
    const msg = err?.message ? String(err.message).slice(0, 220) : 'Update check failed.';
    broadcastUpdateState({
      status: 'error',
      error: msg,
    });
    mainWindow?.webContents.send('combat:event', { type: 'warn', text: `Updater error: ${msg}` });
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
let currentSessionName = '';
let lastDetectedLiveKind = '';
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
let watcherRestartTimer = null;
let watcherRestartBackoffMs = 2000;
let isEncounterInProgress = false;
let isUploadingLive = false;
let retryQueue = null;
let pathGuardModule = null;
const retryQueueFilePath = path.join(app.getPath('userData'), 'live_retry_queue.json');

async function getPathGuard() {
  if (!pathGuardModule) {
    pathGuardModule = await import(pathToFileURL(path.join(__dirname, 'pathGuard.mjs')).href);
  }
  return pathGuardModule;
}

async function ensureRetryQueue() {
  if (retryQueue) return retryQueue;
  const { createRetryQueue } = await import(pathToFileURL(path.join(__dirname, 'retryQueue.mjs')).href);
  retryQueue = createRetryQueue({
    filePath: retryQueueFilePath,
    uploadFn: (item) => sendLivePullItem(item),
    onDrop: (item, reason) => {
      mainWindow?.webContents.send('combat:event', {
        type: 'warn',
        text: `Pull #${item.pull?.pullNumber || '?'} (${item.pull?.bossName || 'Boss'}) could not be uploaded: ${reason}`,
      });
    },
    onAuthPaused: () => {
      mainWindow?.webContents.send('combat:event', {
        type: 'warn',
        text: 'Sign-in expired — live retry queue paused until you sign in with Battle.net again.',
      });
    },
  });
  return retryQueue;
}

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

// Default Settings (U19: openAtLogin defaults to false until user opts in)
const defaultSettings = {
  openAtLogin: false,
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
  sessionName: '',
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
    // U20: Atomic temp-file + rename so a crash mid-write never corrupts settings.json
    const tmpPath = `${settingsFilePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(toDisk, null, 2), 'utf8');
    fs.renameSync(tmpPath, settingsFilePath);
  } catch (err) {
    console.error('Failed to save settings:', err);
  }
}

// U18: Guard against sending IPC messages to a destroyed BrowserWindow
function safeSend(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    try {
      mainWindow.webContents.send(channel, payload);
    } catch {
      // ignore closed window race
    }
  }
}

// U5: Quote-aware CSV splitter matching combatLogCore.mjs so boss names with commas never shift fields
function splitCsvFields(payload) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < payload.length; i++) {
    const ch = payload[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

// #12: Strip decrypted uploaderToken before sending settings to renderer IPC
function getSafeRendererSettings(settings = appSettings) {
  const { uploaderToken, uploaderTokenEnc, ...rest } = settings || {};
  return {
    ...rest,
    hasToken: Boolean(uploaderToken),
  };
}

// #12 + R12: Local path guard (checks both raw string and resolved win32/native paths for UNC / device prefixes)
function isUncPath(p) {
  if (typeof p !== 'string') return true;
  const trimmed = p.trim();
  if (!trimmed) return true;
  if (/^([\\/]{2}|[\\/]\?[\\/]|[\\/]\.[\\/])/.test(trimmed)) return true;
  if (/^(\\\\|\/\/)/.test(path.win32.resolve(trimmed))) return true;
  if (/^(\\\\|\/\/)/.test(path.resolve(trimmed))) return true;
  return false;
}

function assertSafeLocalPathSync(candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
    return { ok: false, error: 'A valid local file path is required.' };
  }
  if (isUncPath(candidatePath)) {
    return { ok: false, error: 'Network (UNC) and Windows device paths are not allowed.' };
  }
  return { ok: true, resolved: path.resolve(candidatePath.trim()) };
}

function isAllowedCombatLogPath(candidatePath) {
  const safe = assertSafeLocalPathSync(candidatePath);
  if (!safe.ok) return false;
  const base = path.basename(safe.resolved);
  if (!/^wowcombatlog.*\.txt$/i.test(base)) return false;
  const safeCfg = assertSafeLocalPathSync(appSettings.logPath || defaultSettings.logPath);
  if (!safeCfg.ok) return false;
  const configuredDir = path.dirname(safeCfg.resolved);
  const targetDir = path.dirname(safe.resolved);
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

  const prevBattleTag = appSettings.battleTag || '';
  appSettings.uploaderToken = uploaderToken;
  appSettings.battleTag = account?.battleTag || '';
  appSettings.certifiedGuilds = guilds;
  appSettings.selectedGuildKey = nextKey;
  appSettings.currentGuild = chosen ? chosen.guildName : 'Personal Log';
  appSettings.currentRealm = chosen ? chosen.realm : '';
  appSettings.currentRegion = chosen ? chosen.region : account?.region || 'EU';

  // R4: If switching to a different Battle.net account, clear the previous account's retry queue & liveReport
  if (prevBattleTag && appSettings.battleTag && prevBattleTag.toLowerCase() !== appSettings.battleTag.toLowerCase()) {
    appSettings.liveReport = null;
    if (retryQueue) retryQueue.clear();
  } else {
    // R4: Same account signed back in — resume any 401-paused retry queue items
    void ensureRetryQueue().then((q) => q.resumeAfterAuth());
  }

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
      signal: AbortSignal.timeout(30_000),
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
      acceptedPullsCount: typeof data.acceptedPullsCount === 'number' ? data.acceptedPullsCount : data.report.pullsCount,
      omittedPullsCount: typeof data.omittedPullsCount === 'number' ? data.omittedPullsCount : 0,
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

// C4 / R5-A: Single shared safe-install guard used by both the in-app button and the system tray menu.
// Never interrupts an active boss pull or in-flight live upload.
async function performSafeUpdateInstall({ fromTray = false } = {}) {
  try {
    if (!autoUpdater || !app.isPackaged) {
      return { ok: false, error: 'Updater not active.' };
    }
    if (updateState.status !== 'downloaded') {
      return { ok: false, error: 'No downloaded update is ready to install yet.' };
    }
    if ((activeWatcher || dirWatcher || livePollTimer) && (isEncounterInProgress || isUploadingLive)) {
      const msg = 'Update paused — finish the current boss pull so your live combat log is not interrupted.';
      mainWindow?.webContents.send('combat:event', { type: 'warn', text: msg });
      if (fromTray && Notification.isSupported()) {
        new Notification({
          title: 'MythicLogs — Update Paused',
          body: "A boss pull or upload is currently in progress. Finish the pull first so your live log isn't interrupted, then click Restart & Install.",
        }).show();
      }
      return { ok: false, error: 'Finish the current pull and upload before installing the update.' };
    }
    // Wait briefly for any queued upload chain to settle (max 5s)
    await Promise.race([liveUploadChain.catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);

    // Resolve the downloaded NSIS installer path from update-downloaded event, helper internals, or pending cache folder
    let cachedInstallerPath =
      updateState.downloadedFile ||
      autoUpdater?.downloadedUpdateHelper?.file ||
      autoUpdater?.downloadedUpdateHelper?._file ||
      autoUpdater?.installerPath ||
      null;

    if ((!cachedInstallerPath || !fs.existsSync(cachedInstallerPath)) && process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || '';
      const pendingDir = localAppData ? path.join(localAppData, 'mythiclogs-uploader-updater', 'pending') : '';
      if (pendingDir && fs.existsSync(pendingDir)) {
        try {
          const exes = fs
            .readdirSync(pendingDir)
            .filter((f) => f.toLowerCase().endsWith('.exe'))
            .map((f) => {
              const full = path.join(pendingDir, f);
              return { full, mtime: fs.statSync(full).mtimeMs };
            })
            .sort((a, b) => b.mtime - a.mtime);
          if (exes.length > 0) cachedInstallerPath = exes[0].full;
        } catch {}
      }
    }

    // Re-verify the downloaded installer's SHA-512 hash immediately before launching it
    if (cachedInstallerPath && fs.existsSync(cachedInstallerPath) && updateState.expectedSha512) {
      const actualBuf = Buffer.from(
        crypto.createHash('sha512').update(fs.readFileSync(cachedInstallerPath)).digest('base64'),
        'utf8'
      );
      const expectedBuf = Buffer.from(String(updateState.expectedSha512).trim(), 'utf8');
      if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
        broadcastUpdateState({
          status: 'error',
          error: 'Update integrity check failed (installer hash mismatch). Please re-download the update.',
          expectedSha512: null,
        });
        return { ok: false, error: 'Update integrity check failed (installer hash mismatch).' };
      }
    }

    stopBnetPolling();
    stopWatcher();

    // Launch the NSIS installer FIRST — BEFORE closing the window or exiting Electron!
    // Closing mainWindow before shell.openPath triggers Electron's default window-all-closed -> app.quit()
    // which previously killed the process before the installer could spawn.
    if (process.platform === 'win32' && cachedInstallerPath && fs.existsSync(cachedInstallerPath)) {
      let launched = false;
      try {
        const openErr = await shell.openPath(cachedInstallerPath);
        if (!openErr) launched = true;
      } catch {}

      if (!launched) {
        try {
          const child = spawn('cmd.exe', ['/c', 'start', '""', cachedInstallerPath], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          });
          child.unref();
          launched = true;
        } catch (spawnErr) {
          console.error('Fallback installer spawn failed:', spawnErr);
        }
      }

      if (launched) {
        isQuitting = true;
        if (tray) {
          try { tray.destroy(); } catch {}
          tray = null;
        }
        setTimeout(() => {
          app.exit(0);
        }, 400);
        return { ok: true };
      }
    }

    // Fallback: let electron-updater handle quitAndInstall WITHOUT pre-closing mainWindow
    isQuitting = true;
    if (tray) {
      try { tray.destroy(); } catch {}
      tray = null;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.removeAllListeners('close');
    }
    setImmediate(() => {
      try {
        autoUpdater.quitAndInstall(false, true);
      } catch (err) {
        console.error('quitAndInstall failed:', err);
        shell.openExternal('https://github.com/MythicGamers/MythicLogs-Uploader/releases/latest/download/MythicLogs-Uploader-Setup.exe');
        app.exit(0);
      }
    });
    return { ok: true };
  } catch (err) {
    console.error('performSafeUpdateInstall failed:', err);
    return { ok: false, error: err?.message || 'Failed to launch update installer.' };
  }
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
              void performSafeUpdateInstall({ fromTray: true });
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
  currentSessionName =
    options.sessionName !== undefined ? String(options.sessionName || '').trim() : String(appSettings.sessionName || '').trim();
  autoUploadEnabled = options.autoUpload !== undefined ? options.autoUpload : appSettings.autoLogging;

  const safeStart = assertSafeLocalPathSync(filePath);
  if (!safeStart.ok) {
    updateTrayMenuFn?.(false);
    return { success: false, watching: false, error: safeStart.error };
  }
  filePath = safeStart.resolved;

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
      // #11 + R14: Recover automatically if Logs folder is renamed or temporarily unavailable
      dirWatcher.on('error', (err) => {
        console.warn('Directory watcher error:', err?.message || err);
        scheduleWatcherRestart(filePath, err?.message || 'Logs folder watcher error');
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
        scheduleWatcherRestart(filePath, err?.message || 'Combat log file watcher error');
      });
      watcherRestartBackoffMs = 2000;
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

// R14: Close broken watchers and auto-restart with exponential backoff
function scheduleWatcherRestart(targetFilePath, reason) {
  stopWatcher();
  mainWindow?.webContents.send('watcher:status', {
    watching: false,
    restarting: true,
    error: `${reason} — retrying automatically...`,
  });
  if (watcherRestartTimer) clearTimeout(watcherRestartTimer);
  const delay = watcherRestartBackoffMs;
  watcherRestartBackoffMs = Math.min(30000, watcherRestartBackoffMs * 2);
  watcherRestartTimer = setTimeout(() => {
    watcherRestartTimer = null;
    startWatcher({ filePath: targetFilePath, sessionName: currentSessionName, autoUpload: autoUploadEnabled });
  }, delay);
}

// R11: Fast priming for multi-GB logs — cheaply scan for zone + last unmatched ENCOUNTER_START byte offset,
// and only parse from that offset if a boss pull is currently in progress.
async function initLiveParser(filePath, primeBytes) {
  const generation = ++liveGeneration;
  liveReady = false;
  liveParser = null;
  liveRemainder = '';
  liveDecoder = new (require('string_decoder').StringDecoder)('utf8');
  isEncounterInProgress = false;
  try {
    const core = await import(pathToFileURL(path.join(__dirname, 'combatLogCore.mjs')).href);
    if (generation !== liveGeneration) return;

    let lastOpenEncounterOffset = -1;
    let lastZoneLine = '';
    let lastOpenChallengeLine = '';

    if (primeBytes > 0) {
      await new Promise((resolve) => {
        let offset = 0;
        let rest = Buffer.alloc(0);
        const stream = fs.createReadStream(filePath, { start: 0, end: primeBytes - 1, highWaterMark: 1024 * 1024 });
        stream.on('data', (chunk) => {
          const buf = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
          let lineStart = 0;
          for (let i = 0; i < buf.length; i++) {
            if (buf[i] === 0x0a) {
              const lineStr = buf.subarray(lineStart, i).toString('utf8');
              if (lineStr.includes('ZONE_CHANGE')) {
                lastZoneLine = lineStr;
              } else if (lineStr.includes('CHALLENGE_MODE_START,')) {
                lastOpenChallengeLine = lineStr;
              } else if (lineStr.includes('CHALLENGE_MODE_END,')) {
                lastOpenChallengeLine = '';
              } else if (lineStr.includes('ENCOUNTER_START')) {
                lastOpenEncounterOffset = offset + lineStart;
              } else if (lineStr.includes('ENCOUNTER_END')) {
                lastOpenEncounterOffset = -1;
              }
              lineStart = i + 1;
            }
          }
          offset += lineStart;
          rest = buf.subarray(lineStart);
        });
        stream.on('end', () => {
          liveRemainder = rest.toString('utf8');
          resolve();
        });
        stream.on('error', () => resolve());
      });
    }
    if (generation !== liveGeneration) return;

    const parser = core.createCombatLogParser({
      shouldIncludePull: () => true,
      shouldEmitPull: () => !livePriming,
      retainPulls: false,
      onPull: (pull) => {
        if (generation === liveGeneration) queueLivePull(pull, filePath);
      },
    });

    livePriming = true;
    if (lastZoneLine) parser.processLine(lastZoneLine);
    // U13: Recover mid-keystone context if live logging started mid-run, but mark run incomplete (excluded from rankings)
    if (lastOpenChallengeLine) {
      parser.processLine(lastOpenChallengeLine);
      parser.markActiveChallengeIncomplete?.();
    }

    // If a pull was already running when the app launched, parse ONLY from its ENCOUNTER_START offset
    if (lastOpenEncounterOffset >= 0 && lastOpenEncounterOffset < primeBytes) {
      isEncounterInProgress = true;
      await new Promise((resolve) => {
        let rest = '';
        const stream = fs.createReadStream(filePath, {
          encoding: 'utf8',
          start: lastOpenEncounterOffset,
          end: primeBytes - 1,
          highWaterMark: 512 * 1024,
        });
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
    // Pick up anything written while the file was being scanned.
    readNewLines(filePath);
  } catch (err) {
    console.error('Live parser failed to start:', err);
    mainWindow?.webContents.send('combat:event', { type: 'warn', text: 'Live logging could not start: ' + (err?.message || err) });
  }
}

// R4: Client generates live reportId once per session (and starts a new report whenever visibility changes)
function getOrCreateLiveReportId(filePath, sessionName, targetGuild, visibility = 'public') {
  const saved = appSettings.liveReport;
  const safeVis = String(visibility || 'public').toLowerCase();
  if (
    saved &&
    saved.id &&
    saved.filePath === filePath &&
    saved.sessionName === sessionName &&
    saved.guild === targetGuild &&
    saved.visibility === safeVis
  ) {
    return saved.id;
  }
  const newId = `ml-${crypto.randomBytes(6).toString('hex')}`;
  appSettings.liveReport = { id: newId, filePath, sessionName, guild: targetGuild, visibility: safeVis };
  saveSettings(appSettings);
  return newId;
}

async function sendLivePullItem(item) {
  const { pull, filePath, reportId, sessionName, guild, realm, region, raidMode, visibility, logDate } = item;
  const outcome = pull.isKill ? 'Defeated (Kill)' : `Wipe at ${pull.wipePercentage ?? '?'}%`;
  if (!appSettings.uploaderToken) {
    return { ok: false, status: 401, error: 'Sign in with Battle.net to log live.' };
  }
  isUploadingLive = true;
  try {
    const res = await fetch(`${SITE_BASE_URL}/api/desktop/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${appSettings.uploaderToken}` },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        reportId,
        reportTitle: sessionName,
        guild,
        realm,
        region,
        raidMode,
        visibility,
        livePull: pull,
        liveMeta: {
          zone: pull.zoneName,
          date: logDate,
        },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.report?.id) {
      return { ok: false, status: res.status, error: data.error || `HTTP ${res.status}` };
    }

    const confirmedId = data.report.id;
    const reportUrl = `${SITE_BASE_URL}/report/${encodeURIComponent(confirmedId)}`;
    const record = {
      id: confirmedId,
      title: sessionName,
      fileName: path.basename(filePath || 'WoWCombatLog.txt'),
      guild,
      certifiedIdentity: data.certifiedIdentity || '',
      raidMode,
      visibility,
      pullsCount: data.report.pullsCount,
      killsCount: data.report.killsCount,
      reportUrl,
      uploadedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    const existingUploads = Array.isArray(appSettings.recentUploads) ? appSettings.recentUploads : [];
    appSettings.recentUploads = [record, ...existingUploads.filter((u) => u.id !== confirmedId)].slice(0, 20);
    saveSettings(appSettings);

    mainWindow?.webContents.send('combat:fight-uploaded', {
      pullNumber: pull.pullNumber,
      bossName: pull.bossName,
      difficulty: pull.difficulty,
      isKill: pull.isKill,
      outcome,
      guild,
      sessionName,
      time: new Date().toLocaleTimeString(),
      reportUrl,
    });
    mainWindow?.webContents.send('combat:event', { type: 'info', text: `Live report updated (${data.report.pullsCount} pulls): ${reportUrl}` });

    if (Notification.isSupported()) {
      new Notification({
        title: pull.isKill ? `${pull.bossName} Defeated!` : `${pull.bossName} — ${outcome}`,
        body: `Pull #${pull.pullNumber} added to the live report (${guild})`,
      }).show();
    }
    return { ok: true, status: 200 };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : 'network error' };
  } finally {
    isUploadingLive = false;
  }
}

function resolveAutoSessionTitle(pull) {
  const isMplus =
    String(pull?.difficulty || '').toLowerCase() === 'mythic+' ||
    Boolean(pull?.isMythicPlusRun) ||
    Number(pull?.keystoneLevel || 0) > 0;
  if (isMplus) {
    const dungeon = String(pull?.dungeonName || pull?.zoneName || pull?.bossName || 'Mythic+ Dungeon').trim();
    const keyLvl = Number(pull?.keystoneLevel || 0);
    return keyLvl > 0 ? `${dungeon} (+${keyLvl})` : dungeon;
  }
  return resolveRaidZoneFromBoss(pull?.bossName || '') || pull?.zoneName || pull?.bossName || 'Raid Report';
}

function autoSwitchLiveMode(kind, label = '') {
  if (kind !== 'raid' && kind !== 'mythic-plus') return;
  if (lastDetectedLiveKind === kind) return;
  lastDetectedLiveKind = kind;

  if (kind === 'mythic-plus') {
    const nextMode = 'Mythic+ Keystones (Season 2)';
    const nextGuildKey = 'personal';
    const changed = appSettings.selectedRaidMode !== nextMode || appSettings.selectedGuildKey !== nextGuildKey;
    appSettings.selectedRaidMode = nextMode;
    appSettings.selectedGuildKey = nextGuildKey;
    if (changed) saveSettings(appSettings);
    mainWindow?.webContents.send('combat:mode-detected', {
      kind: 'mythic-plus',
      selectedGuildKey: nextGuildKey,
      raidMode: nextMode,
      label,
    });
    mainWindow?.webContents.send('combat:event', {
      type: 'info',
      text: `Auto-switched to Mythic+ Keystones (Personal Log)${label ? ` — ${label}` : ''}.`,
    });
  } else {
    const guilds = Array.isArray(appSettings.certifiedGuilds) ? appSettings.certifiedGuilds : [];
    const currentKey = String(appSettings.selectedGuildKey || '').trim();
    const explicitGuild = guilds.find((g) => g && g.canUpload && g.key === currentKey);
    const hasExplicitChoice = currentKey === 'personal' || Boolean(explicitGuild);
    const firstGuild = guilds.find((g) => g && g.canUpload);
    const resolvedGuild = hasExplicitChoice ? explicitGuild || null : firstGuild || null;
    const nextGuildKey = hasExplicitChoice
      ? currentKey
      : firstGuild
        ? firstGuild.key
        : 'personal';
    const currentModeIsMplus = String(appSettings.selectedRaidMode || '').toLowerCase().includes('mythic+');
    const nextMode =
      !currentModeIsMplus && appSettings.selectedRaidMode
        ? appSettings.selectedRaidMode
        : (resolvedGuild && Array.isArray(resolvedGuild.raidModes) && resolvedGuild.raidModes.find((m) => !String(m).toLowerCase().includes('mythic+'))) ||
          'Primary Progression (Mythic)';
    const changed = appSettings.selectedRaidMode !== nextMode || appSettings.selectedGuildKey !== nextGuildKey;
    appSettings.selectedRaidMode = nextMode;
    appSettings.selectedGuildKey = nextGuildKey;
    if (changed) saveSettings(appSettings);
    mainWindow?.webContents.send('combat:mode-detected', {
      kind: 'raid',
      selectedGuildKey: nextGuildKey,
      raidMode: nextMode,
      label,
    });
    mainWindow?.webContents.send('combat:event', {
      type: 'info',
      text: `Auto-switched to Raid mode${resolvedGuild ? ` (<${resolvedGuild.guildName}>)` : ' (Personal Log)'}${label ? ` — ${label}` : ''}.`,
    });
  }
}

function queueLivePull(pull, filePath) {
  isEncounterInProgress = false;
  liveUploadChain = liveUploadChain
    .then(async () => {
      if (!autoUploadEnabled) return;
      const isMplusPull =
        String(pull?.difficulty || '').toLowerCase() === 'mythic+' ||
        Boolean(pull?.isMythicPlusRun) ||
        Number(pull?.keystoneLevel || 0) > 0;
      const raid = resolveRaidZoneFromBoss(pull.bossName);
      if (raid) pull.zoneName = raid;
      autoSwitchLiveMode(isMplusPull ? 'mythic-plus' : 'raid', isMplusPull ? (pull.dungeonName || pull.zoneName || '') : (raid || pull.zoneName || pull.bossName || ''));
      const certGuild = getActiveCertifiedGuild();
      const targetGuild = certGuild ? certGuild.guildName : 'Personal Log';
      const targetRealm = certGuild ? certGuild.realm : '';
      const targetRegion = certGuild ? certGuild.region : appSettings.currentRegion || 'EU';
      pull.players.forEach((pl) => {
        if (!pl.realm) pl.realm = targetRealm || '';
      });
      const effectiveTitle = String(currentSessionName || '').trim() || resolveAutoSessionTitle(pull);
      const reportId = getOrCreateLiveReportId(
        filePath,
        effectiveTitle,
        targetGuild,
        appSettings.selectedVisibility
      );
      const logDate = ((liveParser && liveParser.logDate) || new Date()).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
      const item = {
        pull,
        filePath,
        reportId,
        sessionName: effectiveTitle,
        guild: targetGuild,
        realm: targetRealm,
        region: targetRegion,
        raidMode: appSettings.selectedRaidMode,
        visibility: appSettings.selectedVisibility,
        logDate,
        accountKey: (appSettings.battleTag || '').toLowerCase(),
      };
      const q = await ensureRetryQueue();
      q.enqueue(item);
      await q.flush();
    })
    .catch((err) => {
      console.error('Live pull queue error:', err);
    });
}

function stopWatcher() {
  liveGeneration++;
  liveReady = false;
  liveParser = null;
  isEncounterInProgress = false;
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
  if (clean === '8') return 'Mythic+';
  return 'Unknown';
}

// Read new appended lines and detect encounters
function readNewLines(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    // Until the existing part of the file has been read, leave new data where it is.
    if (!liveReady) return;
    const stats = fs.statSync(filePath);
    if (stats.size < currentFileOffset) {
      // Log was truncated/rotated; seek to new end instead of re-reading and re-uploading old pulls.
      currentFileOffset = stats.size;
      liveRemainder = '';
      return;
    }

    if (stats.size > currentFileOffset) {
      const CHUNK_SIZE = 2 * 1024 * 1024;
      const fd = fs.openSync(filePath, 'r');
      const lines = [];
      try {
        while (currentFileOffset < stats.size) {
          const toRead = Math.min(CHUNK_SIZE, stats.size - currentFileOffset);
          const buffer = Buffer.allocUnsafe(toRead);
          const bytesRead = fs.readSync(fd, buffer, 0, toRead, currentFileOffset);
          if (bytesRead <= 0) break;
          currentFileOffset += bytesRead;
          const slice = bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead);
          const chunk = liveRemainder + (liveDecoder ? liveDecoder.write(slice) : slice.toString('utf8'));
          const partLines = chunk.split('\n');
          liveRemainder = partLines.pop() || '';
          for (const l of partLines) lines.push(l);
        }
      } finally {
        fs.closeSync(fd);
      }

      for (const line of lines) {
        if (!line.trim()) continue;
        if (liveParser) {
          try {
            liveParser.processLine(line);
          } catch (lineErr) {
            console.warn('[liveParser] skipped malformed combat log line:', lineErr?.message || lineErr);
          }
        }

        if (line.includes('CHALLENGE_MODE_START,')) {
          const spaceIdx = line.indexOf('  ');
          const payload = spaceIdx > 0 ? line.slice(spaceIdx + 2) : line;
          const parts = splitCsvFields(payload.replace(/\[[^\]]*\]/, ''));
          const dungeonName = parts[1]?.replace(/"/g, '').trim() || 'Mythic+ Dungeon';
          const keyLevel = parseInt(parts[4]?.trim() || '0', 10) || 0;
          const label = keyLevel > 0 ? `${dungeonName} (+${keyLevel})` : dungeonName;
          autoSwitchLiveMode('mythic-plus', label);

          safeSend('combat:fight-start', {
            bossName: label,
            difficulty: 'Mythic+',
            time: new Date().toLocaleTimeString(),
            raw: line,
          });

          if (Notification.isSupported()) {
            new Notification({
              title: `Keystone Started: ${label}`,
              body: `Mythic+ • Streaming to: ${currentSessionName || label}`,
              silent: true,
            }).show();
          }
        }

        if (line.includes('ENCOUNTER_START')) {
          isEncounterInProgress = true;
          const spaceIdx = line.indexOf('  ');
          const payload = spaceIdx > 0 ? line.slice(spaceIdx + 2) : line;
          const parts = splitCsvFields(payload);
          const bossName = parts[2]?.replace(/"/g, '').trim() || 'Unknown Boss';
          const diffId = parseInt(parts[3]?.trim() || '0', 10) || 0;
          const difficultyText = difficultyLabelFromId(parts[3]);
          if (diffId === 8) {
            autoSwitchLiveMode('mythic-plus', bossName);
          } else if (diffId === 14 || diffId === 15 || diffId === 16 || diffId === 17) {
            autoSwitchLiveMode('raid', resolveRaidZoneFromBoss(bossName) || bossName);
          }

          safeSend('combat:fight-start', {
            bossName,
            difficulty: difficultyText,
            time: new Date().toLocaleTimeString(),
            raw: line,
          });

          if (Notification.isSupported()) {
            new Notification({
              title: `Encounter Started: ${bossName}`,
              body: `${difficultyText} • Streaming to: ${currentSessionName || resolveRaidZoneFromBoss(bossName) || bossName}`,
              silent: true,
            }).show();
          }
        }

        if (line.includes('ENCOUNTER_END')) {
          isEncounterInProgress = false;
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
    let openChallenge = null;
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
          const spaceIdx = line.indexOf('  ');
          const payload = spaceIdx > 0 ? line.slice(spaceIdx + 2) : line;
          const zParts = splitCsvFields(payload);
          const candidateZone = zParts[2]?.replace(/"/g, '').trim();
          if (candidateZone && !isIgnoredZoneName(candidateZone)) {
            latestZone = candidateZone;
          }
        }
        if (line.includes('CHALLENGE_MODE_START,')) {
          const spaceIdx = line.indexOf('  ');
          const timePart = spaceIdx > 0 ? line.slice(0, spaceIdx).trim() : '';
          const payload = spaceIdx > 0 ? line.slice(spaceIdx + 2) : line;
          const parts = splitCsvFields(payload.replace(/\[[^\]]*\]/, ''));
          const dungeonName = parts[1]?.replace(/"/g, '').trim() || latestZone || 'Mythic+ Dungeon';
          const challengeModeId = parts[3]?.trim() || '0';
          const keystoneLevel = parseInt(parts[4]?.trim() || '0', 10) || 0;
          if (!isIgnoredZoneName(dungeonName)) {
            latestZone = dungeonName;
            if (!encounterZone) encounterZone = dungeonName;
          }
          openChallenge = {
            challengeModeId,
            dungeonName,
            keystoneLevel,
            startTime: timePart.split(' ')[1]?.split('.')[0] || timePart || '00:00:00',
          };
        } else if (line.includes('CHALLENGE_MODE_END,')) {
          if (!openChallenge) continue;
          const spaceIdx = line.indexOf('  ');
          const timePart = spaceIdx > 0 ? line.slice(0, spaceIdx).trim() : '';
          const payload = spaceIdx > 0 ? line.slice(spaceIdx + 2) : line;
          const parts = splitCsvFields(payload);
          const totalTimeMs = parseInt(parts[4]?.trim() || '0', 10) || 0;
          if (totalTimeMs <= 0) continue; // Ignore Blizzard's zeroed pre-key CHALLENGE_MODE_END
          const success = parts[2]?.trim() === '1';
          const keystoneLevel = parseInt(parts[3]?.trim() || '0', 10) || openChallenge.keystoneLevel;
          const totalSec = Math.max(1, Math.round(totalTimeMs / 1000));
          const mins = Math.floor(totalSec / 60);
          const secs = totalSec % 60;
          const durationFormatted = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
          const runLabel = keystoneLevel > 0
            ? `${openChallenge.dungeonName} (+${keystoneLevel} ${success ? 'Timed' : 'Depleted'})`
            : `${openChallenge.dungeonName} (Mythic+)`;

          encounters.push({
            id: `enc-${encounters.length + 1}-${openChallenge.challengeModeId}`,
            pullNumber: encounters.length + 1,
            bossName: runLabel,
            difficulty: 'Mythic+',
            groupSize: 5,
            isKill: success,
            durationFormatted,
            startTime: openChallenge.startTime || timePart.split(' ')[1]?.split('.')[0] || '--:--',
          });
          openChallenge = null;
        }
        if (line.includes('ENCOUNTER_START')) {
          const spaceIdx = line.indexOf('  ');
          const timePart = spaceIdx > 0 ? line.slice(0, spaceIdx).trim() : '';
          const payload = spaceIdx > 0 ? line.slice(spaceIdx + 2) : line;
          const parts = splitCsvFields(payload);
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
          const parts = splitCsvFields(payload);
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
      for (let i = 0; i < lines.length; i++) {
        try {
          parser.processLine(lines[i]);
        } catch {
          // Skip malformed line so the rest of the chunk still parses cleanly
        }
      }
    });

    stream.on('end', () => {
      if (remainder) {
        try {
          parser.processLine(remainder);
        } catch {
          // ignore malformed trailing line
        }
      }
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
      signal: AbortSignal.timeout(15_000),
    });
    const data = await readSafeJson(res);
    if (!res.ok || !data) {
      return {
        ok: false,
        error: data?.error || 'MythicLogs certification service is updating — please try again in a few seconds.',
      };
    }
    const deviceCode = data.deviceCode;
    const userCode = data.userCode || '';
    if (!deviceCode) {
      return { ok: false, error: 'Missing device handshake code from server.' };
    }

    // U9: Only put the short userCode in the browser URL — never expose the secret deviceCode
    const authUrl = `${SITE_BASE_URL}/?desktop_link=${encodeURIComponent(userCode || '1')}`;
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

    return { ok: true, polling: true, userCode };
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
  // R2: Revoke desktop token on server (leaves web sessions intact)
  if (appSettings.uploaderToken) {
    fetch(`${SITE_BASE_URL}/api/bnet/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${appSettings.uploaderToken}` },
    }).catch(() => {});
  }
  // R4: Clear retry queue & liveReport when logging out
  if (retryQueue) retryQueue.clear();
  appSettings.liveReport = null;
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
  if (safePatch.logPath !== undefined) {
    // R12: Validate logPath is a safe local path (no UNC / device prefixes)
    const safeLog = assertSafeLocalPathSync(safePatch.logPath);
    if (!safeLog.ok) {
      delete safePatch.logPath;
    } else {
      safePatch.logPath = safeLog.resolved;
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

ipcMain.handle('app:detect-wow-path', (_event, opts) => {
  // U6: Do not overwrite a valid user-configured custom path unless explicitly requested
  const saved = String(appSettings.logPath || '').trim();
  const force = Boolean(opts && opts.force);
  if (!force && saved && !isUncPath(saved)) {
    const savedDir = saved.toLowerCase().endsWith('.txt') || saved.toLowerCase().endsWith('.log') ? path.dirname(saved) : saved;
    if (fs.existsSync(saved) || fs.existsSync(savedDir)) {
      const exists = fs.existsSync(saved);
      const sizeBytes = exists ? fs.statSync(saved).size : 0;
      return { autoDetected: false, path: saved, exists, folderExists: true, sizeBytes, source: 'Saved Path' };
    }
  }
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
  const safe = assertSafeLocalPathSync(filePath || appSettings.logPath);
  if (!safe.ok) return { success: false, error: safe.error };
  return inspectLogFile(safe.resolved);
});

ipcMain.handle('app:upload-log-file', async (_event, payload) => {
  const safeTarget = assertSafeLocalPathSync(payload?.filePath || appSettings.logPath);
  if (!safeTarget.ok) {
    return { success: false, error: safeTarget.error };
  }
  const targetPath = safeTarget.resolved;
  if (!fs.existsSync(targetPath)) {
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

    const MAX_REPORT_PULLS = 250;
    if (parsedReport.pulls.length > MAX_REPORT_PULLS) {
      mainWindow?.webContents.send('combat:event', {
        type: 'warning',
        text: `Report has ${parsedReport.pulls.length} fights; server limit is ${MAX_REPORT_PULLS} per report (${parsedReport.pulls.length - MAX_REPORT_PULLS} will be omitted).`,
      });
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
    const acceptedPullsCount =
      typeof verifyRes.acceptedPullsCount === 'number'
        ? verifyRes.acceptedPullsCount
        : verifyRes.serverReport.pullsCount ?? parsedReport.pulls.length;
    const omittedPullsCount =
      typeof verifyRes.omittedPullsCount === 'number'
        ? verifyRes.omittedPullsCount
        : Math.max(0, parsedReport.pulls.length - acceptedPullsCount);
    const record = {
      id: confirmedId,
      title,
      fileName: path.basename(targetPath),
      guild: targetGuildName,
      certifiedIdentity: verifyRes.certifiedIdentity || '',
      raidMode,
      visibility,
      pullsCount: acceptedPullsCount,
      omittedPullsCount,
      killsCount: verifyRes.serverReport.killsCount ?? killsInSelection,
      sizeBytes: inspected.sizeBytes,
      reportUrl: `${SITE_BASE_URL}/report/${encodeURIComponent(confirmedId)}`,
      uploadedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    const existingUploads = Array.isArray(appSettings.recentUploads) ? appSettings.recentUploads : [];
    appSettings.recentUploads = [record, ...existingUploads].slice(0, 20);
    saveSettings(appSettings);

    mainWindow?.webContents.send('upload:progress', {
      percent: 100,
      stage:
        omittedPullsCount > 0
          ? `Upload complete (${acceptedPullsCount} fights saved, ${omittedPullsCount} omitted due to 250-fight limit).`
          : 'Upload complete!',
    });
    return {
      success: true,
      report: record,
      acceptedPullsCount,
      omittedPullsCount,
      warning:
        omittedPullsCount > 0
          ? `Only the first ${acceptedPullsCount} fights were saved (${omittedPullsCount} omitted due to the 250-fight per-report limit).`
          : undefined,
    };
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
  if (isEncounterInProgress) {
    return { success: false, error: 'Cannot split the combat log while an encounter is in progress. Wait for the fight to finish.' };
  }
  const target = filePath || appSettings.logPath;
  if (!isAllowedCombatLogPath(target)) {
    return { success: false, error: 'Split is only allowed on WoWCombatLog*.txt files inside your configured Logs folder.' };
  }
  return splitLogFile(target);
});

ipcMain.handle('app:purge-log-file', (_event, filePath) => {
  if (isEncounterInProgress) {
    return { success: false, error: 'Cannot purge the combat log while an encounter is in progress. Wait for the fight to finish.' };
  }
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

ipcMain.handle('app:clear-recent-uploads', () => {
  // R17: Dedicated IPC so "Clear history" persists across restarts
  appSettings.recentUploads = [];
  saveSettings(appSettings);
  return { success: true };
});

ipcMain.handle('app:open-folder', (_event, targetPath) => {
  const resolved = targetPath || appSettings.logPath;
  if (!resolved) return { success: false, error: 'No path configured.' };
  // #20 + U17: Reject UNC paths and restrict folder opening to the configured WoW Logs directory
  if (isUncPath(resolved)) {
    return { success: false, error: 'Network (UNC) paths are not allowed.' };
  }
  const configuredDir = path.resolve(
    (appSettings.logPath || '').toLowerCase().endsWith('.txt') || (appSettings.logPath || '').toLowerCase().endsWith('.log')
      ? path.dirname(appSettings.logPath)
      : appSettings.logPath || ''
  );
  const absResolved = path.resolve(resolved);
  const rel = path.relative(configuredDir, absResolved);
  if (configuredDir && (rel.startsWith('..') || path.isAbsolute(rel))) {
    return { success: false, error: 'Opening folders outside your configured WoW Logs directory is not allowed.' };
  }
  const dir = absResolved.toLowerCase().endsWith('.txt') || absResolved.toLowerCase().endsWith('.log')
    ? path.dirname(absResolved)
    : absResolved;
  if (fs.existsSync(absResolved) && fs.statSync(absResolved).isFile()) {
    shell.showItemInFolder(absResolved);
    return { success: true, opened: absResolved };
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

ipcMain.handle('updater:install', async () => {
  return performSafeUpdateInstall({ fromTray: false });
});

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'mythiclogs.com',
  'www.mythiclogs.com',
  'mythicpass.com',
  'www.mythicpass.com',
  'mythicranked.com',
  'www.mythicranked.com',
  'mythicrecruit.com',
  'www.mythicrecruit.com',
  'mythiccheck.com',
  'www.mythiccheck.com',
  'mythichunt.com',
  'www.mythichunt.com',
  'github.com',
  'discord.gg',
  'discord.com',
]);

ipcMain.handle('app:open-external', (_event, url) => {
  // #20 + U17: Allow only trusted https:// hosts
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    if (!ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    shell.openExternal(parsed.toString());
    return true;
  } catch {
    return false;
  }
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
      setTimeout(() => {
        void ensureRetryQueue().then((q) => q.flush());
      }, 6000);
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
