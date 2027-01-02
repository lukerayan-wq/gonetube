/**
 * GoneTube — Google Sheets Receiver, Auto-Archiver & Formatter (Apps Script v1.0.0)
 *
 * Setup:
 * 1. Create a new Google spreadsheet.
 * 2. Click Extensions -> Apps Script.
 * 3. Delete any starter text and paste this file (copied from inside GoneTube).
 * 4. Click Deploy -> New deployment -> Web app.
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Copy the Web app URL (ends with /exec) into GoneTube.
 */

var GONETUBE_SCRIPT_VERSION = '1.0.0';
// S1/C2: GoneTube fills this in automatically when you copy Code.gs from the dashboard.
var GONETUBE_SECRET_KEY = '';

var META_KEY_ROLE = 'gonetube_role';
var META_KEY_PLAYLIST_ID = 'gonetube_playlist_id';

var PLAYLIST_HEADERS = [
  'No.',
  'Video Title',
  'Channel',
  'Length',
  'URL',
  'Status',
  'Last Seen',
  'Find Alternative',
  'Action',
  'Notes',
  'Alert Key'
];

var VISIBLE_PLAYLIST_COLS = 10;
var TOTAL_PLAYLIST_COLS = PLAYLIST_HEADERS.length; // 11 (col 11 is hidden Alert Key)

var MISSING_TAB_NAME = 'Missing Videos';
var ARCHIVE_TAB_NAME = 'Archive';

var MISSING_HEADERS = [
  'Playlist',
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

var ARCHIVE_HEADERS = [
  'Playlist',
  'No.',
  'Video Title',
  'Channel',
  'Length',
  'URL',
  'Original Status',
  'Resolution',
  'Archived Date',
  'Notes',
  'Alert Key'
];

var TOTAL_ARCHIVE_COLS = ARCHIVE_HEADERS.length; // 11 (col 11 is hidden Alert Key)
var ACTION_CHOICES = ['Replaced', 'Removed by Me', 'Dismissed'];
var PLAYLIST_WIDTHS = [56, 360, 175, 80, 345, 95, 105, 130, 132, 220];
var MISSING_WIDTHS = [170, 56, 350, 175, 80, 345, 110, 105, 130, 132, 220];
var SUMMARY_WIDTHS = [170, 56, 350, 175, 80, 345, 110, 125, 115, 220];

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('GoneTube')
    .addItem('Refresh Missing Videos Tab', 'rebuildMissingVideosTab')
    .addItem('Move Resolved Rows to Archive', 'archiveReplacedRows')
    .addToUi();
}

function normalizeActionValue(raw) {
  if (raw === true) return 'Replaced';
  var str = String(raw || '').trim();
  if (!str) return '';
  if (/^true$/i.test(str) || /^replaced$/i.test(str)) return 'Replaced';
  if (/removed/i.test(str) || /deleted by me/i.test(str)) return 'Removed by Me';
  if (/^dismissed$/i.test(str)) return 'Dismissed';
  return '';
}

function getSheetMetaValue(sheet, key) {
  try {
    if (typeof sheet.getDeveloperMetadata !== 'function') return '';
    var list = sheet.getDeveloperMetadata();
    for (var i = 0; i < list.length; i++) {
      if (list[i].getKey() === key) {
        return String(list[i].getValue() || '');
      }
    }
  } catch (err) {
    // Fallback to header verification when metadata is unavailable
  }
  return '';
}

function setSheetMetaValue(sheet, key, value) {
  try {
    if (typeof sheet.getDeveloperMetadata === 'function') {
      var list = sheet.getDeveloperMetadata();
      for (var i = 0; i < list.length; i++) {
        if (list[i].getKey() === key) {
          list[i].setValue(String(value));
          return;
        }
      }
    }
    if (typeof sheet.addDeveloperMetadata === 'function') {
      sheet.addDeveloperMetadata(key, String(value));
    }
  } catch (err) {
    // Ignore if environment lacks developer metadata API
  }
}

function hasExactPlaylistHeaders(sheet) {
  if (!sheet || sheet.getLastRow() < 1 || sheet.getLastColumn() < VISIBLE_PLAYLIST_COLS) {
    return false;
  }
  var row1 = sheet.getRange(1, 1, 1, VISIBLE_PLAYLIST_COLS).getDisplayValues()[0];
  for (var i = 0; i < VISIBLE_PLAYLIST_COLS; i++) {
    var actual = String(row1[i] || '').trim();
    var expected = PLAYLIST_HEADERS[i];
    // Allow adopting v1.2.0 tabs whose column 9 header was "Replaced"
    if (i === 8 && (actual === 'Action' || actual === 'Replaced')) continue;
    if (actual !== expected) return false;
  }
  return true;
}

function hasExactHeadersPrefix(sheet, expectedHeaders, minCols) {
  if (!sheet || sheet.getLastRow() < 1 || sheet.getLastColumn() < minCols) {
    return false;
  }
  var row1 = sheet.getRange(1, 1, 1, minCols).getDisplayValues()[0];
  for (var i = 0; i < minCols; i++) {
    if (String(row1[i] || '').trim() !== expectedHeaders[i]) return false;
  }
  return true;
}

function isGoneTubePlaylistSheet(sheet) {
  if (!sheet) return false;
  var role = getSheetMetaValue(sheet, META_KEY_ROLE);
  if (role === 'playlist') return true;
  if (role === 'missing' || role === 'archive') return false;
  var name = sheet.getName();
  if (name === MISSING_TAB_NAME || name === ARCHIVE_TAB_NAME) return false;
  return hasExactPlaylistHeaders(sheet);
}

/**
 * Automatically moves resolved row(s) to the Archive tab as soon as you choose or paste
 * "Replaced", "Removed by Me", or "Dismissed" in the Action column:
 * - Column 9 on GoneTube playlist tabs
 * - Column 10 on the "Missing Videos" summary tab
 * B4: strictly ignores user-owned tabs. C15: supports multi-row paste bottom-up under script lock.
 */
function isGoneTubeMissingSheet(sheet) {
  if (!sheet) return false;
  var role = getSheetMetaValue(sheet, META_KEY_ROLE);
  if (role === 'missing') return true;
  if (role) return false;
  return sheet.getName() === MISSING_TAB_NAME && hasExactHeadersPrefix(sheet, MISSING_HEADERS, 7);
}

