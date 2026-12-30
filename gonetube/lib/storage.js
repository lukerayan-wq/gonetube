import { createEmptyDb, DB_VERSION } from './diff.js';

export const STORAGE_KEY = 'ytps_db_v1';
export const SETTINGS_KEY = 'ytps_settings_v1';

export const DEFAULT_SETTINGS = {
  sheetsWebAppUrl: '',
  sheetsSecretKey: '',
  connectionGen: 0,
  spreadsheetUrl: '',
  spreadsheetName: '',
  scriptVersion: '',
  autoSyncSheets: true,
  onboardingDone: false,
  lastSyncedAt: null
};

export async function loadDb() {
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const db = result[STORAGE_KEY];
  if (!db || typeof db !== 'object' || !db.playlists) {
    return createEmptyDb();
  }
  if (!db.version) db.version = DB_VERSION;
  if (!db.videoVault) db.videoVault = {};
  return db;
}

export async function saveDb(db) {
  await chrome.storage.local.set({ [STORAGE_KEY]: db });
  return db;
}

export async function loadSettings() {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  return {
    ...DEFAULT_SETTINGS,
    ...(result[SETTINGS_KEY] || {})
  };
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}
