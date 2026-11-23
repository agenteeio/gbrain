import type { Migration } from './types.ts';

export const v333: Migration = {
  version: 333,
  name: 'validate_facts_kind_check',
  transaction: true,
  idempotent: true,
  sql: `
    DO $$ BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'facts_kind_check'
          AND conrelid = 'facts'::regclass
          AND NOT convalidated
      ) THEN
        -- PostgreSQL validates existing rows under SHARE UPDATE EXCLUSIVE,
        -- allowing ordinary reads and writes to continue during the scan.
        ALTER TABLE facts VALIDATE CONSTRAINT facts_kind_check;
      END IF;
    END $$;
  `,
};
