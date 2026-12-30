import test from 'node:test';
import assert from 'node:assert/strict';
import {
  alertsToCsv,
  buildLookupLinks,
  classifyVideoStatus,
  compareTwoSnapshots,
  createEmptyDb,
  mergeImportedDb,
  recordPlaylistSnapshot
} from '../lib/diff.js';

test('classifyVideoStatus identifies available, deleted, private, and unavailable titles', () => {
  assert.equal(classifyVideoStatus('Lofi Hip Hop Radio'), 'available');
  assert.equal(classifyVideoStatus('[Deleted video]'), 'deleted');
  assert.equal(classifyVideoStatus('Deleted video'), 'deleted');
  assert.equal(classifyVideoStatus('[Private video]'), 'private');
  assert.equal(classifyVideoStatus('Private video'), 'private');
  assert.equal(classifyVideoStatus('[Unavailable video]'), 'unavailable');
  assert.equal(classifyVideoStatus(''), 'unavailable');
});

test('detects both hidden-missing and explicitly-deleted/privated videos with saved titles', () => {
  let db = createEmptyDb();

  // Snapshot 1: 4 normal videos + 1 already deleted before tracking
  const r1 = recordPlaylistSnapshot(
    db,
    {
      playlistId: 'PL_MUSIC',
      title: 'Late Night Vibes',
      hiddenCount: 0,
      items: [
        { id: 'vidA', title: 'Song A', channel: 'Artist A', duration: '3:10', position: 1 },
        { id: 'vidB', title: 'Song B', channel: 'Artist B', duration: '4:05', position: 2 },
        { id: 'vidC', title: 'Song C', channel: 'Artist C', duration: '2:45', position: 3 },
        { id: 'vidD', title: 'Song D', channel: 'Artist D', duration: '5:00', position: 4 },
        { id: 'vidOld', title: '[Deleted video]', channel: '', duration: '', position: 5 }
      ]
    },
    '2026-01-01T10:00:00.000Z'
  );
  db = r1.db;

  assert.equal(r1.summary.isFirstSnapshot, true);
  assert.equal(r1.summary.totalVideos, 5);
  assert.equal(r1.summary.preexistingUnavailableCount, 1);
  assert.equal(db.playlists.PL_MUSIC.alerts.vidOld.reason, 'preexisting_unavailable');
  assert.equal(db.playlists.PL_MUSIC.alerts.vidOld.title, null);

  // Snapshot 2:
  // - vidB disappeared completely (YouTube hid it)
  // - vidC became [Private video] (visible because user clicked "Show unavailable videos")
  // - vidE was added
  // - vidA and vidD reordered (no false positives!)
  const r2 = recordPlaylistSnapshot(
    db,
    {
      playlistId: 'PL_MUSIC',
      title: 'Late Night Vibes',
      hiddenCount: 1,
      items: [
        { id: 'vidD', title: 'Song D', channel: 'Artist D', duration: '5:00', position: 1 },
        { id: 'vidA', title: 'Song A', channel: 'Artist A', duration: '3:10', position: 2 },
        { id: 'vidC', title: '[Private video]', channel: '', duration: '', position: 3 },
        { id: 'vidE', title: 'Song E', channel: 'Artist E', duration: '3:33', position: 4 },
        { id: 'vidOld', title: '[Deleted video]', channel: '', duration: '', position: 5 }
      ]
    },
    '2026-02-01T10:00:00.000Z'
  );
  db = r2.db;

  assert.equal(r2.summary.isFirstSnapshot, false);
  assert.equal(r2.summary.newlyMissingCount, 2);
  assert.equal(r2.summary.newlyAddedCount, 1);

  const alertB = db.playlists.PL_MUSIC.alerts.vidB;
  assert.equal(alertB.title, 'Song B');
  assert.equal(alertB.channel, 'Artist B');
  assert.equal(alertB.reason, 'missing_from_playlist');
  assert.equal(alertB.resolved, false);

  const alertC = db.playlists.PL_MUSIC.alerts.vidC;
  assert.equal(alertC.title, 'Song C');
  assert.equal(alertC.channel, 'Artist C');
  assert.equal(alertC.reason, 'became_private');
  assert.equal(alertC.resolved, false);

  // Snapshot 3:
  // - vidB is still missing -> alert MUST persist!
  // - vidC is made public again -> alert auto-resolves as "restored"!
  const r3 = recordPlaylistSnapshot(
    db,
    {
      playlistId: 'PL_MUSIC',
      title: 'Late Night Vibes',
      hiddenCount: 1,
      items: [
        { id: 'vidD', title: 'Song D', channel: 'Artist D', duration: '5:00', position: 1 },
        { id: 'vidA', title: 'Song A', channel: 'Artist A', duration: '3:10', position: 2 },
        { id: 'vidC', title: 'Song C', channel: 'Artist C', duration: '2:45', position: 3 },
        { id: 'vidE', title: 'Song E', channel: 'Artist E', duration: '3:33', position: 4 }
      ]
    },
    '2026-03-01T10:00:00.000Z'
  );
  db = r3.db;

  assert.equal(r3.summary.newlyMissingCount, 0);
  assert.equal(r3.summary.newlyRestoredCount, 1);
  assert.equal(db.playlists.PL_MUSIC.alerts.vidB.resolved, false);
  assert.equal(db.playlists.PL_MUSIC.alerts.vidC.resolved, true);
  assert.equal(db.playlists.PL_MUSIC.alerts.vidC.resolvedReason, 'restored');

  // Historical diff between Snapshot 1 and Snapshot 3
  const snaps = db.playlists.PL_MUSIC.snapshots;
  const histDiff = compareTwoSnapshots(snaps[0], snaps[2], db.videoVault);
  assert.deepEqual(
    histDiff.disappeared.map((d) => d.videoId),
    ['vidB']
  );
  assert.deepEqual(
    histDiff.added.map((a) => a.videoId),
    ['vidE']
  );
});

