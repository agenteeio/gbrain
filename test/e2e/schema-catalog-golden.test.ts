/**
 * Refactor wave 1 E4 / EO12 / T-G13 — Postgres catalog goldens (E2E).
 *
 * Pins the full Postgres schema end state captured on master (columns incl.
 * ordinal position, defaults, indexes, constraints incl. CHECK text,
 * triggers, function signature + body hash, views, policies, grants, RLS
 * flags, sequences, extensions) so W2/W3 must reproduce it byte for byte.
 *
 * Init paths, each on a FRESH throwaway database per capture (so configs and
 * runs never bleed into each other):
 *   - engine init: `PostgresEngine.connect` + `initSchema()` (bootstrap +
 *     policy-applied SCHEMA_SQL + all migrations), at the three
 *     CATALOG_CONFIGS (default, 4096 dims, portuguese FTS).
 *   - `db.initSchema()` (src/core/db.ts): forward-reference bootstrap + RAW
 *     SCHEMA_SQL, no migration chain. It applies neither the embedding-dims
 *     rewrite nor the FTS/index policies, so its end state is
 *     config-independent on master: one golden, plus an assertion that the
 *     other two configs produce the identical catalog.
 *   - optional PgBouncer arm (GBRAIN_PGBOUNCER_URL + GBRAIN_PGBOUNCER_DIRECT_URL):
 *     engine init through the transaction-mode pooler reaches the same
 *     catalog as direct Postgres.
 * T-G13: the cross-engine PG <-> PGLite column comparison stays name-based
 * (the existing diffSnapshots contract); ordinals are pinned per engine by
 * the goldens only.
 *
 * Every golden capture runs twice (`expectNormalizerStable`), proving the
 * `schema-catalog-lines-v1` normalizer; the connecting role is placeholdered.
 * Server-version caveat: pg_get_*def text is rendered by the server, so the
 * goldens assume the CI image (pgvector/pgvector:pg16); extension VERSIONS
 * are deliberately not captured (the pg16 tag floats pgvector minors).
 *
 * Regenerate deliberately:
 *   GBRAIN_TEST_UPDATE_GOLDENS=1 DATABASE_URL=... bun test test/e2e/schema-catalog-golden.test.ts
 */

import { describe, test, expect } from 'bun:test';
import postgres from '#postgres';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { MIGRATIONS } from '../../src/core/migrate.ts';
import * as db from '../../src/core/db.ts';
import { STAMP_ROW_FUNCTION_PRE_V336 } from '../../src/core/persistence/attribution-schema.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { expectNormalizerStable } from '../helpers/golden.ts';
import {
  CATALOG_CONFIGS,
  type CatalogConfig,
  capturePgliteEngineCatalog,
  catalogGoldenNormalizer,
  expectCatalogGolden,
  postgresCatalogQuery,
  withCatalogConfig,
} from '../helpers/schema-catalog.ts';
import {
  type CatalogSnapshot,
  type SchemaSnapshot,
  diffCatalogSnapshots,
  diffSnapshots,
  formatCatalogDiffForFailure,
  formatDiffForFailure,
  isCleanDiff,
  snapshotCatalog,
} from '../helpers/schema-diff.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const V336_ROLLBACK_SQL = readFileSync(resolve(import.meta.dir, '../../src/core/schema-migrations/v336-timeline-caused-by-event.rollback.sql'), 'utf8');
const skip = !DATABASE_URL;
const POOLED_URL = process.env.GBRAIN_PGBOUNCER_URL;
const POOLED_DIRECT_URL = process.env.GBRAIN_PGBOUNCER_DIRECT_URL;
const skipPooled = !POOLED_URL || !POOLED_DIRECT_URL;

if (skip) console.log('Skipping E2E schema catalog goldens (DATABASE_URL not set)');

function functionBodyFromSql(definition: string): string {
  const match = definition.match(/AS \$fn\$([\s\S]*)\$fn\$$/);
  if (!match) throw new Error('schema_function_definition_has_unexpected_format');
  return match[1];
}

const CAPTURE_TIMEOUT = 240_000;
/** Same allowlist as test/e2e/schema-drift.test.ts (Postgres-only by design). */
const PG_ONLY_TABLES = ['file_migration_ledger'];
/** F4b planner-stats accounting: PGLite-only by design (Postgres has autovacuum). */
const PGLITE_ONLY_TABLES = ['planner_stats_deltas', 'planner_stats_state'];

function withDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

