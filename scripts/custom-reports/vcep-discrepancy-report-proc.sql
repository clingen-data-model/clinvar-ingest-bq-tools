-- ============================================================================
-- VCEP Classification Discrepancy Report  (all ClinGen Expert Panels, for CvC review)
--   https://github.com/clingen-data-model/clinvar-ingest-bq-tools/issues/56
--
-- Purpose:
--   One table of the classification discrepancies that the per-VCEP variation_tracker
--   "Alerts" tabs report: a VCEP (expert panel, rank 3) SCV versus a "criteria
--   provided, single submitter" (rank 1) SCV with a NEWER DateLastEvaluated on the same
--   variant, for one ClinVar release. Uses the same alert-type logic as
--   tracker_reports_rebuild (_all_alerts) but does not run the temporal engine.
--
-- Discrepancy categories (alert_type), matching variation_tracker.alert_type:
--   1  P/LP vs Newer VUS/B/LB   VCEP P/LP; single submitter newer VUS or B/LB
--   2  VUS vs Newer P/LP        VCEP VUS;  single submitter newer P/LP
--   3  VUS vs Newer B/LB        VCEP VUS;  single submitter newer B/LB
--   4  B/LB vs Newer P/LP       VCEP B/LB; single submitter newer P/LP
--   5  B/LB vs Newer VUS        VCEP B/LB; single submitter newer VUS
--
-- Rules:
--   * Scope: statement_type = 'GermlineClassification', proposition_type = 'path'.
--   * clinsig_type tiers: 0 = B/LB, 1 = VUS, 2 = P/LP (from clinvar_clinsig_types).
--   * VCEP side: every expert panel SCV (rank = 3), not only VCEPs that have a
--     variation_tracker report. vcep_in_tracker marks the ones that have an active
--     report today (the report registry is not versioned by release).
--   * Other side: rank = 1 ("criteria provided, single submitter") only, from a
--     different submitter. The tracker Alerts tabs also include 0-star SCVs; this
--     report does not.
--   * "Newer": other.last_evaluated >= vcep.last_evaluated, the same >= 0 rule as the
--     tracker. Rows where either last_evaluated is NULL are excluded.
--   * One row per (VCEP SCV x conflicting single-submitter SCV) pair.
--   * other_evidence_summary is the other SCV's classification_comment.
--
-- Objects:
--   variation_tracker.vcep_discrepancy_report_rebuild(on_date DATE)
--     Resolves on_date (NULL = today) to the ClinVar release in effect on that date,
--     and recreates the table only when that release differs from the one the table
--     already holds (newer or older), or when the table was built by an older
--     definition (definition_version, kept in the table description). Otherwise it
--     does nothing. It recreates the view only when the view is missing, its definition
--     changed (view_version, kept in its description) or the table was rebuilt, so a
--     call that changes nothing writes nothing and needs only read access. Either way
--     it returns one row: requested_date, target_release, previous_release, action
--     ('rebuilt' | 'skipped'), reason, view_action ('recreated' | 'unchanged').
--   variation_tracker.vcep_discrepancy_report
--     The snapshot for one release; release_date records which.
--   variation_tracker.vcep_discrepancy_report_cvc  (view, created by the procedure when needed)
--     The table plus the most recent CvC annotation on the other SCV, joined at query
--     time so it is current without a rebuild. Read this one. cvc_review_status and
--     cvc_review_notes come first: the annotation's action and where it stands
--     (outdated, awaiting review, submitted, ...), then its reason, notes, review and
--     batch. other_cvc_* hold the annotation's raw fields.
--
-- Who calls it:
--   clinvar_ingest.tracker_report_update_release(release_schema), which the
--   clinvar-ingest pipeline runs after it processes each release, calls this with that
--   release's date. The CvC sheet never calls it; it only reads the _cvc view.
--
-- Usage:
--   CALL `variation_tracker.vcep_discrepancy_report_rebuild`(NULL);            -- latest release
--   CALL `variation_tracker.vcep_discrepancy_report_rebuild`(DATE '2026-06-15'); -- release in effect then
--
-- Deploying this file (CI runs it on merge) only (re)defines the procedure; it does
-- not build the table.
-- ============================================================================

