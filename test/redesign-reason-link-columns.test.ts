import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { LATEST_VERSION, MIGRATIONS, runMigrations } from '../src/core/migrate.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import type { WriteAttribution } from '../src/core/persistence/attribution.ts';
import { createSqlPreviewReader } from '../ops/redesign/preview-summary-reader.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const rollbackSql = readFileSync(resolve(import.meta.dir, '../src/core/schema-migrations/v335-redesign-reason-link-columns.rollback.sql'), 'utf8');
const causedByEventRollbackSql = readFileSync(resolve(import.meta.dir, '../src/core/schema-migrations/v336-timeline-caused-by-event.rollback.sql'), 'utf8');

const EXPECTED_COLUMNS = [
  { table_name: 'facts', column_name: 'caused_by_event', data_type: 'integer', is_nullable: 'YES' },
  { table_name: 'facts', column_name: 'source_page_id', data_type: 'integer', is_nullable: 'YES' },
  { table_name: 'timeline_entries', column_name: 'source_page_id', data_type: 'integer', is_nullable: 'YES' },
];

let fresh: PGLiteEngine;

beforeAll(async () => {
  fresh = new PGLiteEngine();
  await fresh.connect({});
  await fresh.initSchema();
}, 120_000);

afterAll(async () => {
  await fresh?.disconnect();
});

function rawDb(engine: PGLiteEngine): { exec(sql: string): Promise<unknown> } {
  return (engine as unknown as { db: { exec(sql: string): Promise<unknown> } }).db;
}

async function openFreshEngine(): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    return engine;
  } catch (error) {
    await engine.disconnect();
    throw error;
  }
}

async function reasonLinkColumns(engine: PGLiteEngine) {
  return engine.executeRaw<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(`
    SELECT table_name, column_name, data_type, is_nullable
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND ((table_name = 'facts' AND column_name IN ('caused_by_event', 'source_page_id'))
        OR (table_name = 'timeline_entries' AND column_name = 'source_page_id'))
    ORDER BY table_name, column_name`);
}

async function causedByEventColumn(engine: PGLiteEngine) {
  return engine.executeRaw<{
    table_name: string;
    column_name: string;
    data_type: string;
    udt_name: string;
    is_nullable: string;
    column_default: string | null;
    ordinal_position: number;
  }>(`
    SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default, ordinal_position
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'timeline_entries' AND column_name = 'caused_by_event'`);
}

async function catalogColumns(engine: PGLiteEngine) {
  return engine.executeRaw<{
    table_name: string;
    column_name: string;
    ordinal_position: number;
    data_type: string;
    udt_name: string;
    is_nullable: string;
    column_default: string | null;
  }>(`
    SELECT table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default
    FROM information_schema.columns
    WHERE table_schema = current_schema()
    ORDER BY table_name, ordinal_position`);
}

async function attributionFunctionBody(engine: PGLiteEngine): Promise<string> {
  const [row] = await engine.executeRaw<{ body: string }>(`
    SELECT p.prosrc AS body
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = current_schema()
      AND p.proname = 'gbrain_stamp_write_attribution'
      AND p.pronargs = 0`);
  if (!row) throw new Error('v336_attribution_function_missing');
  return row.body;
}

async function insertPage(engine: PGLiteEngine, slug: string): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages
    (source_id, slug, type, title, compiled_truth, frontmatter, created_at, updated_at)
    VALUES ('default', $1, 'client', $1, 'Reason link fixture', '{"visibility":"world"}'::jsonb,
      '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')
    RETURNING id`, [slug]);
  if (!row) throw new Error(`reason_link_page_insert_failed:${slug}`);
  return Number(row.id);
}

async function insertFact(
  engine: PGLiteEngine,
  input: { slug: string; fact: string; causedByEvent?: number | null; sourcePageId?: number | null },
): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts
    (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, source_markdown_slug,
      source_page_id, caused_by_event)
    VALUES ('default', $1, $2, 'state', 'world', 'low', '2025-01-01T00:00:00Z', 'fixture', $1, $3, $4)
    RETURNING id`, [input.slug, input.fact, input.sourcePageId ?? null, input.causedByEvent ?? null]);
  if (!row) throw new Error(`reason_link_fact_insert_failed:${input.fact}`);
  return Number(row.id);
}

