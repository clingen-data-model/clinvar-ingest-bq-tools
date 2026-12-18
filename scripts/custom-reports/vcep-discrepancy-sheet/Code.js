/**
 * VCEP Discrepancy Report: script bound to the CvC review Google Sheet.
 *
 * Loads `variation_tracker.vcep_discrepancy_report_cvc` into the Report tab, works out
 * whether that data is stale, and refreshes it on request or on a daily trigger.
 *
 * The SQL lives in clinvar-ingest-bq-tools:
 *   scripts/custom-reports/vcep-discrepancy-report-proc.sql
 * Deploy this script with clasp from scripts/custom-reports/vcep-discrepancy-sheet/
 * (see README.md there).
 *
 * Staleness has two levels:
 *   rebuild  The BigQuery table holds a different ClinVar release from the one the
 *            sheet should show (the latest, or the release in effect on the Status
 *            tab's "Report as of date"). Calls the rebuild procedure, then reloads.
 *   reload   The table is right but the sheet is behind it, or the CvC columns in the
 *            view (annotations, reviews, submissions, joined live) no longer match what
 *            the sheet loaded. Reloads only.
 *
 * Report columns: A and B (cvc_review_status, cvc_review_notes) come from the view, C
 * (curator_notes) is typed by curators and kept across reloads, and the rest come
 * from the view.
 */

const CONFIG = {
  PROJECT_ID: 'clingen-dev',
  REBUILD_PROC: 'variation_tracker.vcep_discrepancy_report_rebuild',
  TABLE: { datasetId: 'variation_tracker', tableId: 'vcep_discrepancy_report' },
  VIEW: 'variation_tracker.vcep_discrepancy_report_cvc',
  // Report tab row order. other_scv last so ties always come back in the same order.
  ORDER_BY: 'vcep_submitter, vcep_scv, other_submitter, other_scv',

  // true: the daily trigger refreshes stale data itself. false: it only updates the Status tab.
  AUTO_REFRESH: true,
  DAILY_CHECK_HOUR: 6,

  JOB_TIMEOUT_MS: 5 * 60 * 1000,
  WRITE_CHUNK_ROWS: 500,
  MAX_CELL_CHARS: 50000,

  TABS: {
    README: 'README',
    REPORT: 'Report',
    STATUS: 'Status',
    LOG: 'Refresh Log',
    DROPPED: 'Dropped Reviews',
    // Hidden. The curator columns as they were just before the last Report tab write.
    BACKUP: 'Curator Notes Backup',
  },

  // The view's first columns: the CvC status of the other SCV, filled in at every load.
  CVC_STATUS_COLUMNS: ['cvc_review_status', 'cvc_review_notes'],
  // Columns curators fill in, placed right after CVC_STATUS_COLUMNS. The only Report
  // columns kept across refreshes, matched on the VCEP and other SCV accessions
  // (version ignored).
  CURATOR_COLUMNS: ['curator_notes'],
  // Before issue #59, curators typed cvc_review_status and cvc_review_notes by hand. A
  // Report tab still in that layout (no curator_notes column) has them carried into
  // curator_notes at the next load.
  LEGACY_CURATOR_COLUMNS: ['cvc_review_status', 'cvc_review_notes'],
};

// Status tab layout: label in column A, value in B, detail in C.
const STATUS_ROWS = {
  asOf: 2,
  needed: 4,
  targetRelease: 5,
  tableRelease: 6,
  tableBuiltAt: 7,
  sheetRelease: 8,
  sheetLoadedAt: 9,
  sheetRows: 10,
  latestCvc: 11,
  lastChecked: 12,
  dailyCheck: 13,
};


// ============================================================================
// Menu
// ============================================================================

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('VCEP Report')
    .addItem('Check whether a refresh is needed', 'menuCheck')
    .addItem('Refresh now', 'menuRefresh')
    .addSeparator()
    .addItem('Turn on daily check', 'setupDailyTrigger')
    .addItem('Turn off daily check', 'removeDailyTrigger')
    .addSeparator()
    .addItem('Set up / reset README and Status tabs', 'setupSheet')
    .addToUi();

  try {
    const pending = PropertiesService.getDocumentProperties().getProperty('refreshNeeded');
    if (pending) {
      SpreadsheetApp.getActive().toast(pending + ' Use VCEP Report > Refresh now.', 'Refresh needed', 15);
    }
  } catch (e) {
    // onOpen runs as a simple trigger; the reminder is optional.
  }

  try {
    updateReadmeIfChanged_();
  } catch (e) {
    // Viewers without edit access cannot rewrite the tab; the next editor's open will.
  }
}

function menuCheck() {
  const ui = SpreadsheetApp.getUi();
  SpreadsheetApp.getActive().toast('Checking BigQuery…', 'VCEP Report', 30);
  try {
    const status = checkRefreshStatus();
    log_('menu', 'check', status, null, describeStatus_(status));
    ui.alert(status.action === 'none' ? 'Up to date' : 'Refresh needed', describeStatus_(status), ui.ButtonSet.OK);
  } catch (e) {
    ui.alert('Check failed', e.message, ui.ButtonSet.OK);
  }
}

function menuRefresh() {
  const ui = SpreadsheetApp.getUi();
  const ss = SpreadsheetApp.getActive();
  try {
    ss.toast('Checking BigQuery…', 'VCEP Report', 30);
    const status = checkRefreshStatus();
    const question = status.action === 'none'
      ? describeStatus_(status) + '\n\nReload the sheet anyway?'
      : describeStatus_(status) + '\n\nThis takes 1–3 minutes. Continue?';
    if (ui.alert('Refresh VCEP report', question, ui.ButtonSet.YES_NO) !== ui.Button.YES) return;

    ss.toast('Refreshing… this takes 1–3 minutes.', 'VCEP Report', 180);
    const result = runRefresh_('menu', { force: true, status: status });
    ui.alert('Refresh complete',
      `The sheet now shows ClinVar release ${result.sheetRelease} (${result.sheetRows} rows).` +
      (result.dropped ? `\n\n${result.dropped} reviewed row(s) left the report and were moved to "${CONFIG.TABS.DROPPED}".` : '') +
      (result.restored ? `\n\nNotes were restored on ${result.restored} row(s) that came back into the report.` : ''),
      ui.ButtonSet.OK);
  } catch (e) {
    ui.alert('Refresh failed', e.message + '\n\nSee the Refresh Log tab and Extensions > Apps Script > Executions.', ui.ButtonSet.OK);
  }
}

/** Run by the daily trigger. Errors are rethrown so Apps Script emails the trigger owner. */
function scheduledCheck() {
  if (CONFIG.AUTO_REFRESH) {
    runRefresh_('daily trigger', { force: false });
  } else {
    const status = checkRefreshStatus();
    log_('daily trigger', 'check', status, null, describeStatus_(status));
  }
}


// ============================================================================
// Staleness check
// ============================================================================

