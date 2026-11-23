import type { Migration } from './types.ts';

export const v332: Migration = {
  version: 332,
  name: 'facts_kind_spec',
  idempotent: true,
  sql: `
    CREATE TABLE IF NOT EXISTS facts_kind_backfill_v332 (
      fact_id BIGINT PRIMARY KEY,
      old_kind TEXT NOT NULL,
      new_kind TEXT NOT NULL,
      backfilled_at TIMESTAMPTZ DEFAULT now()
    );

    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'facts_kind_check'
          AND conrelid = 'facts'::regclass
          AND pg_get_constraintdef(oid) LIKE '%metric%'
      ) THEN
        ALTER TABLE facts DROP CONSTRAINT IF EXISTS facts_kind_check;
        -- The old validated six-kind check implies this widened predicate for
        -- every existing row. NOT VALID avoids scanning the table while the
        -- short ACCESS EXCLUSIVE DDL lock is held; new and updated rows are
        -- still checked as soon as the constraint is added.
        ALTER TABLE facts ADD CONSTRAINT facts_kind_check
          CHECK (kind IN ('event','preference','commitment','belief','fact','idea','state','rule','metric')) NOT VALID;
      END IF;
    END $$;
  `,
};
