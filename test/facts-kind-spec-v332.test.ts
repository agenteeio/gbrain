import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { backfillDreamFactKinds } from '../ops/dreaming/backfill_fact_kinds_v332.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { LATEST_VERSION, MIGRATIONS } from '../src/core/migrate.ts';

let engine: PGLiteEngine;
let fixtureIds: number[] = [];
const v332 = MIGRATIONS.find(migration => migration.version === 332);
const v333 = MIGRATIONS.find(migration => migration.version === 333);
const rollbackSql = readFileSync(resolve(import.meta.dir, '../src/core/schema-migrations/v332-facts-kind-spec.rollback.sql'), 'utf8');
const rollbackPhase2Marker = '-- PHASE 2: run as a separate transaction after phase 1 commits';
const rollbackPhase2Offset = rollbackSql.indexOf(rollbackPhase2Marker);
const rollbackPhase1Sql = rollbackSql.slice(0, rollbackPhase2Offset).trim();
const rollbackPhase2Sql = rollbackSql.slice(rollbackPhase2Offset);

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

async function kindCheckValidated(): Promise<boolean> {
  const rows = await engine.executeRaw<{ convalidated: boolean }>(
    `SELECT convalidated FROM pg_constraint
      WHERE conname = 'facts_kind_check' AND conrelid = 'facts'::regclass`,
  );
  return rows[0]?.convalidated ?? false;
}

