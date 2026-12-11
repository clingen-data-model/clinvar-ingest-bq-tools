# Custom ClinVar Reports

Standalone reports that are **not** part of the automated `variation_tracker` rebuild
pipeline. Each produces a snapshot table for one ClinVar release.

## VCEP Discrepancy Report

`vcep-discrepancy-report-proc.sql` — one sheet, for CvC curators, holding the classification
discrepancies that every VCEP's variation_tracker **Alerts** tab reports: an **expert
panel** SCV versus a **"criteria provided, single submitter"** SCV with a newer
DateLastEvaluated ([issue #56](https://github.com/clingen-data-model/clinvar-ingest-bq-tools/issues/56)).

It uses the same alert-type logic as `tracker_reports_rebuild` but is standalone, and it
covers every expert panel, including ones with no tracker report (e.g. ENIGMA).

### Discrepancy categories (`alert_type` / `alert_priority`)

| # | alert_type | VCEP | Single submitter (newer, rank 1) |
|---|-----------|------|----------------------------------|
| 1 | P/LP vs Newer VUS/B/LB | P/LP | VUS or B/LB |
| 2 | VUS vs Newer P/LP | VUS | P/LP |
| 3 | VUS vs Newer B/LB | VUS | B/LB |
| 4 | B/LB vs Newer P/LP | B/LB | P/LP |
| 5 | B/LB vs Newer VUS | B/LB | VUS |

### Rules

- Scope: `statement_type = 'GermlineClassification'`, `proposition_type = 'path'`.
- VCEP side: every `rank = 3` (reviewed by expert panel) SCV. `vcep_in_tracker` is TRUE
  when the panel has an active `VCEP` report in `variation_tracker.report`.
- Other side: `rank = 1` only, from a different submitter. The tracker Alerts tabs also
  include 0-star SCVs; this report leaves them out.
- **"Newer"**: `other.last_evaluated >= vcep.last_evaluated` (the tracker's `>= 0` rule;
  rows with a NULL `last_evaluated` are excluded).
- Grain: one row per (VCEP SCV × conflicting single-submitter SCV).

### Output columns

`release_date`, `alert_type`, `alert_priority`, `vcep_submitter`, `vcep_submitter_abbrev`,
`vcep_in_tracker`, `gene`, `variation_id`, `variant_name`, `vcv`, `clinvar_link`, paired
`vcep_*` / `other_*` fields (`classification`, `tier`, `last_evaluated`, `scv`, plus
`other_submitter`, `other_review_status`), `days_newer`, and:

- `other_evidence_summary` — the other submitter's evidence summary
  (`classification_comment`).
- `other_cvc_action`, `other_cvc_reason`, `other_cvc_annotated_date`, `other_cvc_scv_ver`,
  `other_cvc_curator` — the most recent CvC annotation on the other SCV (any version), so
  pairs that have already been reviewed are visible. These come from the view, not the
  table.
- `cvc_review_status`, `cvc_review_notes` — the view's first two columns
  ([#59](https://github.com/clingen-data-model/clinvar-ingest-bq-tools/issues/59)). The
  status is the annotation's action and where it stands, from a fixed set of values:
  `not annotated`, `<action> – awaiting review`, `<action> – submitted`, `no change`,
  `<action> – reviewed, not submitted`, `<action> – review: Fixed|Archive`,
  `<action> – outdated, SCV updated since` (annotated an older version of the other SCV
  than the report has) and `<action> – on a later SCV version` (only for a past
  release). The notes hold the reason, curator notes, annotated version, date and
  curator, the review, and the batch, separated by ` | `.

### Objects

- `variation_tracker.vcep_discrepancy_report_rebuild(on_date DATE)` — resolves `on_date`
  (NULL = today) to the ClinVar release in effect on that date and recreates the table
  **only** when that release differs from the one the table holds, older or newer.
  Otherwise it skips the rebuild. Returns one row: `requested_date`, `target_release`,
  `previous_release`, `action` (`rebuilt` | `skipped`).
- `variation_tracker.vcep_discrepancy_report` — the snapshot for one release.
- `variation_tracker.vcep_discrepancy_report_cvc` — view: `cvc_review_status`,
  `cvc_review_notes`, the table, and the `other_cvc_*` columns, joined at query time so
  CvC annotations, reviews and submissions are current without a rebuild.
  (Re)created by each procedure call. Read this one.

Deploying the file (CI runs it on merge) only defines the procedure; it builds nothing.

### Run / refresh

```bash
# Build or update for the latest release (skips if the table already holds it):
bq query --nouse_legacy_sql 'CALL `variation_tracker.vcep_discrepancy_report_rebuild`(NULL)'

# Build for the release in effect on a given date:
bq query --nouse_legacy_sql 'CALL `variation_tracker.vcep_discrepancy_report_rebuild`(DATE "2026-06-15")'

# Export to CSV:
bq query --nouse_legacy_sql --format=csv --max_rows=200000 \
  'SELECT * FROM `variation_tracker.vcep_discrepancy_report_cvc`
   ORDER BY alert_priority, vcep_submitter, gene, variation_id, days_newer DESC' > vcep_discrepancy_report.csv
```

### Google Sheet

The CvC sheet for this report (README and Status tabs, a refresh check, a refresh
trigger and preserved curator columns) is driven by the Apps Script in
[`vcep-discrepancy-sheet/`](vcep-discrepancy-sheet/README.md).
