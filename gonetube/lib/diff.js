/**
 * Pure snapshot comparison, metadata vault, and export helpers.
 * Shared by the Chrome extension service worker, dashboard UI, and Node tests.
 */

export const DB_VERSION = 1;

const DELETED_TITLE_PATTERNS = [
  /^\[?deleted video\]?$/i,
  /^video deleted$/i
];

const PRIVATE_TITLE_PATTERNS = [
  /^\[?private video\]?$/i,
  /^video private$/i
];

const UNAVAILABLE_TITLE_PATTERNS = [
  /^\[?unavailable video\]?$/i,
  /^\[?video unavailable\]?$/i,
  /^\[?hidden video\]?$/i
];

/**
 * Classifies a scraped YouTube playlist item's availability status.
 * @param {string} title
 * @param {string} [explicitStatus]
 * @param {string} [channel]
 * @param {string} [duration]
 * @returns {"available"|"deleted"|"private"|"unavailable"}
 */
export function classifyVideoStatus(title, explicitStatus, channel, duration) {
  if (
    explicitStatus === 'deleted' ||
    explicitStatus === 'private' ||
    explicitStatus === 'unavailable'
  ) {
    return explicitStatus;
  }

  const trimmed = (title || '').trim();
  if (!trimmed) return 'unavailable';
  if (DELETED_TITLE_PATTERNS.some((re) => re.test(trimmed))) return 'deleted';
  if (PRIVATE_TITLE_PATTERNS.some((re) => re.test(trimmed))) return 'private';
  if (UNAVAILABLE_TITLE_PATTERNS.some((re) => re.test(trimmed))) return 'unavailable';

  // B6: non-English placeholders (e.g. "[Gelöschtes Video]") have no channel and no duration
  if (
    (channel !== undefined || duration !== undefined) &&
    !String(channel || '').trim() &&
    !String(duration || '').trim()
  ) {
    return 'unavailable';
  }
  return 'available';
}

/**
 * Creates a fresh empty database object.
 */
export function createEmptyDb() {
  return {
    version: DB_VERSION,
    videoVault: {},
    playlists: {}
  };
}

/**
 * Normalizes a raw scraped playlist payload into clean snapshot items.
 * Deduplicates repeated video IDs while preserving first-seen order and tracking occurrences.
 */
export function normalizeItems(rawItems) {
  const seen = new Map();
  const normalized = [];

  for (let i = 0; i < (rawItems || []).length; i++) {
    const raw = rawItems[i];
    if (!raw || !raw.id) continue;

    const id = String(raw.id).trim();
    if (!id) continue;

    const title = (raw.title || '').trim();
    const channel = (raw.channel || '').trim();
    const duration = (raw.duration || '').trim();
    const position = Number.isFinite(raw.position) ? raw.position : i + 1;
    const status = classifyVideoStatus(title, raw.status, channel, duration);

    if (seen.has(id)) {
      const existing = seen.get(id);
      existing.occurrences = (existing.occurrences || 1) + 1;
      // If a duplicate entry somehow had richer info, keep the better metadata
      if (existing.status !== 'available' && status === 'available') {
        existing.status = status;
        existing.title = title;
        existing.channel = channel;
        existing.duration = duration;
      }
      continue;
    }

    const item = {
      id,
      title: status === 'available' ? title : title || `[${status} video]`,
      channel,
      duration,
      position,
      status,
      occurrences: 1
    };
    seen.set(id, item);
    normalized.push(item);
  }

  return normalized;
}

/**
 * Compares an older snapshot and a newer snapshot and returns a structured diff.
 * Uses `videoVault` to recover original titles whenever an item disappeared or turned unavailable.
 */
