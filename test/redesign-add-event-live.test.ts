/** Slice 2a1b: the local on-disk PGLite add_event path and its managed-mode guard. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { AddEventEntryContext, AddEventEntryParams, BrainEngine } from '../src/core/engine.ts';
import type { WriteAttribution } from '../src/core/persistence/attribution.ts';
import type { WriteTrust } from '../src/core/trust/tier.ts';
import { addEventEntry, addEventLive } from '../src/core/timeline-event-entry.ts';

let engine: BrainEngine | undefined;
let memoryEngine: PGLiteEngine | undefined;
let scratch = '';

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'gbrain-add-event-live-'));
  engine = new PGLiteEngine();
  await engine.connect({ database_path: join(scratch, 'brain.pglite') });
  await engine.initSchema();
  memoryEngine = new PGLiteEngine();
  await memoryEngine.connect({});
}, 120_000);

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

const trust: WriteTrust = { tier: 'agent_written', origin: null };

function newAttribution(): WriteAttribution {
  return { requestId: randomUUID(), principal: { kind: 'application', id: 'add-event-live-test' } };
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

async function rowCount(engine: BrainEngine, slug: string): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM timeline_entries WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)',
    ['default', slug]);
  return Number(row?.n ?? 0);
}

function expectHold(result: unknown): void {
  expect(result).toHaveProperty('code', 'write_tool_not_enabled');
}

describe('addEventLive on local on-disk PGLite', () => {
  test('acceptance 2: writes and replays the same event row', async () => {
    const db = requireEngine();
    const sourcePageId = await makePage(db, 'notes/live-source');
    await makePage(db, 'people/live-target');
    const input = params('people/live-target', sourcePageId, 'Local live event');

    const first = await addEventLive(db, input, newAttribution(), trust);
    expect(first).toMatchObject({ inserted: true, source_page_id: sourcePageId, event_page_id: null });
    if ('code' in first) throw new Error(`expected a write, received ${first.code}`);
    const replay = await addEventLive(db, input, newAttribution(), trust);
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
        addEventLive(db, pairInput, newAttribution(), trust),
        addEventLive(db, pairInput, newAttribution(), trust),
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
      expectHold(await db.addEventEntry(input, context(false, true)));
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
});
