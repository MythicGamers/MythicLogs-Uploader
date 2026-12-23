import React, { useState, useEffect, useMemo } from 'react';
import {
  Activity,
  Upload,
  HardDrive,
  Settings,
  FolderOpen,
  RefreshCw,
  Scissors,
  Trash2,
  ExternalLink,
  FileEdit,
  Terminal,
  ShieldCheck,
  Play,
  Pause,
  FileText,
  Power,
  Minus,
  Square,
  X,
  Check,
  AlertCircle,
  Loader2,
  Globe,
  Lock,
  Link2,
  LogOut,
  KeyRound,
  Download,
} from 'lucide-react';
import { MythicLogsLogo } from './MythicLogsLogo';

interface LogEntry {
  id: string;
  time: string;
  type: 'info' | 'start' | 'kill' | 'wipe' | 'success' | 'warn';
  text: string;
}

interface DetectedEncounter {
  id: string;
  pullNumber: number;
  bossName: string;
  difficulty: string;
  groupSize: number;
  isKill: boolean;
  durationFormatted: string;
  startTime: string;
}

interface InspectedLogFile {
  success: boolean;
  filePath?: string;
  fileName?: string;
  sizeBytes?: number;
  lastModified?: string;
  lineCount?: number;
  zoneName?: string;
  encounters?: DetectedEncounter[];
  error?: string;
}

interface CertifiedGuildInfo {
  key: string;
  guildName: string;
  realm: string;
  region: string;
  characterName: string;
  characterClass?: string;
  rankIndex: number;
  rankName: string;
  canUpload: boolean;
  isGuildMaster?: boolean;
  armoryVerified?: boolean;
  raidModes?: string[];
}

interface UploadedReportRecord {
  id: string;
  title: string;
  fileName: string;
  guild: string;
  certifiedIdentity?: string;
  raidMode: string;
  visibility: string;
  pullsCount: number;
  killsCount: number;
  sizeBytes: number;
  reportUrl?: string;
  uploadedAt: string;
}

interface ActivityFeedItem {
  id: string;
  title: string;
  subtitle: string;
  status: 'kill' | 'wipe' | 'upload';
  time: string;
}

interface AuthUpdatedPayload {
  authenticated?: boolean;
  pollingExpired?: boolean;
  battleTag?: string;
  certifiedGuilds?: CertifiedGuildInfo[];
  selectedGuildKey?: string;
  selectedRaidMode?: string;
}

interface UpdateStatePayload {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error';
  currentVersion?: string;
  version?: string | null;
  percent?: number;
  error?: string | null;
}

interface ElectronBridge {
  isElectron?: boolean;
  getPathForFile?: (file: File) => string;
  minimizeWindow?: () => void;
  maximizeWindow?: () => void;
  closeWindow?: () => void;
  quitApp?: () => void;
  getSettings?: () => Promise<Record<string, unknown>>;
  saveSettings?: (s: Record<string, unknown>) => Promise<Record<string, unknown>>;
  setStartupSettings?: (openAtLogin: boolean, openMinimized: boolean) => Promise<{ success: boolean }>;
  setMinimizeOnClose?: (enabled: boolean) => Promise<{ success: boolean }>;
  startBnetAuth?: () => Promise<{ ok: boolean; polling?: boolean; userCode?: string; error?: string }>;
  cancelBnetAuth?: () => Promise<{ ok: boolean }>;
  applyUploaderToken?: (token: string) => Promise<{
    ok: boolean;
    error?: string;
    battleTag?: string;
    certifiedGuilds?: CertifiedGuildInfo[];
    selectedGuildKey?: string;
    selectedRaidMode?: string;
  }>;
  refreshCertification?: () => Promise<{
    ok: boolean;
    authenticated?: boolean;
    expired?: boolean;
    error?: string;
    battleTag?: string;
    certifiedGuilds?: CertifiedGuildInfo[];
    selectedGuildKey?: string;
    selectedRaidMode?: string;
  }>;
  logoutBnet?: () => Promise<{ ok: boolean }>;
  detectWoWPath?: () => Promise<{
    path: string;
    exists: boolean;
    folderExists?: boolean;
    sizeBytes?: number;
    autoDetected: boolean;
    source: string;
  }>;
  browseForLogFile?: () => Promise<string | null>;
  browseForLogFolder?: () => Promise<string | null>;
  inspectLogFile?: (filePath?: string) => Promise<InspectedLogFile>;
  uploadLogFile?: (payload: {
    filePath: string;
    reportTitle: string;
    guildKey: string;
    raidMode: string;
    visibility: string;
    selectedIds: string[];
  }) => Promise<{ success: boolean; report?: UploadedReportRecord; error?: string }>;
  startWatcher?: (opts?: { filePath?: string; sessionName?: string; autoUpload?: boolean }) => Promise<{
    success: boolean;
    watching?: boolean;
    mode?: string;
    filePath?: string;
    fileSize?: number;
    message?: string;
    error?: string;
  }>;
  stopWatcher?: () => Promise<{ success: boolean; watching: boolean }>;
  updateSessionName?: (name: string) => Promise<{ success: boolean; sessionName: string }>;
  splitLogFile?: (filePath: string) => Promise<{ success: boolean; archivedPath?: string; error?: string }>;
  purgeLogFile?: (filePath: string) => Promise<{ success: boolean; error?: string }>;
  clearRecentUploads?: () => Promise<{ success: boolean }>;
  openFolder?: (dirPath: string) => Promise<{ success: boolean; opened?: string; error?: string }>;
  openExternal?: (url: string) => Promise<boolean>;
  getUpdateState?: () => Promise<UpdateStatePayload>;
  checkForUpdates?: () => Promise<{ ok: boolean; state?: UpdateStatePayload; error?: string }>;
  installUpdate?: () => Promise<{ ok: boolean; error?: string }>;
  onUpdateStatus?: (cb: (state: UpdateStatePayload) => void) => (() => void) | void;
  onAuthUpdated?: (cb: (data: AuthUpdatedPayload) => void) => (() => void) | void;
  onWatcherStatus?: (cb: (status: { watching: boolean; mode?: string; fileSize?: number }) => void) => (() => void) | void;
  onUploadProgress?: (cb: (prog: { percent: number; stage: string }) => void) => (() => void) | void;
  onCombatLogEvent?: (cb: (ev: { type?: LogEntry['type']; text: string }) => void) => (() => void) | void;
  onFightStart?: (cb: (data: { bossName: string; difficulty?: string; time?: string }) => void) => (() => void) | void;
  onFightUploaded?: (cb: (data: {
    bossName: string;
    difficulty?: string;
    isKill: boolean;
    outcome: string;
    guild?: string;
    sessionName?: string;
    time?: string;
  }) => void) => (() => void) | void;
  onModeDetected?: (cb: (data: {
    kind: 'raid' | 'mythic-plus';
    selectedGuildKey?: string;
    raidMode?: string;
    label?: string;
  }) => void) => (() => void) | void;
}

function getElectron(): ElectronBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { electronAPI?: ElectronBridge }).electronAPI;
}

function formatBytes(bytes = 0): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const DEFAULT_RAID_MODES = [
  'Primary Progression (Mythic)',
  'Heroic / Farm Raid',
  'Normal Raid',
  'Alt & Social Raid',
];

type NavTab = 'live' | 'upload' | 'setup' | 'settings';

const dragRegionStyle = { WebkitAppRegion: 'drag' } as React.CSSProperties;
const noDragStyle = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;

