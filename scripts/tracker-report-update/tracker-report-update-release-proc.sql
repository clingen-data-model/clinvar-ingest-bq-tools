-- tracker_report_update_release: rebuild the tracker reports for one release.
--
-- release_schema: the release dataset being processed, e.g. 'clinvar_2026_12_06_v2_7_2'.
-- clinvar-ingest's stored-procedures job calls this after dataset_preparation and the
-- temporal procedures have run on that release.
--
-- The GenomeConnect report reads a single release's scv_summary and gc_scv_obs, so it is
-- built for release_schema. Passing NULL to gc_tracker_report_rebuild would build it from
-- clinvar_ingest.schema_on(CURRENT_DATE()), the newest dataset that exists. When releases
-- are processed as a backlog, that is a newer dataset whose scv_summary has not been built
-- yet, and the report fails or is built from the wrong release (clinvar-ingest #319).
-- report_variation and tracker_reports_rebuild work across releases by report id, so they
-- still take NULL (every active report).
--
-- This is a separate procedure, not a new argument to tracker_report_update(), because
-- BigQuery has no procedure overloading: changing that procedure's arguments would break
-- its caller until both were deployed together. tracker_report_update() stays for manual
-- runs that want the latest release.
CREATE OR REPLACE PROCEDURE `clinvar_ingest.tracker_report_update_release`(release_schema STRING)
BEGIN
  IF NOT EXISTS (SELECT 1 FROM `clinvar_ingest.all_schemas`() s WHERE s.schema_name = release_schema) THEN
    RAISE USING MESSAGE = FORMAT('tracker_report_update_release: %T is not a release dataset in clinvar_ingest.all_schemas()', release_schema);
  END IF;

  CALL `variation_tracker.report_variation`(null);
  CALL `variation_tracker.tracker_reports_rebuild`(null);
  CALL `variation_tracker.gc_tracker_report_rebuild`(release_schema);
END;
