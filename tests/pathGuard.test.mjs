/**
 * R12: Unit tests for electron/pathGuard.mjs
 * Proves UNC and Windows device paths (including mixed-slash /\srv\share) are rejected.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isUncOrDevicePath, assertSafeLocalPath } from '../electron/pathGuard.mjs';

test('R12: rejects UNC shares, mixed-slash UNC, and Windows device paths', () => {
  const badPaths = [
    '/\\srv\\share\\x.txt',
    '\\/srv/share/x.txt',
    '\\\\srv\\share',
    '\\\\srv\\share\\WoWCombatLog.txt',
    '//srv/share/WoWCombatLog.txt',
    '\\\\?\\UNC\\srv\\share\\x.txt',
    '\\\\?\\C:\\Windows\\System32',
    '\\\\.\\PhysicalDrive0',
    '',
  ];
  for (const p of badPaths) {
    assert.equal(isUncOrDevicePath(p), true, `Expected UNC/device rejection for ${p}`);
    assert.equal(assertSafeLocalPath(p).ok, false, `Expected assertSafeLocalPath false for ${p}`);
  }
});

test('R12: allows normal local Windows combat log paths', () => {
  const goodPaths = [
    'C:\\Program Files (x86)\\World of Warcraft\\_retail_\\Logs\\WoWCombatLog.txt',
    'D:\\Games\\WoW\\_retail_\\Logs\\WoWCombatLog-120426_201500.txt',
  ];
  for (const p of goodPaths) {
    assert.equal(isUncOrDevicePath(p), false, `Expected local path allowed for ${p}`);
    assert.equal(assertSafeLocalPath(p).ok, true, `Expected assertSafeLocalPath true for ${p}`);
  }
});
