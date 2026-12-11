-- ============================================================================
-- Illumina ClinVar Discrepancy Report  (Illumina Laboratory Services, submitter 504895)
--   https://www.ncbi.nlm.nih.gov/clinvar/submitters/504895/
--
-- Purpose:
--   Standalone STATIC snapshot of classification discrepancies between Illumina's
--   germline pathogenicity SCVs and OTHER submitters' NEWER (>= 1 star) SCVs on the
--   same variant, as of the current ClinVar release. Mirrors the alert-type logic of
--   the variation_tracker "Ambry Genetics" report (RPT083) but is self-contained and
--   does NOT register a report/report_submitter row or run the full temporal engine.
--
-- Discrepancy categories (alert_type), matching variation_tracker.alert_type:
--   1  P/LP vs Newer VUS/B/LB   Illumina P/LP; other submitter newer VUS or B/LB
--   2  VUS vs Newer P/LP        Illumina VUS;  other submitter newer P/LP
--   3  VUS vs Newer B/LB        Illumina VUS;  other submitter newer B/LB
--   4  B/LB vs Newer P/LP       Illumina B/LB; other submitter newer P/LP
--   5  B/LB vs Newer VUS        Illumina B/LB; other submitter newer VUS
--
-- Rules:
--   * Scope: statement_type = 'GermlineClassification', proposition_type = 'path'.
--   * clinsig_type tiers: 0 = B/LB, 1 = VUS, 2 = P/LP (from clinvar_clinsig_types).
--   * "at least one star": the OTHER submitter's SCV must be rank >= 1 (criteria
--     provided). Illumina's own SCV may be any star, but never flagged (rank = -3).
--   * "Newer": the other submitter's last_evaluated is on/after Illumina's
--     (other.last_evaluated >= illumina.last_evaluated) -- same as the Ambry engine.
--     Rows where either last_evaluated is NULL are excluded.
--   * One row per (Illumina SCV x conflicting other-submitter SCV) pair.
--
-- Output:
--   variation_tracker.illumina_discrepancy_report  (one static snapshot; the embedded
--   release_date column records which release it was built from).
--
-- Refresh:
--   Re-run this whole script after a new ClinVar release to regenerate the snapshot.
--   It is a CREATE OR REPLACE, so each run overwrites with the then-current release.
--
-- Export to CSV (for a Google Sheet like the Ambry "Alerts" tab):
--   bq query --nouse_legacy_sql --format=csv --max_rows=200000 \
--     'SELECT * FROM `variation_tracker.illumina_discrepancy_report`
--      ORDER BY alert_priority, gene, variation_id, days_newer DESC' > illumina_report.csv
-- ============================================================================