test('mergeImportedDb combines snapshots and vault without overwriting saved titles', () => {
  const base = recordPlaylistSnapshot(createEmptyDb(), {
    playlistId: 'WL',
    title: 'Watch Later',
    items: [{ id: 'v1', title: 'Tutorial 1', channel: 'Dev', duration: '10:00', position: 1 }]
  }, '2026-01-01T00:00:00.000Z').db;

  const incoming = recordPlaylistSnapshot(createEmptyDb(), {
    playlistId: 'WL',
    title: 'Watch Later',
    items: [{ id: 'v2', title: 'Tutorial 2', channel: 'Dev2', duration: '12:00', position: 1 }]
  }, '2026-02-01T00:00:00.000Z').db;

  const merged = mergeImportedDb(base, incoming);
  assert.equal(merged.playlists.WL.snapshots.length, 2);
  assert.equal(merged.videoVault.v1.title, 'Tutorial 1');
  assert.equal(merged.videoVault.v2.title, 'Tutorial 2');
});

test('alertsToCsv escapes commas/quotes and buildLookupLinks constructs valid URLs', () => {
  const csv = alertsToCsv([
    {
      playlistTitle: 'My "Best", Songs',
      videoId: 'abc12345678',
      title: 'Track, "Deluxe"',
      channel: 'Band',
      duration: '3:45',
      reason: 'missing_from_playlist',
      resolved: false,
      detectedAt: '2026-02-01T00:00:00.000Z',
      lastSeenAt: '2026-01-01T00:00:00.000Z'
    }
  ]);
  assert.match(csv, /"My ""Best"", Songs"/);
  assert.match(csv, /"Track, ""Deluxe"""/);
  assert.match(csv, /https:\/\/www\.youtube\.com\/results\?search_query=/);

  const links = buildLookupLinks('abc12345678', 'Track', 'Band');
  assert.equal(links.originalUrl, 'https://www.youtube.com/watch?v=abc12345678');
  assert.equal(
    links.videoFinder,
    'https://findyoutubevideo.thetechrobo.ca/?q=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc12345678'
  );
  assert.match(links.youtubeSearch, /Track%20Band/);
  assert.match(links.waybackMachine, /web\.archive\.org/);
  assert.match(links.archivarix, /tube\.archivarix\.net/);
});