/**
 * Works out whether the sheet needs a rebuild, a reload, or nothing, and records the
 * answer on the Status tab.
 * @returns {{action: string, reasons: string[], asOf: ?string, targetRelease: string,
 *   tableExists: boolean, tableRelease: ?string, tableBuiltAt: ?Date,
 *   latestCvcAnnotation: ?Date, sheetRelease: ?string, sheetLoadedAt: ?Date, sheetRows: ?number}}
 */
function checkRefreshStatus() {
  const asOf = getAsOfDate_();
  const table = getTableInfo_();
  const tableRef = `${CONFIG.PROJECT_ID}.${CONFIG.TABLE.datasetId}.${CONFIG.TABLE.tableId}`;
  const row = queryObjects_(`
    SELECT
      CAST((SELECT release_date FROM \`clinvar_ingest.release_on\`(IFNULL(${dateSql_(asOf)}, CURRENT_DATE()))) AS STRING) AS target_release,
      ${table.exists ? `(SELECT CAST(MAX(release_date) AS STRING) FROM \`${tableRef}\`)` : 'CAST(NULL AS STRING)'} AS table_release,
      (SELECT FORMAT_TIMESTAMP('%FT%H:%M:%E3SZ', MAX(annotated_on)) FROM \`clinvar_curator.cvc_annotations\`("LATEST")) AS latest_cvc_annotation,
      ${table.exists ? `(${viewFingerprintSql_()})` : 'CAST(NULL AS STRING)'} AS view_fingerprint
  `)[0];

  if (!row.target_release) {
    throw new Error(`No ClinVar release on or before ${asOf || 'today'}.`);
  }

  const sheet = getSheetState_();
  const status = {
    action: 'none',
    reasons: [],
    asOf: asOf,
    targetRelease: row.target_release,
    tableExists: table.exists,
    tableRelease: row.table_release,
    tableBuiltAt: table.builtAt,
    latestCvcAnnotation: row.latest_cvc_annotation ? new Date(row.latest_cvc_annotation) : null,
    sheetRelease: sheet.release,
    sheetLoadedAt: sheet.loadedAt,
    sheetRows: sheet.rows,
    viewFingerprint: row.view_fingerprint,
  };

  const wanted = asOf ? `the release in effect on ${asOf}` : 'the latest release';
  if (!table.exists) {
    status.action = 'rebuild';
    status.reasons.push(`The BigQuery table has not been built yet; ${wanted} is ${status.targetRelease}.`);
  } else if (status.tableRelease !== status.targetRelease) {
    status.action = 'rebuild';
    status.reasons.push(`The BigQuery table holds release ${status.tableRelease}; ${wanted} is ${status.targetRelease}.`);
  } else if (status.sheetRelease !== status.tableRelease) {
    status.action = 'reload';
    status.reasons.push(status.sheetRelease
      ? `The sheet shows release ${status.sheetRelease}; the BigQuery table holds ${status.tableRelease}.`
      : `The sheet has not been loaded yet; the BigQuery table holds release ${status.tableRelease}.`);
  } else if (status.viewFingerprint !== sheet.fingerprint) {
    status.action = 'reload';
    status.reasons.push(sheet.fingerprint
      ? 'CvC annotations, reviews or submissions changed since the sheet was loaded.'
      : 'The sheet was loaded before the CvC review columns were filled in automatically.');
  }

  writeStatus_(status, new Date());
  return status;
}

function describeStatus_(status) {
  if (status.action === 'none') {
    return `Up to date: the sheet shows ClinVar release ${status.sheetRelease}` +
      (status.asOf ? ` (report as of ${status.asOf})` : ' (latest)') +
      ` and its CvC review columns match BigQuery (loaded ${formatTime_(status.sheetLoadedAt)}).`;
  }
  const what = status.action === 'rebuild'
    ? 'Rebuild the BigQuery table, then reload the sheet.'
    : 'Reload the sheet from BigQuery.';
  return status.reasons.join(' ') + ' ' + what;
}


// ============================================================================
// Refresh
// ============================================================================

/**
 * One value that changes whenever any row of the view changes, CvC columns included.
 * Rows are unique per (vcep_scv, other_scv), so BIT_XOR does not cancel duplicates.
 */
function viewFingerprintSql_() {
  return `SELECT CAST(BIT_XOR(FARM_FINGERPRINT(TO_JSON_STRING(v))) AS STRING) FROM \`${CONFIG.VIEW}\` v`;
}

/**
 * Brings the sheet up to date: rebuilds the BigQuery table if needed, then reloads the
 * Report tab. With force, reloads even when nothing is stale.
 */
function runRefresh_(source, options) {
  const opts = options || {};
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(10 * 1000)) {
    throw new Error('Another refresh is already running. Try again in a few minutes.');
  }
  const started = Date.now();
  let status = opts.status;
  try {
    if (!status) status = checkRefreshStatus();
    if (status.action === 'none' && !opts.force) {
      log_(source, 'skipped (up to date)', status, null, describeStatus_(status));
      return status;
    }

    // Every refresh calls the procedure, a reload too: it skips the table cheaply when
    // it is current and rebuilds it when its definition changed (which this script
    // cannot see), and recreates the view only when its definition changed. A call
    // that changes nothing writes nothing, so reloads need only read access.
    const proc = callRebuild_(status.asOf);
    const procMessage = proc
      ? `Procedure ${proc.action}: ${proc.previous_release || 'none'} → ${proc.target_release}. `
      : 'Procedure ran. ';

    const loaded = loadReport_();
    const after = Object.assign({}, status, {
      action: 'none',
      reasons: [],
      tableExists: true,
      tableRelease: loaded.release,
      tableBuiltAt: getTableInfo_().builtAt,
      sheetRelease: loaded.release,
      sheetLoadedAt: loaded.loadedAt,
      sheetRows: loaded.rows,
      viewFingerprint: loaded.fingerprint,
      dropped: loaded.dropped,
      restored: loaded.restored,
    });
    writeStatus_(after, new Date());
    log_(source, status.action === 'none' ? 'reload (forced)' : status.action, after,
      (Date.now() - started) / 1000,
      procMessage + `Loaded ${loaded.rows} rows.` +
      (loaded.dropped ? ` ${loaded.dropped} reviewed row(s) moved to ${CONFIG.TABS.DROPPED}.` : '') +
      (loaded.restored ? ` Notes restored on ${loaded.restored} returning row(s).` : ''));
    updateReadmeIfChanged_();
    return after;
  } catch (e) {
    log_(source, 'error', status || {}, (Date.now() - started) / 1000, e.message);
    throw e;
  } finally {
    lock.releaseLock();
  }
}

/** Calls the rebuild procedure and returns its result row, or null if it can't be read. */
function callRebuild_(asOf) {
  const job = runJob_(`CALL \`${CONFIG.REBUILD_PROC}\`(${dateSql_(asOf)})`);
  try {
    return readResults_(job).objects[0] || null;
  } catch (e) {
    console.log('Could not read the procedure result: ' + e.message);
    return null;
  }
}

