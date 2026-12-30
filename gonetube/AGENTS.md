# AGENTS.md — GoneTube Codebase & AI Handoff Guide

This document is written so any AI assistant (Claude, ChatGPT, Gemini, Codex, Cursor) or human developer can audit, test, and extend **GoneTube** immediately without guessing prior design decisions.

---

## 1. Project Purpose

**GoneTube** is a zero-backend Chrome/Chromium Manifest V3 extension + Google Apps Script receiver that:
1. Scrapes any YouTube playlist the user has open (Public, Unlisted, Private, Watch Later `WL`, Liked Videos `LL`) using the user's active browser session—no YouTube Data API key or OAuth server required.
2. Stores a permanent local **Video Vault** (`videoId -> title, channel, duration`) and historical **Snapshots** in `chrome.storage.local` (`unlimitedStorage`).
3. Diffs each new snapshot against the previous snapshot to catch both silently hidden videos and `[Deleted video]` / `[Private video]` placeholders, surfacing original titles and 1-click search links.
4. Optionally performs **two-way sync** with a user-owned Google Spreadsheet via a bound Google Apps Script Web App (`google-sheets/Code.gs`).

---

## 2. Directory Map

```text
gonetube/
├── manifest.json            # Chrome MV3 manifest (v1.3.2)
├── background.js            # MV3 service worker: serialized DB/settings locks, S1 secret key, badge count, Sheets HTTP sync, welcome tab on install
├── content.js               # Injected on youtube.com/*: auto-scroll scraper (classic + 2026 DOM), list= filtering, Retry/Save anyway confirm
├── content.css              # Styles for floating pill & toasts
├── popup.html / .css / .js  # Toolbar popup: current playlist status, quick scan + confirm UI, Open Sheet ↗, tracked playlists
├── dashboard.html / .css / .js # Full-page UI: Welcome banner, Missing & Deleted alerts, Compare Snapshots, All Saved Videos, Google Sheets tab
├── lib/
│   ├── diff.js              # Pure ESM diff engine, videoVault, checkSnapshotAnomalies (B1/B10), mergeImportedDb (B11), formula-safe CSV (B5)
│   ├── sheets.js            # Pure ESM Google Sheets payload builder, buildAlertKey (B2/B7), Web App URL validator, two-way resolution applier (B8)
│   └── storage.js           # chrome.storage.local wrapper (DB + Settings)
├── google-sheets/
│   └── Code.gs              # Bound Google Apps Script: DeveloperMetadata tab ownership (B4/B9), hidden Alert Key col 11 (B2/B7), LockService, Action dropdown auto-archive, full formula sanitization (B5)
├── icons/                   # 16, 48, 128 PNG icons
├── tests/
│   ├── diff.test.mjs        # Unit tests for lib/diff.js
│   ├── sheets.test.mjs      # Unit tests for lib/sheets.js
│   ├── regression.test.mjs  # Regression tests for B2, B5, B6, B7, B8, B11, D1
│   ├── anomalies.test.mjs   # Unit tests for B1 count-drop & B10 mass-unavailable checks
│   ├── background.test.mjs  # Mock Chrome/fetch test for B3 race condition
│   └── codegs.test.mjs      # node:vm SpreadsheetApp mock tests for B2, B4, B5, B7, B8, B9
├── README.md                # End-user overview & install steps
└── AGENTS.md                # This handoff guide

../docs/                     # GitHub Pages static site (mirrors gonetube.zip + Code.gs + index.html)
```

---

## 3. Data Schemas (`chrome.storage.local`)

