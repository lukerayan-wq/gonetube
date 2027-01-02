function formatRelativeDate(iso) {
  if (!iso) return 'Never';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000);
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d ago`;
  return date.toLocaleDateString();
}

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

let activeTabId = null;
let progressNode = null;
let currentSettings = {
  sheetsWebAppUrl: '',
  spreadsheetUrl: '',
  spreadsheetName: '',
  autoSyncSheets: true,
  onboardingDone: false
};

async function openDashboard(hash = '') {
  await chrome.runtime.sendMessage({ type: 'YTPS_OPEN_DASHBOARD', hash });
  window.close();
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] || null;
}

async function getPageContext(tab) {
  if (!tab?.id || !tab.url || !tab.url.startsWith('https://www.youtube.com/')) {
    return null;
  }
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'YTPS_GET_PAGE_CONTEXT' });
    return res?.ok ? res : null;
  } catch {
    try {
      const parsed = new URL(tab.url);
      const listId = parsed.searchParams.get('list');
      return {
        url: tab.url,
        listId,
        isPlaylistPage: parsed.pathname === '/playlist' && Boolean(listId),
        isWatchWithList: parsed.pathname === '/watch' && Boolean(listId),
        needsReload: true,
        pageTitle: tab.title?.replace(/\s*-\s*YouTube$/i, '') || 'YouTube Playlist'
      };
    } catch {
      return null;
    }
  }
}

function updateHeaderSheetsButton() {
  const btn = document.getElementById('open-sheets-btn');
  if (!btn) return;
  if (currentSettings.spreadsheetUrl) {
    btn.textContent = 'Open Sheet ↗';
    btn.title = currentSettings.spreadsheetName
      ? `Open "${currentSettings.spreadsheetName}" in Google Sheets`
      : 'Open your connected Google Sheet';
  } else if (currentSettings.sheetsWebAppUrl) {
    btn.textContent = '☁ Sheets';
    btn.title = 'Open Google Sheets sync settings';
  } else {
    btn.textContent = '☁ Setup Sheets';
    btn.title = 'Connect Google Sheets';
  }
}

function renderSetupCard() {
  const card = document.getElementById('setup-card');
  if (!card) return;
  card.innerHTML = '';

  const needsSetupPrompt = !currentSettings.sheetsWebAppUrl && !currentSettings.onboardingDone;
  if (!needsSetupPrompt) {
    card.classList.add('hidden');
    return;
  }

  card.classList.remove('hidden');
  card.appendChild(
    el('div', { className: 'playlist-name', text: 'Set up Google Sheets first?' })
  );
  card.appendChild(
    el('div', {
      className: 'muted',
      text: 'Connect a Google spreadsheet before your first snapshot, or skip to store snapshots inside Chrome only.'
    })
  );
  card.appendChild(
    el('div', { className: 'btn-row', style: 'margin-top:10px' }, [
      el('button', {
        type: 'button',
        className: 'btn-primary',
        text: 'Connect Google Sheets',
        onClick: () => openDashboard('tab=sheets')
      }),
      el('button', {
        type: 'button',
        className: 'btn-secondary',
        text: 'Skip',
        onClick: async () => {
          const res = await chrome.runtime.sendMessage({
            type: 'YTPS_SAVE_SETTINGS',
            onboardingDone: true
          });
          if (res?.ok && res.settings) currentSettings = res.settings;
          renderSetupCard();
        }
      })
    ])
  );
}

function renderResult(summary) {
  const card = document.getElementById('result-card');
  card.innerHTML = '';
  card.classList.remove('hidden', 'card-warn', 'card-ok');

  const hasMissing = summary.newlyMissingCount > 0;
  card.classList.add(hasMissing ? 'card-warn' : 'card-ok');

  const headline = summary.isFirstSnapshot
    ? `Baseline saved (${summary.totalVideos} videos)`
    : hasMissing
      ? `⚠️ ${summary.newlyMissingCount} video(s) missing or unavailable`
      : `✅ No new deletions (${summary.totalVideos} videos)`;

  card.appendChild(el('div', { className: 'playlist-name', text: headline }));

  const subParts = [];
  if (summary.newlyAddedCount > 0) subParts.push(`+${summary.newlyAddedCount} added`);
  if (summary.newlyRestoredCount > 0) subParts.push(`${summary.newlyRestoredCount} restored`);
  if (summary.preexistingUnavailableCount > 0) {
    subParts.push(`${summary.preexistingUnavailableCount} pre-existing unavailable`);
  }
  if (summary.hiddenCount > 0) {
    subParts.push(`${summary.hiddenCount} hidden by YouTube`);
  }
  if (summary.sheetsSync?.ok) {
    subParts.push('Synced to Google Sheets ✓');
  } else if (summary.sheetsSync && !summary.sheetsSync.ok) {
    subParts.push(`Sheet sync failed: ${summary.sheetsSync.error}`);
  }
  if (subParts.length > 0) {
    card.appendChild(el('div', { className: 'muted', text: subParts.join(' • ') }));
  }

  if (hasMissing) {
    const ul = el('ul', { className: 'missing-preview' });
    for (const item of summary.newlyMissing.slice(0, 4)) {
      const label = item.title
        ? `${item.title}${item.channel ? ` — ${item.channel}` : ''}`
        : `Unknown (${item.videoId})`;
      ul.appendChild(el('li', { text: label }));
    }
    if (summary.newlyMissingCount > 4) {
      ul.appendChild(el('li', { text: `...and ${summary.newlyMissingCount - 4} more` }));
    }
    card.appendChild(ul);
  }

  const buttons = [
    el('button', {
      type: 'button',
      className: hasMissing ? 'btn-primary' : 'btn-secondary',
      text: hasMissing ? 'Find Alternatives →' : 'View in Dashboard →',
      onClick: () => openDashboard(`playlist=${encodeURIComponent(summary.playlistId)}`)
    })
  ];

  const sheetUrl = summary.sheetsSync?.spreadsheetUrl || currentSettings.spreadsheetUrl;
  if (sheetUrl) {
    buttons.push(
      el('button', {
        type: 'button',
        className: 'btn-secondary',
        text: 'Open Sheet ↗',
        onClick: () => chrome.tabs.create({ url: sheetUrl })
      })
    );
  }

  card.appendChild(el('div', { className: 'btn-row', style: 'margin-top:10px' }, buttons));
}

async function renderContextCard(tab, db) {
  const card = document.getElementById('context-card');
  card.innerHTML = '';

  const ctx = await getPageContext(tab);

  if (!ctx) {
    card.appendChild(
      el('div', {
        className: 'muted',
        text: 'Open any YouTube playlist (Public, Unlisted, Private, or Watch Later) to snapshot and compare.'
      })
    );
    const links = el('div', { className: 'quick-links' }, [
      el('button', {
        type: 'button',
        className: 'btn-secondary',
        text: 'Open Watch Later',
        onClick: () => chrome.tabs.create({ url: 'https://www.youtube.com/playlist?list=WL' })
      }),
      el('button', {
        type: 'button',
        className: 'btn-secondary',
        text: 'Open Liked Videos',
        onClick: () => chrome.tabs.create({ url: 'https://www.youtube.com/playlist?list=LL' })
      })
    ]);
    card.appendChild(links);
    return;
  }

  if (ctx.needsReload && ctx.isPlaylistPage) {
    card.appendChild(el('div', { className: 'playlist-name', text: ctx.pageTitle }));
    card.appendChild(
      el('div', {
        className: 'muted',
        text: 'Refresh this YouTube tab once so GoneTube can read the playlist.'
      })
    );
    card.appendChild(
      el('div', { className: 'btn-row', style: 'margin-top:10px' }, [
        el('button', {
          type: 'button',
          className: 'btn-primary',
          text: 'Reload YouTube Tab',
          onClick: async () => {
            await chrome.tabs.reload(tab.id);
            window.close();
          }
        })
      ])
    );
    return;
  }

  if (ctx.isWatchWithList && !ctx.isPlaylistPage) {
    card.appendChild(
      el('div', { className: 'playlist-name', text: 'You are watching a playlist video' })
    );
    card.appendChild(
      el('div', {
        className: 'muted',
        text: 'Open the full playlist page to snapshot all videos in this playlist.'
      })
    );
    card.appendChild(
      el('div', { className: 'btn-row', style: 'margin-top:10px' }, [
        el('button', {
          type: 'button',
          className: 'btn-primary',
          text: 'Open Full Playlist Page →',
          onClick: async () => {
            await chrome.tabs.update(tab.id, {
              url: `https://www.youtube.com/playlist?list=${encodeURIComponent(ctx.listId)}`
            });
            window.close();
          }
        })
      ])
    );
    return;
  }

  if (!ctx.isPlaylistPage) {
    card.appendChild(
      el('div', {
        className: 'muted',
        text: 'Navigate to a YouTube playlist page (youtube.com/playlist?list=...) to take a snapshot.'
      })
    );
    card.appendChild(
      el('div', { className: 'quick-links' }, [
        el('button', {
          type: 'button',
          className: 'btn-secondary',
          text: 'Watch Later',
          onClick: () => chrome.tabs.update(tab.id, { url: 'https://www.youtube.com/playlist?list=WL' })
        }),
        el('button', {
          type: 'button',
          className: 'btn-secondary',
          text: 'Liked Videos',
          onClick: () => chrome.tabs.update(tab.id, { url: 'https://www.youtube.com/playlist?list=LL' })
        })
      ])
    );
    return;
  }

  const tracked = db.playlists?.[ctx.listId];
  const lastSnap = tracked?.snapshots?.length
    ? tracked.snapshots[tracked.snapshots.length - 1]
    : null;
  const activeAlerts = tracked
    ? Object.values(tracked.alerts || {}).filter((a) => !a.resolved).length
    : 0;

  card.appendChild(el('div', { className: 'playlist-name', text: ctx.pageTitle || tracked?.title || 'Playlist' }));

  const metaItems = [];
  if (lastSnap) {
    metaItems.push(`${tracked.snapshots.length} snapshot(s)`);
    metaItems.push(`Last: ${formatRelativeDate(lastSnap.takenAt)} (${lastSnap.videoCount} videos)`);
  } else {
    metaItems.push('Not snapshotted yet');
    if (ctx.expectedTotal) metaItems.push(`~${ctx.expectedTotal} videos`);
  }
  if (ctx.hiddenCount > 0) {
    metaItems.push(`${ctx.hiddenCount} hidden by YouTube`);
  }
  card.appendChild(el('div', { className: 'meta-row', text: metaItems.join(' • ') }));

  const snapBtn = el('button', {
    type: 'button',
    className: 'btn-primary',
    text: tracked ? '📸 Snapshot & Compare' : '📸 Take First Snapshot'
  });

  const cancelBtn = el('button', {
    type: 'button',
    className: 'btn-secondary hidden',
    text: 'Cancel',
    onClick: () => {
      if (activeTabId != null) {
        chrome.tabs.sendMessage(activeTabId, { type: 'YTPS_CANCEL_SCAN' }).catch(() => {});
      }
    }
  });

  progressNode = el('div', { className: 'progress-text hidden' });

  async function runScan(forceSave = false) {
    snapBtn.disabled = true;
    snapBtn.textContent = 'Scanning playlist...';
    cancelBtn.classList.remove('hidden');
    progressNode.classList.remove('hidden');
    progressNode.textContent = 'Auto-scrolling playlist (keep tab open)...';

    try {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: 'YTPS_START_SCAN',
        forceSave
      });
      if (!res?.ok) {
        if (res?.needsConfirm) {
          progressNode.classList.add('hidden');
          const resultCard = document.getElementById('result-card');
          resultCard.innerHTML = '';
          resultCard.classList.remove('hidden', 'card-ok');
          resultCard.classList.add('card-warn');
          resultCard.appendChild(
            el('div', { className: 'playlist-name', text: 'Check snapshot before saving' })
          );
          resultCard.appendChild(el('div', { className: 'muted', text: res.error }));
          resultCard.appendChild(
            el('div', { className: 'btn-row', style: 'margin-top:10px' }, [
              el('button', {
                type: 'button',
                className: 'btn-primary',
                text: 'Retry',
                onClick: () => runScan(false)
              }),
              el('button', {
                type: 'button',
                className: 'btn-secondary',
                text: 'Save anyway',
                onClick: () => runScan(true)
              })
            ])
          );
        } else {
          progressNode.textContent = res?.error || 'Snapshot failed.';
        }
      } else {
        progressNode.classList.add('hidden');
        const [freshDb, freshSettings] = await Promise.all([
          chrome.runtime.sendMessage({ type: 'YTPS_GET_DB' }),
          chrome.runtime.sendMessage({ type: 'YTPS_GET_SETTINGS' })
        ]);
        if (freshSettings?.ok && freshSettings.settings) {
          currentSettings = freshSettings.settings;
          updateHeaderSheetsButton();
          renderSetupCard();
        }
        renderResult(res.summary);
        if (freshDb?.ok) {
          renderTrackedPlaylists(freshDb.db);
        }
      }
    } catch (err) {
      progressNode.textContent = `Could not scan tab: ${err?.message || err}`;
    } finally {
      snapBtn.disabled = false;
      snapBtn.textContent = '📸 Snapshot & Compare';
      cancelBtn.classList.add('hidden');
    }
  }

  snapBtn.addEventListener('click', () => runScan(false));

  const row = el('div', { className: 'btn-row' }, [snapBtn, cancelBtn]);
  if (activeAlerts > 0) {
    row.appendChild(
      el('button', {
        type: 'button',
        className: 'btn-secondary',
        text: `${activeAlerts} Missing`,
        onClick: () => openDashboard(`playlist=${encodeURIComponent(ctx.listId)}`)
      })
    );
  }

  card.appendChild(row);
  card.appendChild(progressNode);
}