/** Replaces the Report tab with the current view contents, keeping curator columns. */
function loadReport_() {
  const loadedAt = new Date();
  // Taken before the rows: a change in between makes the next check reload again.
  const fingerprint = queryObjects_(`SELECT (${viewFingerprintSql_()}) AS fp`)[0].fp;
  const result = readResults_(runJob_(`SELECT * FROM \`${CONFIG.VIEW}\` ORDER BY ${CONFIG.ORDER_BY}`));
  const fields = result.fields;
  const names = fields.map(f => f.name);
  const iRelease = names.indexOf('release_date');

  const ss = SpreadsheetApp.getActive();
  const sheet = getOrCreateTab_(CONFIG.TABS.REPORT);
  const props = PropertiesService.getDocumentProperties();
  // Display values, so a note reads back exactly as the curator sees it.
  const previous = readCuratorInput_(sheet.getDataRange().getDisplayValues(), Boolean(getSheetState_().fingerprint));

  // Notes that can come back: from a write that did not finish (the backup), and from
  // pairs that left the report and have now returned (Dropped Reviews).
  const restorable = readNotesByKey_(tabValues_(CONFIG.TABS.DROPPED));
  if (props.getProperty('reportWriteInProgress')) {
    readNotesByKey_(tabValues_(CONFIG.TABS.BACKUP)).forEach((v, k) => restorable.set(k, v));
  }

  const built = buildReportRows_(fields, result.rows, previous, restorable);
  if (built.dropped.length) archiveDropped_(previous.header, built.dropped);

  backupCuratorInput_(previous.byKey);
  props.setProperty('reportWriteInProgress', loadedAt.toISOString());
  writeReport_(ss, sheet, built.header, built.values, fields);
  props.deleteProperty('reportWriteInProgress');

  const release = result.rows.length ? result.rows[0][iRelease] : getTableRelease_();
  setSheetState_({ release: release, loadedAt: loadedAt, rows: built.values.length, fingerprint: fingerprint });
  return {
    release: release, loadedAt: loadedAt, rows: built.values.length, fingerprint: fingerprint,
    dropped: built.dropped.length, restored: built.restored,
  };
}

/** All values of a tab, as displayed, or [] if the tab does not exist. */
function tabValues_(name) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(name);
  return sheet ? sheet.getDataRange().getDisplayValues() : [];
}

/**
 * Reads curator columns from a tab with vcep_scv, other_scv and CURATOR_COLUMNS headers
 * (Dropped Reviews or the backup), keyed by SCV pair. Later rows win, and rows without
 * curator input are skipped.
 */
function readNotesByKey_(data) {
  const byKey = new Map();
  if (data.length < 2) return byKey;
  const header = data[0];
  const iVcep = header.indexOf('vcep_scv');
  const iOther = header.indexOf('other_scv');
  const curatorIdx = CONFIG.CURATOR_COLUMNS.map(c => header.indexOf(c));
  if (iVcep < 0 || iOther < 0 || curatorIdx.some(i => i < 0)) return byKey;
  for (let r = 1; r < data.length; r++) {
    const curator = curatorIdx.map(i => data[r][i]);
    if (curator.every(isBlank_)) continue;
    byKey.set(reviewKey_(data[r][iVcep], data[r][iOther]), curator);
  }
  return byKey;
}

/** Overwrites the hidden backup tab with the curator input about to be rewritten. */
function backupCuratorInput_(byKey) {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(CONFIG.TABS.BACKUP);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.TABS.BACKUP);
    sheet.hideSheet();
  }
  sheet.clear();
  const header = ['saved_at', 'vcep_scv', 'other_scv'].concat(CONFIG.CURATOR_COLUMNS);
  const savedAt = new Date().toISOString();
  const values = [header];
  byKey.forEach((prior, key) => {
    const scvs = key.split('|');
    values.push([savedAt, scvs[0], scvs[1]].concat(prior.curator));
  });
  SpreadsheetApp.flush();
  Sheets.Spreadsheets.Values.update({ values: values }, ss.getId(), `'${CONFIG.TABS.BACKUP}'!A1`, { valueInputOption: 'RAW' });
}

/**
 * Lays out the Report tab: the view's CVC_STATUS_COLUMNS, then CURATOR_COLUMNS, then
 * the rest of the view. Curator input comes from the previous Report tab, matched on
 * the SCV pair. A pair that was not on the previous Report tab at all (it had dropped
 * out and returned, or a write did not finish) gets its notes from restorable; a pair
 * that was there with blank notes stays blank, so cleared notes do not come back.
 * Returns the header, the cell values, the prior rows with curator input that are no
 * longer in the report, and how many rows had notes restored.
 */
function buildReportRows_(fields, rows, previous, restorable) {
  const priorByKey = previous.byKey;
  const restore = restorable || new Map();
  const names = fields.map(f => f.name);
  const nLead = CONFIG.CVC_STATUS_COLUMNS.length;
  if (CONFIG.CVC_STATUS_COLUMNS.some((c, i) => names[i] !== c)) {
    throw new Error(`${CONFIG.VIEW} does not start with ${CONFIG.CVC_STATUS_COLUMNS.join(', ')}. ` +
      `Redeploy vcep-discrepancy-report-proc.sql and refresh again.`);
  }
  const iVcep = names.indexOf('vcep_scv');
  const iOther = names.indexOf('other_scv');

  const blank = CONFIG.CURATOR_COLUMNS.map(() => '');
  const kept = new Set();
  let restored = 0;
  const values = rows.map(r => {
    const key = reviewKey_(r[iVcep], r[iOther]);
    const prior = priorByKey.get(key);
    let curator = blank;
    if (prior) {
      kept.add(key);
      curator = prior.curator;
    } else if (!previous.keys.has(key) && restore.has(key)) {
      curator = restore.get(key);
      restored++;
    }
    const cells = r.map((v, i) => toCell_(v, fields[i].type));
    return cells.slice(0, nLead).concat(curator, cells.slice(nLead));
  });

  const dropped = [];
  priorByKey.forEach((prior, key) => {
    if (!kept.has(key)) dropped.push(prior.row);
  });

  const header = names.slice(0, nLead).concat(CONFIG.CURATOR_COLUMNS, names.slice(nLead));
  return { header: header, values: values, dropped: dropped, restored: restored };
}

function getTableRelease_() {
  return queryObjects_(`SELECT CAST(MAX(release_date) AS STRING) AS r FROM \`${CONFIG.PROJECT_ID}.${CONFIG.TABLE.datasetId}.${CONFIG.TABLE.tableId}\``)[0].r;
}

/**
 * Reads curator columns from the Report tab's values, keyed by SCV pair: byKey holds the
 * rows with curator input, keys every pair on the tab. A tab still in the legacy layout
 * (never loaded with curator_notes, i.e. !loadedInCurrentLayout) has its hand-typed
 * LEGACY_CURATOR_COLUMNS combined into the first curator column.
 *
 * Throws, before anything is written, when the tab has rows but its notes cannot be
 * matched (a key or curator column was renamed or deleted), so they are never wiped.
 */