export const DesktopAppView: React.FC = () => {
  const [activeTab, setActiveTab] = useState<NavTab>('live');

  // Live session state
  const [sessionName, setSessionName] = useState('');
  const [isEditingSession, setIsEditingSession] = useState(false);
  const [tempSessionName, setTempSessionName] = useState(sessionName);
  const [isWatching, setIsWatching] = useState(false);
  const [watchMode, setWatchMode] = useState<'file' | 'directory-wait' | 'idle'>('idle');
  const [activeLogSize, setActiveLogSize] = useState(0);

  // Battle.net Guild Certification state
  const [battleTag, setBattleTag] = useState('');
  const [certifiedGuilds, setCertifiedGuilds] = useState<CertifiedGuildInfo[]>([]);
  const [selectedGuildKey, setSelectedGuildKey] = useState<string>('personal');
  const [isPollingBnet, setIsPollingBnet] = useState(false);
  const [bnetUserCode, setBnetUserCode] = useState('');
  const [isRefreshingAuth, setIsRefreshingAuth] = useState(false);
  const [showKeyInput, setShowKeyInput] = useState(false);
  const [uploaderKeyDraft, setUploaderKeyDraft] = useState('');
  const [authNotice, setAuthNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Launcher left-dock configuration (synced between Live & Manual Upload)
  const [raidMode, setRaidMode] = useState(DEFAULT_RAID_MODES[0]);
  const [visibility, setVisibility] = useState<'public' | 'unlisted' | 'private'>('public');

  const [openAtLogin, setOpenAtLogin] = useState(true);
  const [openMinimized, setOpenMinimized] = useState(false);
  const [minimizeOnClose, setMinimizeOnClose] = useState(true);
  const [autoLogging, setAutoLogging] = useState(true);

  // WoW Log Path (managed under WoW Setup tab)
  const defaultPath = 'C:\\Program Files (x86)\\World of Warcraft\\_retail_\\Logs\\WoWCombatLog.txt';
  const [logPath, setLogPath] = useState(defaultPath);
  const [pathSource, setPathSource] = useState('Scanning...');
  const [isAutoDetected, setIsAutoDetected] = useState(false);
  const [isScanning, setIsScanning] = useState(false);

  // Live counters & right-sidebar feed
  const [pullsCount, setPullsCount] = useState(0);
  const [killsCount, setKillsCount] = useState(0);
  const [wipesCount, setWipesCount] = useState(0);
  const [activityFeed, setActivityFeed] = useState<ActivityFeedItem[]>([]);

  // Manual Upload state
  const [manualFile, setManualFile] = useState<InspectedLogFile | null>(null);
  const [manualTitle, setManualTitle] = useState('');
  const [selectedEncounterIds, setSelectedEncounterIds] = useState<string[]>([]);
  const [isInspectingFile, setIsInspectingFile] = useState(false);
  const [isUploadingManual, setIsUploadingManual] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ percent: number; stage: string } | null>(null);
  const [manualMessage, setManualMessage] = useState<{ type: 'ok' | 'err'; text: string; url?: string } | null>(null);
  const [updateState, setUpdateState] = useState<UpdateStatePayload>({
    status: 'idle',
    currentVersion: '2.6.7',
    version: null,
    percent: 0,
    error: null,
  });
  const [isInstallingUpdate, setIsInstallingUpdate] = useState(false);
  const [startupTipDismissed, setStartupTipDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('ml_startup_tip_dismissed') === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    const api = getElectron();
    if (!api?.isElectron) return;
    api.getUpdateState?.().then((state) => {
      if (state) setUpdateState(state);
    }).catch(() => {});
    const unsub = api.onUpdateStatus?.((state) => {
      if (state) setUpdateState(state);
    });
    return () => {
      if (typeof unsub === 'function') unsub();
    };
  }, []);

  const handleCheckForUpdates = async () => {
    const api = getElectron();
    if (!api?.checkForUpdates) return;
    setUpdateState((prev) => ({ ...prev, status: 'checking', error: null }));
    const res = await api.checkForUpdates();
    if (!res.ok && res.error) {
      setUpdateState((prev) => ({ ...prev, status: 'error', error: res.error || 'Update check failed.' }));
    }
  };

  const handleInstallUpdate = async () => {
    if (isInstallingUpdate) return;
    setIsInstallingUpdate(true);
    try {
      const api = getElectron();
      const res = await api?.installUpdate?.();
      if (res && !res.ok && res.error) {
        setIsInstallingUpdate(false);
        setUpdateState((prev) => ({ ...prev, error: res.error || 'Unable to install update right now.' }));
      }
    } catch {
      setIsInstallingUpdate(false);
    }
  };

  // Session content type ('raid' vs 'mythic-plus') & collapsible console drawer
  const [sessionKind, setSessionKind] = useState<'raid' | 'mythic-plus'>('raid');
  const [showConsole, setShowConsole] = useState<boolean>(false);

  const handleSwitchSessionKind = (nextKind: 'raid' | 'mythic-plus') => {
    setSessionKind(nextKind);
    if (nextKind === 'mythic-plus') {
      void handleSelectGuildKey('personal');
      const mplusMode = 'Mythic+ Keystones (Season 2)';
      setRaidMode(mplusMode);
      getElectron()?.saveSettings?.({ selectedRaidMode: mplusMode });
    } else {
      const firstGuild = certifiedGuilds.find((g) => g.canUpload);
      if (firstGuild && selectedGuildKey === 'personal') {
        void handleSelectGuildKey(firstGuild.key);
      }
      const nextRaidMode =
        (firstGuild?.raidModes && firstGuild.raidModes[0]) || DEFAULT_RAID_MODES[0];
      setRaidMode(nextRaidMode);
      getElectron()?.saveSettings?.({ selectedRaidMode: nextRaidMode });
    }
  };

  // Live Console Feed
  const [logs, setLogs] = useState<LogEntry[]>(() => [
    {
      id: 'init-1',
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      type: 'info',
      text: 'MythicLogs Desktop Client ready — supports Midnight Raids & Mythic+ Season 2.',
    },
  ]);

  const activeCertifiedGuild = useMemo(
    () => certifiedGuilds.find((g) => g.key === selectedGuildKey && g.canUpload) || null,
    [certifiedGuilds, selectedGuildKey]
  );

  const availableRaidModes = useMemo(() => {
    const base =
      activeCertifiedGuild?.raidModes && activeCertifiedGuild.raidModes.length > 0
        ? activeCertifiedGuild.raidModes
        : DEFAULT_RAID_MODES;
    const mplusLabel = 'Mythic+ Keystones (Season 2)';
    return base.includes(mplusLabel) ? base : [...base, mplusLabel];
  }, [activeCertifiedGuild]);

  const appendLog = (type: LogEntry['type'], text: string, time?: string) => {
    setLogs((prev) => [
      ...prev.slice(-199),
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        time: time || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        type,
        text,
      },
    ]);
  };

  // Initialize once on mount
  useEffect(() => {
    const electron = getElectron();
    if (!electron) return;

    let cancelled = false;

    (async () => {
      try {
        const saved = await electron.getSettings?.();
        let configuredPath = defaultPath;

        if (saved && !cancelled) {
          if (typeof saved.openAtLogin === 'boolean') setOpenAtLogin(saved.openAtLogin);
          if (typeof saved.openMinimized === 'boolean') setOpenMinimized(saved.openMinimized);
          if (typeof saved.minimizeOnClose === 'boolean') setMinimizeOnClose(saved.minimizeOnClose);
          if (typeof saved.autoLogging === 'boolean') {
            setAutoLogging(saved.autoLogging);
          }
          if (typeof saved.battleTag === 'string') setBattleTag(saved.battleTag);
          if (Array.isArray(saved.certifiedGuilds)) {
            setCertifiedGuilds(saved.certifiedGuilds as CertifiedGuildInfo[]);
          }
          if (typeof saved.selectedGuildKey === 'string' && saved.selectedGuildKey) {
            setSelectedGuildKey(saved.selectedGuildKey);
          }
          if (typeof saved.selectedRaidMode === 'string' && saved.selectedRaidMode.trim()) {
            setRaidMode(saved.selectedRaidMode);
          }
          if (saved.selectedVisibility === 'public' || saved.selectedVisibility === 'unlisted' || saved.selectedVisibility === 'private') {
            setVisibility(saved.selectedVisibility);
          }
          if (typeof saved.sessionName === 'string') {
            const cleaned = saved.sessionName.trim();
            const isLegacyDefault =
              cleaned === 'The Venomous Abyss — Mythic Progression' ||
              cleaned === 'Midnight Season 2 — Mythic+ Keystones';
            const nextVal = isLegacyDefault ? '' : cleaned;
            setSessionName(nextVal);
            setTempSessionName(nextVal);
          }
          if (typeof saved.logPath === 'string' && saved.logPath.trim()) {
            configuredPath = saved.logPath;
            setLogPath(saved.logPath);
          }
          if (Array.isArray(saved.recentUploads)) {
            const mapped: ActivityFeedItem[] = (saved.recentUploads as UploadedReportRecord[]).slice(0, 8).map((u) => ({
              id: u.id,
              title: u.title,
              subtitle: `${u.pullsCount} pull${u.pullsCount === 1 ? '' : 's'} • ${u.guild === 'Personal Log' ? 'Personal' : `<${u.guild}>`}`,
              status: 'upload',
              time: u.uploadedAt || 'Saved',
            }));
            setActivityFeed(mapped);
          }

          // Refresh live Armory guild rank permissions in the background if signed in
          if (saved.hasToken || saved.uploaderToken) {
            electron.refreshCertification?.().then((refreshed) => {
              if (cancelled || !refreshed) return;
              if (refreshed.expired) {
                setBattleTag('');
                setCertifiedGuilds([]);
                setSelectedGuildKey('personal');
                appendLog('warn', 'Battle.net session expired. Sign in again to upload guild logs.');
              } else if (refreshed.ok && refreshed.battleTag) {
                setBattleTag(refreshed.battleTag);
                if (refreshed.certifiedGuilds) setCertifiedGuilds(refreshed.certifiedGuilds);
                if (refreshed.selectedGuildKey) setSelectedGuildKey(refreshed.selectedGuildKey);
                if (refreshed.selectedRaidMode) setRaidMode(refreshed.selectedRaidMode);
              }
            });
          }
        }

        const detected = await electron.detectWoWPath?.();
        if (detected && !cancelled) {
          const targetPath = detected.path || configuredPath;
          setLogPath(targetPath);
          setIsAutoDetected(Boolean(detected.autoDetected));
          setPathSource(detected.source || 'Configured Path');
          setActiveLogSize(detected.sizeBytes || 0);

          if (detected.exists) {
            appendLog('success', `Connected to WoWCombatLog.txt (${formatBytes(detected.sizeBytes)}) via ${detected.source}.`);
          } else if (detected.folderExists) {
            appendLog('info', `Located WoW Logs directory (${detected.source}). Waiting for /combatlog.`);
          } else {
            appendLog('warn', 'WoWCombatLog.txt not created yet. Open WoW Setup if World of Warcraft is in a custom folder.');
          }

          // Live logging is strictly manual: user clicks "Start Live Logging" when ready to stream.
          setIsWatching(false);
          setWatchMode('idle');
          appendLog('info', 'Ready — click Start Live Logging when you want to begin streaming.');
        }
      } catch (err) {
        appendLog('warn', `Startup notice: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();

    const offAuth = electron.onAuthUpdated?.((data) => {
      if (cancelled) return;
      setIsPollingBnet(false);
      if (data.pollingExpired) {
        setAuthNotice({ type: 'err', text: 'Battle.net browser sign-in timed out. Click Sign in to retry.' });
        return;
      }
      if (data.battleTag) {
        setBattleTag(data.battleTag);
        setCertifiedGuilds(data.certifiedGuilds || []);
        if (data.selectedGuildKey) setSelectedGuildKey(data.selectedGuildKey);
        if (data.selectedRaidMode) setRaidMode(data.selectedRaidMode);
        const allowedCount = (data.certifiedGuilds || []).filter((g) => g.canUpload).length;
        setAuthNotice({
          type: 'ok',
          text:
            allowedCount > 0
              ? `Certified ${allowedCount} guild${allowedCount === 1 ? '' : 's'} via Battle.net & Armory.`
              : 'Battle.net connected (Personal Log mode).',
        });
        appendLog('success', `Battle.net certified as ${data.battleTag} (${allowedCount} authorized guild${allowedCount === 1 ? '' : 's'}).`);
      }
    });

    const offStatus = electron.onWatcherStatus?.((st) => {
      if (cancelled) return;
      setIsWatching(Boolean(st.watching));
      setWatchMode(st.watching ? (st.mode === 'directory-wait' ? 'directory-wait' : 'file') : 'idle');
      if (typeof st.fileSize === 'number') setActiveLogSize(st.fileSize);
    });

    const offProgress = electron.onUploadProgress?.((prog) => {
      if (!cancelled) setUploadProgress(prog);
    });

    const offCombatEv = electron.onCombatLogEvent?.((ev) => {
      if (!cancelled && ev?.text) appendLog(ev.type || 'warn', ev.text);
    });

    const offStart = electron.onFightStart?.((data) => {
      if (cancelled) return;
      setPullsCount((c) => c + 1);
      appendLog('start', `ENCOUNTER_START • ${data.bossName} (${data.difficulty || 'Mythic'})`, data.time);
    });

    const offEnd = electron.onFightUploaded?.((data) => {
      if (cancelled) return;
      if (data.isKill) setKillsCount((k) => k + 1);
      else setWipesCount((w) => w + 1);
      const nowTime = data.time || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      appendLog(
        data.isKill ? 'kill' : 'wipe',
        `${data.isKill ? 'BOSS DEFEATED' : 'WIPE'} • ${data.bossName} (${data.outcome}) uploaded`,
        data.time
      );
      setActivityFeed((prev) => [
        {
          id: `pull-${Date.now()}`,
          title: data.bossName,
          subtitle: `${data.difficulty || 'Mythic'} • ${data.isKill ? 'Kill' : 'Wipe'}${data.guild && data.guild !== 'Personal Log' ? ` • <${data.guild}>` : ''}`,
          status: data.isKill ? 'kill' : 'wipe',
          time: nowTime,
        },
        ...prev.slice(0, 14),
      ]);
    });

    const offMode = electron.onModeDetected?.((data) => {
      if (cancelled) return;
      if (data.kind === 'mythic-plus' || data.kind === 'raid') {
        setSessionKind(data.kind);
      }
      if (data.selectedGuildKey) setSelectedGuildKey(data.selectedGuildKey);
      if (data.raidMode) setRaidMode(data.raidMode);
    });

    return () => {
      cancelled = true;
      if (typeof offAuth === 'function') offAuth();
      if (typeof offStatus === 'function') offStatus();
      if (typeof offProgress === 'function') offProgress();
      if (typeof offCombatEv === 'function') offCombatEv();
      if (typeof offStart === 'function') offStart();
      if (typeof offEnd === 'function') offEnd();
      if (typeof offMode === 'function') offMode();
    };
  }, []);

  // Battle.net Certification Handlers
    const handleStartBnetAuth = async () => {
    setAuthNotice(null);
    setIsPollingBnet(true);
    setBnetUserCode('');
    const res = await getElectron()?.startBnetAuth?.();
    if (!res?.ok) {
      setIsPollingBnet(false);
      setBnetUserCode('');
      setAuthNotice({ type: 'err', text: res?.error || 'Could not start Battle.net sign-in.' });
    } else if (res.userCode) {
      setBnetUserCode(res.userCode);
    }
  };

  const handleCancelBnetAuth = async () => {
    await getElectron()?.cancelBnetAuth?.();
    setIsPollingBnet(false);
    setBnetUserCode('');
  };

  const handleApplyKey = async () => {
    setAuthNotice(null);
    const res = await getElectron()?.applyUploaderToken?.(uploaderKeyDraft);
    if (res?.ok && res.battleTag) {
      setBattleTag(res.battleTag);
      setCertifiedGuilds(res.certifiedGuilds || []);
      if (res.selectedGuildKey) setSelectedGuildKey(res.selectedGuildKey);
      if (res.selectedRaidMode) setRaidMode(res.selectedRaidMode);
      setShowKeyInput(false);
      setUploaderKeyDraft('');
      setAuthNotice({ type: 'ok', text: `Certified as ${res.battleTag}.` });
      appendLog('success', `Verified Uploader Key for ${res.battleTag}.`);
    } else {
      setAuthNotice({ type: 'err', text: res?.error || 'Invalid Uploader Key.' });
    }
  };

  const handleRefreshCert = async () => {
    setIsRefreshingAuth(true);
    setAuthNotice(null);
    try {
      const res = await getElectron()?.refreshCertification?.();
      if (res?.ok && res.battleTag) {
        setBattleTag(res.battleTag);
        setCertifiedGuilds(res.certifiedGuilds || []);
        if (res.selectedGuildKey) setSelectedGuildKey(res.selectedGuildKey);
        setAuthNotice({ type: 'ok', text: 'Armory guild ranks & permissions refreshed.' });
      } else if (res?.expired) {
        setBattleTag('');
        setCertifiedGuilds([]);
        setSelectedGuildKey('personal');
        setAuthNotice({ type: 'err', text: 'Session expired — please sign in again.' });
      } else if (res?.error) {
        setAuthNotice({ type: 'err', text: res.error });
      }
    } finally {
      setIsRefreshingAuth(false);
    }
  };

  const handleLogoutBnet = async () => {
    await getElectron()?.logoutBnet?.();
    setBattleTag('');
    setCertifiedGuilds([]);
    setSelectedGuildKey('personal');
    setAuthNotice(null);
    appendLog('info', 'Signed out of Battle.net. Target switched to Personal Log.');
  };

  const handleSelectGuildKey = (nextKey: string) => {
    setSelectedGuildKey(nextKey);
    getElectron()?.saveSettings?.({ selectedGuildKey: nextKey });
    if (nextKey === 'personal') {
      appendLog('info', 'Upload target set to Personal Log (unaffiliated).');
    } else {
      const match = certifiedGuilds.find((g) => g.key === nextKey);
      if (match) {
        if (match.raidModes && match.raidModes.length > 0 && !match.raidModes.includes(raidMode)) {
          setRaidMode(match.raidModes[0]);
          getElectron()?.saveSettings?.({ selectedRaidMode: match.raidModes[0] });
        }
        appendLog(
          'info',
          `Certified guild target set to <${match.guildName}> — ${match.realm} (${match.characterName}, ${match.rankName}).`
        );
      }
    }
  };

  // Watcher & File Handlers
  const startWatchingPath = async (targetPath: string) => {
    const electron = getElectron();
    if (!electron?.startWatcher) return;
    const res = await electron.startWatcher({
      filePath: targetPath,
      sessionName,
      autoUpload: autoLogging,
    });
    if (res?.success && res.watching) {
      setIsWatching(true);
      setWatchMode(res.mode === 'directory-wait' ? 'directory-wait' : 'file');
      if (typeof res.fileSize === 'number') setActiveLogSize(res.fileSize);
      appendLog('success', res.message || `Monitoring ${targetPath}`);
    } else {
      setIsWatching(false);
      setWatchMode('idle');
      if (res?.error) appendLog('warn', res.error);
    }
  };

  const handleToggleWatcher = async () => {
    const electron = getElectron();
    if (!electron) return;
    if (isWatching) {
      await electron.stopWatcher?.();
      setIsWatching(false);
      setWatchMode('idle');
      appendLog('info', 'Live monitoring paused.');
    } else {
      await startWatchingPath(logPath);
    }
  };

  const loadManualFileForInspection = async (chosenPath: string) => {
    const electron = getElectron();
    if (!electron?.inspectLogFile) return;
    setIsInspectingFile(true);
    setManualMessage(null);
    try {
      const info = await electron.inspectLogFile(chosenPath);
      if (!info.success) {
        setManualFile(null);
        setManualMessage({ type: 'err', text: info.error || 'Failed to read combat log file.' });
        return;
      }
      setManualFile(info);
      const encs = info.encounters || [];
      setSelectedEncounterIds(encs.map((e) => e.id));
      const dateLabel = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      setManualTitle(`${info.zoneName || 'Retail Raid Log'} — ${dateLabel}`);
    } finally {
      setIsInspectingFile(false);
    }
  };

  const handlePickManualLogFile = async () => {
    const chosen = await getElectron()?.browseForLogFile?.();
    if (chosen) {
      await loadManualFileForInspection(chosen);
    }
  };

  const handleLoadActiveLogForManual = async () => {
    await loadManualFileForInspection(logPath);
  };

  const handleExecuteManualUpload = async () => {
    const electron = getElectron();
    if (!electron?.uploadLogFile || !manualFile?.filePath) return;

    const hasEncounters = (manualFile.encounters?.length || 0) > 0;
    if (hasEncounters && selectedEncounterIds.length === 0) {
      setManualMessage({ type: 'err', text: 'Select at least one boss pull to upload.' });
      return;
    }

    setIsUploadingManual(true);
    setManualMessage(null);
    setUploadProgress({ percent: 10, stage: 'Preparing log upload...' });

    try {
      const res = await electron.uploadLogFile({
        filePath: manualFile.filePath,
        reportTitle: manualTitle.trim() || manualFile.fileName || 'World of Warcraft Raid Log',
        guildKey: selectedGuildKey,
        raidMode,
        visibility,
        selectedIds: selectedEncounterIds,
      });

      if (res.success && res.report) {
        const rep = res.report;
        const targetLabel = rep.guild === 'Personal Log' ? 'Personal Logs' : `<${rep.guild}>`;
        setManualMessage({
          type: 'ok',
          text: `Uploaded "${rep.title}" (${rep.pullsCount} pull${rep.pullsCount === 1 ? '' : 's'}) to ${targetLabel}.`,
          url: rep.reportUrl || `https://mythiclogs.com/?report=${encodeURIComponent(rep.id)}`,
        });
        appendLog('success', `Manual log uploaded: "${rep.title}" (${rep.pullsCount} pulls -> ${targetLabel}).`);
        setActivityFeed((prev) => [
          {
            id: rep.id,
            title: rep.title,
            subtitle: `${rep.pullsCount} pull${rep.pullsCount === 1 ? '' : 's'} • ${rep.guild === 'Personal Log' ? 'Personal' : `<${rep.guild}>`}`,
            status: 'upload',
            time: rep.uploadedAt,
          },
          ...prev.slice(0, 14),
        ]);
      } else {
        setManualMessage({ type: 'err', text: res.error || 'Upload failed.' });
      }
    } finally {
      setIsUploadingManual(false);
      setTimeout(() => setUploadProgress(null), 1200);
    }
  };

  const handleAutoFindWoW = async () => {
    const electron = getElectron();
    if (!electron?.detectWoWPath) return;
    setIsScanning(true);
    try {
      const res = await electron.detectWoWPath();
      if (res?.path) {
        setLogPath(res.path);
        setIsAutoDetected(Boolean(res.autoDetected));
        setPathSource(res.source || 'Drive Scan');
        setActiveLogSize(res.sizeBytes || 0);
        appendLog('success', `Detected path (${res.source}): ${res.path}`);
        if (isWatching) await startWatchingPath(res.path);
      }
    } finally {
      setIsScanning(false);
    }
  };

  const handleBrowseFolder = async () => {
    const selected = await getElectron()?.browseForLogFolder?.();
    if (selected) {
      setLogPath(selected);
      setIsAutoDetected(false);
      setPathSource('Custom Folder');
      appendLog('info', `Updated logs folder: ${selected}`);
      if (isWatching) await startWatchingPath(selected);
    }
  };

  const handleBrowseWatcherFile = async () => {
    const selected = await getElectron()?.browseForLogFile?.();
    if (selected) {
      setLogPath(selected);
      setIsAutoDetected(false);
      setPathSource('Custom File');
      await getElectron()?.saveSettings?.({ logPath: selected });
      appendLog('info', `Updated target combat log: ${selected}`);
      if (isWatching) await startWatchingPath(selected);
    }
  };

  const handleSaveSessionName = async () => {
    const trimmed = tempSessionName.trim();
    setSessionName(trimmed);
    setTempSessionName(trimmed);
    setIsEditingSession(false);
    await getElectron()?.updateSessionName?.(trimmed);
    appendLog(
      'info',
      trimmed ? `Session title set to "${trimmed}".` : 'Session title cleared — will auto-name from detected Raid or Mythic+ Dungeon.'
    );
  };

  const handleSplitLog = async () => {
    const res = await getElectron()?.splitLogFile?.(logPath);
    if (res?.success) {
      setActiveLogSize(0);
      appendLog('success', `Archived log to ${res.archivedPath}`);
    } else {
      appendLog('warn', res?.error || 'Unable to split combat log.');
    }
  };

  const handlePurgeLog = async () => {
    if (!window.confirm('Clear WoWCombatLog.txt to 0 bytes? Ensure any needed pulls are already uploaded.')) {
      return;
    }
    const res = await getElectron()?.purgeLogFile?.(logPath);
    if (res?.success) {
      setActiveLogSize(0);
      appendLog('info', 'WoWCombatLog.txt cleared to 0 bytes.');
    } else {
      appendLog('warn', res?.error || 'Unable to clear combat log.');
    }
  };

  const handleOpenFolder = async () => {
    const res = await getElectron()?.openFolder?.(logPath);
    if (res && !res.success && res.error) {
      appendLog('warn', res.error);
    }
  };

  const openWebUrl = (url: string) => {
    const electron = getElectron();
    if (electron?.openExternal) {
      electron.openExternal(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  };

  const sidebarNavItems: Array<{
    id: NavTab;
    title: string;
    subtitle: string;
    icon: React.ComponentType<{ className?: string }>;
    accent: string;
  }> = [
    {
      id: 'live',
      title: 'Live Auto-Logger',
      subtitle: 'Real-time pull stream',
      icon: Activity,
      accent: 'text-[#3898ff]',
    },
    {
      id: 'upload',
      title: 'Manual Upload',
      subtitle: 'Upload saved .txt / .log',
      icon: Upload,
      accent: 'text-purple-400',
    },
    {
      id: 'setup',
      title: 'WoW Setup',
      subtitle: 'Logs folder & auto-detect',
      icon: HardDrive,
      accent: 'text-amber-400',
    },
    {
      id: 'settings',
      title: 'Settings',
      subtitle: 'Startup & system tray',
      icon: Settings,
      accent: 'text-emerald-400',
    },
  ];

  return (
    <div className="h-screen w-screen flex flex-col bg-[#090b11] text-[#e4e8f0] select-none overflow-hidden border border-white/[0.07] font-sans">
      {/* ===================================================================== */}
      {/* MINIMALIST TOP WINDOW BAR                                             */}
      {/* ===================================================================== */}
      <header
        style={dragRegionStyle}
        className="h-9 bg-[#0e1118] border-b border-white/[0.05] pl-4 pr-2 flex items-center justify-between shrink-0"
      >
        <div className="flex items-center gap-2 text-[11px] font-semibold text-[#7e879b]">
          <span className="h-2 w-2 rounded-full bg-purple-500/80" />
          <span>MythicLogs Companion</span>
          <span className="text-[#4a5266]">•</span>
          <span className="text-[#5e667a]">Patch 12.1.5</span>
        </div>

        <div style={noDragStyle} className="flex items-center gap-1.5">
          <button
            onClick={() => openWebUrl('https://mythiclogs.com')}
            className="px-2 py-1 rounded-md text-[11px] font-semibold text-[#8b93a7] hover:text-white hover:bg-white/[0.06] transition-colors flex items-center gap-1 cursor-pointer"
            title="Open MythicLogs.com in Web Browser"
          >
            <span>mythiclogs.com</span>
            <ExternalLink className="h-3 w-3 opacity-70" />
          </button>

          <div className="h-3.5 w-px bg-white/[0.08] mx-0.5" />

          {/* Minimalist Window Controls */}
          <div className="flex items-center">
            <button
              onClick={() => getElectron()?.minimizeWindow?.()}
              className="h-7 w-8 flex items-center justify-center text-[#8b93a7] hover:text-white hover:bg-white/[0.07] rounded transition-colors cursor-pointer"
              title="Minimize"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={() => getElectron()?.maximizeWindow?.()}
              className="h-7 w-8 flex items-center justify-center text-[#8b93a7] hover:text-white hover:bg-white/[0.07] rounded transition-colors cursor-pointer"
              title="Maximize / Restore"
            >
              <Square className="h-3 w-3" />
            </button>
            <button
              onClick={() => getElectron()?.closeWindow?.()}
              className="h-7 w-8 flex items-center justify-center text-[#8b93a7] hover:text-white hover:bg-rose-600 rounded transition-colors cursor-pointer"
              title={minimizeOnClose ? 'Minimize to System Tray' : 'Exit Application'}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* U19: One-time opt-in prompt for Start with Windows (never enabled silently) */}
      {!openAtLogin && !startupTipDismissed && (
        <div className="bg-amber-500/10 border-b border-amber-500/25 px-4 py-1.5 flex items-center justify-between gap-3 shrink-0">
          <span className="text-[11px] text-amber-200/95 truncate">
            <strong className="font-bold text-amber-300">Tip:</strong> Enable <strong>Start with Windows</strong> so MythicLogs is always ready for raid night.
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={async () => {
                setOpenAtLogin(true);
                setStartupTipDismissed(true);
                try { localStorage.setItem('ml_startup_tip_dismissed', '1'); } catch {}
                await getElectron()?.setStartupSettings?.(true, openMinimized);
              }}
              className="px-2.5 py-0.5 rounded-md bg-amber-500 hover:bg-amber-400 text-zinc-950 text-[10px] font-black cursor-pointer transition-colors"
            >
              Enable
            </button>
            <button
              type="button"
              onClick={() => {
                setStartupTipDismissed(true);
                try { localStorage.setItem('ml_startup_tip_dismissed', '1'); } catch {}
              }}
              className="px-2 py-0.5 rounded-md text-[10px] font-semibold text-zinc-400 hover:text-zinc-200 cursor-pointer"
            >
              Not now
            </button>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODERN 2-COLUMN BODY (Slim Left Rail + Spacious Main Workspace)       */}
      {/* ===================================================================== */}
      <div className="flex-1 flex min-h-0 overflow-hidden bg-[#090b11]">
        {/* ------------------------------------------------------------------- */}
        {/* 1. SLIM LEFT NAVIGATION RAIL                                        */}
        {/* ------------------------------------------------------------------- */}
        <aside className="w-56 bg-[#0e1118] border-r border-white/[0.06] px-3.5 py-4 flex flex-col justify-between shrink-0">
          {/* Brand + Clean Navigation */}
          <div className="space-y-5">
            <div className="flex items-center gap-2.5 px-1">
              <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-purple-500/20 to-[#0074e0]/20 border border-white/[0.1] flex items-center justify-center shadow-inner shrink-0">
                <MythicLogsLogo size={24} showText={false} />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-black text-white leading-tight truncate tracking-tight">
                  Mythic<span className="text-[#68b5ff]">Logs</span>
                </div>
                <div className="text-[10px] text-[#7e879b] font-medium">Midnight Season 2</div>
              </div>
            </div>

            <nav className="space-y-1">
              {sidebarNavItems.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    onClick={() => setActiveTab(item.id)}
                    className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-left transition-all cursor-pointer ${
                      isActive
                        ? 'bg-white/[0.08] text-white shadow-sm border border-white/[0.09]'
                        : 'text-[#8b93a7] hover:bg-white/[0.04] hover:text-zinc-200 border border-transparent'
                    }`}
                  >
                    <Icon className={`h-4 w-4 shrink-0 ${isActive ? item.accent : 'text-[#6c7489]'}`} />
                    <span className="text-xs font-bold truncate flex-1">{item.title}</span>
                    {item.id === 'live' && isWatching && (
                      <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                    )}
                  </button>
                );
              })}
            </nav>

            <div className="pt-2 border-t border-white/[0.05] space-y-1">
              <button
                onClick={() => openWebUrl('https://mythiclogs.com/guild-hub')}
                className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold text-[#8b93a7] hover:text-white hover:bg-white/[0.04] transition-colors cursor-pointer"
              >
                <span>Open Guild Hub</span>
                <ExternalLink className="h-3 w-3 opacity-60" />
              </button>
              <button
                onClick={() => openWebUrl('https://mythiclogs.com/mythic-plus')}
                className="w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs font-semibold text-[#8b93a7] hover:text-white hover:bg-white/[0.04] transition-colors cursor-pointer"
              >
                <span>Mythic+ Rankings</span>
                <ExternalLink className="h-3 w-3 opacity-60" />
              </button>
            </div>
          </div>

          {/* Bottom Battle.net Account Pill + Version */}
          <div className="space-y-2.5 pt-3 border-t border-white/[0.06]">
            {battleTag ? (
              <div className="rounded-xl bg-white/[0.03] border border-white/[0.07] p-2.5 space-y-2">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="h-7 w-7 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400 shrink-0">
                      <ShieldCheck className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold text-white truncate">{battleTag}</div>
                      <div className="text-[9px] text-emerald-400 font-semibold">Verified</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      onClick={handleRefreshCert}
                      disabled={isRefreshingAuth}
                      className="p-1.5 rounded-lg text-[#8b93a7] hover:text-white hover:bg-white/[0.07] cursor-pointer"
                      title="Refresh Armory Guild Ranks"
                    >
                      <RefreshCw className={`h-3 w-3 ${isRefreshingAuth ? 'animate-spin' : ''}`} />
                    </button>
                    <button
                      onClick={handleLogoutBnet}
                      className="p-1.5 rounded-lg text-[#8b93a7] hover:text-rose-300 hover:bg-rose-500/10 cursor-pointer"
                      title="Sign Out"
                    >
                      <LogOut className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                {authNotice && (
                  <div
                    className={`px-2 py-1 rounded text-[10px] leading-snug ${
                      authNotice.type === 'ok'
                        ? 'bg-emerald-500/10 text-emerald-300'
                        : 'bg-rose-500/10 text-rose-300'
                    }`}
                  >
                    {authNotice.text}
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-xl bg-white/[0.03] border border-white/[0.08] p-3 space-y-2">
                {isPollingBnet ? (
                  <div className="space-y-1.5">
                    <div className="w-full h-8 rounded-lg bg-[#0074e0]/20 border border-[#3898ff]/40 text-[#68b5ff] text-[11px] font-bold flex items-center justify-center gap-1.5">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      <span>Finish in browser…</span>
                    </div>
                    {bnetUserCode && (
                      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-center">
                        <span className="text-[9px] uppercase font-bold text-amber-300/90 block">
                          Link Code
                        </span>
                        <span className="text-sm font-black tracking-[0.2em] text-white font-mono select-all">
                          {bnetUserCode}
                        </span>
                      </div>
                    )}
                    <button
                      onClick={handleCancelBnetAuth}
                      className="w-full text-[10px] text-[#8b93a7] hover:text-white cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={handleStartBnetAuth}
                    className="w-full h-9 rounded-lg bg-[#0074e0] hover:bg-[#148eff] text-white text-xs font-bold shadow-md shadow-[#0074e0]/20 transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span>Sign in with Battle.net</span>
                  </button>
                )}

                <button
                  onClick={() => setShowKeyInput((v) => !v)}
                  className="text-[10px] text-[#7e879b] hover:text-zinc-200 flex items-center gap-1 cursor-pointer"
                >
                  <KeyRound className="h-3 w-3 text-[#3898ff]" />
                  <span>{showKeyInput ? 'Hide Key' : 'Paste Uploader Key'}</span>
                </button>
                {showKeyInput && (
                  <div className="flex gap-1">
                    <input
                      type="password"
                      value={uploaderKeyDraft}
                      onChange={(e) => setUploaderKeyDraft(e.target.value)}
                      placeholder="mlu...."
                      className="flex-1 min-w-0 h-7 rounded bg-[#090b11] border border-white/[0.1] px-2 text-[10px] font-mono text-white focus:outline-none focus:border-[#3898ff] select-text"
                    />
                    <button
                      onClick={handleApplyKey}
                      className="px-2 h-7 rounded bg-[#0074e0] hover:bg-[#148eff] text-white text-[10px] font-bold cursor-pointer shrink-0"
                    >
                      OK
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="text-[10px] text-[#6c7489] px-1 flex items-center justify-between gap-2">
              <span>v{updateState.currentVersion || '2.6.0'}</span>
              <button
                onClick={updateState.status === 'downloaded' ? handleInstallUpdate : handleCheckForUpdates}
                disabled={updateState.status === 'checking' || updateState.status === 'downloading'}
                className={`inline-flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-60 ${
                  updateState.status === 'downloaded'
                    ? 'text-emerald-400 hover:text-emerald-300 font-bold'
                    : updateState.status === 'not-available'
                    ? 'text-emerald-400/80'
                    : updateState.status === 'error'
                    ? 'text-amber-400 hover:text-amber-300'
                    : 'text-[#8e97ad] hover:text-white'
                }`}
                title={updateState.error || 'Check for MythicLogs Uploader updates'}
              >
                <RefreshCw
                  className={`h-2.5 w-2.5 ${
                    updateState.status === 'checking' || updateState.status === 'downloading' ? 'animate-spin' : ''
                  }`}
                />
                <span>
                  {updateState.status === 'checking'
                    ? 'Checking...'
                    : updateState.status === 'downloading'
                    ? `Updating ${updateState.percent || 0}%`
                    : updateState.status === 'downloaded'
                    ? `Install v${updateState.version}`
                    : updateState.status === 'not-available'
                    ? 'Up to date'
                    : 'Check Updates'}
                </span>
              </button>
            </div>
          </div>
        </aside>

        {/* ------------------------------------------------------------------- */}
        {/* 2. SPACIOUS MAIN WORKSPACE                                          */}
        {/* ------------------------------------------------------------------- */}
        <main className="relative flex-1 bg-[#090b11] px-6 py-5 overflow-y-auto flex flex-col gap-5 min-w-0">
          <div className="pointer-events-none absolute top-0 left-1/4 h-56 w-96 rounded-full bg-purple-600/[0.07] blur-3xl" />
          {/* ================= AUTO-UPDATE BANNER ================= */}
          {(updateState.status === 'available' ||
            updateState.status === 'downloading' ||
            updateState.status === 'downloaded') && (
            <div
              className={`rounded-xl border px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0 ${
                updateState.status === 'downloaded'
                  ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
                  : 'bg-amber-500/10 border-amber-500/30 text-amber-200'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                {updateState.status === 'downloaded' ? (
                  <Download className="h-4 w-4 text-emerald-400 shrink-0" />
                ) : (
                  <Loader2 className="h-4 w-4 text-amber-400 animate-spin shrink-0" />
                )}
                <div className="min-w-0 text-xs">
                  <p className="font-bold text-white truncate">
                    {updateState.status === 'downloaded'
                      ? `MythicLogs Uploader v${updateState.version || 'latest'} is ready to install`
                      : `Downloading MythicLogs Uploader v${updateState.version || 'latest'} (${updateState.percent || 0}%)...`}
                  </p>
                  <p className="text-[11px] text-zinc-300">
                    {updateState.status === 'downloaded'
                      ? 'Click Restart & Install to launch the installer (live logging is never interrupted mid-pull).'
                      : 'Downloading in the background — live combat logging continues uninterrupted.'}
                  </p>
                </div>
              </div>

              {updateState.status === 'downloaded' ? (
                <button
                  onClick={handleInstallUpdate}
                  disabled={isInstallingUpdate}
                  className="shrink-0 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-60 text-zinc-950 font-black text-xs transition-colors cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isInstallingUpdate ? 'animate-spin' : ''}`} />
                  <span>{isInstallingUpdate ? 'Launching Installer...' : 'Restart & Install'}</span>
                </button>
              ) : (
                <div className="w-full sm:w-36 h-2 rounded-full bg-black/40 overflow-hidden shrink-0">
                  <div
                    className="h-full bg-amber-400 transition-all duration-200"
                    style={{ width: `${Math.max(4, updateState.percent || 0)}%` }}
                  />
                </div>
              )}
            </div>
          )}

          {/* ================= TAB 1: LIVE LOGGING ================= */}
          {activeTab === 'live' && (
            <div className="relative z-10 max-w-3xl w-full mx-auto space-y-5">
              {/* Hero Live Session Card — Single Source of Truth (Zero Mode/Target Conflict) */}
              <div className="rounded-2xl bg-gradient-to-b from-[#131722] to-[#0f121b] border border-white/[0.08] p-6 space-y-5 shadow-2xl">
                {/* Top Row: Raid | Mythic+ Segmented Switcher + Quick Log Tools */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="inline-flex items-center p-1 rounded-xl bg-[#090b11] border border-white/[0.07]">
                    <button
                      type="button"
                      onClick={() => handleSwitchSessionKind('raid')}
                      className={`px-4 py-1.5 rounded-lg text-xs font-extrabold transition-all cursor-pointer ${
                        sessionKind === 'raid'
                          ? 'bg-purple-600 text-white shadow-md shadow-purple-600/25'
                          : 'text-[#8b93a7] hover:text-white'
                      }`}
                    >
                      Raid
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSwitchSessionKind('mythic-plus')}
                      className={`px-4 py-1.5 rounded-lg text-xs font-extrabold transition-all cursor-pointer ${
                        sessionKind === 'mythic-plus'
                          ? 'bg-purple-600 text-white shadow-md shadow-purple-600/25'
                          : 'text-[#8b93a7] hover:text-white'
                      }`}
                    >
                      Mythic+ Keystones
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={handleOpenFolder}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.07] text-[11px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer"
                      title="Open World of Warcraft _retail_\Logs folder"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-[#8b93a7]" />
                      <span>Folder</span>
                    </button>
                    <button
                      onClick={handleSplitLog}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.07] text-[11px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer"
                      title="Archive current WoWCombatLog.txt and start a fresh empty file"
                    >
                      <Scissors className="h-3.5 w-3.5 text-amber-400" />
                      <span>Split</span>
                    </button>
                    <button
                      onClick={handlePurgeLog}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.04] hover:bg-rose-950/60 border border-white/[0.07] hover:border-rose-500/40 text-[11px] font-semibold text-zinc-300 hover:text-rose-200 transition-colors cursor-pointer"
                      title="Empty WoWCombatLog.txt to 0 bytes"
                    >
                      <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                      <span>Clear</span>
                    </button>
                  </div>
                </div>

                {/* Unified Controls: Upload Target + Visibility + (Raid Mode if Raid) */}
                <div className={`grid grid-cols-1 ${sessionKind === 'raid' ? 'sm:grid-cols-3' : 'sm:grid-cols-2'} gap-3`}>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-[#7e879b] block">
                      Upload Target
                    </label>
                    <select
                      value={selectedGuildKey}
                      onChange={(e) => handleSelectGuildKey(e.target.value)}
                      className="w-full h-10 rounded-xl bg-[#090b11] border border-white/[0.09] hover:border-white/[0.16] px-3 text-xs font-bold text-white focus:outline-none focus:border-purple-500 cursor-pointer"
                    >
                      <option value="personal">Personal Log (No Guild)</option>
                      {certifiedGuilds
                        .filter((g) => g.canUpload)
                        .map((g) => (
                          <option key={g.key} value={g.key}>
                            &lt;{g.guildName}&gt; • {g.realm}
                          </option>
                        ))}
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-[#7e879b] block">
                      Visibility
                    </label>
                    <select
                      value={visibility}
                      onChange={(e) => {
                        const val = e.target.value as 'public' | 'unlisted' | 'private';
                        setVisibility(val);
                        getElectron()?.saveSettings?.({ selectedVisibility: val });
                      }}
                      className="w-full h-10 rounded-xl bg-[#090b11] border border-white/[0.09] hover:border-white/[0.16] px-3 text-xs font-bold text-white focus:outline-none focus:border-purple-500 cursor-pointer"
                    >
                      <option value="public">Public (Ranked)</option>
                      <option value="unlisted">Unlisted (Link Only)</option>
                      <option value="private">Private (Guild / Owner)</option>
                    </select>
                  </div>

                  {sessionKind === 'raid' && (
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-bold uppercase tracking-wider text-[#7e879b] block">
                        Raid Mode
                      </label>
                      <select
                        value={raidMode}
                        onChange={(e) => {
                          setRaidMode(e.target.value);
                          getElectron()?.saveSettings?.({ selectedRaidMode: e.target.value });
                        }}
                        className="w-full h-10 rounded-xl bg-[#090b11] border border-white/[0.09] hover:border-white/[0.16] px-3 text-xs font-bold text-white focus:outline-none focus:border-purple-500 cursor-pointer"
                      >
                        {availableRaidModes
                          .filter((m) => !m.toLowerCase().includes('mythic+'))
                          .map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                      </select>
                    </div>
                  )}
                </div>

                {/* Live Session Title */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-[10px] font-bold uppercase tracking-wider text-[#7e879b]">
                      Report Title (Optional)
                    </label>
                    <span className="text-[10px] text-[#6c7489]">
                      {sessionName ? 'Custom title active' : 'Auto-named from detected Raid or Dungeon'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1">
                      <input
                        type="text"
                        value={tempSessionName}
                        onFocus={() => setIsEditingSession(true)}
                        onChange={(e) => {
                          setTempSessionName(e.target.value);
                          setIsEditingSession(true);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.currentTarget.blur();
                            void handleSaveSessionName();
                          }
                          if (e.key === 'Escape') {
                            setTempSessionName(sessionName);
                            setIsEditingSession(false);
                            e.currentTarget.blur();
                          }
                        }}
                        placeholder="Leave empty to auto-name from detected Raid or Mythic+ Dungeon"
                        className="w-full h-10 rounded-xl bg-[#090b11] border border-white/[0.09] hover:border-white/[0.16] focus:border-purple-500 pl-3.5 pr-9 text-xs font-bold text-white placeholder-[#5e667a] placeholder:font-normal focus:outline-none transition-colors select-text"
                      />
                      <FileEdit className="h-3.5 w-3.5 text-[#5e667a] pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" />
                    </div>
                    {(isEditingSession || tempSessionName.trim() !== sessionName) && (
                      <button
                        onClick={handleSaveSessionName}
                        className="px-4 h-10 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold transition-colors cursor-pointer shrink-0"
                      >
                        Save
                      </button>
                    )}
                  </div>
                </div>

                {/* Hero Action Bar: Single Status + Inline Counters + Prominent Start/Stop CTA */}
                <div className="pt-4 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-4">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={`h-2.5 w-2.5 rounded-full shrink-0 ${
                          isWatching
                            ? 'bg-emerald-400 animate-pulse shadow-[0_0_8px_rgba(52,211,153,0.7)]'
                            : 'bg-zinc-600'
                        }`}
                      />
                      <span className="text-xs font-bold text-white">
                        {isWatching
                          ? watchMode === 'directory-wait'
                            ? 'Waiting for /combatlog in WoW…'
                            : `Live Streaming • ${formatBytes(activeLogSize)}`
                          : 'Standby'}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-[11px] text-[#7e879b]">
                      <span>
                        Pulls: <strong className="text-zinc-200">{pullsCount}</strong>
                      </span>
                      <span>
                        Kills: <strong className="text-emerald-400">{killsCount}</strong>
                      </span>
                      <span>
                        Wipes: <strong className="text-rose-400">{wipesCount}</strong>
                      </span>
                      {activeCertifiedGuild && (
                        <>
                          <span>•</span>
                          <span className="text-emerald-300/90 font-semibold">
                            {activeCertifiedGuild.characterName} ({activeCertifiedGuild.rankName})
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <button
                    onClick={handleToggleWatcher}
                    className={`h-11 px-6 rounded-xl font-extrabold text-xs tracking-wide shadow-lg transition-all flex items-center justify-center gap-2 cursor-pointer ${
                      isWatching
                        ? 'bg-emerald-500/15 hover:bg-rose-500/20 border border-emerald-500/40 hover:border-rose-500/40 text-emerald-300 hover:text-rose-200'
                        : 'bg-gradient-to-r from-purple-600 to-[#0074e0] hover:from-purple-500 hover:to-[#148eff] text-white shadow-purple-600/25'
                    }`}
                  >
                    {isWatching ? (
                      <>
                        <Pause className="h-4 w-4" />
                        <span>Stop Live Logging</span>
                      </>
                    ) : (
                      <>
                        <Play className="h-4 w-4 fill-current" />
                        <span>Start Live Logging</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Recent Activity Cards */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between px-1">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[#7e879b]">
                    Recent Activity ({activityFeed.length})
                  </span>
                  {activityFeed.length > 0 && (
                    <button
                      onClick={() => {
                        setActivityFeed([]);
                        getElectron()?.clearRecentUploads?.();
                      }}
                      className="text-[11px] text-[#7e879b] hover:text-zinc-200 cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>

                {activityFeed.length === 0 ? (
                  <div className="rounded-2xl bg-[#0e1118] border border-dashed border-white/[0.07] p-6 text-center text-xs text-[#7e879b]">
                    Your live pulls, completed Mythic+ keys, and manual uploads will appear here.
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {activityFeed.slice(0, 6).map((act) => (
                      <div
                        key={act.id}
                        className="flex items-center gap-3 px-3.5 py-2.5 rounded-xl bg-[#0e1118] hover:bg-[#141824] border border-white/[0.06] transition-colors"
                      >
                        <span
                          className={`h-2 w-2 rounded-full shrink-0 ${
                            act.status === 'kill'
                              ? 'bg-emerald-400'
                              : act.status === 'wipe'
                              ? 'bg-rose-400'
                              : 'bg-[#3898ff]'
                          }`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-bold text-zinc-100 truncate">{act.title}</div>
                          <div className="text-[10px] text-[#7e879b] truncate">{act.subtitle}</div>
                        </div>
                        <span className="text-[10px] font-mono text-[#5e667a] shrink-0">{act.time}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Collapsible Activity Console (Calm by default) */}
              <div className="rounded-2xl bg-[#0e1118] border border-white/[0.06] overflow-hidden">
                <div className="px-4 py-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 min-w-0">
                    <Terminal className="h-3.5 w-3.5 text-[#3898ff] shrink-0" />
                    <span className="text-[11px] font-mono text-[#9aa2b5] truncate">
                      {logs[logs.length - 1]?.text || 'Ready — enable /combatlog in WoW to stream.'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {showConsole && logs.length > 0 && (
                      <button
                        onClick={() => setLogs([])}
                        className="text-[11px] text-[#7e879b] hover:text-zinc-200 cursor-pointer"
                      >
                        Clear
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowConsole((v) => !v)}
                      className="px-2.5 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.08] text-[11px] font-semibold text-zinc-300 cursor-pointer transition-colors"
                    >
                      {showConsole ? 'Hide Log' : 'Show Log'}
                    </button>
                  </div>
                </div>

                {showConsole && (
                  <div className="border-t border-white/[0.05] px-4 py-3 max-h-52 overflow-y-auto font-mono text-[11px] space-y-1.5 select-text">
                    {logs.map((item) => (
                      <div key={item.id} className="flex items-start gap-2.5 leading-relaxed">
                        <span className="text-[#5e667a] shrink-0 select-none">{item.time}</span>
                        <span
                          className={
                            item.type === 'kill'
                              ? 'text-emerald-400 font-bold'
                              : item.type === 'wipe'
                              ? 'text-rose-400 font-bold'
                              : item.type === 'start'
                              ? 'text-amber-300 font-bold'
                              : item.type === 'success'
                              ? 'text-[#68b5ff]'
                              : item.type === 'warn'
                              ? 'text-amber-400'
                              : 'text-[#c7cddb]'
                          }
                        >
                          {item.text}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ================= TAB 2: MANUAL UPLOAD ================= */}
          {activeTab === 'upload' && (
            <div className="space-y-4">
              <div className="rounded-xl bg-[#1b1f2b] border border-white/[0.07] p-5 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h2 className="text-base font-extrabold text-white">
                      Manual Combat Log Upload
                    </h2>
                    <p className="text-xs text-[#8b93a7] mt-0.5">
                      Select any saved <code className="text-zinc-200">WoWCombatLog.txt</code> or archived log file to inspect encounters and publish to{' '}
                      <span className="text-white font-semibold">
                        {activeCertifiedGuild ? `<${activeCertifiedGuild.guildName}>` : 'your Personal Logs'}
                      </span>.
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={handleLoadActiveLogForManual}
                      disabled={isInspectingFile}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-md bg-[#232837] hover:bg-[#2c3244] border border-white/[0.08] text-xs font-semibold text-zinc-200 transition-colors cursor-pointer"
                      title="Inspect your currently configured WoWCombatLog.txt"
                    >
                      <HardDrive className="h-3.5 w-3.5 text-[#3898ff]" />
                      <span>Use Active Log</span>
                    </button>

                    <button
                      onClick={handlePickManualLogFile}
                      disabled={isInspectingFile}
                      className="flex items-center gap-1.5 px-3.5 py-2 rounded-md bg-[#0074e0] hover:bg-[#148eff] text-xs font-bold text-white shadow-md shadow-[#0074e0]/20 transition-colors cursor-pointer"
                    >
                      {isInspectingFile ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FileText className="h-3.5 w-3.5" />
                      )}
                      <span>Browse Log File...</span>
                    </button>
                  </div>
                </div>

                {!manualFile ? (
                  <div
                    onClick={handlePickManualLogFile}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      const droppedFile = e.dataTransfer?.files?.[0];
                      if (!droppedFile) return;
                      const resolved =
                        getElectron()?.getPathForFile?.(droppedFile) ||
                        (droppedFile as unknown as { path?: string }).path;
                      if (resolved) {
                        void loadManualFileForInspection(resolved);
                      }
                    }}
                    className="rounded-xl border border-dashed border-white/[0.12] hover:border-[#3898ff]/60 bg-[#131620] hover:bg-[#161a26] p-8 text-center transition-all cursor-pointer space-y-2"
                  >
                    <div className="h-11 w-11 rounded-xl bg-[#1d2333] border border-white/[0.08] flex items-center justify-center mx-auto text-[#3898ff]">
                      <Upload className="h-5 w-5" />
                    </div>
                    <div className="text-sm font-bold text-white">
                      Click to browse or drag &amp; drop a combat log (.txt / .log)
                    </div>
                    <div className="text-xs text-[#7e879b]">
                      Scans <code className="text-zinc-300">ENCOUNTER_START</code> &amp;{' '}
                      <code className="text-zinc-300">ENCOUNTER_END</code> pulls so you can upload the full raid or specific bosses.
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between gap-3 p-3.5 rounded-lg bg-[#12151e] border border-white/[0.07]">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="h-9 w-9 rounded-lg bg-[#0074e0]/15 border border-[#3898ff]/30 flex items-center justify-center text-[#3898ff] shrink-0">
                          <FileText className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-white font-mono truncate">
                            {manualFile.fileName}
                          </div>
                          <div className="text-[11px] text-[#8b93a7]">
                            {formatBytes(manualFile.sizeBytes)} • {(manualFile.lineCount || 0).toLocaleString()} lines •{' '}
                            <span className="text-[#68b5ff] font-semibold">
                              {manualFile.encounters?.length || 0} boss encounter{(manualFile.encounters?.length || 0) === 1 ? '' : 's'} detected
                            </span>
                          </div>
                        </div>
                      </div>
                      <button
                        onClick={() => {
                          setManualFile(null);
                          setManualMessage(null);
                        }}
                        className="text-xs text-[#8b93a7] hover:text-white px-2.5 py-1 rounded hover:bg-white/[0.05] cursor-pointer"
                      >
                        Change
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="text-[11px] font-bold text-[#9aa2b5] block mb-1">
                          Report Title
                        </label>
                        <input
                          type="text"
                          value={manualTitle}
                          onChange={(e) => setManualTitle(e.target.value)}
                          placeholder="e.g. The Venomous Abyss — Mythic Raid"
                          className="w-full h-9 rounded-md bg-[#11141d] border border-white/[0.1] px-3 text-xs font-semibold text-white focus:outline-none focus:border-[#3898ff] select-text"
                        />
                      </div>

                      <div>
                        <label className="text-[11px] font-bold text-[#9aa2b5] block mb-1">
                          Report Visibility
                        </label>
                        <div className="grid grid-cols-3 gap-1 h-9 rounded-md bg-[#11141d] border border-white/[0.1] p-1">
                          {(
                            [
                              { id: 'public', label: 'Public', icon: Globe },
                              { id: 'unlisted', label: 'Unlisted', icon: Link2 },
                              { id: 'private', label: 'Private', icon: Lock },
                            ] as const
                          ).map((v) => {
                            const VIcon = v.icon;
                            const active = visibility === v.id;
                            return (
                              <button
                                key={v.id}
                                type="button"
                                onClick={() => setVisibility(v.id)}
                                className={`flex items-center justify-center gap-1 rounded text-[11px] font-bold transition-colors cursor-pointer ${
                                  active
                                    ? 'bg-[#0074e0] text-white'
                                    : 'text-[#8b93a7] hover:text-white'
                                }`}
                              >
                                <VIcon className="h-3 w-3" />
                                <span>{v.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    {manualFile.encounters && manualFile.encounters.length > 0 && (
                      <div className="rounded-lg bg-[#12151e] border border-white/[0.07] p-3.5 space-y-2.5">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-white">
                            Encounters to Include ({selectedEncounterIds.length}/{manualFile.encounters.length})
                          </span>
                          <div className="flex items-center gap-2 text-[11px]">
                            <button
                              type="button"
                              onClick={() => setSelectedEncounterIds(manualFile.encounters!.map((e) => e.id))}
                              className="text-[#68b5ff] hover:underline cursor-pointer"
                            >
                              Select All
                            </button>
                            <span className="text-zinc-700">•</span>
                            <button
                              type="button"
                              onClick={() =>
                                setSelectedEncounterIds(
                                  manualFile.encounters!.filter((e) => e.isKill).map((e) => e.id)
                                )
                              }
                              className="text-emerald-400 hover:underline cursor-pointer"
                            >
                              Kills Only
                            </button>
                          </div>
                        </div>

                        <div className="max-h-44 overflow-y-auto space-y-1 pr-1">
                          {manualFile.encounters.map((enc) => {
                            const checked = selectedEncounterIds.includes(enc.id);
                            return (
                              <label
                                key={enc.id}
                                className="flex items-center justify-between px-2.5 py-1.5 rounded-md bg-[#181c27]/80 hover:bg-[#1e2331] border border-white/[0.04] cursor-pointer text-xs"
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      if (e.target.checked) {
                                        setSelectedEncounterIds((prev) => [...prev, enc.id]);
                                      } else {
                                        setSelectedEncounterIds((prev) => prev.filter((id) => id !== enc.id));
                                      }
                                    }}
                                    className="accent-[#0074e0] rounded cursor-pointer"
                                  />
                                  <span className="text-[#6c7489] font-mono text-[11px]">#{enc.pullNumber}</span>
                                  <span className="font-bold text-white truncate">{enc.bossName}</span>
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.05] text-zinc-300 font-semibold">
                                    {enc.difficulty}
                                  </span>
                                </div>
                                <div className="flex items-center gap-3 shrink-0 text-[11px]">
                                  <span className="font-mono text-[#8b93a7]">{enc.durationFormatted}</span>
                                  <span
                                    className={`font-bold w-10 text-right ${
                                      enc.isKill ? 'text-emerald-400' : 'text-rose-400'
                                    }`}
                                  >
                                    {enc.isKill ? 'Kill' : 'Wipe'}
                                  </span>
                                </div>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {uploadProgress && (
                      <div className="p-3 rounded-lg bg-[#12151e] border border-[#3898ff]/30 space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-[#68b5ff] font-semibold">{uploadProgress.stage}</span>
                          <span className="font-mono text-white font-bold">{uploadProgress.percent}%</span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-[#1d2230] overflow-hidden">
                          <div
                            className="h-full bg-[#148eff] transition-all duration-200"
                            style={{ width: `${uploadProgress.percent}%` }}
                          />
                        </div>
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        onClick={handleExecuteManualUpload}
                        disabled={isUploadingManual}
                        className="flex items-center gap-2 px-5 py-2.5 rounded-md bg-[#0074e0] hover:bg-[#148eff] disabled:opacity-50 text-white text-xs font-extrabold tracking-wide shadow-lg shadow-[#0074e0]/25 transition-all cursor-pointer"
                      >
                        {isUploadingManual ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" />
                            <span>Publishing Log...</span>
                          </>
                        ) : (
                          <>
                            <Upload className="h-4 w-4" />
                            <span>Upload &amp; Publish Log</span>
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}

                {manualMessage && (
                  <div
                    className={`p-3 rounded-lg border text-xs flex items-center justify-between gap-3 ${
                      manualMessage.type === 'ok'
                        ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                        : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      {manualMessage.type === 'ok' ? (
                        <Check className="h-4 w-4 text-emerald-400 shrink-0" />
                      ) : (
                        <AlertCircle className="h-4 w-4 text-rose-400 shrink-0" />
                      )}
                      <span>{manualMessage.text}</span>
                    </div>
                    {manualMessage.type === 'ok' && (
                      <button
                        onClick={() => openWebUrl(manualMessage.url || 'https://mythiclogs.com/guild-hub')}
                        className="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 font-bold text-[11px] shrink-0 cursor-pointer"
                      >
                        View on Web &rarr;
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ================= TAB 3: WOW SETUP ================= */}
          {activeTab === 'setup' && (
            <div className="rounded-xl bg-[#1b1f2b] border border-white/[0.07] p-5 space-y-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-extrabold text-white">
                    World of Warcraft Combat Log Location
                  </h2>
                  <p className="text-xs text-[#8b93a7] mt-0.5 leading-relaxed">
                    MythicLogs automatically checks Windows Registry and local drives (C–H) for your{' '}
                    <code className="text-zinc-200">_retail_\Logs</code> folder.
                  </p>
                </div>
                <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 text-[10px] font-bold shrink-0">
                  {isAutoDetected ? 'Auto-Detected' : pathSource} • {formatBytes(activeLogSize)}
                </span>
              </div>

              <div className="space-y-2">
                <label className="text-[11px] font-bold text-[#9aa2b5] block">
                  Combat Log File Path
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={logPath}
                    onChange={(e) => {
                      setLogPath(e.target.value);
                      setIsAutoDetected(false);
                      setPathSource('Manual Path');
                    }}
                    onBlur={() => {
                      getElectron()?.saveSettings?.({ logPath });
                      if (isWatching) startWatchingPath(logPath);
                    }}
                    className="flex-1 min-w-[260px] h-9 rounded-md bg-[#11141d] border border-white/[0.1] px-3 font-mono text-xs text-white focus:outline-none focus:border-[#3898ff] select-text"
                  />
                  <button
                    onClick={handleAutoFindWoW}
                    disabled={isScanning}
                    className="h-9 px-3.5 rounded-md bg-[#0074e0] hover:bg-[#148eff] text-white text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${isScanning ? 'animate-spin' : ''}`} />
                    <span>Auto-Detect</span>
                  </button>
                  <button
                    onClick={handleBrowseFolder}
                    className="h-9 px-3 rounded-md bg-[#232837] hover:bg-[#2b3142] border border-white/[0.08] text-zinc-200 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                    <span>Select Folder</span>
                  </button>
                  <button
                    onClick={handleBrowseWatcherFile}
                    className="h-9 px-3 rounded-md bg-[#232837] hover:bg-[#2b3142] border border-white/[0.08] text-zinc-200 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                  >
                    <FileText className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Select File</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                <div className="p-3.5 rounded-lg bg-[#12151e] border border-white/[0.06] space-y-1">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-[#3898ff]">Step 1</div>
                  <div className="text-xs font-bold text-white">Advanced Combat Logging</div>
                  <p className="text-[11px] text-[#8b93a7] leading-relaxed">
                    In WoW, enable <span className="text-zinc-200">Options &rarr; Network &rarr; Advanced Combat Logging</span>.
                  </p>
                </div>
                <div className="p-3.5 rounded-lg bg-[#12151e] border border-white/[0.06] space-y-1">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-[#3898ff]">Step 2</div>
                  <div className="text-xs font-bold text-white">Start In-Game Logging</div>
                  <p className="text-[11px] text-[#8b93a7] leading-relaxed">
                    Type <code className="text-amber-300 font-bold">/combatlog</code> on raid entry (or enable auto-logging in DBM / BigWigs / MRT).
                  </p>
                </div>
                <div className="p-3.5 rounded-lg bg-[#12151e] border border-white/[0.06] space-y-1">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-400">Step 3</div>
                  <div className="text-xs font-bold text-white">Blizzard ToS Safe</div>
                  <p className="text-[11px] text-[#8b93a7] leading-relaxed">
                    100% read-only filesystem tailing with zero game memory hooks and 0 FPS impact.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* ================= TAB 4: SETTINGS ================= */}
          {activeTab === 'settings' && (
            <div className="rounded-xl bg-[#1b1f2b] border border-white/[0.07] p-5 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-extrabold text-white">
                    Application &amp; System Tray Settings
                  </h2>
                  <p className="text-xs text-[#8b93a7] mt-0.5">
                    Configure Windows startup behavior and background tray preferences.
                  </p>
                </div>

                <button
                  onClick={() => getElectron()?.quitApp?.()}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-300 text-xs font-bold transition-colors cursor-pointer"
                >
                  <Power className="h-3.5 w-3.5" />
                  <span>Quit Completely</span>
                </button>
              </div>

              <div className="space-y-2">
                <label className="flex items-center justify-between p-3.5 rounded-lg bg-[#12151e] border border-white/[0.06] hover:border-white/[0.12] cursor-pointer transition-colors">
                  <div className="pr-4">
                    <span className="text-xs font-bold text-white block">Run on Windows Startup</span>
                    <span className="text-[11px] text-[#8b93a7]">
                      Automatically launch MythicLogs Uploader when signing in to Windows.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={openAtLogin}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setOpenAtLogin(val);
                      getElectron()?.setStartupSettings?.(val, openMinimized);
                    }}
                    className="h-4 w-4 accent-[#0074e0] rounded cursor-pointer shrink-0"
                  />
                </label>

                <label className="flex items-center justify-between p-3.5 rounded-lg bg-[#12151e] border border-white/[0.06] hover:border-white/[0.12] cursor-pointer transition-colors">
                  <div className="pr-4">
                    <span className="text-xs font-bold text-white block">Start Minimized in System Tray</span>
                    <span className="text-[11px] text-[#8b93a7]">
                      Launch quietly into the Windows notification tray without popping up the window.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={openMinimized}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setOpenMinimized(val);
                      getElectron()?.setStartupSettings?.(openAtLogin, val);
                    }}
                    className="h-4 w-4 accent-[#0074e0] rounded cursor-pointer shrink-0"
                  />
                </label>

                <label className="flex items-center justify-between p-3.5 rounded-lg bg-[#12151e] border border-white/[0.06] hover:border-white/[0.12] cursor-pointer transition-colors">
                  <div className="pr-4">
                    <span className="text-xs font-bold text-white block">Minimize to System Tray on Exit (X)</span>
                    <span className="text-[11px] text-[#8b93a7]">
                      Clicking the top-right Close (X) hides the window into the tray so live logging stays active.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={minimizeOnClose}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setMinimizeOnClose(val);
                      getElectron()?.setMinimizeOnClose?.(val);
                    }}
                    className="h-4 w-4 accent-[#0074e0] rounded cursor-pointer shrink-0"
                  />
                </label>

                <label className="flex items-center justify-between p-3.5 rounded-lg bg-[#12151e] border border-[#3898ff]/25 hover:border-[#3898ff]/45 cursor-pointer transition-colors">
                  <div className="pr-4">
                    <span className="text-xs font-bold text-[#68b5ff] block">
                      Auto-Upload Boss Encounters Immediately
                    </span>
                    <span className="text-[11px] text-[#8b93a7]">
                      Automatically stream and publish each wipe or kill as soon as ENCOUNTER_END is written.
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={autoLogging}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setAutoLogging(val);
                      getElectron()?.saveSettings?.({ autoLogging: val });
                    }}
                    className="h-4 w-4 accent-[#0074e0] rounded cursor-pointer shrink-0"
                  />
                </label>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
};