async function insertLegacyFact(engine: PGLiteEngine, slug: string, fact: string): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts
    (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, source_markdown_slug)
    VALUES ('default', $1, $2, 'state', 'world', 'low', '2025-01-01T00:00:00Z', 'fixture', $1)
    RETURNING id`, [slug, fact]);
  if (!row) throw new Error(`reason_link_legacy_fact_insert_failed:${fact}`);
  return Number(row.id);
}

async function insertTimeline(
  engine: PGLiteEngine,
  input: { pageId: number; summary: string; eventPageId?: number | null; sourcePageId?: number | null },
): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO timeline_entries
    (page_id, date, source, summary, detail, event_page_id, source_page_id)
    VALUES ($1, '2025-02-01', 'fixture', $2, '', $3, $4)
    RETURNING id`, [input.pageId, input.summary, input.eventPageId ?? null, input.sourcePageId ?? null]);
  if (!row) throw new Error(`reason_link_timeline_insert_failed:${input.summary}`);
  return Number(row.id);
}

async function insertLegacyTimeline(engine: PGLiteEngine, pageId: number, summary: string): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO timeline_entries
    (page_id, date, source, summary, detail, event_page_id)
    VALUES ($1, '2025-02-01', 'fixture', $2, '', NULL)
    RETURNING id`, [pageId, summary]);
  if (!row) throw new Error(`reason_link_legacy_timeline_insert_failed:${summary}`);
  return Number(row.id);
}

function previewExecutor(engine: PGLiteEngine): SqlExecutor {
  return {
    dialect: 'pglite',
    capabilities: {
      maxBindParamsPerStatement: 30_000,
      transactionAdvisoryLocks: false,
      probesEmbeddingCast: false,
    },
    async query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      const rows = await engine.executeRaw<R>(sql, [...params]);
      return { rows, affectedRows: rows.length };
    },
    executeRaw: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => engine.executeRaw<R>(sql, params),
  } as unknown as SqlExecutor;
}

describe('redesign reason-link columns v335/v336', () => {
  test('fresh PGLite schema has the v335 reason columns and v336 timeline cause column', async () => {
    expect(LATEST_VERSION).toBe(336);
    expect(await fresh.getConfig('version')).toBe('336');
    expect(await reasonLinkColumns(fresh)).toEqual(EXPECTED_COLUMNS);
    expect(await causedByEventColumn(fresh)).toEqual([{
      table_name: 'timeline_entries',
      column_name: 'caused_by_event',
      data_type: 'integer',
      udt_name: 'int4',
      is_nullable: 'YES',
      column_default: null,
      ordinal_position: 9,
    }]);

    const triggers = await fresh.executeRaw<{ table_name: string; trigger_name: string; function_name: string; function_body: string }>(`
      SELECT table_rel.relname AS table_name, trigger_row.tgname AS trigger_name,
        function_row.proname AS function_name, pg_get_functiondef(function_row.oid) AS function_body
      FROM pg_trigger trigger_row
      JOIN pg_class table_rel ON table_rel.oid = trigger_row.tgrelid
      JOIN pg_proc function_row ON function_row.oid = trigger_row.tgfoid
      WHERE NOT trigger_row.tgisinternal AND trigger_row.tgname = 'gbrain_write_attribution'
        AND table_rel.relname IN ('facts', 'timeline_entries')
      ORDER BY table_rel.relname`);
    expect(triggers.map(({ table_name, trigger_name, function_name }) => ({ table_name, trigger_name, function_name }))).toEqual([
      { table_name: 'facts', trigger_name: 'gbrain_write_attribution', function_name: 'gbrain_stamp_write_attribution' },
      { table_name: 'timeline_entries', trigger_name: 'gbrain_write_attribution', function_name: 'gbrain_stamp_write_attribution' },
    ]);
    expect(triggers.every(row => row.function_body.includes('caused_by_event') && row.function_body.includes('source_page_id'))).toBe(true);
  });

  test('upgrading a v334 brain preserves old rows and leaves the new columns NULL', async () => {
    const engine = await openFreshEngine();
    try {
      const slug = 'clients/reason-link-upgrade';
      const pageId = await insertPage(engine, slug);
      const factId = await insertLegacyFact(engine, slug, 'Existing fact');
      const timelineId = await insertLegacyTimeline(engine, pageId, 'Existing timeline event');
      const beforeFact = await engine.executeRaw('SELECT id, entity_slug, fact, kind, visibility, source, source_markdown_slug FROM facts WHERE id=$1', [factId]);
      const beforeTimeline = await engine.executeRaw('SELECT id, page_id, date, source, summary, detail, event_page_id FROM timeline_entries WHERE id=$1', [timelineId]);
      const beforeCounts = {
        facts: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM facts'))[0]?.count),
        timeline: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM timeline_entries'))[0]?.count),
      };

      await rawDb(engine).exec(`ALTER TABLE facts DROP COLUMN IF EXISTS caused_by_event;
        ALTER TABLE facts DROP COLUMN IF EXISTS source_page_id;
        ALTER TABLE timeline_entries DROP COLUMN IF EXISTS source_page_id;
        ALTER TABLE timeline_entries DROP COLUMN IF EXISTS caused_by_event;`);
      expect(await causedByEventColumn(engine)).toEqual([]);
      await engine.setConfig('version', '334');
      const result = await runMigrations(engine);

      expect(result).toEqual({ applied: 2, current: 336 });
      expect(await engine.getConfig('version')).toBe('336');
      expect(await reasonLinkColumns(engine)).toEqual(EXPECTED_COLUMNS);
      expect(await causedByEventColumn(engine)).toMatchObject([{
        table_name: 'timeline_entries',
        column_name: 'caused_by_event',
        data_type: 'integer',
        udt_name: 'int4',
        is_nullable: 'YES',
        column_default: null,
      }]);
      expect(await engine.executeRaw('SELECT id, entity_slug, fact, kind, visibility, source, source_markdown_slug FROM facts WHERE id=$1', [factId])).toEqual(beforeFact);
      expect(await engine.executeRaw('SELECT id, page_id, date, source, summary, detail, event_page_id FROM timeline_entries WHERE id=$1', [timelineId])).toEqual(beforeTimeline);
      expect({
        facts: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM facts'))[0]?.count),
        timeline: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM timeline_entries'))[0]?.count),
      }).toEqual(beforeCounts);
      expect(await engine.executeRaw('SELECT caused_by_event, source_page_id FROM facts WHERE id=$1', [factId])).toEqual([{ caused_by_event: null, source_page_id: null }]);
      expect(await engine.executeRaw('SELECT source_page_id FROM timeline_entries WHERE id=$1', [timelineId])).toEqual([{ source_page_id: null }]);
      expect(await engine.executeRaw('SELECT caused_by_event FROM timeline_entries WHERE id=$1', [timelineId])).toEqual([{ caused_by_event: null }]);
      expect(await engine.executeRaw('SELECT count(*)::int AS count FROM timeline_entries WHERE caused_by_event IS NOT NULL')).toEqual([{ count: 0 }]);

      const repeat = await runMigrations(engine);
      expect(repeat).toEqual({ applied: 0, current: 336 });
      expect(await engine.getConfig('version')).toBe('336');
    } finally {
      await engine.disconnect();
    }
  }, 120_000);

  test('migration SQL is idempotent on an already-columned brain and changes no rows', async () => {
    const migration = MIGRATIONS.find(candidate => candidate.version === 335);
    expect(migration).toMatchObject({ name: 'redesign_reason_link_columns', idempotent: true });
    if (!migration?.sql) throw new Error('v335_migration_sql_missing');

    const pageId = await insertPage(fresh, 'clients/reason-link-idempotent');
    const sourcePageId = await insertPage(fresh, 'notes/reason-link-source');
    const timelineId = await insertTimeline(fresh, { pageId, summary: 'Idempotent event', sourcePageId });
    const factId = await insertFact(fresh, { slug: 'clients/reason-link-idempotent', fact: 'Idempotent fact', causedByEvent: timelineId, sourcePageId });
    const before = {
      facts: await fresh.executeRaw('SELECT id, fact, caused_by_event, source_page_id FROM facts WHERE id=$1', [factId]),
      timeline: await fresh.executeRaw('SELECT id, summary, source_page_id FROM timeline_entries WHERE id=$1', [timelineId]),
    };

    await rawDb(fresh).exec(migration.sql);
    await rawDb(fresh).exec(migration.sql);

    expect({
      facts: await fresh.executeRaw('SELECT id, fact, caused_by_event, source_page_id FROM facts WHERE id=$1', [factId]),
      timeline: await fresh.executeRaw('SELECT id, summary, source_page_id FROM timeline_entries WHERE id=$1', [timelineId]),
    }).toEqual(before);
  });

  test('v336 SQL reapplication and rollback affect only the nullable timeline column', async () => {
    const migration = MIGRATIONS.find(candidate => candidate.version === 336);
    expect(migration).toMatchObject({ name: 'timeline_caused_by_event', idempotent: true });
    if (!migration?.sql) throw new Error('v336_migration_sql_missing');

    const engine = await openFreshEngine();
    try {
      const ownerPageId = await insertPage(engine, 'clients/reason-link-cause-owner');
      const decisionPageId = await insertPage(engine, 'decisions/reason-link-cause');
      const projectionPageId = await insertPage(engine, 'events/reason-link-projection');
      expect(decisionPageId).not.toBe(projectionPageId);
      await rawDb(engine).exec('ALTER TABLE timeline_entries DROP COLUMN caused_by_event');
      expect(await causedByEventColumn(engine)).toEqual([]);
      const timelineId = await insertTimeline(engine, {
        pageId: ownerPageId,
        eventPageId: projectionPageId,
        summary: 'Decision-linked projection',
      });
      expect(decisionPageId).not.toBe(timelineId);

      const beforeRows = await engine.executeRaw(
        'SELECT id, page_id, date, source, summary, detail, event_page_id FROM timeline_entries WHERE id=$1',
        [timelineId],
      );
      const beforeCounts = {
        pages: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM pages'))[0]?.count),
        timeline: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM timeline_entries'))[0]?.count),
      };

      await rawDb(engine).exec(migration.sql);
      const rowsAfterFirstApply = await engine.executeRaw(
        'SELECT id, page_id, date, source, summary, detail, event_page_id, caused_by_event FROM timeline_entries WHERE id=$1',
        [timelineId],
      );
      await rawDb(engine).exec(migration.sql);
      expect(await engine.executeRaw(
        'SELECT id, page_id, date, source, summary, detail, event_page_id, caused_by_event FROM timeline_entries WHERE id=$1',
        [timelineId],
      )).toEqual(rowsAfterFirstApply);
      expect(rowsAfterFirstApply).toEqual([{
        ...(beforeRows[0] as Record<string, unknown>),
        caused_by_event: null,
      }]);

      const [causeColumn] = await causedByEventColumn(engine);
      const timelineColumnPositions = await engine.executeRaw<{ ordinal_position: number }>(`
        SELECT ordinal_position FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'timeline_entries'`);
      expect(causeColumn).toMatchObject({
        data_type: 'integer',
        udt_name: 'int4',
        is_nullable: 'YES',
        column_default: null,
      });
      expect(causeColumn?.ordinal_position).toBe(Math.max(...timelineColumnPositions.map((row) => row.ordinal_position)));

      await engine.transaction(async (tx) => {
        await tx.executeRaw('UPDATE timeline_entries SET caused_by_event=$1 WHERE id=$2', [decisionPageId, timelineId]);
        const [linked] = await tx.executeRaw<{
          caused_by_event: number;
          event_page_id: number;
          reason_page_id: number;
          projected_page_id: number;
        }>(`SELECT entry.caused_by_event, entry.event_page_id,
              reason_page.id AS reason_page_id, projection_page.id AS projected_page_id
            FROM timeline_entries entry
            JOIN pages reason_page ON reason_page.id = entry.caused_by_event
            JOIN pages projection_page ON projection_page.id = entry.event_page_id
            WHERE entry.id = $1`, [timelineId]);
        expect(linked).toEqual({
          caused_by_event: decisionPageId,
          event_page_id: projectionPageId,
          reason_page_id: decisionPageId,
          projected_page_id: projectionPageId,
        });
      });

      const v336AttributionFunction = await attributionFunctionBody(engine);
      const rollbackRefusal = await rawDb(engine).exec(causedByEventRollbackSql).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rollbackRefusal).toBeInstanceOf(Error);
      expect((rollbackRefusal as Error).message)
        .toBe('Cannot roll back v336: timeline_entries.caused_by_event contains data');
      expect(await engine.executeRaw(
        'SELECT caused_by_event, event_page_id FROM timeline_entries WHERE id=$1',
        [timelineId],
      )).toEqual([{ caused_by_event: decisionPageId, event_page_id: projectionPageId }]);
      expect(await attributionFunctionBody(engine)).toBe(v336AttributionFunction);

      const beforeRollbackColumns = await catalogColumns(engine);
      const rowsBeforeRollback = await engine.executeRaw(
        'SELECT id, page_id, date, source, summary, detail, event_page_id FROM timeline_entries WHERE id=$1',
        [timelineId],
      );
      expect(rowsBeforeRollback).toEqual(beforeRows);

      await engine.executeRaw('UPDATE timeline_entries SET caused_by_event=NULL WHERE id=$1', [timelineId]);
      expect(await engine.executeRaw<{ count: number }>(
        'SELECT count(*)::int AS count FROM timeline_entries WHERE caused_by_event IS NOT NULL',
      )).toEqual([{ count: 0 }]);
      await rawDb(engine).exec(causedByEventRollbackSql);

      expect(await causedByEventColumn(engine)).toEqual([]);
      expect((await catalogColumns(engine))).toEqual(beforeRollbackColumns.filter((column) =>
        !(column.table_name === 'timeline_entries' && column.column_name === 'caused_by_event'),
      ));
      expect(await reasonLinkColumns(engine)).toEqual(EXPECTED_COLUMNS);
      expect(await engine.getConfig('version')).toBe('336');
      expect(await engine.executeRaw(
        'SELECT id, page_id, date, source, summary, detail, event_page_id FROM timeline_entries WHERE id=$1',
        [timelineId],
      )).toEqual(beforeRows);
      expect({
        pages: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM pages'))[0]?.count),
        timeline: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM timeline_entries'))[0]?.count),
      }).toEqual(beforeCounts);
    } finally {
      await engine.disconnect();
    }
  }, 120_000);

  test('slice 1 preview reader resolves a fact to its existing PGLite timeline row', async () => {
    const slug = 'clients/reason-link-preview';
    const pageId = await insertPage(fresh, slug);
    const sourcePageId = await insertPage(fresh, 'notes/reason-link-preview-source');
    const timelineId = await insertTimeline(fresh, { pageId, summary: 'Reason link timeline event', sourcePageId });
    const factId = await insertFact(fresh, { slug, fact: 'Reason-linked fact', causedByEvent: timelineId });

    const result = await createSqlPreviewReader(previewExecutor(fresh)).readEvidence(slug, '2025-03-01T00:00:00Z');

    expect(result.evidence.facts.map(({ id, caused_by_event }) => ({ id, caused_by_event }))).toContainEqual({ id: factId, caused_by_event: timelineId });
    expect(result.evidence.events.map(({ id, source_page_id }) => ({ id, source_page_id }))).toContainEqual({ id: timelineId, source_page_id: sourcePageId });
    expect(result.refusals).toEqual([]);
  }, 120_000);

  test('coordinator attribution stamps inserts and treats caused_by_event as content', async () => {
    const slug = 'clients/reason-link-attribution';
    const pageId = await insertPage(fresh, slug);
    const timelineId = await insertTimeline(fresh, { pageId, summary: 'Attribution event' });
    const firstWriter: WriteAttribution = { requestId: null, principal: { kind: 'application', id: 'test:first-writer' } };
    const secondWriter: WriteAttribution = { requestId: null, principal: { kind: 'application', id: 'test:second-writer' } };
    const [inserted] = await fresh.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      return tx.executeRaw<{ id: number }>(`INSERT INTO facts
        (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, source_markdown_slug)
        VALUES ('default', $1, 'Attributed reason fact', 'state', 'world', 'low', '2025-01-01T00:00:00Z', 'fixture', $1)
        RETURNING id`, [slug]);
    }, firstWriter));
    const factId = Number(inserted?.id);
    const [before] = await fresh.executeRaw<{ write_principal_id: string | null; last_write_principal_id: string | null; caused_by_event: number | null }>(
      'SELECT write_principal_id, last_write_principal_id, caused_by_event FROM facts WHERE id=$1', [factId]);
    expect(before).toEqual({ write_principal_id: 'test:first-writer', last_write_principal_id: 'test:first-writer', caused_by_event: null });

    await fresh.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
      await tx.executeRaw('UPDATE facts SET caused_by_event=$1 WHERE id=$2', [timelineId, factId]);
    }, secondWriter));

    const [after] = await fresh.executeRaw<{ write_principal_id: string | null; last_write_principal_id: string | null; caused_by_event: number | null }>(
      'SELECT write_principal_id, last_write_principal_id, caused_by_event FROM facts WHERE id=$1', [factId]);
    expect(after).toEqual({ write_principal_id: 'test:first-writer', last_write_principal_id: 'test:second-writer', caused_by_event: timelineId });
  }, 120_000);

  test('rollback refuses populated links, then drops empty links and leaves both stamp triggers usable', async () => {
    const engine = await openFreshEngine();
    try {
      const slug = 'clients/reason-link-rollback';
      const pageId = await insertPage(engine, slug);
      const sourcePageId = await insertPage(engine, 'notes/reason-link-rollback-source');
      const timelineId = await insertTimeline(engine, { pageId, summary: 'Rollback event', sourcePageId });
      const factId = await insertFact(engine, { slug, fact: 'Rollback fact', causedByEvent: timelineId, sourcePageId });
      const db = rawDb(engine);

      await expect(db.exec(rollbackSql)).rejects.toThrow(/Cannot roll back v335: reason-link data remains/);
      await engine.executeRaw('UPDATE facts SET caused_by_event=NULL, source_page_id=NULL WHERE id=$1', [factId]);
      await engine.executeRaw('UPDATE timeline_entries SET source_page_id=NULL WHERE id=$1', [timelineId]);
      await db.exec(rollbackSql);

      expect(await reasonLinkColumns(engine)).toEqual([]);
      await engine.executeRaw("UPDATE facts SET fact = fact || ' after rollback' WHERE id=$1", [factId]);
      await engine.executeRaw("UPDATE timeline_entries SET summary = summary || ' after rollback' WHERE id=$1", [timelineId]);
      expect(await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE id=$1', [factId])).toEqual([{ fact: 'Rollback fact after rollback' }]);
      expect(await engine.executeRaw<{ summary: string }>('SELECT summary FROM timeline_entries WHERE id=$1', [timelineId])).toEqual([
        { summary: 'Rollback event after rollback' },
      ]);
    } finally {
      await engine.disconnect();
    }
  }, 120_000);
});
