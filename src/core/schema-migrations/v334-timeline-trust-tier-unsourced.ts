import type { Migration } from './types.ts';

export const v334: Migration = {
  version: 334,
  name: 'timeline_trust_tier_unsourced',
  idempotent: true,
  sql: `
    CREATE TABLE IF NOT EXISTS timeline_unsourced_backfill_c08 (
      entry_id INTEGER PRIMARY KEY,
      old_source TEXT,
      old_trust_tier TEXT,
      backfilled_at TIMESTAMPTZ DEFAULT now()
    );

    DO $$ BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'timeline_entries_trust_tier_check'
          AND conrelid = 'timeline_entries'::regclass
      ) THEN
        ALTER TABLE timeline_entries DROP CONSTRAINT timeline_entries_trust_tier_check;
      END IF;
      ALTER TABLE timeline_entries ADD CONSTRAINT timeline_entries_trust_tier_check
        CHECK (trust_tier IN ('user_confirmed','operator_curated','tool_observed','agent_written','unknown','external_untrusted','unsourced')) NOT VALID;
      ALTER TABLE timeline_entries VALIDATE CONSTRAINT timeline_entries_trust_tier_check;
    END $$;
  `,
};