/** Create a throwaway database on `adminUrl`'s server, run fn, drop it. */
async function withFreshDatabase<T>(adminUrl: string, fn: (name: string) => Promise<T>): Promise<T> {
  assertSafeE2eDatabaseUrl(adminUrl);
  const name = `gbrain_test_catalog_${randomUUID().replace(/-/g, '')}`;
  const admin = postgres(adminUrl, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await admin.unsafe(`CREATE DATABASE ${name}`);
    try {
      return await fn(name);
    } finally {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
}

async function captureEngineInit(adminUrl = DATABASE_URL!, connectUrl = DATABASE_URL!): Promise<CatalogSnapshot> {
  return withFreshDatabase(adminUrl, async (name) => {
    const engine = new PostgresEngine();
    try {
      await engine.connect({ database_url: withDatabase(connectUrl, name), poolSize: 2 });
      await engine.initSchema();
      const version = await engine.getConfig('version');
      if (version !== '336') throw new Error(`engine_init_schema_version_expected_336_received_${version}`);
      const snapshot = await snapshotCatalog(postgresCatalogQuery(engine.sql));
      assertCausedByEventColumn(snapshot);
      return snapshot;
    } finally {
      await engine.disconnect();
    }
  });
}

async function captureDbInitSchema(): Promise<CatalogSnapshot> {
  return withFreshDatabase(DATABASE_URL!, async (name) => {
    await db.connect({ database_url: withDatabase(DATABASE_URL!, name) });
    try {
      await db.initSchema();
      const [version] = await db.getConnection().unsafe<{ value: string }[]>("SELECT value FROM config WHERE key = 'version'");
      if (version?.value !== '1') throw new Error(`raw_schema_init_version_expected_1_received_${version?.value}`);
      const snapshot = await snapshotCatalog(postgresCatalogQuery(db.getConnection()));
      assertCausedByEventColumn(snapshot);
      return snapshot;
    } finally {
      await db.disconnect();
    }
  });
}

async function captureStable(config: CatalogConfig, capture: () => Promise<CatalogSnapshot>): Promise<CatalogSnapshot> {
  return withCatalogConfig(config, () => expectNormalizerStable(capture, catalogGoldenNormalizer));
}

function assertSameCatalog(label: string, expected: CatalogSnapshot, actual: CatalogSnapshot): void {
  const diff = diffCatalogSnapshots(expected, actual, { compareOrdinals: true });
  if (diff.length > 0) throw new Error(`${label}:\n${formatCatalogDiffForFailure(diff)}`);
  expect(diff).toEqual([]);
}

function assertCausedByEventColumn(snapshot: CatalogSnapshot): void {
  const column = snapshot.tables
    .find((table) => table.name === 'timeline_entries')
    ?.columns.find((candidate) => candidate.name === 'caused_by_event');
  expect(column).toMatchObject({
    name: 'caused_by_event',
    dataType: 'integer',
    udtName: 'int4',
    isNullable: true,
    columnDefault: null,
  });
}

/** Column view of a catalog in the shape the existing name-based drift gate diffs. */
function toSchemaSnapshot(snap: CatalogSnapshot): SchemaSnapshot {
  const out: SchemaSnapshot = new Map();
  for (const t of [...snap.tables, ...snap.viewColumns.map((v) => ({ name: v.view, columns: v.columns }))]) {
    out.set(t.name, new Map(t.columns.map((c) => [c.name, {
      dataType: c.dataType, udtName: c.udtName, isNullable: c.isNullable, columnDefault: c.columnDefault,
    }])));
  }
  return out;
}

const captured = new Map<string, CatalogSnapshot>();
function requireCaptured(key: string): CatalogSnapshot {
  const snap = captured.get(key);
  if (!snap) throw new Error(`capture ${key} did not run (an earlier test in this file failed)`);
  return snap;
}

describe.skipIf(skip)('Postgres catalog goldens (E4, E2E)', () => {
  for (const config of CATALOG_CONFIGS) {
    test(`engine init, ${config.name}`, async () => {
      const snap = await captureStable(config, () => captureEngineInit());
      captured.set(`engine:${config.name}`, snap);
      expectCatalogGolden(`catalog/postgres-engine-init-${config.name}`, snap);
    }, CAPTURE_TIMEOUT);
  }

  test('db.initSchema() (raw SCHEMA_SQL, no migrations), default config', async () => {
    const snap = await captureStable(CATALOG_CONFIGS[0], captureDbInitSchema);
    captured.set('db:default', snap);
    expectCatalogGolden('catalog/postgres-db-initschema', snap);
  }, CAPTURE_TIMEOUT);

  test('caused_by_event is nullable integer/int4 with no default in every init configuration', () => {
    for (const config of CATALOG_CONFIGS) assertCausedByEventColumn(requireCaptured(`engine:${config.name}`));
    assertCausedByEventColumn(requireCaptured('db:default'));
  });

  test('v336 rollback removes only its column from a disposable upgraded database and preserves rows', async () => {
    await withFreshDatabase(DATABASE_URL!, async (name) => {
      const engine = new PostgresEngine();
      try {
        await engine.connect({ database_url: withDatabase(DATABASE_URL!, name), poolSize: 2 });
        await engine.initSchema();
        if (await engine.getConfig('version') !== '336') throw new Error('rollback_fixture_did_not_reach_v336');

        const causeMigration = MIGRATIONS.find((migration) => migration.version === 336);
        if (!causeMigration?.sql) throw new Error('v336_migration_sql_missing');
        await engine.executeRaw('ALTER TABLE timeline_entries DROP COLUMN caused_by_event');
        await engine.executeRaw(causeMigration.sql);

        const ownerSlug = `clients/v336-owner-${randomUUID()}`;
        const decisionSlug = `decisions/v336-cause-${randomUUID()}`;
        const projectionSlug = `events/v336-projection-${randomUUID()}`;
        const insertPage = async (slug: string) => {
          const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO pages
            (source_id, slug, type, title, compiled_truth, frontmatter, created_at, updated_at)
            VALUES ('default', $1, 'client', $1, 'Rollback fixture', '{"visibility":"world"}'::jsonb,
              '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')
            RETURNING id`, [slug]);
          if (!row) throw new Error(`rollback_fixture_page_insert_failed:${slug}`);
          return Number(row.id);
        };
        const ownerPageId = await insertPage(ownerSlug);
        const decisionPageId = await insertPage(decisionSlug);
        const projectionPageId = await insertPage(projectionSlug);
        const [timeline] = await engine.executeRaw<{ id: number }>(`INSERT INTO timeline_entries
          (page_id, date, source, summary, detail, event_page_id)
          VALUES ($1, '2025-02-01', 'fixture', 'Rollback preserves projection', '', $2)
          RETURNING id`, [ownerPageId, projectionPageId]);
        if (!timeline) throw new Error('rollback_fixture_timeline_insert_failed');
        const timelineId = Number(timeline.id);
        expect(decisionPageId).not.toBe(projectionPageId);
        expect(decisionPageId).not.toBe(timelineId);

        const beforeRow = await engine.executeRaw(
          'SELECT id, page_id, date, source, summary, detail, event_page_id FROM timeline_entries WHERE id=$1',
          [timelineId],
        );
        const beforeCounts = {
          pages: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM pages'))[0]?.count),
          timeline: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM timeline_entries'))[0]?.count),
        };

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

        const [v336AttributionFunction] = await engine.executeRaw<{ body: string }>(
          `SELECT p.prosrc AS body
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public'
              AND p.proname = 'gbrain_stamp_write_attribution'
              AND p.pronargs = 0`,
        );
        if (!v336AttributionFunction) throw new Error('v336_attribution_function_missing');

        const beforeCatalog = await snapshotCatalog(postgresCatalogQuery(engine.sql));
        const rollbackRefusal = await engine.executeRaw(V336_ROLLBACK_SQL).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(rollbackRefusal).toBeInstanceOf(Error);
        expect((rollbackRefusal as Error).message)
          .toBe('Cannot roll back v336: timeline_entries.caused_by_event contains data');
        expect(await engine.executeRaw(
          `SELECT entry.caused_by_event, entry.event_page_id,
                  reason_page.id AS reason_page_id, projection_page.id AS projected_page_id
             FROM timeline_entries entry
             JOIN pages reason_page ON reason_page.id = entry.caused_by_event
             JOIN pages projection_page ON projection_page.id = entry.event_page_id
            WHERE entry.id = $1`, [timelineId],
        )).toEqual([{
          caused_by_event: decisionPageId,
          event_page_id: projectionPageId,
          reason_page_id: decisionPageId,
          projected_page_id: projectionPageId,
        }]);
        const [functionAfterRefusal] = await engine.executeRaw<{ body: string }>(
          `SELECT p.prosrc AS body
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public'
              AND p.proname = 'gbrain_stamp_write_attribution'
              AND p.pronargs = 0`,
        );
        expect(functionAfterRefusal?.body).toBe(v336AttributionFunction.body);
        const afterRefusalCatalog = await snapshotCatalog(postgresCatalogQuery(engine.sql));
        expect(diffCatalogSnapshots(beforeCatalog, afterRefusalCatalog, { compareOrdinals: true })).toEqual([]);

        await engine.executeRaw('UPDATE timeline_entries SET caused_by_event=NULL WHERE id=$1', [timelineId]);
        expect(await engine.executeRaw<{ count: number }>(
          'SELECT count(*)::int AS count FROM timeline_entries WHERE caused_by_event IS NOT NULL',
        )).toEqual([{ count: 0 }]);

        await engine.executeRaw(V336_ROLLBACK_SQL);
        const afterCatalog = await snapshotCatalog(postgresCatalogQuery(engine.sql));
        const diff = diffCatalogSnapshots(beforeCatalog, afterCatalog, { compareOrdinals: true });
        expect(diff.map(({ section, key, kind }) => `${section}:${key}:${kind}`).sort()).toEqual([
          'functions:gbrain_stamp_write_attribution():changed',
          'tables:timeline_entries.caused_by_event:missing_in_actual',
        ]);
        const [restoredAttributionFunction] = await engine.executeRaw<{ body: string }>(
          `SELECT p.prosrc AS body
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public'
              AND p.proname = 'gbrain_stamp_write_attribution'
              AND p.pronargs = 0`,
        );
        expect(restoredAttributionFunction?.body).toBe(functionBodyFromSql(STAMP_ROW_FUNCTION_PRE_V336));

        expect(await engine.getConfig('version')).toBe('336');
        expect(await engine.executeRaw(
          `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
             FROM information_schema.columns
            WHERE table_schema = 'public'
              AND ((table_name = 'facts' AND column_name = 'caused_by_event')
                OR (table_name = 'timeline_entries' AND column_name IN ('source_page_id', 'event_page_id')))
            ORDER BY table_name, ordinal_position`,
        )).toEqual([
          { table_name: 'facts', column_name: 'caused_by_event', data_type: 'integer', udt_name: 'int4', is_nullable: 'YES', column_default: null },
          { table_name: 'timeline_entries', column_name: 'event_page_id', data_type: 'integer', udt_name: 'int4', is_nullable: 'YES', column_default: null },
          { table_name: 'timeline_entries', column_name: 'source_page_id', data_type: 'integer', udt_name: 'int4', is_nullable: 'YES', column_default: null },
        ]);
        expect(await engine.executeRaw(
          'SELECT id, page_id, date, source, summary, detail, event_page_id FROM timeline_entries WHERE id=$1',
          [timelineId],
        )).toEqual(beforeRow);
        expect({
          pages: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM pages'))[0]?.count),
          timeline: Number((await engine.executeRaw<{ count: number }>('SELECT count(*)::int AS count FROM timeline_entries'))[0]?.count),
        }).toEqual(beforeCounts);
      } finally {
        await engine.disconnect();
      }
    });
  }, CAPTURE_TIMEOUT);

  test('db.initSchema() ignores embedding dims and FTS language (config-independent on master)', async () => {
    const baseline = requireCaptured('db:default');
    for (const config of CATALOG_CONFIGS.slice(1)) {
      const snap = await withCatalogConfig(config, captureDbInitSchema);
      assertSameCatalog(`db.initSchema() under ${config.name} differs from default`, baseline, snap);
    }
  }, CAPTURE_TIMEOUT);

  test('high-dims engine init skips the chunk and halfvec HNSW indexes', () => {
    const dflt = new Set(requireCaptured('engine:default').indexes.map((i) => i.name));
    const high = new Set(requireCaptured('engine:high-dims').indexes.map((i) => i.name));
    for (const name of ['idx_chunks_embedding', 'idx_facts_embedding_hnsw', 'idx_query_cache_embedding_hnsw']) {
      expect(dflt.has(name)).toBe(true);
      expect(high.has(name)).toBe(false);
    }
  });

  test('non-default FTS language changes only function bodies and the facts keyword index', () => {
    const diff = diffCatalogSnapshots(requireCaptured('engine:default'), requireCaptured('engine:fts-portuguese'));
    expect(diff.length).toBeGreaterThan(0);
    expect([...new Set(diff.map((d) => d.section))].sort()).toEqual(['functions', 'indexes']);
    expect(diff.filter((d) => d.section === 'indexes').map((d) => d.key)).toEqual(['idx_facts_fts']);
  });

  test('T-G13: PG <-> PGLite column parity stays name-based (existing drift contract)', async () => {
    const pglite = await withCatalogConfig(CATALOG_CONFIGS[0], capturePgliteEngineCatalog);
    const diff = diffSnapshots(toSchemaSnapshot(requireCaptured('engine:default')), toSchemaSnapshot(pglite), {
      allowlistPgOnlyTables: PG_ONLY_TABLES, allowlistPgliteOnlyTables: PGLITE_ONLY_TABLES,
    });
    if (!isCleanDiff(diff)) throw new Error(`PG <-> PGLite column drift:\n${formatDiffForFailure(diff)}`);
    expect(isCleanDiff(diff)).toBe(true);
  }, CAPTURE_TIMEOUT);

  test.skipIf(skipPooled)('engine init through transaction-mode PgBouncer reaches the direct-Postgres catalog', async () => {
    const pooled = await withCatalogConfig(CATALOG_CONFIGS[0], () => captureEngineInit(POOLED_DIRECT_URL!, POOLED_URL!));
    assertSameCatalog('PgBouncer engine init differs from direct Postgres', requireCaptured('engine:default'), pooled);
  }, CAPTURE_TIMEOUT);
});