/**
 * Notes live on the playlist tab; "Missing Videos" is rebuilt from it on every sync.
 * These helpers keep both Notes columns equal so text typed on either tab is never lost.
 */
function noteRowKey(url) {
  return extractVideoIdFromUrl(url) || String(url || '').trim();
}

function findMissingSheet(ss) {
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (isGoneTubeMissingSheet(sheets[i])) return sheets[i];
  }
  return null;
}

/** Copies notes edited on one tab to the matching row on the other tab (also copies a cleared note). */
function mirrorEditedNotes(ss, sheet, isMissing, startRow, endRow) {
  if (endRow < startRow) return;
  var cols = isMissing ? MISSING_HEADERS.length : VISIBLE_PLAYLIST_COLS;
  var edited = sheet.getRange(startRow, 1, endRow - startRow + 1, cols).getDisplayValues();
  for (var i = 0; i < edited.length; i++) {
    var row = edited[i];
    var key = noteRowKey(isMissing ? row[5] : row[4]);
    if (!key) continue;
    var target = isMissing ? ss.getSheetByName(String(row[0] || '')) : findMissingSheet(ss);
    if (!target || target.getLastRow() < 2) continue;
    if (isMissing && !isGoneTubePlaylistSheet(target)) continue;

    var targetRows = target.getRange(2, 1, target.getLastRow() - 1, cols === 10 ? MISSING_HEADERS.length : VISIBLE_PLAYLIST_COLS).getDisplayValues();
    for (var t = 0; t < targetRows.length; t++) {
      var targetRow = targetRows[t];
      if (noteRowKey(isMissing ? targetRow[4] : targetRow[5]) !== key) continue;
      if (!isMissing && String(targetRow[0] || '') !== sheet.getName()) continue;
      target
        .getRange(t + 2, isMissing ? 10 : 11)
        .setValue(sanitizeCellText(isMissing ? row[10] : row[9]));
      break;
    }
  }
}

/** Safety net: before a rebuild, saves "Missing Videos" notes whose playlist row has no note yet. */
function carryMissingNotesToPlaylists(ss) {
  var missingSheet = findMissingSheet(ss);
  if (!missingSheet || missingSheet.getLastRow() < 2) return;
  var rows = missingSheet
    .getRange(2, 1, missingSheet.getLastRow() - 1, MISSING_HEADERS.length)
    .getDisplayValues();
  var notesByTab = {};
  for (var i = 0; i < rows.length; i++) {
    var key = noteRowKey(rows[i][5]);
    var note = String(rows[i][10] || '');
    var tab = String(rows[i][0] || '');
    if (!key || !note || !tab) continue;
    if (!notesByTab[tab]) notesByTab[tab] = {};
    notesByTab[tab][key] = note;
  }

  var tabs = Object.keys(notesByTab);
  for (var n = 0; n < tabs.length; n++) {
    var sheet = ss.getSheetByName(tabs[n]);
    if (!sheet || !isGoneTubePlaylistSheet(sheet) || sheet.getLastRow() < 2) continue;
    var plRows = sheet.getRange(2, 1, sheet.getLastRow() - 1, VISIBLE_PLAYLIST_COLS).getDisplayValues();
    for (var p = 0; p < plRows.length; p++) {
      var saved = notesByTab[tabs[n]][noteRowKey(plRows[p][4])];
      if (!saved || plRows[p][9]) continue;
      sheet.getRange(p + 2, 10).setValue(sanitizeCellText(saved));
    }
  }
}