function readCuratorInput_(data, loadedInCurrentLayout) {
  const byKey = new Map();
  const keys = new Set();
  if (data.length < 2) return { header: data[0] || [], byKey: byKey, keys: keys };

  const header = data[0];
  const iVcep = header.indexOf('vcep_scv');
  const iOther = header.indexOf('other_scv');
  const curatorIdx = CONFIG.CURATOR_COLUMNS.map(c => header.indexOf(c));
  const legacyIdx = CONFIG.LEGACY_CURATOR_COLUMNS.map(c => header.indexOf(c));
  const missing = ['vcep_scv', 'other_scv'].concat(CONFIG.CURATOR_COLUMNS).filter(c => header.indexOf(c) < 0);
  const legacy = !loadedInCurrentLayout && iVcep >= 0 && iOther >= 0 &&
    curatorIdx.some(i => i < 0) && legacyIdx.every(i => i >= 0);
  if (missing.length && !legacy) {
    throw new Error(`The ${CONFIG.TABS.REPORT} tab has no ${missing.join(', ')} column, so curator notes ` +
      `cannot be matched to their rows. Nothing was changed. Put the header${missing.length > 1 ? 's' : ''} back ` +
      `(row 1, spelled exactly) and refresh again.`);
  }

  const readRow = legacy
    ? row => {
      const parts = legacyIdx
        .map((i, k) => [CONFIG.LEGACY_CURATOR_COLUMNS[k], row[i]])
        .filter(p => !isBlank_(p[1]))
        .map(p => `${p[0]}: ${p[1]}`);
      return [parts.join('; ')].concat(CONFIG.CURATOR_COLUMNS.slice(1).map(() => ''));
    }
    : row => curatorIdx.map(i => row[i]);

  for (let r = 1; r < data.length; r++) {
    const row = data[r];
    if (isBlank_(row[iVcep]) && isBlank_(row[iOther])) continue;
    const key = reviewKey_(row[iVcep], row[iOther]);
    keys.add(key);
    const curator = readRow(row);
    if (curator.every(isBlank_)) continue;
    byKey.set(key, { curator: curator, row: row });
  }
  return { header: header, byKey: byKey, keys: keys };
}

function isBlank_(v) {
  return v === '' || v === null || v === undefined || String(v).trim() === '';
}

/**
 * Appends reviewed rows that left the report to the Dropped Reviews tab. Values are
 * placed by column name, and columns the tab lacks are added to its header, so rows
 * from different Report layouts line up.
 */
function archiveDropped_(oldHeader, rows) {
  const ss = SpreadsheetApp.getActive();
  const tz = ss.getSpreadsheetTimeZone();
  let sheet = ss.getSheetByName(CONFIG.TABS.DROPPED);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.TABS.DROPPED);
    sheet.setFrozenRows(1);
  }
  const existing = sheet.getLastRow() ? sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0] : [];
  const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const lastRelease = getSheetState_().release || '';
  const aligned = alignDroppedRows_(existing, oldHeader, rows, today, lastRelease);

  if (aligned.header.length > sheet.getMaxColumns()) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), aligned.header.length - sheet.getMaxColumns());
  }
  sheet.getRange(1, 1, 1, aligned.header.length).setValues([aligned.header]).setFontWeight('bold');
  SpreadsheetApp.flush();
  Sheets.Spreadsheets.Values.append({ values: aligned.values }, ss.getId(), `'${CONFIG.TABS.DROPPED}'!A1`, { valueInputOption: 'RAW' });
}

/** Lays rows with oldHeader out under the Dropped Reviews header, extending it as needed. */
function alignDroppedRows_(existingHeader, oldHeader, rows, today, lastRelease) {
  const header = existingHeader.length ? existingHeader.slice() : ['dropped_on', 'last_seen_release'];
  oldHeader.forEach(name => {
    if (name !== '' && header.indexOf(name) < 0) header.push(name);
  });
  const values = rows.map(row => {
    const out = header.map(() => '');
    out[header.indexOf('dropped_on')] = today;
    out[header.indexOf('last_seen_release')] = lastRelease;
    oldHeader.forEach((name, i) => {
      if (name !== '') out[header.indexOf(name)] = row[i];
    });
    return out;
  });
  return { header: header, values: values };
}

/**
 * Writes the Report tab. Values go through the Sheets API as RAW so evidence summaries
 * starting with "=" or "+" stay text and gene symbols like SEPTIN9 or MARCHF1 are not
 * turned into dates.
 */
function writeReport_(ss, sheet, header, values, fields) {
  // Anyone typing in the tab while it is rewritten gets a warning; their edit could be
  // overwritten. Only added when the tab has no sheet protection of its own.
  let guard = null;
  if (!sheet.getProtections(SpreadsheetApp.ProtectionType.SHEET).length) {
    guard = sheet.protect().setDescription('VCEP report refresh in progress').setWarningOnly(true);
  }
  try {
    writeReportValues_(ss, sheet, header, values, fields);
  } finally {
    if (guard) guard.remove();
  }
}

function writeReportValues_(ss, sheet, header, values, fields) {
  const filter = sheet.getFilter();
  if (filter) filter.remove();
  sheet.clear();

  const nRows = Math.max(values.length + 1, 2);
  const nCols = header.length;
  resizeSheet_(sheet, nRows, nCols);
  SpreadsheetApp.flush();

  const ssId = ss.getId();
  const tab = `'${sheet.getName()}'`;
  Sheets.Spreadsheets.Values.update({ values: [header] }, ssId, `${tab}!A1`, { valueInputOption: 'RAW' });
  for (let start = 0; start < values.length; start += CONFIG.WRITE_CHUNK_ROWS) {
    const chunk = values.slice(start, start + CONFIG.WRITE_CHUNK_ROWS);
    Sheets.Spreadsheets.Values.update({ values: chunk }, ssId, `${tab}!A${start + 2}`, { valueInputOption: 'RAW' });
  }

  // Formatting: CvC status columns blue, curator columns yellow.
  const nLead = CONFIG.CVC_STATUS_COLUMNS.length;
  const nCur = CONFIG.CURATOR_COLUMNS.length;
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, nCols).setFontWeight('bold').setBackground('#e8eaed');
  sheet.getRange(1, 1, nRows, nLead).setBackground('#e8f0fe');
  sheet.getRange(1, 1, 1, nLead).setBackground('#c6dafc');
  sheet.getRange(1, nLead + 1, nRows, nCur).setBackground('#fff8e1');
  sheet.getRange(1, nLead + 1, 1, nCur).setBackground('#ffe082');
  // Wrap to fit in every cell, including curator_notes typed after the load; rows grow
  // to show all their text.
  sheet.getRange(1, 1, nRows, nCols).setWrapStrategy(SpreadsheetApp.WrapStrategy.WRAP).setVerticalAlignment('top');

  fields.forEach((f, i) => {
    const col = i < nLead ? i + 1 : i + nCur + 1;
    if (f.type === 'DATE') sheet.getRange(2, col, nRows - 1, 1).setNumberFormat('yyyy-mm-dd');
    if (f.name === 'other_evidence_summary') sheet.setColumnWidth(col, 400);
  });
  sheet.setColumnWidth(1, 260);
  sheet.setColumnWidth(2, 400);
  sheet.setColumnWidth(nLead + nCur, 250);

  // Make clinvar_link clickable.
  const iLink = header.indexOf('clinvar_link');
  if (iLink >= 0 && values.length) {
    const links = values.map(r => {
      const url = String(r[iLink] || '');
      return [SpreadsheetApp.newRichTextValue().setText(url).setLinkUrl(url || null).build()];
    });
    sheet.getRange(2, iLink + 1, links.length, 1).setRichTextValues(links);
  }

  sheet.getRange(1, 1, nRows, nCols).createFilter();
}