export function compareTwoSnapshots(olderSnapshot, newerSnapshot, videoVault = {}) {
  const oldMap = new Map((olderSnapshot?.items || []).map((item) => [item.id, item]));
  const newMap = new Map((newerSnapshot?.items || []).map((item) => [item.id, item]));

  const disappeared = [];
  const added = [];
  const restored = [];
  const stillUnavailable = [];

  for (const [id, oldItem] of oldMap.entries()) {
    const newItem = newMap.get(id);
    const vaultEntry = videoVault[id];

    const bestTitle =
      (oldItem.status === 'available' && oldItem.title) ||
      vaultEntry?.title ||
      null;
    const bestChannel =
      (oldItem.status === 'available' && oldItem.channel) ||
      vaultEntry?.channel ||
      '';
    const bestDuration =
      (oldItem.status === 'available' && oldItem.duration) ||
      vaultEntry?.duration ||
      '';

    if (!newItem) {
      // Video vanished from the playlist DOM (commonly because YouTube hides deleted/privated videos)
      if (oldItem.status === 'available') {
        disappeared.push({
          videoId: id,
          title: bestTitle,
          channel: bestChannel,
          duration: bestDuration,
          lastKnownPosition: oldItem.position,
          reason: 'missing_from_playlist'
        });
      }
    } else if (oldItem.status === 'available' && newItem.status !== 'available') {
      // Video stayed in the playlist DOM (e.g. "Show unavailable videos" is on) but became deleted/private
      const reason =
        newItem.status === 'deleted'
          ? 'became_deleted'
          : newItem.status === 'private'
            ? 'became_private'
            : 'became_unavailable';
      disappeared.push({
        videoId: id,
        title: bestTitle,
        channel: bestChannel,
        duration: bestDuration,
        lastKnownPosition: oldItem.position,
        reason
      });
    } else if (oldItem.status !== 'available' && newItem.status === 'available') {
      restored.push({
        videoId: id,
        title: newItem.title,
        channel: newItem.channel,
        duration: newItem.duration,
        position: newItem.position
      });
    } else if (oldItem.status !== 'available' && newItem.status !== 'available') {
      stillUnavailable.push({
        videoId: id,
        title: bestTitle,
        channel: bestChannel,
        duration: bestDuration,
        lastKnownPosition: newItem.position,
        status: newItem.status
      });
    }
  }

  for (const [id, newItem] of newMap.entries()) {
    if (!oldMap.has(id) && newItem.status === 'available') {
      added.push({
        videoId: id,
        title: newItem.title,
        channel: newItem.channel,
        duration: newItem.duration,
        position: newItem.position
      });
    }
  }

  return {
    olderSnapshotId: olderSnapshot?.id || null,
    newerSnapshotId: newerSnapshot?.id || null,
    disappeared,
    added,
    restored,
    stillUnavailable
  };
}

/**
 * Records a new playlist snapshot into a cloned/mutated DB state, updating:
 *  - videoVault (cumulative title/channel history)
 *  - playlist.snapshots
 *  - playlist.alerts (persistent unresolved missing/deleted alerts)
 *
 * Returns { db, snapshot, summary }
 */
