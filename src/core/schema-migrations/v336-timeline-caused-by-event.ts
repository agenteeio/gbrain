import type { Migration } from './types.ts';
import { STAMP_ROW_FUNCTION } from '../persistence/attribution-schema.ts';

export const v336: Migration = {
  version: 336,
  name: 'timeline_caused_by_event',
  idempotent: true,
  sql: `
    ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS caused_by_event INTEGER;
    ${STAMP_ROW_FUNCTION};
  `,
};