function resizeSheet_(sheet, nRows, nCols) {
  const maxRows = sheet.getMaxRows();
  if (maxRows < nRows) sheet.insertRowsAfter(maxRows, nRows - maxRows);
  else if (maxRows > nRows) sheet.deleteRows(nRows + 1, maxRows - nRows);
  const maxCols = sheet.getMaxColumns();
  if (maxCols < nCols) sheet.insertColumnsAfter(maxCols, nCols - maxCols);
  else if (maxCols > nCols) sheet.deleteColumns(nCols + 1, maxCols - nCols);
}

/** Converts a BigQuery REST value (always a string) to a RAW Sheets value. */
function toCell_(v, type) {
  if (v === null || v === undefined) return '';
  switch (type) {
    case 'INTEGER': case 'INT64': case 'FLOAT': case 'FLOAT64': case 'NUMERIC':
      return Number(v);
    case 'BOOLEAN': case 'BOOL':
      return v === 'true';
    case 'DATE':
      return dateSerial_(v);
    default: {
      const s = String(v);
      return s.length > CONFIG.MAX_CELL_CHARS ? s.slice(0, CONFIG.MAX_CELL_CHARS - 20) + ' …[truncated]' : s;
    }
  }
}

/** 'YYYY-MM-DD' → Sheets date serial (days since 1899-12-30), free of time zone shifts. */
function dateSerial_(ymd) {
  const p = ymd.split('-').map(Number);
  return (Date.UTC(p[0], p[1] - 1, p[2]) - Date.UTC(1899, 11, 30)) / 86400000;
}

function reviewKey_(vcepScv, otherScv) {
  const acc = s => String(s || '').replace(/\.\d+$/, '');
  return acc(vcepScv) + '|' + acc(otherScv);
}


// ============================================================================
// BigQuery helpers
// ============================================================================

/** Submits a query job and waits for it. Returns the job reference. */
function runJob_(sql) {
  const inserted = BigQuery.Jobs.insert(
    { configuration: { query: { query: sql, useLegacySql: false } } },
    CONFIG.PROJECT_ID);
  const ref = inserted.jobReference;
  const deadline = Date.now() + CONFIG.JOB_TIMEOUT_MS;
  let job = inserted;
  while (job.status.state !== 'DONE') {
    if (Date.now() > deadline) {
      throw new Error(`BigQuery job ${ref.jobId} did not finish within ${CONFIG.JOB_TIMEOUT_MS / 60000} minutes.`);
    }
    Utilities.sleep(2000);
    job = BigQuery.Jobs.get(CONFIG.PROJECT_ID, ref.jobId, { location: ref.location });
  }
  if (job.status.errorResult) {
    throw new Error(`BigQuery job ${ref.jobId} failed: ${job.status.errorResult.message}`);
  }
  return ref;
}

/** Reads all result pages of a finished job. Values are the raw REST strings. */
function readResults_(ref) {
  let fields = null;
  const rows = [];
  let pageToken;
  do {
    const page = BigQuery.Jobs.getQueryResults(CONFIG.PROJECT_ID, ref.jobId,
      { location: ref.location, pageToken: pageToken, maxResults: 1000 });
    fields = fields || page.schema.fields;
    (page.rows || []).forEach(r => rows.push(r.f.map(c => c.v)));
    pageToken = page.pageToken;
  } while (pageToken);
  const objects = rows.map(r => Object.fromEntries(fields.map((f, i) => [f.name, r[i]])));
  return { fields: fields, rows: rows, objects: objects };
}

function queryObjects_(sql) {
  return readResults_(runJob_(sql)).objects;
}

function getTableInfo_() {
  try {
    const t = BigQuery.Tables.get(CONFIG.PROJECT_ID, CONFIG.TABLE.datasetId, CONFIG.TABLE.tableId);
    return { exists: true, builtAt: new Date(Number(t.lastModifiedTime)) };
  } catch (e) {
    if (/not found/i.test(e.message)) return { exists: false, builtAt: null };
    throw e;
  }
}

function dateSql_(ymd) {
  return ymd ? `DATE '${ymd}'` : 'CAST(NULL AS DATE)';
}


// ============================================================================
// Sheet state, Status tab and log
// ============================================================================

function getSheetState_() {
  const p = PropertiesService.getDocumentProperties().getProperties();
  return {
    release: p.sheetRelease || null,
    loadedAt: p.sheetLoadedAt ? new Date(p.sheetLoadedAt) : null,
    rows: p.sheetRows ? Number(p.sheetRows) : null,
    fingerprint: p.sheetCvcFingerprint || null,
  };
}

function setSheetState_(state) {
  PropertiesService.getDocumentProperties().setProperties({
    sheetRelease: state.release || '',
    sheetLoadedAt: state.loadedAt.toISOString(),
    sheetRows: String(state.rows),
    sheetCvcFingerprint: state.fingerprint || '',
  });
}

