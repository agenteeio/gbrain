-- Phase 1 takes SHARE ROW EXCLUSIVE on facts before its precheck. A concurrent
-- spec-kind write either commits first and the precheck refuses atomically, or
-- waits until phase 1 commits and is rejected by the legacy check.
-- Run phase 1 and phase 2 as separate transactions. Execute this file with
-- psql without a wrapping BEGIN, or run each phase in separate -c invocations.
DO $$ BEGIN
  IF to_regclass('facts_kind_backfill_v332') IS NULL THEN
    RAISE EXCEPTION 'Cannot roll back v332: facts_kind_backfill_v332 is missing';
  END IF;

  LOCK TABLE facts IN SHARE ROW EXCLUSIVE MODE;

  IF EXISTS (
    SELECT 1
    FROM facts f
    WHERE f.kind IN ('state', 'rule', 'metric')
      AND NOT EXISTS (
        SELECT 1
        FROM facts_kind_backfill_v332 b
        WHERE b.fact_id = f.id
          AND b.new_kind = f.kind
      )
  ) THEN
    RAISE EXCEPTION 'Cannot roll back v332: spec-kind facts without a backfill record remain';
  END IF;

  UPDATE facts f
  SET kind = b.old_kind
  FROM facts_kind_backfill_v332 b
  WHERE f.id = b.fact_id
    AND f.kind = b.new_kind;

  ALTER TABLE facts DROP CONSTRAINT IF EXISTS facts_kind_check;
  ALTER TABLE facts ADD CONSTRAINT facts_kind_check
    CHECK (kind IN ('event','preference','commitment','belief','fact','idea')) NOT VALID;
END $$;

-- PHASE 2: run as a separate transaction after phase 1 commits
ALTER TABLE facts VALIDATE CONSTRAINT facts_kind_check;
