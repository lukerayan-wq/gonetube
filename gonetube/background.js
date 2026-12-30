import {
  checkSnapshotAnomalies,
  createEmptyDb,
  mergeImportedDb,
  recordPlaylistSnapshot
} from './lib/diff.js';
import {
  applySheetReplacedIds,
  buildPlaylistSheetPayload,
  generateSecretKey,
  validateWebAppUrl
} from './lib/sheets.js';
import {
  loadDb,
  loadSettings,
  saveDb,
  saveSettings
} from './lib/storage.js';

// B3: Serialize all load-modify-save operations without holding the lock across network fetches.
let dbQueue = Promise.resolve();
function withDbLock(fn) {
  const run = dbQueue.then(fn, fn);
  dbQueue = run.then(() => {}, () => {});
  return run;
}

let settingsQueue = Promise.resolve();
function withSettingsLock(fn) {
  const run = settingsQueue.then(fn, fn);
  settingsQueue = run.then(() => {}, () => {});
  return run;
}

/**
 * S1: Guarantees every installation has a unique secret key stored in settings.
 * Must be called inside withSettingsLock.
 */
async function ensureSecretKeyLocked() {
  const settings = await loadSettings();
  if (!settings.sheetsSecretKey) {
    return saveSettings({ sheetsSecretKey: generateSecretKey() });
  }
  return settings;
}

async function updateBadgeFromDb(db) {
  let totalActiveAlerts = 0;
  for (const pl of Object.values(db.playlists || {})) {
    for (const alert of Object.values(pl.alerts || {})) {
      if (!alert.resolved) totalActiveAlerts++;
    }
  }

  if (totalActiveAlerts > 0) {
    const text = totalActiveAlerts > 99 ? '99+' : String(totalActiveAlerts);
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
  } else {
    await chrome.action.setBadgeText({ text: '' });
  }
}

async function openOrFocusDashboard(hash = '') {
  const baseUrl = chrome.runtime.getURL('dashboard.html');
  const targetUrl = hash ? `${baseUrl}#${hash}` : baseUrl;
  const tabs = await chrome.tabs.query({ url: `${baseUrl}*` });
  if (tabs.length > 0) {
    const tab = tabs[0];
    await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
    if (tab.windowId != null) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
  } else {
    await chrome.tabs.create({ url: targetUrl });
  }
}

