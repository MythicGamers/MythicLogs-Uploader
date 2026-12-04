/**
 * R4: Atomic, lock-guarded, disk-backed retry queue for live combat log pulls.
 * - Single in-memory queue + isFlushing lock (never double-sends or overwrites enqueues during flush)
 * - Atomic disk persistence (write temp file + rename)
 * - Keyed by pull.id; each item carries its own reportId/session/guild/realm/region/logDate/accountKey
 * - 5xx / network -> backoff retry; 401 -> pause until resumeAfterAuth(); 400/403/413 -> drop & notify
 */
import fs from 'node:fs';
import path from 'node:path';

export function createRetryQueue({
  filePath,
  uploadFn,
  onDrop = () => {},
  onAuthPaused = () => {},
  maxItems = 25,
  initialBackoffMs = 5000,
  maxBackoffMs = 60000,
  scheduleTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  let items = loadFromDisk(filePath);
  let isFlushing = false;
  let isPausedForAuth = false;
  let backoffMs = initialBackoffMs;
  let timer = null;

  function loadFromDisk(fp) {
    if (!fp) return [];
    try {
      if (fs.existsSync(fp)) {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // Corrupt queue file -> start clean without crashing
    }
    return [];
  }

  function persist() {
    if (!filePath) return;
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(items), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch {
      // Best-effort persistence
    }
  }

  function stripLargeReplay(item) {
    try {
      if (item?.pull?.replay && JSON.stringify(item).length > 512 * 1024) {
        const { replay: _unused, ...restPull } = item.pull;
        return { ...item, pull: restPull };
      }
    } catch {}
    return item;
  }

  function scheduleRetry() {
    if (timer || isPausedForAuth || items.length === 0) return;
    timer = scheduleTimer(() => {
      timer = null;
      void flush();
    }, backoffMs);
  }

  function enqueue(rawItem) {
    if (!rawItem?.pull?.id) return;
    const item = stripLargeReplay({ ...rawItem, queuedAt: rawItem.queuedAt || Date.now() });
    const idx = items.findIndex((x) => x.pull?.id === item.pull.id);
    if (idx >= 0) {
      items[idx] = item;
    } else {
      items.push(item);
      if (items.length > maxItems) {
        items = items.slice(-maxItems);
      }
    }
    persist();
    scheduleRetry();
  }

  async function flush() {
    if (isFlushing || isPausedForAuth || items.length === 0) return;
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    isFlushing = true;
    try {
      while (items.length > 0 && !isPausedForAuth) {
        const current = items[0];
        const key = current.pull?.id;
        let result;
        try {
          result = await uploadFn(current);
        } catch (err) {
          result = { ok: false, status: 0, error: err instanceof Error ? err.message : 'Network error' };
        }

        if (result && result.ok) {
          // Remove by key only — preserves any new items enqueued while awaiting uploadFn
          items = items.filter((x) => x.pull?.id !== key);
          persist();
          backoffMs = initialBackoffMs;
          continue;
        }

        const status = Number(result?.status || 0);
        if (status === 401) {
          isPausedForAuth = true;
          onAuthPaused(current);
          break;
        }

        if (status === 400 || status === 403 || status === 413) {
          items = items.filter((x) => x.pull?.id !== key);
          persist();
          onDrop(current, result?.error || `HTTP ${status}`);
          continue;
        }

        // 5xx or network error -> keep item, back off and retry later
        backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
        scheduleRetry();
        break;
      }
    } finally {
      isFlushing = false;
    }
  }

  function resumeAfterAuth() {
    isPausedForAuth = false;
    backoffMs = initialBackoffMs;
    return flush();
  }

  function clear() {
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
    isPausedForAuth = false;
    backoffMs = initialBackoffMs;
    items = [];
    persist();
  }

  return {
    enqueue,
    flush,
    resumeAfterAuth,
    clear,
    getItems: () => [...items],
    size: () => items.length,
    isPaused: () => isPausedForAuth,
  };
}
