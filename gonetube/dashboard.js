import {
  alertsToCsv,
  buildLookupLinks,
  compareTwoSnapshots,
  csvEscape
} from './lib/diff.js';
import { injectSecretKeyIntoAppsScript } from './lib/sheets.js';

let db = { version: 1, videoVault: {}, playlists: {} };
let settings = {
  sheetsWebAppUrl: '',
  sheetsSecretKey: '',
  spreadsheetUrl: '',
  spreadsheetName: '',
  autoSyncSheets: true,
  onboardingDone: false,
  lastSyncedAt: null
};
let selectedPlaylistId = null; // null = "All Playlists"
let activeTab = 'alerts';
let forceWelcomeBanner = false;
let alertFilter = 'active'; // 'active' | 'resolved' | 'all'
let alertSearch = '';
let videoSearch = '';
let compareOlderId = null;
let compareNewerId = null;
let sheetsStatusMsg = null; // { ok: boolean, text: string, url?: string }

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else {
      node.setAttribute(k, v);
    }
  }
  for (const child of children) {
    if (typeof child === 'string') node.appendChild(document.createTextNode(child));
    else if (child) node.appendChild(child);
  }
  return node;
}

let bannerTimer = null;
function showBanner(text) {
  const banner = document.getElementById('status-banner');
  banner.textContent = text;
  banner.classList.remove('hidden');
  if (bannerTimer) clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => banner.classList.add('hidden'), 3200);
}

function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function reasonBadge(reason) {
  switch (reason) {
    case 'missing_from_playlist':
      return { text: 'No longer in playlist', cls: 'badge-danger' };
    case 'became_deleted':
      return { text: 'Deleted by Uploader / YouTube', cls: 'badge-danger' };
    case 'became_private':
      return { text: 'Made Private', cls: 'badge-warn' };
    case 'became_unavailable':
      return { text: 'Became Unavailable', cls: 'badge-warn' };
    case 'preexisting_unavailable':
      return { text: 'Unavailable Before 1st Snapshot', cls: 'badge-neutral' };
    default:
      return { text: reason || 'Missing', cls: 'badge-danger' };
  }
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseHash() {
  const raw = location.hash.replace(/^#/, '');
  const params = new URLSearchParams(raw);
  const pid = params.get('playlist');
  const tab = params.get('tab');

  if (pid && db.playlists[pid]) {
    selectedPlaylistId = pid;
  } else if (raw === '' || tab === 'sheets' || tab === 'welcome') {
    if (!pid) selectedPlaylistId = null;
  }

  if (tab === 'welcome') {
    forceWelcomeBanner = true;
    activeTab = 'sheets';
  } else if (tab && ['alerts', 'compare', 'videos', 'sheets'].includes(tab)) {
    forceWelcomeBanner = false;
    activeTab = tab;
  } else if (pid) {
    forceWelcomeBanner = false;
    activeTab = 'alerts';
  } else {
    forceWelcomeBanner = false;
    activeTab = 'alerts';
  }
  compareOlderId = null;
  compareNewerId = null;
}

function getAllAlertsFlat(playlistIdFilter = null) {
  const rows = [];
  const playlists = playlistIdFilter
    ? [db.playlists[playlistIdFilter]].filter(Boolean)
    : Object.values(db.playlists || {});

  for (const pl of playlists) {
    for (const alert of Object.values(pl.alerts || {})) {
      rows.push({
        ...alert,
        playlistId: pl.id,
        playlistTitle: pl.title || pl.id
      });
    }
  }

  rows.sort((a, b) => String(b.detectedAt || '').localeCompare(String(a.detectedAt || '')));
  return rows;
}

async function refreshDb() {
  const [res, settingsRes] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'YTPS_GET_DB' }),
    chrome.runtime.sendMessage({ type: 'YTPS_GET_SETTINGS' })
  ]);
  if (res?.ok && res.db) {
    db = res.db;
    if (selectedPlaylistId && !db.playlists[selectedPlaylistId]) {
      selectedPlaylistId = null;
    }
  }
  if (settingsRes?.ok && settingsRes.settings) {
    settings = settingsRes.settings;
  }
}

function renderSidebar() {
  const nav = document.getElementById('sidebar-playlists');
  nav.innerHTML = '';

  const allActiveCount = getAllAlertsFlat(null).filter((a) => !a.resolved).length;
  const allPlaylists = Object.values(db.playlists || {}).sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );

  const allBtn = el(
    'button',
    {
      type: 'button',
      className: `nav-item ${selectedPlaylistId === null ? 'active' : ''}`,
      onClick: () => {
        selectedPlaylistId = null;
        compareOlderId = null;
        compareNewerId = null;
        renderAll();
      }
    },
    [
      el('div', { className: 'nav-item-text' }, [
        el('div', { className: 'nav-item-title', text: 'All Playlists' }),
        el('div', { className: 'nav-item-sub', text: `${allPlaylists.length} tracked` })
      ]),
      allActiveCount > 0
        ? el('span', { className: 'badge badge-solid-danger', text: String(allActiveCount) })
        : null
    ]
  );
  nav.appendChild(allBtn);

  for (const pl of allPlaylists) {
    const activeCount = Object.values(pl.alerts || {}).filter((a) => !a.resolved).length;
    const lastSnap = pl.snapshots?.length ? pl.snapshots[pl.snapshots.length - 1] : null;
    const btn = el(
      'button',
      {
        type: 'button',
        className: `nav-item ${selectedPlaylistId === pl.id ? 'active' : ''}`,
        onClick: () => {
          selectedPlaylistId = pl.id;
          compareOlderId = null;
          compareNewerId = null;
          renderAll();
        }
      },
      [
        el('div', { className: 'nav-item-text' }, [
          el('div', { className: 'nav-item-title', text: pl.title || pl.id }),
          el('div', {
            className: 'nav-item-sub',
            text: `${lastSnap ? lastSnap.videoCount : 0} videos • ${pl.snapshots?.length || 0} snap(s)`
          })
        ]),
        activeCount > 0
          ? el('span', { className: 'badge badge-solid-danger', text: String(activeCount) })
          : null
      ]
    );
    nav.appendChild(btn);
  }
}

