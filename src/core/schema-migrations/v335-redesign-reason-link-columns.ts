import type { Migration } from './types.ts';
import { STAMP_ROW_FUNCTION_PRE_V336 } from '../persistence/attribution-schema.ts';

// Slice 2a0: reason links used by the slice 1 preview reader. Facts and
// timeline_entries already have gbrain_write_attribution triggers that call
// this function; refresh its body after adding columns classified as content.
export const v335: Migration = {
  version: 335,
  name: 'redesign_reason_link_columns',
  idempotent: true,
  sql: `
    ALTER TABLE facts ADD COLUMN IF NOT EXISTS caused_by_event INTEGER;
    ALTER TABLE facts ADD COLUMN IF NOT EXISTS source_page_id INTEGER;
    ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS source_page_id INTEGER;
    ${STAMP_ROW_FUNCTION_PRE_V336};
  `,
};
