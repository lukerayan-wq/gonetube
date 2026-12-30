import test from 'node:test';
import assert from 'node:assert/strict';
import { alertsToCsv, createEmptyDb, csvEscape, mergeImportedDb, recordPlaylistSnapshot } from '../lib/diff.js';
import { applySheetReplacedIds, buildAlertKey, buildPlaylistSheetPayload, mapSheetStatus } from '../lib/sheets.js';

const vid = (id, title = `Title ${id}`) => ({ id, title, channel: 'Channel', duration: '3:00' });
const snap = (db, items, day, playlistId = 'P') =>
  recordPlaylistSnapshot(db, { playlistId, title: playlistId, items }, `2026-01-0${day}T00:00:00.000Z`);

for (const reason of ['dismissed', 'replaced', 'removed_by_me']) {
  test(`B2: second loss alerts again after "${reason}"`, () => {
    let r = snap(createEmptyDb(), [vid('a'), vid('b')], 1);
    r = snap(r.db, [vid('a')], 2);
    Object.assign(r.db.playlists.P.alerts.b, { resolved: true, resolvedReason: reason });
    r = snap(r.db, [vid('a'), vid('b')], 3);
    r = snap(r.db, [vid('a')], 4);
    assert.equal(r.summary.newlyMissingCount, 1);
    assert.equal(r.db.playlists.P.alerts.b.resolved, false);
  });
}

test('B5: CSV export neutralizes formulas', () => {
  const csv = alertsToCsv([{ videoId: 'x', title: '=HYPERLINK("http://evil.test","click")' }]);
  assert.match(csv.split('\n')[1], /"'=HYPERLINK/);
});

test('B6: a non-English placeholder alerts and keeps the saved title', () => {
  let r = snap(createEmptyDb(), [vid('a', 'Real Song'), vid('b')], 1);
  r = snap(r.db, [{ id: 'a', title: '[Gelöschtes Video]', channel: '', duration: '' }, vid('b')], 2);
  assert.equal(r.summary.newlyMissingCount, 1);
  assert.equal(r.db.videoVault.a.title, 'Real Song');
});

test('B11: a backup with no snapshot list can be scanned later', () => {
  const db = mergeImportedDb(createEmptyDb(), { playlists: { P: { id: 'P', title: 'P' } } });
  assert.doesNotThrow(() => snap(db, [vid('a')], 1));
});

test('B8 & D1: dismissed alert maps to Dismissed and unavailable maps to Unavailable', () => {
  let r = snap(createEmptyDb(), [vid('a'), vid('b')], 1);
  r = snap(r.db, [vid('a')], 2);
  Object.assign(r.db.playlists.P.alerts.b, { resolved: true, resolvedReason: 'dismissed' });
  const payload = buildPlaylistSheetPayload(r.db, 'P');
  const rowB = payload.rows.find((row) => row.videoId === 'b');
  assert.equal(rowB.resolutionAction, 'Dismissed');
  assert.equal(mapSheetStatus('unavailable'), 'Unavailable');
  assert.equal(mapSheetStatus('became_unavailable'), 'Unavailable');
  assert.equal(mapSheetStatus('preexisting_unavailable'), 'Unavailable');

  // Round-trip Dismissed back into applySheetReplacedIds
  r.db.playlists.P.alerts.b.resolved = false;
  r.db.playlists.P.alerts.b.resolvedReason = null;
  const key = buildAlertKey('P', r.db.playlists.P.alerts.b);
  const applied = applySheetReplacedIds(r.db, 'P', [{ videoId: 'b', resolution: 'Dismissed', alertKey: key }]);
  assert.equal(applied.resolvedCount, 1);
  assert.equal(applied.db.playlists.P.alerts.b.resolvedReason, 'dismissed');
});

test('B7: alertKey mismatch prevents old Archive row from closing a re-opened alert', () => {
  let r = snap(createEmptyDb(), [vid('a'), vid('b')], 1);
  r = snap(r.db, [vid('a')], 2);
  const oldKey = buildAlertKey('P', r.db.playlists.P.alerts.b);
  // User re-opens alert later -> gets new reopenedAt -> new key
  r.db.playlists.P.alerts.b.reopenedAt = '2026-01-05T00:00:00.000Z';
  const newKey = buildAlertKey('P', r.db.playlists.P.alerts.b);
  assert.notEqual(oldKey, newKey);

  const applied = applySheetReplacedIds(r.db, 'P', [{ videoId: 'b', resolution: 'Replaced', alertKey: oldKey }]);
  assert.equal(applied.resolvedCount, 0);
  assert.equal(applied.db.playlists.P.alerts.b.resolved, false);
});

test('C8: mergeImportedDb rejects malformed nested null snapshots or alerts', () => {
  const db = createEmptyDb();
  assert.throws(
    () => mergeImportedDb(db, { playlists: { PL: { snapshots: [null], alerts: {} } } }),
    /malformed/i
  );
  assert.throws(
    () => mergeImportedDb(db, { playlists: { PL: { snapshots: [], alerts: { bad: null } } } }),
    /malformed/i
  );
});

test('C9: mergeImportedDb keeps newer second-loss alert over older restored alert', () => {
  let local = createEmptyDb();
  local = recordPlaylistSnapshot(local, { playlistId: 'PL', title: 'Mix', items: [vid('v1', 'A'), vid('v2', 'B')] }, '2026-12-01T00:00:00Z').db;
  local = recordPlaylistSnapshot(local, { playlistId: 'PL', title: 'Mix', items: [vid('v1', 'A')] }, '2026-12-02T00:00:00Z').db;
  local = recordPlaylistSnapshot(local, { playlistId: 'PL', title: 'Mix', items: [vid('v1', 'A'), vid('v2', 'B')] }, '2026-12-03T00:00:00Z').db;
  assert.equal(local.playlists.PL.alerts.v2.resolved, true);

  const newerBackup = recordPlaylistSnapshot(local, { playlistId: 'PL', title: 'Mix', items: [vid('v1', 'A')] }, '2026-12-10T00:00:00Z').db;
  const merged = mergeImportedDb(local, newerBackup);
  assert.equal(merged.playlists.PL.alerts.v2.resolved, false, 'Newer second-loss alert must stay active after merge');
  assert.equal(merged.playlists.PL.alerts.v2.detectedAt, '2026-12-10T00:00:00Z');
});

test('C16: csvEscape neutralizes leading whitespace before formula characters', () => {
  assert.equal(csvEscape('  =1+1'), "'  =1+1");
  assert.equal(csvEscape('\n=SUM(A1)'), '"\'\n=SUM(A1)"');
});