async function postToGoogleSheets(rawUrl, payload, secretKey = '') {
  const check = validateWebAppUrl(rawUrl);
  if (!check.valid) {
    return { ok: false, error: check.error };
  }

  const bodyPayload = secretKey ? { ...payload, secretKey } : payload;

  try {
    const response = await fetch(check.normalized, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8'
      },
      body: JSON.stringify(bodyPayload)
    });

    const text = await response.text();
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status} from Google Apps Script.` };
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        error:
          'Apps Script returned HTML instead of JSON. Check that deployment access is set to "Anyone".'
      };
    }

    if (!parsed.ok) {
      return { ok: false, error: parsed.error || 'Google Apps Script returned an error.' };
    }

    return parsed;
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * B3: Never holds dbQueue during fetch and always re-loads the latest DB before applying
 * resolved items from each playlist reply (so partial progress survives if a later playlist fails).
 */
async function syncPlaylistsToSheets(playlistIds, webAppUrl, secretKey = '', expectedGen = null) {
  let totalResolvedFromSheet = 0;
  let syncedCount = 0;
  let lastSuccess = null;
  const results = [];

  for (const pid of playlistIds) {
    // C10: stop immediately if user disconnected or changed destination mid-sync
    if (expectedGen != null) {
      const currentGen = await withSettingsLock(async () => (await loadSettings()).connectionGen || 0);
      if (currentGen !== expectedGen) {
        return {
          ok: false,
          stale: true,
          error: 'Google Sheets connection changed during sync.',
          syncedCount,
          resolvedFromSheetCount: totalResolvedFromSheet,
          results
        };
      }
    }

    const payload = await withDbLock(async () => {
      const latestDb = await loadDb();
      if (!latestDb.playlists?.[pid]) return null;
      return buildPlaylistSheetPayload(latestDb, pid);
    });
    if (!payload) continue;

    // Network call runs outside the DB lock
    const res = await postToGoogleSheets(webAppUrl, payload, secretKey);
    results.push({ playlistId: pid, ...res });
    if (!res.ok) {
      return {
        ok: false,
        error: res.error,
        syncedCount,
        resolvedFromSheetCount: totalResolvedFromSheet,
        results
      };
    }

    // C10: re-verify connectionGen after network reply before mutating DB or settings
    if (expectedGen != null) {
      const afterGen = await withSettingsLock(async () => (await loadSettings()).connectionGen || 0);
      if (afterGen !== expectedGen) {
        return {
          ok: false,
          stale: true,
          error: 'Google Sheets connection changed during sync.',
          syncedCount,
          resolvedFromSheetCount: totalResolvedFromSheet,
          results
        };
      }
    }

    syncedCount++;
    lastSuccess = res;

    const sheetResolved =
      Array.isArray(res.resolvedItems) && res.resolvedItems.length > 0
        ? res.resolvedItems
        : res.replacedVideoIds;

    if (Array.isArray(sheetResolved) && sheetResolved.length > 0) {
      const appliedCount = await withDbLock(async () => {
        const latestDb = await loadDb();
        const applied = applySheetReplacedIds(latestDb, pid, sheetResolved);
        if (applied.resolvedCount > 0) {
          await saveDb(applied.db);
          await updateBadgeFromDb(applied.db);
        }
        return applied.resolvedCount;
      });
      totalResolvedFromSheet += appliedCount;
    }
  }

  if (lastSuccess) {
    await withSettingsLock(async () => {
      const latest = await loadSettings();
      if (expectedGen != null && (latest.connectionGen || 0) !== expectedGen) return;
      const settingsPatch = { lastSyncedAt: new Date().toISOString(), onboardingDone: true };
      if (lastSuccess.spreadsheetUrl) settingsPatch.spreadsheetUrl = lastSuccess.spreadsheetUrl;
      if (lastSuccess.spreadsheetName) settingsPatch.spreadsheetName = lastSuccess.spreadsheetName;
      if (lastSuccess.scriptVersion) settingsPatch.scriptVersion = lastSuccess.scriptVersion;
      await saveSettings(settingsPatch);
    });
  }

  return {
    ok: true,
    syncedCount,
    resolvedFromSheetCount: totalResolvedFromSheet,
    spreadsheetName: lastSuccess?.spreadsheetName || null,
    spreadsheetUrl: lastSuccess?.spreadsheetUrl || null,
    missingCount: lastSuccess?.missingCount ?? null,
    results
  };
}

chrome.runtime.onInstalled.addListener(async (details) => {
  const db = await withDbLock(() => loadDb());
  await withSettingsLock(() => ensureSecretKeyLocked());
  await updateBadgeFromDb(db);
  if (details?.reason === 'install') {
    await openOrFocusDashboard('tab=welcome');
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const db = await withDbLock(() => loadDb());
  await updateBadgeFromDb(db);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  (async () => {
    try {
      switch (message.type) {
        case 'YTPS_SAVE_SNAPSHOT': {
          const saveOutcome = await withDbLock(async () => {
            const currentDb = await loadDb();
            if (!message.payload?.forceSave) {
              const anomaly = checkSnapshotAnomalies(currentDb, message.payload);
              if (anomaly.needsConfirm) {
                return {
                  ok: false,
                  needsConfirm: true,
                  confirmReason: anomaly.reason,
                  loadedCount: anomaly.loadedCount,
                  expectedCount: anomaly.expectedCount,
                  error: anomaly.message
                };
              }
            }
            const { db, snapshot, summary } = recordPlaylistSnapshot(
              currentDb,
              message.payload
            );
            await saveDb(db);
            await updateBadgeFromDb(db);
            return { ok: true, snapshot, summary };
          });

          if (!saveOutcome.ok) {
            sendResponse(saveOutcome);
            break;
          }

          let { snapshot, summary } = saveOutcome;

          // Optional auto-sync to Google Sheets (runs outside DB lock; re-acquires lock on reply)
          const settings = await withSettingsLock(() => ensureSecretKeyLocked());
          let sheetsSync = null;
          if (settings.autoSyncSheets && settings.sheetsWebAppUrl) {
            sheetsSync = await syncPlaylistsToSheets(
              [summary.playlistId],
              settings.sheetsWebAppUrl,
              settings.sheetsSecretKey,
              settings.connectionGen || 0
            );
            if (sheetsSync?.ok && sheetsSync.resolvedFromSheetCount > 0) {
              const refreshedCount = await withDbLock(async () => {
                const latestDb = await loadDb();
                return Object.values(latestDb.playlists[summary.playlistId]?.alerts || {}).filter(
                  (a) => !a.resolved
                ).length;
              });
              summary = { ...summary, activeAlertCount: refreshedCount };
            }
          }

          sendResponse({ ok: true, snapshot, summary: { ...summary, sheetsSync } });
          break;
        }

        case 'YTPS_GET_DB': {
          const db = await withDbLock(() => loadDb());
          sendResponse({ ok: true, db });
          break;
        }

        case 'YTPS_GET_SETTINGS': {
          const settings = await withSettingsLock(() => ensureSecretKeyLocked());
          sendResponse({ ok: true, settings });
          break;
        }

        case 'YTPS_SAVE_SETTINGS': {
          const res = await withSettingsLock(async () => {
            const current = await ensureSecretKeyLocked();
            const patch = {};
            if (typeof message.sheetsWebAppUrl === 'string') {
              const trimmed = message.sheetsWebAppUrl.trim();
              if (trimmed) {
                const check = validateWebAppUrl(trimmed);
                if (!check.valid) {
                  return { ok: false, error: check.error };
                }
                if (check.normalized !== current.sheetsWebAppUrl) {
                  patch.sheetsWebAppUrl = check.normalized;
                  patch.spreadsheetUrl = '';
                  patch.spreadsheetName = '';
                  patch.scriptVersion = '';
                  patch.lastSyncedAt = null;
                  patch.connectionGen = (current.connectionGen || 0) + 1;
                }
              } else {
                patch.sheetsWebAppUrl = '';
                patch.spreadsheetUrl = '';
                patch.spreadsheetName = '';
                patch.scriptVersion = '';
                patch.lastSyncedAt = null;
                patch.connectionGen = (current.connectionGen || 0) + 1;
              }
            }
            if (typeof message.autoSyncSheets === 'boolean') {
              patch.autoSyncSheets = message.autoSyncSheets;
            }
            if (typeof message.onboardingDone === 'boolean') {
              patch.onboardingDone = message.onboardingDone;
            }
            const settings = await saveSettings(patch);
            return { ok: true, settings };
          });
          sendResponse(res);
          break;
        }

        case 'YTPS_TEST_SHEETS': {
          const settings = await withSettingsLock(() => ensureSecretKeyLocked());
          const expectedGen = settings.connectionGen || 0;
          const url = message.sheetsWebAppUrl || settings.sheetsWebAppUrl;
          const res = await postToGoogleSheets(url, { action: 'ping' }, settings.sheetsSecretKey);
          if (res?.ok) {
            await withSettingsLock(async () => {
              const latest = await loadSettings();
              if ((latest.connectionGen || 0) !== expectedGen) return;
              const patch = { onboardingDone: true };
              if (res.spreadsheetUrl) patch.spreadsheetUrl = res.spreadsheetUrl;
              if (res.spreadsheetName) patch.spreadsheetName = res.spreadsheetName;
              if (res.scriptVersion) patch.scriptVersion = res.scriptVersion;
              await saveSettings(patch);
            });
          }
          sendResponse(res);
          break;
        }

        case 'YTPS_SYNC_PLAYLIST_SHEETS': {
          const [ids, settings] = await Promise.all([
            withDbLock(async () => {
              const db = await loadDb();
              return message.playlistId
                ? (db.playlists?.[message.playlistId] ? [message.playlistId] : [])
                : Object.keys(db.playlists || {});
            }),
            withSettingsLock(() => ensureSecretKeyLocked())
          ]);
          const url = message.sheetsWebAppUrl || settings.sheetsWebAppUrl;
          if (ids.length === 0) {
            sendResponse({ ok: false, error: 'Take at least one playlist snapshot first.' });
            break;
          }
          const res = await syncPlaylistsToSheets(
            ids,
            url,
            settings.sheetsSecretKey,
            settings.connectionGen || 0
          );
          sendResponse(res);
          break;
        }

        case 'YTPS_GET_PLAYLIST_STATUS': {
          const status = await withDbLock(async () => {
            const db = await loadDb();
            const playlist = db.playlists[message.playlistId] || null;
            const activeAlertCount = playlist
              ? Object.values(playlist.alerts || {}).filter((a) => !a.resolved).length
              : 0;
            const snapshots = Array.isArray(playlist?.snapshots) ? playlist.snapshots : [];
            const lastSnapshot = snapshots.length ? snapshots[snapshots.length - 1] : null;
            return {
              ok: true,
              tracked: Boolean(playlist),
              playlistTitle: playlist?.title || null,
              snapshotCount: snapshots.length,
              lastSnapshotAt: lastSnapshot?.takenAt || null,
              lastVideoCount: lastSnapshot?.videoCount || 0,
              activeAlertCount
            };
          });
          sendResponse(status);
          break;
        }

        case 'YTPS_RESOLVE_ALERT': {
          const { playlistId, videoId, resolved, resolvedReason } = message;
          const out = await withDbLock(async () => {
            const db = await loadDb();
            const alert = db.playlists?.[playlistId]?.alerts?.[videoId];
            if (!alert) {
              return { ok: false, error: 'Alert not found' };
            }
            const nowIso = new Date().toISOString();
            alert.resolved = Boolean(resolved);
            if (alert.resolved) {
              alert.resolvedReason = resolvedReason || 'dismissed';
              alert.resolvedAt = nowIso;
            } else {
              // B7: set reopenedAt so the alert key changes and old Archive rows won't re-close it
              alert.resolvedReason = null;
              alert.resolvedAt = null;
              alert.reopenedAt = nowIso;
            }
            await saveDb(db);
            await updateBadgeFromDb(db);
            return { ok: true, alert };
          });
          sendResponse(out);
          break;
        }

        case 'YTPS_RESOLVE_ALL_ALERTS': {
          const { playlistId, resolvedReason } = message;
          await withDbLock(async () => {
            const db = await loadDb();
            const nowIso = new Date().toISOString();
            const targets = playlistId
              ? [db.playlists?.[playlistId]].filter(Boolean)
              : Object.values(db.playlists || {});
            for (const pl of targets) {
              for (const alert of Object.values(pl.alerts || {})) {
                if (!alert.resolved) {
                  alert.resolved = true;
                  alert.resolvedReason = resolvedReason || 'dismissed';
                  alert.resolvedAt = nowIso;
                }
              }
            }
            await saveDb(db);
            await updateBadgeFromDb(db);
          });
          sendResponse({ ok: true });
          break;
        }

        case 'YTPS_DELETE_PLAYLIST': {
          await withDbLock(async () => {
            const db = await loadDb();
            if (db.playlists[message.playlistId]) {
              delete db.playlists[message.playlistId];
              await saveDb(db);
              await updateBadgeFromDb(db);
            }
          });
          sendResponse({ ok: true });
          break;
        }

        case 'YTPS_DELETE_SNAPSHOT': {
          await withDbLock(async () => {
            const db = await loadDb();
            const pl = db.playlists[message.playlistId];
            if (pl && Array.isArray(pl.snapshots)) {
              pl.snapshots = pl.snapshots.filter((s) => s.id !== message.snapshotId);
              await saveDb(db);
            }
          });
          sendResponse({ ok: true });
          break;
        }

        case 'YTPS_IMPORT_DB': {
          const { data, mode } = message;
          const nextDb = await withDbLock(async () => {
            let merged;
            if (mode === 'replace') {
              merged = mergeImportedDb(createEmptyDb(), data);
            } else {
              const currentDb = await loadDb();
              merged = mergeImportedDb(currentDb, data);
            }
            await saveDb(merged);
            await updateBadgeFromDb(merged);
            return merged;
          });
          sendResponse({ ok: true, db: nextDb });
          break;
        }

        case 'YTPS_OPEN_DASHBOARD': {
          await openOrFocusDashboard(message.hash || '');
          sendResponse({ ok: true });
          break;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${message.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
