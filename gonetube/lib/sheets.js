/**
 * Pure helpers to build Google Sheets sync payloads, alert keys, and validate Web App URLs.
 */

export const SHEET_COLUMNS = [
  'No.',
  'Video Title',
  'Channel',
  'Length',
  'URL',
  'Status',
  'Last Seen',
  'Find Alternative',
  'Action',
  'Notes'
];

/**
 * Generates a 32-character cryptographically random hex secret key (128 bits)
 * for authenticating GoneTube requests to the user's bound Apps Script Web App (S1).
 */
export function generateSecretKey() {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Embeds the user's personal secret key into Code.gs before copying or downloading (S1).
 */
export function injectSecretKeyIntoAppsScript(code, secretKey) {
  const raw = String(code || '');
  const cleanKey = String(secretKey || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanKey) return raw;
  return raw.replace(
    /var\s+GONETUBE_SECRET_KEY\s*=\s*['"][^'"]*['"]\s*;/,
    `var GONETUBE_SECRET_KEY = '${cleanKey}';`
  );
}

/**
 * Builds the unique alert key for B2/B7: `playlistId|videoId|(reopenedAt or detectedAt)`.
 */
export function buildAlertKey(playlistId, alert) {
  if (!playlistId || !alert || !alert.videoId) return '';
  const stamp = alert.reopenedAt || alert.detectedAt || '';
  return `${playlistId}|${alert.videoId}|${stamp}`;
}

/**
 * Validates that a URL looks like a deployed Google Apps Script Web App endpoint.
 * @param {string} rawUrl
 * @returns {{ valid: boolean, normalized: string, error?: string }}
 */
export function validateWebAppUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { valid: false, normalized: '', error: 'Paste your Google Apps Script Web App URL.' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, normalized: '', error: 'The URL format is not valid.' };
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'script.google.com') {
    return {
      valid: false,
      normalized: '',
      error: 'URL must start with https://script.google.com/'
    };
  }
  if (!parsed.pathname.endsWith('/exec')) {
    return {
      valid: false,
      normalized: '',
      error: 'URL must end with /exec (use the deployed Web App URL, not the editor URL).'
    };
  }
  return { valid: true, normalized: parsed.toString() };
}

/**
 * Formats an ISO timestamp into YYYY-MM-DD for clean spreadsheet cells.
 */
export function formatSheetDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

/**
 * Maps internal alert/item status into clean spreadsheet status labels (D1).
 */
export function mapSheetStatus(statusOrReason) {
  switch (statusOrReason) {
    case 'available':
      return 'Active';
    case 'deleted':
    case 'became_deleted':
      return 'Deleted';
    case 'private':
    case 'became_private':
      return 'Private';
    case 'missing_from_playlist':
      return 'Hidden';
    case 'unavailable':
    case 'became_unavailable':
    case 'preexisting_unavailable':
      return 'Unavailable';
    default:
      return 'Unavailable';
  }
}

/**
 * Builds the clean YouTube watch URL (strips list/index/pp query params).
 */
