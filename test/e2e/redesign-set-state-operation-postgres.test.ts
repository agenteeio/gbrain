/** P7c: Postgres validates set_state but remains a closed writer in this slice. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { buildOperationContext } from '../../src/mcp/dispatch.ts';
import { operations } from '../../src/core/operations.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

const d = hasDatabase() ? describe : describe.skip;
const operation = operations.find(candidate => candidate.name === 'set_state')!;
let engine!: BrainEngine;
let entitySlug = '';
let archivePageId = 0;

async function setupFixture(db: BrainEngine): Promise<void> {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  entitySlug = `people/set-state-${suffix}`;
  await db.putPage(entitySlug, { type: 'person', title: entitySlug, compiled_truth: 'Synthetic Postgres entity.' }, { sourceId: 'default' });
  await db.putPage(`archive/set-state-${suffix}`, { type: 'source', title: 'Synthetic archive record', compiled_truth: 'Synthetic archive page.' }, { sourceId: 'default' });
  const [archive] = await db.executeRaw<{ id: number }>(
    'SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', ['default', `archive/set-state-${suffix}`]);
  if (!archive) throw new Error('synthetic Postgres set_state archive page was not stored');
  archivePageId = Number(archive.id);
}

function ctx(db: BrainEngine, input: Record<string, unknown>, warnings: string[]): OperationContext {
  return buildOperationContext(db, input, {
    remote: false,
    sourceId: 'default',
    logger: { info: () => {}, warn: message => warnings.push(message), error: () => {} },
    config: { engine: 'postgres' } as never,
  });
}

async function countRows(db: BrainEngine): Promise<number> {
  const [row] = await db.executeRaw<{ n: number }>(
    "SELECT count(*)::int AS n FROM facts WHERE source_id=$1 AND entity_slug=$2 AND source='set_state' AND kind='state'",
    ['default', entitySlug]);
  return Number(row?.n ?? 0);
}

beforeAll(async () => {
  if (!hasDatabase()) return;
  engine = await setupDB();
  await setupFixture(engine);
}, 120_000);

afterAll(async () => {
  if (!hasDatabase()) return;
  await teardownDB();
}, 60_000);

d('set_state Postgres operation guard', () => {
  test('validates required provenance and refuses the disabled writer without rows', async () => {
    const before = await countRows(engine);
    const warnings: string[] = [];
    await expect(operation.handler!(ctx(engine, { slug: entitySlug, fact: 'Synthetic missing archive' }, warnings), {
      slug: entitySlug, fact: 'Synthetic missing archive',
    })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"field":"source_page_id","code":"missing_required"');

    warnings.length = 0;
    const valid = { slug: entitySlug, fact: 'Synthetic disabled Postgres state', source_page_id: archivePageId };
    await expect(operation.handler!(ctx(engine, valid, warnings), valid)).rejects.toMatchObject({ code: 'unavailable' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"field":"engine","code":"writer_unavailable"');
    expect(await countRows(engine)).toBe(before);
  }, 60_000);
});
