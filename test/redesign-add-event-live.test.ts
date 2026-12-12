/** Slice 2a1b: the local on-disk PGLite add_event path and its managed-mode guard. */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { cliRenderContext, toAgentError } from '../src/core/agent-output.ts';
import type { AddEventEntryContext, AddEventEntryParams, BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operations } from '../src/core/operations.ts';
import { addEventEntry, addEventLive } from '../src/core/timeline-event-entry.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { ensureItem9EmbeddingConfig, item9PostgresUrl } from './helpers/item9-postgres.ts';
import { seedPostgresTestBrain } from '../scripts/seed-postgres-test-brain.ts';

const postgresUrl = item9PostgresUrl();

let engine: BrainEngine | undefined;
let memoryEngine: PGLiteEngine | undefined;
let scratch = '';
let pgSeed: Awaited<ReturnType<typeof seedPostgresTestBrain>> | undefined;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'gbrain-add-event-live-'));
  if (postgresUrl) {
    const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
    engine = new PostgresEngine();
    await engine.connect({ database_url: postgresUrl });
  } else {
    engine = new PGLiteEngine();
    await engine.connect({ database_path: join(scratch, 'brain.pglite') });
  }
  if (postgresUrl) await ensureItem9EmbeddingConfig(engine);
  await engine.initSchema();
  memoryEngine = new PGLiteEngine();
  await memoryEngine.connect({});
}, 120_000);

beforeEach(async () => {
  pgSeed = undefined;
  if (postgresUrl && engine) {
    await resetPgliteState(engine as PGLiteEngine);
    pgSeed = await seedPostgresTestBrain(engine);
  }
});

afterAll(async () => {
  try { await Promise.all([memoryEngine?.disconnect(), engine?.disconnect()]); }
  finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
});

function requireEngine(): BrainEngine {
  if (!engine) throw new Error('on-disk PGLite fixture did not initialize');
  return engine;
}

function context(managed = false, live?: boolean): AddEventEntryContext {
  return {
    attribution: { requestId: randomUUID(), principal: { kind: 'application', id: 'add-event-live-test' } },
    trust: { tier: 'agent_written', origin: null },
    managed,
    ...(live === undefined ? {} : { live }),
  };
}

async function makePage(engine: BrainEngine, slug: string, type = 'note'): Promise<number> {
  await engine.putPage(slug, { type, title: slug, compiled_truth: `Fixture content for ${slug}.` });
  const [row] = await engine.executeRaw<{ id: number }>(
    'SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', ['default', slug]);
  if (!row) throw new Error(`fixture page missing after putPage: default/${slug}`);
  return Number(row.id);
}

function params(pageSlug: string, sourcePageId: number, summary: string, eventPageId?: number): AddEventEntryParams {
  return {
    page_slug: pageSlug,
    date: '2026-04-15',
    summary,
    source_page_id: sourcePageId,
    ...(eventPageId === undefined ? {} : { event_page_id: eventPageId }),
  };
}

async function rowCount(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM timeline_entries WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)',
    [sourceId, slug]);
  return Number(row?.n ?? 0);
}

function expectHold(result: unknown): void {
  expect(result).toHaveProperty('code', 'write_tool_not_enabled');
}

function addEventOperation() {
  const op = operations.find(candidate => candidate.name === 'add_event');
  if (!op) throw new Error('add_event write tool is not registered');
  return op;
}

function operationContext(engine: BrainEngine, options: { remote?: boolean; dryRun?: boolean } = {}): OperationContext {
  return {
    engine,
    remote: options.remote ?? false,
    dryRun: options.dryRun ?? false,
    sourceId: 'default',
    config: {},
    logger: { info() {}, warn() {}, error() {} },
  } as unknown as OperationContext;
}