function renderHeaderAndStats() {
  const titleEl = document.getElementById('view-title');
  const subtitleEl = document.getElementById('view-subtitle');
  const actionsEl = document.getElementById('top-actions');
  const statsEl = document.getElementById('stats-row');

  actionsEl.innerHTML = '';
  statsEl.innerHTML = '';

  const pl = selectedPlaylistId ? db.playlists[selectedPlaylistId] : null;
  const alerts = getAllAlertsFlat(selectedPlaylistId);
  const activeAlerts = alerts.filter((a) => !a.resolved);

  const tabCountEl = document.getElementById('tab-alerts-count');
  tabCountEl.textContent = String(activeAlerts.length);
  tabCountEl.classList.toggle('has-alerts', activeAlerts.length > 0);

  const sheetsDot = document.getElementById('tab-sheets-dot');
  if (sheetsDot) {
    const connected = Boolean(settings.sheetsWebAppUrl);
    sheetsDot.textContent = connected ? 'On' : 'Off';
    sheetsDot.classList.toggle('is-connected', connected);
  }

  if (pl) {
    const lastSnap = pl.snapshots?.length ? pl.snapshots[pl.snapshots.length - 1] : null;
    titleEl.textContent = pl.title || pl.id;
    subtitleEl.textContent = lastSnap
      ? `Last snapshot: ${formatDateTime(lastSnap.takenAt)} • Playlist ID: ${pl.id}`
      : `Playlist ID: ${pl.id}`;

    if (settings.spreadsheetUrl) {
      actionsEl.appendChild(
        el('a', {
          className: 'btn',
          href: settings.spreadsheetUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'Open Sheet ↗'
        })
      );
    }

    if (settings.sheetsWebAppUrl) {
      actionsEl.appendChild(
        el('button', {
          type: 'button',
          className: 'btn',
          text: '☁ Sync to Google Sheet',
          onClick: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            btn.textContent = 'Syncing...';
            const res = await chrome.runtime.sendMessage({
              type: 'YTPS_SYNC_PLAYLIST_SHEETS',
              playlistId: pl.id
            });
            btn.disabled = false;
            btn.textContent = '☁ Sync to Google Sheet';
            if (res?.ok) {
              await refreshDb();
              renderAll();
              showBanner(`Synced "${pl.title}" to Google Sheets!`);
            } else {
              showBanner(`Sync failed: ${res?.error || 'Unknown error'}`);
            }
          }
        })
      );
    }

    actionsEl.appendChild(
      el('a', {
        className: 'btn btn-primary',
        href: pl.url || `https://www.youtube.com/playlist?list=${encodeURIComponent(pl.id)}`,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: 'Open on YouTube ↗'
      })
    );

    actionsEl.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-danger-outline',
        text: 'Remove Playlist',
        onClick: async () => {
          if (
            !confirm(
              `Stop tracking "${pl.title}" and delete its snapshots? (Saved titles remain in your video vault.)`
            )
          ) {
            return;
          }
          await chrome.runtime.sendMessage({
            type: 'YTPS_DELETE_PLAYLIST',
            playlistId: pl.id
          });
          selectedPlaylistId = null;
          await refreshDb();
          renderAll();
          showBanner('Playlist removed from tracking.');
        }
      })
    );

    const statDefs = [
      { label: 'Videos in Latest Snapshot', value: lastSnap ? lastSnap.videoCount : 0 },
      { label: 'Snapshots Taken', value: pl.snapshots?.length || 0 },
      { label: 'Active Missing Alerts', value: activeAlerts.length, danger: activeAlerts.length > 0 },
      { label: 'YouTube Hidden Banner', value: pl.lastHiddenCount || 0 }
    ];
    for (const s of statDefs) {
      statsEl.appendChild(
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: s.label }),
          el('div', {
            className: `stat-value ${s.danger ? 'danger' : ''}`,
            text: String(s.value)
          })
        ])
      );
    }
  } else {
    const allPlaylists = Object.values(db.playlists || {});
    const totalSnapshots = allPlaylists.reduce((sum, p) => sum + (p.snapshots?.length || 0), 0);
    const totalVault = Object.keys(db.videoVault || {}).length;

    titleEl.textContent = 'All Tracked Playlists';
    subtitleEl.textContent =
      'Every video title you snapshot is stored in your local vault so you always know what disappeared.';

    if (settings.spreadsheetUrl) {
      actionsEl.appendChild(
        el('a', {
          className: 'btn btn-primary',
          href: settings.spreadsheetUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'Open Sheet ↗'
        })
      );
    }

    const statDefs = [
      { label: 'Tracked Playlists', value: allPlaylists.length },
      { label: 'Saved Video Titles in Vault', value: totalVault },
      { label: 'Total Snapshots', value: totalSnapshots },
      { label: 'Active Missing Alerts', value: activeAlerts.length, danger: activeAlerts.length > 0 }
    ];
    for (const s of statDefs) {
      statsEl.appendChild(
        el('div', { className: 'stat-card' }, [
          el('div', { className: 'stat-label', text: s.label }),
          el('div', {
            className: `stat-value ${s.danger ? 'danger' : ''}`,
            text: String(s.value)
          })
        ])
      );
    }
  }
}