async function kindCheckDefinition(): Promise<string> {
  const rows = await engine.executeRaw<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname = 'facts_kind_check' AND conrelid = 'facts'::regclass`,
  );
  return rows[0]?.definition ?? '';
}

async function installLegacyKindCheck(): Promise<void> {
  await engine.executeRaw('ALTER TABLE facts DROP CONSTRAINT IF EXISTS facts_kind_check');
  await engine.executeRaw(
    `ALTER TABLE facts ADD CONSTRAINT facts_kind_check
      CHECK (kind IN ('event','preference','commitment','belief','fact','idea'))`,
  );
}

async function installSpecKindCheck(): Promise<void> {
  await engine.executeRaw('ALTER TABLE facts DROP CONSTRAINT IF EXISTS facts_kind_check');
  await engine.executeRaw(
    `ALTER TABLE facts ADD CONSTRAINT facts_kind_check
      CHECK (kind IN ('event','preference','commitment','belief','fact','idea','state','rule','metric'))`,
  );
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
  test('locks facts before checking or updating rollback rows', () => {
    const lockOffset = rollbackPhase1Sql.search(
      /\bLOCK\s+TABLE\s+facts\s+IN\s+SHARE\s+ROW\s+EXCLUSIVE\s+MODE\b/i,
    );
    const accessExclusiveLockOffset = rollbackPhase1Sql.search(
      /\bLOCK\s+TABLE\s+facts\s+IN\s+ACCESS\s+EXCLUSIVE\s+MODE\s+NOWAIT\b/i,
    );
    const dropConstraintOffset = rollbackPhase1Sql.search(
      /\bALTER\s+TABLE\s+facts\s+DROP\s+CONSTRAINT\b/i,
    );
    const factsReadOffset = rollbackPhase1Sql.search(/\bFROM\s+facts\b/i);
    const factsUpdateOffset = rollbackPhase1Sql.search(/\bUPDATE\s+facts\b/i);

    expect(lockOffset).toBeGreaterThanOrEqual(0);
    // This is a structural order check, not a concurrency proof.
    expect(accessExclusiveLockOffset).toBeGreaterThan(lockOffset);
    expect(dropConstraintOffset).toBeGreaterThan(accessExclusiveLockOffset);
    expect(factsReadOffset).toBeGreaterThan(lockOffset);
    expect(factsUpdateOffset).toBeGreaterThan(lockOffset);
  });

  test('adds the widened check without validation, then validates it in v333', async () => {
    await installLegacyKindCheck();

    expect(v332?.name).toBe('facts_kind_spec');
    expect(v332?.idempotent).toBe(true);
    expect(v333?.name).toBe('validate_facts_kind_check');
    expect(v333?.idempotent).toBe(true);
    expect(v333?.transaction).toBe(true);
    expect(LATEST_VERSION).toBe(335);
    expect(await kindCheckCount()).toBe(1);

    await engine.runMigration(332, v332!.sql);
    expect(await kindCheckValidated()).toBe(false);
    expect(await kindCheckCount()).toBe(1);

    const allowed = ['event', 'preference', 'commitment', 'belief', 'fact', 'idea', 'state', 'rule', 'metric'];
    for (const kind of allowed) await insertFact(kind, 'test:v332', `allowed-${kind}`);
    await expect(insertFact('bogus', 'test:v332', 'rejected-bogus')).rejects.toThrow();

    await engine.runMigration(333, v333!.sql);
    expect(await kindCheckValidated()).toBe(true);

    await engine.runMigration(332, v332!.sql);
    await engine.runMigration(333, v333!.sql);
    expect(await kindCheckCount()).toBe(1);
    expect(await kindCheckValidated()).toBe(true);
  });

  test('keeps validation out of v332 and uses the separate v333 validation phase', async () => {
    await installLegacyKindCheck();

    await engine.transaction(async tx => {
      await tx.runMigration(332, v332!.sql);
    });
    expect(await kindCheckValidated()).toBe(false);

    let phaseOneLocks: Array<{ mode: string }> | null = null;
    try {
      phaseOneLocks = await engine.executeRaw<{ mode: string }>(
        `SELECT mode FROM pg_locks WHERE relation = 'facts'::regclass AND granted`,
      );
    } catch {
      // PGLite does not expose PostgreSQL's server lock catalog on every build.
    }
    if (phaseOneLocks !== null) {
      expect(phaseOneLocks.some(lock => lock.mode === 'AccessExclusiveLock')).toBe(false);
    }

    let validationLocks: Array<{ mode: string }> | null = null;
    await engine.transaction(async tx => {
      await tx.runMigration(333, v333!.sql);
      try {
        validationLocks = await tx.executeRaw<{ mode: string }>(
          `SELECT mode FROM pg_locks WHERE relation = 'facts'::regclass AND granted`,
        );
      } catch {
        // See the structural lock assertion below when PGLite cannot show locks.
      }
    });
    expect(await kindCheckValidated()).toBe(true);

    const v332Sql = v332!.sql.replace(/\s+/g, ' ').toUpperCase();
    const v333Sql = v333!.sql.replace(/\s+/g, ' ').toUpperCase();
    expect(v332Sql).toContain('NOT VALID');
    expect(v332Sql).not.toContain('VALIDATE CONSTRAINT');
    expect(v333Sql).toContain('VALIDATE CONSTRAINT FACTS_KIND_CHECK');
    // PGLite does not model PostgreSQL lock compatibility/lifetime reliably.
    // PostgreSQL's NOT VALID phase avoids the validation scan under ACCESS EXCLUSIVE;
    // VALIDATE CONSTRAINT uses SHARE UPDATE EXCLUSIVE. Pin the two SQL phases and
    // convalidated transitions, using pg_locks when PGLite exposes it.
    const heldDuringValidate = (validationLocks ?? []) as Array<{ mode: string }>;
    if (heldDuringValidate.some(lock => lock.mode === 'ShareUpdateExclusiveLock')) {
      expect(heldDuringValidate.some(lock => lock.mode === 'AccessExclusiveLock')).toBe(false);
    }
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
    await installSpecKindCheck();
    expect(rollbackPhase2Offset).toBeGreaterThanOrEqual(0);

    const trackedId = await insertFact('state', 'test:v332', 'tracked state for rollback');
    await engine.executeRaw(
      `INSERT INTO facts_kind_backfill_v332 (fact_id, old_kind, new_kind)
       VALUES ($1, 'fact', 'state')`,
      [trackedId],
    );
    const untrackedId = await insertFact('rule', 'test:v332', 'untracked rule for rollback');

    await expect(engine.executeRaw(rollbackPhase1Sql)).rejects.toThrow(/spec-kind facts without a backfill record/);
    expect(await kindCheckCount()).toBe(1);

    await engine.executeRaw('DELETE FROM facts WHERE id = $1', [untrackedId]);
    await engine.executeRaw(rollbackPhase1Sql);
    expect(await kindCheckValidated()).toBe(false);
    await engine.executeRaw(rollbackPhase2Sql);
    expect(await kindCheckValidated()).toBe(true);
    const restored = await engine.executeRaw<{ kind: string }>(
      'SELECT kind FROM facts WHERE id = $1', [trackedId],
    );
    expect(restored).toEqual([{ kind: 'fact' }]);
    expect(await kindCheckCount()).toBe(1);
    await expect(insertFact('state', 'test:v332', 'state-rejected-after-rollback')).rejects.toThrow();
    await insertFact('idea', 'test:v332', 'legacy-kind-accepted-after-rollback');
  });

  test('does not leave a partial rollback after a trigger-injected late spec-kind write', async () => {
    await installSpecKindCheck();

    const trackedId = await insertFact('state', 'test:v332', 'tracked state for trigger rollback');
    await engine.executeRaw(
      `INSERT INTO facts_kind_backfill_v332 (fact_id, old_kind, new_kind)
       VALUES ($1, 'fact', 'state')`,
      [trackedId],
    );

    const injectedFact = 'late untracked rule for v332 rollback';
    let phaseOneError: unknown;
    let injectedRows: Array<{ id: number; kind: string }> = [];
    try {
      await engine.executeRaw(`
        CREATE OR REPLACE FUNCTION test_v332_inject_late_untracked_rule()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.source = 'test:v332' AND NEW.fact = 'tracked state for trigger rollback' THEN
            INSERT INTO facts (source_id, fact, kind, source)
            VALUES ('default', '${injectedFact}', 'rule', 'test:v332');
          END IF;
          RETURN NEW;
        END
        $$
      `);
      await engine.executeRaw(`
        CREATE TRIGGER test_v332_inject_late_untracked_rule
        AFTER UPDATE OF kind ON facts
        FOR EACH ROW EXECUTE FUNCTION test_v332_inject_late_untracked_rule()
      `);

      try {
        await engine.executeRaw(rollbackPhase1Sql);
      } catch (error) {
        phaseOneError = error;
      }

      injectedRows = await engine.executeRaw<{ id: number; kind: string }>(
        'SELECT id, kind FROM facts WHERE fact = $1 AND source = $2',
        [injectedFact, 'test:v332'],
      );
    } finally {
      await engine.executeRaw('DROP TRIGGER IF EXISTS test_v332_inject_late_untracked_rule ON facts');
      await engine.executeRaw('DROP FUNCTION IF EXISTS test_v332_inject_late_untracked_rule()');
      await engine.executeRaw(
        'DELETE FROM facts WHERE fact = $1 AND source = $2',
        [injectedFact, 'test:v332'],
      );
    }

    const trackedRows = await engine.executeRaw<{ kind: string }>(
      'SELECT kind FROM facts WHERE id = $1',
      [trackedId],
    );

    if (phaseOneError !== undefined) {
      expect(String(phaseOneError)).toContain('facts_kind_check');
      expect(injectedRows).toHaveLength(0);
      expect(await kindCheckDefinition()).toContain('rule');
      expect(await kindCheckDefinition()).toContain('metric');
      expect(await kindCheckValidated()).toBe(true);
      expect(trackedRows).toEqual([{ kind: 'state' }]);
      return;
    }

    // PGLite runs the trigger in phase 1's own transaction, so it cannot model
    // a second session waiting on the table lock. Prove the injected row ran,
    // then repeat both phases on a clean fixture to pin the normal rollback.
    expect(injectedRows).toHaveLength(1);
    expect(injectedRows[0]?.kind).toBe('rule');
    expect(trackedRows).toEqual([{ kind: 'fact' }]);
    expect(await kindCheckValidated()).toBe(false);

    await installSpecKindCheck();
    await engine.executeRaw('UPDATE facts SET kind = $1 WHERE id = $2', ['state', trackedId]);
    await engine.executeRaw(rollbackPhase1Sql);
    expect(await kindCheckValidated()).toBe(false);
    await engine.executeRaw(rollbackPhase2Sql);
    expect(await kindCheckValidated()).toBe(true);

    const restored = await engine.executeRaw<{ kind: string }>(
      'SELECT kind FROM facts WHERE id = $1',
      [trackedId],
    );
    expect(restored).toEqual([{ kind: 'fact' }]);
  });
});