describe('addEventLive on local test brains', () => {
  test('acceptance 2: writes and replays the same event row', async () => {
    const db = requireEngine();
    const sourcePageId = await makePage(db, 'notes/live-source');
    await makePage(db, 'people/live-target');
    const input = params('people/live-target', sourcePageId, 'Local live event');

    const first = await addEventLive(db, input, context(false, true));
    expect(first).toMatchObject({ inserted: true, source_page_id: sourcePageId, event_page_id: null });
    if ('code' in first) throw new Error(`expected a write, received ${first.code}`);
    const replay = await addEventLive(db, input, context(false, true));
    expect(replay).toMatchObject({ inserted: false, id: first.id });
    expect(await rowCount(db, 'people/live-target')).toBe(1);
  });

  test('acceptance 3: twenty parallel duplicate pairs serialize through the PGLite transaction queue', async () => {
    const db = requireEngine();
    const sourcePageId = await makePage(db, 'notes/parallel-source');
    await makePage(db, 'people/parallel-target');
    const input = params('people/parallel-target', sourcePageId, 'Parallel live event');

    const pairs = await Promise.all(Array.from({ length: 20 }, (_, index) => {
      const pairInput = { ...input, summary: `${input.summary} ${index}` };
      return Promise.all([
        addEventLive(db, pairInput, context(false, true)),
        addEventLive(db, pairInput, context(false, true)),
      ]);
    }));
    for (const [left, right] of pairs) {
      if ('code' in left || 'code' in right) {
        throw new Error('expected both duplicate event writes to succeed');
      }
      expect([left, right].filter(row => !('code' in row) && row.inserted)).toHaveLength(1);
      expect(left.id).toBe(right.id);
    }
    expect(await rowCount(db, 'people/parallel-target')).toBe(20);
  });

  test('acceptance 4 and 6: managed caller contexts and live unset/false stay held', async () => {
    const db = requireEngine();
    const sourcePageId = await makePage(db, 'notes/closed-source');
    await makePage(db, 'people/closed-target');
    const input = params('people/closed-target', sourcePageId, 'Closed live event');

    expectHold(await db.addEventEntry(input, context(true, true)));
    expectHold(await db.addEventEntry(input, context(false)));
    expectHold(await db.addEventEntry(input, context(false, false)));
    expect(await rowCount(db, 'people/closed-target')).toBe(0);
  });

  test('acceptance 4: addEventLive returns a typed hold for an explicit managed context', async () => {
    const db = requireEngine();
    const input = params('people/managed-live-wrapper', 1, 'Managed wrapper event');
    const delegated = spyOn(db, 'addEventEntry');
    try {
      expectHold(await addEventLive(db, input, context(true, true)));
      expect(delegated).not.toHaveBeenCalled();
    } finally {
      delegated.mockRestore();
    }
  });

  test('managed live contexts are held before a transaction on in-memory and on-disk PGLite', async () => {
    if (!memoryEngine) throw new Error('in-memory PGLite fixture did not initialize');
    const disk = requireEngine();
    const input = params('people/unused', 1, 'Managed live event');

    for (const candidate of [memoryEngine, disk]) {
      const transaction = spyOn(candidate, 'transaction');
      try {
        expectHold(await candidate.addEventEntry(input, context(true, true)));
        expect(transaction).not.toHaveBeenCalled();
      } finally {
        transaction.mockRestore();
      }
    }
  });

  test('acceptance 5: managed brains are held after the transactional mode read, before the trigger', async () => {
    const db = requireEngine();
    const sourcePageId = await makePage(db, 'notes/managed-source');
    await makePage(db, 'people/managed-target');
    const input = params('people/managed-target', sourcePageId, 'Managed live event');
    await db.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    try {
      expectHold(await addEventLive(db, input, context(false, true)));
      expect(await rowCount(db, 'people/managed-target')).toBe(0);
    } finally {
      await db.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }
  });

  test('acceptance 5: a failed managed-mode read rolls back and returns the same hold', async () => {
    let transactionRejected = false;
    let writeCalls = 0;
    const fake = {
      transaction: async (run: (tx: BrainEngine) => Promise<unknown>) => {
        try {
          return await run({ executeRaw: async (sql: string) => {
            expect(sql).toContain('FOR SHARE');
            throw new Error('managed-mode read failed');
          } } as unknown as BrainEngine);
        } catch (error) {
          transactionRejected = true;
          throw error;
        }
      },
    } as unknown as BrainEngine;
    const result = await addEventEntry(fake, () => {
      writeCalls += 1;
      throw new Error('write must not run');
    }, params('people/unused', 1, 'Read failure event'), context(false, true), true);

    expectHold(result);
    expect(transactionRejected).toBe(true);
    expect(writeCalls).toBe(0);
  });

  test('acceptance 5: add_event writes a user supplied causal event link', async () => {
    const db = requireEngine();
    const sourceId = pgSeed?.source_id ?? 'default';
    const sourcePageId = pgSeed?.source_page_id ?? await makePage(db, 'notes/tool-source');
    const targetSlug = pgSeed ? 'people/target' : 'people/tool-target';
    if (!pgSeed) await makePage(db, targetSlug);
    const causedByEvent = pgSeed?.caused_by_event ?? await makePage(db, 'events/tool-cause', 'event');
    const input = {
      source_id: sourceId,
      page_slug: targetSlug,
      date: '2026-04-15',
      summary: 'Tool written event',
      source_page_id: sourcePageId,
      caused_by_event: causedByEvent,
    };
    const result = await addEventOperation().handler(operationContext(db), input) as { inserted?: boolean; id?: number; event_page_id?: number | null };
    expect(result).toMatchObject({ inserted: true, event_page_id: causedByEvent });
    const [stored] = await db.executeRaw<{ event_page_id: number | null }>(
      'SELECT event_page_id::int AS event_page_id FROM timeline_entries WHERE id=$1', [result.id]);
    expect(stored?.event_page_id).toBe(causedByEvent);

    if (process.env.GBRAIN_TEST_ITEM9_RUN === '1') {
      const proofDir = process.env.GBRAIN_TEST_ITEM9_PROOF_DIR
        ? resolve(process.env.GBRAIN_TEST_ITEM9_PROOF_DIR)
        : mkdtempSync(join(tmpdir(), 'gbrain-item9-proof-'));
      const relativeProofDir = relative(resolve(import.meta.dir, '..'), proofDir);
      if (!relativeProofDir || (!isAbsolute(relativeProofDir) && relativeProofDir !== '..' && !relativeProofDir.startsWith(`..${sep}`))) {
        throw new Error('GBRAIN_TEST_ITEM9_PROOF_DIR must be outside the repository.');
      }
      mkdirSync(proofDir, { recursive: true });
      const proofPath = join(proofDir, 'add-event-tool-call.json');
      writeFileSync(proofPath, `${JSON.stringify({
        tool: 'add_event',
        input,
        response: result,
        persisted_row: stored,
      }, null, 2)}\n`);
      console.log(`Item 9 add_event proof: ${proofPath}`);
    }
  });

  test('add_event handler rejects remote callers', async () => {
    await expect(addEventOperation().handler(operationContext({} as BrainEngine, { remote: true }), {}))
      .rejects.toMatchObject({ code: 'permission_denied' });
  });

  test('add_event handler preserves the dry-run result shape', async () => {
    await expect(addEventOperation().handler(operationContext({} as BrainEngine, { dryRun: true }), { page_slug: 'people/dry-run' }))
      .resolves.toEqual({ dry_run: true, action: 'add_event', page_slug: 'people/dry-run' });
  });

  test('add_event handler throws a typed error for a managed-brain hold', async () => {
    const db = requireEngine();
    const sourceId = pgSeed?.source_id ?? 'default';
    const sourcePageId = pgSeed?.source_page_id ?? await makePage(db, 'notes/managed-tool-source');
    const targetSlug = pgSeed ? 'people/target' : 'people/managed-tool-target';
    if (!pgSeed) await makePage(db, targetSlug);
    const input = {
      source_id: sourceId,
      page_slug: targetSlug,
      date: '2026-04-15',
      summary: 'Managed brain event',
      source_page_id: sourcePageId,
    };

    await db.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    try {
      let thrown: unknown;
      try {
        await addEventOperation().handler(operationContext(db), input);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({
        code: 'permission_denied',
        reason: 'write_tool_not_enabled',
        message: expect.stringContaining('Event-entry writes are enabled'),
      });
      const envelope = toAgentError(thrown, { transport: 'cli', command: 'add_event', render: cliRenderContext() });
      expect(envelope).toMatchObject({ class: 'caller', reason: 'write_tool_not_enabled' });
      expect(envelope.fix?.argv).not.toEqual(['gbrain', 'doctor', '--json']);
      expect(await rowCount(db, targetSlug, sourceId)).toBe(0);
    } finally {
      await db.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }
  });
});