function createAlertCard(alert) {
  const links = buildLookupLinks(alert.videoId, alert.title, alert.channel);
  const badge = reasonBadge(alert.reason);

  const titleText = alert.title
    ? alert.title
    : `Unknown title — unavailable before first snapshot (ID: ${alert.videoId})`;

  const metaParts = [];
  if (!selectedPlaylistId) metaParts.push(`Playlist: ${alert.playlistTitle}`);
  if (alert.channel) metaParts.push(`Channel: ${alert.channel}`);
  if (alert.duration) metaParts.push(`Length: ${alert.duration}`);
  if (alert.lastKnownPosition) metaParts.push(`Position #${alert.lastKnownPosition}`);
  metaParts.push(`Video ID: ${alert.videoId}`);
  metaParts.push(`Detected: ${formatDateTime(alert.detectedAt)}`);
  if (alert.lastSeenAt) metaParts.push(`Last seen intact: ${formatDateTime(alert.lastSeenAt)}`);

  const actions = [];

  if (links.youtubeSearch) {
    actions.push(
      el('a', {
        className: 'btn btn-primary',
        href: links.youtubeSearch,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: '🔍 Find Alternative on YouTube'
      })
    );
  }

  actions.push(
    el('a', {
      className: links.youtubeSearch ? 'btn' : 'btn btn-primary',
      href: links.videoFinder,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'Find Archived Video'
    }),
    el('button', {
      type: 'button',
      className: 'btn',
      text: 'Copy Clean URL',
      onClick: async () => {
        await navigator.clipboard.writeText(links.originalUrl);
        showBanner('Copied clean YouTube URL!');
      }
    }),
    el('a', {
      className: 'btn',
      href: links.waybackMachine,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'Wayback Machine'
    }),
    el('a', {
      className: 'btn',
      href: links.archivarix,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'Archivarix'
    })
  );

  if (alert.title) {
    actions.push(
      el('button', {
        type: 'button',
        className: 'btn',
        text: 'Copy Title',
        onClick: async () => {
          const copyText = alert.channel ? `${alert.title} - ${alert.channel}` : alert.title;
          await navigator.clipboard.writeText(copyText);
          showBanner('Copied title to clipboard!');
        }
      })
    );
  }

  if (!alert.resolved) {
    actions.push(
      el('button', {
        type: 'button',
        className: 'btn',
        text: '✓ Replaced',
        onClick: async () => {
          await chrome.runtime.sendMessage({
            type: 'YTPS_RESOLVE_ALERT',
            playlistId: alert.playlistId,
            videoId: alert.videoId,
            resolved: true,
            resolvedReason: 'replaced'
          });
          await refreshDb();
          renderAll();
          showBanner('Marked as Replaced.');
        }
      }),
      el('button', {
        type: 'button',
        className: 'btn',
        text: '🗑 Removed by Me',
        onClick: async () => {
          await chrome.runtime.sendMessage({
            type: 'YTPS_RESOLVE_ALERT',
            playlistId: alert.playlistId,
            videoId: alert.videoId,
            resolved: true,
            resolvedReason: 'removed_by_me'
          });
          await refreshDb();
          renderAll();
          showBanner('Marked as Removed by Me.');
        }
      })
    );
  } else {
    actions.push(
      el('button', {
        type: 'button',
        className: 'btn',
        text: '↩ Re-open Alert',
        onClick: async () => {
          await chrome.runtime.sendMessage({
            type: 'YTPS_RESOLVE_ALERT',
            playlistId: alert.playlistId,
            videoId: alert.videoId,
            resolved: false
          });
          await refreshDb();
          renderAll();
          showBanner('Alert re-opened.');
        }
      })
    );
  }

  const badges = [el('span', { className: `badge ${badge.cls}`, text: badge.text })];
  if (alert.resolved) {
    const resolvedLabel =
      alert.resolvedReason === 'restored'
        ? 'Restored on YouTube'
        : alert.resolvedReason === 'removed_by_me'
          ? 'Removed by Me'
          : alert.resolvedReason === 'replaced'
            ? 'Replaced'
            : 'Resolved';
    badges.push(
      el('span', {
        className: 'badge badge-ok',
        text: resolvedLabel
      })
    );
  }

  return el('div', { className: `alert-card ${alert.resolved ? 'is-resolved' : ''}` }, [
    el('div', { className: 'alert-top' }, [
      el('div', {
        className: `alert-title ${alert.title ? '' : 'unknown'}`,
        text: titleText
      }),
      el('div', { className: 'filter-group' }, badges)
    ]),
    el(
      'div',
      { className: 'alert-meta' },
      metaParts.map((m) => el('span', { text: m }))
    ),
    el('div', { className: 'alert-actions' }, actions)
  ]);
}

