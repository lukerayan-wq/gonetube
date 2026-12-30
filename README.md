# GoneTube — YouTube Playlist Deleted Video Tracker

GoneTube is a browser extension that saves your YouTube playlist video titles (including Private playlists and Watch Later) and syncs them directly to your own Google spreadsheet.

## Browser Support Disclaimer

* **Supported (Desktop):** Google Chrome, Brave, Microsoft Edge, Opera, Vivaldi, and Arc.
* **Firefox (Desktop):** Needs a separate Firefox build.
* **Not supported:** Safari, iPhone, iPad, and mobile browsers.

## Features

* **Works on every playlist:** Supports Public, Unlisted, Private, Watch Later, and Liked Videos.
* **Handles large playlists:** Auto-scrolls through hundreds or thousands of videos and stops if YouTube stalls mid-batch.
* **Two-way Google Sheets sync:** Keeps each playlist in a styled tab, collects unreplaced missing videos into `Missing Videos`, and opens your spreadsheet in one click via **Open Sheet ↗**.
* **Auto-archive resolved videos:** Choosing `Replaced`, `Removed by Me`, or `Dismissed` in the **Action** dropdown moves the row to `Archive` with an `Archived Date` and clears the alert in GoneTube on the next sync.
* **100% private:** Data stays inside your browser and your own Google spreadsheet.

## How to Install

1. Download and unzip `gonetube.zip` on your computer.
2. Open `chrome://extensions` (or `brave://extensions` / `edge://extensions`).
3. Turn on **Developer mode** in the top-right corner.
4. Click **Load unpacked**.
5. Select the `gonetube` folder that contains `manifest.json`.
6. Follow the **Welcome Setup** screen to connect your Google spreadsheet first (or click **Skip** for local browser storage only).
