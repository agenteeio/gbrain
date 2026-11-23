import { trustFloorSql } from '../src/core/eligibility/sql.ts';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { backfillTimelineUnsourced } from '../ops/dreaming/backfill_timeline_unsourced_c08.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { MIGRATIONS, LATEST_VERSION } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const TRUST_TIER_CONSTRAINT = 'timeline_entries_trust_tier_check';
const BACKFILL_TABLE = 'timeline_unsourced_backfill_c08';
const ALLOWED_TIERS = [
  'user_confirmed', 'operator_curated', 'tool_observed', 'agent_written', 'unknown', 'external_untrusted', 'unsourced',
];
const C08_PREDICATE = "(source IS NULL OR source = '') AND NOT COALESCE(trust_tier = 'unsourced', false)";
const v334 = MIGRATIONS.find(migration => migration.version === 334);
const rollbackSql = readFileSync(
  resolve(import.meta.dir, '../src/core/schema-migrations/v334-timeline-trust-tier-unsourced.rollback.sql'),
  'utf8',
);

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  // The shipped schema declares source NOT NULL; drop it here to exercise the
  // NULL arm of the defensive C08 predicate as well as the normal empty string.
  await engine.executeRaw('ALTER TABLE timeline_entries ALTER COLUMN source DROP NOT NULL');
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.runMigration(334, v334!.sql);
  await engine.executeRaw(`DELETE FROM ${BACKFILL_TABLE}`);
});

async function createPage(slug: string, type: string): Promise<number> {
  const title = slug.slice(slug.lastIndexOf('/') + 1);
  const markdown = `---\ntype: ${type}\ntitle: ${title}\n---\n\n# ${title}\n`;
  const written = await importFromContent(engine, slug, markdown, {
    sourceId: 'default', noEmbed: true, remote: false,
  });
  expect(written.status).toBe('imported');
  const page = await engine.getPage(slug, { sourceId: 'default' });
  expect(page).not.toBeNull();
  return Number(page!.id);
}

async function insertTimeline(
  pageId: number,
  source: string | null,
  trustTier = 'unknown',
  summary = 'C08 fixture',
): Promise<number> {
  const rows = await engine.transaction(async tx => {
    await tx.executeRaw("SET LOCAL gbrain.write_trust_backfill = 'on'");
    await tx.executeRaw("SET LOCAL session_replication_role = replica");
    return tx.executeRaw<{ id: number | string }>(
      `INSERT INTO timeline_entries (page_id, date, source, summary, detail, trust_tier)
       VALUES ($1, '2026-01-01'::date, $2, $3, '', $4)
       RETURNING id`,
      [pageId, source, summary, trustTier],
    );
  });
  return Number(rows[0]!.id);
}

async function countC08(): Promise<number> {
  const rows = await engine.executeRaw<{ count: number | string }>(
    `SELECT COUNT(*)::int AS count FROM timeline_entries WHERE ${C08_PREDICATE}`,
  );
  return Number(rows[0]?.count ?? 0);
}

