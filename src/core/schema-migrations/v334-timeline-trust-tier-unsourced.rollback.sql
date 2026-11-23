DO $$ BEGIN
  IF to_regclass('timeline_unsourced_backfill_c08') IS NULL THEN
    RAISE EXCEPTION 'Cannot roll back v334: timeline_unsourced_backfill_c08 is missing';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM timeline_entries t
    WHERE t.trust_tier = 'unsourced'
      AND NOT EXISTS (
        SELECT 1
        FROM timeline_unsourced_backfill_c08 b
        WHERE b.entry_id = t.id
      )
  ) THEN
    RAISE EXCEPTION 'Cannot roll back v334: unsourced timeline entries have no C08 backfill record';
  END IF;

  -- Restoring a higher tier is a raise the trust trigger refuses; the owner-run rollback relaxes it for this one update.
  ALTER TABLE timeline_entries DISABLE TRIGGER trust_tier_stamp;
  UPDATE timeline_entries t
  SET trust_tier = b.old_trust_tier
  FROM timeline_unsourced_backfill_c08 b
  WHERE t.id = b.entry_id
    AND t.trust_tier = 'unsourced';
  SET CONSTRAINTS ALL IMMEDIATE;
  ALTER TABLE timeline_entries ENABLE TRIGGER trust_tier_stamp;

  ALTER TABLE timeline_entries DROP CONSTRAINT IF EXISTS timeline_entries_trust_tier_check;
  ALTER TABLE timeline_entries ADD CONSTRAINT timeline_entries_trust_tier_check
    CHECK (trust_tier IN ('user_confirmed','operator_curated','tool_observed','agent_written','unknown','external_untrusted'));
END $$;