CREATE OR REPLACE TABLE `variation_tracker.illumina_discrepancy_report` AS
WITH
params AS (
  -- Current release. To pin a specific release, replace CURRENT_DATE() with a DATE literal.
  SELECT release_date AS rel
  FROM `clinvar_ingest.release_on`(CURRENT_DATE())
),
-- Illumina (submitter 504895) germline pathogenicity SCVs at the current release.
-- Illumina side may be any star (>= 1 not required) but never flagged (rank = -3).
illumina AS (
  SELECT
    s.variation_id, s.statement_type, s.proposition_type,
    s.full_scv_id, s.rank, s.review_status, s.last_evaluated,
    s.clinsig_type, s.classif_type
  FROM `clinvar_ingest.clinvar_scvs` s, params p
  WHERE s.submitter_id = "504895"
    AND s.statement_type = "GermlineClassification"
    AND s.proposition_type = "path"
    AND s.clinsig_type IN (0,1,2)
    AND s.rank <> -3
    AND p.rel BETWEEN s.start_release_date AND s.end_release_date
),
-- Any OTHER submitter's germline pathogenicity SCV, at least 1 star (rank >= 1).
other AS (
  SELECT
    s.variation_id, s.statement_type, s.proposition_type,
    s.full_scv_id, s.rank, s.review_status, s.last_evaluated,
    s.clinsig_type, s.classif_type, s.submitter_name, s.submitter_abbrev
  FROM `clinvar_ingest.clinvar_scvs` s, params p
  WHERE s.submitter_id <> "504895"
    AND s.statement_type = "GermlineClassification"
    AND s.proposition_type = "path"
    AND s.clinsig_type IN (0,1,2)
    AND s.rank >= 1
    AND p.rel BETWEEN s.start_release_date AND s.end_release_date
),
alerts AS (
  SELECT
    CASE
      WHEN i.clinsig_type=2 AND o.clinsig_type<>2 THEN "P/LP vs Newer VUS/B/LB"
      WHEN i.clinsig_type=1 AND o.clinsig_type=2 THEN "VUS vs Newer P/LP"
      WHEN i.clinsig_type=1 AND o.clinsig_type=0 THEN "VUS vs Newer B/LB"
      WHEN i.clinsig_type=0 AND o.clinsig_type=1 THEN "B/LB vs Newer VUS"
      WHEN i.clinsig_type=0 AND o.clinsig_type=2 THEN "B/LB vs Newer P/LP"
    END AS alert_type,
    CASE
      WHEN i.clinsig_type=2 AND o.clinsig_type<>2 THEN 1
      WHEN i.clinsig_type=1 AND o.clinsig_type=2 THEN 2
      WHEN i.clinsig_type=1 AND o.clinsig_type=0 THEN 3
      WHEN i.clinsig_type=0 AND o.clinsig_type=2 THEN 4
      WHEN i.clinsig_type=0 AND o.clinsig_type=1 THEN 5
    END AS alert_priority,
    i.variation_id,
    i.statement_type, i.proposition_type,
    -- Illumina submission
    UPPER(i.classif_type) AS illumina_classification,
    CASE i.clinsig_type WHEN 2 THEN "P/LP" WHEN 1 THEN "VUS" WHEN 0 THEN "B/LB" END AS illumina_tier,
    i.rank AS illumina_stars,
    i.review_status AS illumina_review_status,
    i.last_evaluated AS illumina_last_evaluated,
    i.full_scv_id AS illumina_scv,
    -- Other submitter submission
    o.submitter_name AS other_submitter,
    o.submitter_abbrev AS other_submitter_abbrev,
    UPPER(o.classif_type) AS other_classification,
    CASE o.clinsig_type WHEN 2 THEN "P/LP" WHEN 1 THEN "VUS" WHEN 0 THEN "B/LB" END AS other_tier,
    o.rank AS other_stars,
    o.review_status AS other_review_status,
    o.last_evaluated AS other_last_evaluated,
    o.full_scv_id AS other_scv,
    DATE_DIFF(o.last_evaluated, i.last_evaluated, DAY) AS days_newer
  FROM illumina i
  JOIN other o
    ON o.variation_id = i.variation_id
    AND o.statement_type = i.statement_type
    AND o.proposition_type = i.proposition_type
    AND o.clinsig_type <> i.clinsig_type
  -- "Newer": other submitter's last_evaluated is on/after Illumina's
  WHERE o.last_evaluated >= i.last_evaluated
)
SELECT
  (SELECT rel FROM params) AS release_date,
  a.alert_type,
  a.alert_priority,
  v.symbol AS gene,
  a.variation_id,
  v.name AS variant_name,
  vv.full_vcv_id AS vcv,
  FORMAT("https://www.ncbi.nlm.nih.gov/clinvar/variation/%s/", a.variation_id) AS clinvar_link,
  a.illumina_classification,
  a.illumina_tier,
  a.illumina_stars,
  a.illumina_review_status,
  a.illumina_last_evaluated,
  a.illumina_scv,
  a.other_submitter,
  a.other_submitter_abbrev,
  a.other_classification,
  a.other_tier,
  a.other_stars,
  a.other_review_status,
  a.other_last_evaluated,
  a.other_scv,
  a.days_newer
FROM alerts a, params p
LEFT JOIN `clinvar_ingest.clinvar_variations` v
  ON v.id = a.variation_id AND p.rel BETWEEN v.start_release_date AND v.end_release_date
LEFT JOIN `clinvar_ingest.clinvar_vcvs` vv
  ON vv.variation_id = a.variation_id AND p.rel BETWEEN vv.start_release_date AND vv.end_release_date
ORDER BY a.alert_priority, gene, a.variation_id, a.days_newer DESC;