function renderAlertsTab() {
  const panel = document.getElementById('tab-alerts');
  panel.innerHTML = '';

  const allAlerts = getAllAlertsFlat(selectedPlaylistId);
  const activeCount = allAlerts.filter((a) => !a.resolved).length;
  const resolvedCount = allAlerts.filter((a) => a.resolved).length;

  const toolbar = el('div', { className: 'toolbar' }, [
    el('div', { className: 'filter-group' }, [
      el('button', {
        type: 'button',
        className: `btn btn-filter ${alertFilter === 'active' ? 'active' : ''}`,
        text: `Active (${activeCount})`,
        onClick: () => {
          alertFilter = 'active';
          renderAlertsTab();
        }
      }),
      el('button', {
        type: 'button',
        className: `btn btn-filter ${alertFilter === 'resolved' ? 'active' : ''}`,
        text: `Resolved (${resolvedCount})`,
        onClick: () => {
          alertFilter = 'resolved';
          renderAlertsTab();
        }
      }),
      el('button', {
        type: 'button',
        className: `btn btn-filter ${alertFilter === 'all' ? 'active' : ''}`,
        text: `All (${allAlerts.length})`,
        onClick: () => {
          alertFilter = 'all';
          renderAlertsTab();
        }
      })
    ]),
    el('div', { className: 'filter-group' }, [
      (() => {
        const input = el('input', {
          type: 'search',
          className: 'search-input',
          placeholder: 'Search title, channel, or video ID...',
          value: alertSearch
        });
        input.addEventListener('input', (e) => {
          alertSearch = e.target.value;
          renderAlertCardsOnly();
        });
        return input;
      })(),
      activeCount > 0
        ? el('button', {
            type: 'button',
            className: 'btn',
            text: 'Dismiss All Active',
            onClick: async () => {
              if (!confirm(`Dismiss all ${activeCount} active missing-video alert(s)?`)) return;
              await chrome.runtime.sendMessage({
                type: 'YTPS_RESOLVE_ALL_ALERTS',
                playlistId: selectedPlaylistId
              });
              await refreshDb();
              renderAll();
              showBanner('All active alerts dismissed.');
            }
          })
        : null
    ])
  ]);

  const listWrap = el('div', { id: 'alerts-list-wrap', className: 'alerts-list' });
  panel.appendChild(toolbar);
  panel.appendChild(listWrap);

  function renderAlertCardsOnly() {
    listWrap.innerHTML = '';
    const q = alertSearch.trim().toLowerCase();
    const filtered = allAlerts.filter((a) => {
      if (alertFilter === 'active' && a.resolved) return false;
      if (alertFilter === 'resolved' && !a.resolved) return false;
      if (!q) return true;
      return (
        (a.title || '').toLowerCase().includes(q) ||
        (a.channel || '').toLowerCase().includes(q) ||
        (a.videoId || '').toLowerCase().includes(q) ||
        (a.playlistTitle || '').toLowerCase().includes(q)
      );
    });

    if (filtered.length === 0) {
      const hasPlaylists = Object.keys(db.playlists || {}).length > 0;
      listWrap.appendChild(
        el('div', { className: 'empty-state' }, [
          el('h3', {
            text: hasPlaylists ? 'No missing videos in this view' : 'No playlists snapshotted yet'
          }),
          el('p', {
            text: hasPlaylists
              ? 'Next time YouTube hides or deletes a video from a snapshotted playlist, take a new snapshot and its original title will appear right here.'
              : 'Open any YouTube playlist (including Private or Watch Later) and click the floating "Snapshot Playlist" button in the bottom-right corner.'
          })
        ])
      );
      return;
    }

    for (const alert of filtered) {
      listWrap.appendChild(createAlertCard(alert));
    }
  }

  renderAlertCardsOnly();
}