function renderTrackedPlaylists(db) {
  const container = document.getElementById('playlists-list');
  const countPill = document.getElementById('playlist-count');
  container.innerHTML = '';

  const playlists = Object.values(db.playlists || {}).sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );
  countPill.textContent = String(playlists.length);

  if (playlists.length === 0) {
    container.appendChild(
      el('div', {
        className: 'card muted',
        text: 'No playlists tracked yet. Open any YouTube playlist and click "Take First Snapshot".'
      })
    );
    return;
  }

  for (const pl of playlists) {
    const activeAlerts = Object.values(pl.alerts || {}).filter((a) => !a.resolved).length;
    const lastSnap = pl.snapshots?.length ? pl.snapshots[pl.snapshots.length - 1] : null;
    const meta = `${lastSnap ? `${lastSnap.videoCount} videos` : '0 videos'} • ${
      pl.snapshots?.length || 0
    } snap(s) • ${formatRelativeDate(lastSnap?.takenAt || pl.updatedAt)}`;

    const badge =
      activeAlerts > 0
        ? el('span', { className: 'badge-danger', text: `${activeAlerts} missing` })
        : el('span', { className: 'badge-ok', text: 'Intact' });

    const btn = el(
      'button',
      {
        type: 'button',
        className: 'playlist-item',
        onClick: () => openDashboard(`playlist=${encodeURIComponent(pl.id)}`)
      },
      [
        el('div', { className: 'playlist-item-info' }, [
          el('div', { className: 'playlist-item-title', text: pl.title || pl.id }),
          el('div', { className: 'playlist-item-meta', text: meta })
        ]),
        badge
      ]
    );

    container.appendChild(btn);
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'YTPS_SCAN_PROGRESS' && progressNode) {
    progressNode.classList.remove('hidden');
    if (msg.phase === 'saving') {
      progressNode.textContent = `Saving ${msg.loaded} videos & comparing...`;
    } else if (msg.expectedTotal && msg.expectedTotal > msg.loaded) {
      progressNode.textContent = `Loading videos: ${msg.loaded} / ~${msg.expectedTotal}...`;
    } else {
      progressNode.textContent = `Loading videos: ${msg.loaded}...`;
    }
  }
});

async function init() {
  const [tab, dbRes, settingsRes] = await Promise.all([
    getActiveTab(),
    chrome.runtime.sendMessage({ type: 'YTPS_GET_DB' }),
    chrome.runtime.sendMessage({ type: 'YTPS_GET_SETTINGS' })
  ]);

  activeTabId = tab?.id ?? null;
  const db = dbRes?.ok ? dbRes.db : { playlists: {}, videoVault: {} };
  if (settingsRes?.ok && settingsRes.settings) {
    currentSettings = settingsRes.settings;
  }

  updateHeaderSheetsButton();
  renderSetupCard();

  document.getElementById('open-dashboard-btn').addEventListener('click', () => {
    openDashboard('');
  });

  document.getElementById('open-sheets-btn').addEventListener('click', () => {
    if (currentSettings.spreadsheetUrl) {
      chrome.tabs.create({ url: currentSettings.spreadsheetUrl });
      window.close();
    } else {
      openDashboard('tab=sheets');
    }
  });

  await renderContextCard(tab, db);
  renderTrackedPlaylists(db);
}

init();
