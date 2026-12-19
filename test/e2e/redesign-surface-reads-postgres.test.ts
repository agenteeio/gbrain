import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SqlExecutor } from '../../src/core/engine-sql/executor.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { withWriteTrust } from '../../src/core/persistence/context.ts';
import { normalizeAlias } from '../../src/core/search/alias-normalize.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { proactiveEligibility } from '../../src/core/eligibility/registry.ts';
import { turnBrief } from '../../src/core/context/proactive-brief.ts';
import { createSqlPreviewReader } from '../../ops/redesign/preview-summary-reader.ts';
import { runSummaryPreview, type SummaryPreviewModelRequest } from '../../ops/redesign/preview-summary.ts';
import { getConn, getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';

const describeWithPostgres = hasDatabase() ? describe : describe.skip;
const SOURCE = 'default';
const noop = { info() {}, warn() {}, error() {}, debug() {} };
let engine: BrainEngine;

beforeAll(async () => {
  if (!hasDatabase()) return;
  await setupDB();
  engine = getEngine();
}, 120_000);

afterAll(async () => {
  if (!hasDatabase()) return;
  await teardownDB();
}, 60_000);

async function insertPage(input: {
  slug: string;
  title: string;
  type: string;
  frontmatter?: Record<string, unknown>;
  trust?: 'agent_written';
}): Promise<number> {
  const insert = async (target: BrainEngine) => {
    const rows = await target.executeRaw<{ id: number | string }>(`INSERT INTO pages
      (source_id, slug, type, title, compiled_truth, frontmatter)
      VALUES ($1, $2, $3, $4, $5, $6::text::jsonb) RETURNING id`,
    [SOURCE, input.slug, input.type, input.title, `${input.title}.`, JSON.stringify(input.frontmatter ?? {})]);
    return Number(rows[0]?.id);
  };
  const id = input.trust
    ? await engine.transaction(tx => withWriteTrust(tx, { tier: input.trust!, origin: null }, () => insert(tx)))
    : await insert(engine);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`postgres_page_insert_failed:${input.slug}`);
  return id;
}

async function insertFlagReceipt(table: 'pages' | 'timeline_entries', id: number): Promise<void> {
  await engine.executeRaw(`INSERT INTO write_gate_receipts
    (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families)
    VALUES ($1, $2::text, $3, $4, 'agent_written', 2, 'flag', ARRAY['standing_instruction']::text[])`,
  [table, id, SOURCE, `redesign-${table}-${id}`]);
}

async function insertTimeline(input: {
  ownerId: number;
  summary: string;
  sourcePageId?: number | null;
  trust?: 'agent_written';
  createdAt?: string;
}): Promise<number> {
  const insert = async (target: BrainEngine) => {
    const rows = await target.executeRaw<{ id: number | string }>(`INSERT INTO timeline_entries
      (page_id, date, source, summary, detail, source_page_id, created_at)
      VALUES ($1, CURRENT_DATE, 'fixture', $2, '', $3, COALESCE($4::timestamptz, CURRENT_TIMESTAMP)) RETURNING id`,
    [input.ownerId, input.summary, input.sourcePageId ?? null, input.createdAt ?? null]);
    return Number(rows[0]?.id);
  };
  const id = input.trust
    ? await engine.transaction(tx => withWriteTrust(tx, { tier: input.trust!, origin: null }, () => insert(tx)))
    : await insert(engine);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`postgres_timeline_insert_failed:${input.summary}`);
  return id;
}

function postgresPreviewExecutor(): SqlExecutor {
  const connection = getConn();
  return {
    dialect: 'postgres',
    capabilities: {
      maxBindParamsPerStatement: 65_535,
      transactionAdvisoryLocks: true,
      probesEmbeddingCast: false,
    },
    async query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      const rows = await connection.unsafe(sql, [...params] as never[]);
      return { rows: rows as unknown as R[], affectedRows: rows.count ?? rows.length };
    },
    executeRaw: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      await connection.unsafe(sql, (params ?? []) as never[]) as unknown as R[],
  } as unknown as SqlExecutor;
}