function renderCompareTab() {
  const panel = document.getElementById('tab-compare');
  panel.innerHTML = '';

  const pl = selectedPlaylistId ? db.playlists[selectedPlaylistId] : null;
  if (!pl) {
    panel.appendChild(
      el('div', { className: 'empty-state' }, [
        el('h3', { text: 'Select a playlist from the left sidebar' }),
        el('p', { text: 'Choose any tracked playlist to compare two snapshots side-by-side.' })
      ])
    );
    return;
  }

  const snaps = pl.snapshots || [];
  if (snaps.length < 2) {
    panel.appendChild(
      el('div', { className: 'empty-state' }, [
        el('h3', { text: 'Need at least 2 snapshots to compare' }),
        el('p', {
          text: `This playlist currently has ${snaps.length} snapshot(s). Take another snapshot later on YouTube to compare changes over time.`
        })
      ])
    );
    return;
  }

  if (!compareOlderId || !snaps.some((s) => s.id === compareOlderId)) {
    compareOlderId = snaps[snaps.length - 2].id;
  }
  if (!compareNewerId || !snaps.some((s) => s.id === compareNewerId)) {
    compareNewerId = snaps[snaps.length - 1].id;
  }

  const olderSelect = el('select', { className: 'select-input' });
  const newerSelect = el('select', { className: 'select-input' });

  snaps.forEach((s, idx) => {
    const label = `#${idx + 1} — ${formatDateTime(s.takenAt)} (${s.videoCount} videos)`;
    const opt1 = el('option', { value: s.id, text: label });
    const opt2 = el('option', { value: s.id, text: label });
    if (s.id === compareOlderId) opt1.selected = true;
    if (s.id === compareNewerId) opt2.selected = true;
    olderSelect.appendChild(opt1);
    newerSelect.appendChild(opt2);
  });

  olderSelect.addEventListener('change', () => {
    compareOlderId = olderSelect.value;
    renderCompareTab();
  });
  newerSelect.addEventListener('change', () => {
    compareNewerId = newerSelect.value;
    renderCompareTab();
  });

  panel.appendChild(
    el('div', { className: 'compare-controls' }, [
      el('span', { className: 'muted', text: 'Compare older:' }),
      olderSelect,
      el('span', { className: 'muted', text: 'against newer:' }),
      newerSelect
    ])
  );

  let olderSnap = snaps.find((s) => s.id === compareOlderId);
  let newerSnap = snaps.find((s) => s.id === compareNewerId);
  // C24: Keep olderSnap chronologically before newerSnap so directions never silently invert
  if (olderSnap && newerSnap && snaps.indexOf(olderSnap) > snaps.indexOf(newerSnap)) {
    const tmp = olderSnap;
    olderSnap = newerSnap;
    newerSnap = tmp;
    compareOlderId = olderSnap.id;
    compareNewerId = newerSnap.id;
    olderSelect.value = compareOlderId;
    newerSelect.value = compareNewerId;
  }
  const diff = compareTwoSnapshots(olderSnap, newerSnap, db.videoVault);

  // Disappeared section
  const dispSection = el('div', { className: 'diff-section' }, [
    el('h3', {}, [
      'Disappeared / Became Unavailable ',
      el('span', {
        className: `badge ${diff.disappeared.length > 0 ? 'badge-solid-danger' : 'badge-ok'}`,
        text: String(diff.disappeared.length)
      })
    ])
  ]);

  if (diff.disappeared.length === 0) {
    dispSection.appendChild(
      el('div', { className: 'muted', text: 'No videos disappeared between these two snapshots.' })
    );
  } else {
    const list = el('div', { className: 'alerts-list' });
    for (const item of diff.disappeared) {
      const links = buildLookupLinks(item.videoId, item.title, item.channel);
      const badge = reasonBadge(item.reason);
      list.appendChild(
        el('div', { className: 'alert-card' }, [
          el('div', { className: 'alert-top' }, [
            el('div', {
              className: 'alert-title',
              text: item.title || `Unknown (${item.videoId})`
            }),
            el('span', { className: `badge ${badge.cls}`, text: badge.text })
          ]),
          el('div', { className: 'alert-meta' }, [
            item.channel ? el('span', { text: `Channel: ${item.channel}` }) : null,
            item.lastKnownPosition ? el('span', { text: `Was #${item.lastKnownPosition}` }) : null,
            el('span', { text: `ID: ${item.videoId}` })
          ]),
          el('div', { className: 'alert-actions' }, [
            links.youtubeSearch
              ? el('a', {
                  className: 'btn btn-primary',
                  href: links.youtubeSearch,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  text: '🔍 Find Alternative on YouTube'
                })
              : null,
            el('a', {
              className: links.youtubeSearch ? 'btn' : 'btn btn-primary',
              href: links.videoFinder,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: 'Find Archived Video'
            }),
            el('button', {
              type: 'button',
              className: 'btn',
              text: 'Copy Clean URL',
              onClick: async () => {
                await navigator.clipboard.writeText(links.originalUrl);
                showBanner('Copied clean YouTube URL!');
              }
            }),
            el('a', {
              className: 'btn',
              href: links.waybackMachine,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: 'Wayback Machine'
            })
          ])
        ])
      );
    }
    dispSection.appendChild(list);
  }
  panel.appendChild(dispSection);

  // C24: Restored section (previously unavailable videos that became playable again)
  if (diff.restored && diff.restored.length > 0) {
    const restoredSection = el('div', { className: 'diff-section' }, [
      el('h3', {}, [
        'Restored on YouTube ',
        el('span', { className: 'badge badge-ok', text: String(diff.restored.length) })
      ])
    ]);
    const wrap = el('div', { className: 'table-wrap' });
    const tbody = el('tbody');
    for (const item of diff.restored) {
      tbody.appendChild(
        el('tr', {}, [
          el('td', { text: `#${item.position || ''}` }),
          el('td', {}, [
            el('a', {
              className: 'video-link',
              href: `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}`,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: item.title || item.videoId
            })
          ]),
          el('td', { text: item.channel || '—' }),
          el('td', { text: item.duration || '—' })
        ])
      );
    }
    wrap.appendChild(
      el('table', {}, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { text: '#' }),
            el('th', { text: 'Title' }),
            el('th', { text: 'Channel' }),
            el('th', { text: 'Length' })
          ])
        ]),
        tbody
      ])
    );
    restoredSection.appendChild(wrap);
    panel.appendChild(restoredSection);
  }

  // Added section
  const addedSection = el('div', { className: 'diff-section' }, [
    el('h3', {}, [
      'Newly Added ',
      el('span', { className: 'badge badge-ok', text: String(diff.added.length) })
    ])
  ]);
  if (diff.added.length === 0) {
    addedSection.appendChild(el('div', { className: 'muted', text: 'No new videos added.' }));
  } else {
    const wrap = el('div', { className: 'table-wrap' });
    const tbody = el('tbody');
    for (const item of diff.added) {
      tbody.appendChild(
        el('tr', {}, [
          el('td', { text: `#${item.position || ''}` }),
          el('td', {}, [
            el('a', {
              className: 'video-link',
              href: `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}`,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: item.title || item.videoId
            })
          ]),
          el('td', { text: item.channel || '—' }),
          el('td', { text: item.duration || '—' })
        ])
      );
    }
    wrap.appendChild(
      el('table', {}, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { text: '#' }),
            el('th', { text: 'Title' }),
            el('th', { text: 'Channel' }),
            el('th', { text: 'Length' })
          ])
        ]),
        tbody
      ])
    );
    addedSection.appendChild(wrap);
  }
  panel.appendChild(addedSection);

  // Snapshot history manager
  const historyWrap = el('div', { className: 'snapshot-history-list' }, [
    el('h3', { text: `Snapshot History (${snaps.length})` })
  ]);
  snaps
    .slice()
    .reverse()
    .forEach((snap, revIdx) => {
      const num = snaps.length - revIdx;
      historyWrap.appendChild(
        el('div', { className: 'snapshot-row' }, [
          el('div', {}, [
            el('strong', { text: `Snapshot #${num}` }),
            el('span', {
              className: 'muted',
              text: `  •  ${formatDateTime(snap.takenAt)}  •  ${snap.videoCount} videos`
            })
          ]),
          snaps.length > 1
            ? el('button', {
                type: 'button',
                className: 'btn btn-danger-outline',
                text: 'Delete Snapshot',
                onClick: async () => {
                  if (!confirm(`Delete Snapshot #${num} from ${formatDateTime(snap.takenAt)}?`)) {
                    return;
                  }
                  await chrome.runtime.sendMessage({
                    type: 'YTPS_DELETE_SNAPSHOT',
                    playlistId: pl.id,
                    snapshotId: snap.id
                  });
                  await refreshDb();
                  renderAll();
                  showBanner('Snapshot deleted.');
                }
              })
            : el('span', { className: 'muted small', text: 'Baseline' })
        ])
      );
    });
  panel.appendChild(historyWrap);
}

