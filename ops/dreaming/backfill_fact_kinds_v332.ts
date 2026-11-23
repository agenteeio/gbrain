import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createEngine } from '../../src/core/engine-factory.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { toEngineConfig } from '../../src/core/config.ts';

const DREAM_FACT_SOURCE = 'dream-cycle';
const BATCH_SIZE = 500;

export interface BackfillFactKindsResult {
  selected: number;
  updated: number;
  remaining: number;
}

export interface BackfillFactKindsOptions {
  apply?: boolean;
}

/** Convert only dream-cycle facts from the legacy kind to the spec kind. */
export async function backfillDreamFactKinds(
  engine: BrainEngine,
  options: BackfillFactKindsOptions = {},
): Promise<BackfillFactKindsResult> {
  let cursor: number | null = null;
  let selected = 0;
  let updated = 0;

  while (true) {
    const batch = await engine.transaction(async tx => {
      const rows = await tx.executeRaw<{ id: number | string }>(
        `SELECT id FROM facts
          WHERE kind = 'fact' AND source = $2
            AND ($1::bigint IS NULL OR id > $1::bigint)
          ORDER BY id
          LIMIT ${BATCH_SIZE}
          FOR UPDATE`,
        [cursor, DREAM_FACT_SOURCE],
      );
      const ids = rows.map(row => Number(row.id));
      if (!ids.length) return { ids, updated: 0 };

      if (!options.apply) return { ids, updated: 0 };

      await tx.executeRaw(
        `INSERT INTO facts_kind_backfill_v332 (fact_id, old_kind, new_kind)
         SELECT id, kind, 'state' FROM facts
         WHERE id = ANY($1::bigint[]) AND kind = 'fact' AND source = $2
         ON CONFLICT (fact_id) DO NOTHING`,
        [ids, DREAM_FACT_SOURCE],
      );
      const changed = await tx.executeRaw<{ id: number | string }>(
        `UPDATE facts SET kind = 'state'
         WHERE id = ANY($1::bigint[]) AND kind = 'fact' AND source = $2
         RETURNING id`,
        [ids, DREAM_FACT_SOURCE],
      );
      return { ids, updated: changed.length };
    });

    if (!batch.ids.length) break;
    selected += batch.ids.length;
    updated += batch.updated;
    cursor = batch.ids[batch.ids.length - 1]!;
  }

  const remainingRows = await engine.executeRaw<{ count: number | string }>(
    `SELECT COUNT(*)::int AS count FROM facts WHERE kind = 'fact' AND source = $1`,
    [DREAM_FACT_SOURCE],
  );
  return { selected, updated, remaining: Number(remainingRows[0]?.count ?? 0) };
}

function parseArgs(args: string[]): BackfillFactKindsOptions {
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
    const result = await backfillDreamFactKinds(engine, options);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    // Database errors can contain connection details; keep the script output redacted.
    process.stderr.write('backfill_failed\n');
    process.exitCode = 1;
  } finally {
    if (engine) await engine.disconnect().catch(() => {});
  }
}

if (import.meta.main) await main();
