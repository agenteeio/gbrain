/** P6b Postgres validation, unmanaged writes, idempotency, and managed-mode refusal. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { buildOperationContext } from '../../src/mcp/dispatch.ts';
import { operations } from '../../src/core/operations.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';

const d = hasDatabase() ? describe : describe.skip;
const operation = operations.find(candidate => candidate.name === 'add_event')!;

interface Fixture { targetSlug: string; targetPageId: number; archiveSourceId: string; archivePageId: number }
let engine: BrainEngine;
let f: Fixture;

async function setupFixture(db: BrainEngine): Promise<Fixture> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const archiveSourceId = `archive-pg-${suffix}`;
  const targetSlug = `notes/add-event-${suffix}`;
  await db.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [archiveSourceId]);
  await db.putPage(targetSlug, { type: 'note', title: targetSlug, compiled_truth: 'Synthetic target page.' }, { sourceId: 'default' });
  await db.putPage(`archive/${suffix}`, { type: 'source', title: 'Synthetic archive source', compiled_truth: 'Synthetic archive record.' }, { sourceId: archiveSourceId });
  const [target] = await db.executeRaw<{ id: number }>('SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', ['default', targetSlug]);
  const [source] = await db.executeRaw<{ id: number }>('SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', [archiveSourceId, `archive/${suffix}`]);
  if (!target || !source) throw new Error('synthetic Postgres add_event fixture was not stored');
  return { targetSlug, targetPageId: Number(target.id), archiveSourceId, archivePageId: Number(source.id) };
}

function ctx(db: BrainEngine, input: Record<string, unknown>, warnings: string[]): OperationContext {
  const built = buildOperationContext(db, input, {
    remote: false,
    sourceId: 'default',
    logger: { info: () => {}, warn: message => warnings.push(message), error: () => {} },
    config: { engine: 'postgres' } as never,
  });
  built.localTimelineProvenanceSourceIds = ['default', f.archiveSourceId];
  return built;
}

async function rowAndGateCounts(db: BrainEngine): Promise<[number, number]> {
  const [rows] = await db.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM timeline_entries WHERE page_id=$1', [f.targetPageId]);
  const [receipts] = await db.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM write_gate_receipts WHERE source_id=$1', ['default']);
  return [Number(rows?.n ?? 0), Number(receipts?.n ?? 0)];
}

beforeAll(async () => {
  if (!hasDatabase()) return;
  engine = await setupDB();
  f = await setupFixture(engine);
}, 120_000);

afterAll(async () => {
  if (!hasDatabase()) return;
  await teardownDB();
}, 60_000);

d('add_event Postgres operation guard', () => {
  test('validates ids first, writes and replays unmanaged events, then refuses managed writes', async () => {
    const before = await rowAndGateCounts(engine);
    const warnings: string[] = [];
    const invalid = { slug: f.targetSlug, date: '2026-04-15', summary: 'Synthetic invalid id', source_page_id: 1.5 };
    await expect(operation.handler!(ctx(engine, invalid, warnings), invalid)).rejects.toMatchObject({ code: 'invalid_params' });
    expect(warnings).toHaveLength(1);
    expect(await rowAndGateCounts(engine)).toEqual(before);

    warnings.length = 0;
    const valid = { ...invalid, summary: 'Synthetic Postgres add_event', source_page_id: f.archivePageId };
    const inserted = await operation.handler!(ctx(engine, valid, warnings), valid) as {
      id: number; inserted: boolean; source_page_id: number; event_page_id: number | null;
    };
    expect(inserted).toMatchObject({
      inserted: true,
      source_page_id: f.archivePageId,
      event_page_id: null,
    });
    expect(warnings).toEqual([]);
    const [stored] = await engine.executeRaw<{
      id: number; source_page_id: number; event_page_id: number | null;
    }>(`SELECT id::int AS id, source_page_id::int AS source_page_id, event_page_id::int AS event_page_id
      FROM timeline_entries WHERE id=$1`, [inserted.id]);
    expect(stored).toEqual({
      id: inserted.id,
      source_page_id: f.archivePageId,
      event_page_id: null,
    });
    const afterInsert = await rowAndGateCounts(engine);
    expect(afterInsert[0]).toBe(before[0] + 1);

    warnings.length = 0;
    const replay = await operation.handler!(ctx(engine, valid, warnings), valid) as {
      id: number; inserted: boolean;
    };
    expect(replay).toMatchObject({ inserted: false, id: inserted.id });
    expect(warnings).toEqual([]);
    expect(await rowAndGateCounts(engine)).toEqual(afterInsert);

    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    try {
      warnings.length = 0;
      await expect(operation.handler!(ctx(engine, valid, warnings), valid)).rejects.toMatchObject({ code: 'unavailable' });
      expect(warnings).toHaveLength(1);
      expect(await rowAndGateCounts(engine)).toEqual(afterInsert);
    } finally {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    }
  }, 60_000);
});
