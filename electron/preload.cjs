const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: process.platform,
  getPathForFile: (file) => (webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(file) : file?.path || ''),

  // Window & process management
  minimizeWindow: () => ipcRenderer.send('window:minimize'),
  maximizeWindow: () => ipcRenderer.send('window:maximize'),
  closeWindow: () => ipcRenderer.send('window:close'),
  quitApp: () => ipcRenderer.send('window:quit'),

  // Settings & Preferences (Windows Startup, Start Minimized, Minimize on Close)
  getSettings: () => ipcRenderer.invoke('app:get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('app:save-settings', settings),
  setStartupSettings: (openAtLogin, openMinimized) =>
    ipcRenderer.invoke('app:set-startup-settings', { openAtLogin, openMinimized }),
  setMinimizeOnClose: (enabled) => ipcRenderer.invoke('app:set-minimize-on-close', enabled),

  // Battle.net Guild Uploader Certification
  startBnetAuth: () => ipcRenderer.invoke('auth:start-bnet'),
  cancelBnetAuth: () => ipcRenderer.invoke('auth:cancel-bnet'),
  applyUploaderToken: (token) => ipcRenderer.invoke('auth:apply-token', token),
  refreshCertification: () => ipcRenderer.invoke('auth:refresh'),
  logoutBnet: () => ipcRenderer.invoke('auth:logout'),

  // Automatic WoW Logs Path Detection & Browse
  detectWoWPath: () => ipcRenderer.invoke('app:detect-wow-path'),
  browseForLogFile: () => ipcRenderer.invoke('app:browse-log-file'),
  browseForLogFolder: () => ipcRenderer.invoke('app:browse-log-folder'),

  // Manual Combat Log Inspection & Upload
  inspectLogFile: (filePath) => ipcRenderer.invoke('app:inspect-log-file', filePath),
  uploadLogFile: (payload) => ipcRenderer.invoke('app:upload-log-file', payload),

  // Real-time Auto-Logging & Session Ingestion
  startWatcher: (options) => ipcRenderer.invoke('watcher:start', options),
  stopWatcher: () => ipcRenderer.invoke('watcher:stop'),
  updateSessionName: (sessionName) => ipcRenderer.invoke('watcher:update-session-name', sessionName),

  // Log File Maintenance
  splitLogFile: (filePath) => ipcRenderer.invoke('app:split-log-file', filePath),
  purgeLogFile: (filePath) => ipcRenderer.invoke('app:purge-log-file', filePath),
  clearRecentUploads: () => ipcRenderer.invoke('app:clear-recent-uploads'),
  openFolder: (dirPath) => ipcRenderer.invoke('app:open-folder', dirPath),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),

  // Auto-Updater (GitHub Releases)
  getUpdateState: () => ipcRenderer.invoke('updater:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  installUpdate: () => ipcRenderer.invoke('updater:install'),
  onUpdateStatus: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('update:status', handler);
    return () => ipcRenderer.removeListener('update:status', handler);
  },

  // Event Listeners from Main Process
  onAuthUpdated: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('auth:updated', handler);
    return () => ipcRenderer.removeListener('auth:updated', handler);
  },
  onWatcherStatus: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('watcher:status', handler);
    return () => ipcRenderer.removeListener('watcher:status', handler);
  },
  onUploadProgress: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('upload:progress', handler);
    return () => ipcRenderer.removeListener('upload:progress', handler);
  },
  onCombatLogEvent: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('combat:event', handler);
    return () => ipcRenderer.removeListener('combat:event', handler);
  },
  onFightStart: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('combat:fight-start', handler);
    return () => ipcRenderer.removeListener('combat:fight-start', handler);
  },
  onFightUploaded: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('combat:fight-uploaded', handler);
    return () => ipcRenderer.removeListener('combat:fight-uploaded', handler);
  },
  onModeDetected: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('combat:mode-detected', handler);
    return () => ipcRenderer.removeListener('combat:mode-detected', handler);
  },
  onTrayAction: (callback) => {
    const handler = (_event, value) => callback(value);
    ipcRenderer.on('tray:action', handler);
    return () => ipcRenderer.removeListener('tray:action', handler);
  },
});