### Database (`ytps_db_v1`)
```json
{
  "version": 1,
  "videoVault": {
    "VIDEO_ID": {
      "id": "VIDEO_ID",
      "title": "Original Title",
      "channel": "Channel Name",
      "duration": "3:42",
      "firstSeenAt": "ISO-8601",
      "lastSeenAt": "ISO-8601"
    }
  },
  "playlists": {
    "PLAYLIST_ID": {
      "id": "PLAYLIST_ID",
      "title": "Playlist Name",
      "url": "https://www.youtube.com/playlist?list=...",
      "createdAt": "ISO-8601",
      "updatedAt": "ISO-8601",
      "lastHiddenCount": 1,
      "snapshots": [
        {
          "id": "snap_...",
          "takenAt": "ISO-8601",
          "videoCount": 338,
          "availableCount": 338,
          "unavailableCount": 0,
          "hiddenCount": 1,
          "items": [
            { "id": "VIDEO_ID", "title": "...", "channel": "...", "duration": "3:42", "position": 1, "status": "available", "occurrences": 1 }
          ]
        }
      ],
      "alerts": {
        "VIDEO_ID": {
          "videoId": "VIDEO_ID",
          "title": "Original Title or null",
          "channel": "Channel Name",
          "duration": "3:42",
          "lastKnownPosition": 18,
          "reason": "missing_from_playlist | became_deleted | became_private | became_unavailable | preexisting_unavailable",
          "detectedAt": "ISO-8601",
          "lastSeenAt": "ISO-8601",
          "resolved": false,
          "resolvedReason": "null | replaced | removed_by_me | restored | dismissed",
          "resolvedAt": "ISO-8601 or null"
        }
      }
    }
  }
}
```

### Settings (`ytps_settings_v1`)
```json
{
  "sheetsWebAppUrl": "https://script.google.com/macros/s/.../exec",
  "sheetsSecretKey": "32-char-random-hex-auto-generated",
  "spreadsheetUrl": "https://docs.google.com/spreadsheets/d/.../edit",
  "spreadsheetName": "My Youtube Playlist",
  "autoSyncSheets": true,
  "onboardingDone": true,
  "lastSyncedAt": "ISO-8601"
}
```

---

## 4. Runtime Message Contract (`chrome.runtime.sendMessage`)

* `YTPS_SAVE_SNAPSHOT` (`content.js -> background.js`): runs `recordPlaylistSnapshot`, saves DB, updates badge, and if `autoSyncSheets && sheetsWebAppUrl`, syncs to Google Sheets and applies returned `resolvedItems`.
* `YTPS_GET_DB`, `YTPS_GET_SETTINGS`, `YTPS_SAVE_SETTINGS`, `YTPS_TEST_SHEETS`, `YTPS_SYNC_PLAYLIST_SHEETS`
* `YTPS_GET_PLAYLIST_STATUS`, `YTPS_RESOLVE_ALERT`, `YTPS_RESOLVE_ALL_ALERTS`, `YTPS_DELETE_PLAYLIST`, `YTPS_DELETE_SNAPSHOT`, `YTPS_IMPORT_DB`, `YTPS_OPEN_DASHBOARD`
* Tab messages (`popup.js -> content.js`): `YTPS_GET_PAGE_CONTEXT`, `YTPS_START_SCAN`, `YTPS_CANCEL_SCAN`.
* Progress broadcast (`content.js -> popup.js`): `YTPS_SCAN_PROGRESS` (`phase`: `scrolling | paused_bg | saving`).

---

## 5. Hard-Won Edge Cases & Invariants (Do Not Break)