export function recordPlaylistSnapshot(currentDb, payload, nowIso = new Date().toISOString()) {
  const db = currentDb && currentDb.version ? structuredClone(currentDb) : createEmptyDb();
  if (!db.videoVault) db.videoVault = {};
  if (!db.playlists) db.playlists = {};

  const playlistId = String(payload.playlistId || '').trim();
  if (!playlistId) {
    throw new Error('playlistId is required');
  }

  const items = normalizeItems(payload.items);
  const hiddenCount = Number.isFinite(payload.hiddenCount) ? payload.hiddenCount : 0;
  const availableCount = items.filter((i) => i.status === 'available').length;
  const unavailableCount = items.length - availableCount;

  // 1. Update cumulative video vault with every available video's metadata
  // B6: never overwrite an existing vault title with a row lacking both channel and duration
  for (const item of items) {
    if (item.status === 'available') {
      const existing = db.videoVault[item.id];
      const hasMeta = Boolean(item.channel || item.duration);
      db.videoVault[item.id] = {
        id: item.id,
        title: (hasMeta || !existing?.title) ? (item.title || existing?.title || '') : existing.title,
        channel: item.channel || existing?.channel || '',
        duration: item.duration || existing?.duration || '',
        firstSeenAt: existing?.firstSeenAt || nowIso,
        lastSeenAt: nowIso
      };
    }
  }

  // 2. Ensure playlist record exists and normalize arrays/maps before reading (B11)
  let playlist = db.playlists[playlistId];
  const canonicalUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`;
  if (!playlist || typeof playlist !== 'object') {
    playlist = {
      id: playlistId,
      title: (payload.title || 'Untitled Playlist').trim(),
      url: canonicalUrl,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastHiddenCount: hiddenCount,
      snapshots: [],
      alerts: {}
    };
    db.playlists[playlistId] = playlist;
  } else {
    if (!Array.isArray(playlist.snapshots)) playlist.snapshots = [];
    if (!playlist.alerts || typeof playlist.alerts !== 'object' || Array.isArray(playlist.alerts)) {
      playlist.alerts = {};
    }
    if (payload.title && payload.title.trim()) {
      playlist.title = payload.title.trim();
    }
    playlist.url = canonicalUrl;
    playlist.updatedAt = nowIso;
    playlist.lastHiddenCount = hiddenCount;
  }
  const isFirstSnapshot = playlist.snapshots.length === 0;

  const prevSnapshot = playlist.snapshots.length > 0
    ? playlist.snapshots[playlist.snapshots.length - 1]
    : null;

  const snapshot = {
    id: `snap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    takenAt: nowIso,
    videoCount: items.length,
    availableCount,
    unavailableCount,
    hiddenCount,
    items
  };

  let newlyMissing = [];
  let newlyAdded = [];
  let newlyRestored = [];
  let preexistingUnavailable = [];

  if (prevSnapshot) {
    const diff = compareTwoSnapshots(prevSnapshot, snapshot, db.videoVault);
    newlyAdded = diff.added;

    // Record newly disappeared / newly unavailable videos into persistent alerts
    for (const entry of diff.disappeared) {
      const existingAlert = playlist.alerts[entry.videoId];
      // If video had no alert, or returned to available previously (resolvedReason === 'restored'), raise a fresh alert
      if (!existingAlert || existingAlert.resolvedReason === 'restored') {
        playlist.alerts[entry.videoId] = {
          videoId: entry.videoId,
          title: entry.title,
          channel: entry.channel,
          duration: entry.duration,
          lastKnownPosition: entry.lastKnownPosition,
          reason: entry.reason,
          detectedAt: nowIso,
          reopenedAt: null,
          lastSeenAt: db.videoVault[entry.videoId]?.lastSeenAt || prevSnapshot.takenAt,
          resolved: false,
          resolvedReason: null,
          resolvedAt: null
        };
        newlyMissing.push(playlist.alerts[entry.videoId]);
      } else if (!existingAlert.resolved) {
        // Update reason if it became explicitly deleted/private
        existingAlert.reason = entry.reason;
      }
    }

    // Check if any currently available video was previously in alerts (it came back!)
    // B2: also update already-resolved alerts (dismissed/replaced/removed_by_me) to 'restored'
    // silently (without counting in newlyRestored) so a second loss later triggers a new alert.
    const currentAvailableIds = new Set(
      items.filter((i) => i.status === 'available').map((i) => i.id)
    );
    for (const [vid, alert] of Object.entries(playlist.alerts)) {
      if (!currentAvailableIds.has(vid)) continue;
      const vault = db.videoVault[vid];
      if (!alert.resolved) {
        alert.resolved = true;
        alert.resolvedReason = 'restored';
        alert.resolvedAt = nowIso;
        if (vault?.title) alert.title = vault.title;
        if (vault?.channel) alert.channel = vault.channel;
        newlyRestored.push(alert);
      } else if (alert.resolvedReason !== 'restored') {
        alert.resolvedReason = 'restored';
        if (vault?.title) alert.title = vault.title;
        if (vault?.channel) alert.channel = vault.channel;
      }
    }
  }

  // Also record any already-unavailable items visible in DOM (e.g. [Deleted video] / [Private video])
  // that aren't already tracked in alerts, so users can look up their IDs right away.
  for (const item of items) {
    if (item.status !== 'available' && !playlist.alerts[item.id]) {
      const vault = db.videoVault[item.id];
      const alert = {
        videoId: item.id,
        title: vault?.title || null,
        channel: vault?.channel || '',
        duration: vault?.duration || '',
        lastKnownPosition: item.position,
        reason: vault?.title
          ? (item.status === 'deleted' ? 'became_deleted' : item.status === 'private' ? 'became_private' : 'became_unavailable')
          : 'preexisting_unavailable',
        detectedAt: nowIso,
        reopenedAt: null,
        lastSeenAt: vault?.lastSeenAt || null,
        resolved: false,
        resolvedReason: null,
        resolvedAt: null
      };
      playlist.alerts[item.id] = alert;
      preexistingUnavailable.push(alert);
    }
  }

  playlist.snapshots.push(snapshot);

  const activeAlertCount = Object.values(playlist.alerts).filter((a) => !a.resolved).length;

  return {
    db,
    snapshot,
    summary: {
      playlistId,
      playlistTitle: playlist.title,
      isFirstSnapshot,
      totalVideos: items.length,
      availableCount,
      unavailableCount,
      hiddenCount,
      newlyMissingCount: newlyMissing.length,
      newlyMissing,
      newlyAddedCount: newlyAdded.length,
      newlyRestoredCount: newlyRestored.length,
      newlyRestored,
      preexistingUnavailableCount: preexistingUnavailable.length,
      activeAlertCount,
      snapshotCount: playlist.snapshots.length
    }
  };
}