/** Reads the Status tab's "Report as of date". Returns 'YYYY-MM-DD' or null for the latest release. */
function getAsOfDate_() {
  const sheet = SpreadsheetApp.getActive().getSheetByName(CONFIG.TABS.STATUS);
  if (!sheet) return null;
  const v = sheet.getRange(STATUS_ROWS.asOf, 2).getValue();
  if (v === '' || v === null) return null;
  if (v instanceof Date) {
    return Utilities.formatDate(v, SpreadsheetApp.getActive().getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  }
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  throw new Error(`"Report as of date" on the ${CONFIG.TABS.STATUS} tab must be a date (YYYY-MM-DD) or blank; found "${s}".`);
}

function writeStatus_(status, checkedAt) {
  const sheet = SpreadsheetApp.getActive().getSheetByName(CONFIG.TABS.STATUS) || setupStatusTab_();
  const needed = {
    none: ['No: up to date', '#d9ead3'],
    reload: ['Yes: reload the sheet', '#fff2cc'],
    rebuild: ['Yes: rebuild in BigQuery, then reload', '#fce5cd'],
  }[status.action];
  const set = (key, value, detail) => {
    sheet.getRange(STATUS_ROWS[key], 2, 1, 2).setValues([[value === null || value === undefined ? '' : value, detail || '']]);
  };
  set('needed', needed[0], status.reasons.join(' '));
  sheet.getRange(STATUS_ROWS.needed, 2).setBackground(needed[1]);
  set('targetRelease', status.targetRelease, status.asOf ? `release in effect on ${status.asOf}` : 'latest release in BigQuery');
  set('tableRelease', status.tableExists ? status.tableRelease : 'table not built');
  set('tableBuiltAt', formatTime_(status.tableBuiltAt));
  set('sheetRelease', status.sheetRelease || 'not loaded');
  set('sheetLoadedAt', formatTime_(status.sheetLoadedAt));
  set('sheetRows', status.sheetRows);
  set('latestCvc', formatTime_(status.latestCvcAnnotation));
  set('lastChecked', formatTime_(checkedAt));
  set('dailyCheck', describeTrigger_());

  const props = PropertiesService.getDocumentProperties();
  if (status.action === 'none') props.deleteProperty('refreshNeeded');
  else props.setProperty('refreshNeeded', status.reasons.join(' '));
}

function log_(source, action, status, seconds, message) {
  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(CONFIG.TABS.LOG);
  if (!sheet) {
    sheet = ss.insertSheet(CONFIG.TABS.LOG);
    sheet.appendRow(['timestamp', 'user', 'source', 'action', 'target_release', 'sheet_release', 'rows', 'seconds', 'message']);
    sheet.getRange(1, 1, 1, 9).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  let user = '';
  try { user = Session.getEffectiveUser().getEmail(); } catch (e) { /* not available */ }
  sheet.appendRow([
    new Date(), user, source, action,
    status.targetRelease || '', status.sheetRelease || '', status.sheetRows || '',
    seconds === null || seconds === undefined ? '' : Math.round(seconds),
    "'" + (message || ''),
  ]);
}

function formatTime_(d) {
  if (!d) return '';
  return Utilities.formatDate(d, SpreadsheetApp.getActive().getSpreadsheetTimeZone(), 'yyyy-MM-dd HH:mm z');
}


// ============================================================================
// Daily trigger
// ============================================================================

function setupDailyTrigger() {
  deleteDailyTriggers_();
  ScriptApp.newTrigger('scheduledCheck').timeBased().everyDays(1).atHour(CONFIG.DAILY_CHECK_HOUR).create();
  PropertiesService.getDocumentProperties().setProperty('dailyCheckOwner', Session.getEffectiveUser().getEmail());
  updateTriggerStatus_();
  SpreadsheetApp.getActive().toast(
    `Daily check runs around ${CONFIG.DAILY_CHECK_HOUR}:00 as ${Session.getEffectiveUser().getEmail()}` +
    (CONFIG.AUTO_REFRESH ? ' and refreshes when needed.' : ' and records whether a refresh is needed.'),
    'Daily check on', 10);
}

function removeDailyTrigger() {
  const n = deleteDailyTriggers_();
  const props = PropertiesService.getDocumentProperties();
  if (n) props.deleteProperty('dailyCheckOwner');
  updateTriggerStatus_();
  const owner = props.getProperty('dailyCheckOwner');
  SpreadsheetApp.getActive().toast(
    n ? 'Daily check turned off.'
      : `You had no daily check set up.${owner ? ` The daily check belongs to ${owner}; only they can turn it off.` : ''}`,
    'VCEP Report', 10);
}

function deleteDailyTriggers_() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'scheduledCheck') {
      ScriptApp.deleteTrigger(t);
      n++;
    }
  });
  return n;
}

/**
 * Describes the daily trigger. Installable triggers belong to whoever created them and
 * are invisible to other users, so the owner is recorded in document properties.
 */
function describeTrigger_() {
  const owner = PropertiesService.getDocumentProperties().getProperty('dailyCheckOwner');
  if (!owner) return 'Off';
  return `On: daily around ${CONFIG.DAILY_CHECK_HOUR}:00 as ${owner}, ` +
    (CONFIG.AUTO_REFRESH ? 'refreshes automatically' : 'check only');
}

function updateTriggerStatus_() {
  const sheet = SpreadsheetApp.getActive().getSheetByName(CONFIG.TABS.STATUS);
  if (sheet) sheet.getRange(STATUS_ROWS.dailyCheck, 2).setValue(describeTrigger_());
}


// ============================================================================
// Sheet setup: README and Status tabs
// ============================================================================

/** Creates or resets the README and Status tabs and orders the tabs. Keeps report data. */
function setupSheet() {
  const ss = SpreadsheetApp.getActive();
  setupReadmeTab_();
  setupStatusTab_();
  getOrCreateTab_(CONFIG.TABS.REPORT);

  [CONFIG.TABS.README, CONFIG.TABS.REPORT, CONFIG.TABS.STATUS, CONFIG.TABS.LOG, CONFIG.TABS.DROPPED]
    .forEach((name, i) => {
      const sh = ss.getSheetByName(name);
      if (sh) {
        ss.setActiveSheet(sh);
        ss.moveActiveSheet(i + 1);
      }
    });

  const blank = ss.getSheetByName('Sheet1');
  if (blank && blank.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(blank);
  ss.setActiveSheet(ss.getSheetByName(CONFIG.TABS.README));

  if (!getSheetState_().release) {
    const ui = SpreadsheetApp.getUi();
    if (ui.alert('Load the report now?', 'The Report tab is empty. Run a refresh now (1–3 minutes)?', ui.ButtonSet.YES_NO) === ui.Button.YES) {
      menuRefresh();
    }
  }
}

function getOrCreateTab_(name) {
  const ss = SpreadsheetApp.getActive();
  return ss.getSheetByName(name) || ss.insertSheet(name);
}

function setupStatusTab_() {
  const sheet = getOrCreateTab_(CONFIG.TABS.STATUS);
  const asOf = sheet.getRange(STATUS_ROWS.asOf, 2).getValue();
  sheet.clear();

  const labels = {
    asOf: ['Report as of date', 'Leave blank for the latest ClinVar release. Enter a date (YYYY-MM-DD) to build the report for the release in effect on that date, then use VCEP Report > Refresh now.'],
    needed: ['Refresh needed', ''],
    targetRelease: ['Target ClinVar release', ''],
    tableRelease: ['BigQuery table release', ''],
    tableBuiltAt: ['BigQuery table built', ''],
    sheetRelease: ['Sheet data release', ''],
    sheetLoadedAt: ['Sheet loaded', 'The CvC review columns are current as of this time.'],
    sheetRows: ['Rows in sheet', ''],
    latestCvc: ['Latest CvC annotation', 'Most recent annotation in BigQuery. A check reloads when any CvC annotation, review or submission behind the report changes.'],
    lastChecked: ['Last checked', ''],
    dailyCheck: ['Daily check', ''],
  };
  sheet.getRange(1, 1).setValue('VCEP Discrepancy Report: status').setFontWeight('bold').setFontSize(14);
  Object.keys(labels).forEach(key => {
    const r = STATUS_ROWS[key];
    sheet.getRange(r, 1).setValue(labels[key][0]).setFontWeight('bold');
    sheet.getRange(r, 3).setValue(labels[key][1]).setFontColor('#5f6368');
  });
  sheet.getRange(STATUS_ROWS.asOf, 2).setValue(asOf).setNumberFormat('yyyy-mm-dd').setBackground('#fff8e1');
  sheet.getRange(STATUS_ROWS.asOf, 2).setDataValidation(
    SpreadsheetApp.newDataValidation().requireDate().setAllowInvalid(false)
      .setHelpText('A date, or blank for the latest release.').build());
  sheet.getRange(STATUS_ROWS.dailyCheck, 2).setValue(describeTrigger_());
  sheet.setColumnWidth(1, 190);
  sheet.setColumnWidth(2, 300);
  sheet.setColumnWidth(3, 600);
  sheet.getRange(1, 1, STATUS_ROWS.dailyCheck, 3).setWrap(true).setVerticalAlignment('top');
  return sheet;
}

/**
 * Rewrites the README tab when its text in this script differs from what the tab was
 * last written with, so a pushed script's README shows up without "Set up / reset".
 * Runs when the sheet is opened and after each refresh.
 */
function updateReadmeIfChanged_() {
  const props = PropertiesService.getDocumentProperties();
  const digest = readmeDigest_();
  if (props.getProperty('readmeDigest') === digest && SpreadsheetApp.getActive().getSheetByName(CONFIG.TABS.README)) return;
  setupReadmeTab_();
}

function readmeDigest_() {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(readmeRows_().map(r => [r.style || ''].concat(r))));
  return bytes.map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');
}