describeWithPostgres('redesign proactive read surfaces on PostgreSQL', () => {
  test('local orientation rechecks current readers and explicit owner inspection remains available', async () => {
    const ownerSlug = 'people/redesign-orientation-owner';
    const ownerId = await insertPage({ slug: ownerSlug, title: 'Orientation Owner', type: 'person' });
    const pointerId = await insertPage({
      slug: 'notes/redesign-orientation-pointer', title: 'Orientation Pointer', type: 'note',
      frontmatter: { readable_by: ['alice-example'] },
    });
    await engine.executeRaw(`UPDATE pages SET page_readers = ARRAY['member:alice-example']::text[] WHERE id = $1`, [pointerId]);
    await insertTimeline({ ownerId, summary: 'ORIENTATION_CONTROL_MARKER' });
    await insertTimeline({ ownerId, summary: 'ORIENTATION_ACCESS_CHANGE_ALLOWED_MARKER', sourcePageId: pointerId });

    const context = {
      engine, config: {}, logger: noop, dryRun: false, remote: false, sourceId: SOURCE,
      localTimelineProvenanceSourceIds: [SOURCE],
    } as unknown as OperationContext;
    const alice = { identity: ['member:alice-example'], hidePrivate: true, restricted: true, applyRemoteReadPolicy: true };
    const orient = operationsByName.volunteer_chronicle.handler;
    const before = await withCallerAccess(alice, () => orient(context, { days: 2 }));
    expect(JSON.stringify(before)).toContain('ORIENTATION_CONTROL_MARKER');
    expect(JSON.stringify(before)).toContain('ORIENTATION_ACCESS_CHANGE_ALLOWED_MARKER');

    await engine.executeRaw(`UPDATE pages
      SET frontmatter = jsonb_set(frontmatter, '{readable_by}', '["bob-example"]'::jsonb),
          page_readers = ARRAY['member:bob-example']::text[]
      WHERE id = $1`, [pointerId]);
    const after = await withCallerAccess(alice, () => orient(context, { days: 2 }));
    expect(JSON.stringify(after)).toContain('ORIENTATION_CONTROL_MARKER');
    expect(JSON.stringify(after)).not.toContain('ORIENTATION_ACCESS_CHANGE_ALLOWED_MARKER');

    const ownerInspection = await operationsByName.get_timeline.handler(context, { slug: ownerSlug });
    expect(JSON.stringify(ownerInspection)).toContain('ORIENTATION_ACCESS_CHANGE_ALLOWED_MARKER');
  }, 60_000);

  test('the proactive brief suppresses a flagged person and falls back past a flagged timeline row', async () => {
    const aliceSlug = 'people/redesign-brief-alice';
    const aliceId = await insertPage({ slug: aliceSlug, title: 'Alice Example', type: 'person' });
    await engine.setPageAliases(aliceSlug, SOURCE, [normalizeAlias('Alice Example'), normalizeAlias('alice@example.com')]);

    const flaggedSlug = 'people/redesign-brief-flagged';
    const flaggedPersonId = await insertPage({ slug: flaggedSlug, title: 'Flagged Example', type: 'person', trust: 'agent_written' });
    await engine.setPageAliases(flaggedSlug, SOURCE, [normalizeAlias('Flagged Example')]);
    await insertFlagReceipt('pages', flaggedPersonId);

    const fallbackId = await insertTimeline({
      ownerId: aliceId, summary: 'VISIBLE_BRIEF_FALLBACK', createdAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const flaggedTimelineId = await insertTimeline({
      ownerId: aliceId, summary: 'HIDDEN_FLAGGED_BRIEF_TIMELINE', trust: 'agent_written',
    });
    await insertFlagReceipt('timeline_entries', flaggedTimelineId);
    await engine.setConfig('trust.agent_activation', 'suppress');
    const eligibility = await proactiveEligibility({ engine }, 'hook.user_prompt');
    const clock = { now: Date.now(), stopAt: Date.now() + 10_000 };

    const flaggedPersonBrief = await turnBrief(engine, {
      sourceId: SOURCE, prompt: 'Draft a reply to Flagged Example', sessionId: 'redesign-flagged-person', eligibility, clock,
    });
    expect(flaggedPersonBrief).toBeNull();

    const brief = await turnBrief(engine, {
      sourceId: SOURCE, prompt: 'Draft a reply to Alice Example', sessionId: 'redesign-brief-fallback', eligibility, clock,
    });
    expect(brief?.items.map(item => item.id)).toEqual([`Et${fallbackId}`]);
    expect(brief?.text).toContain('VISIBLE_BRIEF_FALLBACK');
    expect(brief?.text).not.toContain('HIDDEN_FLAGGED_BRIEF_TIMELINE');
  }, 60_000);

  test('the SQL preview omits a suppressed owner title from model evidence', async () => {
    const slug = 'clients/redesign-flagged-preview-owner';
    const flaggedTitle = 'FLAGGED_PREVIEW_OWNER_TITLE_SENTINEL';
    const ownerId = await insertPage({ slug, title: flaggedTitle, type: 'client', trust: 'agent_written' });
    await insertFlagReceipt('pages', ownerId);
    const sourceId = await insertPage({ slug: 'notes/redesign-preview-source', title: 'Visible Source', type: 'note' });
    const factRows = await engine.executeRaw<{ id: number | string }>(`INSERT INTO facts
      (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, valid_from, source_page_id)
      VALUES ($1, $2, 'VISIBLE_PREVIEW_FACT', 'state', 'world', 'fixture', $2, CURRENT_TIMESTAMP, $3)
      RETURNING id`, [SOURCE, slug, sourceId]);
    const factId = Number(factRows[0]?.id);
    let modelInput: SummaryPreviewModelRequest | null = null;
    const output = await withCallerAccess({ restricted: false }, () => runSummaryPreview({
      slugs: [slug], asOf: new Date(Date.now() + 1_000).toISOString(),
      reader: createSqlPreviewReader(postgresPreviewExecutor(), undefined, { suppressFlagged: true }),
      model: request => {
        modelInput = request;
        return { statements: [{ text: 'Visible source remains available.', cites: [`fact:${factId}`] }], holds: [] };
      },
    }));
    expect(modelInput).not.toBeNull();
    expect(modelInput!.payload.page).toBeNull();
    expect(JSON.stringify(modelInput)).not.toContain(flaggedTitle);
    expect(output.refusals.some(row => row.code === 'page_ineligible' && row.slug === slug)).toBe(true);
  }, 60_000);
});
