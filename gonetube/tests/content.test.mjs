import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_JS_PATH = path.resolve(__dirname, '..', 'content.js');
const CONTENT_JS_SOURCE = fs.readFileSync(CONTENT_JS_PATH, 'utf8');

function createMockElement(tagName = 'div') {
  const listeners = new Map();
  const children = [];
  const attrs = new Map();
  const classes = new Set();

  const el = {
    tagName: tagName.toUpperCase(),
    id: '',
    textContent: '',
    innerHTML: '',
    disabled: false,
    style: {},
    parentElement: null,
    children,
    classList: {
      add(...cls) {
        cls.forEach((c) => classes.add(c));
      },
      remove(...cls) {
        cls.forEach((c) => classes.delete(c));
      },
      contains(c) {
        return classes.has(c);
      }
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val) {
      classes.clear();
      String(val || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach((c) => classes.add(c));
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === 'id') el.id = String(v);
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    appendChild(child) {
      child.parentElement = el;
      children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) fn();
    },
    getBoundingClientRect() {
      return { width: 1000, height: 600 };
    },
    closest() {
      return null;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const results = [];
      const visit = (node) => {
        for (const c of node.children || []) {
          if (sel.startsWith('#') && c.id === sel.slice(1)) {
            results.push(c);
          } else if (sel.startsWith('.') && c.classList?.contains(sel.slice(1))) {
            results.push(c);
          } else if (c.tagName && c.tagName.toLowerCase() === sel.toLowerCase()) {
            results.push(c);
          }
          visit(c);
        }
      };
      visit(el);
      return results;
    }
  };
  return el;
}

function createVideoRow(index, listId) {
  const id = `vid_${String(index).padStart(7, '0')}`;
  const anchor = {
    textContent: `Song Title ${index}`,
    getAttribute(attr) {
      if (attr === 'href') return `/watch?v=${id}&list=${listId}&index=${index}`;
      if (attr === 'title') return `Song Title ${index}`;
      return null;
    },
    closest() {
      return null;
    }
  };
  const channelLink = { textContent: `Channel ${index}` };
  const durationBadge = { textContent: '3:45' };

  return {
    closest() {
      return null;
    },
    querySelector(sel) {
      if (sel.includes('#video-title') || sel.includes('watch?v=')) return anchor;
      if (sel.includes('#channel-name') || sel.includes('ytd-channel-name')) return channelLink;
      if (sel.includes('thumbnail-overlay-time-status') || sel.includes('badge-shape')) return durationBadge;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('watch?v=')) return [anchor];
      if (sel.includes('#channel-name') || sel.includes('ytd-channel-name')) return [channelLink];
      return [];
    },
    getBoundingClientRect() {
      return { width: 800, height: 90 };
    }
  };
}