/**
 * Pure anomaly check for B1 (count drop when header count is unreadable) and B10 (mass blank/unavailable rows).
 * Returns `{ needsConfirm: false }` or `{ needsConfirm: true, reason, message, details }`.
 */
export function checkSnapshotAnomalies(currentDb, payload) {
  const playlistId = String(payload?.playlistId || '').trim();
  const items = normalizeItems(payload?.items || []);
  const playlist = currentDb?.playlists?.[playlistId];
  const prevSnapshots = Array.isArray(playlist?.snapshots) ? playlist.snapshots : [];
  const prevSnapshot = prevSnapshots.length > 0 ? prevSnapshots[prevSnapshots.length - 1] : null;

  // B10: check if all/most rows have blank titles or became unavailable suddenly
  if (items.length > 0) {
    const unavailableNow = items.filter((i) => i.status !== 'available').length;
    if (prevSnapshot) {
      const prevAvailMap = new Map(
        (prevSnapshot.items || [])
          .filter((i) => i.status === 'available')
          .map((i) => [i.id, i])
      );
      let flippedToUnavailable = 0;
      for (const item of items) {
        if (item.status !== 'available' && prevAvailMap.has(item.id)) {
          flippedToUnavailable++;
        }
      }
      if (
        (flippedToUnavailable >= 5 && flippedToUnavailable > items.length * 0.5) ||
        (items.length >= 3 && unavailableNow === items.length && prevAvailMap.size >= 3)
      ) {
        return {
          needsConfirm: true,
          reason: 'mass_unavailable',
          message: `${unavailableNow} of ${items.length} videos have missing titles or details. YouTube may have changed its layout. Save anyway?`,
          loadedCount: items.length,
          expectedCount: prevSnapshot.videoCount
        };
      }
    } else if (items.length >= 3 && unavailableNow === items.length) {
      return {
        needsConfirm: true,
        reason: 'mass_unavailable',
        message: `All ${items.length} videos have missing titles or details. YouTube may have changed its layout. Save anyway?`,
        loadedCount: items.length,
        expectedCount: items.length
      };
    }
  }

  // B1 fallback: when header total could not be read, check for a sudden drop vs previous snapshot
  const expectedTotal = payload?.expectedTotal;
  if (expectedTotal == null && prevSnapshot && prevSnapshot.videoCount > 0) {
    const drop = prevSnapshot.videoCount - items.length;
    if (drop >= 5 && drop / prevSnapshot.videoCount > 0.2) {
      return {
        needsConfirm: true,
        reason: 'count_drop',
        message: `Loaded ${items.length} videos, down from ${prevSnapshot.videoCount} in your last snapshot. Retry or save anyway?`,
        loadedCount: items.length,
        expectedCount: prevSnapshot.videoCount
      };
    }
  }

  return { needsConfirm: false };
}

/**
 * Merges an imported backup DB into the current DB without losing existing vault metadata or alerts.
 * B11: validates record types, defaults missing snapshots/alerts, and rebuilds canonical playlist URLs.
 */
