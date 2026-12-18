/** P6b Postgres validation and closed-writer posture; this suite does not prove successful Postgres writes. */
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
  test('validates ids before target lookup and refuses the disabled writer without rows or receipts', async () => {
    const before = await rowAndGateCounts(engine);
    const warnings: string[] = [];
    const invalid = { slug: f.targetSlug, date: '2026-04-15', summary: 'Synthetic invalid id', source_page_id: 1.5 };
    await expect(operation.handler!(ctx(engine, invalid, warnings), invalid)).rejects.toMatchObject({ code: 'invalid_params' });
    expect(warnings).toHaveLength(1);

    warnings.length = 0;
    const valid = { ...invalid, source_page_id: f.archivePageId };
    await expect(operation.handler!(ctx(engine, valid, warnings), valid)).rejects.toMatchObject({ code: 'unavailable' });
    expect(warnings).toHaveLength(1);
    expect(await rowAndGateCounts(engine)).toEqual(before);
  }, 60_000);
});
