/**
 * R12: Unified local path guard for Desktop IPC handlers.
 * Rejects UNC shares (\\srv\share, //srv/share, /\srv\share, \/srv/share) and Windows device paths (\\?\, \\.\)
 * on both the raw input and the resolved win32/native path.
 */
import path from 'node:path';

export function isUncOrDevicePath(candidate) {
  if (typeof candidate !== 'string') return true;
  const trimmed = candidate.trim();
  if (!trimmed) return true;
  // Raw check: any leading double slash/backslash mix or device prefix
  if (/^([\\/]{2}|[\\/]\?[\\/]|[\\/]\.[\\/])/.test(trimmed)) return true;
  // Resolved win32 check catches /\srv\share\x.txt -> \\srv\share\x.txt
  const winResolved = path.win32.resolve(trimmed);
  if (/^(\\\\|\/\/)/.test(winResolved)) return true;
  const nativeResolved = path.resolve(trimmed);
  if (/^(\\\\|\/\/)/.test(nativeResolved)) return true;
  return false;
}

export function assertSafeLocalPath(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) {
    return { ok: false, error: 'A valid local file path is required.' };
  }
  if (isUncOrDevicePath(candidate)) {
    return { ok: false, error: 'Network (UNC) and Windows device paths are not allowed.' };
  }
  return { ok: true, resolved: path.resolve(candidate.trim()) };
}

export function assertAllowedCombatLogPath(candidate, configuredLogPath) {
  const safe = assertSafeLocalPath(candidate);
  if (!safe.ok) return safe;
  const base = path.basename(safe.resolved);
  if (!/^wowcombatlog.*\.txt$/i.test(base)) {
    return { ok: false, error: 'Only WoWCombatLog*.txt files may be modified.' };
  }
  const safeCfg = assertSafeLocalPath(configuredLogPath);
  if (!safeCfg.ok) return safeCfg;
  const targetDir = path.dirname(safe.resolved).toLowerCase();
  const allowedDir = path.dirname(safeCfg.resolved).toLowerCase();
  if (targetDir !== allowedDir) {
    return { ok: false, error: 'Action is restricted to your configured WoW Logs folder.' };
  }
  return { ok: true, resolved: safe.resolved };
}