function onEdit(e) {
  if (!e || !e.range) return;
  var sheet = e.range.getSheet();
  var isPlaylist = isGoneTubePlaylistSheet(sheet);
  var isMissing = !isPlaylist && isGoneTubeMissingSheet(sheet);
  if (!isPlaylist && !isMissing) return;

  var targetActionCol = isMissing ? 10 : 9;
  var startCol = e.range.getColumn();
  var numCols = typeof e.range.getNumColumns === 'function' ? e.range.getNumColumns() : 1;
  var endCol = startCol + numCols - 1;
  var notesCol = isMissing ? 11 : 10;
  var touchesAction = startCol <= targetActionCol && endCol >= targetActionCol;
  var touchesNotes = startCol <= notesCol && endCol >= notesCol;
  if (!touchesAction && !touchesNotes) return;

  var startRow = Math.max(2, e.range.getRow());
  var numRows = typeof e.range.getNumRows === 'function' ? e.range.getNumRows() : 1;
  var endRow = e.range.getRow() + numRows - 1;
  if (endRow < 2) return;

  var lock = null;
  try {
    if (typeof LockService !== 'undefined' && typeof LockService.getScriptLock === 'function') {
      lock = LockService.getScriptLock();
      if (lock && !lock.tryLock(5000)) return;
    }

    var ss = sheet.getParent();
    if (touchesNotes) mirrorEditedNotes(ss, sheet, isMissing, startRow, endRow);
    if (!touchesAction) return;
    carryMissingNotesToPlaylists(ss);

    var count = endRow - startRow + 1;
    var actionVals = sheet.getRange(startRow, targetActionCol, count, 1).getValues();
    var rowsToArchive = [];
    var today = todayDateString();

    if (isPlaylist) {
      var colsToRead = Math.min(Math.max(sheet.getLastColumn(), VISIBLE_PLAYLIST_COLS), TOTAL_PLAYLIST_COLS);
      var dispRows = sheet.getRange(startRow, 1, count, colsToRead).getDisplayValues();
      var rowsToDelete = [];

      for (var i = 0; i < count; i++) {
        var rawVal = (count === 1 && numCols === 1 && e.value !== undefined) ? e.value : actionVals[i][0];
        var action = normalizeActionValue(rawVal);
        if (!action) continue;
        var vals = dispRows[i];
        var status = String(vals[5] || '');
        if (status === 'Active') {
          sheet.getRange(startRow + i, 9).clearContent();
          continue;
        }
        rowsToArchive.push([
          sheet.getName(),
          vals[0],
          vals[1],
          vals[2],
          cleanDurationText(vals[3]),
          vals[4],
          status || 'Hidden',
          action,
          today,
          vals[9] || '',
          colsToRead >= 11 ? (vals[10] || '') : ''
        ]);
        rowsToDelete.push(startRow + i);
      }

      if (rowsToArchive.length > 0) {
        appendRowsToArchive(ss, rowsToArchive);
        for (var d = rowsToDelete.length - 1; d >= 0; d--) {
          sheet.deleteRow(rowsToDelete[d]);
        }
      }
      rebuildMissingVideosTab(ss);
    } else {
      // Editing Action (col 10) directly on "Missing Videos" tab
      var missingCols = Math.min(Math.max(sheet.getLastColumn(), MISSING_HEADERS.length), MISSING_HEADERS.length);
      var missingDisp = sheet.getRange(startRow, 1, count, missingCols).getDisplayValues();
      var deletesByTab = {};

      for (var j = 0; j < count; j++) {
        var mRawVal = (count === 1 && numCols === 1 && e.value !== undefined) ? e.value : actionVals[j][0];
        var mAction = normalizeActionValue(mRawVal);
        if (!mAction) continue;
        var mVals = missingDisp[j];
        var plName = String(mVals[0] || '');
        var mUrl = String(mVals[5] || '');
        var mVidId = extractVideoIdFromUrl(mUrl);
        var mStatus = String(mVals[6] || 'Hidden');
        var mNotes = missingCols >= 11 ? String(mVals[10] || '') : '';
        var alertKey = '';

        // Locate and remove matching non-Active row on the source playlist tab
        var plSheet = plName ? ss.getSheetByName(plName) : null;
        if (plSheet && isGoneTubePlaylistSheet(plSheet) && plSheet.getLastRow() >= 2) {
          var plCols = Math.min(Math.max(plSheet.getLastColumn(), VISIBLE_PLAYLIST_COLS), TOTAL_PLAYLIST_COLS);
          var plRows = plSheet.getRange(2, 1, plSheet.getLastRow() - 1, plCols).getDisplayValues();
          for (var p = plRows.length - 1; p >= 0; p--) {
            var pRow = plRows[p];
            var pStatus = String(pRow[5] || '');
            if (pStatus === 'Active') continue;
            var pUrl = String(pRow[4] || '');
            var pVidId = extractVideoIdFromUrl(pUrl);
            var isMatch = (mVidId && pVidId && mVidId === pVidId) || (mUrl && pUrl === mUrl);
            if (!isMatch) continue;
            if (!mNotes && pRow[9]) mNotes = String(pRow[9]);
            if (plCols >= 11 && pRow[10]) alertKey = String(pRow[10]);
            if (!deletesByTab[plName]) deletesByTab[plName] = { sheet: plSheet, rows: [] };
            var absRow = p + 2;
            if (deletesByTab[plName].rows.indexOf(absRow) === -1) {
              deletesByTab[plName].rows.push(absRow);
            }
            break;
          }
        }

        rowsToArchive.push([
          plName,
          mVals[1],
          mVals[2],
          mVals[3],
          cleanDurationText(mVals[4]),
          mUrl,
          mStatus || 'Hidden',
          mAction,
          today,
          mNotes,
          alertKey
        ]);
      }

      if (rowsToArchive.length > 0) {
        appendRowsToArchive(ss, rowsToArchive);
        var tabKeys = Object.keys(deletesByTab);
        for (var t = 0; t < tabKeys.length; t++) {
          var entry = deletesByTab[tabKeys[t]];
          entry.rows.sort(function (a, b) { return b - a; });
          for (var rIdx = 0; rIdx < entry.rows.length; rIdx++) {
            entry.sheet.deleteRow(entry.rows[rIdx]);
          }
        }
        rebuildMissingVideosTab(ss);
      }
    }
  } finally {
    if (lock) {
      try {
        lock.releaseLock();
      } catch (releaseErr) {
        // Ignore lock release errors
      }
    }
  }
}

function doGet() {
  return jsonResponse({
    ok: true,
    app: 'GoneTube'
  });
}

function doPost(e) {
  var lock = null;
  try {
    var rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(rawBody);

    // S1/C2: Fail closed when secret key is blank or does not match
    if (!GONETUBE_SECRET_KEY) {
      return jsonResponse({
        ok: false,
        error: 'Setup incomplete: secret key is missing in Code.gs. Copy Code.gs from inside GoneTube and deploy a new version.'
      });
    }
    if (String(payload.secretKey || '') !== GONETUBE_SECRET_KEY) {
      return jsonResponse({
        ok: false,
        error: 'Unauthorized: secret key mismatch. Copy Code.gs from inside GoneTube and deploy a new version.'
      });
    }

    // C1: Use ScriptLock (DocumentLock can be null in Web App execution context)
    if (typeof LockService !== 'undefined' && typeof LockService.getScriptLock === 'function') {
      lock = LockService.getScriptLock();
      if (lock) lock.waitLock(30000);
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) {
      return jsonResponse({
        ok: false,
        error: 'Could not access bound spreadsheet. Deploy Code.gs from Extensions -> Apps Script inside your Google Sheet.'
      });
    }

    if (payload.action === 'ping') {
      return jsonResponse({
        ok: true,
        app: 'GoneTube',
        scriptVersion: GONETUBE_SCRIPT_VERSION,
        authEnabled: true,
        spreadsheetName: ss.getName(),
        spreadsheetUrl: ss.getUrl()
      });
    }

    if (payload.action === 'sync_playlist') {
      var result = syncPlaylistToSheet(ss, payload);
      return jsonResponse({
        ok: true,
        app: 'GoneTube',
        scriptVersion: GONETUBE_SCRIPT_VERSION,
        authEnabled: true,
        spreadsheetName: ss.getName(),
        spreadsheetUrl: ss.getUrl(),
        tabName: result.tabName,
        rowCount: result.rowCount,
        missingCount: result.missingCount,
        resolvedItems: result.resolvedItems || [],
        replacedVideoIds: (result.resolvedItems || []).map(function (r) { return r.videoId; })
      });
    }

    return jsonResponse({ ok: false, error: 'Unknown action: ' + payload.action });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    if (lock) {
      try {
        lock.releaseLock();
      } catch (releaseErr) {
        // Ignore lock release errors
      }
    }
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function todayDateString() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'UTC', 'yyyy-MM-dd');
}

