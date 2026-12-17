import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PGLITE_SCHEMA_SQL } from '../src/core/pglite-schema.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { createPreviewFixtureExecutor, type SummaryPreviewFixture } from '../ops/redesign/fixture-sql-executor.ts';
import { runPreviewFixture } from '../ops/redesign/preview-summary-cli.ts';
import { createSqlPreviewReader, readEvidence } from '../ops/redesign/preview-summary-reader.ts';
import { runSummaryPreview, type SummaryPreviewModelRequest } from '../ops/redesign/preview-summary.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/redesign-summary-preview.json', import.meta.url));
const CLI_PATH = fileURLToPath(new URL('../ops/redesign/preview-summary-cli.ts', import.meta.url));
const TEMP_ROOT = mkdtempSync(join(tmpdir(), 'gbrain-redesign-summary-preview-'));
const TRANSCRIPT_PATH = join(TEMP_ROOT, 'proof', 'cli-six-inputs.txt');
let assertions = 0;
let pglite: PGlite | undefined;
let pgliteExecutor: (SqlExecutor & { captures: Array<{ sql: string; params: unknown[] }> }) | undefined;

const TEST_ONLY_COLUMN_DDL = [
  `CREATE TABLE IF NOT EXISTS facts (
    id BIGSERIAL PRIMARY KEY, source_id TEXT NOT NULL DEFAULT 'default', entity_slug TEXT, fact TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'state', source TEXT NOT NULL DEFAULT '', visibility TEXT NOT NULL DEFAULT 'world',
    notability TEXT NOT NULL DEFAULT 'low', valid_from TIMESTAMPTZ NOT NULL DEFAULT now(), valid_until TIMESTAMPTZ,
    expired_at TIMESTAMPTZ, source_markdown_slug TEXT, row_num INTEGER, trust_tier TEXT NOT NULL DEFAULT 'human_written'
  )`,
  "ALTER TABLE pages ADD COLUMN IF NOT EXISTS body_storage TEXT NOT NULL DEFAULT 'inline'",
  'ALTER TABLE pages ADD COLUMN IF NOT EXISTS page_readers TEXT[]',
  'ALTER TABLE pages ADD COLUMN IF NOT EXISTS folder_rule_ids TEXT[]',
  "ALTER TABLE pages ADD COLUMN IF NOT EXISTS trust_tier TEXT NOT NULL DEFAULT 'human_written'",
  'CREATE TABLE IF NOT EXISTS slug_rename_history (source_id TEXT, old_slug TEXT, new_slug TEXT)',
  'CREATE TABLE IF NOT EXISTS trust_proposals (target_table TEXT, target_id BIGINT, related_table TEXT, related_id BIGINT, action TEXT, before_state JSONB)',
  'CREATE OR REPLACE FUNCTION gbrain_fact_fingerprint(TEXT) RETURNS TEXT LANGUAGE SQL IMMUTABLE AS $$ SELECT md5($1) $$',
  'CREATE OR REPLACE FUNCTION gbrain_access_folder_rules(TEXT, TEXT) RETURNS TEXT[] LANGUAGE SQL IMMUTABLE AS $$ SELECT ARRAY[]::TEXT[] $$',
  'CREATE OR REPLACE FUNCTION gbrain_access_pending_covers(TEXT, TEXT) RETURNS BOOLEAN LANGUAGE SQL IMMUTABLE AS $$ SELECT FALSE $$',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS source_page_id INTEGER',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS caused_by_event INTEGER',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS caused_by_task_id INTEGER',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS event_type TEXT',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS superseded_by BIGINT',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS attributed_to TEXT',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS claim_metric TEXT',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS claim_value DOUBLE PRECISION',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS claim_unit TEXT',
  'ALTER TABLE facts ADD COLUMN IF NOT EXISTS claim_period TEXT',
  'ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS event_page_id INTEGER',
  'ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS source_page_id INTEGER',
  'ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS caused_by_event INTEGER',
  "ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS trust_tier TEXT NOT NULL DEFAULT 'human_written'",
];

beforeAll(async () => {
  pglite = new PGlite({ extensions: { vector, pg_trgm } });
  await pglite.exec(PGLITE_SCHEMA_SQL);
  for (const ddl of TEST_ONLY_COLUMN_DDL) await pglite.exec(ddl);
  pgliteExecutor = createPgliteSqlExecutor(pglite);
}, 120_000);

function check(value: unknown, message: string): asserts value {
  assertions++;
  expect(value, message).toBeTruthy();
}

function equal<T>(actual: T, expected: T, message: string): void {
  assertions++;
  expect(actual, message).toEqual(expected);
}

async function fixture(): Promise<SummaryPreviewFixture> {
  return JSON.parse(await readFile(FIXTURE_PATH, 'utf8')) as SummaryPreviewFixture;
}

function createPgliteSqlExecutor(database: PGlite): SqlExecutor & { captures: Array<{ sql: string; params: unknown[] }> } {
  const captures: Array<{ sql: string; params: unknown[] }> = [];
  return {
    captures,
    dialect: 'pglite',
    capabilities: {
      maxBindParamsPerStatement: 30_000,
      transactionAdvisoryLocks: false,
      probesEmbeddingCast: false,
    },
    async query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      captures.push({ sql, params: structuredClone([...params]) });
      const rows = (await database.query<R>(sql, [...params])).rows;
      return { rows, affectedRows: rows.length };
    },
    executeRaw: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => (await database.query<R>(sql, params)).rows,
  } as unknown as SqlExecutor & { captures: Array<{ sql: string; params: unknown[] }> };
}

function dbExecutor(): SqlExecutor {
  if (!pgliteExecutor) throw new Error('pglite_test_executor_not_ready');
  return pgliteExecutor;
}

async function insertDbPage(input: {
  slug: string;
  type?: string;
  title?: string;
  body?: string;
  visibility?: 'world' | 'private';
  sourceId?: string;
}): Promise<number> {
  if (!pglite) throw new Error('pglite_test_engine_not_ready');
  const rows = (await pglite.query<{ id: number | string }>(`INSERT INTO pages
    (source_id, slug, type, title, compiled_truth, frontmatter, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, '2025-01-01T00:00:00Z', '2025-01-01T00:00:00Z')
    RETURNING id`, [input.sourceId ?? 'default', input.slug, input.type ?? 'note', input.title ?? input.slug, input.body ?? '',
    JSON.stringify({ visibility: input.visibility ?? 'world' })])).rows;
  const id = Number(rows[0]?.id);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`pglite_page_insert_failed:${input.slug}`);
  return id;
}

async function insertDbFact(input: {
  entitySlug: string;
  fact: string;
  sourceMarkdownSlug: string;
  sourcePageId: number | null;
  visibility?: 'world' | 'private';
  rowNum?: number | null;
  supersededBy?: number | null;
  causedByEvent?: number | null;
}): Promise<number> {
  if (!pglite) throw new Error('pglite_test_engine_not_ready');
  const rows = (await pglite.query<{ id: number | string }>(`INSERT INTO facts
    (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source,
      source_markdown_slug, row_num, source_page_id, caused_by_event, superseded_by)
    VALUES ('default', $1, $2, 'state', $3, 'low', '2025-01-01T00:00:00Z', 'fixture',
      $4, $5, $6, $7, $8)
    RETURNING id`, [input.entitySlug, input.fact, input.visibility ?? 'world', input.sourceMarkdownSlug,
    input.rowNum ?? null, input.sourcePageId, input.causedByEvent ?? null, input.supersededBy ?? null])).rows;
  const id = Number(rows[0]?.id);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`pglite_fact_insert_failed:${input.fact}`);
  return id;
}

