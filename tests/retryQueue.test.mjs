/**
 * R4: Unit tests for electron/retryQueue.mjs
 * Proves all 5 required behaviors:
 * 1. An enqueue during an active flush is kept (never overwritten by stale snapshot)
 * 2. Two concurrent flush() calls never double-send
 * 3. A 403 item is dropped and the next item in the queue still sends
 * 4. A 401 pauses the queue, and resumeAfterAuth() sends the queued item
 * 5. Retried pulls always send their stored reportId
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRetryQueue } from '../electron/retryQueue.mjs';

function makeTempQueuePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-retry-'));
  return { dir, filePath: path.join(dir, 'live_retry_queue.json') };
}

test('R4.1 & R4.5: enqueue during active flush is kept and stored reportId is preserved', async () => {
  const { dir, filePath } = makeTempQueuePath();
  const sent = [];
  let releaseFirst;
  const firstInFlight = new Promise((r) => { releaseFirst = r; });
  let firstStarted;
  const firstStartedPromise = new Promise((r) => { firstStarted = r; });

  const q = createRetryQueue({
    filePath,
    uploadFn: async (item) => {
      sent.push({ id: item.pull.id, reportId: item.reportId });
      if (item.pull.id === 'pull-1') {
        firstStarted();
        await firstInFlight;
      }
      return { ok: true, status: 200 };
    },
    scheduleTimer: () => null,
    clearTimer: () => {},
  });

  q.enqueue({ pull: { id: 'pull-1', pullNumber: 1, bossName: 'BossA' }, reportId: 'ml-session-fixed' });
  const flushPromise = q.flush();
  await firstStartedPromise;

  // Enqueue pull-2 WHILE pull-1 is mid-flight
  q.enqueue({ pull: { id: 'pull-2', pullNumber: 2, bossName: 'BossA' }, reportId: 'ml-session-fixed' });
  releaseFirst();
  await flushPromise;

  assert.deepEqual(sent, [
    { id: 'pull-1', reportId: 'ml-session-fixed' },
    { id: 'pull-2', reportId: 'ml-session-fixed' },
  ]);
  assert.equal(q.size(), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R4.2: two concurrent flushes do not double-send', async () => {
  const { dir, filePath } = makeTempQueuePath();
  let calls = 0;
  const q = createRetryQueue({
    filePath,
    uploadFn: async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true, status: 200 };
    },
    scheduleTimer: () => null,
    clearTimer: () => {},
  });

  q.enqueue({ pull: { id: 'pull-1' }, reportId: 'ml-1' });
  await Promise.all([q.flush(), q.flush(), q.flush()]);
  assert.equal(calls, 1);
  assert.equal(q.size(), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R4.3: a 403 item is dropped and the next queued item still sends', async () => {
  const { dir, filePath } = makeTempQueuePath();
  const dropped = [];
  const succeeded = [];
  const q = createRetryQueue({
    filePath,
    uploadFn: async (item) => {
      if (item.pull.id === 'pull-bad') {
        return { ok: false, status: 403, error: 'Rank not permitted' };
      }
      succeeded.push(item.pull.id);
      return { ok: true, status: 200 };
    },
    onDrop: (item, reason) => dropped.push({ id: item.pull.id, reason }),
    scheduleTimer: () => null,
    clearTimer: () => {},
  });

  q.enqueue({ pull: { id: 'pull-bad' }, reportId: 'ml-1' });
  q.enqueue({ pull: { id: 'pull-good' }, reportId: 'ml-1' });
  await q.flush();

  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].id, 'pull-bad');
  assert.deepEqual(succeeded, ['pull-good']);
  assert.equal(q.size(), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R4.4: a 401 pauses the queue and resumeAfterAuth sends the queued pull', async () => {
  const { dir, filePath } = makeTempQueuePath();
  let signedIn = false;
  let pausedCount = 0;
  const sent = [];

  const q = createRetryQueue({
    filePath,
    uploadFn: async (item) => {
      if (!signedIn) return { ok: false, status: 401, error: 'Token expired' };
      sent.push({ id: item.pull.id, reportId: item.reportId });
      return { ok: true, status: 200 };
    },
    onAuthPaused: () => { pausedCount += 1; },
    scheduleTimer: () => null,
    clearTimer: () => {},
  });

  q.enqueue({ pull: { id: 'pull-9' }, reportId: 'ml-raid-9' });
  await q.flush();

  assert.equal(q.isPaused(), true);
  assert.equal(pausedCount, 1);
  assert.equal(q.size(), 1);
  assert.equal(sent.length, 0);

  // User signs back in -> resumeAfterAuth flushes with the stored reportId
  signedIn = true;
  await q.resumeAfterAuth();

  assert.equal(q.isPaused(), false);
  assert.equal(q.size(), 0);
  assert.deepEqual(sent, [{ id: 'pull-9', reportId: 'ml-raid-9' }]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('#8: two separate raids with same pull.id (pull-1) never collide and both survive restart', async () => {
  const { dir, filePath } = makeTempQueuePath();
  const q1 = createRetryQueue({
    filePath,
    uploadFn: async () => ({ ok: false, status: 503 }),
    scheduleTimer: () => null,
    clearTimer: () => {},
  });

  q1.enqueue({ pull: { id: 'pull-1', bossName: 'RaidOneBoss' }, reportId: 'ml-raid-A' });
  q1.enqueue({ pull: { id: 'pull-1', bossName: 'RaidTwoBoss' }, reportId: 'ml-raid-B' });
  assert.equal(q1.size(), 2, 'Distinct reportIds with same pull.id must both remain queued');

  // Simulate app restart by creating a new queue instance pointing at the same filePath
  const delivered = [];
  const q2 = createRetryQueue({
    filePath,
    uploadFn: async (item) => {
      delivered.push({ reportId: item.reportId, pullId: item.pull.id, bossName: item.pull.bossName });
      return { ok: true, status: 200 };
    },
    scheduleTimer: () => null,
    clearTimer: () => {},
  });

  await q2.flush();
  assert.deepEqual(delivered, [
    { reportId: 'ml-raid-A', pullId: 'pull-1', bossName: 'RaidOneBoss' },
    { reportId: 'ml-raid-B', pullId: 'pull-1', bossName: 'RaidTwoBoss' },
  ]);
  assert.equal(q2.size(), 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('C3: default cap holds 30+ pulls without dropping, and eviction calls onDrop explicitly', async () => {
  const { dir, filePath } = makeTempQueuePath();
  // Default cap (200) holds 30 pulls without any drops
  const defaultDrops = [];
  const qDefault = createRetryQueue({
    filePath,
    uploadFn: async () => ({ ok: false, status: 503 }),
    onDrop: (item, reason) => defaultDrops.push({ id: item.pull.id, reason }),
    scheduleTimer: () => null,
    clearTimer: () => {},
  });
  for (let i = 1; i <= 30; i++) {
    qDefault.enqueue({ pull: { id: `pull-${i}` }, reportId: 'ml-long-raid' });
  }
  assert.equal(qDefault.size(), 30);
  assert.equal(defaultDrops.length, 0);

  // Explicit small cap triggers onDrop for evicted items (never silent)
  const capDir = makeTempQueuePath();
  const evicted = [];
  const qSmall = createRetryQueue({
    filePath: capDir.filePath,
    maxItems: 3,
    uploadFn: async () => ({ ok: false, status: 503 }),
    onDrop: (item, reason) => evicted.push({ id: item.pull.id, reason }),
    scheduleTimer: () => null,
    clearTimer: () => {},
  });
  for (let i = 1; i <= 5; i++) {
    qSmall.enqueue({ pull: { id: `pull-${i}` }, reportId: 'ml-cap-test' });
  }
  assert.equal(qSmall.size(), 3);
  assert.deepEqual(evicted.map((e) => e.id), ['pull-1', 'pull-2']);
  assert.ok(evicted[0].reason.includes('full'));

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(capDir.dir, { recursive: true, force: true });
});

test('#9: large >600 KB replay is preserved via sidecar across restart and cleaned up after delivery', async () => {
  const { dir, filePath } = makeTempQueuePath();
  const largeReplay = {
    intervalMs: 1000,
    durationMs: 420000,
    frames: 'x'.repeat(650 * 1024),
  };

  const q1 = createRetryQueue({
    filePath,
    uploadFn: async () => ({ ok: false, status: 503 }),
    scheduleTimer: () => null,
    clearTimer: () => {},
  });
  q1.enqueue({
    pull: { id: 'pull-replay-1', bossName: 'ReplayBoss', replay: largeReplay },
    reportId: 'ml-replay-raid',
  });

  // Queue index file stays small because replay lives in sidecar
  const queueJsonSize = fs.statSync(filePath).size;
  assert.ok(queueJsonSize < 10 * 1024, `Expected compact queue JSON, got ${queueJsonSize} bytes`);
  const replayDir = `${filePath}.replays`;
  assert.equal(fs.readdirSync(replayDir).length, 1);

  // Simulate restart and flush
  let receivedReplay = null;
  const q2 = createRetryQueue({
    filePath,
    uploadFn: async (item) => {
      receivedReplay = item.pull.replay;
      return { ok: true, status: 200 };
    },
    scheduleTimer: () => null,
    clearTimer: () => {},
  });

  await q2.flush();
  assert.ok(receivedReplay, 'Replay must be hydrated before calling uploadFn');
  assert.equal(receivedReplay.frames.length, 650 * 1024);
  assert.equal(fs.readdirSync(replayDir).length, 0, 'Replay sidecar must be deleted after successful delivery');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('SHOULD #11: re-queuing the same pull mid-flight does not delete the newer pull or its replay sidecar', async () => {
  const { dir, filePath } = makeTempQueuePath();
  let releaseFirst;
  const firstInFlight = new Promise((r) => { releaseFirst = r; });
  let firstStarted;
  const firstStartedPromise = new Promise((r) => { firstStarted = r; });
  const received = [];

  const q = createRetryQueue({
    filePath,
    uploadFn: async (item) => {
      received.push({ id: item.pull.id, tag: item.pull.replay?.tag });
      if (received.length === 1) {
        firstStarted();
        await firstInFlight;
      }
      return { ok: true, status: 200 };
    },
    scheduleTimer: () => null,
    clearTimer: () => {},
  });

  q.enqueue({ pull: { id: 'pull-1', replay: { tag: 'v1' } }, reportId: 'ml-race-1' });
  const flushPromise = q.flush();
  await firstStartedPromise;

  // Re-enqueue the SAME reportId::pullId with a newer replay while v1 is mid-flight
  q.enqueue({ pull: { id: 'pull-1', replay: { tag: 'v2' } }, reportId: 'ml-race-1' });
  releaseFirst();
  await flushPromise;

  assert.deepEqual(received, [
    { id: 'pull-1', tag: 'v1' },
    { id: 'pull-1', tag: 'v2' },
  ]);
  assert.equal(q.size(), 0);
  const replayDir = `${filePath}.replays`;
  assert.equal(fs.readdirSync(replayDir).length, 0, 'All sidecars cleaned up after both deliveries');
  fs.rmSync(dir, { recursive: true, force: true });
});