export function mergeImportedDb(currentDb, importedDb) {
  if (
    !importedDb ||
    typeof importedDb !== 'object' ||
    Array.isArray(importedDb) ||
    !importedDb.playlists ||
    typeof importedDb.playlists !== 'object' ||
    Array.isArray(importedDb.playlists)
  ) {
    throw new Error('Invalid backup file format: missing playlists object.');
  }
  if (
    importedDb.videoVault !== undefined &&
    (typeof importedDb.videoVault !== 'object' ||
      importedDb.videoVault === null ||
      Array.isArray(importedDb.videoVault))
  ) {
    throw new Error('Invalid backup file format: videoVault must be an object.');
  }

  const db = currentDb && currentDb.version ? structuredClone(currentDb) : createEmptyDb();
  if (!db.videoVault || typeof db.videoVault !== 'object') db.videoVault = {};
  if (!db.playlists || typeof db.playlists !== 'object') db.playlists = {};

  // Merge video vault (prefer non-empty metadata, earliest firstSeenAt, latest lastSeenAt)
  for (const [vid, impEntry] of Object.entries(importedDb.videoVault || {})) {
    if (!impEntry || typeof impEntry !== 'object' || Array.isArray(impEntry)) continue;
    const cur = db.videoVault[vid];
    if (!cur) {
      db.videoVault[vid] = {
        id: vid,
        title: String(impEntry.title || ''),
        channel: String(impEntry.channel || ''),
        duration: String(impEntry.duration || ''),
        firstSeenAt: impEntry.firstSeenAt || null,
        lastSeenAt: impEntry.lastSeenAt || null
      };
    } else {
      db.videoVault[vid] = {
        id: vid,
        title: cur.title || impEntry.title || '',
        channel: cur.channel || impEntry.channel || '',
        duration: cur.duration || impEntry.duration || '',
        firstSeenAt: cur.firstSeenAt && impEntry.firstSeenAt
          ? (cur.firstSeenAt < impEntry.firstSeenAt ? cur.firstSeenAt : impEntry.firstSeenAt)
          : (cur.firstSeenAt || impEntry.firstSeenAt || null),
        lastSeenAt: cur.lastSeenAt && impEntry.lastSeenAt
          ? (cur.lastSeenAt > impEntry.lastSeenAt ? cur.lastSeenAt : impEntry.lastSeenAt)
          : (cur.lastSeenAt || impEntry.lastSeenAt || null)
      };
    }
  }

  // Merge playlists
  for (const [pid, impPl] of Object.entries(importedDb.playlists || {})) {
    if (!impPl || typeof impPl !== 'object' || Array.isArray(impPl)) {
      throw new Error(`Invalid backup file format: playlist "${pid}" is not an object.`);
    }
    if (impPl.snapshots !== undefined && !Array.isArray(impPl.snapshots)) {
      throw new Error(`Invalid backup file format: snapshots for "${pid}" must be an array.`);
    }
    if (
      impPl.alerts !== undefined &&
      (typeof impPl.alerts !== 'object' || impPl.alerts === null || Array.isArray(impPl.alerts))
    ) {
      throw new Error(`Invalid backup file format: alerts for "${pid}" must be an object.`);
    }

    const canonicalUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(pid)}`;
    const impSnapshots = Array.isArray(impPl.snapshots) ? impPl.snapshots : [];
    const impAlerts = impPl.alerts && typeof impPl.alerts === 'object' ? impPl.alerts : {};

    // C8: Validate nested snapshot and alert records before mutating/persisting DB
    const validatedSnapshots = [];
    for (let sIdx = 0; sIdx < impSnapshots.length; sIdx++) {
      const s = impSnapshots[sIdx];
      if (!s || typeof s !== 'object' || Array.isArray(s) || typeof s.id !== 'string' || !s.id) {
        throw new Error(`Invalid backup file format: snapshot #${sIdx + 1} in "${pid}" is malformed.`);
      }
      if (!Array.isArray(s.items)) {
        throw new Error(`Invalid backup file format: snapshot "${s.id}" in "${pid}" is missing items array.`);
      }
      validatedSnapshots.push(structuredClone(s));
    }

    const validatedAlerts = {};
    for (const [vid, impAlert] of Object.entries(impAlerts)) {
      if (!impAlert || typeof impAlert !== 'object' || Array.isArray(impAlert)) {
        throw new Error(`Invalid backup file format: alert "${vid}" in "${pid}" is malformed.`);
      }
      validatedAlerts[vid] = {
        ...structuredClone(impAlert),
        videoId: String(impAlert.videoId || vid),
        resolved: Boolean(impAlert.resolved)
      };
    }

    const curPl = db.playlists[pid];
    if (!curPl) {
      validatedSnapshots.sort((a, b) => String(a.takenAt || '').localeCompare(String(b.takenAt || '')));
      db.playlists[pid] = {
        id: pid,
        title: String(impPl.title || pid),
        url: canonicalUrl,
        createdAt: impPl.createdAt || null,
        updatedAt: impPl.updatedAt || null,
        lastHiddenCount: Number.isFinite(impPl.lastHiddenCount) ? impPl.lastHiddenCount : 0,
        snapshots: validatedSnapshots,
        alerts: validatedAlerts
      };
      continue;
    }

    curPl.url = canonicalUrl;
    if (!Array.isArray(curPl.snapshots)) curPl.snapshots = [];
    if (!curPl.alerts || typeof curPl.alerts !== 'object') curPl.alerts = {};

    // Merge snapshots by snapshot ID and sort chronologically
    const snapMap = new Map();
    for (const s of curPl.snapshots) snapMap.set(s.id, s);
    for (const s of validatedSnapshots) {
      if (!snapMap.has(s.id)) snapMap.set(s.id, s);
    }
    curPl.snapshots = Array.from(snapMap.values()).sort((a, b) =>
      String(a.takenAt || '').localeCompare(String(b.takenAt || ''))
    );

    // C9: Reconcile alerts by generation timestamp (reopenedAt || detectedAt) so newer losses survive
    for (const [vid, impAlert] of Object.entries(validatedAlerts)) {
      const curAlert = curPl.alerts[vid];
      if (!curAlert) {
        curPl.alerts[vid] = impAlert;
        continue;
      }
      const curStamp = String(curAlert.reopenedAt || curAlert.detectedAt || '');
      const impStamp = String(impAlert.reopenedAt || impAlert.detectedAt || '');
      if (impStamp > curStamp) {
        curPl.alerts[vid] = {
          ...impAlert,
          title: impAlert.title || curAlert.title || null,
          channel: impAlert.channel || curAlert.channel || '',
          duration: impAlert.duration || curAlert.duration || ''
        };
      } else {
        if (!curAlert.title && impAlert.title) {
          curAlert.title = impAlert.title;
          curAlert.channel = curAlert.channel || impAlert.channel;
        }
        if (impStamp === curStamp && impAlert.resolved && !curAlert.resolved) {
          curAlert.resolved = true;
          curAlert.resolvedReason = impAlert.resolvedReason || 'dismissed';
          curAlert.resolvedAt = impAlert.resolvedAt || null;
        }
      }
    }

    if (impPl.updatedAt && (!curPl.updatedAt || impPl.updatedAt > curPl.updatedAt)) {
      curPl.title = impPl.title || curPl.title;
      curPl.updatedAt = impPl.updatedAt;
      curPl.lastHiddenCount = impPl.lastHiddenCount ?? curPl.lastHiddenCount;
    }
  }

  return db;
}

