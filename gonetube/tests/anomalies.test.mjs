import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSnapshotAnomalies, createEmptyDb, recordPlaylistSnapshot } from '../lib/diff.js';

const vid = (id) => ({ id, title: `Title ${id}`, channel: 'Ch', duration: '3:00' });

test('B10: refuses mass blank-title scan and asks for confirmation', () => {
  const prev = recordPlaylistSnapshot(
    createEmptyDb(),
    { playlistId: 'P', title: 'P', items: [vid('1'), vid('2'), vid('3')] },
    '2026-01-01T00:00:00.000Z'
  ).db;

  const anomaly = checkSnapshotAnomalies(prev, {
    playlistId: 'P',
    expectedTotal: 3,
    items: [
      { id: '1', title: '', channel: '', duration: '' },
      { id: '2', title: '', channel: '', duration: '' },
      { id: '3', title: '', channel: '', duration: '' }
    ]
  });
  assert.equal(anomaly.needsConfirm, true);
  assert.equal(anomaly.reason, 'mass_unavailable');
});

test('B1: asks for confirmation when header total is unreadable and count drops > 20% by >= 5 videos', () => {
  const items10 = Array.from({ length: 10 }, (_, i) => vid(`v${i + 1}`));
  const prev = recordPlaylistSnapshot(
    createEmptyDb(),
    { playlistId: 'P', title: 'P', items: items10 },
    '2026-01-01T00:00:00.000Z'
  ).db;

  // Header total unreadable (null) and only 4 videos loaded (drop of 6 = 60%)
  const dropAnomaly = checkSnapshotAnomalies(prev, {
    playlistId: 'P',
    expectedTotal: null,
    items: items10.slice(0, 4)
  });
  assert.equal(dropAnomaly.needsConfirm, true);
  assert.equal(dropAnomaly.reason, 'count_drop');

  // Normal deletion of 2 videos does not trigger false confirmation
  const okCheck = checkSnapshotAnomalies(prev, {
    playlistId: 'P',
    expectedTotal: null,
    items: items10.slice(0, 8)
  });
  assert.equal(okCheck.needsConfirm, false);
});