function sanitizeTabName(rawTitle, playlistId) {
  var clean = String(rawTitle || playlistId || 'Playlist')
    .replace(/[\[\]\*\?\/\\:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || clean === MISSING_TAB_NAME || clean === ARCHIVE_TAB_NAME) {
    clean = 'Playlist ' + String(playlistId || '').slice(0, 12);
  }
  return clean.slice(0, 90);
}

function findUniqueTabName(ss, baseName, ignoreSheet) {
  var candidate = baseName;
  var suffix = 2;
  while (true) {
    var existing = ss.getSheetByName(candidate);
    if (!existing || (ignoreSheet && existing === ignoreSheet)) {
      return candidate;
    }
    candidate = baseName.slice(0, 84) + ' (' + suffix + ')';
    suffix++;
  }
}

function findOrCreatePlaylistSheet(ss, playlistId, rawTitle) {
  var desiredName = sanitizeTabName(rawTitle, playlistId);
  var sheets = ss.getSheets();

  // 1. Primary lookup by developer metadata playlistId (B4 & B9)
  for (var i = 0; i < sheets.length; i++) {
    if (getSheetMetaValue(sheets[i], META_KEY_PLAYLIST_ID) === String(playlistId)) {
      var owned = sheets[i];
      if (owned.getName() !== desiredName) {
        var uniqueRenamed = findUniqueTabName(ss, desiredName, owned);
        owned.setName(uniqueRenamed);
      }
      setSheetMetaValue(owned, META_KEY_ROLE, 'playlist');
      return owned;
    }
  }

  // 2. v1.2.1 adoption: adopt an unmarked tab ONLY if its name matches AND row 1 matches GoneTube headers
  var byName = ss.getSheetByName(desiredName);
  if (byName && !getSheetMetaValue(byName, META_KEY_PLAYLIST_ID) && hasExactPlaylistHeaders(byName)) {
    setSheetMetaValue(byName, META_KEY_ROLE, 'playlist');
    setSheetMetaValue(byName, META_KEY_PLAYLIST_ID, String(playlistId));
    return byName;
  }

  // 3. Create a brand new tab with a unique name so user tabs or same-named playlists are never overwritten
  var newName = findUniqueTabName(ss, desiredName, null);
  var created = ss.insertSheet(newName);
  setSheetMetaValue(created, META_KEY_ROLE, 'playlist');
  setSheetMetaValue(created, META_KEY_PLAYLIST_ID, String(playlistId));
  return created;
}

function extractVideoIdFromUrl(url) {
  var str = String(url || '');
  var match = str.match(/[?&]v=([A-Za-z0-9_-]{6,})/);
  return match ? match[1] : '';
}

function escapeFormulaText(text) {
  return String(text || '').replace(/"/g, '""');
}

/**
 * B5/C16: Neutralizes spreadsheet formula injection (including leading whitespace/control chars).
 */
function sanitizeCellText(text) {
  var str = String(text || '');
  if (/^[\s]*[=+\-@]/.test(str) || /^[\t\r\n]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function sanitizeNumberOrText(val) {
  if (typeof val === 'number' && isFinite(val)) return val;
  var n = Number(val);
  if (String(val || '').trim() !== '' && isFinite(n)) return n;
  return sanitizeCellText(val);
}

function cleanDurationText(raw) {
  var str = String(raw || '').trim();
  if (/1899/.test(str)) return '';
  return sanitizeCellText(str);
}

/**
 * C14: Expands sheet grid before writing so 1,000+ row playlists never throw out-of-bounds errors.
 */
function ensureSheetCapacity(sheet, minRows, minCols) {
  if (!sheet) return;
  if (typeof sheet.getMaxRows === 'function' && typeof sheet.insertRowsAfter === 'function') {
    var maxR = sheet.getMaxRows();
    if (maxR < minRows) {
      sheet.insertRowsAfter(Math.max(1, maxR), minRows - maxR);
    }
  }
  if (typeof sheet.getMaxColumns === 'function' && typeof sheet.insertColumnsAfter === 'function') {
    var maxC = sheet.getMaxColumns();
    if (maxC < minCols) {
      sheet.insertColumnsAfter(Math.max(1, maxC), minCols - maxC);
    }
  }
}

function clearExistingFilter(sheet) {
  var existingFilter = sheet.getFilter();
  if (existingFilter) {
    existingFilter.remove();
  }
}

function clearManagedColumns(sheet, colCount) {
  ensureSheetCapacity(sheet, 2, colCount);
  var rowsToClear = Math.max(2, sheet.getLastRow());
  var range = sheet.getRange(1, 1, rowsToClear, colCount);
  range.clearContent();
  range.clearFormat();
  if (typeof range.clearDataValidations === 'function') {
    range.clearDataValidations();
  }
}

function styleHeaderRow(sheet, headers, bgColor, widths, alignments) {
  ensureSheetCapacity(sheet, 2, headers.length);
  var headerRange = sheet.getRange(1, 1, 1, headers.length);
  headerRange.setValues([headers]);
  headerRange
    .setFontWeight('bold')
    .setFontSize(10)
    .setBackground(bgColor)
    .setFontColor('#ffffff')
    .setVerticalAlignment('middle')
    .setHorizontalAlignments([alignments]);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);

  for (var c = 0; c < widths.length; c++) {
    sheet.setColumnWidth(c + 1, widths[c]);
  }
}

function hideKeyColumn(sheet, colIndex) {
  try {
    if (typeof sheet.hideColumns === 'function') {
      sheet.hideColumns(colIndex);
    }
  } catch (err) {
    // Ignore if hideColumns is unavailable
  }
}

function isAdoptableArchiveSheet(sheet) {
  if (!sheet) return false;
  if (getSheetMetaValue(sheet, META_KEY_ROLE) === 'archive') return true;
  if (sheet.getLastRow() === 0) return true;
  return hasExactHeadersPrefix(sheet, ARCHIVE_HEADERS, 7);
}

function findOwnedArchiveSheet(ss) {
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (getSheetMetaValue(sheets[i], META_KEY_ROLE) === 'archive') {
      return sheets[i];
    }
  }
  var byName = ss.getSheetByName(ARCHIVE_TAB_NAME);
  if (byName && isAdoptableArchiveSheet(byName)) {
    return byName;
  }
  return null;
}

function ensureArchiveSheet(ss) {
  var archiveSheet = findOwnedArchiveSheet(ss);
  if (!archiveSheet) {
    var uniqueArchiveName = findUniqueTabName(ss, ARCHIVE_TAB_NAME, null);
    archiveSheet = ss.insertSheet(uniqueArchiveName);
    styleHeaderRow(
      archiveSheet,
      ARCHIVE_HEADERS,
      '#334155',
      SUMMARY_WIDTHS,
      ['left', 'center', 'left', 'left', 'center', 'left', 'center', 'center', 'center', 'left', 'left']
    );
  } else {
    ensureSheetCapacity(archiveSheet, 2, TOTAL_ARCHIVE_COLS);
    var colCount = Math.max(archiveSheet.getLastColumn(), TOTAL_ARCHIVE_COLS);
    var existingHeader = archiveSheet.getRange(1, 1, 1, Math.min(colCount, TOTAL_ARCHIVE_COLS)).getDisplayValues()[0];
    if (String(existingHeader[7] || '') !== 'Resolution' || String(existingHeader[10] || '') !== 'Alert Key') {
      styleHeaderRow(
        archiveSheet,
        ARCHIVE_HEADERS,
        '#334155',
        SUMMARY_WIDTHS,
        ['left', 'center', 'left', 'left', 'center', 'left', 'center', 'center', 'center', 'left', 'left']
      );
    }
  }
  setSheetMetaValue(archiveSheet, META_KEY_ROLE, 'archive');
  hideKeyColumn(archiveSheet, TOTAL_ARCHIVE_COLS);
  return archiveSheet;
}

function appendRowsToArchive(ss, archiveRows) {
  if (!archiveRows || archiveRows.length === 0) return;
  var archiveSheet = ensureArchiveSheet(ss);
  var startRow = Math.max(2, archiveSheet.getLastRow() + 1);
  ensureSheetCapacity(archiveSheet, startRow + archiveRows.length - 1, TOTAL_ARCHIVE_COLS);

  // B5/C16: sanitize all user-controlled text columns right before writing
  var safeRows = [];
  for (var i = 0; i < archiveRows.length; i++) {
    var r = archiveRows[i];
    safeRows.push([
      sanitizeCellText(r[0] || ''),       // Playlist
      sanitizeNumberOrText(r[1]),         // No.
      sanitizeCellText(r[2] || ''),       // Video Title
      sanitizeCellText(r[3] || ''),       // Channel
      cleanDurationText(r[4] || ''),      // Length
      sanitizeCellText(r[5] || ''),       // URL
      sanitizeCellText(r[6] || ''),       // Original Status
      sanitizeCellText(r[7] || ''),       // Resolution
      sanitizeCellText(r[8] || ''),       // Archived Date
      sanitizeCellText(r[9] || ''),       // Notes
      sanitizeCellText(r[10] || '')       // Alert Key (hidden)
    ]);
  }

  var range = archiveSheet.getRange(startRow, 1, safeRows.length, TOTAL_ARCHIVE_COLS);
  archiveSheet.getRange(startRow, 5, safeRows.length, 1).setNumberFormat('@');
  archiveSheet.getRange(startRow, 9, safeRows.length, 1).setNumberFormat('@');
  archiveSheet.getRange(startRow, 11, safeRows.length, 1).setNumberFormat('@');

  range.setValues(safeRows);

  var aligns = [];
  var bgs = [];
  for (var j = 0; j < safeRows.length; j++) {
    aligns.push(['left', 'center', 'left', 'left', 'center', 'left', 'center', 'center', 'center', 'left', 'left']);
    var rowBg = ((startRow + j) % 2 === 0) ? '#ffffff' : '#f8fafc';
    bgs.push(new Array(TOTAL_ARCHIVE_COLS).fill(rowBg));
  }
  range
    .setBackgrounds(bgs)
    .setFontColor('#334155')
    .setVerticalAlignment('middle')
    .setHorizontalAlignments(aligns)
    .setBorder(false, false, true, false, false, false, '#e5e7eb', SpreadsheetApp.BorderStyle.SOLID);

  archiveSheet.setRowHeights(startRow, safeRows.length, 28);
  hideKeyColumn(archiveSheet, TOTAL_ARCHIVE_COLS);
}

function archiveSingleRow(sheet, rowIndex, resolution) {
  var ss = sheet.getParent();
  var colsToRead = Math.min(Math.max(sheet.getLastColumn(), VISIBLE_PLAYLIST_COLS), TOTAL_PLAYLIST_COLS);
  var vals = sheet.getRange(rowIndex, 1, 1, colsToRead).getDisplayValues()[0];
  var status = String(vals[5] || '');
  if (status === 'Active') {
    sheet.getRange(rowIndex, 9).clearContent();
    return;
  }

  var archiveRow = [
    sheet.getName(),
    vals[0],
    vals[1],
    vals[2],
    cleanDurationText(vals[3]),
    vals[4],
    status || 'Hidden',
    resolution || 'Replaced',
    todayDateString(),
    vals[9] || '',
    colsToRead >= 11 ? (vals[10] || '') : ''
  ];

  appendRowsToArchive(ss, [archiveRow]);
  sheet.deleteRow(rowIndex);
  rebuildMissingVideosTab(ss);
}

function readExistingStateByVideoId(sheet) {
  var map = {};
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return map;

  var numCols = Math.min(sheet.getLastColumn(), TOTAL_PLAYLIST_COLS);
  var rawValues = sheet.getRange(2, 1, lastRow - 1, numCols).getValues();
  var dispValues = sheet.getRange(2, 1, lastRow - 1, numCols).getDisplayValues();
  for (var i = 0; i < rawValues.length; i++) {
    var raw = rawValues[i];
    var disp = dispValues[i];
    var vid = extractVideoIdFromUrl(disp[4]);
    if (!vid) continue;
    map[vid] = {
      title: disp[1] || '',
      channel: disp[2] || '',
      length: cleanDurationText(disp[3]),
      status: disp[5] || '',
      lastSeen: disp[6] || '',
      action: normalizeActionValue(raw[8]),
      notes: disp[9] || '',
      alertKey: numCols >= 11 ? String(disp[10] || '').trim() : ''
    };
  }
  return map;
}

/**
 * Reads Archive entries indexed by Alert Key (B2/B7) plus legacy tabName+videoId fallback.
 * C3: Only reads GoneTube-owned Archive tabs, never unrelated user Archive tabs.
 */
function readArchivedIndex(ss, tabName, playlistId) {
  var index = { byKey: {}, legacyByVid: {} };
  var archiveSheet = findOwnedArchiveSheet(ss);
  if (!archiveSheet) return index;

  var lastRow = archiveSheet.getLastRow();
  if (lastRow < 2) return index;

  var cols = Math.min(archiveSheet.getLastColumn(), TOTAL_ARCHIVE_COLS);
  var values = archiveSheet.getRange(2, 1, lastRow - 1, cols).getDisplayValues();
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var rowTab = String(row[0] || '');
    var vid = extractVideoIdFromUrl(row[5]);
    var res = normalizeActionValue(row[7]);
    var archivedDate = String(row[8] || '').trim();
    var alertKey = cols >= 11 ? String(row[10] || '').trim() : '';

    if (alertKey) {
      // Exact key match (survives playlist renames cleanly because key starts with playlistId|)
      if (!playlistId || alertKey.indexOf(String(playlistId) + '|') === 0) {
        index.byKey[alertKey] = {
          resolution: res || 'Replaced',
          archivedDate: archivedDate
        };
      }
    } else if (vid && rowTab === tabName) {
      // Legacy v1.2.1 Archive row with no Alert Key
      index.legacyByVid[vid] = {
        resolution: res || 'Replaced',
        archivedDate: archivedDate
      };
    }
  }
  return index;
}

function syncPlaylistToSheet(ss, payload) {
  var playlist = payload.playlist || {};
  var playlistId = String(playlist.id || '').trim();
  if (!playlistId) {
    throw new Error('Missing playlist ID in sync payload.');
  }
  var rows = Array.isArray(payload.rows) ? payload.rows : [];

  // Save notes typed on "Missing Videos" before tabs are renamed or rebuilt
  carryMissingNotesToPlaylists(ss);

  // B4 & B9: locate owned tab by playlistId (or safely adopt matching v1.2.1 tab / create unique tab)
  var sheet = findOrCreatePlaylistSheet(ss, playlistId, playlist.title);
  var tabName = sheet.getName();

  // Preserve user actions, notes, and archived rows from prior runs BEFORE clearing
  var prevByVid = readExistingStateByVideoId(sheet);
  var archivedIndex = readArchivedIndex(ss, tabName, playlistId);
  var resolvedItems = [];
  var seenResolved = {};
  var newlyArchivedRows = [];
  var today = todayDateString();

  var playlistAlignments = [
    'center', // No.
    'left',   // Video Title
    'left',   // Channel
    'center', // Length
    'left',   // URL
    'center', // Status
    'center', // Last Seen
    'center', // Find Alternative
    'center', // Action
    'left',   // Notes
    'left'    // Alert Key (hidden)
  ];

  var outValues = [];
  var rowColors = [];
  var fontColors = [];
  var fontWeights = [];
  var aligns = [];
  var altFormulas = [];
  var actionRowOffsets = [];

  for (var i = 0; i < rows.length; i++) {
    var item = rows[i];
    var vid = item.videoId || extractVideoIdFromUrl(item.url);
    var prev = prevByVid[vid] || null;
    var status = item.status || 'Active';
    var alertKey = String(item.alertKey || '').trim();

    // B2 & B7: match Archive ONLY by exact alertKey (or safe legacy date match when no key exists)
    var matchedArchive = null;
    var matchedLegacy = false;
    if (status !== 'Active') {
      if (alertKey && archivedIndex.byKey[alertKey]) {
        matchedArchive = archivedIndex.byKey[alertKey];
      } else if (vid && archivedIndex.legacyByVid[vid]) {
        var leg = archivedIndex.legacyByVid[vid];
        var alertDate = String(item.alertDate || '').trim();
        var canApplyLegacy = !item.hasReopenedAt && (!leg.archivedDate || !alertDate || alertDate <= leg.archivedDate);
        if (canApplyLegacy) {
          matchedArchive = leg;
          matchedLegacy = true;
        }
      }
    }

    if (matchedArchive && status !== 'Active') {
      var dedupeKey = alertKey || vid;
      if (dedupeKey && !seenResolved[dedupeKey]) {
        seenResolved[dedupeKey] = true;
        resolvedItems.push({
          videoId: vid,
          resolution: matchedArchive.resolution,
          alertKey: matchedLegacy ? '' : alertKey,
          archivedDate: matchedArchive.archivedDate,
          legacyArchive: matchedLegacy
        });
      }
      continue;
    }

    // Only carry over a sheet Action from prev if the alertKey still matches (or prev had no key)
    var prevActionValid =
      prev &&
      prev.action &&
      (!prev.alertKey || !alertKey || prev.alertKey === alertKey);

    var sheetAction =
      (prevActionValid ? prev.action : '') ||
      normalizeActionValue(item.resolutionAction) ||
      (item.replaced === true ? 'Replaced' : '');

    if (status === 'Active') {
      sheetAction = '';
    }

    var notes = (prev && prev.notes) ? prev.notes : (item.notes || '');
    var lastSeen = item.lastSeen || (prev ? prev.lastSeen : '');
    var lengthStr = cleanDurationText(item.length || (prev ? prev.length : ''));

    // Auto-archive any resolved non-Active row cleanly
    if (sheetAction && status !== 'Active') {
      var resDedupe = alertKey || vid;
      if (resDedupe && !seenResolved[resDedupe]) {
        seenResolved[resDedupe] = true;
        resolvedItems.push({
          videoId: vid,
          resolution: sheetAction,
          alertKey: alertKey,
          archivedDate: today,
          legacyArchive: false
        });
      }
      newlyArchivedRows.push([
        tabName,
        item.no || (i + 1),
        item.title || '',
        item.channel || '',
        lengthStr,
        item.url || '',
        status,
        sheetAction,
        today,
        notes,
        alertKey
      ]);
      continue;
    }

    var rowIdx = outValues.length;
    outValues.push([
      sanitizeNumberOrText(item.no || (i + 1)),
      sanitizeCellText(item.title || ''),
      sanitizeCellText(item.channel || ''),
      lengthStr,
      sanitizeCellText(item.url || ''),
      sanitizeCellText(status),
      sanitizeCellText(lastSeen),
      '', // Find Alternative formula written below
      '', // Action dropdown applied below on non-Active rows
      sanitizeCellText(notes),
      sanitizeCellText(alertKey)
    ]);

    if (status !== 'Active') {
      actionRowOffsets.push(rowIdx);
    }

    if (status !== 'Active' && item.findAlternativeUrl) {
      var label = item.findAlternativeLabel || 'Search YT';
      altFormulas.push([
        '=HYPERLINK("' + escapeFormulaText(item.findAlternativeUrl) + '", "' + escapeFormulaText(label) + '")'
      ]);
    } else {
      altFormulas.push(['']);
    }

    var baseBg = (rowIdx % 2 === 0) ? '#ffffff' : '#f8fafc';
    if (status === 'Private') baseBg = '#fffdf2';
    else if (status !== 'Active') baseBg = '#fff5f5';

    var rowBgArr = new Array(TOTAL_PLAYLIST_COLS).fill(baseBg);
    var rowFgArr = new Array(TOTAL_PLAYLIST_COLS).fill('#111827');
    var rowWtArr = new Array(TOTAL_PLAYLIST_COLS).fill('normal');

    if (status === 'Active') {
      rowBgArr[5] = '#dcfce7';
      rowFgArr[5] = '#166534';
      rowWtArr[5] = 'bold';
    } else if (status === 'Private') {
      rowBgArr[5] = '#fef3c7';
      rowFgArr[5] = '#92400e';
      rowWtArr[5] = 'bold';
    } else {
      rowBgArr[5] = '#fee2e2';
      rowFgArr[5] = '#991b1b';
      rowWtArr[5] = 'bold';
    }

    rowColors.push(rowBgArr);
    fontColors.push(rowFgArr);
    fontWeights.push(rowWtArr);
    aligns.push(playlistAlignments);
  }

  // C14: Ensure grid capacity BEFORE clearing or writing
  ensureSheetCapacity(sheet, Math.max(2, outValues.length + 1), TOTAL_PLAYLIST_COLS);

  // B4: Clear ONLY GoneTube's managed columns (1..11) AFTER building all output rows
  clearExistingFilter(sheet);
  clearManagedColumns(sheet, TOTAL_PLAYLIST_COLS);
  styleHeaderRow(sheet, PLAYLIST_HEADERS, '#181b23', PLAYLIST_WIDTHS, playlistAlignments);
  hideKeyColumn(sheet, TOTAL_PLAYLIST_COLS);

  if (newlyArchivedRows.length > 0) {
    appendRowsToArchive(ss, newlyArchivedRows);
  }

  if (outValues.length > 0) {
    sheet.getRange(2, 4, outValues.length, 1).setNumberFormat('@');
    sheet.getRange(2, 7, outValues.length, 1).setNumberFormat('@');
    sheet.getRange(2, 11, outValues.length, 1).setNumberFormat('@');

    var dataRange = sheet.getRange(2, 1, outValues.length, TOTAL_PLAYLIST_COLS);
    dataRange
      .setValues(outValues)
      .setBackgrounds(rowColors)
      .setFontColors(fontColors)
      .setFontWeights(fontWeights)
      .setVerticalAlignment('middle')
      .setHorizontalAlignments(aligns)
      .setBorder(false, false, true, false, false, false, '#e5e7eb', SpreadsheetApp.BorderStyle.SOLID);

    sheet.setRowHeights(2, outValues.length, 28);
    sheet.getRange(2, 8, altFormulas.length, 1).setFormulas(altFormulas);

    // C22: Apply Action dropdowns in a single batched setDataValidations call
    if (actionRowOffsets.length > 0) {
      var actionRule = SpreadsheetApp.newDataValidation()
        .requireValueInList(ACTION_CHOICES, true)
        .setAllowInvalid(false)
        .build();
      var actionColRange = sheet.getRange(2, 9, outValues.length, 1);
      if (typeof actionColRange.setDataValidations === 'function') {
        var rulesMatrix = [];
        for (var rIdx = 0; rIdx < outValues.length; rIdx++) {
          rulesMatrix.push([null]);
        }
        for (var k = 0; k < actionRowOffsets.length; k++) {
          rulesMatrix[actionRowOffsets[k]][0] = actionRule;
        }
        actionColRange.setDataValidations(rulesMatrix);
      } else {
        for (var k2 = 0; k2 < actionRowOffsets.length; k2++) {
          sheet.getRange(2 + actionRowOffsets[k2], 9).setDataValidation(actionRule);
        }
      }
    }

    // C5: Include hidden column K (Alert Key) in filter range so sorting keeps keys aligned with rows
    sheet.getRange(1, 1, outValues.length + 1, TOTAL_PLAYLIST_COLS).createFilter();
  }

  var missingCount = rebuildMissingVideosTab(ss);
  return {
    tabName: tabName,
    rowCount: rows.length,
    missingCount: missingCount,
    resolvedItems: resolvedItems
  };
}

function isAdoptableMissingSheet(sheet) {
  if (!sheet) return false;
  if (getSheetMetaValue(sheet, META_KEY_ROLE) === 'missing') return true;
  if (sheet.getLastRow() === 0) return true;
  return hasExactHeadersPrefix(sheet, MISSING_HEADERS, 7);
}

/**
 * Collects every non-Active, unresolved row from GoneTube-owned playlist tabs into "Missing Videos".
 * B4/C3: skips user-owned tabs and protects unrelated Missing Videos tabs. B5/C16: sanitizes all cells.
 */
function rebuildMissingVideosTab(ssArg) {
  var ss = ssArg || SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();
  carryMissingNotesToPlaylists(ss);
  var missingSheet = null;
  for (var m = 0; m < sheets.length; m++) {
    if (getSheetMetaValue(sheets[m], META_KEY_ROLE) === 'missing') {
      missingSheet = sheets[m];
      break;
    }
  }
  if (!missingSheet) {
    var byName = ss.getSheetByName(MISSING_TAB_NAME);
    if (byName && isAdoptableMissingSheet(byName)) {
      missingSheet = byName;
    }
  }
  if (!missingSheet) {
    var uniqueMissingName = findUniqueTabName(ss, MISSING_TAB_NAME, null);
    missingSheet = ss.insertSheet(uniqueMissingName, 0);
  }
  setSheetMetaValue(missingSheet, META_KEY_ROLE, 'missing');

  var collectedValues = [];
  var collectedFormulas = [];
  var collectedColors = [];
  var collectedFg = [];
  var collectedWt = [];
  var collectedAlign = [];

  var missingAlignments = [
    'left',   // Playlist
    'center', // No.
    'left',   // Video Title
    'left',   // Channel
    'center', // Length
    'left',   // URL
    'center', // Status
    'center', // Last Seen
    'center', // Find Alternative
    'center', // Action
    'left'    // Notes
  ];

  for (var s = 0; s < sheets.length; s++) {
    var sh = sheets[s];
    if (!isGoneTubePlaylistSheet(sh)) continue;

    var lastRow = sh.getLastRow();
    if (lastRow < 2 || sh.getLastColumn() < VISIBLE_PLAYLIST_COLS) continue;

    var disp = sh.getRange(2, 1, lastRow - 1, VISIBLE_PLAYLIST_COLS).getDisplayValues();
    var raw = sh.getRange(2, 9, lastRow - 1, 1).getValues();
    var formulas = sh.getRange(2, 8, lastRow - 1, 1).getFormulas();

    for (var i = 0; i < disp.length; i++) {
      var r = disp[i];
      var status = String(r[5] || '');
      var action = normalizeActionValue(raw[i][0]);
      if (status && status !== 'Active' && !action) {
        collectedValues.push([
          sanitizeCellText(sh.getName()),
          sanitizeNumberOrText(r[0]),
          sanitizeCellText(r[1] || ''),
          sanitizeCellText(r[2] || ''),
          cleanDurationText(r[3]),
          sanitizeCellText(r[4] || ''),
          sanitizeCellText(status),
          sanitizeCellText(r[6] || ''),
          '',
          '',
          sanitizeCellText(r[9] || '')
        ]);
        collectedFormulas.push([formulas[i][0] || '']);

        var baseBg = status === 'Private' ? '#fffdf2' : '#fff5f5';
        var bgArr = new Array(MISSING_HEADERS.length).fill(baseBg);
        var fgArr = new Array(MISSING_HEADERS.length).fill('#111827');
        var wtArr = new Array(MISSING_HEADERS.length).fill('normal');
        bgArr[6] = status === 'Private' ? '#fef3c7' : '#fee2e2';
        fgArr[6] = status === 'Private' ? '#92400e' : '#991b1b';
        wtArr[6] = 'bold';

        collectedColors.push(bgArr);
        collectedFg.push(fgArr);
        collectedWt.push(wtArr);
        collectedAlign.push(missingAlignments);
      }
    }
  }

  ensureSheetCapacity(missingSheet, Math.max(2, collectedValues.length + 1), MISSING_HEADERS.length);
  clearExistingFilter(missingSheet);
  clearManagedColumns(missingSheet, MISSING_HEADERS.length);
  styleHeaderRow(missingSheet, MISSING_HEADERS, '#991b1b', MISSING_WIDTHS, missingAlignments);

  if (collectedValues.length > 0) {
    missingSheet.getRange(2, 5, collectedValues.length, 1).setNumberFormat('@');
    missingSheet.getRange(2, 8, collectedValues.length, 1).setNumberFormat('@');

    var range = missingSheet.getRange(2, 1, collectedValues.length, MISSING_HEADERS.length);
    range
      .setValues(collectedValues)
      .setBackgrounds(collectedColors)
      .setFontColors(collectedFg)
      .setFontWeights(collectedWt)
      .setVerticalAlignment('middle')
      .setHorizontalAlignments(collectedAlign)
      .setBorder(false, false, true, false, false, false, '#e5e7eb', SpreadsheetApp.BorderStyle.SOLID);

    missingSheet.setRowHeights(2, collectedValues.length, 28);
    missingSheet.getRange(2, 9, collectedFormulas.length, 1).setFormulas(collectedFormulas);

    var missingActionRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(ACTION_CHOICES, true)
      .setAllowInvalid(false)
      .build();
    missingSheet.getRange(2, 10, collectedValues.length, 1).setDataValidation(missingActionRule);
  } else {
    missingSheet
      .getRange(2, 1)
      .setValue('All tracked videos are active or archived.')
      .setFontColor('#64748b');
    missingSheet.setRowHeight(2, 28);
  }

  return collectedValues.length;
}

/**
 * Manual fallback: moves any non-Active rows with Action set ("Replaced", "Removed by Me", "Dismissed")
 * from GoneTube-owned playlist tabs to Archive. C15: never archives Active rows.
 */
function archiveReplacedRows() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();
  var movedCount = 0;
  carryMissingNotesToPlaylists(ss);
  var today = todayDateString();

  for (var s = 0; s < sheets.length; s++) {
    var sh = sheets[s];
    if (!isGoneTubePlaylistSheet(sh)) continue;

    var lastRow = sh.getLastRow();
    if (lastRow < 2 || sh.getLastColumn() < VISIBLE_PLAYLIST_COLS) continue;

    var colsToRead = Math.min(sh.getLastColumn(), TOTAL_PLAYLIST_COLS);
    var disp = sh.getRange(2, 1, lastRow - 1, colsToRead).getDisplayValues();
    var raw = sh.getRange(2, 9, lastRow - 1, 1).getValues();
    var rowsToDelete = [];
    var rowsToArchive = [];

    for (var i = 0; i < disp.length; i++) {
      var r = disp[i];
      var action = normalizeActionValue(raw[i][0]);
      if (!action) continue;
      var status = String(r[5] || '');
      if (status === 'Active') {
        sh.getRange(i + 2, 9).clearContent();
        continue;
      }
      rowsToArchive.push([
        sh.getName(),
        r[0],
        r[1],
        r[2],
        cleanDurationText(r[3]),
        r[4],
        status || 'Hidden',
        action,
        today,
        r[9] || '',
        colsToRead >= 11 ? (r[10] || '') : ''
      ]);
      rowsToDelete.push(i + 2);
    }

    if (rowsToArchive.length > 0) {
      appendRowsToArchive(ss, rowsToArchive);
      for (var d = rowsToDelete.length - 1; d >= 0; d--) {
        sh.deleteRow(rowsToDelete[d]);
      }
      movedCount += rowsToArchive.length;
    }
  }

  rebuildMissingVideosTab(ss);
  SpreadsheetApp.getUi().alert('Moved ' + movedCount + ' resolved video(s) to the Archive tab.');
}
