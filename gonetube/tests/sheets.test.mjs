import test from 'node:test';
import assert from 'node:assert/strict';
import { createEmptyDb, recordPlaylistSnapshot } from '../lib/diff.js';
import {
  applySheetReplacedIds,
  buildAlternativeSearchUrl,
  buildPlaylistSheetPayload,
  cleanYouTubeUrl,
  generateSecretKey,
  injectSecretKeyIntoAppsScript,
  mapSheetStatus,
  validateWebAppUrl
} from '../lib/sheets.js';

test('validateWebAppUrl accepts deployed /exec URLs and rejects editor or non-Google URLs', () => {
  const ok = validateWebAppUrl('https://script.google.com/macros/s/AKfycbx12345/exec');
  assert.equal(ok.valid, true);
  assert.equal(ok.normalized, 'https://script.google.com/macros/s/AKfycbx12345/exec');

  assert.equal(validateWebAppUrl('').valid, false);
  assert.equal(validateWebAppUrl('https://script.google.com/home/projects/abc/edit').valid, false);
  assert.equal(validateWebAppUrl('https://example.com/exec').valid, false);
  assert.equal(validateWebAppUrl('http://script.google.com/macros/s/abc/exec').valid, false);
});

test('cleanYouTubeUrl and buildAlternativeSearchUrl format clean links', () => {
  assert.equal(cleanYouTubeUrl('dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(
    buildAlternativeSearchUrl('abc12345678', 'Midnight Drive', 'WaveFM'),
    'https://www.youtube.com/results?search_query=Midnight%20Drive%20WaveFM'
  );
  assert.equal(
    buildAlternativeSearchUrl('abc12345678', '', ''),
    'https://www.google.com/search?q=%22abc12345678%22'
  );
});

test('buildPlaylistSheetPayload produces Active, Private, and Hidden rows with Find Alternative links only on non-Active rows', () => {
  let db = createEmptyDb();
  db = recordPlaylistSnapshot(
    db,
    {
      playlistId: 'WL',
      title: 'Watch Later',
      items: [
        { id: 'vid1', title: 'Neon Nights', channel: 'SynthLab', duration: '3:42', position: 1 },
        { id: 'vid2', title: 'Midnight Drive', channel: 'WaveFM', duration: '4:15', position: 2 },
        { id: 'vid3', title: 'Tokyo Rain', channel: 'Analog84', duration: '6:08', position: 3 }
      ]
    },
    '2026-12-01T00:00:00.000Z'
  ).db;

  // Snapshot 2: vid2 disappeared (Hidden), vid3 became [Private video]
  db = recordPlaylistSnapshot(
    db,
    {
      playlistId: 'WL',
      title: 'Watch Later',
      hiddenCount: 1,
      items: [
        { id: 'vid1', title: 'Neon Nights', channel: 'SynthLab', duration: '3:42', position: 1 },
        { id: 'vid3', title: '[Private video]', channel: '', duration: '', position: 2 }
      ]
    },
    '2026-12-30T00:00:00.000Z'
  ).db;

  const payload = buildPlaylistSheetPayload(db, 'WL');
  assert.equal(payload.action, 'sync_playlist');
  assert.equal(payload.playlist.title, 'Watch Later');
  assert.equal(payload.rows.length, 3);

  const r1 = payload.rows.find((r) => r.videoId === 'vid1');
  assert.equal(r1.status, 'Active');
  assert.equal(r1.findAlternativeUrl, '');
  assert.equal(r1.url, 'https://www.youtube.com/watch?v=vid1');

  const r2 = payload.rows.find((r) => r.videoId === 'vid2');
  assert.equal(r2.status, 'Hidden');
  assert.equal(r2.title, 'Midnight Drive');
  assert.equal(r2.channel, 'WaveFM');
  assert.equal(r2.lastSeen, '2026-12-01');
  assert.match(r2.findAlternativeUrl, /Midnight%20Drive%20WaveFM/);
  assert.equal(r2.findAlternativeLabel, 'Search YT');

  const r3 = payload.rows.find((r) => r.videoId === 'vid3');
  assert.equal(r3.status, 'Private');
  assert.equal(r3.title, 'Tokyo Rain');
  assert.equal(r3.channel, 'Analog84');
  assert.match(r3.findAlternativeUrl, /Tokyo%20Rain%20Analog84/);
});

test('mapSheetStatus maps internal statuses cleanly', () => {
  assert.equal(mapSheetStatus('available'), 'Active');
  assert.equal(mapSheetStatus('deleted'), 'Deleted');
  assert.equal(mapSheetStatus('became_private'), 'Private');
  assert.equal(mapSheetStatus('missing_from_playlist'), 'Hidden');
});

test('applySheetReplacedIds marks Replaced and Removed by Me alerts from Google Sheets as resolved locally', () => {
  let db = createEmptyDb();
  db = recordPlaylistSnapshot(
    db,
    {
      playlistId: 'PL_TEST',
      title: 'Music',
      items: [
        { id: 'v1', title: 'Song 1', channel: 'Art', duration: '3:00', position: 1 },
        { id: 'v2', title: 'Hello', channel: 'Spinnin', duration: '3:30', position: 2 },
        { id: 'v3', title: 'I Wish', channel: 'Altra', duration: '4:09', position: 3 }
      ]
    },
    '2026-12-01T00:00:00.000Z'
  ).db;

  db = recordPlaylistSnapshot(
    db,
    {
      playlistId: 'PL_TEST',
      title: 'Music',
      items: [{ id: 'v1', title: 'Song 1', channel: 'Art', duration: '3:00', position: 1 }]
    },
    '2026-12-02T00:00:00.000Z'
  ).db;

  assert.equal(db.playlists.PL_TEST.alerts.v2.resolved, false);
  assert.equal(db.playlists.PL_TEST.alerts.v3.resolved, false);

  const applied = applySheetReplacedIds(
    db,
    'PL_TEST',
    [
      { videoId: 'v2', resolution: 'Replaced' },
      { videoId: 'v3', resolution: 'Removed by Me' }
    ],
    '2026-12-03T00:00:00.000Z'
  );
  assert.equal(applied.resolvedCount, 2);
  assert.equal(applied.db.playlists.PL_TEST.alerts.v2.resolved, true);
  assert.equal(applied.db.playlists.PL_TEST.alerts.v2.resolvedReason, 'replaced');
  assert.equal(applied.db.playlists.PL_TEST.alerts.v3.resolved, true);
  assert.equal(applied.db.playlists.PL_TEST.alerts.v3.resolvedReason, 'removed_by_me');

  // Verify outbound payload carries exact resolutionAction strings
  const payload = buildPlaylistSheetPayload(applied.db, 'PL_TEST');
  const row2 = payload.rows.find((r) => r.videoId === 'v2');
  const row3 = payload.rows.find((r) => r.videoId === 'v3');
  assert.equal(row2.resolutionAction, 'Replaced');
  assert.equal(row3.resolutionAction, 'Removed by Me');
});

test('S1: generateSecretKey creates unique 32-char hex keys and injectSecretKeyIntoAppsScript embeds key', () => {
  const k1 = generateSecretKey();
  const k2 = generateSecretKey();
  assert.match(k1, /^[0-9a-f]{32}$/);
  assert.match(k2, /^[0-9a-f]{32}$/);
  assert.notEqual(k1, k2);

  const template = "var GONETUBE_SECRET_KEY = '';\nvar META_KEY_ROLE = 'gonetube_role';";
  const injected = injectSecretKeyIntoAppsScript(template, k1);
  assert.ok(injected.includes(`var GONETUBE_SECRET_KEY = '${k1}';`));
  assert.ok(injected.includes("var META_KEY_ROLE = 'gonetube_role';"));
});