function renderVideosTab() {
  const panel = document.getElementById('tab-videos');
  panel.innerHTML = '';

  const pl = selectedPlaylistId ? db.playlists[selectedPlaylistId] : null;
  let rows = [];
  if (pl) {
    const lastSnap = pl.snapshots?.length ? pl.snapshots[pl.snapshots.length - 1] : null;
    rows = (lastSnap?.items || []).map((item) => ({
      ...item,
      playlistTitle: pl.title
    }));
  } else {
    rows = Object.values(db.videoVault || {}).map((v, i) => ({
      id: v.id,
      title: v.title,
      channel: v.channel,
      duration: v.duration,
      position: i + 1,
      status: 'available',
      lastSeenAt: v.lastSeenAt
    }));
  }

  const toolbar = el('div', { className: 'toolbar' }, [
    (() => {
      const input = el('input', {
        type: 'search',
        className: 'search-input',
        placeholder: pl
          ? `Search ${rows.length} videos in this playlist...`
          : `Search ${rows.length} saved videos in vault...`,
        value: videoSearch
      });
      input.addEventListener('input', (e) => {
        videoSearch = e.target.value;
        renderTableBody();
      });
      return input;
    })(),
    rows.length > 0
      ? el('button', {
          type: 'button',
          className: 'btn',
          text: '⬇ Export List (.csv)',
          onClick: () => {
            const headers = ['#', 'Video ID', 'Title', 'Channel', 'Duration', 'Status', 'URL'];
            const lines = [headers.map(csvEscape).join(',')];
            for (const r of rows) {
              lines.push(
                [
                  r.position,
                  r.id,
                  r.title,
                  r.channel,
                  r.duration,
                  r.status,
                  `https://www.youtube.com/watch?v=${r.id}`
                ]
                  .map(csvEscape)
                  .join(',')
              );
            }
            const safeName = (pl ? pl.title : 'video-vault')
              .replace(/[^a-z0-9-_]+/gi, '_')
              .slice(0, 40);
            downloadFile(`${safeName}_videos.csv`, lines.join('\n'), 'text/csv;charset=utf-8');
            showBanner('Exported CSV!');
          }
        })
      : null
  ]);

  const tableWrap = el('div', { className: 'table-wrap' });
  const tbody = el('tbody');
  tableWrap.appendChild(
    el('table', {}, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: '#' }),
          el('th', { text: 'Title' }),
          el('th', { text: 'Channel' }),
          el('th', { text: 'Length' }),
          el('th', { text: 'Status' })
        ])
      ]),
      tbody
    ])
  );

  panel.appendChild(toolbar);
  panel.appendChild(tableWrap);

  function renderTableBody() {
    tbody.innerHTML = '';
    const q = videoSearch.trim().toLowerCase();
    const filtered = rows.filter((r) => {
      if (!q) return true;
      return (
        (r.title || '').toLowerCase().includes(q) ||
        (r.channel || '').toLowerCase().includes(q) ||
        (r.id || '').toLowerCase().includes(q)
      );
    });

    if (filtered.length === 0) {
      tbody.appendChild(
        el('tr', {}, [
          el('td', {
            colspan: '5',
            className: 'muted',
            text: 'No matching videos found.'
          })
        ])
      );
      return;
    }

    // Cap initial DOM render to 1500 rows for snappiness; search narrows immediately
    const slice = filtered.slice(0, 1500);
    for (const r of slice) {
      const vaultTitle = db.videoVault?.[r.id]?.title;
      const displayTitle =
        r.status === 'available'
          ? r.title
          : vaultTitle
            ? `${vaultTitle} (now ${r.status})`
            : r.title;

      const statusBadge =
        r.status === 'available'
          ? el('span', { className: 'badge badge-ok', text: 'Available' })
          : el('span', { className: 'badge badge-danger', text: r.status });

      tbody.appendChild(
        el('tr', {}, [
          el('td', { text: String(r.position || '') }),
          el('td', {}, [
            el('a', {
              className: 'video-link',
              href: `https://www.youtube.com/watch?v=${encodeURIComponent(r.id)}`,
              target: '_blank',
              rel: 'noopener noreferrer',
              text: displayTitle || r.id
            })
          ]),
          el('td', { text: r.channel || db.videoVault?.[r.id]?.channel || '—' }),
          el('td', { text: r.duration || '—' }),
          el('td', {}, [statusBadge])
        ])
      );
    }

    if (filtered.length > 1500) {
      tbody.appendChild(
        el('tr', {}, [
          el('td', {
            colspan: '5',
            className: 'muted',
            text: `Showing first 1,500 of ${filtered.length} videos. Use the search box above to filter.`
          })
        ])
      );
    }
  }

  renderTableBody();
}

