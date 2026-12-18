/** P7c slice 1: public-only set_state write boundary, MCP dispatch and real CLI. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { operations } from '../src/core/operations.ts';
import { loadOperation } from '../src/core/operation-load.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { buildOperationContext, dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runCli } from './helpers/cli-spawn.ts';

const operation = operations.find(candidate => candidate.name === 'set_state')!;
let engine!: BrainEngine;
let scratch = '';
let databasePath = '';

interface Fixture {
  sourceId: string;
  entitySlug: string;
  entityPageId: number;
  archivePageId: number;
  causePageId: number;
  foreignArchivePageId: number;
  foreignSourceId: string;
  ordinaryPageId: number;
}

function unique(): string { return randomUUID().replaceAll('-', '').slice(0, 12); }

function logger(lines: string[] = []) {
  return { lines, info: (_message: string) => {}, warn: (message: string) => lines.push(message), error: (_message: string) => {} };
}

function dispatchOptions(
  warnings: string[] = [],
  opts: { sourceId?: string; remote?: boolean; transport?: 'stdio' | 'http'; dryRun?: boolean } = {},
) {
  return {
    remote: opts.remote ?? true,
    transport: opts.transport ?? 'stdio',
    sourceId: opts.sourceId ?? 'default',
    config: { engine: 'pglite', database_path: databasePath } as never,
    logger: logger(warnings),
  };
}

async function createSource(db: BrainEngine, sourceId: string): Promise<void> {
  await db.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
}

async function createPage(
  db: BrainEngine,
  sourceId: string,
  slug: string,
  type = 'note',
  frontmatter?: Record<string, unknown>,
): Promise<number> {
  await createSource(db, sourceId);
  await db.putPage(slug, {
    type,
    title: slug,
    compiled_truth: `Synthetic fixture page ${slug}.`,
    ...(frontmatter ? { frontmatter } : {}),
  }, { sourceId });
  const [row] = await db.executeRaw<{ id: number }>(
    'SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
  if (!row) throw new Error(`synthetic set_state page was not stored: ${sourceId}/${slug}`);
  return Number(row.id);
}

async function fixture(db: BrainEngine, sourceId = 'default'): Promise<Fixture> {
  const suffix = unique();
  const foreignSourceId = `state-other-${suffix}`;
  const entitySlug = `people/set-state-${suffix}`;
  await createSource(db, sourceId);
  await createSource(db, foreignSourceId);
  const entityPageId = await createPage(db, sourceId, entitySlug, 'person');
  const archivePageId = await createPage(db, sourceId, `archive/set-state-${suffix}`, 'source');
  const causePageId = await createPage(db, sourceId, `events/set-state-${suffix}`, 'event');
  const foreignArchivePageId = await createPage(db, foreignSourceId, `archive/set-state-${suffix}`, 'source');
  const ordinaryPageId = await createPage(db, sourceId, `notes/set-state-${suffix}`);
  return { sourceId, entitySlug, entityPageId, archivePageId, causePageId, foreignArchivePageId, foreignSourceId, ordinaryPageId };
}

function args(f: Fixture, extra: Record<string, unknown> = {}) {
  return { slug: f.entitySlug, fact: 'Synthetic current state', source_page_id: f.archivePageId, ...extra };
}

async function dispatch(
  f: Fixture,
  params: Record<string, unknown>,
  warnings: string[] = [],
  opts: { remote?: boolean; transport?: 'stdio' | 'http'; dryRun?: boolean } = {},
) {
  return toolPayload(await dispatchToolCall(engine, 'set_state', { ...params, ...(opts.dryRun ? { dry_run: true } : {}) },
    dispatchOptions(warnings, { sourceId: f.sourceId, ...opts })));
}

async function rowsFor(db: BrainEngine, f: Fixture) {
  return db.executeRaw<{
    id: number; fact: string; kind: string; visibility: string; source_page_id: number | null;
    caused_by_event: number | null; claim_metric: string | null; claim_value: number | null;
    claim_unit: string | null; claim_period: string | null; expired_at: Date | null; superseded_by: number | null;
  }>(`SELECT id::int AS id, fact, kind, visibility, source_page_id::int AS source_page_id,
      caused_by_event::int AS caused_by_event, claim_metric, claim_value, claim_unit, claim_period,
      expired_at, superseded_by::int AS superseded_by
    FROM facts WHERE source_id=$1 AND entity_slug=$2 AND source='set_state' ORDER BY id`, [f.sourceId, f.entitySlug]);
}

async function stateCount(db: BrainEngine, sourceId: string, slug: string): Promise<number> {
  const [row] = await db.executeRaw<{ n: number }>(
    "SELECT count(*)::int AS n FROM facts WHERE source_id=$1 AND entity_slug=$2 AND source='set_state' AND kind='state'",
    [sourceId, slug]);
  return Number(row?.n ?? 0);
}

function parseRefusal(line: string): { operation: string; field: string; code: string } {
  const marker = '[gbrain:set_state:refusal] ';
  return JSON.parse(line.slice(line.indexOf(marker) + marker.length)) as { operation: string; field: string; code: string };
}

function toolPayload<T = Record<string, unknown>>(
  result: Awaited<ReturnType<typeof dispatchToolCall>>,
): T {
  const body = JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
  if (result.isError) throw Object.assign(new Error(String(body.message ?? 'MCP tool call was refused.')), body);
  return body as T;
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'gbrain-set-state-operation-'));
  databasePath = join(scratch, 'brain.pglite');
  const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
  engine = new PGLiteEngine();
  await engine.connect({ database_path: databasePath });
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine?.disconnect();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}, 60_000);

describe('set_state registry and required provenance', () => {
  test('registers one local facts write and logs a missing archive reason without writing', async () => {
    const f = await fixture(engine);
    expect(operations.filter(candidate => candidate.name === 'set_state')).toHaveLength(1);
    const loaded = await loadOperation('set_state');
    expect(loaded).toMatchObject({
      name: 'set_state', area: 'memory', scope: 'write', mutating: true, idempotent: true, localOnly: true,
      cliHints: { name: 'set-state', positional: ['slug', 'fact'] },
    });
    expect(loaded?.params.source_page_id).toMatchObject({ type: 'integer', required: true });
    expect(loaded?.params.valid_from).toMatchObject({ type: 'string' });

    const before = await stateCount(engine, f.sourceId, f.entitySlug);
    const warnings: string[] = [];
    await expect(dispatch(f, { slug: f.entitySlug, fact: 'Synthetic missing reason' }, warnings))
      .rejects.toMatchObject({ code: 'invalid_params' });
    expect(await stateCount(engine, f.sourceId, f.entitySlug)).toBe(before);
    expect(warnings.map(parseRefusal)).toEqual([{ operation: 'set_state', field: 'source_page_id', code: 'missing_required' }]);
  });

  test('writes one world state fact with page provenance and every optional claim field; same-value replay is idempotent', async () => {
    const f = await fixture(engine);
    const input = args(f, {
      caused_by_event: f.causePageId,
      claim_metric: 'revenue', claim_value: 42, claim_unit: 'USD', claim_period: 'monthly', valid_from: '2026-04-15',
    });
    const first = await dispatch(f, input) as { id: number; inserted: boolean; status: string; kind: string };
    const replay = await dispatch(f, input) as { id: number; inserted: boolean; status: string };
    expect(first).toMatchObject({ inserted: true, status: 'inserted', kind: 'state' });
    expect(replay).toMatchObject({ id: first.id, inserted: false, status: 'duplicate' });
    expect(await rowsFor(engine, f)).toEqual([expect.objectContaining({
      id: first.id, fact: 'Synthetic current state', kind: 'state', visibility: 'world',
      source_page_id: f.archivePageId, caused_by_event: f.causePageId,
      claim_metric: 'revenue', claim_value: 42, claim_unit: 'USD', claim_period: 'monthly',
    })]);
  });

  test('supersedes an active same-entity state in the same transaction and keeps one active row', async () => {
    const f = await fixture(engine);
    const first = await dispatch(f, args(f)) as { id: number };
    const next = await dispatch(f, args(f, { fact: 'Synthetic changed state', supersedes_fact_id: first.id })) as { id: number; status: string };
    const rows = await rowsFor(engine, f);
    expect(next.status).toBe('superseded');
    expect(rows.find(row => row.id === first.id)).toMatchObject({ superseded_by: next.id });
    expect(rows.find(row => row.id === first.id)?.expired_at).not.toBeNull();
    expect(rows.filter(row => row.expired_at === null && row.superseded_by === null)).toHaveLength(1);
  });

  test('MCP stdio dispatch writes a state that the same caller can read through recall', async () => {
    const f = await fixture(engine);
    const warnings: string[] = [];
    const write = await dispatch(f, args(f), warnings, { remote: true, transport: 'stdio' }) as { id: number; inserted: boolean; status: string; kind: string };
    expect(write).toMatchObject({ inserted: true, status: 'inserted', kind: 'state' });
    const read = await dispatchToolCall(engine, 'recall', { entity: f.entitySlug }, dispatchOptions([], {
      sourceId: f.sourceId, remote: true, transport: 'stdio',
    }));
    expect(read.content[0]?.text).toContain('Synthetic current state');
  });

  test('HTTP dispatch remains closed and emits the same refusal envelope without writing', async () => {
    const f = await fixture(engine);
    const before = await stateCount(engine, f.sourceId, f.entitySlug);
    const response = await dispatchToolCall(engine, 'set_state', args(f), dispatchOptions([], {
      sourceId: f.sourceId, remote: true, transport: 'http',
    }));
    expect(response.isError).toBe(true);
    expect(JSON.parse(response.content[0]?.text ?? '{}')).toMatchObject({ code: 'unknown_tool' });
    expect(await stateCount(engine, f.sourceId, f.entitySlug)).toBe(before);
  });
});

describe('set_state public-page and source checks', () => {
  test('refuses missing, deleted, cross-source, non-archive, private, restricted, and memory reason pages', async () => {
    const f = await fixture(engine);
    const privateId = await createPage(engine, f.sourceId, `archive/private-${unique()}`, 'source', { visibility: 'private' });
    const restrictedId = await createPage(engine, f.sourceId, `archive/restricted-${unique()}`, 'source', { readable_by: ['member:alice-example'] });
    const memberId = await createPage(engine, f.sourceId, `memory/members/alice-example-${unique()}`, 'member');
    const memoryId = await createPage(engine, f.sourceId, `memory/scope-${unique()}`, 'memory');
    const deletedId = await createPage(engine, f.sourceId, `archive/deleted-${unique()}`, 'source');
    await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE id=$1', [deletedId]);
    const cases: Array<[number, string]> = [
      [2_147_483_647, 'page_unavailable'],
      [deletedId, 'page_unavailable'],
      [f.foreignArchivePageId, 'cross_source_refused'],
      [f.ordinaryPageId, 'archive_page_invalid'],
      [privateId, 'page_not_public'],
      [restrictedId, 'page_not_public'],
      [memberId, 'archive_page_invalid'],
      [memoryId, 'archive_page_invalid'],
    ];
    for (const [sourcePageId, code] of cases) {
      const before = await stateCount(engine, f.sourceId, f.entitySlug);
      const warnings: string[] = [];
      await expect(dispatch(f, args(f, { source_page_id: sourcePageId }), warnings)).rejects.toBeDefined();
      expect(await stateCount(engine, f.sourceId, f.entitySlug)).toBe(before);
      expect(warnings.map(parseRefusal)).toEqual([{ operation: 'set_state', field: 'source_page_id', code }]);
    }
  });

  test('refuses private entity pages and cross-source, deleted, restricted, or member cause pages', async () => {
    const f = await fixture(engine);
    const privateSlug = `people/private-${unique()}`;
    await createPage(engine, f.sourceId, privateSlug, 'person', { visibility: 'private' });
    const memberSlug = `memory/members/alice-example/entity-${unique()}`;
    await createPage(engine, f.sourceId, memberSlug, 'member');
    const missingSlug = `people/missing-${unique()}`;
    const privateCauseId = await createPage(engine, f.sourceId, `events/restricted-${unique()}`, 'event', { readable_by: ['member:alice-example'] });
    const memberCauseId = await createPage(engine, f.sourceId, `memory/members/alice-example/cause-${unique()}`, 'member');
    const deletedCauseId = await createPage(engine, f.sourceId, `events/deleted-${unique()}`, 'event');
    await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE id=$1', [deletedCauseId]);
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ slug: privateSlug }, 'slug', 'target_unavailable'],
      [{ slug: memberSlug }, 'slug', 'write_fence_refused'],
      [{ caused_by_event: f.foreignArchivePageId }, 'caused_by_event', 'cross_source_refused'],
      [{ caused_by_event: deletedCauseId }, 'caused_by_event', 'page_unavailable'],
      [{ caused_by_event: privateCauseId }, 'caused_by_event', 'page_not_public'],
      [{ caused_by_event: memberCauseId }, 'caused_by_event', 'page_not_public'],
    ];
    for (const [extra, field, code] of cases) {
      const before = await stateCount(engine, f.sourceId, f.entitySlug);
      const warnings: string[] = [];
      await expect(dispatch(f, args(f, extra), warnings)).rejects.toBeDefined();
      expect(await stateCount(engine, f.sourceId, f.entitySlug)).toBe(before);
      expect(warnings.map(parseRefusal)).toEqual([{ operation: 'set_state', field, code }]);
    }

    const missingWarnings: string[] = [];
    const missing = await dispatchToolCall(engine, 'set_state', args(f, { slug: missingSlug }), dispatchOptions(missingWarnings, { sourceId: f.sourceId }));
    const missingBody = JSON.parse(missing.content[0]?.text ?? '{}') as { message?: string };
    expect(missing.isError).toBe(true);
    expect(missingBody.message).not.toContain(missingSlug);
    expect(missingWarnings.map(parseRefusal)).toEqual([{ operation: 'set_state', field: 'slug', code: 'target_unavailable' }]);
  });

  test('refuses checkout-backed sources with the later-slice reason', async () => {
    const sourceId = `state-checkout-${unique()}`;
    const f = await fixture(engine, sourceId);
    await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', ['/tmp/gbrain-state-checkout-source', sourceId]);
    const before = await stateCount(engine, sourceId, f.entitySlug);
    const warnings: string[] = [];
    await expect(dispatch(f, args(f), warnings)).rejects.toMatchObject({ code: 'unavailable' });
    expect(await stateCount(engine, sourceId, f.entitySlug)).toBe(before);
    expect(warnings.map(parseRefusal)).toEqual([{ operation: 'set_state', field: 'slug', code: 'checkout_backed_source' }]);
  });
});

describe('set_state supersession, date, and dry-run checks', () => {
  test('refuses missing, expired, wrong-entity, non-state, and private supersession ids', async () => {
    const f = await fixture(engine);
    const another = await fixture(engine);
    const state = await dispatch(f, args(f)) as { id: number };
    const otherEntityState = await dispatch(another, args(another)) as { id: number };
    const ordinary = await engine.insertFact({ fact: 'Synthetic non-state predecessor', kind: 'fact', visibility: 'world', entity_slug: f.entitySlug, source: 'fixture' }, { source_id: f.sourceId });
    const privateState = await engine.insertFact({ fact: 'Synthetic private predecessor', kind: 'state', visibility: 'private', entity_slug: f.entitySlug, source: 'fixture' }, { source_id: f.sourceId });
    const next = await dispatch(f, args(f, { fact: 'Synthetic next state', supersedes_fact_id: state.id })) as { id: number };
    const cases: Array<[number, string]> = [
      [2_147_483_647, 'supersede_unavailable'],
      [state.id, 'supersede_unavailable'],
      [otherEntityState.id, 'supersede_unavailable'],
      [ordinary.id, 'supersede_unavailable'],
      [privateState.id, 'supersede_unavailable'],
    ];
    expect(next.id).not.toBe(state.id);
    for (const [supersedesFactId, code] of cases) {
      const before = await stateCount(engine, f.sourceId, f.entitySlug);
      const warnings: string[] = [];
      await expect(dispatch(f, args(f, { fact: `Synthetic rejected ${unique()}`, supersedes_fact_id: supersedesFactId }), warnings)).rejects.toBeDefined();
      expect(await stateCount(engine, f.sourceId, f.entitySlug)).toBe(before);
      expect(warnings.map(parseRefusal)).toEqual([{ operation: 'set_state', field: 'supersedes_fact_id', code }]);
    }
  });

  test('rejects invalid calendar dates without rollover and dry-run uses the same preflight as writes', async () => {
    const f = await fixture(engine);
    const before = await stateCount(engine, f.sourceId, f.entitySlug);
    const badDateWarnings: string[] = [];
    await expect(dispatch(f, args(f, { valid_from: '2026-02-31' }), badDateWarnings)).rejects.toMatchObject({ code: 'invalid_params' });
    expect(badDateWarnings.map(parseRefusal)).toEqual([{ operation: 'set_state', field: 'valid_from', code: 'invalid_date' }]);

    const dryRun = await dispatch(f, args(f), [], { dryRun: true }) as { dry_run: boolean; action: string };
    expect(dryRun).toMatchObject({ dry_run: true, action: 'set_state' });
    expect(await stateCount(engine, f.sourceId, f.entitySlug)).toBe(before);

    const invalidReasonWarnings: string[] = [];
    const dryWarnings: string[] = [];
    await expect(dispatch(f, args(f, { source_page_id: f.ordinaryPageId }), invalidReasonWarnings)).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(dispatch(f, args(f, { source_page_id: f.ordinaryPageId }), dryWarnings, { dryRun: true })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(dryWarnings.map(parseRefusal)).toEqual(invalidReasonWarnings.map(parseRefusal));
    expect(await stateCount(engine, f.sourceId, f.entitySlug)).toBe(before);
  });

  test('expected_revision is checked against the current entity revision', async () => {
    const f = await fixture(engine);
    const entity = await engine.getPage(f.entitySlug, { sourceId: f.sourceId });
    if (!entity?.knowledge_revision) throw new Error('synthetic entity revision is unavailable');
    const warnings: string[] = [];
    await expect(dispatch(f, args(f, { expected_revision: 'stale-revision' }), warnings)).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(warnings.map(parseRefusal)).toEqual([{ operation: 'set_state', field: 'expected_revision', code: 'revision_conflict' }]);
    expect(await stateCount(engine, f.sourceId, f.entitySlug)).toBe(0);
    const written = await dispatch(f, args(f, { expected_revision: entity.knowledge_revision })) as { status: string };
    expect(written.status).toBe('inserted');
  });
});

describe('set_state real CLI acceptance', () => {
  test('CLI writes, supersedes, reads back, and refuses every public-only boundary without adding rows', async () => {
    const cliHome = mkdtempSync(join(tmpdir(), 'gbrain-set-state-cli-'));
    try {
      const configDir = join(cliHome, '.gbrain');
      mkdirSync(configDir, { recursive: true });
      const cliDatabasePath = databasePath;
      const f = await fixture(engine);
      const privateSlug = `people/private-${unique()}`;
      await createPage(engine, 'default', privateSlug, 'person', { visibility: 'private' });
      const checkoutSourceId = `cli-checkout-${unique()}`;
      const checkoutFixture = await fixture(engine, checkoutSourceId);
      await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', ['/tmp/gbrain-state-cli-checkout', checkoutSourceId]);
      writeFileSync(join(configDir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: cliDatabasePath }));
      await engine.disconnect();

      const envFor = (sourceId = 'default') => ({
        GBRAIN_SOURCE: sourceId,
        GBRAIN_NO_BANNER: '1',
        GBRAIN_BACKUP_CHECK: '0',
      });
      const cli = (argv: string[], sourceId = 'default') => runCli(argv, { home: cliHome, env: envFor(sourceId), timeoutMs: 120_000 });
      const inspect = async () => {
        await engine.connect({ database_path: cliDatabasePath });
        return engine;
      };
      const commandFor = (slug: string, fact: string, sourceId?: number, extra: string[] = []) => [
        'set-state', slug, fact,
        ...(sourceId === undefined ? [] : ['--source-page-id', String(sourceId)]),
        ...extra, '--json',
      ];

      const zeroBefore = await inspect();
      const beforeWrite = await stateCount(zeroBefore, f.sourceId, f.entitySlug);
      await zeroBefore.disconnect();
      const first = await cli(commandFor(f.entitySlug, 'Synthetic CLI state', f.archivePageId, [
        '--caused-by-event', String(f.causePageId), '--claim-metric', 'revenue', '--claim-value', '42',
        '--claim-unit', 'USD', '--claim-period', 'monthly', '--valid-from', '2026-04-15',
      ]));
      expect(first.exitCode).toBe(0);
      const firstBody = JSON.parse(first.stdout) as { id: number; inserted: boolean; status: string; kind: string };
      expect(firstBody).toMatchObject({ inserted: true, status: 'inserted', kind: 'state' });

      const beforeSupersedeDb = await inspect();
      expect(await stateCount(beforeSupersedeDb, f.sourceId, f.entitySlug)).toBe(beforeWrite + 1);
      await beforeSupersedeDb.disconnect();
      const second = await cli(commandFor(f.entitySlug, 'Synthetic CLI changed state', f.archivePageId, ['--supersedes-fact-id', String(firstBody.id)]));
      expect(second.exitCode).toBe(0);
      const secondBody = JSON.parse(second.stdout) as { id: number; status: string };
      expect(secondBody.status).toBe('superseded');
      const afterSupersedeDb = await inspect();
      const cliRows = await afterSupersedeDb.executeRaw<{ id: number; expired_at: Date | null; superseded_by: number | null }>(
        "SELECT id::int AS id, expired_at, superseded_by::int AS superseded_by FROM facts WHERE source_id=$1 AND entity_slug=$2 AND source='set_state' ORDER BY id",
        [f.sourceId, f.entitySlug]);
      expect(cliRows).toHaveLength(2);
      expect(cliRows[0]).toMatchObject({ id: firstBody.id, superseded_by: secondBody.id });
      expect(cliRows[0]?.expired_at).not.toBeNull();
      expect(cliRows.filter(row => row.expired_at === null && row.superseded_by === null)).toHaveLength(1);
      await afterSupersedeDb.disconnect();

      const readback = await cli(['recall', '--entity', f.entitySlug, '--json']);
      expect(readback.exitCode).toBe(0);
      expect(JSON.parse(readback.stdout).facts.map((row: { fact: string }) => row.fact)).toContain('Synthetic CLI changed state');

      const refusalCases: Array<{ argv: string[]; sourceId?: string; sourcePageId?: number; slug?: string; field: string; code: string }> = [
        { argv: commandFor(f.entitySlug, 'Synthetic missing source'), field: 'source_page_id', code: 'missing_required' },
        { argv: commandFor(f.entitySlug, 'Synthetic missing reason', 2_147_483_647), field: 'source_page_id', code: 'page_unavailable' },
        { argv: commandFor(f.entitySlug, 'Synthetic missing supersede', f.archivePageId, ['--supersedes-fact-id', '2147483647']), field: 'supersedes_fact_id', code: 'supersede_unavailable' },
        { argv: commandFor(privateSlug, 'Synthetic private entity', f.archivePageId), field: 'slug', code: 'page_not_public' },
        { argv: commandFor(f.entitySlug, 'Synthetic cross-source reason', f.foreignArchivePageId), field: 'source_page_id', code: 'cross_source_refused' },
        { argv: commandFor(checkoutFixture.entitySlug, 'Synthetic checkout source', checkoutFixture.archivePageId), sourceId: checkoutSourceId, field: 'slug', code: 'checkout_backed_source' },
      ];
      for (const item of refusalCases) {
        const slug = item.slug ?? (item.sourceId ? checkoutFixture.entitySlug : f.entitySlug);
        const verifyBefore = await inspect();
        const before = await stateCount(verifyBefore, item.sourceId ?? f.sourceId, slug);
        await verifyBefore.disconnect();
        const refused = await cli(item.argv, item.sourceId);
        expect(refused.exitCode).not.toBe(0);
        const refusalLine = refused.stderr.split('\n').find(line => line.includes('[gbrain:set_state:refusal]'));
        expect(refusalLine).toBeDefined();
        expect(parseRefusal(refusalLine!)).toEqual({ operation: 'set_state', field: item.field, code: item.code });
        const verifyAfter = await inspect();
        expect(await stateCount(verifyAfter, item.sourceId ?? f.sourceId, slug)).toBe(before);
        await verifyAfter.disconnect();
      }
    } finally {
      rmSync(cliHome, { recursive: true, force: true });
    }
  }, 300_000);
});
