-- Run as an explicit rollback, with writers stopped. ACCESS EXCLUSIVE locks
-- protect the data check and subsequent function/column changes as one unit.
DO $rollback$
BEGIN
  LOCK TABLE facts, timeline_entries IN ACCESS EXCLUSIVE MODE;

  IF EXISTS (
    SELECT 1 FROM facts
    WHERE caused_by_event IS NOT NULL OR source_page_id IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM timeline_entries
    WHERE source_page_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Cannot roll back v335: reason-link data remains';
  END IF;

  CREATE OR REPLACE FUNCTION gbrain_stamp_write_attribution() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
  DECLARE req uuid; principal_kind text; principal_id text; changed boolean;
  BEGIN
    req := NULLIF(current_setting('gbrain.write_request', true), '')::uuid;
    principal_kind := NULLIF(current_setting('gbrain.write_principal_kind', true), '');
    principal_id := NULLIF(current_setting('gbrain.write_principal_id', true), '');
    IF TG_OP = 'INSERT' THEN
      IF principal_kind IS NOT NULL THEN
        NEW.write_request_id := req; NEW.write_principal_kind := principal_kind; NEW.write_principal_id := principal_id;
        NEW.last_write_request_id := req; NEW.last_write_principal_kind := principal_kind; NEW.last_write_principal_id := principal_id;
        NEW.last_written_at := now();
      END IF;
      RETURN NEW;
    END IF;
    IF (OLD.write_request_id, OLD.write_principal_kind, OLD.write_principal_id) IS DISTINCT FROM (NULL::uuid, NULL::text, NULL::text) THEN
      NEW.write_request_id := OLD.write_request_id; NEW.write_principal_kind := OLD.write_principal_kind; NEW.write_principal_id := OLD.write_principal_id;
    END IF;
    IF TG_TABLE_NAME = 'facts' THEN
      changed := (NEW.id, NEW.source_id, NEW.entity_slug, NEW.fact, NEW.kind, NEW.visibility, NEW.notability, NEW.context,
        NEW.valid_from, NEW.valid_until, NEW.expired_at, NEW.superseded_by, NEW.consolidated_at, NEW.consolidated_into,
        NEW.source, NEW.source_session, NEW.confidence, NEW.created_at, NEW.row_num, NEW.source_markdown_slug,
        NEW.claim_metric, NEW.claim_value, NEW.claim_unit, NEW.claim_period, NEW.event_type, NEW.dimension, NEW.value,
        NEW.value_hash, NEW.dim_status, NEW.attributed_to)
        IS DISTINCT FROM
        (OLD.id, OLD.source_id, OLD.entity_slug, OLD.fact, OLD.kind, OLD.visibility, OLD.notability, OLD.context,
        OLD.valid_from, OLD.valid_until, OLD.expired_at, OLD.superseded_by, OLD.consolidated_at, OLD.consolidated_into,
        OLD.source, OLD.source_session, OLD.confidence, OLD.created_at, OLD.row_num, OLD.source_markdown_slug,
        OLD.claim_metric, OLD.claim_value, OLD.claim_unit, OLD.claim_period, OLD.event_type, OLD.dimension, OLD.value,
        OLD.value_hash, OLD.dim_status, OLD.attributed_to);
    ELSIF TG_TABLE_NAME = 'takes' THEN
      changed := (NEW.id, NEW.page_id, NEW.row_num, NEW.claim, NEW.kind, NEW.holder, NEW.weight, NEW.since_date,
        NEW.until_date, NEW.source, NEW.superseded_by, NEW.active, NEW.resolved_at, NEW.resolved_outcome,
        NEW.resolved_value, NEW.resolved_unit, NEW.resolved_source, NEW.resolved_by, NEW.created_at, NEW.resolved_quality)
        IS DISTINCT FROM
        (OLD.id, OLD.page_id, OLD.row_num, OLD.claim, OLD.kind, OLD.holder, OLD.weight, OLD.since_date,
        OLD.until_date, OLD.source, OLD.superseded_by, OLD.active, OLD.resolved_at, OLD.resolved_outcome,
        OLD.resolved_value, OLD.resolved_unit, OLD.resolved_source, OLD.resolved_by, OLD.created_at, OLD.resolved_quality);
    ELSIF TG_TABLE_NAME = 'timeline_entries' THEN
      changed := (NEW.id, NEW.page_id, NEW.date, NEW.source, NEW.summary, NEW.detail, NEW.event_page_id, NEW.created_at)
        IS DISTINCT FROM
        (OLD.id, OLD.page_id, OLD.date, OLD.source, OLD.summary, OLD.detail, OLD.event_page_id, OLD.created_at);
    ELSE
      RAISE EXCEPTION 'gbrain_stamp_write_attribution is not classified for table %', TG_TABLE_NAME;
    END IF;
    IF changed AND TG_TABLE_NAME = 'facts' AND COALESCE(current_setting('gbrain.fact_withdrawal_stamp', true), '') = 'on' THEN
      changed := (NEW.id, NEW.source_id, NEW.entity_slug, NEW.fact, NEW.kind, NEW.visibility, NEW.notability, NEW.context,
        NEW.valid_from, NEW.superseded_by, NEW.consolidated_at, NEW.consolidated_into, NEW.source, NEW.source_session,
        NEW.confidence, NEW.created_at, NEW.row_num, NEW.source_markdown_slug, NEW.claim_metric, NEW.claim_value,
        NEW.claim_unit, NEW.claim_period, NEW.event_type, NEW.dimension, NEW.value, NEW.value_hash, NEW.dim_status,
        NEW.attributed_to)
        IS DISTINCT FROM
        (OLD.id, OLD.source_id, OLD.entity_slug, OLD.fact, OLD.kind, OLD.visibility, OLD.notability, OLD.context,
        OLD.valid_from, OLD.superseded_by, OLD.consolidated_at, OLD.consolidated_into, OLD.source, OLD.source_session,
        OLD.confidence, OLD.created_at, OLD.row_num, OLD.source_markdown_slug, OLD.claim_metric, OLD.claim_value,
        OLD.claim_unit, OLD.claim_period, OLD.event_type, OLD.dimension, OLD.value, OLD.value_hash, OLD.dim_status,
        OLD.attributed_to);
    END IF;
    IF changed THEN
      NEW.last_write_request_id := req; NEW.last_write_principal_kind := principal_kind; NEW.last_write_principal_id := principal_id;
      NEW.last_written_at := now();
    ELSIF (OLD.last_write_request_id, OLD.last_write_principal_kind, OLD.last_write_principal_id, OLD.last_written_at)
        IS DISTINCT FROM (NULL::uuid, NULL::text, NULL::text, NULL::timestamptz) THEN
      NEW.last_write_request_id := OLD.last_write_request_id; NEW.last_write_principal_kind := OLD.last_write_principal_kind;
      NEW.last_write_principal_id := OLD.last_write_principal_id; NEW.last_written_at := OLD.last_written_at;
    END IF;
    RETURN NEW;
  END $fn$;

  ALTER TABLE facts DROP COLUMN caused_by_event;
  ALTER TABLE facts DROP COLUMN source_page_id;
  ALTER TABLE timeline_entries DROP COLUMN source_page_id;
END
$rollback$;