function renderSheetsTab() {
  const panel = document.getElementById('tab-sheets');
  if (!panel) return;
  panel.innerHTML = '';

  const grid = el('div', { className: 'sheets-grid' });

  // Card 1: Connection Settings & Sync Actions
  const urlInput = el('input', {
    id: 'sheets-webapp-url-input',
    type: 'url',
    className: 'full-input',
    placeholder: 'https://script.google.com/macros/s/.../exec',
    value: settings.sheetsWebAppUrl || ''
  });

  const autoCheckbox = el('input', { type: 'checkbox' });
  autoCheckbox.checked = Boolean(settings.autoSyncSheets);

  const statusWrap = el('div', {
    className: sheetsStatusMsg
      ? `sync-status-box ${sheetsStatusMsg.ok ? 'ok' : 'err'}`
      : 'sync-status-box muted hidden'
  });

  if (sheetsStatusMsg) {
    statusWrap.classList.remove('hidden');
    statusWrap.appendChild(document.createTextNode(sheetsStatusMsg.text));
    if (sheetsStatusMsg.url) {
      statusWrap.appendChild(document.createTextNode(' '));
      statusWrap.appendChild(
        el('a', {
          className: 'video-link',
          href: sheetsStatusMsg.url,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'Open Spreadsheet ↗'
        })
      );
    }
  }

  const saveAndTestBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    text: 'Save & Test Connection',
    onClick: async () => {
      const rawUrl = urlInput.value.trim();
      saveAndTestBtn.disabled = true;
      saveAndTestBtn.textContent = 'Testing...';

      const saveRes = await chrome.runtime.sendMessage({
        type: 'YTPS_SAVE_SETTINGS',
        sheetsWebAppUrl: rawUrl,
        autoSyncSheets: autoCheckbox.checked
      });

      if (!saveRes?.ok) {
        sheetsStatusMsg = { ok: false, text: saveRes?.error || 'Invalid Web App URL.' };
        saveAndTestBtn.disabled = false;
        saveAndTestBtn.textContent = 'Save & Test Connection';
        renderSheetsTab();
        return;
      }

      settings = saveRes.settings;

      if (!rawUrl) {
        sheetsStatusMsg = { ok: true, text: 'Google Sheets sync turned off.' };
        saveAndTestBtn.disabled = false;
        saveAndTestBtn.textContent = 'Save & Test Connection';
        renderHeaderAndStats();
        renderSheetsTab();
        return;
      }

      const testRes = await chrome.runtime.sendMessage({
        type: 'YTPS_TEST_SHEETS',
        sheetsWebAppUrl: rawUrl
      });

      saveAndTestBtn.disabled = false;
      saveAndTestBtn.textContent = 'Save & Test Connection';

      if (testRes?.ok) {
        await refreshDb();
        forceWelcomeBanner = false;
        sheetsStatusMsg = {
          ok: true,
          text: `Connected to spreadsheet: "${testRes.spreadsheetName || 'Google Sheet'}".`,
          url: testRes.spreadsheetUrl || null
        };
        showBanner('Connected to Google Sheets!');
      } else {
        sheetsStatusMsg = {
          ok: false,
          text: `Saved URL, but connection test failed: ${testRes?.error || 'Unknown error'}`
        };
      }
      renderAll();
    }
  });

  const syncAllBtn = el('button', {
    type: 'button',
    className: 'btn',
    text: selectedPlaylistId ? '☁ Sync Selected Playlist Now' : '☁ Sync All Playlists Now',
    onClick: async () => {
      if (!urlInput.value.trim()) {
        showBanner('Paste and save your Web App URL first.');
        return;
      }
      syncAllBtn.disabled = true;
      syncAllBtn.textContent = 'Syncing...';
      const res = await chrome.runtime.sendMessage({
        type: 'YTPS_SYNC_PLAYLIST_SHEETS',
        playlistId: selectedPlaylistId,
        sheetsWebAppUrl: urlInput.value.trim()
      });
      syncAllBtn.disabled = false;
      syncAllBtn.textContent = selectedPlaylistId
        ? '☁ Sync Selected Playlist Now'
        : '☁ Sync All Playlists Now';

      if (res?.ok) {
        await refreshDb();
        sheetsStatusMsg = {
          ok: true,
          text: `Synced ${res.syncedCount} playlist(s) to "${res.spreadsheetName || 'Google Sheet'}".`,
          url: res.spreadsheetUrl || null
        };
        showBanner('Synced to Google Sheets!');
      } else {
        sheetsStatusMsg = {
          ok: false,
          text: `Sync failed: ${res?.error || 'Unknown error'}`
        };
      }
      renderAll();
    }
  });

  const connActions = [saveAndTestBtn, syncAllBtn];
  if (settings.spreadsheetUrl) {
    connActions.push(
      el('a', {
        className: 'btn',
        href: settings.spreadsheetUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: 'Open Sheet ↗'
      })
    );
  }

  const connCard = el('div', { className: 'settings-card' }, [
    el('h3', { text: 'Google Sheets Sync Settings' }),
    el('div', {
      className: 'muted',
      text: settings.spreadsheetName
        ? `Connected spreadsheet: ${settings.spreadsheetName}${
            settings.scriptVersion ? ` • Script v${settings.scriptVersion}` : ''
          }${
            settings.lastSyncedAt ? ` • Last synced: ${formatDateTime(settings.lastSyncedAt)}` : ''
          }`
        : 'Connect a Google spreadsheet to keep all playlist tabs, Missing Videos, and Archive in the cloud.'
    }),
    el('div', {}, [
      el('label', { className: 'field-label', text: 'Google Apps Script Web App URL' }),
      urlInput
    ]),
    el('label', { className: 'checkbox-row' }, [
      autoCheckbox,
      el('span', { text: 'Auto-sync to Google Sheets after every playlist snapshot' })
    ]),
    el('div', { className: 'filter-group' }, connActions),
    statusWrap
  ]);

  async function loadPersonalizedAppsScript() {
    if (!settings.sheetsSecretKey) {
      const sRes = await chrome.runtime.sendMessage({ type: 'YTPS_GET_SETTINGS' });
      if (sRes?.ok && sRes.settings) {
        settings = sRes.settings;
      }
    }
    const scriptUrl = chrome.runtime.getURL('google-sheets/Code.gs');
    const res = await fetch(scriptUrl);
    if (!res.ok) throw new Error('Could not read Code.gs');
    const rawCode = await res.text();
    return injectSecretKeyIntoAppsScript(rawCode, settings.sheetsSecretKey);
  }

  // Card 2: Guided Setup + 1-Click Copy Apps Script
  const copyScriptBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    text: '📋 Copy Google Apps Script (Code.gs)',
    onClick: async () => {
      try {
        const code = await loadPersonalizedAppsScript();
        await navigator.clipboard.writeText(code);
        showBanner('Copied Code.gs (with your private secret key) to clipboard!');
      } catch (err) {
        showBanner(`Copy failed: ${err?.message || err}`);
      }
    }
  });

  const downloadScriptBtn = el('button', {
    type: 'button',
    className: 'btn',
    text: '⬇ Download Code.gs',
    onClick: async () => {
      try {
        const code = await loadPersonalizedAppsScript();
        downloadFile('Code.gs', code, 'text/plain;charset=utf-8');
        showBanner('Downloaded Code.gs (with your private secret key)');
      } catch (err) {
        showBanner(`Download failed: ${err?.message || err}`);
      }
    }
  });

  const steps = [
    'Open Google Sheets and create a new spreadsheet.',
    'Click Extensions in the top menu, then click Apps Script.',
    'Delete the starter text in the editor.',
    'Click "Copy Google Apps Script" below and paste the script into the editor.',
    'Click Deploy, then click New deployment.',
    'Select Web app as the type.',
    'Set "Execute as" to Me, and set "Who has access" to Anyone.',
    'Click Deploy, then click Authorize access (click Advanced → Allow on the first run).',
    'Copy the Web app URL (ends in /exec) and paste it into the box above.',
    'Click Save & Test Connection.'
  ];

  const setupCard = el('div', { className: 'settings-card' }, [
    el('h3', { text: 'Quick Setup Guide (Takes ~3 Minutes)' }),
    el(
      'ol',
      { className: 'setup-steps' },
      steps.map((s) => el('li', { text: s }))
    ),
    el('div', { className: 'filter-group' }, [copyScriptBtn, downloadScriptBtn])
  ]);

  grid.appendChild(connCard);
  grid.appendChild(setupCard);
  panel.appendChild(grid);
}