function setupReadmeTab_() {
  const sheet = getOrCreateTab_(CONFIG.TABS.README);
  sheet.clear();
  const rows = readmeRows_();
  // The README is plain text that never starts with "=", so setValues is safe here.
  sheet.getRange(1, 1, rows.length, 4).setValues(rows.map(r => r.concat(['', '', '', '']).slice(0, 4)));
  rows.forEach((r, i) => {
    if (r.style === 'title') sheet.getRange(i + 1, 1).setFontSize(16).setFontWeight('bold');
    if (r.style === 'h') sheet.getRange(i + 1, 1).setFontSize(12).setFontWeight('bold').setFontColor('#1a73e8');
    if (r.style === 'th') sheet.getRange(i + 1, 1, 1, 4).setFontWeight('bold').setBackground('#e8eaed');
  });
  sheet.setColumnWidth(1, 230);
  sheet.setColumnWidth(2, 260);
  sheet.setColumnWidth(3, 260);
  sheet.setColumnWidth(4, 260);
  sheet.getRange(1, 1, rows.length, 4).setWrap(true).setVerticalAlignment('top');
  sheet.setHiddenGridlines(true);
  PropertiesService.getDocumentProperties().setProperty('readmeDigest', readmeDigest_());
  return sheet;
}

/** README content. Each row is [A, B, C, D]; .style marks title, section (h) and table header (th) rows. */
function readmeRows_() {
  const row = (cells, style) => { const r = cells.slice(); r.style = style; return r; };
  const p = text => row([text]);
  const out = [
    row(['VCEP Classification Discrepancy Report'], 'title'),
    p('Each row pairs a ClinGen VCEP (expert panel) classification with a newer, conflicting "criteria provided, single submitter" classification of the same variant. It brings the classification-discrepancy alerts from every VCEP Variant Tracker into one list for CvC review.'),
    p('Requested in https://github.com/clingen-data-model/clinvar-ingest-bq-tools/issues/56'),
    p(''),

    row(['Tabs'], 'h'),
    row(['Report', 'The data: one row per VCEP SCV × conflicting single-submitter SCV.']),
    row(['Status', 'Which ClinVar release is loaded, whether a refresh is needed, and the "Report as of date" setting.']),
    row(['Refresh Log', 'Every check and refresh: when, who, and what changed.']),
    row(['Dropped Reviews', 'Appears after a refresh removes rows you had filled in (see "Your notes" below).']),
    row([CONFIG.TABS.BACKUP + ' (hidden)', 'A copy of your notes taken before each refresh rewrites the Report tab (see "Your notes" below).']),
    p(''),

    row(['Discrepancy categories'], 'h'),
    row(['Priority / alert_type', 'VCEP classification', 'Newer single-submitter classification'], 'th'),
    row(['1  P/LP vs Newer VUS/B/LB', 'P/LP', 'VUS, B or LB']),
    row(['2  VUS vs Newer P/LP', 'VUS', 'P or LP']),
    row(['3  VUS vs Newer B/LB', 'VUS', 'B or LB']),
    row(['4  B/LB vs Newer P/LP', 'B or LB', 'P or LP']),
    row(['5  B/LB vs Newer VUS', 'B or LB', 'VUS']),
    p(''),

    row(['What is included'], 'h'),
    p('• Germline pathogenicity classifications only.'),
    p('• VCEP side: every "reviewed by expert panel" SCV, including panels with no Variant Tracker report (vcep_in_tracker = FALSE, e.g. ENIGMA).'),
    p('• Other side: "criteria provided, single submitter" SCVs from a different submitter. Unlike the tracker Alerts tabs, 0-star SCVs are left out.'),
    p('• "Newer" means the other SCV\'s DateLastEvaluated is on or after the VCEP\'s (the same rule as the tracker). SCVs with no DateLastEvaluated are left out.'),
    p('• Flagged submissions are left out.'),
    p(''),

    row(['CvC review columns (A and B)'], 'h'),
    p('cvc_review_status and cvc_review_notes (blue, columns A and B) are filled in from the CvC curation data at every refresh: the latest CvC annotation on the other SCV and where it stands. Edits to them are overwritten.'),
    row(['cvc_review_status', 'Meaning'], 'th'),
    row(['not annotated', 'No CvC annotation on the other SCV yet.']),
    row(['<action> – awaiting review', 'Annotated, not yet reviewed.']),
    row(['<action> – reviewed, not submitted', 'Reviewed OK but not submitted to ClinVar.']),
    row(['<action> – review: Fixed / Archive', 'The reviewer fixed or archived the annotation instead of submitting it.']),
    row(['<action> – submitted', 'Submitted to ClinVar. A flag shows here while ClinVar has not acted on it; once ClinVar flags the SCV it leaves the report.']),
    row(['no change', 'Reviewed: no change needed.']),
    row(['<action> – outdated, SCV updated since', 'The annotation is on an older version of the other SCV than the report shows. The submitter has updated it since: it may need a new look.']),
    row(['<action> – on a later SCV version', 'Only with a "Report as of date": the annotation is on a newer version than that release has.']),
    p('cvc_review_notes holds the reason, the curator\'s notes, who annotated which version and when, the review, and the batch.'),
    p('Rows are listed by VCEP submitter, then VCEP SCV, then other submitter.'),
    p(''),

    row(['Your notes (curator_notes, column C)'], 'h'),
    p('Type your notes in curator_notes (yellow). It is the only column the sheet keeps when it refreshes. Every other column is rewritten from BigQuery each time, so anything typed there is lost at the next refresh.'),
    p('Each note belongs to one record: a VCEP SCV and the other submitter\'s SCV on the same variant (the vcep_scv and other_scv columns, version ignored). At every refresh the sheet reads your notes, reloads the data, and puts each note back on the row with the same pair. It never relies on a row\'s position.'),
    row(['When this happens', 'What happens to your note'], 'th'),
    row(['You sort or filter the Report tab', 'Nothing. The note moves with its row.']),
    row(['The sheet refreshes (from the menu or the daily check)', 'The note is put back on the same pair. Rows may come back in a different order; the note follows its pair, not its old row number.']),
    row(['A new ClinVar release adds or removes other rows', 'The note stays with its pair.']),
    row(['The VCEP or the other submitter updates their SCV (for example .2 to .3) and the pair still conflicts', 'The note carries over to the new version. Check that it still applies: the classification, date or evidence may have changed, and cvc_review_status may read "outdated, SCV updated since".']),
    row(['The pair is no longer a discrepancy (classifications now agree, the SCV was flagged or deleted, or the dates no longer qualify)', `The row leaves the Report tab. If it had a note, the whole row is copied to ${CONFIG.TABS.DROPPED} with the date it left (dropped_on) and the last release it was in (last_seen_release).`]),
    row(['A pair that dropped out comes back in a later release', `Its latest note from ${CONFIG.TABS.DROPPED} is put back automatically. The ${CONFIG.TABS.DROPPED} row stays as history.`]),
    row(['You clear a note', `It stays cleared. Notes are restored from ${CONFIG.TABS.DROPPED} only for pairs that had left the report, never for a row you emptied.`]),
    row(['Someone renames or deletes the curator_notes, vcep_scv or other_scv header', 'The refresh stops with an error and changes nothing. Put the header back in row 1, spelled exactly, and refresh again.']),
    row(['A refresh is interrupted part way', `Before every refresh writes the tab, your notes are copied to a hidden tab (${CONFIG.TABS.BACKUP}). The next refresh puts back any that are missing.`]),
    row(['You type while a refresh is rewriting the tab', 'Sheets asks you to confirm the edit. Cancel, wait a few seconds for the refresh to finish, then type: an edit made during the rewrite can be overwritten.']),
    row(['You type in any column other than curator_notes', 'It is overwritten at the next refresh. If you need another column kept, ask for it to be added to the script.']),
    p(''),
    p('Good to know:'),
    p('• The same other SCV can conflict with more than one VCEP SCV. It then appears on several rows, and each row has its own note.'),
    p('• Notes live only in this sheet. They are not sent to the CvC curation tool or to BigQuery. To record a curation decision, annotate the SCV in the CvC tool; it shows in columns A and B after the next refresh.'),
    p('• To see or recover an older note, use File > Version history, or look in the Dropped Reviews tab.'),
    p('• Notes typed into columns A and B before 2026-12-11, when those columns started filling in automatically, were moved into curator_notes as "cvc_review_status: …; cvc_review_notes: …".'),
    p(''),

    row(['Keeping it current'], 'h'),
    p('Use the VCEP Report menu:'),
    row(['Check whether a refresh is needed', 'Compares the sheet with BigQuery and updates the Status tab.']),
    row(['Refresh now', 'Rebuilds the BigQuery table if a different ClinVar release is needed, then reloads the Report tab. Takes 1–3 minutes.']),
    row(['Turn on / off daily check', `Checks every morning around ${CONFIG.DAILY_CHECK_HOUR}:00 and refreshes when needed. It runs as the person who turned it on, and failures are emailed to them.`]),
    p('A refresh is needed when (a) a new ClinVar release has been loaded into BigQuery, or the "Report as of date" on the Status tab points at a different release; or (b) CvC annotations, reviews or submissions behind the report changed since the sheet was loaded. (b) only needs a reload, which updates the CvC review columns.'),
    p('To look at an older release, enter a date in "Report as of date" on the Status tab and refresh. Clear it and refresh again to return to the latest release.'),
    p('Checking and refreshing need read access to BigQuery in the clingen-dev project. A refresh that has to rebuild the BigQuery table (a new ClinVar release, or an updated report definition) also needs write access to the variation_tracker dataset; without it the refresh stops with "Access Denied". The daily check, turned on by someone with write access, does those rebuilds. Viewing the sheet needs no BigQuery access.'),
    p(''),

    row(['Columns'], 'h'),
    row(['Column', 'Meaning'], 'th'),
  ];
  [
    ['cvc_review_status', 'Filled in: CvC status of the other SCV (see above).'],
    ['cvc_review_notes', 'Filled in: reason, notes, annotation, review and batch of that CvC annotation.'],
    ['curator_notes', 'Yours: notes for this pair, kept across refreshes.'],
    ['release_date', 'ClinVar release the row comes from.'],
    ['alert_type / alert_priority', 'Discrepancy category and its sort order (1–5, see above).'],
    ['vcep_submitter, vcep_submitter_abbrev', 'The expert panel.'],
    ['vcep_in_tracker', 'TRUE if the panel has an active VCEP Variant Tracker report.'],
    ['gene, variation_id, variant_name, vcv, clinvar_link', 'The variant.'],
    ['vcep_classification, vcep_tier', 'VCEP classification, and its tier (P/LP, VUS or B/LB).'],
    ['vcep_last_evaluated, vcep_scv', 'VCEP DateLastEvaluated and SCV accession.version.'],
    ['other_submitter, other_submitter_abbrev', 'The single submitter with the newer, conflicting classification.'],
    ['other_classification, other_tier', 'Their classification and its tier.'],
    ['other_review_status', 'Their review status (always "criteria provided, single submitter").'],
    ['other_last_evaluated, other_scv', 'Their DateLastEvaluated and SCV accession.version.'],
    ['days_newer', 'Days between the VCEP\'s and the other submitter\'s DateLastEvaluated.'],
    ['other_evidence_summary', 'The other submitter\'s evidence summary (ClinVar classification comment). Cells are cut at 50,000 characters, the Sheets limit.'],
    ['other_cvc_action, other_cvc_reason', 'Most recent CvC annotation on the other SCV (any version), if any.'],
    ['other_cvc_annotated_date, other_cvc_scv_ver, other_cvc_curator', 'When, on which SCV version, and by whom.'],
  ].forEach(c => out.push(row(c)));
  out.push(p(''));
  out.push(row(['Source'], 'h'));
  out.push(p('BigQuery: clingen-dev.variation_tracker.vcep_discrepancy_report_cvc, built by variation_tracker.vcep_discrepancy_report_rebuild. SQL and this script: clinvar-ingest-bq-tools/scripts/custom-reports/.'));
  return out;
}
