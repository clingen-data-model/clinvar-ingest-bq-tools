-- ============================================================================
-- Somatic Submissions — Top 10 Submitters Report
--
-- Purpose:
--   Standalone STATIC snapshot ranking ClinVar submitter organizations by the
--   number of SOMATIC submissions (SCVs) they have in a given ClinVar release.
--   Reproduces the "Top 10 Submitters of Somatic Submissions" table: Rank,
--   Organization, Unique Records, % of All Records — plus an "All Other
--   Submitters (N)" rollup row for everyone past rank 10.
--
-- Scope (what counts as a "somatic submission"):
--   statement_type IN ('SomaticClinicalImpact', 'OncogenicityClassification')
--   i.e. the two scope-code 'S' statement types in clinvar_statement_types
--   (SomaticClinicalImpact covers prognostic/diagnostic/therapeutic-response;
--    OncogenicityClassification covers oncogenicity calls).
--
-- Grain of "Unique Records":
--   COUNT(DISTINCT cs.id) — each distinct somatic SCV submission is one record.
--   A submitter with multiple SCVs on the same variant (e.g. different somatic
--   propositions) counts each SCV. Because every SCV belongs to exactly one
--   submitter, the per-submitter counts partition the total, so % of All Records
--   sums to ~100% across all rows (top 10 + rollup).
--
-- Release pinning:
--   Pinned to the release active on 2026-10-04 via release_on(DATE '2026-10-04').
--   To re-run for a different release, edit the single DATE literal in `params`.
--
-- Note on flagged SCVs:
--   This counts ALL somatic SCVs present in the release regardless of star
--   rating (rank). Negative rank = flagged / no-assertion-criteria / n/a. To
--   exclude those and count only rated submissions, add `AND cs.rank >= 0` in
--   the `somatic` CTE.
--
-- Run:
--   bq query --nouse_legacy_sql < somatic-top-submitters.sql
--
-- Export to CSV (e.g. to feed a Google Sheet / graphic):
--   bq query --nouse_legacy_sql --format=csv \
--     "$(cat somatic-top-submitters.sql)" > somatic_top_submitters.csv
-- ============================================================================

WITH
params AS (
  -- Dataset of interest: the release active on 2026-10-04.
  -- Change this DATE literal to re-run for another release.
  SELECT release_date AS rel
  FROM `clinvar_ingest.release_on`(DATE '2026-10-04')
),
-- All somatic SCVs present in the pinned release.
somatic AS (
  SELECT
    cs.submitter_id,
    cs.submitter_name,
    cs.submitter_abbrev,
    cs.id
  FROM `clinvar_ingest.clinvar_scvs` cs, params p
  WHERE cs.statement_type IN ('SomaticClinicalImpact', 'OncogenicityClassification')
    AND p.rel BETWEEN cs.start_release_date
                  AND IFNULL(cs.end_release_date, DATE '9999-12-31')
),
-- One row per submitter: distinct somatic SCV count.
by_submitter AS (
  SELECT
    submitter_id,
    ANY_VALUE(submitter_name)   AS submitter_name,
    ANY_VALUE(submitter_abbrev) AS submitter_abbrev,
    COUNT(DISTINCT id)          AS unique_records
  FROM somatic
  GROUP BY submitter_id
),
totals AS (
  SELECT
    SUM(unique_records) AS all_records,     -- total somatic SCVs across all submitters
    COUNT(*)            AS all_submitters    -- total somatic submitters
  FROM by_submitter
),
ranked AS (
  SELECT
    b.*,
    ROW_NUMBER() OVER (ORDER BY b.unique_records DESC, b.submitter_name) AS rnk
  FROM by_submitter b
),
-- Top 10 submitters.
top10 AS (
  SELECT
    0                 AS sort_order,          -- keeps top 10 above the rollup
    CAST(r.rnk AS STRING) AS rank,
    r.submitter_name  AS organization,
    r.submitter_id,
    r.unique_records,
    ROUND(100 * r.unique_records / t.all_records, 1) AS pct_of_all_records
  FROM ranked r, totals t
  WHERE r.rnk <= 10
),
-- Everyone past rank 10, collapsed into one rollup row.
other_submitters AS (
  SELECT
    1 AS sort_order,
    '' AS rank,
    FORMAT('All Other Submitters (%d)', ANY_VALUE(t.all_submitters) - 10) AS organization,
    CAST(NULL AS STRING) AS submitter_id,
    SUM(r.unique_records) AS unique_records,
    ROUND(100 * SUM(r.unique_records) / ANY_VALUE(t.all_records), 1) AS pct_of_all_records
  FROM ranked r, totals t
  WHERE r.rnk > 10
  HAVING COUNT(*) > 0
)
SELECT
  (SELECT rel FROM params) AS release_date,
  rank,
  organization,
  submitter_id,
  unique_records,
  pct_of_all_records
FROM (
  SELECT * FROM top10
  UNION ALL
  SELECT * FROM other_submitters
)
ORDER BY sort_order, SAFE_CAST(rank AS INT64);