/**
 * Escapes a value safely for CSV output and neutralizes spreadsheet formula injection (B5/C16).
 */
export function csvEscape(value) {
  if (value == null) return '';
  if (typeof value === 'number') return String(value);
  let str = String(value);
  if (/^[\s]*[=+\-@]/.test(str) || /^[\t\r\n]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Builds CSV text for a list of alerts (missing/deleted videos).
 */
export function alertsToCsv(rows) {
  const headers = [
    'Playlist',
    'Video ID',
    'Saved Title',
    'Channel',
    'Duration',
    'Reason',
    'Status',
    'Detected At',
    'Last Seen At',
    'Original URL',
    'YouTube Search URL'
  ];

  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) {
    const videoUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(row.videoId)}`;
    const query = [row.title, row.channel].filter(Boolean).join(' ') || row.videoId;
    const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;

    lines.push(
      [
        row.playlistTitle || '',
        row.videoId,
        row.title || '(Unknown — unavailable before first snapshot)',
        row.channel || '',
        row.duration || '',
        row.reason || '',
        row.resolved ? (row.resolvedReason || 'resolved') : 'active',
        row.detectedAt || '',
        row.lastSeenAt || '',
        videoUrl,
        searchUrl
      ]
        .map(csvEscape)
        .join(',')
    );
  }
  return lines.join('\n');
}

/**
 * Helper URLs for finding alternative uploads or looking up archived metadata.
 */
export function buildLookupLinks(videoId, title, channel) {
  const originalUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const searchQuery = [title, channel].filter(Boolean).join(' ').trim();
  return {
    originalUrl,
    youtubeSearch: searchQuery
      ? `https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}`
      : null,
    videoFinder: `https://findyoutubevideo.thetechrobo.ca/?q=${encodeURIComponent(originalUrl)}`,
    googleIdSearch: `https://www.google.com/search?q=${encodeURIComponent(`"${videoId}"`)}`,
    waybackMachine: `https://web.archive.org/web/*/${originalUrl}`,
    archivarix: `https://tube.archivarix.net/?q=${encodeURIComponent(videoId)}`
  };
}