function renderWelcomeBanner() {
  const banner = document.getElementById('welcome-banner');
  if (!banner) return;
  banner.innerHTML = '';

  const showWelcome =
    forceWelcomeBanner || (!settings.onboardingDone && !settings.sheetsWebAppUrl);
  if (!showWelcome) {
    banner.classList.add('hidden');
    return;
  }

  banner.classList.remove('hidden');
  banner.appendChild(el('h3', { text: 'Welcome to GoneTube' }));
  banner.appendChild(
    el('p', {
      text: 'Set up your Google spreadsheet first so your first YouTube playlist snapshot syncs straight to the cloud. Or skip to store snapshots inside Chrome only.'
    })
  );
  banner.appendChild(
    el('div', { className: 'filter-group' }, [
      el('a', {
        className: 'btn btn-primary',
        href: 'https://sheets.new',
        target: '_blank',
        rel: 'noopener noreferrer',
        text: '1. Create New Google Sheet ↗'
      }),
      el('button', {
        type: 'button',
        className: 'btn',
        text: '2. Paste My /exec URL ↓',
        onClick: () => {
          activeTab = 'sheets';
          updateActiveTabUi();
          const input = document.getElementById('sheets-webapp-url-input');
          if (input) {
            input.scrollIntoView({ behavior: 'smooth', block: 'center' });
            input.focus();
          }
        }
      }),
      el('button', {
        type: 'button',
        className: 'btn',
        text: 'Use Browser Storage Only (Skip)',
        onClick: async () => {
          forceWelcomeBanner = false;
          const res = await chrome.runtime.sendMessage({
            type: 'YTPS_SAVE_SETTINGS',
            onboardingDone: true
          });
          if (res?.ok && res.settings) settings = res.settings;
          activeTab = 'alerts';
          renderAll();
        }
      })
    ])
  );
}

function updateActiveTabUi() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });
  document.getElementById('tab-alerts').classList.toggle('hidden', activeTab !== 'alerts');
  document.getElementById('tab-compare').classList.toggle('hidden', activeTab !== 'compare');
  document.getElementById('tab-videos').classList.toggle('hidden', activeTab !== 'videos');
  document.getElementById('tab-sheets').classList.toggle('hidden', activeTab !== 'sheets');
}

function renderAll() {
  renderWelcomeBanner();
  renderSidebar();
  renderHeaderAndStats();
  updateActiveTabUi();
  renderAlertsTab();
  renderCompareTab();
  renderVideosTab();
  renderSheetsTab();
}

function setupGlobalActions() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab;
      updateActiveTabUi();
    });
  });

  document.getElementById('export-json-btn').addEventListener('click', () => {
    const dateStamp = new Date().toISOString().slice(0, 10);
    downloadFile(
      `gonetube-backup-${dateStamp}.json`,
      JSON.stringify(db, null, 2),
      'application/json'
    );
    showBanner('Full JSON backup exported!');
  });

  document.getElementById('export-csv-btn').addEventListener('click', () => {
    const rows = getAllAlertsFlat(selectedPlaylistId);
    if (rows.length === 0) {
      showBanner('No missing-video alerts to export yet.');
      return;
    }
    const dateStamp = new Date().toISOString().slice(0, 10);
    downloadFile(
      `gonetube-missing-videos-${dateStamp}.csv`,
      alertsToCsv(rows),
      'text/csv;charset=utf-8'
    );
    showBanner(`Exported ${rows.length} missing video record(s) to CSV!`);
  });

  const fileInput = document.getElementById('import-file-input');
  document.getElementById('import-json-btn').addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
  });

  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await chrome.runtime.sendMessage({
        type: 'YTPS_IMPORT_DB',
        data: parsed,
        mode: 'merge'
      });
      if (!res?.ok) throw new Error(res?.error || 'Import failed');
      db = res.db;
      renderAll();
      showBanner('Backup merged successfully!');
    } catch (err) {
      showBanner(`Import failed: ${err?.message || err}`);
    }
  });

  // C21: Handle deep links (#playlist=... or #tab=sheets) when dashboard is already open
  window.addEventListener('hashchange', async () => {
    await refreshDb();
    parseHash();
    renderAll();
  });

  // Live refresh if a snapshot finishes in another tab
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'local' && changes.ytps_db_v1) {
      await refreshDb();
      renderAll();
    }
  });
}

async function init() {
  const appSub = document.getElementById('app-subtitle');
  const ver = chrome.runtime?.getManifest?.()?.version;
  if (appSub && ver) {
    appSub.textContent = `Deleted Video Tracker • v${ver}`;
  }
  setupGlobalActions();
  await refreshDb();
  parseHash();
  renderAll();
}

init();
