import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createEngine } from '../../src/core/engine-factory.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { toEngineConfig } from '../../src/core/config.ts';

const BATCH_SIZE = 500;
const C08_PREDICATE = "(source IS NULL OR source = '') AND NOT COALESCE(trust_tier = 'unsourced', false)";
const QUALIFIED_C08_PREDICATE = "(t.source IS NULL OR t.source = '') AND NOT COALESCE(t.trust_tier = 'unsourced', false)";
const TRUST_TIER_CONSTRAINT = 'timeline_entries_trust_tier_check';
const BACKFILL_TABLE = 'timeline_unsourced_backfill_c08';

export interface BackfillTimelineUnsourcedResult {
  c08_count_before: number;
  selected: number;
  updated: number;
  page_type_counts: Record<string, number>;
  c08_count_after?: number;
  side_table_rows: number;
  readback_matches_updated: boolean;
}

export interface BackfillTimelineUnsourcedOptions {
  apply?: boolean;
}

class BackfillGuardError extends Error {}

async function c08Count(engine: BrainEngine): Promise<number> {
  const rows = await engine.executeRaw<{ count: number | string }>(
    `SELECT COUNT(*)::int AS count FROM timeline_entries WHERE ${C08_PREDICATE}`,
  );
  return Number(rows[0]?.count ?? 0);
}

async function assertPrerequisites(engine: BrainEngine): Promise<void> {
  const constraints = await engine.executeRaw<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conname = $1 AND conrelid = 'timeline_entries'::regclass`,
    [TRUST_TIER_CONSTRAINT],
  );
  if (!constraints[0]?.definition.toLowerCase().includes('unsourced')) {
    throw new BackfillGuardError(
      'Schema migration v334 required: timeline_entries_trust_tier_check must allow unsourced',
    );
  }

  const tables = await engine.executeRaw<{ table_name: string | null }>(
    'SELECT to_regclass($1)::text AS table_name',
    [BACKFILL_TABLE],
  );
  if (!tables[0]?.table_name) {
    throw new BackfillGuardError(
      'Schema migration v334 required: timeline_unsourced_backfill_c08 table is missing',
    );
  }
}

/** Mark only source-less timeline entries as unsourced, preserving their source values. */
export async function backfillTimelineUnsourced(
  engine: BrainEngine,
  options: BackfillTimelineUnsourcedOptions = {},
): Promise<BackfillTimelineUnsourcedResult> {
  await assertPrerequisites(engine);
  const c08CountBefore = await c08Count(engine);
  let cursor: number | null = null;
  let selected = 0;
  let updated = 0;
  const pageTypeCounts: Record<string, number> = {};
  const updatedIds: number[] = [];

  while (true) {
    const batch = await engine.transaction(async tx => {
      const rows = await tx.executeRaw<{
        id: number | string;
        page_type: string | null;
      }>(
        `SELECT t.id, p.type AS page_type
           FROM timeline_entries t
           JOIN pages p ON p.id = t.page_id
          WHERE ${QUALIFIED_C08_PREDICATE}
            AND ($1::bigint IS NULL OR t.id > $1::bigint)
          ORDER BY t.id
          LIMIT ${BATCH_SIZE}
          FOR UPDATE OF t`,
        [cursor],
      );
      const ids = rows.map(row => Number(row.id));
      if (!ids.length) return { rows, updatedIds: [] as number[] };
      if (!options.apply) return { rows, updatedIds: [] as number[] };

      await tx.executeRaw(
        `INSERT INTO ${BACKFILL_TABLE} (entry_id, old_source, old_trust_tier)
         SELECT id, source, trust_tier FROM timeline_entries
         WHERE id = ANY($1::int[])
           AND ${C08_PREDICATE}
         ON CONFLICT (entry_id) DO NOTHING`,
        [ids],
      );
      const changed = await tx.executeRaw<{ id: number | string }>(
        `UPDATE timeline_entries SET trust_tier = 'unsourced'
         WHERE id = ANY($1::int[])
           AND ${C08_PREDICATE}
         RETURNING id`,
        [ids],
      );
      return { rows, updatedIds: changed.map(row => Number(row.id)) };
    });

    if (!batch.rows.length) break;
    selected += batch.rows.length;
    for (const row of batch.rows) {
      const pageType = row.page_type || 'unknown';
      pageTypeCounts[pageType] = (pageTypeCounts[pageType] ?? 0) + 1;
    }
    updated += batch.updatedIds.length;
    updatedIds.push(...batch.updatedIds);
    cursor = Number(batch.rows[batch.rows.length - 1]!.id);
  }

  const sideTableRows = updatedIds.length
    ? Number((await engine.executeRaw<{ count: number | string }>(
      `SELECT COUNT(*)::int AS count FROM ${BACKFILL_TABLE} WHERE entry_id = ANY($1::int[])`,
      [updatedIds],
    ))[0]?.count ?? 0)
    : 0;
  return {
    c08_count_before: c08CountBefore,
    selected,
    updated,
    page_type_counts: pageTypeCounts,
    ...(options.apply ? { c08_count_after: await c08Count(engine) } : {}),
    side_table_rows: sideTableRows,
    readback_matches_updated: sideTableRows === updated,
  };
}

function parseArgs(args: string[]): BackfillTimelineUnsourcedOptions {
  let apply = false;
  for (const arg of args) {
    if (arg === '--apply') apply = true;
    else throw new Error('invalid_argument');
  }
  return { apply };
}

async function main(): Promise<void> {
  let engine: BrainEngine | undefined;
  try {
    const options = parseArgs(process.argv.slice(2));
    const home = process.env.HOME;
    if (!home) throw new Error('missing_home');
    const config = JSON.parse(readFileSync(resolve(home, '.gbrain/config.json'), 'utf8'));
    const engineConfig = toEngineConfig(config);
    engine = await createEngine(engineConfig);
    await engine.connect(engineConfig);
    const result = await backfillTimelineUnsourced(engine, options);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.readback_matches_updated) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error instanceof BackfillGuardError ? error.message : 'backfill_failed'}\n`);
    process.exitCode = 1;
  } finally {
    if (engine) await engine.disconnect().catch(() => {});
  }
}

if (import.meta.main) await main();
