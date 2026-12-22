/**
 * R4 / C3 / #8 / #9: Atomic, lock-guarded, disk-backed retry queue for live combat log pulls.
 * - Single in-memory queue + isFlushing lock (never double-sends or overwrites enqueues during flush)
 * - Atomic disk persistence (write temp file + rename)
 * - Composite key `reportId::pullId` so pulls from separate raids never collide (#8)
 * - Default cap 200 pulls with explicit onDrop notification if evicted (C3)
 * - Never strips pull.replay; stores replay blobs in per-item sidecar files on disk and cleans up after delivery (#9)
 * - 5xx / network -> backoff retry; 401 -> pause until resumeAfterAuth(); 400/403/413 -> drop & notify
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function getRetryItemKey(item) {
  const reportId = String(item?.reportId || 'default');
  const pullId = String(item?.pull?.id || '');
  return `${reportId}::${pullId}`;
}

export function createRetryQueue({
  filePath,
  uploadFn,
  onDrop = () => {},
  onAuthPaused = () => {},
  maxItems = 200,
  initialBackoffMs = 5000,
  maxBackoffMs = 60000,
  scheduleTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const replayDir = filePath ? `${filePath}.replays` : '';
  let items = loadFromDisk(filePath);
  let isFlushing = false;
  let inFlightNonce = '';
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

  function sidecarFileForKey(key, nonce = '') {
    if (!replayDir) return '';
    const hash = crypto.createHash('sha1').update(String(key)).digest('hex');
    const safeNonce = String(nonce || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 24);
    return path.join(replayDir, safeNonce ? `${hash}-${safeNonce}.json` : `${hash}.json`);
  }

  function writeReplaySidecar(key, nonce, replay) {
    if (!replayDir || !replay) return '';
    try {
      fs.mkdirSync(replayDir, { recursive: true });
      const target = sidecarFileForKey(key, nonce);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(replay), 'utf8');
      fs.renameSync(tmp, target);
      return path.basename(target);
    } catch {
      return '';
    }
  }

  function readReplaySidecar(sidecarName) {
    if (!replayDir || !sidecarName) return null;
    try {
      const target = path.join(replayDir, path.basename(String(sidecarName)));
      if (fs.existsSync(target)) {
        return JSON.parse(fs.readFileSync(target, 'utf8'));
      }
    } catch {
      // Best-effort read
    }
    return null;
  }

  function deleteReplaySidecar(item) {
    if (!replayDir || !item?._replaySidecar) return;
    try {
      const target = path.join(replayDir, path.basename(String(item._replaySidecar)));
      if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch {
      // Best-effort cleanup
    }
  }

  function dehydrateForQueue(rawItem) {
    const key = getRetryItemKey(rawItem);
    const nonce = crypto.randomBytes(8).toString('hex');
    const base = { ...rawItem, queuedAt: rawItem.queuedAt || Date.now(), _nonce: nonce };
    if (filePath && base.pull?.replay) {
      const sidecar = writeReplaySidecar(key, nonce, base.pull.replay);
      if (sidecar) {
        const { replay: _moved, ...restPull } = base.pull;
        return { ...base, pull: restPull, _replaySidecar: sidecar };
      }
    }
    return base;
  }

  function hydrateForUpload(storedItem) {
    if (!storedItem) return storedItem;
    const { _replaySidecar, _nonce, ...cleanItem } = storedItem;
    if (_replaySidecar && !cleanItem.pull?.replay) {
      const replay = readReplaySidecar(_replaySidecar);
      if (replay) {
        return { ...cleanItem, pull: { ...cleanItem.pull, replay } };
      }
    }
    return cleanItem;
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

  function scheduleRetry() {
    if (timer || isPausedForAuth || items.length === 0) return;
    timer = scheduleTimer(() => {
      timer = null;
      void flush();
    }, backoffMs);
  }

  function enqueue(rawItem) {
    if (!rawItem?.pull?.id) return;
    const item = dehydrateForQueue(rawItem);
    const key = getRetryItemKey(item);
    const idx = items.findIndex((x) => getRetryItemKey(x) === key);
    if (idx >= 0) {
      const prev = items[idx];
      items[idx] = item;
      // Delete replaced sidecar only if it isn't currently being uploaded (flush cleans up its own sidecar)
      if (prev?._replaySidecar && prev._nonce !== inFlightNonce) {
        deleteReplaySidecar(prev);
      }
    } else {
      items.push(item);
      if (items.length > maxItems) {
        const evicted = items.splice(0, items.length - maxItems);
        for (const dropped of evicted) {
          const hydratedDropped = hydrateForUpload(dropped);
          deleteReplaySidecar(dropped);
          onDrop(hydratedDropped, `Retry queue full (${maxItems} pulls) — please re-upload this combat log manually.`);
        }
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
        const currentStored = items[0];
        const key = getRetryItemKey(currentStored);
        const sentNonce = currentStored._nonce || '';
        inFlightNonce = sentNonce;
        const current = hydrateForUpload(currentStored);
        let result;
        try {
          result = await uploadFn(current);
        } catch (err) {
          result = { ok: false, status: 0, error: err instanceof Error ? err.message : 'Network error' };
        } finally {
          inFlightNonce = '';
        }

        const isSameInstance = (x) => getRetryItemKey(x) === key && (x._nonce || '') === sentNonce;

        if (result && result.ok) {
          // #11: Remove ONLY if the exact same nonce instance is still queued — never delete a newer re-queued pull or its sidecar
          items = items.filter((x) => !isSameInstance(x));
          deleteReplaySidecar(currentStored);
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

        if (status === 400 || status === 403 || status === 404 || status === 409 || status === 413 || status === 422) {
          items = items.filter((x) => !isSameInstance(x));
          deleteReplaySidecar(currentStored);
          persist();
          onDrop(current, result?.error || `HTTP ${status}`);
          continue;
        }

        // 5xx or network error -> track attempts; skip poisoned item after maxAttempts so the queue never blocks forever
        const maxAttempts = Number(options.maxAttempts || 5);
        currentStored._attempts = Number(currentStored._attempts || 0) + 1;
        if (currentStored._attempts >= maxAttempts) {
          items = items.filter((x) => !isSameInstance(x));
          deleteReplaySidecar(currentStored);
          persist();
          onDrop(current, result?.error || `Dropped after ${maxAttempts} failed attempts (HTTP ${status || 'network'})`);
          backoffMs = initialBackoffMs;
          continue;
        }
        persist();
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
    for (const item of items) {
      deleteReplaySidecar(item);
    }
    items = [];
    persist();
  }

  return {
    enqueue,
    flush,
    resumeAfterAuth,
    clear,
    getItems: () => items.map((x) => hydrateForUpload(x)),
    size: () => items.length,
    isPaused: () => isPausedForAuth,
  };
}
