import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';

type DreamFact = { id: string; date: string; summary: string; source: string; quote: string };
type DreamPage = { slug: string; title: string; type: string; facts: DreamFact[]; references: Array<{ slug: string; title: string; context: string }> };
type DreamRequest = { run_id: string; pages: DreamPage[]; links: Array<{ from: string; to: string; link_type: string; context?: string }> };
type StoreResult = {
  facts_inserted: number;
  facts_verified: number;
  timeline_entries: number;
  failures: Array<{ error?: string }>;
};
type StoreDreamRequest = (engine: PGLiteEngine, request: DreamRequest) => Promise<StoreResult>;

let engine: PGLiteEngine;
let cachedStore: StoreDreamRequest | undefined;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

async function storeWriter(): Promise<StoreDreamRequest> {
  if (cachedStore) return cachedStore;

  // Imports must never read the user's live ~/.gbrain config. The current
  // implementation is expected to be import-safe; this temp HOME also keeps
  // the red-first baseline failure away from the live brain.
  const originalHome = process.env.HOME;
  const isolatedHome = mkdtempSync(join(import.meta.dir, '.dream-store-home-'));
  process.env.HOME = isolatedHome;
  try {
    const loaded = await import('../ops/dreaming/gbrain-dream-store.ts') as unknown as { storeDreamRequest?: unknown };
    if (typeof loaded.storeDreamRequest !== 'function') throw new Error('missing storeDreamRequest export');
    cachedStore = loaded.storeDreamRequest as StoreDreamRequest;
    return cachedStore;
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}

async function seedPage(slug: string, title: string, body: string) {
  const markdown = `---\ntype: company\ntitle: ${title}\n---\n\n# ${title}\n\n${body}`;
  const written = await importFromContent(engine, slug, markdown, { sourceId: 'default', noEmbed: true, remote: false });
  expect(written.status).toBe('imported');
  const page = await engine.getPage(slug, { sourceId: 'default' });
  expect(page).not.toBeNull();
  return page!;
}

function requestFor(slug: string, facts: DreamFact[]): DreamRequest {
  return { run_id: 'c31-test-run', pages: [{ slug, title: 'Dream Test', type: 'company', facts, references: [] }], links: [] };
}

test('the writer exports an import-safe function', async () => {
  expect(typeof await storeWriter()).toBe('function');
});

test('writes facts to the facts table without changing page text and deduplicates the second run', async () => {
  const slug = 'companies/dream-c31-main';
  const page = await seedPage(slug, 'Dream C31 Main', 'The summary remains byte-for-byte stable.');
  const facts: DreamFact[] = [
    { id: 'fact-1', date: '2026-11-20', summary: 'Acme Example opened its Berlin office', source: 'session-1', quote: 'We opened the Berlin office.' },
    { id: 'fact-2', date: '2026-11-21', summary: 'Acme Example hired a finance lead', source: 'session-2', quote: 'Our new finance lead starts Monday.' },
  ];
  const writer = await storeWriter();
  const first = await writer(engine, requestFor(slug, facts));

  expect(first.failures).toEqual([]);
  expect(first.facts_inserted).toBe(2);
  expect(first.facts_verified).toBe(2);
  expect(first.timeline_entries).toBe(2);
  const afterFirst = await engine.getPage(slug, { sourceId: 'default' });
  expect(afterFirst?.compiled_truth).toBe(page.compiled_truth);

  const second = await writer(engine, requestFor(slug, facts));
  expect(second.failures).toEqual([]);
  expect(second.facts_inserted).toBe(0);
  expect(second.facts_verified).toBe(2);
  expect(second.timeline_entries).toBe(0);
  expect((await engine.getPage(slug, { sourceId: 'default' }))?.compiled_truth).toBe(page.compiled_truth);

  const rows = await engine.executeRaw<{ fact: string; source: string; source_session: string | null }>(
    'SELECT fact, source, source_session FROM facts WHERE source_id=$1 AND fact = ANY($2::text[]) ORDER BY source_session',
    ['default', facts.map(fact => fact.summary)],
  );
  expect(rows).toHaveLength(2);
  expect(rows.map(row => row.source)).toEqual(['dream-cycle', 'dream-cycle']);
  expect(rows.map(row => row.source_session)).toEqual([
    `dream-cycle:${encodeURIComponent(slug)}:fact-1`,
    `dream-cycle:${encodeURIComponent(slug)}:fact-2`,
  ]);
});

test('a page with the old Dreaming facts block keeps its text and page row unchanged', async () => {
  const slug = 'companies/dream-c31-legacy';
  const body = '## Dreaming facts\n\n- **2026-11-20** — Legacy summary [Source: session-legacy, 2026-11-20; evidence: “Legacy quote.”] <!-- dream:legacy-fact -->';
  await seedPage(slug, 'Dream C31 Legacy', body);
  const before = await engine.executeRaw<{ id: number; compiled_truth: string; updated_at: Date | string }>(
    'SELECT id, compiled_truth, updated_at FROM pages WHERE source_id=$1 AND slug=$2', ['default', slug],
  );

  const result = await (await storeWriter())(engine, requestFor(slug, [
    { id: 'legacy-fact', date: '2026-11-20', summary: 'Legacy summary', source: 'session-legacy', quote: 'Legacy quote.' },
  ]));

  const after = await engine.executeRaw<{ id: number; compiled_truth: string; updated_at: Date | string }>(
    'SELECT id, compiled_truth, updated_at FROM pages WHERE source_id=$1 AND slug=$2', ['default', slug],
  );
  expect(result.failures).toEqual([]);
  expect(result.facts_inserted).toBe(1);
  expect(after).toEqual(before);
  expect((await engine.executeRaw<{ id: number }>(
    'SELECT id FROM facts WHERE source_id=$1 AND source=$2 AND fact=$3', ['default', 'dream-cycle', 'Legacy summary'],
  ))).toHaveLength(1);
});

test('uses v331a fact links when those columns exist and tolerates their absence otherwise', async () => {
  const slug = 'companies/dream-c31-v331a';
  const page = await seedPage(slug, 'Dream C31 V331a', 'Optional provenance columns are supported.');
  await engine.executeRaw('ALTER TABLE facts ADD COLUMN source_page_id INTEGER');
  await engine.executeRaw('ALTER TABLE facts ADD COLUMN caused_by_event INTEGER');
  await engine.executeRaw('ALTER TABLE facts ADD COLUMN caused_by_task_id BIGINT');

  const fact: DreamFact = { id: 'optional-fact', date: '2026-11-22', summary: 'Acme Example moved its planning review', source: 'session-v331a', quote: 'We moved the review to Thursday.' };
  const result = await (await storeWriter())(engine, requestFor(slug, [fact]));
  const rows = await engine.executeRaw<{ source_page_id: number | null; caused_by_event: number | null; caused_by_task_id: number | null; timeline_id: number | null }>(
    `SELECT f.source_page_id, f.caused_by_event, f.caused_by_task_id, t.id AS timeline_id
       FROM facts f LEFT JOIN timeline_entries t ON t.id=f.caused_by_event
      WHERE f.source_id=$1 AND f.source='dream-cycle' AND f.fact=$2`, ['default', fact.summary],
  );

  expect(result.failures).toEqual([]);
  expect(result.facts_inserted).toBe(1);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.source_page_id).toBe(page.id);
  expect(rows[0]?.caused_by_event).toBe(rows[0]?.timeline_id);
  expect(rows[0]?.caused_by_event).not.toBeNull();
  expect(rows[0]?.caused_by_task_id).toBeNull();
});
