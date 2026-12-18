# VCEP Discrepancy Report sheet

Apps Script bound to the CvC Google Sheet for the VCEP discrepancy report
([issue #56](https://github.com/clingen-data-model/clinvar-ingest-bq-tools/issues/56)).
The SQL is in [`../vcep-discrepancy-report-proc.sql`](../vcep-discrepancy-report-proc.sql).

- Sheet: <https://drive.google.com/open?id=1HBlYY3gvf2FeI1PBEW9cyxI5l6VUGkKUMGEnUiPxuMI>
- Script editor: <https://script.google.com/d/1dKrqFTD7VXJu2hkkGXHQiudCFveoxDvFRSpUR0y-aOtNPrAdhQAobv5a/edit>

The script adds a **VCEP Report** menu to the sheet, writes the README and Status tabs,
loads `variation_tracker.vcep_discrepancy_report_cvc` into the Report tab, and decides
whether the data is stale. It never writes to BigQuery, so anyone with read access can
refresh.

## Who builds the report table

The clinvar-ingest pipeline does, once per ClinVar release. Its stored-procedures job
calls `clinvar_ingest.tracker_report_update_release(<release dataset>)`
([`tracker-report-update-release-proc.sql`](../../tracker-report-update/tracker-report-update-release-proc.sql)),
which ends by calling `variation_tracker.vcep_discrepancy_report_rebuild(<release date>)`.
That call:

- runs only when the release is the same as or newer than the one the table holds, so
  reprocessing an old release does not move the report backwards;
- does nothing when the table and view are already current and their definitions
  unchanged;
- catches its own errors and returns them as a `WARNING:` row in the job's output, so a
  failure cannot stop the rest of the pipeline. The sheet's Status tab then shows the
  table a release behind.

A redeployed table or view definition takes effect at the next pipeline run. To apply
it sooner, or to rebuild by hand, someone with write access to `variation_tracker` runs
`CALL variation_tracker.vcep_discrepancy_report_rebuild(NULL)`.

## How staleness is decided

| Check | Result |
|---|---|
| The table doesn't exist | **unavailable**: a refresh stops and says the pipeline builds it |
| The sheet's release differs from the table's | **reload** |
| A fingerprint of the view (`BIT_XOR(FARM_FINGERPRINT(TO_JSON_STRING(row)))`) differs from the one taken when the sheet was loaded | **reload** (the `_cvc` view joins CvC annotations, reviews and submissions live) |

When `release_on(CURRENT_DATE())` is newer than the table's release, the Status tab and
the check's message say the pipeline has not caught up yet. That is a note, not a
refresh: only the pipeline rebuilds the table.

The sheet's release, load time, row count and view fingerprint are stored in document
properties; all but the fingerprint are shown on the Status tab.

## Report columns

- **A, B — `cvc_review_status`, `cvc_review_notes`** (blue): filled in from the view at
  every load ([#59](https://github.com/clingen-data-model/clinvar-ingest-bq-tools/issues/59)):
  the latest CvC annotation on the other SCV and where it stands. Set in
  `CONFIG.CVC_STATUS_COLUMNS`; the view must return them first.
- **C — `curator_notes`** (yellow): typed by curators and kept across reloads, keyed by
  the VCEP and other SCV accessions without version. Rows with curator input that drop
  out of the report are appended to a **Dropped Reviews** tab. Set in
  `CONFIG.CURATOR_COLUMNS`.
- The rest come from the view.

Rows are sorted by `vcep_submitter`, `vcep_scv`, `other_submitter`, `other_scv`
(`CONFIG.ORDER_BY`).

### How curator notes are kept

The sheet's **README** tab explains this for curators in the section "Your notes
(curator_notes, column C)": a table of what happens to a note in each situation. That
text is in `readmeRows_()` in `Code.js`. Keep it and this list in step.

- **Storage.** Notes live only in the sheet, not in BigQuery or the CvC tool. Google
  Sheets version history is the only record beyond Dropped Reviews and the backup tab.
- **Carry-over.** Because the key ignores versions, a note carries over when either SCV
  gets a new version, even if its classification or evidence changed. That is
  deliberate: the curator sees their earlier note next to the new data.
- **One note per row.** A pair is (VCEP SCV, other SCV), so an other SCV that conflicts
  with two VCEP SCVs has two rows and two independent notes.

- **Matching.** Notes follow the (VCEP SCV, other SCV) accession pair, version ignored,
  never the row position. Sorting or filtering the tab, a new release, row order from
  BigQuery, new SCV versions and reclassifications do not move a note to another row.
- **Pairs that leave and return.** A pair with notes that drops out goes to **Dropped
  Reviews**. If it comes back in a later release, its latest note there is restored. A
  pair that stayed on the tab with its note cleared is not refilled.
- **Dropped Reviews columns** are matched by name, and missing columns are added to its
  header, so rows from different Report layouts line up.
- **Broken headers.** If the Report tab has rows but no `vcep_scv`, `other_scv` or
  `curator_notes` header, the refresh stops with an error before writing anything.
- **Interrupted writes.** Before each write, the notes are saved to the hidden **Curator
  Notes Backup** tab, and the `reportWriteInProgress` document property is set until the
  write finishes. If a write dies part way, the next refresh restores notes from the
  backup for pairs missing from the tab.
- **Edits during a refresh.** While the tab is rewritten (a few seconds), a warning-only
  protection makes anyone typing in it confirm first, since the write may overwrite the
  edit. It is skipped if the tab already has a sheet protection.

Before #59, A and B were typed by hand. The first load of a Report tab still in that
layout (no `curator_notes` column) carries their contents into `curator_notes` as
`cvc_review_status: …; cvc_review_notes: …`.

## Setup

The sheet and its script were created with clasp; `.clasp.json` holds the script id.

```bash
cd scripts/custom-reports/vcep-discrepancy-sheet
clasp push -f        # after editing Code.js or appsscript.json
clasp open           # opens the script editor
```

The README tab is rewritten automatically when the sheet is opened, or after a
refresh, if its text in `readmeRows_()` changed since it was last written (an MD5 of
the rows is kept in the `readmeDigest` document property). After a `clasp push`,
reloading the sheet in the browser is enough. The Status tab is rebuilt the same way
when `STATUS_LAYOUT` in `Code.js` changes, so values never land next to old labels.

First use in the sheet: reload the page, then **VCEP Report > Set up / reset README and
Status tabs** (this asks for authorization once), and accept the offer to load the report.
Turn on the daily check from the menu if you want it. It runs as you, so failures are
emailed to you, and `CONFIG.AUTO_REFRESH` decides whether it refreshes or only records
the status.

To recreate from scratch in a new sheet:

```bash
clasp create --type sheets --title "VCEP Discrepancy Report" --rootDir .
clasp push -f
```

## Permissions

- Checking and refreshing need read access in `clingen-dev`: run jobs, and read
  `clinvar_ingest`, `clinvar_curator` and `variation_tracker`. The `clingen-data-read`
  group has this. The sheet never writes to BigQuery.
- Viewing the sheet needs only Sheets access.
- Rebuilding the table needs write access to `variation_tracker`. The pipeline's
  service account (`clinvar-ingest-pipeline@clingen-dev`) has it.
- CI deploys both procedures when their files merge to main.