1. **YouTube Dual DOM Layouts (2026):** YouTube serves both classic `ytd-playlist-video-renderer` and newer `yt-lockup-view-model`. `getVideoRenderers()` in `content.js` handles both and filters rows by matching `list=<currentListId>` so suggested shelves are excluded.
2. **Duration Extraction:** 2026 thumbnails place run time inside nested `yt-thumbnail-overlay-badge-view-model` / leaf nodes or `aria-label` text. `extractDurationFromRenderer()` checks selectors, thumbnail leaf nodes, and `aria-label` fallback.
3. **Background Tab Throttling & Partial Batches:** YouTube lazy-loads ~100 videos per scroll and pauses loading when a tab is hidden. `scanCurrentPlaylist()` pauses `stagnantMs` while `document.hidden === true`, nudges scroll up/down to re-fire `IntersectionObserver`, and aborts instead of saving if loading stops on an exact 100-video boundary below expected header count.
4. **Google Sheets `12/30/1899` Duration Bug:** Writing `"4:09"` into an unformatted Google Sheets cell causes Sheets to parse it as a time-of-day Date (`1899-12-30`). `Code.gs` explicitly calls `.setNumberFormat('@')` on `Length` and date columns BEFORE writing values, and reads with `.getDisplayValues()` when archiving.
5. **Apps Script CORS / Redirect Handling:** `background.js` sends `POST` with `Content-Type: text/plain;charset=utf-8` and `redirect: 'follow'` (avoids CORS preflight failure on `script.google.com/macros/s/.../exec`).
6. **Spreadsheet Formula Injection Guard:** `Code.gs` prefixes cell text starting with `=`, `+`, `-`, or `@` with a single quote (`'`) via `sanitizeCellText()`.
7. **Extension Context Invalidated:** Reloading an unpacked extension invalidates old content scripts in open YouTube tabs. `content.js` catches `/Extension context invalidated/i` and renders a 1-click **↻ Refresh Tab** button.
8. **Zero External Dependencies / No Build Step:** Pure ES modules + vanilla JS/CSS so anyone can inspect, audit, or load unpacked directly.
9. **Automatic Secret Key (`S1`):** `background.js` generates a random 32-char hex `sheetsSecretKey` per installation. `dashboard.js` embeds it into `GONETUBE_SECRET_KEY` whenever the user copies/downloads `Code.gs`. `Code.gs` hides spreadsheet metadata in `doGet()` and rejects unauthorized `doPost()` requests when `GONETUBE_SECRET_KEY` is non-empty.

---

## 6. How to Test & Package

Run all automated tests and syntax checks (Node 22+):
```bash
node --test gonetube/tests/diff.test.mjs gonetube/tests/sheets.test.mjs
for f in gonetube/*.js gonetube/lib/*.js; do node --check "$f"; done
node -e "new Function(require('fs').readFileSync('gonetube/google-sheets/Code.gs', 'utf8')); console.log('Code.gs OK')"
python3 -m json.tool gonetube/manifest.json > /dev/null
```

Package `gonetube.zip` (excluding `tests/`) and mirror into `docs/`:
```bash
cp gonetube/google-sheets/Code.gs docs/Code.gs
python3 -c "
import os, shutil, zipfile
src, dst = 'gonetube', 'gonetube.zip'
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d != 'tests']
        for fn in sorted(files):
            full = os.path.join(root, fn)
            zf.write(full, os.path.relpath(full, os.path.dirname(src)))
shutil.copy2(dst, 'docs/gonetube.zip')
"
```

---

## 7. Security & Code Review Checklist (For Auditing AIs)

* Confirm no `innerHTML` uses untrusted YouTube titles/channel names (all dynamic playlist data is rendered via `textContent` or `createTextNode`).
* Confirm `host_permissions` remain strictly scoped to `youtube.com`, `script.google.com`, and `script.googleusercontent.com`.
* Confirm `validateWebAppUrl()` enforces `https://script.google.com/.../exec`.
* Confirm `Code.gs` escapes quotes in `=HYPERLINK(...)` and sanitizes leading formula characters in user-controlled strings.

---

## 8. Roadmap / Next Planned Work

1. **Visual Install Guide:** Add annotated screenshots to `docs/index.html` for non-technical users.
2. **Custom GoneTube Icon & Branding Assets:** Replace generated placeholder PNG icons with final artwork.
3. **Optional Google Sheets `/copy` Template Link:** Eliminate manual copy-paste of `Code.gs` by letting users clone a pre-bound spreadsheet.
4. **Firefox Support:** Add a separate Firefox-compatible `manifest.json` (`background.scripts` + `browser_specific_settings.gecko`).
5. **Chrome Web Store Release:** Publish once validated by early users.