function createContentHarness({ listId = 'PL_TEST', expectedTotal = 338, loadedCount = 335, bannerText = 'Unavailable videos are hidden' }) {
  const rows = Array.from({ length: loadedCount }, (_, i) => createVideoRow(i + 1, listId));
  const savedPayloads = [];
  let messageListener = null;

  const container = {
    getAttribute(attr) {
      return attr === 'page-subtype' ? 'playlist' : null;
    },
    hasAttribute() {
      return false;
    },
    getBoundingClientRect() {
      return { width: 1200, height: 900 };
    },
    querySelector(sel) {
      if (sel === 'ytd-playlist-video-list-renderer') return container;
      if (sel.includes('playlist-header') || sel.includes('h1')) {
        return { textContent: 'My Test Playlist' };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.metadata-stats yt-formatted-string') {
        return expectedTotal != null ? [{ textContent: `${expectedTotal} videos` }] : [];
      }
      if (sel === 'ytd-alert-with-button-renderer') {
        return bannerText ? [{ textContent: bannerText }] : [];
      }
      if (sel === 'ytd-playlist-video-renderer') {
        return rows;
      }
      return [];
    }
  };

  const body = createMockElement('body');
  const floatingNodesById = new Map();

  const origCreateElement = createMockElement;
  const document = {
    title: 'My Test Playlist - YouTube',
    hidden: false,
    body,
    documentElement: { scrollHeight: 4000 },
    createElement(tag) {
      const el = origCreateElement(tag);
      Object.defineProperty(el, 'innerHTML', {
        get() {
          return this._html || '';
        },
        set(val) {
          this._html = val;
          this.children.length = 0;
          if (String(val).includes('ytps-toast')) {
            const toast = origCreateElement('div');
            toast.id = 'ytps-toast';
            toast.className = 'ytps-toast ytps-hidden';
            const snapBtn = origCreateElement('button');
            snapBtn.id = 'ytps-snap-btn';
            const snapLabel = origCreateElement('span');
            snapLabel.id = 'ytps-snap-label';
            const cancelBtn = origCreateElement('button');
            cancelBtn.id = 'ytps-cancel-btn';
            const dashBtn = origCreateElement('button');
            dashBtn.id = 'ytps-dash-btn';
            const badge = origCreateElement('span');
            badge.id = 'ytps-alert-badge';
            this.appendChild(toast);
            this.appendChild(snapBtn);
            this.appendChild(snapLabel);
            this.appendChild(cancelBtn);
            this.appendChild(dashBtn);
            this.appendChild(badge);
            floatingNodesById.set('ytps-toast', toast);
            floatingNodesById.set('ytps-snap-btn', snapBtn);
          }
        }
      });
      return el;
    },
    querySelector(sel) {
      if (sel === '#ytps-floating-root') return body.querySelector('#ytps-floating-root');
      return container.querySelector(sel);
    },
    querySelectorAll(sel) {
      if (sel.includes('ytd-browse')) return [container];
      return container.querySelectorAll(sel);
    }
  };

  const chrome = {
    runtime: {
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        }
      },
      async sendMessage(msg) {
        if (msg.type === 'YTPS_SAVE_SNAPSHOT') {
          savedPayloads.push(msg.payload);
          return {
            ok: true,
            summary: {
              playlistId: msg.payload.playlistId,
              isFirstSnapshot: true,
              totalVideos: msg.payload.items.length,
              hiddenCount: msg.payload.hiddenCount,
              preexistingUnavailableCount: 0,
              newlyMissingCount: 0,
              newlyMissing: [],
              newlyAddedCount: 0,
              newlyRestoredCount: 0,
              activeAlertCount: 0
            }
          };
        }
        if (msg.type === 'YTPS_GET_PLAYLIST_STATUS') {
          return { ok: true, activeAlertCount: 0, snapshotCount: 0 };
        }
        return { ok: true };
      }
    }
  };

  const windowObj = {
    scrollY: 0,
    innerHeight: 900,
    scrollTo() {},
    addEventListener() {},
    dispatchEvent() {}
  };

  const context = {
    window: windowObj,
    document,
    location: {
      href: `https://www.youtube.com/playlist?list=${listId}`,
      origin: 'https://www.youtube.com',
      pathname: '/playlist',
      search: `?list=${listId}`
    },
    chrome,
    URL,
    Event: class MockEvent {
      constructor(type) {
        this.type = type;
      }
    },
    setTimeout: (fn) => {
      const id = setImmediate(fn);
      return id;
    },
    clearTimeout: (id) => clearImmediate(id),
    setInterval: () => 0,
    clearInterval: () => {}
  };

  vm.runInNewContext(CONTENT_JS_SOURCE, context, { filename: 'content.js' });

  const startScan = (opts = {}) =>
    new Promise((resolve) => {
      messageListener({ type: 'YTPS_START_SCAN', forceSave: Boolean(opts.forceSave) }, {}, resolve);
    });

  return {
    startScan,
    savedPayloads,
    getToast: () => floatingNodesById.get('ytps-toast'),
    getSnapBtn: () => floatingNodesById.get('ytps-snap-btn')
  };
}