async function insertDbTimeline(input: {
  pageId: number;
  eventPageId: number | null;
  sourcePageId?: number | null;
  causedByEvent?: number | null;
  date?: string;
  summary: string;
}): Promise<number> {
  if (!pglite) throw new Error('pglite_test_engine_not_ready');
  const rows = (await pglite.query<{ id: number | string }>(`INSERT INTO timeline_entries
    (page_id, date, source, summary, detail, event_page_id, source_page_id, caused_by_event)
    VALUES ($1, $2::date, 'fixture', $3, '', $4, $5, $6)
    RETURNING id`, [input.pageId, input.date ?? '2025-02-01', input.summary, input.eventPageId,
    input.sourcePageId ?? null, input.causedByEvent ?? null])).rows;
  const id = Number(rows[0]?.id);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('pglite_timeline_insert_failed');
  return id;
}

async function withExecutor<T>(input: SummaryPreviewFixture, callback: (executor: Awaited<ReturnType<typeof createPreviewFixtureExecutor>>['executor']) => Promise<T>): Promise<T> {
  const database = await createPreviewFixtureExecutor(input);
  try { return await callback(database.executor); }
  finally { await database.close(); }
}

function fact(input: SummaryPreviewFixture, id: number): Record<string, unknown> {
  const row = input.facts.find(candidate => candidate.id === id);
  if (!row) throw new Error(`missing_fixture_fact:${id}`);
  return row;
}

