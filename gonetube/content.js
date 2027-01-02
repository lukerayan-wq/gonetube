(() => {
  if (window.__ytpsInjected) return;
  window.__ytpsInjected = true;

  let isScanning = false;
  let cancelRequested = false;
  let lastUrl = location.href;
  let floatingRoot = null;

  const DURATION_RE = /^(\d{1,2}:)?\d{1,2}:\d{2}$/;
  const NON_CHANNEL_META_RE = /(\bviews?\b|\bago\b|^\d[\d.,]*[KMBkmb]?$)/i;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getPlaylistContext() {
    const url = new URL(location.href);
    const listId = url.searchParams.get('list');
    const isPlaylistPage = url.pathname === '/playlist' && Boolean(listId);
    const isWatchWithList = url.pathname === '/watch' && Boolean(listId);
    return {
      url: location.href,
      listId,
      isPlaylistPage,
      isWatchWithList
    };
  }

  function isElementVisible(el) {
    if (!el) return false;
    if (el.hasAttribute && el.hasAttribute('hidden')) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  }

  /**
   * Finds the currently visible YouTube playlist browse element.
   * YouTube keeps inactive SPA browse elements in the DOM with `hidden` or zero dimensions.
   */
  function getActivePlaylistContainer() {
    const candidates = Array.from(
      document.querySelectorAll('ytd-browse[page-subtype="playlist"], ytd-browse')
    );
    for (const el of candidates) {
      if (el.getAttribute('page-subtype') === 'playlist' && isElementVisible(el)) {
        return el;
      }
    }
    for (const el of candidates) {
      if (isElementVisible(el) && el.querySelector('ytd-playlist-video-list-renderer, yt-lockup-view-model, ytd-playlist-video-renderer')) {
        return el;
      }
    }
    return candidates[0] || document;
  }

  function extractPlaylistTitle(container) {
    const selectors = [
      'yt-dynamic-sizing-formatted-string.ytd-playlist-header-renderer #text',
      'ytd-playlist-header-renderer h1 yt-formatted-string',
      'yt-page-header-view-model h1 span',
      'yt-page-header-view-model h1',
      '#header yt-formatted-string.title'
    ];
    for (const sel of selectors) {
      const el = container.querySelector(sel);
      const text = el?.textContent?.trim();
      if (text) return text;
    }
    const docTitle = document.title.replace(/\s*-\s*YouTube$/i, '').trim();
    return docTitle || 'Untitled Playlist';
  }

  function extractExpectedTotalCount(container) {
    const statSelectors = [
      '.metadata-stats yt-formatted-string',
      'yt-content-metadata-view-model span',
      'yt-page-header-view-model span',
      'ytd-playlist-header-renderer .byline-item',
      '.yt-content-metadata-view-model-wiz__metadata-text'
    ];
    for (const sel of statSelectors) {
      const nodes = container.querySelectorAll(sel);
      for (const node of nodes) {
        const text = node.textContent?.trim() || '';
        if (/^no\s+videos?$/i.test(text)) return 0;
        const match = text.match(/([\d,]+)\s+video/i);
        if (match) {
          const parsed = parseInt(match[1].replace(/,/g, ''), 10);
          if (Number.isFinite(parsed) && parsed >= 0) return parsed;
        }
      }
    }
    return null;
  }

  function extractHiddenUnavailableInfo(container) {
    const alertSelectors = [
      'ytd-alert-with-button-renderer',
      'ytd-message-renderer',
      '#alerts yt-formatted-string',
      'ytd-playlist-video-list-renderer #message',
      'yt-alert-renderer'
    ];
    for (const sel of alertSelectors) {
      const nodes = container.querySelectorAll(sel);
      for (const node of nodes) {
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        const match = text.match(/(\d[\d,]*)\s+unavailable\s+videos?\s+(?:are|is)\s+hidden/i);
        if (match) {
          const parsed = parseInt(match[1].replace(/,/g, ''), 10);
          if (Number.isFinite(parsed)) {
            return { count: parsed, exact: true, hasBanner: true };
          }
        }
        if (/unavailable\s+video.*hidden/i.test(text)) {
          return { count: 1, exact: false, hasBanner: true };
        }
      }
    }
    return { count: 0, exact: true, hasBanner: false };
  }

  function extractHiddenUnavailableCount(container) {
    return extractHiddenUnavailableInfo(container).count;
  }

  function parseVideoLink(href) {
    if (!href) return null;
    try {
      const parsed = new URL(href, location.origin);
      let videoId = parsed.searchParams.get('v') || '';
      if (!videoId && parsed.pathname.startsWith('/shorts/')) {
        videoId = parsed.pathname.split('/')[2] || '';
      }
      if (!videoId) return null;
      const listParam = parsed.searchParams.get('list') || '';
      const indexParam = parseInt(parsed.searchParams.get('index') || '', 10);
      return {
        videoId,
        listParam,
        indexParam: Number.isFinite(indexParam) ? indexParam : null
      };
    } catch {
      const match = href.match(/[?&]v=([^&]+)/);
      return match ? { videoId: match[1], listParam: '', indexParam: null } : null;
    }
  }

  /**
   * Returns all playlist video row elements for BOTH classic (`ytd-playlist-video-renderer`)
   * and 2026 View Model (`yt-lockup-view-model`) YouTube layouts, excluding suggestion shelves
   * and header hero cards.
   */
  function getVideoRenderers(container, listId) {
    const scope =
      container.querySelector('ytd-playlist-video-list-renderer') ||
      container.querySelector('ytd-section-list-renderer') ||
      container;

    // 1. Classic YouTube playlist rows (B1: also filter by list= when present)
    const classic = Array.from(scope.querySelectorAll('ytd-playlist-video-renderer')).filter(
      (el) => {
        if (el.closest('ytd-shelf-renderer, ytd-reel-shelf-renderer')) return false;
        if (!listId) return true;
        const links = Array.from(el.querySelectorAll('a[href*="watch?v="], a[href*="/shorts/"]'));
        const parsed = links.map((a) => parseVideoLink(a.getAttribute('href'))).filter(Boolean);
        const hasList = parsed.some((p) => Boolean(p.listParam));
        return !hasList || parsed.some((p) => p.listParam === listId);
      }
    );
    if (classic.length > 0) {
      return classic;
    }

    // 2. Newer 2025/2026 YouTube View Model playlist rows (yt-lockup-view-model)
    const lockups = Array.from(scope.querySelectorAll('yt-lockup-view-model')).filter((el) => {
      // Ignore header cards, sidebar/miniplayer, or horizontal suggestion shelves
      if (
        el.closest(
          'yt-page-header-view-model, ytd-playlist-header-renderer, ytd-shelf-renderer, ytd-reel-shelf-renderer, ytd-miniplayer, ytd-guide-renderer'
        )
      ) {
        return false;
      }
      const links = Array.from(el.querySelectorAll('a[href*="watch?v="], a[href*="/shorts/"]'));
      if (links.length === 0) return false;

      // If links carry a list= parameter, only accept rows belonging to THIS playlist
      const parsedLinks = links.map((a) => parseVideoLink(a.getAttribute('href'))).filter(Boolean);
      if (parsedLinks.length === 0) return false;
      const hasListParam = parsedLinks.some((p) => Boolean(p.listParam));
      if (listId && hasListParam) {
        return parsedLinks.some((p) => p.listParam === listId);
      }
      return true;
    });

    if (lockups.length > 0) {
      return lockups;
    }

    // 3. Universal fallback: scan any container element holding a watch?v=...&list=<listId> link
    if (listId) {
      const seen = new Set();
      const fallbackRows = [];
      const matchingAnchors = Array.from(scope.querySelectorAll('a[href*="watch?v="]')).filter((a) => {
        if (a.closest('yt-page-header-view-model, ytd-playlist-header-renderer')) return false;
        const p = parseVideoLink(a.getAttribute('href'));
        return p && p.listParam === listId;
      });
      for (const a of matchingAnchors) {
        const card =
          a.closest(
            'ytd-playlist-video-renderer, yt-lockup-view-model, ytd-rich-item-renderer, ytd-video-renderer, ytd-item-section-renderer > #contents > *'
          ) || a.parentElement;
        if (card && !seen.has(card)) {
          seen.add(card);
          fallbackRows.push(card);
        }
      }
      return fallbackRows;
    }

    return [];
  }

  function getActiveContinuation(container) {
    const scope =
      container.querySelector('ytd-playlist-video-list-renderer') ||
      container.querySelector('ytd-section-list-renderer') ||
      container;
    const items = Array.from(scope.querySelectorAll('ytd-continuation-item-renderer'));
    for (let i = items.length - 1; i >= 0; i--) {
      const el = items[i];
      const rect = el.getBoundingClientRect();
      const hasSpinner = Boolean(el.querySelector('tp-yt-paper-spinner[active], .yt-spinner'));
      if (rect.height > 2 || hasSpinner) {
        return el;
      }
    }
    return null;
  }

  function extractTitleFromRenderer(renderer, listId) {
    const titleSelectors = [
      'a#video-title',
      'a.yt-lockup-metadata-view-model__title',
      'a.yt-lockup-metadata-view-model-wiz__title',
      'h3 a[href*="watch?v="]',
      'h3 a[href*="/shorts/"]',
      'h3 span.yt-core-attributed-string',
      'h3'
    ];
    for (const sel of titleSelectors) {
      const el = renderer.querySelector(sel);
      if (!el) continue;
      const candidate = (el.getAttribute('title') || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (candidate) {
        return candidate;
      }
    }

    // Fallback: longest non-duration text among watch links in this row
    const links = Array.from(renderer.querySelectorAll('a[href*="watch?v="], a[href*="/shorts/"]'));
    let best = '';
    for (const a of links) {
      const parsed = parseVideoLink(a.getAttribute('href'));
      if (listId && parsed?.listParam && parsed.listParam !== listId) continue;
      const txt = (a.getAttribute('title') || a.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt && !DURATION_RE.test(txt) && txt.length > best.length) {
        best = txt;
      }
    }
    return best;
  }

  function extractChannelFromRenderer(renderer) {
    const directSelectors = [
      'ytd-channel-name a',
      '#channel-name a',
      '#byline-container a',
      'ytd-channel-name #text',
      'a[href^="/@"]',
      'a[href^="/channel/"]',
      'a[href^="/c/"]',
      'a[href^="/user/"]'
    ];
    for (const sel of directSelectors) {
      const el = renderer.querySelector(sel);
      const text = (el?.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) return text;
    }

    // Newer 2026 yt-lockup-view-model metadata rows (first row is channel name, second is views/age)
    const metaRows = renderer.querySelectorAll(
      'yt-content-metadata-view-model .yt-content-metadata-view-model__metadata-row, yt-content-metadata-view-model .yt-content-metadata-view-model-wiz__metadata-row'
    );
    for (const row of metaRows) {
      const text = (row.textContent || '').replace(/\s+/g, ' ').trim();
      if (text && !NON_CHANNEL_META_RE.test(text)) {
        return text;
      }
    }

    const metaSpans = renderer.querySelectorAll(
      'yt-content-metadata-view-model span.yt-core-attributed-string'
    );
    for (const span of metaSpans) {
      const text = (span.textContent || '').replace(/\s+/g, ' ').trim();
      if (text && text !== '•' && !NON_CHANNEL_META_RE.test(text)) {
        return text;
      }
    }

    return '';
  }

  function parseAriaDuration(label) {
    if (!label) return '';
    const h = label.match(/(\d+)\s+hours?/i);
    const m = label.match(/(\d+)\s+minutes?/i);
    const s = label.match(/(\d+)\s+seconds?/i);
    if (!h && !m && !s) return '';
    const hours = h ? parseInt(h[1], 10) : 0;
    const mins = m ? parseInt(m[1], 10) : 0;
    const secs = s ? parseInt(s[1], 10) : 0;
    const pad = (n) => String(n).padStart(2, '0');
    if (hours > 0) return `${hours}:${pad(mins)}:${pad(secs)}`;
    return `${mins}:${pad(secs)}`;
  }

  function extractDurationFromRenderer(renderer) {
    const selectors = [
      'yt-thumbnail-overlay-badge-view-model .yt-badge-shape__text',
      'yt-thumbnail-badge-view-model .yt-badge-shape__text',
      'yt-badge-view-model .yt-badge-shape__text',
      'badge-shape .yt-badge-shape__text',
      'badge-shape .badge-shape-wiz__text',
      '.yt-badge-shape__text',
      '.badge-shape-wiz__text',
      'ytd-thumbnail-overlay-time-status-renderer #text',
      'span.ytd-thumbnail-overlay-time-status-renderer'
    ];
    for (const sel of selectors) {
      const nodes = renderer.querySelectorAll(sel);
      for (const el of nodes) {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (DURATION_RE.test(text) || /^LIVE$/i.test(text) || /^SHORTS$/i.test(text)) {
          return text;
        }
      }
    }

    // Fallback 1: scan all leaf text nodes inside thumbnail containers for mm:ss / h:mm:ss
    const thumbScopes = renderer.querySelectorAll(
      'yt-thumbnail-view-model, ytd-thumbnail, a#thumbnail, yt-thumbnail-overlay-badge-view-model, badge-shape'
    );
    for (const scope of thumbScopes) {
      const leafNodes = scope.querySelectorAll('span, div, p');
      for (const node of leafNodes) {
        if (node.children.length > 0) continue;
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (DURATION_RE.test(text) || /^LIVE$/i.test(text)) {
          return text;
        }
      }
      const rawText = (scope.textContent || '').replace(/\s+/g, ' ').trim();
      const match = rawText.match(/\b(\d{1,2}:\d{2}(?::\d{2})?)\b/);
      if (match) return match[1];
    }

    // Fallback 2: check aria-label attributes (e.g. "1 minute, 56 seconds")
    const labeled = renderer.querySelectorAll('[aria-label]');
    for (const el of labeled) {
      const parsed = parseAriaDuration(el.getAttribute('aria-label'));
      if (parsed) return parsed;
    }

    return '';
  }

  function extractVideoFromRenderer(renderer, fallbackIndex, listId) {
    const links = Array.from(renderer.querySelectorAll('a[href*="watch?v="], a[href*="/shorts/"]'));
    let chosen = null;
    for (const a of links) {
      const parsed = parseVideoLink(a.getAttribute('href'));
      if (!parsed) continue;
      if (!chosen) chosen = parsed;
      if (listId && parsed.listParam === listId) {
        chosen = parsed;
        break;
      }
    }

    if (!chosen || !chosen.videoId) return null;

    const rawTitle = extractTitleFromRenderer(renderer, listId);
    const channel = extractChannelFromRenderer(renderer);
    const duration = extractDurationFromRenderer(renderer);

    const indexEl = renderer.querySelector('#index');
    const parsedDomIndex = parseInt((indexEl?.textContent || '').trim(), 10);
    const position = Number.isFinite(parsedDomIndex)
      ? parsedDomIndex
      : Number.isFinite(chosen.indexParam)
        ? chosen.indexParam
        : fallbackIndex;

    return {
      id: chosen.videoId,
      title: rawTitle,
      channel,
      duration,
      position
    };
  }

  function broadcastProgress(loaded, expectedTotal, phase) {
    updateFloatingStatus(loaded, expectedTotal, phase);
    chrome.runtime
      .sendMessage({
        type: 'YTPS_SCAN_PROGRESS',
        loaded,
        expectedTotal,
        phase
      })
      .catch(() => {});
  }

  /**
   * Auto-scrolls through the entire playlist so YouTube loads every video item,
   * extracts all metadata, and saves the snapshot via background.js.
   */
  async function scanCurrentPlaylist(options = {}) {
    if (isScanning) {
      return { ok: false, error: 'A snapshot scan is already running on this tab.' };
    }

    const forceSave = Boolean(options?.forceSave);
    const ctx = getPlaylistContext();
    if (!ctx.isPlaylistPage || !ctx.listId) {
      return {
        ok: false,
        error: 'Please open a YouTube playlist page (youtube.com/playlist?list=...) to take a snapshot.'
      };
    }

    const startingListId = ctx.listId;
    isScanning = true;
    cancelRequested = false;
    const originalScrollY = window.scrollY;

    try {
      const container = getActivePlaylistContainer();
      // Wait briefly if YouTube is still hydrating the initial list
      for (let tries = 0; tries < 10; tries++) {
        if (getPlaylistContext().listId !== startingListId) {
          resetFloatingPill();
          return { ok: false, cancelled: true, error: 'Playlist changed during scan. Nothing was saved.' };
        }
        if (getVideoRenderers(container, startingListId).length > 0) break;
        await sleep(300);
      }

      const expectedTotal = extractExpectedTotalCount(container);
      const hiddenInfoEarly = extractHiddenUnavailableInfo(container);
      const expectedPlayable =
        expectedTotal != null && hiddenInfoEarly.exact
          ? Math.max(0, expectedTotal - hiddenInfoEarly.count)
          : null;

      let prevCount = getVideoRenderers(container, startingListId).length;
      let stagnantMs = 0;
      let lastNudgeAt = 0;
      let endedByTimeout = false;
      const POLL_MS = 250;

      broadcastProgress(prevCount, expectedTotal, 'scrolling');

      while (!cancelRequested) {
        // B1: abort immediately if user navigated to another playlist mid-scan
        if (getPlaylistContext().listId !== startingListId) {
          resetFloatingPill();
          return {
            ok: false,
            cancelled: true,
            error: 'Playlist changed during scan. Nothing was saved.'
          };
        }

        const continuation = getActiveContinuation(container);
        const stillExpectingMore =
          expectedPlayable != null && prevCount < expectedPlayable;

        if (!continuation && !stillExpectingMore) {
          // Wait one beat to be sure YouTube didn't just swap continuation nodes
          await sleep(600);
          if (getPlaylistContext().listId !== startingListId) {
            resetFloatingPill();
            return { ok: false, cancelled: true, error: 'Playlist changed during scan. Nothing was saved.' };
          }
          const recheck = getActiveContinuation(container);
          const countAfter = getVideoRenderers(container, startingListId).length;
          if (!recheck && countAfter === prevCount) {
            break;
          }
          prevCount = countAfter;
          stagnantMs = 0;
          broadcastProgress(prevCount, expectedTotal, 'scrolling');
          continue;
        }

        // Trigger lazy-load; scroll continuation fully out of viewport then back so YouTube's IntersectionObserver re-fires
        if (stagnantMs > 0 && stagnantMs - lastNudgeAt >= 2000) {
          lastNudgeAt = stagnantMs;
          const nudgeY =
            stagnantMs >= 5000
              ? 0
              : Math.max(0, document.documentElement.scrollHeight - Math.max(window.innerHeight * 2, 1800));
          window.scrollTo({ top: nudgeY, behavior: 'instant' });
          window.dispatchEvent(new Event('scroll'));
          await sleep(280);
        }

        if (continuation) {
          try {
            continuation.scrollIntoView({ behavior: 'instant', block: 'end' });
          } catch {
            // fallback below
          }
        }
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
        window.dispatchEvent(new Event('scroll'));

        await sleep(POLL_MS);

        const currentCount = getVideoRenderers(container, startingListId).length;
        if (currentCount > prevCount) {
          prevCount = currentCount;
          stagnantMs = 0;
          lastNudgeAt = 0;
          broadcastProgress(currentCount, expectedTotal, 'scrolling');
        } else if (document.hidden) {
          // Chrome throttles background tabs; pause timeout until user returns to this tab
          broadcastProgress(currentCount, expectedTotal, 'paused_bg');
        } else {
          stagnantMs += POLL_MS;
          const spinner = continuation?.querySelector('tp-yt-paper-spinner[active], .yt-spinner');
          const baseLimit =
            stillExpectingMore || prevCount % 100 === 0 || Boolean(continuation) ? 16000 : 4500;
          const limit = spinner ? baseLimit + 3000 : baseLimit;
          if (stagnantMs >= limit) {
            endedByTimeout = true;
            break;
          }
        }
      }

      if (cancelRequested) {
        window.scrollTo({ top: originalScrollY, behavior: 'instant' });
        resetFloatingPill();
        return { ok: false, cancelled: true, error: 'Snapshot cancelled.' };
      }

      // B1: verify playlist ID one last time before reading & saving
      if (getPlaylistContext().listId !== startingListId) {
        resetFloatingPill();
        return {
          ok: false,
          cancelled: true,
          error: 'Playlist changed during scan. Nothing was saved.'
        };
      }

      const continuationStillPresent = Boolean(getActiveContinuation(container));

      broadcastProgress(prevCount, expectedTotal, 'saving');

      const renderers = getVideoRenderers(container, startingListId);
      const items = [];
      for (let i = 0; i < renderers.length; i++) {
        const parsed = extractVideoFromRenderer(renderers[i], i + 1, startingListId);
        if (parsed) items.push(parsed);
      }

      window.scrollTo({ top: originalScrollY, behavior: 'smooth' });

      if (items.length === 0 && (expectedTotal == null || expectedTotal > 0)) {
        resetFloatingPill();
        return {
          ok: false,
          needsRefresh: true,
          error:
            'Found 0 videos on this page. Refresh this YouTube tab, wait for videos to appear, and try again.'
        };
      }

      const hiddenInfoNow = extractHiddenUnavailableInfo(container);
      const isUnnumberedHiddenBanner = hiddenInfoNow.hasBanner && !hiddenInfoNow.exact;
      const hiddenCountNow =
        isUnnumberedHiddenBanner && expectedTotal != null && expectedTotal > items.length
          ? expectedTotal - items.length
          : hiddenInfoNow.count;
      const expectedPlayableNow =
        expectedTotal != null && hiddenInfoNow.exact
          ? Math.max(0, expectedTotal - hiddenInfoNow.count)
          : null;

      // B1: refuse incomplete scan if loop timed out while YouTube's continuation loader was still active
      if (!forceSave && endedByTimeout && continuationStillPresent) {
        resetFloatingPill();
        return {
          ok: false,
          error: `YouTube paused loading at ${items.length}${
            expectedPlayableNow != null ? ` of ~${expectedPlayableNow}` : ''
          } videos. Keep this tab open and click Snapshot again.`
        };
      }

      // B1: if no continuation loader remains, but loaded count < expected playable count (with no unnumbered hidden banner), ask user to confirm
      if (!forceSave && expectedPlayableNow != null && items.length < expectedPlayableNow) {
        resetFloatingPill();
        return {
          ok: false,
          needsConfirm: true,
          confirmReason: 'count_below_expected',
          loadedCount: items.length,
          expectedCount: expectedPlayableNow,
          error: `Loaded ${items.length} of ${expectedPlayableNow} expected videos (some unavailable videos may be hidden with no banner). Click Save anyway if the playlist reached the bottom.`
        };
      }

      // Unnumbered hidden-videos banner: if >5 videos AND >5% of expectedTotal are missing, ask user to confirm
      if (!forceSave && isUnnumberedHiddenBanner && expectedTotal != null && expectedTotal > 0) {
        const missingFromTotal = expectedTotal - items.length;
        if (missingFromTotal > 5 && missingFromTotal / expectedTotal > 0.05) {
          resetFloatingPill();
          return {
            ok: false,
            needsConfirm: true,
            confirmReason: 'unnumbered_hidden_gap',
            loadedCount: items.length,
            expectedCount: expectedTotal,
            error: `Loaded ${items.length} of ${expectedTotal} videos (${missingFromTotal} missing). YouTube's banner does not show how many videos are hidden. Retry or click Save anyway if the playlist reached the bottom.`
          };
        }
      }

      const payload = {
        playlistId: startingListId,
        title: extractPlaylistTitle(container),
        url: `https://www.youtube.com/playlist?list=${encodeURIComponent(startingListId)}`,
        hiddenCount: hiddenCountNow,
        expectedTotal,
        forceSave,
        items
      };

      const response = await chrome.runtime.sendMessage({
        type: 'YTPS_SAVE_SNAPSHOT',
        payload
      });

      if (!response?.ok) {
        if (response?.needsConfirm) {
          resetFloatingPill();
          return response;
        }
        throw new Error(response?.error || 'Failed to save snapshot.');
      }

      showResultToast(response.summary);
      refreshFloatingPillBadge();
      return { ok: true, summary: response.summary };
    } catch (err) {
      resetFloatingPill();
      const rawMsg = err?.message || String(err);
      if (/Extension context invalidated/i.test(rawMsg)) {
        return {
          ok: false,
          needsRefresh: true,
          error: 'GoneTube updated. Refresh this YouTube tab, then click Snapshot again.'
        };
      }
      return { ok: false, error: rawMsg };
    } finally {
      isScanning = false;
      cancelRequested = false;
    }
  }

  /* ==================== Floating In-Page Widget ==================== */

  function removeFloatingWidget() {
    if (floatingRoot) {
      floatingRoot.remove();
      floatingRoot = null;
    }
  }

  function ensureFloatingWidget() {
    const ctx = getPlaylistContext();
    if (!ctx.isPlaylistPage) {
      removeFloatingWidget();
      return;
    }

    if (floatingRoot && document.body.contains(floatingRoot)) {
      refreshFloatingPillBadge();
      return;
    }

    floatingRoot = document.createElement('div');
    floatingRoot.id = 'ytps-floating-root';
    floatingRoot.innerHTML = `
      <div id="ytps-toast" class="ytps-toast ytps-hidden" role="status"></div>
      <div id="ytps-scan-tip" class="ytps-scan-tip ytps-hidden" role="status" aria-live="polite">
        <div class="ytps-scan-tip-head">
          <span class="ytps-spinner" aria-hidden="true"></span>
          <span id="ytps-scan-tip-title">Scanning playlist...</span>
        </div>
        <div class="ytps-progress-track">
          <div id="ytps-progress-fill" class="ytps-progress-fill"></div>
        </div>
        <div id="ytps-scan-tip-note" class="ytps-scan-tip-note">
          Keep this tab open. Large playlists (300+ videos) load in batches of 100 and may pause briefly while YouTube catches up.
        </div>
      </div>
      <div id="ytps-pill" class="ytps-pill">
        <button id="ytps-snap-btn" class="ytps-btn-primary" type="button" title="Scroll & snapshot this entire playlist">
          <span id="ytps-snap-icon" class="ytps-icon">📸</span>
          <span id="ytps-snap-spinner" class="ytps-spinner ytps-hidden" aria-hidden="true"></span>
          <span id="ytps-snap-label">Snapshot Playlist</span>
        </button>
        <button id="ytps-cancel-btn" class="ytps-btn-cancel ytps-hidden" type="button" title="Cancel scan">✕</button>
        <button id="ytps-dash-btn" class="ytps-btn-secondary" type="button" title="Open Snapshot Dashboard">
          <span>Missing</span>
          <span id="ytps-alert-badge" class="ytps-badge ytps-hidden">0</span>
        </button>
      </div>
    `;
    document.body.appendChild(floatingRoot);

    floatingRoot.querySelector('#ytps-snap-btn').addEventListener('click', () => {
      if (!isScanning) {
        scanCurrentPlaylist().then((res) => {
          if (res && !res.ok && !res.cancelled) {
            if (res.needsConfirm) {
              showConfirmToast(res.error);
            } else if (res.error) {
              showErrorToast(res.error, Boolean(res.needsRefresh));
            }
          }
        });
      }
    });

    floatingRoot.querySelector('#ytps-cancel-btn').addEventListener('click', () => {
      cancelRequested = true;
    });

    floatingRoot.querySelector('#ytps-dash-btn').addEventListener('click', () => {
      try {
        const { listId } = getPlaylistContext();
        chrome.runtime.sendMessage({
          type: 'YTPS_OPEN_DASHBOARD',
          hash: listId ? `playlist=${encodeURIComponent(listId)}` : ''
        });
      } catch {
        showErrorToast('GoneTube updated. Refresh this YouTube tab, then try again.', true);
      }
    });

    refreshFloatingPillBadge();
  }

  function updateFloatingStatus(loaded, expectedTotal, phase) {
    if (!floatingRoot) return;
    const label = floatingRoot.querySelector('#ytps-snap-label');
    const cancelBtn = floatingRoot.querySelector('#ytps-cancel-btn');
    const snapBtn = floatingRoot.querySelector('#ytps-snap-btn');
    const icon = floatingRoot.querySelector('#ytps-snap-icon');
    const spinner = floatingRoot.querySelector('#ytps-snap-spinner');
    const tip = floatingRoot.querySelector('#ytps-scan-tip');
    const tipTitle = floatingRoot.querySelector('#ytps-scan-tip-title');
    const tipNote = floatingRoot.querySelector('#ytps-scan-tip-note');
    const progressFill = floatingRoot.querySelector('#ytps-progress-fill');
    const toast = floatingRoot.querySelector('#ytps-toast');
    if (!label) return;

    snapBtn.disabled = true;
    cancelBtn.classList.remove('ytps-hidden');
    if (icon) icon.classList.add('ytps-hidden');
    if (spinner) spinner.classList.remove('ytps-hidden');
    if (toast) toast.classList.add('ytps-hidden');
    if (tip) tip.classList.remove('ytps-hidden');

    let pct = 15;
    if (phase === 'saving') {
      pct = 100;
      label.textContent = `Saving ${loaded}...`;
      if (tipTitle) tipTitle.textContent = `Saving ${loaded} videos...`;
      if (tipNote) tipNote.textContent = 'Comparing titles and updating your snapshot.';
    } else if (phase === 'paused_bg') {
      pct = expectedTotal && expectedTotal > 0 ? Math.min(95, Math.round((loaded / expectedTotal) * 100)) : 50;
      label.textContent = `Paused (${loaded})`;
      if (tipTitle) tipTitle.textContent = `Paused at ${loaded} videos`;
      if (tipNote) tipNote.textContent = 'Return to this tab to continue scanning. Chrome pauses scrolling in background tabs.';
    } else if (expectedTotal && expectedTotal > 0) {
      pct = Math.max(8, Math.min(96, Math.round((loaded / expectedTotal) * 100)));
      label.textContent = `Scanning ${loaded}/${expectedTotal}`;
      if (tipTitle) tipTitle.textContent = `Scanning ${loaded} of ${expectedTotal} videos...`;
      if (tipNote) tipNote.textContent = 'Keep this tab open. Large playlists (300+ videos) load in batches of 100 and may pause briefly while YouTube catches up.';
    } else {
      pct = Math.min(90, 15 + Math.round((loaded % 300) / 4));
      label.textContent = `Scanning ${loaded}...`;
      if (tipTitle) tipTitle.textContent = `Scanning ${loaded} videos...`;
      if (tipNote) tipNote.textContent = 'Keep this tab open. Large playlists (300+ videos) load in batches of 100 and may pause briefly while YouTube catches up.';
    }

    if (progressFill) progressFill.style.width = `${pct}%`;
  }

  function resetFloatingPill() {
    if (!floatingRoot) return;
    const label = floatingRoot.querySelector('#ytps-snap-label');
    const cancelBtn = floatingRoot.querySelector('#ytps-cancel-btn');
    const snapBtn = floatingRoot.querySelector('#ytps-snap-btn');
    const icon = floatingRoot.querySelector('#ytps-snap-icon');
    const spinner = floatingRoot.querySelector('#ytps-snap-spinner');
    const tip = floatingRoot.querySelector('#ytps-scan-tip');
    if (label) label.textContent = 'Snapshot Playlist';
    if (snapBtn) snapBtn.disabled = false;
    if (cancelBtn) cancelBtn.classList.add('ytps-hidden');
    if (icon) icon.classList.remove('ytps-hidden');
    if (spinner) spinner.classList.add('ytps-hidden');
    if (tip) tip.classList.add('ytps-hidden');
  }

  async function refreshFloatingPillBadge() {
    if (!floatingRoot) return;
    const ctx = getPlaylistContext();
    if (!ctx.listId) return;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'YTPS_GET_PLAYLIST_STATUS',
        playlistId: ctx.listId
      });
      const badge = floatingRoot.querySelector('#ytps-alert-badge');
      const label = floatingRoot.querySelector('#ytps-snap-label');
      if (res?.ok && badge) {
        if (res.activeAlertCount > 0) {
          badge.textContent = String(res.activeAlertCount);
          badge.classList.remove('ytps-hidden');
        } else {
          badge.classList.add('ytps-hidden');
        }
        if (!isScanning && label) {
          label.textContent = res.tracked ? 'Snapshot & Compare' : 'Snapshot Playlist';
        }
      }
    } catch {
      // Extension context may be reloading
    }
  }

  let toastTimer = null;

  function showErrorToast(message, showRefresh = false) {
    resetFloatingPill();
    if (!floatingRoot) return;
    const toast = floatingRoot.querySelector('#ytps-toast');
    if (!toast) return;
    toast.className = 'ytps-toast ytps-toast-warn';
    toast.innerHTML = '';

    const titleEl = document.createElement('div');
    titleEl.className = 'ytps-toast-title';
    titleEl.textContent = 'Snapshot could not run';

    const subEl = document.createElement('div');
    subEl.className = 'ytps-toast-sub';
    subEl.textContent = message;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'ytps-toast-actions';

    if (showRefresh) {
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'ytps-toast-link';
      refreshBtn.textContent = '↻ Refresh Tab';
      refreshBtn.addEventListener('click', () => location.reload());
      actionsEl.appendChild(refreshBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ytps-toast-close';
    closeBtn.textContent = 'Dismiss';
    closeBtn.addEventListener('click', () => toast.classList.add('ytps-hidden'));
    actionsEl.appendChild(closeBtn);

    toast.appendChild(titleEl);
    toast.appendChild(subEl);
    toast.appendChild(actionsEl);

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('ytps-hidden'), 12000);
  }

  function showConfirmToast(message) {
    resetFloatingPill();
    if (!floatingRoot) return;
    const toast = floatingRoot.querySelector('#ytps-toast');
    if (!toast) return;
    toast.className = 'ytps-toast ytps-toast-warn';
    toast.innerHTML = '';

    const titleEl = document.createElement('div');
    titleEl.className = 'ytps-toast-title';
    titleEl.textContent = 'Check snapshot before saving';

    const subEl = document.createElement('div');
    subEl.className = 'ytps-toast-sub';
    subEl.textContent = message;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'ytps-toast-actions';

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'ytps-toast-link';
    retryBtn.textContent = 'Retry';
    retryBtn.addEventListener('click', () => {
      toast.classList.add('ytps-hidden');
      scanCurrentPlaylist({ forceSave: false }).then((res) => {
        if (res && !res.ok && !res.cancelled) {
          if (res.needsConfirm) showConfirmToast(res.error);
          else if (res.error) showErrorToast(res.error, Boolean(res.needsRefresh));
        }
      });
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'ytps-toast-link';
    saveBtn.textContent = 'Save anyway';
    saveBtn.addEventListener('click', () => {
      toast.classList.add('ytps-hidden');
      scanCurrentPlaylist({ forceSave: true }).then((res) => {
        if (res && !res.ok && !res.cancelled && res.error) {
          showErrorToast(res.error, Boolean(res.needsRefresh));
        }
      });
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ytps-toast-close';
    closeBtn.textContent = 'Cancel';
    closeBtn.addEventListener('click', () => toast.classList.add('ytps-hidden'));

    actionsEl.appendChild(retryBtn);
    actionsEl.appendChild(saveBtn);
    actionsEl.appendChild(closeBtn);
    toast.appendChild(titleEl);
    toast.appendChild(subEl);
    toast.appendChild(actionsEl);

    if (toastTimer) clearTimeout(toastTimer);
  }

  function showResultToast(summary) {
    resetFloatingPill();
    if (!floatingRoot) return;
    const toast = floatingRoot.querySelector('#ytps-toast');
    if (!toast) return;

    let headline = '';
    let subline = '';
    let isWarning = false;

    if (summary.isFirstSnapshot) {
      headline = `Baseline saved: ${summary.totalVideos} videos`;
      if (summary.preexistingUnavailableCount > 0) {
        subline = `${summary.preexistingUnavailableCount} already-unavailable video(s) logged for ID lookup.`;
      } else if (summary.hiddenCount > 0) {
        subline = `YouTube is hiding ${summary.hiddenCount} unavailable video(s). Click ⋮ → "Show unavailable videos" & snapshot to grab their IDs.`;
      } else {
        subline = 'Snapshot again anytime to detect deleted videos!';
      }
    } else if (summary.newlyMissingCount > 0) {
      isWarning = true;
      headline = `⚠️ ${summary.newlyMissingCount} video(s) missing or unavailable`;
      const previewTitles = summary.newlyMissing
        .slice(0, 2)
        .map((m) => m.title || m.videoId)
        .join(', ');
      subline =
        summary.newlyMissingCount > 2
          ? `${previewTitles} + ${summary.newlyMissingCount - 2} more`
          : previewTitles;
      subline += ' • Removed one yourself? Mark it "Removed by Me" in the dashboard.';
    } else {
      headline = `✅ No new deletions (${summary.totalVideos} videos)`;
      const parts = [];
      if (summary.newlyAddedCount > 0) parts.push(`+${summary.newlyAddedCount} added`);
      if (summary.newlyRestoredCount > 0) parts.push(`${summary.newlyRestoredCount} restored`);
      if (summary.activeAlertCount > 0) parts.push(`${summary.activeAlertCount} unresolved alert(s)`);
      subline = parts.join(' • ') || 'Playlist matches your last snapshot.';
    }

    if (summary.sheetsSync?.ok) {
      subline = subline ? `${subline} • Synced to Google Sheets ✓` : 'Synced to Google Sheets ✓';
    } else if (summary.sheetsSync && !summary.sheetsSync.ok) {
      subline = `${subline} • Sheet sync failed: ${summary.sheetsSync.error}`;
    }

    toast.className = `ytps-toast ${isWarning ? 'ytps-toast-warn' : 'ytps-toast-ok'}`;
    toast.innerHTML = '';

    const titleEl = document.createElement('div');
    titleEl.className = 'ytps-toast-title';
    titleEl.textContent = headline;

    const subEl = document.createElement('div');
    subEl.className = 'ytps-toast-sub';
    subEl.textContent = subline;

    const actionsEl = document.createElement('div');
    actionsEl.className = 'ytps-toast-actions';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'ytps-toast-link';
    openBtn.textContent = isWarning ? 'View Missing Titles →' : 'Open Dashboard';
    openBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({
        type: 'YTPS_OPEN_DASHBOARD',
        hash: `playlist=${encodeURIComponent(summary.playlistId)}`
      });
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'ytps-toast-close';
    closeBtn.textContent = 'Dismiss';
    closeBtn.addEventListener('click', () => {
      toast.classList.add('ytps-hidden');
    });

    actionsEl.appendChild(openBtn);
    if (summary.sheetsSync?.ok && summary.sheetsSync.spreadsheetUrl) {
      const sheetBtn = document.createElement('a');
      sheetBtn.className = 'ytps-toast-link';
      sheetBtn.href = summary.sheetsSync.spreadsheetUrl;
      sheetBtn.target = '_blank';
      sheetBtn.rel = 'noopener noreferrer';
      sheetBtn.style.textDecoration = 'none';
      sheetBtn.textContent = 'Open Sheet ↗';
      actionsEl.appendChild(sheetBtn);
    }
    actionsEl.appendChild(closeBtn);
    toast.appendChild(titleEl);
    toast.appendChild(subEl);
    toast.appendChild(actionsEl);

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.add('ytps-hidden');
    }, isWarning ? 14000 : 8000);
  }

  /* ==================== Message Listener ==================== */

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === 'YTPS_GET_PAGE_CONTEXT') {
      const ctx = getPlaylistContext();
      const container = ctx.isPlaylistPage ? getActivePlaylistContainer() : document;
      sendResponse({
        ok: true,
        ...ctx,
        isScanning,
        pageTitle: ctx.isPlaylistPage ? extractPlaylistTitle(container) : document.title,
        expectedTotal: ctx.isPlaylistPage ? extractExpectedTotalCount(container) : null,
        hiddenCount: ctx.isPlaylistPage ? extractHiddenUnavailableCount(container) : 0
      });
      return false;
    }

    if (message.type === 'YTPS_START_SCAN') {
      scanCurrentPlaylist({ forceSave: Boolean(message.forceSave) }).then((res) => sendResponse(res));
      return true;
    }

    if (message.type === 'YTPS_CANCEL_SCAN') {
      cancelRequested = true;
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });

  /* ==================== SPA Navigation Tracking ==================== */

  function onRouteChange() {
    ensureFloatingWidget();
  }

  window.addEventListener('yt-navigate-finish', onRouteChange);
  window.addEventListener('popstate', onRouteChange);

  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      onRouteChange();
    }
  }, 1000);

  ensureFloatingWidget();
})();
