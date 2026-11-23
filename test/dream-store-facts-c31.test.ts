import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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
const writerPath = resolve(import.meta.dir, '../ops/dreaming/gbrain-dream-store.ts');
const installedWriterPath = '/Users/danielstojanovic/bin/gbrain-dream-store.ts';
const checkoutRoot = '/Users/danielstojanovic/code/gbrain';
const coreModules = ['engine-factory', 'engine', 'config', 'import-file', 'markdown'] as const;
const runtimeImportTargets = ['engine-factory', 'config', 'import-file', 'markdown'].map(
  module => `${checkoutRoot}/src/core/${module}.ts`,
);

function localTestSource(source: string, loaderDirectory: string): string {
  let result = source;
  for (const module of coreModules) {
    const localPath = resolve(import.meta.dir, `../src/core/${module}.ts`);
    const testSpecifier = relative(loaderDirectory, localPath);
    const previousRelativeSpecifier = `../../src/core/${module}.ts`;
    const installedAbsoluteSpecifier = `${checkoutRoot}/src/core/${module}.ts`;
    for (const specifier of [previousRelativeSpecifier, installedAbsoluteSpecifier]) {
      result = result.replaceAll(`'${specifier}'`, `'${testSpecifier}'`);
      result = result.replaceAll(`"${specifier}"`, `"${testSpecifier}"`);
    }
  }
  return result;
}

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
  const loaderDirectory = mkdtempSync(join(dirname(writerPath), '.dream-store-loader-'));
  const loaderPath = join(loaderDirectory, 'gbrain-dream-store.ts');
  process.env.HOME = isolatedHome;
  try {
    const source = readFileSync(writerPath, 'utf8');
    writeFileSync(loaderPath, localTestSource(source, loaderDirectory), 'utf8');
    const loaded = await import(pathToFileURL(loaderPath).href) as unknown as { storeDreamRequest?: unknown };
    if (typeof loaded.storeDreamRequest !== 'function') throw new Error('missing storeDreamRequest export');
    cachedStore = loaded.storeDreamRequest as StoreDreamRequest;
    return cachedStore;
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(isolatedHome, { recursive: true, force: true });
    rmSync(loaderDirectory, { recursive: true, force: true });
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

test('the installed writer resolves all runtime imports from ~/bin', () => {
  const source = readFileSync(writerPath, 'utf8');
  const coreImports = [...source.matchAll(/from ['"]([^'"]*\/src\/core\/[^'"]+\.ts)['"]/g)].map(match => match[1]!);
  const expectedImports = coreModules.map(module => `${checkoutRoot}/src/core/${module}.ts`);
  expect(coreImports).toEqual(expectedImports);

  const runtimeImports = coreImports.filter(specifier => !specifier.endsWith('/engine.ts'));
  expect(runtimeImports).toEqual(runtimeImportTargets);
  const installedDirectory = dirname(installedWriterPath);
  expect(runtimeImports.map(specifier => resolve(installedDirectory, specifier))).toEqual(runtimeImportTargets);
});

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

  const rows = await engine.executeRaw<{ fact: string; kind: string; source: string; source_session: string | null }>(
    'SELECT fact, kind, source, source_session FROM facts WHERE source_id=$1 AND fact = ANY($2::text[]) ORDER BY source_session',
    ['default', facts.map(fact => fact.summary)],
  );
  expect(rows).toHaveLength(2);
  expect(rows.map(row => row.kind)).toEqual(['state', 'state']);
  expect(rows.map(row => row.source)).toEqual(['dream-cycle', 'dream-cycle']);
  expect(rows.map(row => row.source_session)).toEqual([
    `dream-cycle:${encodeURIComponent(slug)}:fact-1`,
    `dream-cycle:${encodeURIComponent(slug)}:fact-2`,
  ]);
  const timelineSources = await engine.executeRaw<{ source: string }>(
    'SELECT source FROM timeline_entries WHERE page_id=$1 AND summary = ANY($2::text[]) ORDER BY source',
    [page.id, facts.map(fact => fact.summary)],
  );
  expect(timelineSources.map(row => row.source)).toEqual(['session-1', 'session-2']);
});

test('rejects dream facts with empty or whitespace sources before writing the page action', async () => {
  const slug = 'companies/dream-c31-source-required';
  const facts: DreamFact[] = [
    { id: 'empty-source', date: '2026-11-23', summary: 'A fact without a source', source: '', quote: 'No source was provided.' },
    { id: 'blank-source', date: '2026-11-23', summary: 'A fact with a blank source', source: ' \t ', quote: 'The source is whitespace.' },
  ];

  const result = await (await storeWriter())(engine, requestFor(slug, facts));
  const page = await engine.getPage(slug, { sourceId: 'default' });
  const timelines = await engine.executeRaw<{ id: number }>(
    'SELECT t.id FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.source_id=$1 AND p.slug=$2',
    ['default', slug],
  );
  const storedFacts = await engine.executeRaw<{ id: number }>(
    'SELECT id FROM facts WHERE source_id=$1 AND fact = ANY($2::text[])',
    ['default', facts.map(fact => fact.summary)],
  );

  expect(result.failures as unknown[]).toEqual([{ page: slug, error: 'fact_source_missing' }]);
  expect(page).toBeNull();
  expect(timelines).toEqual([]);
  expect(storedFacts).toEqual([]);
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
  const sourcePage = await seedPage('archive/sessions/s1', 'Dream C31 Evidence', 'The original evidence page.');
  await engine.executeRaw('ALTER TABLE facts ADD COLUMN source_page_id INTEGER');
  await engine.executeRaw('ALTER TABLE facts ADD COLUMN caused_by_event INTEGER');
  await engine.executeRaw('ALTER TABLE facts ADD COLUMN caused_by_task_id BIGINT');

  const fact: DreamFact = { id: 'optional-fact', date: '2026-11-22', summary: 'Acme Example moved its planning review', source: sourcePage.slug, quote: 'We moved the review to Thursday.' };
  const result = await (await storeWriter())(engine, requestFor(slug, [fact]));
  const rows = await engine.executeRaw<{ source_page_id: number | null; caused_by_event: number | null; caused_by_task_id: number | null; timeline_id: number | null }>(
    `SELECT f.source_page_id, f.caused_by_event, f.caused_by_task_id, t.id AS timeline_id
       FROM facts f LEFT JOIN timeline_entries t ON t.id=f.caused_by_event
      WHERE f.source_id=$1 AND f.source='dream-cycle' AND f.fact=$2`, ['default', fact.summary],
  );

  expect(result.failures).toEqual([]);
  expect(result.facts_inserted).toBe(1);
  expect(rows).toHaveLength(1);
  expect(sourcePage.id).not.toBe(page.id);
  expect(rows[0]?.source_page_id).toBe(sourcePage.id);
  expect(rows[0]?.caused_by_event).toBe(rows[0]?.timeline_id);
  expect(rows[0]?.caused_by_event).not.toBeNull();
  expect(rows[0]?.caused_by_task_id).toBeNull();

  await engine.executeRaw(
    'UPDATE facts SET source_page_id=$1 WHERE source_id=$2 AND source=$3 AND fact=$4',
    [page.id, 'default', 'dream-cycle', fact.summary],
  );
  const unresolvedRetry = { ...fact, source: 'archive/sessions/missing' };
  const retry = await (await storeWriter())(engine, requestFor(slug, [unresolvedRetry]));
  const retryRows = await engine.executeRaw<{ source_page_id: number | null }>(
    'SELECT source_page_id FROM facts WHERE source_id=$1 AND source=$2 AND fact=$3',
    ['default', 'dream-cycle', fact.summary],
  );
  expect(retry.failures).toEqual([]);
  expect(retry.facts_inserted).toBe(0);
  expect(retryRows[0]?.source_page_id).toBeNull();
});

test('a fact-only request promotes an existing concept page to project without changing its truth', async () => {
  const slug = 'companies/dream-c31-project';
  const page = await seedPage(slug, 'Dream C31 Project', 'Current summary.');
  const request = requestFor(slug, [
    { id: 'project-fact', date: '2026-11-22', summary: 'Acme Example opened a new office', source: 'archive/sessions/project', quote: 'We opened an office.' },
  ]);
  request.pages[0]!.type = 'project';

  const result = await (await storeWriter())(engine, request);
  const after = await engine.getPage(slug, { sourceId: 'default' });

  expect(result.failures).toEqual([]);
  expect(result.facts_inserted).toBe(1);
  expect(after?.type).toBe('project');
  expect(after?.compiled_truth).toBe(page.compiled_truth);
});

test('an existing empty summary stays empty while its fact is stored', async () => {
  const slug = 'companies/dream-c31-empty-summary';
  await seedPage(slug, 'Dream C31 Empty Summary', 'Temporary seed text.');
  await engine.executeRaw('UPDATE pages SET compiled_truth = $1 WHERE source_id=$2 AND slug=$3', ['', 'default', slug]);
  const request = requestFor(slug, [
    { id: 'empty-summary-fact', date: '2026-11-22', summary: 'Acme Example opened an office', source: 'archive/sessions/empty', quote: 'We opened an office.' },
  ]);

  const result = await (await storeWriter())(engine, request);
  const after = await engine.executeRaw<{ compiled_truth: string }>(
    'SELECT compiled_truth FROM pages WHERE source_id=$1 AND slug=$2', ['default', slug],
  );

  expect(result.failures).toEqual([]);
  expect(result.facts_inserted).toBe(1);
  expect(after[0]?.compiled_truth).toBe('');
});

test('a new page import records the first fresh fact source URI', async () => {
  const slug = 'companies/dream-c31-source-uri-new';
  const request = requestFor(slug, [
    { id: 'source-uri-new', date: '2026-11-22', summary: 'Acme Example opened an office', source: 'archive/sessions/s1', quote: 'We opened an office.' },
  ]);

  const result = await (await storeWriter())(engine, request);
  const rows = await engine.executeRaw<{ source_uri: string | null }>(
    'SELECT source_uri FROM pages WHERE source_id=$1 AND slug=$2', ['default', slug],
  );

  expect(result.failures).toEqual([]);
  expect(rows[0]?.source_uri).toBe('archive/sessions/s1');
});

test('a referenced existing page records the first fresh fact URI in sorted order', async () => {
  const slug = 'companies/dream-c31-source-uri-existing';
  await seedPage(slug, 'Dream C31 Existing Source URI', 'Current summary.');
  const reference = await seedPage('companies/dream-c31-reference', 'Dream C31 Reference', 'Referenced page.');
  const priorFact: DreamFact = {
    id: 'prior-source-uri', date: '2026-11-20', summary: 'Acme Example hired a finance lead',
    source: 'archive/sessions/prior', quote: 'Our finance lead starts Monday.',
  };
  const first = await (await storeWriter())(engine, requestFor(slug, [priorFact]));
  expect(first.failures).toEqual([]);
  expect(first.facts_inserted).toBe(1);

  const request = requestFor(slug, [
    priorFact,
    { id: 'later-source-uri', date: '2026-11-23', summary: 'Acme Example opened a second office', source: 'archive/sessions/later', quote: 'We opened another office.' },
    { id: 'fresh-source-uri', date: '2026-11-22', summary: 'Acme Example opened an office', source: 'archive/sessions/fresh', quote: 'We opened an office.' },
  ]);
  request.pages[0]!.references = [{ slug: reference.slug, title: reference.title, context: 'Related context.' }];

  const result = await (await storeWriter())(engine, request);
  const rows = await engine.executeRaw<{ source_uri: string | null }>(
    'SELECT source_uri FROM pages WHERE source_id=$1 AND slug=$2', ['default', slug],
  );

  expect(result.failures).toEqual([]);
  expect(result.facts_inserted).toBe(2);
  expect(rows[0]?.source_uri).toBe('archive/sessions/fresh');
});

test('a new page records the source URI of the first fact in sorted order', async () => {
  const slug = 'companies/dream-c31-source-uri-reverse';
  const request = requestFor(slug, [
    { id: 'later', date: '2026-11-23', summary: 'Acme Example opened another office', source: 'archive/sessions/later', quote: 'Another office.' },
    { id: 'earlier', date: '2026-11-22', summary: 'Acme Example opened an office', source: 'archive/sessions/earlier', quote: 'An office.' },
  ]);

  const result = await (await storeWriter())(engine, request);
  const rows = await engine.executeRaw<{ source_uri: string | null }>(
    'SELECT source_uri FROM pages WHERE source_id=$1 AND slug=$2', ['default', slug],
  );

  expect(result.failures).toEqual([]);
  expect(result.facts_inserted).toBe(2);
  expect(rows[0]?.source_uri).toBe('archive/sessions/earlier');
});