CREATE OR REPLACE PROCEDURE `variation_tracker.vcep_discrepancy_report_rebuild`(
  on_date DATE
)
BEGIN
  -- Stored in the table's description. Bump it whenever the table definition below
  -- changes, so the next call rebuilds even if the release is unchanged.
  DECLARE definition_version STRING DEFAULT 'vcep_discrepancy_report definition v2';
  -- Stored in the view's description. Bump it whenever the view definition below
  -- changes; the view is only recreated when this differs from the deployed view's.
  DECLARE view_version STRING DEFAULT 'vcep_discrepancy_report_cvc definition v2';
  DECLARE previous_view_version STRING;
  DECLARE view_action STRING DEFAULT 'unchanged';
  DECLARE target_release DATE;
  DECLARE previous_release DATE;
  DECLARE previous_definition STRING;
  DECLARE action STRING;
  DECLARE reason STRING;

  SET target_release = (
    SELECT release_date
    FROM `clinvar_ingest.release_on`(IFNULL(on_date, CURRENT_DATE()))
  );
  IF target_release IS NULL THEN
    RAISE USING MESSAGE = FORMAT("No ClinVar release on or before %t.", IFNULL(on_date, CURRENT_DATE()));
  END IF;

  -- Release and definition the existing table was built from (NULL if no table).
  IF EXISTS (
    SELECT 1
    FROM `variation_tracker.INFORMATION_SCHEMA.TABLES`
    WHERE table_name = 'vcep_discrepancy_report'
  ) THEN
    SET previous_release = (
      SELECT MAX(release_date) FROM `variation_tracker.vcep_discrepancy_report`
    );
    SET previous_definition = (
      SELECT JSON_VALUE(option_value)
      FROM `variation_tracker.INFORMATION_SCHEMA.TABLE_OPTIONS`
      WHERE table_name = 'vcep_discrepancy_report' AND option_name = 'description'
    );
  END IF;

  SET reason = CASE
    WHEN previous_release IS NULL THEN 'no existing table'
    WHEN previous_definition IS DISTINCT FROM definition_version THEN 'table built by an older definition'
    WHEN previous_release <> target_release THEN 'different release'
  END;

  IF reason IS NULL THEN
    SET action = 'skipped';
    SET reason = 'table already holds the target release';
  ELSE
    CREATE OR REPLACE TABLE `variation_tracker.vcep_discrepancy_report` AS
    WITH
    -- Submitters that have an active VCEP variation_tracker report.
    tracker_vceps AS (
      SELECT DISTINCT rs.submitter_id
      FROM `variation_tracker.report` r
      JOIN `variation_tracker.report_submitter` rs
        ON rs.report_id = r.id
      WHERE r.type = "VCEP" AND r.active
    ),
    -- Expert panel (rank 3) germline pathogenicity SCVs at the target release.
    vcep AS (
      SELECT
        s.variation_id, s.statement_type, s.proposition_type,
        s.submitter_id, s.submitter_name, s.submitter_abbrev,
        s.full_scv_id, s.rank, s.review_status, s.last_evaluated,
        s.clinsig_type, s.classification_abbrev
      FROM `clinvar_ingest.clinvar_scvs` s
      WHERE s.rank = 3
        AND s.statement_type = "GermlineClassification"
        AND s.proposition_type = "path"
        AND s.clinsig_type IN (0,1,2)
        AND target_release BETWEEN s.start_release_date AND s.end_release_date
    ),
    -- "Criteria provided, single submitter" (rank 1) germline pathogenicity SCVs.
    other AS (
      SELECT
        s.variation_id, s.statement_type, s.proposition_type,
        s.submitter_id, s.submitter_name, s.submitter_abbrev,
        s.id, s.full_scv_id, s.rank, s.review_status, s.last_evaluated,
        s.clinsig_type, s.classification_abbrev, s.classification_comment
      FROM `clinvar_ingest.clinvar_scvs` s
      WHERE s.rank = 1
        AND s.statement_type = "GermlineClassification"
        AND s.proposition_type = "path"
        AND s.clinsig_type IN (0,1,2)
        AND target_release BETWEEN s.start_release_date AND s.end_release_date
    ),
    alerts AS (
      SELECT
        CASE
          WHEN v.clinsig_type=2 AND o.clinsig_type<>2 THEN "P/LP vs Newer VUS/B/LB"
          WHEN v.clinsig_type=1 AND o.clinsig_type=2 THEN "VUS vs Newer P/LP"
          WHEN v.clinsig_type=1 AND o.clinsig_type=0 THEN "VUS vs Newer B/LB"
          WHEN v.clinsig_type=0 AND o.clinsig_type=2 THEN "B/LB vs Newer P/LP"
          WHEN v.clinsig_type=0 AND o.clinsig_type=1 THEN "B/LB vs Newer VUS"
        END AS alert_type,
        CASE
          WHEN v.clinsig_type=2 AND o.clinsig_type<>2 THEN 1
          WHEN v.clinsig_type=1 AND o.clinsig_type=2 THEN 2
          WHEN v.clinsig_type=1 AND o.clinsig_type=0 THEN 3
          WHEN v.clinsig_type=0 AND o.clinsig_type=2 THEN 4
          WHEN v.clinsig_type=0 AND o.clinsig_type=1 THEN 5
        END AS alert_priority,
        v.variation_id,
        -- VCEP submission
        v.submitter_name AS vcep_submitter,
        v.submitter_abbrev AS vcep_submitter_abbrev,
        (t.submitter_id IS NOT NULL) AS vcep_in_tracker,
        v.classification_abbrev AS vcep_classification,
        CASE v.clinsig_type WHEN 2 THEN "P/LP" WHEN 1 THEN "VUS" WHEN 0 THEN "B/LB" END AS vcep_tier,
        v.last_evaluated AS vcep_last_evaluated,
        v.full_scv_id AS vcep_scv,
        -- Other (single submitter) submission
        o.submitter_name AS other_submitter,
        o.submitter_abbrev AS other_submitter_abbrev,
        o.classification_abbrev AS other_classification,
        CASE o.clinsig_type WHEN 2 THEN "P/LP" WHEN 1 THEN "VUS" WHEN 0 THEN "B/LB" END AS other_tier,
        o.review_status AS other_review_status,
        o.last_evaluated AS other_last_evaluated,
        o.full_scv_id AS other_scv,
        o.classification_comment AS other_evidence_summary,
        DATE_DIFF(o.last_evaluated, v.last_evaluated, DAY) AS days_newer,
        o.id AS other_scv_id
      FROM vcep v
      JOIN other o
        ON o.variation_id = v.variation_id
        AND o.statement_type = v.statement_type
        AND o.proposition_type = v.proposition_type
        AND o.submitter_id <> v.submitter_id
        AND o.clinsig_type <> v.clinsig_type
      LEFT JOIN tracker_vceps t
        ON t.submitter_id = v.submitter_id
      -- "Newer": other submitter's last_evaluated is on/after the VCEP's
      WHERE o.last_evaluated >= v.last_evaluated
    )
    SELECT
      target_release AS release_date,
      a.alert_type,
      a.alert_priority,
      a.vcep_submitter,
      a.vcep_submitter_abbrev,
      a.vcep_in_tracker,
      v.symbol AS gene,
      a.variation_id,
      v.name AS variant_name,
      vv.full_vcv_id AS vcv,
      FORMAT("https://www.ncbi.nlm.nih.gov/clinvar/variation/%s/", a.variation_id) AS clinvar_link,
      a.vcep_classification,
      a.vcep_tier,
      a.vcep_last_evaluated,
      a.vcep_scv,
      a.other_submitter,
      a.other_submitter_abbrev,
      a.other_classification,
      a.other_tier,
      a.other_review_status,
      a.other_last_evaluated,
      a.other_scv,
      a.days_newer,
      a.other_evidence_summary,
      -- unversioned SCV id, the join key for CvC annotations in the _cvc view
      a.other_scv_id
    FROM alerts a
    LEFT JOIN `clinvar_ingest.clinvar_variations` v
      ON v.id = a.variation_id AND target_release BETWEEN v.start_release_date AND v.end_release_date
    LEFT JOIN `clinvar_ingest.clinvar_vcvs` vv
      ON vv.variation_id = a.variation_id AND target_release BETWEEN vv.start_release_date AND vv.end_release_date;

    EXECUTE IMMEDIATE FORMAT(
      "ALTER TABLE `variation_tracker.vcep_discrepancy_report` SET OPTIONS (description = %T)",
      definition_version);

    SET action = 'rebuilt';
  END IF;

  -- The view is created here rather than at file level because BigQuery checks that
  -- the table exists when a view is created. It is recreated only when it is missing,
  -- was built by another definition (view_version, kept in its description), or the
  -- table was just rebuilt. Otherwise the call writes nothing, so a reload works for
  -- callers with read-only access to variation_tracker.
  SET previous_view_version = (
    SELECT JSON_VALUE(option_value)
    FROM `variation_tracker.INFORMATION_SCHEMA.TABLE_OPTIONS`
    WHERE table_name = 'vcep_discrepancy_report_cvc' AND option_name = 'description'
  );
  IF action = 'rebuilt'
    OR previous_view_version IS DISTINCT FROM view_version
    OR NOT EXISTS (
      SELECT 1
      FROM `variation_tracker.INFORMATION_SCHEMA.TABLES`
      WHERE table_name = 'vcep_discrepancy_report_cvc'
    )
  THEN
    CREATE OR REPLACE VIEW `variation_tracker.vcep_discrepancy_report_cvc` AS
    WITH latest_cvc AS (
      -- Most recent CvC annotation per SCV id (any version), with its review and batch.
      SELECT
        scv_id, scv_ver, action, reason, notes, curator, annotated_date,
        review_status, reviewer, review_notes, batch_id, batch_date,
        is_submitted_annotation
      FROM `clinvar_curator.cvc_annotations`("LATEST")
      WHERE TRUE
      QUALIFY ROW_NUMBER() OVER (PARTITION BY scv_id ORDER BY annotated_on DESC) = 1
    ),
    joined AS (
      SELECT
        r.*,
        SAFE_CAST(SPLIT(r.other_scv, ".")[SAFE_OFFSET(1)] AS INT64) AS other_scv_ver,
        c.* EXCEPT (scv_id)
      FROM `variation_tracker.vcep_discrepancy_report` r
      LEFT JOIN latest_cvc c
        ON c.scv_id = r.other_scv_id
    )
    SELECT
      -- CvC status of the other SCV: the sheet's columns A and B (issue #59).
      -- cvc_review_status is a short, fixed set of values so it can be filtered on.
      CASE
        WHEN j.action IS NULL THEN "not annotated"
        WHEN j.scv_ver < j.other_scv_ver THEN CONCAT(j.action, " – outdated, SCV updated since")
        WHEN j.scv_ver > j.other_scv_ver THEN CONCAT(j.action, " – on a later SCV version")
        WHEN j.review_status IS NULL THEN CONCAT(j.action, " – awaiting review")
        WHEN j.is_submitted_annotation THEN CONCAT(j.action, " – submitted")
        WHEN j.review_status = "OK" AND j.action = "no change" THEN "no change"
        WHEN j.review_status = "OK" THEN CONCAT(j.action, " – reviewed, not submitted")
        ELSE CONCAT(j.action, " – review: ", j.review_status)
      END AS cvc_review_status,
      -- The details, " | " separated; ARRAY_TO_STRING leaves out the NULL parts.
      ARRAY_TO_STRING([
        j.reason,
        CONCAT("notes: ", NULLIF(TRIM(j.notes), "")),
        IF(j.action IS NULL, NULL,
          FORMAT("annotated %t on v%t%s by %s", j.annotated_date, j.scv_ver,
            IF(j.scv_ver = j.other_scv_ver, "", FORMAT(" (report has v%t)", j.other_scv_ver)),
            IFNULL(j.curator, "?"))),
        IF(j.review_status IS NULL, NULL,
          CONCAT("review ", j.review_status, IFNULL(CONCAT(" by ", j.reviewer), ""),
            IFNULL(CONCAT(": ", NULLIF(TRIM(j.review_notes), "")), ""))),
        IF(j.batch_id IS NULL, NULL,
          CONCAT("batch ", j.batch_id, IFNULL(FORMAT(" (%t)", j.batch_date), ""),
            IF(j.is_submitted_annotation, ", submitted to ClinVar", "")))
      ], " | ") AS cvc_review_notes,
      j.* EXCEPT (
        other_scv_id, other_scv_ver, scv_ver, action, reason, notes, curator, annotated_date,
        review_status, reviewer, review_notes, batch_id, batch_date, is_submitted_annotation),
      j.action AS other_cvc_action,
      j.reason AS other_cvc_reason,
      j.annotated_date AS other_cvc_annotated_date,
      j.scv_ver AS other_cvc_scv_ver,
      j.curator AS other_cvc_curator
    FROM joined j;

    EXECUTE IMMEDIATE FORMAT(
      "ALTER VIEW `variation_tracker.vcep_discrepancy_report_cvc` SET OPTIONS (description = %T)",
      view_version);

    SET view_action = 'recreated';
  END IF;

  SELECT
    on_date AS requested_date,
    target_release,
    previous_release,
    action,
    reason,
    view_action;

END;
