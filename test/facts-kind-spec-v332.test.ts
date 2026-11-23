import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { backfillDreamFactKinds } from '../ops/dreaming/backfill_fact_kinds_v332.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { LATEST_VERSION, MIGRATIONS } from '../src/core/migrate.ts';

let engine: PGLiteEngine;
let fixtureIds: number[] = [];
const v332 = MIGRATIONS.find(migration => migration.version === 332);
const rollbackSql = readFileSync(resolve(import.meta.dir, '../src/core/schema-migrations/v332-facts-kind-spec.rollback.sql'), 'utf8');

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

afterEach(async () => {
  if (!fixtureIds.length) return;
  await engine.executeRaw(
    'DELETE FROM facts_kind_backfill_v332 WHERE fact_id = ANY($1::bigint[])',
    [fixtureIds],
  );
  await engine.executeRaw('DELETE FROM facts WHERE id = ANY($1::bigint[])', [fixtureIds]);
  fixtureIds = [];
});

async function kindCheckCount(): Promise<number> {
  const rows = await engine.executeRaw<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM pg_constraint
      WHERE conname = 'facts_kind_check' AND conrelid = 'facts'::regclass`,
  );
  return Number(rows[0]?.count ?? 0);
}

async function insertFact(kind: string, source: string, fact: string): Promise<number> {
  const rows = await engine.executeRaw<{ id: number }>(
    'INSERT INTO facts (source_id, fact, kind, source) VALUES ($1, $2, $3, $4) RETURNING id',
    ['default', fact, kind, source],
  );
  const id = Number(rows[0]!.id);
  fixtureIds.push(id);
  return id;
}

describe('facts.kind spec migration v332', () => {
  test('registers an idempotent migration and accepts the spec and legacy kinds', async () => {
    expect(v332?.name).toBe('facts_kind_spec');
    expect(v332?.idempotent).toBe(true);
    expect(LATEST_VERSION).toBe(332);
    expect(await kindCheckCount()).toBe(1);

    await engine.runMigration(332, v332!.sql);
    await engine.runMigration(332, v332!.sql);
    expect(await kindCheckCount()).toBe(1);

    const allowed = ['event', 'preference', 'commitment', 'belief', 'fact', 'idea', 'state', 'rule', 'metric'];
    for (const kind of allowed) await insertFact(kind, 'test:v332', `allowed-${kind}`);
    await expect(insertFact('bogus', 'test:v332', 'rejected-bogus')).rejects.toThrow();
  });

  test('backfills only dream-cycle fact rows, records the prior kind and is idempotent', async () => {
    const dreamFactId = await insertFact('fact', 'dream-cycle', 'dream-cycle fact for v332');
    const otherFactId = await insertFact('fact', 'test:manual', 'non-dream fact for v332');
    const dreamIdeaId = await insertFact('idea', 'dream-cycle', 'dream-cycle idea for v332');

    const dryRun = await backfillDreamFactKinds(engine);
    expect(dryRun).toEqual({ selected: 1, updated: 0, remaining: 1 });

    const applied = await backfillDreamFactKinds(engine, { apply: true });
    expect(applied).toEqual({ selected: 1, updated: 1, remaining: 0 });
    const repeated = await backfillDreamFactKinds(engine, { apply: true });
    expect(repeated).toEqual({ selected: 0, updated: 0, remaining: 0 });

    const rows = await engine.executeRaw<{ id: number; kind: string }>(
      'SELECT id, kind FROM facts WHERE id = ANY($1::bigint[]) ORDER BY id',
      [[dreamFactId, otherFactId, dreamIdeaId]],
    );
    expect(rows).toEqual([
      { id: dreamFactId, kind: 'state' },
      { id: otherFactId, kind: 'fact' },
      { id: dreamIdeaId, kind: 'idea' },
    ]);
    const ledger = await engine.executeRaw<{ old_kind: string; new_kind: string }>(
      'SELECT old_kind, new_kind FROM facts_kind_backfill_v332 WHERE fact_id = $1',
      [dreamFactId],
    );
    expect(ledger).toEqual([{ old_kind: 'fact', new_kind: 'state' }]);
  });

  test('rollback restores recorded rows and refuses untracked spec kinds', async () => {
    const trackedId = await insertFact('state', 'test:v332', 'tracked state for rollback');
    await engine.executeRaw(
      `INSERT INTO facts_kind_backfill_v332 (fact_id, old_kind, new_kind)
       VALUES ($1, 'fact', 'state')`,
      [trackedId],
    );
    const untrackedId = await insertFact('rule', 'test:v332', 'untracked rule for rollback');

    await expect(engine.executeRaw(rollbackSql)).rejects.toThrow(/spec-kind facts without a backfill record/);
    expect(await kindCheckCount()).toBe(1);

    await engine.executeRaw('DELETE FROM facts WHERE id = $1', [untrackedId]);
    await engine.executeRaw(rollbackSql);
    const restored = await engine.executeRaw<{ kind: string }>(
      'SELECT kind FROM facts WHERE id = $1', [trackedId],
    );
    expect(restored).toEqual([{ kind: 'fact' }]);
    expect(await kindCheckCount()).toBe(1);
    await expect(insertFact('state', 'test:v332', 'state-rejected-after-rollback')).rejects.toThrow();
    await insertFact('idea', 'test:v332', 'legacy-kind-accepted-after-rollback');
  });
});