test('unnumbered hidden-videos banner: 335 of 338 saves normally', async () => {
  const h = createContentHarness({
    expectedTotal: 338,
    loadedCount: 335,
    bannerText: 'Unavailable videos are hidden'
  });

  const res = await h.startScan();
  assert.equal(res.ok, true);
  assert.equal(h.savedPayloads.length, 1);
  assert.equal(h.savedPayloads[0].items.length, 335);
  assert.equal(h.savedPayloads[0].hiddenCount, 3);
});

test('unnumbered hidden-videos banner: 300 of 338 asks for confirmation', async () => {
  const h = createContentHarness({
    expectedTotal: 338,
    loadedCount: 300,
    bannerText: 'Unavailable videos are hidden'
  });

  const res = await h.startScan();
  assert.equal(res.ok, false);
  assert.equal(res.needsConfirm, true);
  assert.equal(res.loadedCount, 300);
  assert.equal(res.expectedCount, 338);
  assert.equal(h.savedPayloads.length, 0);
});

test('unnumbered hidden-videos banner: 100 of 338 asks for confirmation', async () => {
  const h = createContentHarness({
    expectedTotal: 338,
    loadedCount: 100,
    bannerText: 'Unavailable videos are hidden'
  });

  const res = await h.startScan();
  assert.equal(res.ok, false);
  assert.equal(res.needsConfirm, true);
  assert.equal(res.loadedCount, 100);
  assert.equal(res.expectedCount, 338);
  assert.equal(h.savedPayloads.length, 0);
});

test('unnumbered hidden-videos banner: "Save anyway" button saves after confirmation prompt', async () => {
  const h = createContentHarness({
    expectedTotal: 338,
    loadedCount: 100,
    bannerText: 'Unavailable videos are hidden'
  });

  // Trigger scan via the floating Snapshot button so showConfirmToast renders the "Save anyway" button
  h.getSnapBtn().click();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(h.savedPayloads.length, 0, 'Should not save before user confirms');
  const toast = h.getToast();
  const buttons = toast.querySelectorAll('button');
  const saveAnywayBtn = buttons.find((b) => b.textContent === 'Save anyway');
  assert.ok(saveAnywayBtn, 'Confirm toast must render a "Save anyway" button');

  saveAnywayBtn.click();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(h.savedPayloads.length, 1, '"Save anyway" should save the snapshot');
  assert.equal(h.savedPayloads[0].items.length, 100);
  assert.equal(h.savedPayloads[0].forceSave, true);
});

test('numbered hidden-videos banner and no-banner behavior remain unchanged', async () => {
  // Numbered banner: 335 of 338 with 3 hidden => expectedPlayableNow = 335 => saves normally
  const hNumberedOk = createContentHarness({
    expectedTotal: 338,
    loadedCount: 335,
    bannerText: '3 unavailable videos are hidden'
  });
  const resNumOk = await hNumberedOk.startScan();
  assert.equal(resNumOk.ok, true);
  assert.equal(hNumberedOk.savedPayloads.length, 1);

  // Numbered banner: 330 of 338 with 3 hidden => expectedPlayableNow = 335 => asks for confirmation
  const hNumberedShort = createContentHarness({
    expectedTotal: 338,
    loadedCount: 330,
    bannerText: '3 unavailable videos are hidden'
  });
  const resNumShort = await hNumberedShort.startScan();
  assert.equal(resNumShort.ok, false);
  assert.equal(resNumShort.needsConfirm, true);
  assert.equal(resNumShort.loadedCount, 330);
  assert.equal(resNumShort.expectedCount, 335);

  // No banner: 335 of 338 => asks for confirmation
  const hNoBanner = createContentHarness({
    expectedTotal: 338,
    loadedCount: 335,
    bannerText: ''
  });
  const resNoBanner = await hNoBanner.startScan();
  assert.equal(resNoBanner.ok, false);
  assert.equal(resNoBanner.needsConfirm, true);
  assert.equal(resNoBanner.loadedCount, 335);
  assert.equal(resNoBanner.expectedCount, 338);
});
