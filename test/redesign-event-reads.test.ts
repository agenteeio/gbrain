import { afterAll, beforeAll, describe, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PGLITE_SCHEMA_SQL } from '../src/core/pglite-schema.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { pgliteExecutor } from '../src/core/engine-sql/dialect-pglite.ts';
import { applyTransactionSettings, readTransactionSettings } from '../src/core/engine-sql/transaction-settings.ts';
import { unscopedExecutor } from '../src/core/engine-sql/brands.ts';
import * as timelineSql from '../src/core/engine-sql/timeline.ts';
import { assertRedesignEventReadFiltering } from './helpers/redesign-event-reads.ts';

let database: PGlite;
let engine: BrainEngine;

const TEST_ONLY_DDL = [
  'ALTER TABLE pages ADD COLUMN IF NOT EXISTS page_readers TEXT[]',
  'ALTER TABLE pages ADD COLUMN IF NOT EXISTS folder_rule_ids TEXT[]',
  "ALTER TABLE pages ADD COLUMN IF NOT EXISTS trust_tier TEXT NOT NULL DEFAULT 'human_written'",
  'ALTER TABLE pages ADD COLUMN IF NOT EXISTS write_origin JSONB',
  'ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS source_page_id INTEGER',
  'ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS caused_by_event INTEGER',
  'ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS event_page_id INTEGER',
  "ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS trust_tier TEXT NOT NULL DEFAULT 'human_written'",
  'ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS write_origin JSONB',
  `CREATE TABLE IF NOT EXISTS slug_rename_history (
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    old_slug TEXT NOT NULL,
    new_slug TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (source_id, old_slug, new_slug)
  )`,
  'CREATE TABLE IF NOT EXISTS access_pending_coverage (source_id TEXT NOT NULL, prefix TEXT NOT NULL)',
  'CREATE OR REPLACE FUNCTION gbrain_access_folder_rules(TEXT, TEXT) RETURNS TEXT[] LANGUAGE SQL IMMUTABLE AS $$ SELECT ARRAY[]::TEXT[] $$',
  'CREATE OR REPLACE FUNCTION gbrain_access_pending_covers(TEXT, TEXT) RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE AS $$ SELECT FALSE $$',
  'CREATE OR REPLACE FUNCTION gbrain_access_state_unreadable() RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE AS $$ SELECT FALSE $$',
  'CREATE OR REPLACE FUNCTION gbrain_access_origin_restricted(INTEGER, TEXT, TEXT, JSONB) RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE AS $$ SELECT FALSE $$',
];

beforeAll(async () => {
  database = new PGlite({ extensions: { vector, pg_trgm } });
  await database.exec(PGLITE_SCHEMA_SQL);
  for (const ddl of TEST_ONLY_DDL) await database.exec(ddl);
  const wrap = (sql: ReturnType<typeof pgliteExecutor>, canTransact: boolean): BrainEngine => {
    const executor = unscopedExecutor(sql, 'timeline read regression: one isolated PGLite connection');
    const adapter = {
      executeRaw: executor.executeRaw,
      readTransactionSettings: (names: readonly string[]) => readTransactionSettings(executor, names),
      applyTransactionSettings: (names: readonly string[], values: readonly string[]) => applyTransactionSettings(executor, names, values),
      transaction: canTransact ? <T>(fn: (tx: BrainEngine) => Promise<T>) => sql.transaction!((txSql) => fn(wrap(txSql, false))) : undefined,
      getTimeline: (slug: string, opts?: Parameters<typeof timelineSql.getTimeline>[2]) => timelineSql.getTimeline(executor, slug, opts),
      getTimelineForDate: (date: string, opts?: Parameters<typeof timelineSql.getTimelineForDate>[2]) => timelineSql.getTimelineForDate(executor, date, opts),
      getSince: (date: string, opts?: Parameters<typeof timelineSql.getSince>[2]) => timelineSql.getSince(executor, date, opts),
      getOnThisDay: (opts?: Parameters<typeof timelineSql.getOnThisDay>[1]) => timelineSql.getOnThisDay(executor, opts),
      getLastSeen: (slug: string, opts?: Parameters<typeof timelineSql.getLastSeen>[2]) => timelineSql.getLastSeen(executor, slug, opts),
    };
    return adapter as unknown as BrainEngine;
  };
  engine = wrap(pgliteExecutor(database), true);
}, 60_000);

afterAll(async () => {
  await database.close();
}, 60_000);

describe('redesign timeline event reads on PGLite', () => {
  test('checks all page pointers before ordering and limits, including current readers and proactive eligibility', async () => {
    await assertRedesignEventReadFiltering(engine);
  }, 60_000);
});
