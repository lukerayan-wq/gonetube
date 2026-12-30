import test from 'node:test';
import assert from 'node:assert/strict';

test('B3: slow Sheets sync does not overwrite newer playlist saved during fetch', async () => {
  const store = {};
  let messageListener = null;
  let releaseFetchA = null;

  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          return { [key]: store[key] ? structuredClone(store[key]) : undefined };
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) {
            store[k] = structuredClone(v);
          }
        }
      }
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {}
    },
    tabs: {
      async query() { return []; },
      async create() {},
      async update() {}
    },
    windows: {
      async update() {}
    },
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        }
      }
    }
  };

  let fetchCall = 0;
  globalThis.fetch = (_url, opts) => {
    fetchCall++;
    const body = JSON.parse(opts.body);
    if (body.playlist?.id === 'PL_A') {
      // Hold playlist A's sync reply until playlist B finishes saving
      return new Promise((resolve) => {
        releaseFetchA = () =>
          resolve({
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({
                ok: true,
                spreadsheetName: 'My Sheet',
                spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/123/edit',
                resolvedItems: []
              });
            }
          });
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          ok: true,
          spreadsheetName: 'My Sheet',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/123/edit',
          resolvedItems: []
        });
      }
    });
  };

  const send = (msg) =>
    new Promise((resolve) => {
      messageListener(msg, {}, resolve);
    });

  await import('../background.js');

  // Turn on auto-sync
  const saveSet = await send({
    type: 'YTPS_SAVE_SETTINGS',
    sheetsWebAppUrl: 'https://script.google.com/macros/s/AKfycbTest/exec',
    autoSyncSheets: true
  });
  assert.equal(saveSet.ok, true);

  // Start saving Playlist A (its Sheets fetch will pause)
  const pA = send({
    type: 'YTPS_SAVE_SNAPSHOT',
    payload: {
      playlistId: 'PL_A',
      title: 'Playlist A',
      items: [{ id: 'a1', title: 'Song A', channel: 'Ch', duration: '3:00', position: 1 }]
    }
  });

  // Wait a tick until A enters fetch
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(releaseFetchA, 'Playlist A fetch should be in flight');

  // While A is waiting on fetch, save Playlist B
  const resB = await send({
    type: 'YTPS_SAVE_SNAPSHOT',
    payload: {
      playlistId: 'PL_B',
      title: 'Playlist B',
      items: [{ id: 'b1', title: 'Song B', channel: 'Ch', duration: '4:00', position: 1 }]
    }
  });
  assert.equal(resB.ok, true);

  // Now release Playlist A's slow fetch reply
  releaseFetchA();
  const resA = await pA;
  assert.equal(resA.ok, true);

  // Verify BOTH Playlist A and Playlist B exist in storage!
  const dbRes = await send({ type: 'YTPS_GET_DB' });
  assert.ok(dbRes.db.playlists.PL_A, 'Playlist A must be stored');
  assert.ok(dbRes.db.playlists.PL_B, 'Playlist B must NOT be overwritten by slow A sync');

  // C10: Disconnect while a slow Sheets sync is in flight -> old reply must NOT resurrect spreadsheetUrl
  releaseFetchA = null;
  const pStale = send({
    type: 'YTPS_SYNC_PLAYLIST_SHEETS',
    playlistId: 'PL_A'
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(releaseFetchA, 'Stale sync fetch should be in flight');

  const disconnectRes = await send({ type: 'YTPS_SAVE_SETTINGS', sheetsWebAppUrl: '' });
  assert.equal(disconnectRes.ok, true);
  assert.equal(disconnectRes.settings.sheetsWebAppUrl, '');

  releaseFetchA();
  const staleOutcome = await pStale;
  assert.equal(staleOutcome.ok, false);
  assert.equal(staleOutcome.stale, true);

  const settingsAfter = await send({ type: 'YTPS_GET_SETTINGS' });
  assert.equal(settingsAfter.settings.sheetsWebAppUrl, '');
  assert.equal(settingsAfter.settings.spreadsheetUrl, '');
});