export function cleanYouTubeUrl(videoId) {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

/**
 * Builds the clickable replacement search URL for a non-active video.
 * Uses saved title + channel on YouTube when known, or exact Video ID search on Google otherwise.
 */
export function buildAlternativeSearchUrl(videoId, title, channel) {
  const query = [title, channel].filter(Boolean).join(' ').trim();
  if (query) {
    return `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(`"${videoId}"`)}`;
}

function mapResolutionToSheetAction(alert) {
  if (!alert || !alert.resolved || alert.resolvedReason === 'restored') return '';
  if (alert.resolvedReason === 'removed_by_me') return 'Removed by Me';
  if (alert.resolvedReason === 'dismissed') return 'Dismissed';
  return 'Replaced';
}

function mapSheetResolutionToReason(rawRes) {
  const str = String(rawRes || '').trim();
  if (/removed/i.test(str)) return 'removed_by_me';
  if (/dismiss/i.test(str)) return 'dismissed';
  if (/replace/i.test(str)) return 'replaced';
  return 'replaced';
}

/**
 * Builds the JSON payload sent to Google Apps Script for a single playlist.
 * Merges active videos from the latest snapshot with unresolved missing/deleted alerts
 * so disappeared videos remain visible in the playlist tab with their saved titles.
 */
export function buildPlaylistSheetPayload(db, playlistId) {
  const pl = db?.playlists?.[playlistId];
  if (!pl) {
    throw new Error(`Playlist not found: ${playlistId}`);
  }

  const vault = db.videoVault || {};
  const snapshots = Array.isArray(pl.snapshots) ? pl.snapshots : [];
  const lastSnap = snapshots.length ? snapshots[snapshots.length - 1] : null;
  const rows = [];
  const includedIds = new Set();

  // 1. Add all items from the latest snapshot in playlist order
  for (const item of lastSnap?.items || []) {
    includedIds.add(item.id);
    const v = vault[item.id];
    const isAvailable = item.status === 'available';
    const title = isAvailable
      ? item.title
      : v?.title || `(Unknown — unavailable before 1st snapshot)`;
    const channel = isAvailable ? item.channel : v?.channel || '';
    const length = isAvailable ? item.duration : v?.duration || '';
    const status = mapSheetStatus(item.status);
    const lastSeen = formatSheetDate(
      isAvailable ? lastSnap.takenAt : v?.lastSeenAt || ''
    );
    const alert = pl.alerts?.[item.id];
    const resolutionAction = isAvailable ? '' : mapResolutionToSheetAction(alert);
    const alertKey = !isAvailable && alert ? buildAlertKey(playlistId, alert) : '';

    rows.push({
      no: item.position || rows.length + 1,
      videoId: item.id,
      title,
      channel,
      length,
      url: cleanYouTubeUrl(item.id),
      status,
      lastSeen,
      findAlternativeUrl: isAvailable ? '' : buildAlternativeSearchUrl(item.id, v?.title || '', channel),
      findAlternativeLabel: isAvailable ? '' : (v?.title ? 'Search YT' : 'Search ID'),
      replaced: Boolean(resolutionAction),
      resolutionAction,
      alertKey,
      alertDate: !isAvailable && alert ? formatSheetDate(alert.detectedAt) : '',
      hasReopenedAt: Boolean(!isAvailable && alert?.reopenedAt),
      notes: ''
    });
  }

  // 2. Append videos that vanished completely from the playlist DOM (YouTube hid them)
  const missingAlerts = Object.values(pl.alerts || {})
    .filter((a) => !includedIds.has(a.videoId))
    .sort((a, b) => (a.lastKnownPosition || 999999) - (b.lastKnownPosition || 999999));

  for (const alert of missingAlerts) {
    const v = vault[alert.videoId];
    const title = alert.title || v?.title || `(Unknown — ID ${alert.videoId})`;
    const channel = alert.channel || v?.channel || '';
    const length = alert.duration || v?.duration || '';
    const status = mapSheetStatus(alert.reason);
    const resolutionAction = mapResolutionToSheetAction(alert);
    const alertKey = buildAlertKey(playlistId, alert);

    rows.push({
      no: alert.lastKnownPosition || rows.length + 1,
      videoId: alert.videoId,
      title,
      channel,
      length,
      url: cleanYouTubeUrl(alert.videoId),
      status,
      lastSeen: formatSheetDate(alert.lastSeenAt || v?.lastSeenAt || ''),
      findAlternativeUrl: buildAlternativeSearchUrl(alert.videoId, alert.title || v?.title || '', channel),
      findAlternativeLabel: (alert.title || v?.title) ? 'Search YT' : 'Search ID',
      replaced: Boolean(resolutionAction),
      resolutionAction,
      alertKey,
      alertDate: formatSheetDate(alert.detectedAt),
      hasReopenedAt: Boolean(alert.reopenedAt),
      notes: ''
    });
  }

  return {
    action: 'sync_playlist',
    syncedAt: new Date().toISOString(),
    playlist: {
      id: pl.id,
      title: pl.title || pl.id,
      url: `https://www.youtube.com/playlist?list=${encodeURIComponent(pl.id)}`,
      hiddenCount: pl.lastHiddenCount || 0
    },
    rows
  };
}

/**
 * Applies resolved/archived entries returned from Google Sheets back into the local extension DB
 * so alerts handled in Google Sheets automatically clear in the extension dashboard & badge.
 * B2/B7: only resolves an alert when `alertKey` matches the current alert key (or legacy date check when no key).
 * B8: preserves exact resolution (`replaced`, `removed_by_me`, `dismissed`).
 */
export function applySheetReplacedIds(currentDb, playlistId, replacedEntries, nowIso = new Date().toISOString()) {
  const pl = currentDb?.playlists?.[playlistId];
  if (!pl || !Array.isArray(replacedEntries) || replacedEntries.length === 0) {
    return { db: currentDb, resolvedCount: 0 };
  }

  let resolvedCount = 0;
  const db = structuredClone(currentDb);
  const alerts = db.playlists[playlistId].alerts || {};

  for (const entry of replacedEntries) {
    const isObj = entry && typeof entry === 'object';
    const vid = String(isObj ? entry.videoId || '' : entry || '').trim();
    const alert = alerts[vid];
    if (!alert || alert.resolved) continue;

    const currentKey = buildAlertKey(playlistId, alert);
    if (isObj && entry.alertKey) {
      // Exact key match required so old Archive rows never close re-opened or second-loss alerts
      if (entry.alertKey !== currentKey) continue;
    } else if (isObj && entry.legacyArchive) {
      // Legacy Archive row with no key: never close re-opened alerts or alerts newer than Archived Date
      if (alert.reopenedAt) continue;
      const alertDay = formatSheetDate(alert.detectedAt);
      if (entry.archivedDate && alertDay && alertDay > entry.archivedDate) continue;
    }

    const reason = isObj ? mapSheetResolutionToReason(entry.resolution) : 'replaced';
    alert.resolved = true;
    alert.resolvedReason = reason;
    alert.resolvedAt = nowIso;
    resolvedCount++;
  }

  return { db, resolvedCount };
}