async function constraintDefinition(): Promise<string> {
  const rows = await engine.executeRaw<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = $1 AND conrelid = 'timeline_entries'::regclass`,
    [TRUST_TIER_CONSTRAINT],
  );
  return rows[0]?.definition ?? '';
}

async function sideTableCount(): Promise<number> {
  const rows = await engine.executeRaw<{ count: number | string }>(
    `SELECT COUNT(*)::int AS count FROM ${BACKFILL_TABLE}`,
  );
  return Number(rows[0]?.count ?? 0);
}

describe('timeline trust tier unsourced migration v334 and C08 backfill', () => {
  test('registers idempotently and accepts the six old tiers plus unsourced only', async () => {
    expect(LATEST_VERSION).toBe(334);
    expect(v334?.name).toBe('timeline_trust_tier_unsourced');
    expect(v334?.idempotent).toBe(true);
    expect((await constraintDefinition()).toLowerCase()).toContain('unsourced');

    await engine.runMigration(334, v334!.sql);
    await engine.runMigration(334, v334!.sql);
    expect((await constraintDefinition()).toLowerCase()).toContain('unsourced');

    const pageId = await createPage('companies/c08-allowed-tiers', 'company');
    for (const [index, tier] of ALLOWED_TIERS.entries()) {
      await insertTimeline(pageId, `source-${index}`, tier, `allowed-${tier}`);
    }
    const stored = await engine.executeRaw<{ trust_tier: string }>(
      'SELECT trust_tier FROM timeline_entries WHERE page_id=$1 ORDER BY id', [pageId],
    );
    expect(stored.map(row => row.trust_tier)).toEqual(ALLOWED_TIERS);
    await expect(insertTimeline(pageId, 'source-garbage', 'garbage', 'rejected-garbage')).rejects.toThrow();
  });

  test('dry-run writes nothing and apply changes only C08 rows while preserving source and old tiers', async () => {
    const companyId = await createPage('companies/c08-company', 'company');
    const personId = await createPage('people/c08-person', 'person');
    const emptyCompanyId = await insertTimeline(companyId, '', 'operator_curated', 'empty company source');
    const nullCompanyId = await insertTimeline(companyId, null, 'agent_written', 'null company source');
    const sourcedId = await insertTimeline(companyId, 'session:source', 'unknown', 'has a source');
    const alreadyUnsourcedId = await insertTimeline(companyId, '', 'unsourced', 'already unsourced');
    const emptyPersonId = await insertTimeline(personId, '', 'tool_observed', 'empty person source');
    expect(await countC08()).toBe(3);

    const dryRun = await backfillTimelineUnsourced(engine);
    expect(dryRun).toEqual({
      c08_count_before: 3,
      selected: 3,
      updated: 0,
      page_type_counts: { company: 2, person: 1 },
      side_table_rows: 0,
      readback_matches_updated: true,
    });
    expect(await sideTableCount()).toBe(0);

    const applied = await backfillTimelineUnsourced(engine, { apply: true });
    expect(applied).toEqual({
      c08_count_before: 3,
      selected: 3,
      updated: 3,
      page_type_counts: { company: 2, person: 1 },
      c08_count_after: 0,
      side_table_rows: 3,
      readback_matches_updated: true,
    });
    expect(await countC08()).toBe(0);

    const entries = await engine.executeRaw<{
      id: number;
      source: string | null;
      trust_tier: string;
    }>(
      'SELECT id, source, trust_tier FROM timeline_entries WHERE id = ANY($1::int[]) ORDER BY id',
      [[emptyCompanyId, nullCompanyId, sourcedId, alreadyUnsourcedId, emptyPersonId]],
    );
    expect(entries).toEqual([
      { id: emptyCompanyId, source: '', trust_tier: 'unsourced' },
      { id: nullCompanyId, source: null, trust_tier: 'unsourced' },
      { id: sourcedId, source: 'session:source', trust_tier: 'unknown' },
      { id: alreadyUnsourcedId, source: '', trust_tier: 'unsourced' },
      { id: emptyPersonId, source: '', trust_tier: 'unsourced' },
    ]);
    const ledger = await engine.executeRaw<{
      entry_id: number;
      old_source: string | null;
      old_trust_tier: string;
    }>(
      `SELECT entry_id, old_source, old_trust_tier FROM ${BACKFILL_TABLE} ORDER BY entry_id`,
    );
    expect(ledger).toEqual([
      { entry_id: emptyCompanyId, old_source: '', old_trust_tier: 'operator_curated' },
      { entry_id: nullCompanyId, old_source: null, old_trust_tier: 'agent_written' },
      { entry_id: emptyPersonId, old_source: '', old_trust_tier: 'tool_observed' },
    ]);

    const repeated = await backfillTimelineUnsourced(engine, { apply: true });
    expect(repeated).toEqual({
      c08_count_before: 0,
      selected: 0,
      updated: 0,
      page_type_counts: {},
      c08_count_after: 0,
      side_table_rows: 0,
      readback_matches_updated: true,
    });
  });

  test('processes all rows across the 500-row batch boundary', async () => {
    const pageId = await createPage('companies/c08-batch', 'company');
    await engine.transaction(async tx => {
      await tx.executeRaw("SET LOCAL gbrain.write_trust_backfill = 'on'");
      await tx.executeRaw(
        `INSERT INTO timeline_entries (page_id, date, source, summary, detail, trust_tier)
         SELECT $1, '2026-01-01'::date, '', 'batch-' || n::text, '', 'agent_written'
           FROM generate_series(1, $2::int) AS series(n)`,
        [pageId, 1203],
      );
    });

    const result = await backfillTimelineUnsourced(engine, { apply: true });
    expect(result).toEqual({
      c08_count_before: 1203,
      selected: 1203,
      updated: 1203,
      page_type_counts: { company: 1203 },
      c08_count_after: 0,
      side_table_rows: 1203,
      readback_matches_updated: true,
    });
  });

  test('refuses both dry-run and apply when the constraint still rejects unsourced', async () => {
    await engine.executeRaw(`ALTER TABLE timeline_entries DROP CONSTRAINT ${TRUST_TIER_CONSTRAINT}`);
    await engine.executeRaw(
      `ALTER TABLE timeline_entries ADD CONSTRAINT ${TRUST_TIER_CONSTRAINT}
       CHECK (trust_tier IN ('user_confirmed','operator_curated','tool_observed','agent_written','unknown','external_untrusted'))`,
    );
    const pageId = await createPage('companies/c08-pre-v334', 'company');
    const id = await insertTimeline(pageId, '', 'unknown', 'must remain unchanged');

    await expect(backfillTimelineUnsourced(engine)).rejects.toThrow(/must allow unsourced/);
    await expect(backfillTimelineUnsourced(engine, { apply: true })).rejects.toThrow(/must allow unsourced/);
    expect(await sideTableCount()).toBe(0);
    expect(await countC08()).toBe(1);
    const row = await engine.executeRaw<{ trust_tier: string; source: string }>(
      'SELECT trust_tier, source FROM timeline_entries WHERE id=$1', [id],
    );
    expect(row).toEqual([{ trust_tier: 'unknown', source: '' }]);
  });

  test('refuses when the C08 side table is missing without changing rows', async () => {
    const pageId = await createPage('companies/c08-missing-ledger', 'company');
    const id = await insertTimeline(pageId, '', 'unknown', 'must remain unchanged');
    await engine.executeRaw(`DROP TABLE ${BACKFILL_TABLE}`);

    await expect(backfillTimelineUnsourced(engine)).rejects.toThrow(/table is missing/);
    expect(await countC08()).toBe(1);
    const row = await engine.executeRaw<{ trust_tier: string; source: string }>(
      'SELECT trust_tier, source FROM timeline_entries WHERE id=$1', [id],
    );
    expect(row).toEqual([{ trust_tier: 'unknown', source: '' }]);
  });

  test('rollback restores recorded tiers and reinstates the six-tier constraint', async () => {
    const pageId = await createPage('companies/c08-rollback', 'company');
    const id = await insertTimeline(pageId, '', 'operator_curated', 'recorded for rollback');
    const result = await backfillTimelineUnsourced(engine, { apply: true });
    expect(result.updated).toBe(1);

    await engine.executeRaw(rollbackSql);
    const row = await engine.executeRaw<{ trust_tier: string; source: string }>(
      'SELECT trust_tier, source FROM timeline_entries WHERE id=$1', [id],
    );
    expect(row).toEqual([{ trust_tier: 'operator_curated', source: '' }]);
    expect((await constraintDefinition()).toLowerCase()).not.toContain('unsourced');
    await expect(insertTimeline(pageId, 'source:bad-tier', 'unsourced', 'rollback rejects unsourced'))
      .rejects.toThrow();
  });

  test('rollback refuses unsourced rows without a side-table record', async () => {
    const pageId = await createPage('companies/c08-rollback-untracked', 'company');
    const id = await insertTimeline(pageId, '', 'unsourced', 'not in the rollback ledger');

    await expect(engine.executeRaw(rollbackSql)).rejects.toThrow(/no C08 backfill record/);
    expect((await constraintDefinition()).toLowerCase()).toContain('unsourced');
    const row = await engine.executeRaw<{ trust_tier: string }>(
      'SELECT trust_tier FROM timeline_entries WHERE id=$1', [id],
    );
    expect(row).toEqual([{ trust_tier: 'unsourced' }]);
  });

  test('an explicit min_trust floor excludes unsourced rows, no floor keeps them', async () => {
    const pageId = await createPage('companies/c08-floor', 'company');
    await insertTimeline(pageId, '', 'unsourced', 'floor unsourced');
    await insertTimeline(pageId, 'src', 'external_untrusted', 'floor external');
    const withFloor = await engine.executeRaw<{ trust_tier: string }>(
      `SELECT t.trust_tier FROM timeline_entries t WHERE t.page_id=$1 AND ${trustFloorSql('t', 'external_untrusted')}`, [pageId]);
    expect(withFloor.map(r => r.trust_tier)).toEqual(['external_untrusted']);
    const noFloor = await engine.executeRaw<{ trust_tier: string }>(
      `SELECT t.trust_tier FROM timeline_entries t WHERE t.page_id=$1 AND ${trustFloorSql('t', undefined)}`, [pageId]);
    expect(noFloor.length).toBe(2);
  });
});
