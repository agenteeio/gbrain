/**
 * Slice 2a1a: fixture-only BrainEngine.addEventEntry.
 *
 * The source-contract cases deliberately avoid importing the engine so they
 * remain runnable in copies where the host withholds private visibility
 * modules. Runtime cases import the real PGLite/Postgres engines and cover
 * acceptance checks 1–7 when those modules are available.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGLiteEngine as PGLiteEngineType } from '../src/core/pglite-engine.ts';
import type {
  AddEventEntryContext, AddEventEntryParams, AddEventEntryResult, AddEventEntryWrite, BrainEngine,
} from '../src/core/engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { ensureItem9EmbeddingConfig, item9PostgresUrl } from './helpers/item9-postgres.ts';
import { seedPostgresTestBrain } from '../scripts/seed-postgres-test-brain.ts';

const postgresUrl = item9PostgresUrl();

let requestSequence = 0;
function context(
  managed = false,
  principalId = 'add-event-fixture',
  live: boolean | undefined = postgresUrl ? true : undefined,
): AddEventEntryContext {
  requestSequence += 1;
  const suffix = String(requestSequence).padStart(12, '0');
  return {
    attribution: {
      requestId: `00000000-0000-4000-8000-${suffix}`,
      principal: { kind: 'application' as const, id: principalId },
    },
    trust: { tier: 'agent_written' as const, origin: null },
    managed,
    ...(live === undefined ? {} : { live }),
  };
}

async function makeSource(engine: BrainEngine, sourceId: string): Promise<void> {
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
}

async function makePage(
  engine: BrainEngine,
  slug: string,
  opts: { sourceId?: string; type?: string; frontmatter?: Record<string, unknown> } = {},
): Promise<number> {
  const sourceId = opts.sourceId ?? 'default';
  await makeSource(engine, sourceId);
  await engine.putPage(slug, {
    type: opts.type ?? 'note',
    title: slug,
    compiled_truth: `Fixture content for ${slug}.`,
    ...(opts.frontmatter ? { frontmatter: opts.frontmatter } : {}),
  }, { sourceId });
  const [row] = await engine.executeRaw<{ id: number }>(
    'SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
  if (!row) throw new Error(`fixture page missing after putPage: ${sourceId}/${slug}`);
  return Number(row.id);
}

function params(pageSlug: string, sourcePageId: number, extra: Partial<AddEventEntryParams> = {}): AddEventEntryParams {
  return { page_slug: pageSlug, date: '2026-04-15', summary: 'A fixture event', source_page_id: sourcePageId, ...extra };
}

async function rowCount(engine: BrainEngine, pageSlug: string, sourceId = 'default'): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM timeline_entries WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND slug=$2)',
    [sourceId, pageSlug]);
  return Number(row?.n ?? 0);
}

async function expectNoWrite(
  engine: BrainEngine,
  input: AddEventEntryParams,
  targetSlug: string,
  code: string,
  targetSourceId = 'default',
): Promise<void> {
  const before = await rowCount(engine, targetSlug, targetSourceId);
  const result = await engine.addEventEntry(input, context());
  expectHold(result, code);
  expect(await rowCount(engine, targetSlug, targetSourceId)).toBe(before);
}

function expectHold(result: unknown, code: string): void {
  expect(result).toHaveProperty('code', code);
}

function expectWrite(result: AddEventEntryResult): asserts result is AddEventEntryWrite {
  expect(result).not.toHaveProperty('code');
  if ('code' in result) throw new Error(`expected an event-entry write, received ${result.code}`);
}

describe('addEventEntry runtime acceptance checks', () => {
  let engine!: BrainEngine;
  let disk!: PGLiteEngineType;
  let scratch = '';

  beforeAll(async () => {
    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    if (postgresUrl) {
      const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
      engine = new PostgresEngine();
      await engine.connect({ database_url: postgresUrl });
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
    }
    if (postgresUrl) await ensureItem9EmbeddingConfig(engine);
    await engine.initSchema();

    scratch = mkdtempSync(join(tmpdir(), 'gbrain-add-event-disk-'));
    disk = new PGLiteEngine();
    await disk.connect({ database_path: join(scratch, 'brain.pglite') });
    await disk.initSchema();
  });

  beforeEach(async () => {
    await resetPgliteState(engine as unknown as PGLiteEngineType);
    if (postgresUrl) await seedPostgresTestBrain(engine);
  });

  afterAll(async () => {
    try {
      await engine.disconnect();
    } finally {
      try {
        await disk.disconnect();
      } finally {
        if (scratch) rmSync(scratch, { recursive: true, force: true });
      }
    }
  });

  async function withMemoryFixture(fn: (engine: BrainEngine) => Promise<void>): Promise<void> {
    await fn(engine);
  }

  test('acceptance 1 and 2: insert, readback, repeat, concurrent duplicate and distinct summaries', async () => {
    await withMemoryFixture(async engine => {
      const sourcePageId = await makePage(engine, 'notes/event-source');
      const eventPageId = await makePage(engine, 'events/example', { type: 'event' });
      await makePage(engine, 'people/target');

      const first = await engine.addEventEntry({ ...params('people/target', sourcePageId, { event_page_id: eventPageId }), summary: 'First fixture event' }, context());
      expectWrite(first);
      expect(first).toMatchObject({ inserted: true, source_page_id: sourcePageId, event_page_id: eventPageId });
      const [stored] = await engine.executeRaw<{ source_page_id: number; event_page_id: number | null }>(
        'SELECT source_page_id::int AS source_page_id, event_page_id::int AS event_page_id FROM timeline_entries WHERE id=$1', [first.id]);
      expect(stored).toEqual({ source_page_id: sourcePageId, event_page_id: eventPageId });
      const readback = await engine.getTimeline('people/target', { sourceId: 'default' });
      expect(readback.some((entry: { id: number }) => entry.id === first.id)).toBe(true);

      const repeat = await engine.addEventEntry({ ...params('people/target', sourcePageId, { event_page_id: eventPageId }), summary: 'First fixture event' }, context());
      expectWrite(repeat);
      expect(repeat).toMatchObject({ inserted: false, id: first.id });

      const concurrent = await Promise.all([
        engine.addEventEntry({ ...params('people/target', sourcePageId), summary: 'Concurrent fixture event' }, context()),
        engine.addEventEntry({ ...params('people/target', sourcePageId), summary: 'Concurrent fixture event' }, context()),
      ]);
      const concurrentWrites = concurrent.map(result => {
        expectWrite(result);
        return result;
      });
      expect(concurrentWrites.map(row => row.inserted).filter(Boolean)).toHaveLength(1);
      expect(concurrentWrites[0].id).toBe(concurrentWrites[1].id);
      await engine.addEventEntry({ ...params('people/target', sourcePageId), summary: 'Distinct fixture event A' }, context());
      await engine.addEventEntry({ ...params('people/target', sourcePageId), summary: 'Distinct fixture event B' }, context());
      expect(await rowCount(engine, 'people/target')).toBe(4);
    });
  });

  test('acceptance 3: missing, deleted and invalid inputs return holds without rows', async () => {
    await withMemoryFixture(async engine => {
      const sourcePageId = await makePage(engine, 'notes/valid-source');
      const eventPageId = await makePage(engine, 'events/valid-event', { type: 'event' });
      await makePage(engine, 'people/hold-target');
      const assertNoWrite = async (input: AddEventEntryParams, code: string) =>
        expectNoWrite(engine, input, 'people/hold-target', code);

      await assertNoWrite(params('people/hold-target', 2_000_000_000), 'source_missing');
      await assertNoWrite(params('people/no-such-target', sourcePageId), 'page_missing');
      await assertNoWrite({ ...params('people/hold-target', sourcePageId), date: '2026-02-30' }, 'date_invalid');
      await assertNoWrite({ ...params('people/hold-target', sourcePageId), summary: '  ' }, 'date_invalid');
      await assertNoWrite({ ...params('people/hold-target', sourcePageId), event_page_id: 2_000_000_000 }, 'event_page_missing');
      await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE id=$1', [eventPageId]);
      await assertNoWrite(params('people/hold-target', sourcePageId, { event_page_id: eventPageId }), 'event_page_missing');
      await engine.executeRaw('UPDATE pages SET deleted_at=NULL WHERE id=$1', [eventPageId]);

      await engine.executeRaw("UPDATE pages SET deleted_at=now() WHERE source_id='default' AND slug='people/hold-target'");
      await assertNoWrite(params('people/hold-target', sourcePageId), 'page_missing');
      await engine.executeRaw("UPDATE pages SET deleted_at=NULL WHERE source_id='default' AND slug='people/hold-target'");

      await engine.executeRaw('UPDATE pages SET deleted_at=now() WHERE id=$1', [sourcePageId]);
      await assertNoWrite(params('people/hold-target', sourcePageId), 'source_missing');
      expect(eventPageId).toBeGreaterThan(0);
    });
  });

  test('acceptance 4: private, owner-only, origin, folder and reader fences, plus source isolation', async () => {
    await withMemoryFixture(async engine => {
      const sourcePageId = await makePage(engine, 'notes/ordinary-source');
      const publicTarget = 'public/privacy-target';
      await makePage(engine, publicTarget);

      const refused = async (slug: string, code = 'private_source_refused', target = publicTarget, sourceId = 'default') => {
        const [sourcePage] = await engine.executeRaw<{ id: number }>(
          'SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
        if (!sourcePage) throw new Error(`fixture source page missing: ${sourceId}/${slug}`);
        await expectNoWrite(engine, params(target, Number(sourcePage.id), { source_id: sourceId }), target, code, sourceId);
      };

      await makePage(engine, 'notes/private-input', { frontmatter: { visibility: 'private' } });
      await refused('notes/private-input');
      await makePage(engine, 'notes/alias-private-input', { frontmatter: { access: 'private' } });
      await refused('notes/alias-private-input');
      await makePage(engine, 'notes/pinned-input', { frontmatter: { pinned_question: 'owner question' } });
      await refused('notes/pinned-input');

      await makePage(engine, 'notes/private-origin', { frontmatter: { visibility: 'private' } });
      await makePage(engine, 'notes/derived-private-input', { frontmatter: { visibility: 'world', derived_from: 'notes/private-origin' } });
      await refused('notes/derived-private-input');
      await makePage(engine, 'notes/readers-origin', { frontmatter: { readable_by: ['alice-example'] } });
      await makePage(engine, 'notes/origin-restricted-input', { frontmatter: { visibility: 'world', derived_from: 'notes/readers-origin' } });
      await refused('notes/origin-restricted-input');

      const ownerSourceId = 'owner-only-test';
      await makeSource(engine, ownerSourceId);
      await makePage(engine, 'public/owner-target', { sourceId: ownerSourceId });
      await makePage(engine, 'notes/owner-only-input', { sourceId: ownerSourceId });
      await engine.executeRaw("UPDATE sources SET config=COALESCE(config,'{}'::jsonb) || '{\"owner_only\":true}'::jsonb WHERE id=$1", [ownerSourceId]);
      await refused('notes/owner-only-input', 'private_source_refused', 'public/owner-target', ownerSourceId);
      await engine.executeRaw("UPDATE sources SET config=COALESCE(config,'{}'::jsonb) - 'owner_only' WHERE id=$1", [ownerSourceId]);

      await makePage(engine, 'notes/readers-alice', { frontmatter: { readable_by: ['alice-example'] } });
      await makePage(engine, 'public/readers-world-target');
      await refused('notes/readers-alice', 'private_source_refused', 'public/readers-world-target');
      await makePage(engine, 'public/readers-bob-target', { frontmatter: { readable_by: ['bob-example'] } });
      await refused('notes/readers-alice', 'private_source_refused', 'public/readers-bob-target');
      const wideReadersId = await makePage(engine, 'notes/readers-alice-bob', { frontmatter: { readable_by: ['alice-example', 'bob-example'] } });
      await makePage(engine, 'public/readers-alice-target', { frontmatter: { readable_by: ['alice-example'] } });
      const allowedReaders = await engine.addEventEntry(params('public/readers-alice-target', wideReadersId), context());
      expectWrite(allowedReaders);
      expect(allowedReaders).toHaveProperty('inserted', true);

      const malformedReaders = await makePage(engine, 'notes/readers-malformed', { frontmatter: { readable_by: [42] } });
      await expectNoWrite(engine, params(publicTarget, malformedReaders), publicTarget, 'private_source_refused');
      const nobodyReaders = await makePage(engine, 'notes/readers-nobody', { frontmatter: { readable_by: ['!nobody'] } });
      await expectNoWrite(engine, params(publicTarget, nobodyReaders), publicTarget, 'private_source_refused');

      const nullReaderColumn = await makePage(engine, 'notes/readers-null-column', { frontmatter: { readable_by: ['alice-example'] } });
      await engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER pages_access_derive_readers');
      try {
        await engine.executeRaw('UPDATE pages SET page_readers=NULL WHERE id=$1', [nullReaderColumn]);
      } finally {
        await engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER pages_access_derive_readers');
      }
      const [legacyReaders] = await engine.executeRaw<{ has_readable_by: boolean; page_readers: string[] | null }>(
        "SELECT frontmatter ? 'readable_by' AS has_readable_by, page_readers FROM pages WHERE id=$1", [nullReaderColumn]);
      expect(legacyReaders).toEqual({ has_readable_by: true, page_readers: null });
      await expectNoWrite(engine, params(publicTarget, nullReaderColumn), publicTarget, 'private_source_refused');

      const openSource = await makePage(engine, 'notes/open-for-event');
      const restrictedEvent = await makePage(engine, 'events/readers-restricted', { type: 'event', frontmatter: { readable_by: ['alice-example'] } });
      await makePage(engine, 'public/restricted-event-target');
      const restrictedEventResult = await engine.addEventEntry(
        params('public/restricted-event-target', openSource, { event_page_id: restrictedEvent }), context());
      expectHold(restrictedEventResult, 'private_source_refused');
      expect(await rowCount(engine, 'public/restricted-event-target')).toBe(0);

      await engine.executeRaw('INSERT INTO access_policy_state(source_id) VALUES (\'default\') ON CONFLICT DO NOTHING');
      await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision)
        VALUES ('default','base','notes/','{member:alice-example}',1), ('default','narrow','notes/narrow/','{member:alice-example}',1)
        ON CONFLICT (source_id,rule_id) DO NOTHING`);

      await engine.executeRaw(`INSERT INTO access_pending_coverage(source_id,prefix,reason)
        VALUES ('default','pending/','pending'), ('default','invalid/','invalid')
        ON CONFLICT (source_id,prefix,reason) DO NOTHING`);
      for (const slug of ['pending/source', 'invalid/source']) {
        const restrictedSource = await makePage(engine, slug);
        const [rules] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>(
          'SELECT folder_rule_ids FROM pages WHERE id=$1', [restrictedSource]);
        expect(rules?.folder_rule_ids).toBeNull();
        await expectNoWrite(engine, params(publicTarget, restrictedSource), publicTarget, 'private_source_refused');
      }

      const folderSource = await makePage(engine, 'notes/folder-source');
      await makePage(engine, 'public/folder-unrestricted-target');
      const folderHold = await engine.addEventEntry(params('public/folder-unrestricted-target', folderSource), context());
      expectHold(folderHold, 'private_source_refused');
      expect(await rowCount(engine, 'public/folder-unrestricted-target')).toBe(0);
      await makePage(engine, 'notes/narrow/folder-target');
      const folderSubset = await engine.addEventEntry(params('notes/narrow/folder-target', folderSource), context());
      expectWrite(folderSubset);
      expect(folderSubset).toHaveProperty('inserted', true);

      const unrestrictedEventSource = await makePage(engine, 'public/unrestricted-event-source');
      const folderRestrictedEvent = await makePage(engine, 'notes/narrow/folder-restricted-event', { type: 'event' });
      const folderRestrictedEventTarget = 'public/folder-restricted-event-target';
      await makePage(engine, folderRestrictedEventTarget);
      await expectNoWrite(engine, params(folderRestrictedEventTarget, unrestrictedEventSource, { event_page_id: folderRestrictedEvent }),
        folderRestrictedEventTarget, 'private_source_refused');

      const unionEvent = await makePage(engine, 'notes/narrow/folder-union-event', { type: 'event' });
      const unionTarget = 'notes/narrow/folder-union-target';
      await makePage(engine, unionTarget);
      const [sourceRuleRow] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>(
        'SELECT folder_rule_ids FROM pages WHERE id=$1', [folderSource]);
      const [eventRuleRow] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>(
        'SELECT folder_rule_ids FROM pages WHERE id=$1', [unionEvent]);
      const [targetRuleRow] = await engine.executeRaw<{ folder_rule_ids: string[] | null }>(
        'SELECT folder_rule_ids FROM pages WHERE source_id=$1 AND slug=$2', ['default', unionTarget]);
      expect(sourceRuleRow?.folder_rule_ids).toEqual(['default:base']);
      expect(eventRuleRow?.folder_rule_ids).toEqual(['default:base', 'default:narrow']);
      expect(targetRuleRow?.folder_rule_ids).toEqual(['default:base', 'default:narrow']);
      const unionAllowed = await engine.addEventEntry(
        { ...params(unionTarget, folderSource, { event_page_id: unionEvent }), summary: 'Folder union covered' }, context());
      expectWrite(unionAllowed);
      expect(unionAllowed.inserted).toBe(true);
      expect(await rowCount(engine, unionTarget)).toBe(1);

      const widerUnionTarget = 'notes/folder-union-wider-target';
      await makePage(engine, widerUnionTarget);
      await expectNoWrite(engine,
        { ...params(widerUnionTarget, folderSource, { event_page_id: unionEvent }), date: '2026-04-16' },
        widerUnionTarget, 'private_source_refused');

      await engine.executeRaw('SELECT gbrain_owner_only_hold()');
      const ownerOnlyOrigin = await makePage(engine, 'public/owner-only-origin');
      await engine.executeRaw("INSERT INTO owner_only_marks(row_table,row_id) VALUES ('pages',$1) ON CONFLICT DO NOTHING", [String(ownerOnlyOrigin)]);

      const markedSource = await makePage(engine, 'public/owner-only-marked-source');
      await engine.executeRaw("INSERT INTO owner_only_marks(row_table,row_id) VALUES ('pages',$1) ON CONFLICT DO NOTHING", [String(markedSource)]);
      await expectNoWrite(engine, params(publicTarget, markedSource), publicTarget, 'private_source_refused');

      const ownerEventSource = await makePage(engine, 'public/owner-only-event-source');
      const markedEvent = await makePage(engine, 'events/owner-only-marked-event', { type: 'event' });
      await engine.executeRaw("INSERT INTO owner_only_marks(row_table,row_id) VALUES ('pages',$1) ON CONFLICT DO NOTHING", [String(markedEvent)]);
      await expectNoWrite(engine, params(publicTarget, ownerEventSource, { event_page_id: markedEvent }), publicTarget, 'private_source_refused');

      const lineageSource = await makePage(engine, 'public/owner-only-lineage-source');
      await engine.executeRaw(`INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id)
        VALUES ('pages',$1,'pages',$2,'default')`, [String(lineageSource), String(ownerOnlyOrigin)]);
      const [sourceLineage] = await engine.executeRaw<{ owner_only: boolean }>(
        "SELECT gbrain_owner_only_lineage('pages',$1::bigint) AS owner_only", [lineageSource]);
      expect(sourceLineage?.owner_only).toBe(true);
      await expectNoWrite(engine, params(publicTarget, lineageSource), publicTarget, 'private_source_refused');

      const lineageEvent = await makePage(engine, 'events/owner-only-lineage-event', { type: 'event' });
      await engine.executeRaw(`INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id)
        VALUES ('pages',$1,'pages',$2,'default')`, [String(lineageEvent), String(ownerOnlyOrigin)]);
      const [eventLineage] = await engine.executeRaw<{ owner_only: boolean }>(
        "SELECT gbrain_owner_only_lineage('pages',$1::bigint) AS owner_only", [lineageEvent]);
      expect(eventLineage?.owner_only).toBe(true);
      await expectNoWrite(engine, params(publicTarget, ownerEventSource, { event_page_id: lineageEvent }), publicTarget, 'private_source_refused');

      const otherSource = 'add-event-cross-source';
      await makeSource(engine, otherSource);
      const foreignSourcePage = await makePage(engine, 'notes/foreign-source', { sourceId: otherSource });
      const foreignEventPage = await makePage(engine, 'events/foreign-event', { sourceId: otherSource, type: 'event' });
      const crossSource = await engine.addEventEntry(params(publicTarget, foreignSourcePage), context());
      expectHold(crossSource, 'cross_source_refused');
      const localSource = await makePage(engine, 'notes/local-source-for-event');
      const crossEvent = await engine.addEventEntry(params(publicTarget, localSource, { event_page_id: foreignEventPage }), context());
      expectHold(crossEvent, 'cross_source_refused');

      expect(await rowCount(engine, publicTarget)).toBe(0);
      expect(sourcePageId).toBeGreaterThan(0);
    });
  });

  test('acceptance 5: unique-event collisions and pointer mismatches return holds, not 23505', async () => {
    await withMemoryFixture(async engine => {
      const sourcePageId = await makePage(engine, 'notes/collision-source');
      const differentSourcePageId = await makePage(engine, 'notes/different-collision-source');
      const eventPageId = await makePage(engine, 'events/collision-event', { type: 'event' });
      const eventTargetId = await makePage(engine, 'people/event-collision-target');
      await makePage(engine, 'people/event-collision-other-target');
      const otherTargetId = Number((await engine.executeRaw<{ id: number }>(
        "SELECT id::int AS id FROM pages WHERE source_id='default' AND slug='people/event-collision-other-target'"))[0]!.id);
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail,source_page_id,event_page_id)
        VALUES($1,'2026-04-15','notes/collision-source','another event row','',$2,$3)`, [otherTargetId, sourcePageId, eventPageId]);
      const eventBefore = await rowCount(engine, 'people/event-collision-target');
      const eventCollision = await engine.addEventEntry({
        ...params('people/event-collision-target', sourcePageId, { event_page_id: eventPageId }), summary: 'different row request',
      }, context());
      expectHold(eventCollision, 'event_date_taken');
      expect(await rowCount(engine, 'people/event-collision-target')).toBe(eventBefore);

      const pointerTargetId = eventTargetId;
      await engine.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail,source_page_id,event_page_id)
        VALUES($1,'2026-04-16','notes/collision-source','pointer mismatch','',$2,NULL)`, [pointerTargetId, differentSourcePageId]);
      const pointerBefore = await rowCount(engine, 'people/event-collision-target');
      const pointerCollision = await engine.addEventEntry({
        ...params('people/event-collision-target', sourcePageId), date: '2026-04-16', summary: 'pointer mismatch',
      }, context());
      expectHold(pointerCollision, 'existing_row_differs');
      expect(await rowCount(engine, 'people/event-collision-target')).toBe(pointerBefore);
    });
  });

  test('acceptance 6: unmanaged writes are attributed; managed writes are engine-aware', async () => {
    await withMemoryFixture(async engine => {
      const sourcePageId = await makePage(engine, 'notes/attribution-source');
      await makePage(engine, 'people/unmanaged-attribution-target');
      await makePage(engine, 'people/managed-attribution-target');

      const unmanagedContext = context(false, 'add-event-unmanaged');
      const unmanaged = await engine.addEventEntry(params('people/unmanaged-attribution-target', sourcePageId), unmanagedContext);
      const managedContext = context(true, 'add-event-managed');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const managed = await engine.addEventEntry(params('people/managed-attribution-target', sourcePageId), managedContext);
      expectWrite(unmanaged);

      const expectAttribution = async (result: AddEventEntryWrite, ctx: AddEventEntryContext) => {
        const [row] = await engine.executeRaw<{
          request_id: string | null; principal_kind: string | null; principal_id: string | null; tier: string | null;
        }>(`SELECT write_request_id::text AS request_id, write_principal_kind AS principal_kind,
          write_principal_id AS principal_id, trust_tier AS tier FROM timeline_entries WHERE id=$1`, [result.id]);
        expect(row).toMatchObject({
          request_id: ctx.attribution.requestId,
          principal_kind: ctx.attribution.principal.kind,
          principal_id: ctx.attribution.principal.id,
          tier: 'agent_written',
        });
      };
      await expectAttribution(unmanaged, unmanagedContext);

      if (postgresUrl) {
        expectHold(managed, 'write_tool_not_enabled');
        expect(await rowCount(engine, 'people/managed-attribution-target')).toBe(0);

        const persistedManaged = await engine.addEventEntry(
          params('people/managed-attribution-target', sourcePageId), context(false, 'add-event-persisted-managed'));
        expectHold(persistedManaged, 'write_tool_not_enabled');
        expect(await rowCount(engine, 'people/managed-attribution-target')).toBe(0);
      } else {
        expectWrite(managed);
        await expectAttribution(managed, managedContext);
      }
    });
  });

  test('acceptance 7: saved engines write only through the live path; legacy timeline insert remains unchanged', async () => {
    const { addEventLive } = await import('../src/core/timeline-event-entry.ts');
    const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
    const postgres = new PostgresEngine();
    let transactions = 0;
    let queries = 0;
    (postgres as any).transaction = async () => { transactions += 1; throw new Error('transaction must not start'); };
    (postgres as any).executeRaw = async () => { queries += 1; throw new Error('query must not run'); };
    const postgresResult = await postgres.addEventEntry(params('people/not-read', 123), context(false, 'unconfigured-postgres', false));
    expectHold(postgresResult, 'write_tool_not_enabled');
    expect(transactions).toBe(0);

    const postgresLiveResult = await addEventLive(postgres, params('people/not-read', 123), context(false, 'unconfigured-postgres-live'));
    expectHold(postgresLiveResult, 'write_tool_not_enabled');
    expect(transactions).toBe(0);
    expect(queries).toBe(0);

    const { RustEngine } = await import('../src/core/rust-engine.ts');
    const rust = new RustEngine({ addon: {}, databasePath: 'unused' });
    const rustContext = context();
    await expect(addEventLive(rust, params('people/not-read', 123), { ...rustContext, live: true }))
      .rejects.toMatchObject({ code: 'engine_capability_missing' });

    const sourcePageId = await makePage(disk, 'notes/disk-source');
    await makePage(disk, 'people/disk-target');
    const diskInput = params('people/disk-target', sourcePageId);
    const diskResult = await disk.addEventEntry(diskInput, context(false, 'saved-pglite-direct', false));
    expectHold(diskResult, 'write_tool_not_enabled');
    expect(await rowCount(disk, 'people/disk-target')).toBe(0);
    const diskLiveResult = await addEventLive(disk, diskInput, context(false, 'saved-pglite-live'));
    expectWrite(diskLiveResult);
    expect(diskLiveResult).toMatchObject({ inserted: true, source_page_id: sourcePageId });
    expect(await rowCount(disk, 'people/disk-target')).toBe(1);

    if (postgresUrl) {
      const postgresSourcePageId = await makePage(engine, 'notes/postgres-live-source');
      await makePage(engine, 'people/postgres-live-target');
      const postgresInput = params('people/postgres-live-target', postgresSourcePageId);
      const directPostgresResult = await engine.addEventEntry(
        postgresInput, context(false, 'connected-postgres-direct', false));
      expectHold(directPostgresResult, 'write_tool_not_enabled');
      expect(await rowCount(engine, 'people/postgres-live-target')).toBe(0);

      const livePostgresResult = await addEventLive(engine, postgresInput, context(false, 'connected-postgres-live'));
      expectWrite(livePostgresResult);
      expect(livePostgresResult).toMatchObject({ inserted: true, source_page_id: postgresSourcePageId });
      expect(await rowCount(engine, 'people/postgres-live-target')).toBe(1);
    }

    await withMemoryFixture(async engine => {
      await makePage(engine, 'people/legacy-timeline-target');
      expect(await engine.addTimelineEntry('people/legacy-timeline-target', { date: '2026-04-15', source: 'fixture', summary: 'legacy entry' })).toBe(true);
      expect(await engine.addTimelineEntry('people/legacy-timeline-target', { date: '2026-04-15', source: 'fixture', summary: 'legacy entry' })).toBe(false);
      expect((await engine.getTimeline('people/legacy-timeline-target')).map((entry: { summary: string }) => entry.summary)).toEqual(['legacy entry']);
    });
  });
});