describe('read-only summary preview v4', () => {
  test('private source and timeline event pages never reach baseline, model input, or linked evidence in PGLite', async () => {
    const slug = 'clients/pilot-privacy';
    const privateFactText = 'PRIVATE_SOURCE_FACT_SENTINEL_DO_NOT_LEAK';
    const hiddenProvenanceText = 'PRIVATE_PROVENANCE_FACT_SENTINEL_DO_NOT_LEAK';
    const privateEventText = 'PRIVATE_TIMELINE_EVENT_SENTINEL_DO_NOT_LEAK';
    const privateEventBody = 'PRIVATE_TIMELINE_PAGE_SENTINEL_DO_NOT_LEAK';
    const body = `Visible summary.\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 4 | ${privateFactText} | state | 1 | world | low | 2025-01-01 | | fixture | |\n<!--- gbrain:facts:end -->`;
    const pageId = await insertDbPage({ slug, type: 'client', title: 'Pilot Privacy', body });
    const privateSourcePageId = await insertDbPage({ slug: 'notes/pilot-private-source', title: 'Private source', visibility: 'private' });
    const privateEventPageId = await insertDbPage({ slug: 'events/pilot-private-event', type: 'event', title: 'Private event', body: privateEventBody, visibility: 'private' });
    const visibleSourcePageId = await insertDbPage({ slug: 'notes/pilot-visible-source', title: 'Visible source' });

    await insertDbFact({ entitySlug: slug, fact: privateFactText, sourceMarkdownSlug: slug, sourcePageId: null,
      visibility: 'private', rowNum: 4 });
    const directPrivate = await insertDbFact({ entitySlug: slug, fact: hiddenProvenanceText,
      sourceMarkdownSlug: 'notes/pilot-private-source', sourcePageId: privateSourcePageId });
    const directVisible = await insertDbFact({ entitySlug: slug, fact: 'VISIBLE_SOURCE_FACT',
      sourceMarkdownSlug: slug, sourcePageId: visibleSourcePageId });
    const timelineId = await insertDbTimeline({ pageId, eventPageId: privateEventPageId, summary: privateEventText });
    await insertDbFact({ entitySlug: slug, fact: 'PRIVATE_CAUSE_FACT_SENTINEL_DO_NOT_LEAK',
      sourceMarkdownSlug: slug, sourcePageId: visibleSourcePageId, causedByEvent: timelineId });

    let modelInput: SummaryPreviewModelRequest | null = null;
    const output = await withCallerAccess({ restricted: false }, () => runSummaryPreview({
      slugs: [slug], asOf: '2026-03-01T00:00:00Z', reader: createSqlPreviewReader(dbExecutor()),
      model: request => {
        modelInput = request;
        return { statements: [{ text: 'Visible source is available.', cites: [`fact:${directVisible}`] }], holds: [] };
      },
    }));
    const baseline = output.results[0]?.original?.summary ?? '';
    const resultText = JSON.stringify(output.results[0]);
    const modelText = JSON.stringify(modelInput);
    check(!baseline.includes(privateFactText), 'held private row is omitted from sanitized baseline body');
    check(!modelText.includes(hiddenProvenanceText), 'private provenance fact is excluded by the fact privacy predicate');
    check(!modelText.includes(privateEventText) && !modelText.includes(privateEventBody), 'private timeline page and event are excluded from model input');
    check(!resultText.includes(privateEventText) && !resultText.includes(privateEventBody), 'private timeline page and event are excluded from baseline result');
    check(!modelText.includes('PRIVATE_CAUSE_FACT_SENTINEL_DO_NOT_LEAK'), 'a cause owned by a private event page is not admitted');
    check(!modelInput!.payload.linked.some(row => row.id === privateEventPageId), 'private event page is absent from linked evidence');
    check(modelInput!.payload.linked.some(row => row.id === visibleSourcePageId && row.kind === 'source_page'), 'visible direct source page is loaded as linked evidence');
    check(!modelInput!.payload.facts.some(row => row.id === directPrivate), 'private source pointer fact is not sent to the model');
  });

  test('holds missing and private direct source pages and admits visible direct source pages in PGLite', async () => {
    const slug = 'clients/pilot-source-page';
    const pageId = await insertDbPage({ slug, type: 'client', title: 'Pilot Source Page' });
    const visibleSourceId = await insertDbPage({ slug: 'notes/pilot-source-visible', title: 'Visible source' });
    const privateSourceId = await insertDbPage({ slug: 'notes/pilot-source-private', title: 'Private source', visibility: 'private' });
    const visibleFactId = await insertDbFact({ entitySlug: slug, fact: 'VISIBLE_DIRECT_SOURCE', sourceMarkdownSlug: slug,
      sourcePageId: visibleSourceId });
    const missingFactId = await insertDbFact({ entitySlug: slug, fact: 'MISSING_DIRECT_SOURCE', sourceMarkdownSlug: slug,
      sourcePageId: 900000001 });
    const privateFactId = await insertDbFact({ entitySlug: slug, fact: 'PRIVATE_DIRECT_SOURCE', sourceMarkdownSlug: slug,
      sourcePageId: privateSourceId });
    const read = await withCallerAccess({ restricted: false }, () => readEvidence(dbExecutor(), slug, '2026-03-01T00:00:00Z'));
    equal(read.evidence.facts.map(row => row.id), [visibleFactId], 'only a fact with a visible source page enters evidence');
    check(read.evidence.linked.some(row => row.id === visibleSourceId && row.kind === 'source_page'), 'visible source page is linked');
    check(read.refusals.some(row => row.code === 'cause_unresolved' && row.item_id === missingFactId), 'missing source page is a typed unresolved-cause hold');
    check(read.refusals.some(row => row.code === 'cause_unresolved' && row.item_id === privateFactId), 'private source page is a typed unresolved-cause hold');
    check(!read.evidence.linked.some(row => row.id === privateSourceId), 'private source page is never loaded as linked evidence');
    equal(pageId > 0, true, 'PGLite page setup returned a valid owner ID');
  });

  test('filters every timeline page pointer and proactive eligibility in real preview SQL', async () => {
    if (!pglite) throw new Error('pglite_test_engine_not_ready');
    const slug = 'clients/pilot-event-pointers';
    const ownerId = await insertDbPage({ slug, type: 'client', title: 'Pilot Event Pointers' });
    const visiblePointer = await insertDbPage({ slug: 'notes/pilot-visible-pointer', title: 'Visible pointer' });
    await pglite.query(`INSERT INTO sources (id, name, archived) VALUES ('preview-foreign', 'preview-foreign', false),
      ('preview-archived', 'preview-archived', true) ON CONFLICT (id) DO UPDATE SET archived = EXCLUDED.archived`);
    const foreignSource = await insertDbPage({ slug: 'notes/pilot-foreign-source', sourceId: 'preview-foreign' });
    const foreignCause = await insertDbPage({ slug: 'notes/pilot-foreign-cause', sourceId: 'preview-foreign' });
    const foreignEvent = await insertDbPage({ slug: 'events/pilot-foreign-event', type: 'event', sourceId: 'preview-foreign' });
    const foreignMixed = await insertDbPage({ slug: 'events/pilot-foreign-mixed', type: 'event', sourceId: 'preview-foreign' });
    const archivedEvent = await insertDbPage({ slug: 'events/pilot-archived-event', type: 'event', sourceId: 'preview-archived' });
    const deletedPointer = await insertDbPage({ slug: 'notes/pilot-deleted-pointer' });
    const privateEvent = await insertDbPage({ slug: 'events/pilot-pointer-private-event', type: 'event', visibility: 'private' });
    const flaggedPointer = await insertDbPage({ slug: 'notes/pilot-flagged-pointer' });

    await insertDbTimeline({ pageId: ownerId, eventPageId: null, summary: 'VISIBLE_NULL_TIMELINE_POINTERS' });
    await insertDbTimeline({ pageId: ownerId, eventPageId: null, sourcePageId: visiblePointer, summary: 'VISIBLE_SAME_SOURCE_TIMELINE_POINTER' });
    await insertDbTimeline({ pageId: ownerId, eventPageId: null, sourcePageId: foreignSource, summary: 'HIDDEN_SOURCE_POINTER_SENTINEL', date: '2025-02-02' });
    const hiddenCauseEvent = await insertDbTimeline({ pageId: ownerId, eventPageId: null, causedByEvent: foreignCause, summary: 'HIDDEN_CAUSE_PAGE_POINTER_SENTINEL', date: '2025-02-03' });
    await insertDbTimeline({ pageId: ownerId, eventPageId: foreignEvent, summary: 'HIDDEN_EVENT_PAGE_POINTER_SENTINEL', date: '2025-02-04' });
    await insertDbTimeline({ pageId: ownerId, eventPageId: foreignMixed, sourcePageId: visiblePointer, summary: 'HIDDEN_MIXED_POINTER_SENTINEL', date: '2025-02-05' });
    await insertDbTimeline({ pageId: ownerId, eventPageId: null, sourcePageId: 2_000_000_001, summary: 'HIDDEN_MISSING_POINTER_SENTINEL', date: '2025-02-06' });
    await insertDbTimeline({ pageId: ownerId, eventPageId: null, sourcePageId: deletedPointer, summary: 'HIDDEN_DELETED_POINTER_SENTINEL', date: '2025-02-07' });
    await insertDbTimeline({ pageId: ownerId, eventPageId: archivedEvent, summary: 'HIDDEN_ARCHIVED_POINTER_SENTINEL', date: '2025-02-08' });
    await insertDbTimeline({ pageId: ownerId, eventPageId: privateEvent, summary: 'HIDDEN_PRIVATE_POINTER_SENTINEL', date: '2025-02-09' });
    const flaggedEvent = await insertDbTimeline({ pageId: ownerId, eventPageId: null, summary: 'HIDDEN_FLAGGED_PROJECTION_SENTINEL', date: '2025-02-10' });
    const flaggedPageEvent = await insertDbTimeline({ pageId: ownerId, eventPageId: flaggedPointer, summary: 'HIDDEN_FLAGGED_PAGE_POINTER_SENTINEL', date: '2025-02-11' });
    await pglite.query('UPDATE pages SET deleted_at = now() WHERE id = $1', [deletedPointer]);
    await pglite.query(`UPDATE timeline_entries SET trust_tier = 'agent_written' WHERE id = $1`, [flaggedEvent]);
    await pglite.query(`UPDATE pages SET trust_tier = 'agent_written' WHERE id = $1`, [flaggedPointer]);
    await pglite.query(`INSERT INTO write_gate_receipts
      (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families)
      VALUES ('timeline_entries', $1::text, 'default', 'preview-flag-hash', 'agent_written', 2, 'flag', ARRAY['standing_instruction']::text[]),
        ('pages', $2::text, 'default', 'preview-page-flag-hash', 'agent_written', 2, 'flag', ARRAY['credential']::text[])`, [flaggedEvent, flaggedPointer]);
    await pglite.query(`INSERT INTO config (key, value) VALUES ('trust.agent_activation', 'suppress')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);

    const blockedCauseFact = await insertDbFact({ entitySlug: slug, fact: 'FACT_WITH_HIDDEN_TIMELINE_CAUSE_SENTINEL',
      sourceMarkdownSlug: slug, sourcePageId: visiblePointer, causedByEvent: hiddenCauseEvent });
    const read = await withCallerAccess({ restricted: false }, () => readEvidence(dbExecutor(), slug, '2026-03-01T00:00:00Z'));
    const summaries = read.evidence.events.map(row => row.summary);
    equal(summaries, ['VISIBLE_NULL_TIMELINE_POINTERS', 'VISIBLE_SAME_SOURCE_TIMELINE_POINTER'], 'only null or same-source readable pointers enter preview evidence');
    const serialized = JSON.stringify(read);
    for (const sentinel of ['HIDDEN_SOURCE_POINTER_SENTINEL', 'HIDDEN_CAUSE_PAGE_POINTER_SENTINEL',
      'HIDDEN_EVENT_PAGE_POINTER_SENTINEL', 'HIDDEN_MIXED_POINTER_SENTINEL', 'HIDDEN_MISSING_POINTER_SENTINEL',
      'HIDDEN_DELETED_POINTER_SENTINEL', 'HIDDEN_ARCHIVED_POINTER_SENTINEL', 'HIDDEN_PRIVATE_POINTER_SENTINEL',
      'HIDDEN_FLAGGED_PROJECTION_SENTINEL', 'HIDDEN_FLAGGED_PAGE_POINTER_SENTINEL']) {
      check(!serialized.includes(sentinel), `${sentinel} is withheld before display`);
    }
    check(!read.evidence.facts.some(row => row.id === blockedCauseFact), 'a fact with an inaccessible timeline cause is withheld');
    check(read.refusals.some(row => row.code === 'cause_unresolved' && row.item_id === blockedCauseFact),
      'cause lookup refuses the fact without revealing the inaccessible page pointer');
  });

  test('does not admit a superseded fact when no end timestamp was stored in PGLite', async () => {
    const slug = 'clients/pilot-supersession';
    const pageId = await insertDbPage({ slug, type: 'client', title: 'Pilot Supersession' });
    const sourcePageId = await insertDbPage({ slug: 'notes/pilot-supersession-source', title: 'Source' });
    const successorId = await insertDbFact({ entitySlug: slug, fact: 'CURRENT_SUCCESSOR', sourceMarkdownSlug: slug,
      sourcePageId });
    const supersededId = await insertDbFact({ entitySlug: slug, fact: 'SUPERSEDED_WITHOUT_END_DATE', sourceMarkdownSlug: slug,
      sourcePageId: pageId, supersededBy: successorId });
    const read = await withCallerAccess({ restricted: false }, () => readEvidence(dbExecutor(), slug, '2026-03-01T00:00:00Z'));
    check(read.evidence.facts.some(row => row.id === successorId), 'active successor remains eligible');
    check(!read.evidence.facts.some(row => row.id === supersededId), 'superseded fact without end timestamps is excluded');
  });

  test('reports schema probe database errors as a typed reader_error hold', async () => {
    const input = await fixture();
    const broken = { query: async () => { throw new Error('schema_probe_failed'); } } as unknown as SqlExecutor;
    const read = await readEvidence(broken, 'clients/pilot-a', input.asOf);
    equal(read.refusals.length, 1, 'schema probe error produces one refusal');
    equal(read.refusals[0]?.code, 'reader_error', 'database error is not mislabeled as missing capability');
    equal(read.refusals[0]?.kind, 'reader_error', 'reader error is typed');
  });

  test('resolves a fact cause by exact event ID and owning page in one batch read', async () => {
    const input = await fixture();
    fact(input, 7).claim_value = '42.75';
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      const cause = read.evidence.facts.find(row => row.id === 7);
      equal(cause?.caused_by_event, 7, 'fact pointer is projected');
      equal(cause?.source_page_id, 3001, 'direct source pointer is projected');
      equal(cause?.claim_value, 42.75, 'string-coerced double precision claim values remain numeric');
      check(read.evidence.citations.some(row => row.id === 'event:7'), 'cause has a typed event citation');
      const causeReads = executor.captures.filter(row => row.sql.includes('/* preview:causes */'));
      equal(causeReads.length, 1, 'all cause IDs use one extra read for the page');
      check(causeReads[0]!.sql.includes('te.id = ANY($1::int[])') && causeReads[0]!.sql.includes('te.page_id = $2'), 'cause SQL uses exact IDs and the owner page');
      equal(causeReads[0]!.params[1], 1000, 'cause lookup binds the page resolved by exact slug and source');
    });
  });

  test('resolves a cause outside the display window by timeline ID', async () => {
    const input = await fixture();
    fact(input, 7).caused_by_event = 7;
    for (let id = 4000; id < 4021; id++) {
      input.events.push({
        id, page_id: 1000, date: '2026-02-27', source: 'fixture',
        summary: `RECENT_DISPLAY_EVENT_${id}`, detail: '',
        source_page_id: null, caused_by_event: null, event_page_id: null,
      });
    }
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      check(!read.evidence.events.some(row => row.id === 7), 'the old cause is outside the capped display timeline');
      check(read.evidence.cause_events.some(row => row.id === 7), 'the fact cause query still resolves its exact timeline row');
      check(read.evidence.citations.some(row => row.id === 'event:7'), 'cause citations keep the timeline ID namespace');
    });
  });

  test('holds a fact whose cause ID is missing or belongs to another page', async () => {
    const input = await fixture();
    fact(input, 7).caused_by_event = 31;
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      check(!read.evidence.facts.some(row => row.id === 7), 'unresolved fact never enters admitted evidence');
      check(read.refusals.some(row => row.code === 'cause_unresolved' && row.kind === 'cause_unresolved' && row.item_id === 7), 'unresolved cause is a typed hold');
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: () => input.model_outputs['clients/pilot-a'],
      });
      check(output.results[0]?.holds.some(row => row.kind === 'cause_unresolved' && row.reason === 'cause_unresolved'), 'typed cause hold reaches the result');
      check(output.results[0]?.holds.some(row => row.reason === 'unknown_citation'), 'the model cannot cite the withheld fact');
    });
  });

  test('reads 250 open facts in three producer-sized pages and records page counts', async () => {
    const input = await fixture();
    input.facts = input.facts.filter(row => row.entity_slug !== 'clients/pilot-a');
    for (let id = 8000; id < 8250; id++) {
      input.facts.push({
        id, source_id: 'default', entity_slug: 'clients/pilot-a', fact: `Synthetic open fact ${id}`,
        kind: 'state', visibility: 'world', source: 'fixture', valid_from: '2025-10-01T00:00:00Z',
        valid_until: null, expired_at: null, superseded_by: null, source_page_id: 3001,
        caused_by_event: 7, attributed_to: null,
      });
    }
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      equal(read.evidence.facts.length, 250, 'all open facts are admitted');
      equal(read.evidence.fact_read.rows_seen, 250, 'seen count includes every row');
      equal(read.evidence.fact_read.page_sizes, [100, 100, 50], 'producer cap controls page size and termination');
      check(read.evidence.facts.some(row => row.id === 8000), 'oldest ID from the third page is retained');
      equal(executor.captures.filter(row => row.sql.includes('/* preview:facts */')).length, 3, 'three producer-sized fact reads were issued');
    });
  });

  test('confirms exactly 2,000 facts are complete at the page cap', async () => {
    const input = await fixture();
    input.facts = input.facts.filter(row => row.entity_slug !== 'clients/pilot-a');
    for (let id = 10000; id < 12000; id++) {
      input.facts.push({ id, source_id: 'default', entity_slug: 'clients/pilot-a', fact: `Synthetic open fact ${id}`,
        kind: 'state', visibility: 'world', source: 'fixture', valid_from: '2025-01-01T00:00:00Z',
        valid_until: null, expired_at: null, superseded_by: null, source_page_id: 3001, caused_by_event: 7 });
    }
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      equal(read.evidence.fact_read.rows_seen, 2000, 'all 2,000 eligible facts were read');
      equal(read.evidence.fact_read.page_sizes.length, 20, 'exact boundary uses twenty producer-sized pages');
      check(!read.refusals.some(row => row.code === 'fact_page_cap'), 'no cap hold when the probe finds no 2,001st fact');
    });
  });

  test('holds the whole input at the 20-page safety cap instead of summarizing a partial read', async () => {
    const input = await fixture();
    input.facts = input.facts.filter(row => row.entity_slug !== 'clients/pilot-a');
    for (let id = 9000; id < 11001; id++) {
      input.facts.push({ id, source_id: 'default', entity_slug: 'clients/pilot-a', fact: `Open fact ${id}`,
        kind: 'state', visibility: 'world', source: 'fixture', valid_from: '2025-01-01T00:00:00Z',
        valid_until: null, expired_at: null, superseded_by: null, source_page_id: 3001, caused_by_event: 7 });
    }
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      check(read.refusals.some(row => row.code === 'fact_page_cap'), 'page cap produces a typed hold');
      equal(read.evidence.fact_read.page_sizes.length, 20, 'reader stops at twenty pages');
      equal(read.evidence.fact_read.rows_seen, 2000, 'reader reports the 2,000 rows admitted before the hold');
      const output = await runSummaryPreview({ slugs: ['clients/pilot-a'], asOf: input.asOf,
        reader: createSqlPreviewReader(executor), model: () => input.model_outputs['clients/pilot-a'] });
      equal(output.results[0]?.status, 'held', 'partial facts never reach the model');
    });
  });

  test('filters protected body text from baseline and model payload, with injectable filters', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      let modelInput: SummaryPreviewModelRequest | null = null;
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-a'], asOf: input.asOf,
        reader: createSqlPreviewReader(executor),
        model: request => { modelInput = request; return input.model_outputs['clients/pilot-a']; },
      });
      check(!output.results[0]!.original!.summary.includes('PRIVATE_FACT_SENTINEL_DO_NOT_LEAK'), 'baseline excludes private fact text');
      check(!output.results[0]!.original!.summary.includes('TAKES_SENTINEL_DO_NOT_LEAK'), 'baseline excludes takes text');
      const capturedModelInput = JSON.stringify(modelInput);
      check(!capturedModelInput.includes('PRIVATE_FACT_SENTINEL_DO_NOT_LEAK'), 'private fact text never reaches model input');
      check(!capturedModelInput.includes('TAKES_SENTINEL_DO_NOT_LEAK'), 'takes text never reaches model input');
      check(!modelInput!.payload.facts.some(row => row.id === 700), 'private fact row is excluded by SQL and code');
      const factSql = executor.captures.find(row => row.sql.includes('/* preview:facts */'))?.sql ?? '';
      check(factSql.includes("visibility = 'world'"), 'fact SQL excludes non-public visibility before rows reach the reader');
      const bodySql = executor.captures.find(row => row.sql.includes('/* preview:page-body */'))?.sql ?? '';
      check(bodySql.includes("p.body_storage <> 'segmented'"), 'body eligibility excludes segmented storage');
      const linkedSql = executor.captures.find(row => row.sql.includes('/* preview:linked-pages */'))?.sql ?? '';
      check(linkedSql.includes("p.body_storage <> 'segmented'"), 'linked-page reads exclude segmented storage');

      let visibilityCalls = 0;
      let takesCalls = 0;
      await readEvidence(executor, 'clients/pilot-a', input.asOf, {
          visibilityFilter: body => { visibilityCalls++; return body; },
          takesFenceStripper: body => { takesCalls++; return body; },
      });
      check(visibilityCalls > 0 && takesCalls > 0, 'body filters are injected and used by the reader');
    });
  });

  test('suppressed owner titles stay out of SQL and fixture model evidence', async () => {
    const sqlSlug = 'clients/pilot-flagged-owner';
    const flaggedTitle = 'FLAGGED_OWNER_TITLE_SENTINEL';
    const ownerId = await insertDbPage({ slug: sqlSlug, type: 'client', title: flaggedTitle, body: 'Owner baseline.' });
    const sourceId = await insertDbPage({ slug: 'notes/pilot-flagged-owner-source', title: 'Visible source' });
    const factId = await insertDbFact({ entitySlug: sqlSlug, fact: 'VISIBLE_FACT_FOR_FLAGGED_OWNER',
      sourceMarkdownSlug: sqlSlug, sourcePageId: sourceId });
    await pglite!.query(`UPDATE pages SET trust_tier = 'agent_written' WHERE id = $1`, [ownerId]);
    await pglite!.query(`INSERT INTO write_gate_receipts
      (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families)
      VALUES ('pages', $1::text, 'default', 'flagged-owner-hash', 'agent_written', 2, 'flag', ARRAY['standing_instruction']::text[])`, [ownerId]);

    pgliteExecutor!.captures.length = 0;
    const sqlModelInputs: SummaryPreviewModelRequest[] = [];
    const sqlOutput = await withCallerAccess({ restricted: false }, () => runSummaryPreview({
      slugs: [sqlSlug], asOf: '2026-03-01T00:00:00Z',
      reader: createSqlPreviewReader(dbExecutor(), undefined, { suppressFlagged: true }),
      model: request => {
        sqlModelInputs.push(request);
        return { statements: [{ text: 'A visible fact remains.', cites: [`fact:${factId}`] }], holds: [] };
      },
    }));
    const sqlModelInput = sqlModelInputs[0];
    check(sqlModelInput !== undefined, 'visible independent evidence still reaches the SQL preview model');
    equal(sqlModelInput!.payload.page, null, 'the SQL reader withholds the flagged owner page identity');
    check(!JSON.stringify(sqlModelInput).includes(flaggedTitle), 'the SQL model payload omits a suppressed owner title');
    check(sqlOutput.refusals.some(row => row.code === 'page_ineligible' && row.slug === sqlSlug),
      'SQL preview identifies proactive page suppression separately from a cutoff failure');
    const bodySql = pgliteExecutor!.captures.find(row => row.sql.includes('/* preview:page-body */'))?.sql ?? '';
    check(bodySql.includes("target_table = 'pages'"), 'SQL page-body eligibility includes proactive page suppression');

    const input = await fixture();
    const fixtureOwner = input.pages.find(row => row.slug === 'clients/pilot-a' && row.source_id === 'default');
    if (!fixtureOwner) throw new Error('pilot_a_fixture_page_missing');
    fixtureOwner.title = flaggedTitle;
    fixtureOwner.trust_tier = 'agent_written';
    input.config = { ...input.config, 'trust.agent_activation': 'suppress' };
    input.write_gate_receipts = [...(input.write_gate_receipts ?? []), {
      target_table: 'pages', target_id: String(fixtureOwner.id), verdict: 'flag', reason_families: ['standing_instruction'],
    }];
    const independentFact = input.facts.find(row => row.id === 7 && row.entity_slug === 'clients/pilot-a');
    if (!independentFact) throw new Error('pilot_a_independent_fact_fixture_missing');
    const independentFactId = 9001;
    input.facts.push({ ...independentFact, id: independentFactId, fact: 'VISIBLE_INDEPENDENT_FACT',
      source_page_id: 3001, caused_by_event: null, source_markdown_slug: 'clients/pilot-a' });
    const fixtureModelInputs: SummaryPreviewModelRequest[] = [];
    const fixtureOutput = await withExecutor(input, executor => runSummaryPreview({
      slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
      model: request => {
        fixtureModelInputs.push(request);
        return { statements: [{ text: 'Independent evidence remains visible.', cites: [`fact:${independentFactId}`] }], holds: [] };
      },
    }));
    const fixtureModelInput = fixtureModelInputs[0];
    check(fixtureModelInput !== undefined,
      `visible independent evidence still reaches the fixture preview model; refusals=${JSON.stringify(fixtureOutput.refusals)}; result=${JSON.stringify(fixtureOutput.results[0])}`);
    equal(fixtureModelInput!.payload.page, null, 'fixture mode withholds the flagged owner page identity');
    check(fixtureModelInput!.payload.facts.some(row => row.id === independentFactId), 'fixture model receives independent eligible evidence');
    check(!JSON.stringify(fixtureModelInput).includes(flaggedTitle), 'fixture model payload omits a suppressed owner title');
    check(fixtureOutput.refusals.some(row => row.code === 'page_ineligible' && row.slug === 'clients/pilot-a'),
      'fixture mode reports proactive suppression separately from a cutoff failure');
  });

  test('returns one typed capability hold for an executor missing pilot pointer columns', async () => {
    const input = await fixture();
    input.missing_columns = ['facts.caused_by_event'];
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      equal(read.refusals.length, 1, 'missing schema produces one refusal for the input');
      equal(read.refusals[0]?.code, 'capability_missing', 'missing pointer is a typed capability hold');
      const output = await runSummaryPreview({ slugs: ['clients/pilot-a'], asOf: input.asOf,
        reader: createSqlPreviewReader(executor), model: () => { throw new Error('model_must_not_run'); } });
      equal(output.results[0]?.status, 'held', 'capability refusal holds the result without calling the model');
    });
  });

  test('normalizes offset-equivalent cutoffs and binds the same UTC instant in SQL', async () => {
    const input = await fixture();
    const offset = '2026-02-28T22:00:00-02:00';
    const utc = '2026-03-01T00:00:00Z';
    const utcInstant = '2026-03-01T00:00:00.000Z';
    const left = await withExecutor(input, executor => readEvidence(executor, 'clients/pilot-f', offset));
    const right = await withExecutor(input, executor => readEvidence(executor, 'clients/pilot-f', utc));
    equal(left.evidence, right.evidence, 'equivalent UTC instants produce identical evidence');
    await withExecutor(input, async executor => {
      await readEvidence(executor, 'clients/pilot-f', offset);
      const timedReads = executor.captures.filter(row => row.sql.includes('/* preview:page-body */')
        || row.sql.includes('/* preview:facts */') || row.sql.includes('/* preview:linked-pages */'));
      check(timedReads.some(row => row.params.some(value => value instanceof Date && value.toISOString() === utcInstant)), 'SQL binds one normalized UTC instant');
      check(timedReads.every(row => row.params.every(value => valueIsUtc(value, utcInstant))), 'all instant bindings agree');
    });
  });

  test('preserves typed citations and the six-input --fixture CLI transcript', async () => {
    const fixtureData = await fixture();
    const replay = await runPreviewFixture(FIXTURE_PATH, TRANSCRIPT_PATH);
    equal(replay.report.results.length, 6, 'fixture pipeline returns one result per input');
    equal(replay.report.counts.input, 6, 'fixture reports six inputs');
    equal(replay.report.counts.input, replay.report.counts.drafted + replay.report.counts.drafted_with_holds + replay.report.counts.held, 'page states reconcile');
    check(replay.report.results.some(row => row.status === 'drafted'), 'fixture has a drafted result');
    check(replay.report.results.some(row => row.status === 'drafted_with_holds'), 'fixture has a mixed result');
    check(replay.report.results.some(row => row.status === 'held'), 'fixture has a held result');
    equal(replay.report.results[0]?.draft?.statements[0]?.provenance.map(row => row.id), ['fact:7', 'event:7'], 'citations retain typed IDs');
    const fileText = await readFile(TRANSCRIPT_PATH, 'utf8');
    check(JSON.parse(fileText).report.results.length === 6, 'CLI transcript file contains six results');
    check(!fileText.includes('PRIVATE_FACT_SENTINEL_DO_NOT_LEAK') && !fileText.includes('TAKES_SENTINEL_DO_NOT_LEAK'), 'transcript does not contain protected body text');

    const child = spawnSync('bun', ['--no-install', CLI_PATH, '--fixture'], { cwd: TEMP_ROOT, encoding: 'utf8' });
    equal(child.status, 0, 'exact documented CLI command exits cleanly');
    const stdout = JSON.parse(child.stdout) as { report: { results: unknown[] } };
    equal(stdout.report.results.length, 6, 'CLI prints all six results');
    check(fixtureData.slugs.length === 6, 'fixture contains six generic pilot-like pages');
    const firstCitation = replay.report.results[0]?.draft?.statements[0]?.provenance[0]?.row;
    equal(firstCitation?.kind === 'fact' ? firstCitation.set_by : undefined, null, 'setter remains nullable');

    const secondReplay = await runPreviewFixture(FIXTURE_PATH, join(TEMP_ROOT, 'repeat/proof/cli-six-inputs.txt'));
    equal(secondReplay.report, replay.report, 'replaying the same fixture produces the same report');
  });

  test('applies validity, expiry, supersession, and future-start boundaries before model evidence', async () => {
    const input = await fixture();
    const modelFactIds: number[][] = [];
    const output = await withExecutor(input, executor => runSummaryPreview({
      slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
      model: request => {
        modelFactIds.push(request.payload.facts.map(row => row.id));
        return input.model_outputs['clients/pilot-a'];
      },
    }));
    const ids = modelFactIds[0] ?? [];
    check(ids.includes(7), 'active fact reaches the model');
    check(ids.includes(10), 'fact ending after the cutoff remains eligible');
    check(ids.includes(11), 'fact expiring after the cutoff remains eligible');
    check(!ids.includes(8), 'fact ending exactly at the exclusive cutoff is excluded');
    check(!ids.includes(9), 'fact expiring exactly at the cutoff is excluded');
    check(!ids.includes(12), 'fact with unresolved supersession and no effective end is excluded');
    check(!ids.includes(13), 'fact whose valid_from is after the cutoff is excluded');
    check(!ids.includes(14), 'superseded fact ending exactly at the cutoff is excluded');
    equal(output.results[0]?.status, 'drafted', 'eligible facts still produce a cited preview');
  });

  test('keeps a valid historical fact behind more than fifty newer candidates', async () => {
    const input = await fixture();
    const sourceFact = fact(input, 7);
    input.facts = input.facts.filter(row => row.entity_slug !== 'clients/pilot-a');
    for (let index = 0; index < 60; index++) {
      input.facts.push({
        ...sourceFact,
        id: 5000 + index,
        fact: `Newer synthetic candidate ${index}`,
        valid_from: `2026-01-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      });
    }
    input.facts.push({ ...sourceFact, id: 499, fact: 'Older valid synthetic candidate', valid_from: '2020-01-01T00:00:00Z' });

    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      check(read.evidence.fact_read.rows_seen > 50, 'the reader examines more than fifty eligible facts');
      check(read.evidence.facts.some(row => row.id === 499), 'the older valid fact survives newer candidates');
    });
  });

  test('caps the display timeline at twenty and withholds linked event text edited after cutoff', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-f', input.asOf);
      equal(read.evidence.events.length, 20, 'display timeline is capped at twenty events');
      check(read.evidence.events.every((row, index, rows) => index === 0
        || rows[index - 1]!.date < row.date
        || rows[index - 1]!.date === row.date && rows[index - 1]!.id < row.id), 'display timeline has stable ascending date and ID order');
      check(!read.evidence.events.some(row => row.id === 999), 'older event remains outside the display timeline');
      check(!read.evidence.linked.some(row => row.id === 4001), 'event page edited after cutoff is withheld');
      check(read.refusals.some(row => row.code === 'linked_page_unavailable_at_cutoff' && row.item_id === 4001), 'withheld event page emits a typed refusal');
    });
  });

  test('filters inaccessible pointer candidates before the twenty-row display cap', async () => {
    const input = await fixture();
    input.events = input.events.filter(row => row.page_id !== 1005);
    for (let id = 2000; id < 2020; id++) {
      input.events.push({
        id, page_id: 1005, date: `2026-02-${String(20 + (id % 8)).padStart(2, '0')}`,
        source: 'fixture', summary: `HIDDEN_POINTER_CANDIDATE_${id}`, detail: '',
        source_page_id: null, caused_by_event: null, event_page_id: 1998,
      });
    }
    input.events.push({
      id: 2020, page_id: 1005, date: '2026-01-01', source: 'fixture',
      summary: 'ELIGIBLE_TWENTY_FIRST_CANDIDATE', detail: '',
      source_page_id: null, caused_by_event: null, event_page_id: null,
    });
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-f', input.asOf);
      equal(read.evidence.events.map(row => row.id), [2020], 'the eligible row beyond 20 inaccessible candidates survives');
    });
  });

  test('applies fact dates and withholds timeline rows whose event pointers cross sources', async () => {
    const input = await fixture();
    const historicalFact = fact(input, 30);
    historicalFact.valid_from = '2026-03-02T00:00:00Z';
    await withExecutor(input, async executor => {
      const futureFact = await readEvidence(executor, 'clients/pilot-f', input.asOf);
      check(!futureFact.evidence.facts.some(row => row.id === 30), 'future fact date is withheld');
      check(futureFact.evidence.events.some(row => row.id === 997), 'timeline eligibility follows its own event date');
      check(!futureFact.evidence.linked.some(row => row.id === 4001), 'post-cutoff linked event body is not admitted');
      check(futureFact.refusals.some(row => row.code === 'linked_page_unavailable_at_cutoff' && row.item_id === 4001), 'post-cutoff body refusal identifies its linked page');
    });

    historicalFact.valid_from = '2025-12-02T00:00:00Z';
    input.events = input.events.filter(row => [998, 999, 1000].includes(Number(row.id)));
    await withExecutor(input, async executor => {
      const sourceScoped = await readEvidence(executor, 'clients/pilot-f', input.asOf);
      check(sourceScoped.evidence.facts.some(row => row.id === 30), 'historical fact is eligible at the cutoff');
      check(sourceScoped.evidence.events.some(row => row.id === 1000), 'same-source event with null page pointers remains eligible');
      check(!sourceScoped.evidence.events.some(row => row.id === 998), 'cross-source event pointer withholds the entire timeline row');
      check(!sourceScoped.evidence.linked.some(row => row.id === 1998), 'same-slug event page from another source is withheld');
      check(!sourceScoped.refusals.some(row => row.item_id === 1998), 'withheld timeline pointers do not reveal the inaccessible page ID');
    });
  });

  test('uses typed citation IDs, projected fields, nullable setter, and original revision baseline', async () => {
    const input = await fixture();
    input.facts = input.facts.filter(row => row.id !== 12);
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      check(read.evidence.citations.some(row => row.id === 'fact:7' && row.kind === 'fact'), 'fact citation is typed');
      check(read.evidence.citations.some(row => row.id === 'event:7' && row.kind === 'event'), 'numeric fact and event IDs remain distinct');
      equal(read.evidence.facts.find(row => row.id === 7)?.set_by, null, 'a role class never becomes a person setter');
      equal(read.evidence.facts.find(row => row.id === 7)?.attributed_to, 'user', 'producer attribution stays a role class');
      equal(read.evidence.original?.revision, '00000000-0000-4000-8000-000000000001', 'current revision is retained as the comparison baseline');
      check(read.evidence.original?.summary.includes('Current summary: weekly settlement is used.'), 'current summary remains available as a baseline');

      const output = await runSummaryPreview({
        slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: request => {
          equal(Object.keys(request.payload).sort(), ['asOf', 'cause_events', 'events', 'facts', 'linked', 'page', 'slug'].sort(), 'model payload contains only the current allowlisted fields');
          check(!('summary' in (request.payload.page ?? {})) && !('revision' in (request.payload.page ?? {})), 'baseline text and revision are not sent as model evidence');
          check(request.payload.page?.untrusted === true, 'page identity is marked untrusted');
          return input.model_outputs['clients/pilot-a'];
        },
      });
      equal(output.results[0]?.status, 'drafted', 'valid typed citations are accepted');
      equal(output.results[0]?.draft?.statements[0]?.provenance.map(row => row.kind), ['fact', 'event'], 'citation namespaces resolve to the intended row kinds');
    });
  });

  test('keeps same-slug facts and events source-scoped and rejects cross-source citations', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-b', input.asOf);
      equal(read.evidence.facts.map(row => row.id), [20], 'same-slug fact from another source is absent');
      equal(read.evidence.events.map(row => row.id), [31], 'event owned by a same-slug page in another source is absent');
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-b'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: () => ({ statements: [{ text: 'A cross-source citation attempt.', cites: ['fact:21'] }], holds: [] }),
      });
      equal(output.results[0]?.status, 'held', 'per-page citation map rejects another source fact ID');
      check(output.refusals.some(row => row.code === 'unknown_citation'), 'cross-source citation is a typed refusal');
    });
  });

  test('retains accepted text, citation failures, model holds, and provenance separately', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-b'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: () => ({
          statements: [
            { text: 'Pilot B is reviewing an open account.', cites: ['fact:20'] },
            { text: 'Unknown citation text.', cites: ['fact:99999'] },
            { text: 'Uncited synthetic text.', cites: [] },
          ],
          holds: [{ text: 'A synthetic point needs review.', reason: 'needs review', cites: ['event:31'] }],
        }),
      });
      const result = output.results[0]!;
      equal(result.status, 'drafted_with_holds', 'a mixed response preserves its accepted draft and holds');
      equal(result.draft?.text, 'Pilot B is reviewing an open account.', 'only accepted text appears in the draft');
      equal(result.holds.map(row => row.reason), ['unknown_citation', 'uncited_statement', 'needs review'], 'citation and model holds stay distinct');
      equal(result.holds[0]?.provenance.length, 0, 'unknown citation does not resolve to a different row');
      equal(result.holds[2]?.provenance[0]?.row.id, 31, 'model hold retains resolved event provenance');
      check(output.refusals.some(row => row.code === 'unknown_citation' && row.statement_index === 1), 'unknown citation refusal identifies its statement');
      check(output.refusals.some(row => row.code === 'uncited_statement' && row.statement_index === 2), 'uncited refusal identifies its statement');
      equal(output.counts.acceptedStatements, 1, 'accepted statement count is separate from holds');
      equal(output.counts.holds, 3, 'all visible holds are counted');
    });
  });

  test('rejects an extra paragraph field so it cannot add uncited visible text', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: () => ({ paragraph: 'uncited synthetic content', statements: [{ text: 'Valid cited text.', cites: ['fact:7'] }], holds: [] }),
      });
      equal(output.results[0]?.draft, null, 'schema-invalid response cannot add a paragraph');
      equal(output.results[0]?.status, 'held', 'schema-invalid response holds the page');
      check(output.refusals.some(row => row.code === 'invalid_model_output'), 'schema refusal is typed');
    });
  });

  test('retains the original baseline and holds a page without cutoff-eligible evidence', async () => {
    const input = await fixture();
    let modelCalled = false;
    await withExecutor(input, async executor => {
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-d'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: () => { modelCalled = true; return { statements: [], holds: [] }; },
      });
      const result = output.results[0]!;
      equal(result.status, 'held', 'page with no eligible evidence is held');
      equal(result.original?.summary, 'A current body that changed after the cutoff.', 'current summary remains only as the comparison baseline');
      equal(result.original?.revision, '00000000-0000-4000-8000-000000000004', 'baseline revision is retained');
      equal(result.draft, null, 'no empty draft is emitted');
      check(output.refusals.some(row => row.code === 'page_body_after_cutoff'), 'post-cutoff body emits a named refusal');
      check(output.refusals.some(row => row.code === 'no_usable_evidence'), 'absence of evidence emits a named refusal');
      equal(modelCalled, false, 'no model turn starts without eligible evidence');
    });
  });

  test('turns reader and model failures into held results with typed refusals', async () => {
    const input = await fixture();
    const readerFailure = await runSummaryPreview({
      slugs: ['clients/pilot-a'], asOf: input.asOf,
      reader: { readEvidence: async () => { throw new Error('synthetic reader failure'); } },
      model: () => ({ statements: [], holds: [] }),
    });
    equal(readerFailure.results[0]?.status, 'held', 'reader failure produces a held result');
    check(readerFailure.refusals.some(row => row.code === 'reader_error'), 'reader failure emits a typed refusal');

    await withExecutor(input, async executor => {
      const modelFailure = await runSummaryPreview({
        slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: () => { throw new Error('synthetic model failure'); },
      });
      equal(modelFailure.results[0]?.status, 'held', 'model failure produces a held result');
      check(modelFailure.refusals.some(row => row.code === 'model_error'), 'model failure emits a typed refusal');
      equal(modelFailure.results[0]?.original?.revision, '00000000-0000-4000-8000-000000000001', 'model failure retains baseline revision');
    });
  });

  test('detaches model payload from the reader snapshot and citation map', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: request => {
          const modelFact = request.payload.facts.find(row => row.id === 7);
          if (!modelFact) throw new Error('pilot_a_model_fact_missing');
          modelFact.fact = 'MUTATED BY SYNTHETIC MODEL';
          const modelEvent = request.payload.events.find(row => row.id === 7);
          if (!modelEvent) throw new Error('pilot_a_model_event_missing');
          modelEvent.summary = 'MUTATED SYNTHETIC EVENT';
          return { statements: [{ text: 'The weekly settlement runs on Mondays.', cites: ['fact:7'] }], holds: [] };
        },
      });
      equal(output.results[0]?.draft?.statements[0]?.provenance[0]?.row.kind, 'fact', 'provenance retains the fact row kind');
      equal(output.results[0]?.draft?.statements[0]?.provenance[0]?.row.kind === 'fact'
        ? output.results[0]?.draft?.statements[0]?.provenance[0]?.row.fact : undefined,
      'The weekly settlement runs on Mondays.', 'callback mutation cannot change the private citation snapshot');
      equal(output.results[0]?.timeline[0]?.summary, 'Weekly settlement confirmed.', 'callback mutation cannot change the reader timeline');
    });
  });

  test('keeps literal HTML text unchanged while semantic setter judgment remains model-side', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-b'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: request => {
          check(request.trustedSkill.includes('attributed_to is a role class'), 'trusted model guidance explains the setter limitation');
          return { statements: [{ text: '<ul><li>literal pilot preview text</li></ul>', cites: ['fact:20'] }], holds: [] };
        },
      });
      equal(output.results[0]?.draft?.text, '<ul><li>literal pilot preview text</li></ul>', 'HTML-like model text remains a literal string');
      equal(output.results[0]?.status, 'drafted', 'valid citation validation does not add a semantic judgment gate');
    });
  });

  test('uses one model turn per eligible page and accepts a timeline-only historical snapshot', async () => {
    const input = await fixture();
    input.events.push({ id: 40, page_id: 1003, date: '2026-02-20', source: 'fixture', summary: 'Synthetic historical event remains available.', detail: '', event_page_id: null, source_page_id: null });
    const calls: string[] = [];
    await withExecutor(input, async executor => {
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-a', 'clients/pilot-c', 'clients/pilot-d'], asOf: input.asOf,
        reader: createSqlPreviewReader(executor),
        model: request => {
          calls.push(request.payload.slug);
          return request.payload.slug === 'clients/pilot-d'
            ? { statements: [{ text: 'A synthetic historical event remains available.', cites: ['event:40'] }], holds: [] }
            : input.model_outputs['clients/pilot-a'];
        },
      });
      equal(calls, ['clients/pilot-a', 'clients/pilot-d'], 'eligible pages get one turn and empty-evidence pages get none');
      equal(new Set(calls).size, calls.length, 'no page receives a second model turn');
      equal(output.results.length, 3, 'every requested page receives a result');
      equal(output.results[1]?.status, 'held', 'page identity and baseline alone do not trigger a model turn');
      equal(output.results[2]?.status, 'drafted', 'timeline-only evidence can produce a cited draft');
      equal(output.results[2]?.original?.revision, '00000000-0000-4000-8000-000000000004', 'timeline-only result retains current baseline revision');
      equal(output.results[2]?.draft?.text, 'A synthetic historical event remains available.', 'future-edited summary body is not needed for timeline evidence');
    });
  });

  test('holds a primary page with malformed frontmatter before baseline or model input', async () => {
    const input = await fixture();
    const page = input.pages.find(row => row.slug === 'clients/pilot-a' && row.source_id === 'default');
    if (!page) throw new Error('pilot_a_fixture_page_missing');
    page.frontmatter = '{"visibility":';

    let modelInput: SummaryPreviewModelRequest | null = null;
    const output = await withExecutor(input, executor => runSummaryPreview({
      slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
      model: request => {
        modelInput = request;
        return input.model_outputs['clients/pilot-a'];
      },
    }));

    equal(output.results[0]?.status, 'held', 'a primary page with invalid frontmatter is held');
    equal(output.results[0]?.original, null, 'malformed frontmatter cannot become a baseline');
    equal(output.results[0]?.draft, null, 'malformed frontmatter cannot produce a draft');
    equal(modelInput, null, 'malformed frontmatter never reaches the model');
    check(output.refusals.some(row => row.code === 'reader_error' && row.slug === 'clients/pilot-a'
      && row.message.includes('clients/pilot-a') && row.message.includes('frontmatter')), 'the refusal names the requested page and malformed frontmatter');
  });

  test('holds a linked page whose parsed frontmatter is not an object', async () => {
    const input = await fixture();
    const linkedPage = input.pages.find(row => row.id === 3001);
    if (!linkedPage) throw new Error('pilot_a_linked_page_missing');
    linkedPage.frontmatter = '[]';

    let modelInput: SummaryPreviewModelRequest | null = null;
    const output = await withExecutor(input, executor => runSummaryPreview({
      slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
      model: request => {
        modelInput = request;
        return input.model_outputs['clients/pilot-a'];
      },
    }));

    equal(output.results[0]?.status, 'held', 'a linked page with a non-object frontmatter value holds its owner page');
    equal(output.results[0]?.original, null, 'a malformed linked page invalidates the partial evidence baseline');
    equal(output.results[0]?.draft, null, 'a malformed linked page cannot produce a draft');
    equal(modelInput, null, 'malformed linked page text never reaches the model');
    check(output.refusals.some(row => row.code === 'reader_error' && row.slug === 'clients/pilot-a'
      && row.message.includes('events/pilot-a-settlement') && row.message.includes('frontmatter')), 'the refusal names the linked page with malformed frontmatter');
  });
});

function valueIsUtc(value: unknown, expected: string): boolean {
  return !(value instanceof Date) || value.toISOString() === expected;
}

afterAll(async () => {
  await pglite?.close();
  rmSync(TEMP_ROOT, { recursive: true, force: true });
  process.stdout.write(`[redesign-summary-preview] assertions=${assertions}\n`);
});
