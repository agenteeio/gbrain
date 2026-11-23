import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { Page } from '../src/core/types.ts';
import { parsePageIds, runMigrateStatementFacts, type MigrationDependencies } from '../ops/wp-e2/migrate_statement_facts.ts';

const DEFAULT_SOURCE = 'default';
const ARCHIVE_SOURCE = 'archive';

let engine: PGLiteEngine;
let testRoot: string;

beforeAll(async () => {
  testRoot = mkdtempSync(join(import.meta.dir, '.migrate-statement-facts-test-'));
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.executeRaw('ALTER TABLE facts ADD COLUMN IF NOT EXISTS source_page_id INTEGER');
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('archive', 'archive') ON CONFLICT (id) DO NOTHING");
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(testRoot, { recursive: true, force: true });
}, 60_000);

interface FactFixture {
  page: Page;
  uuid: string;
  companySlug: string;
  client: string;
  statement: string;
  quote: string;
  sourceSlug: string;
}

async function seedStatementPage(options: {
  suffix: string;
  id?: string;
  companySlug?: string;
  companyExists?: boolean;
  client?: string;
  statement?: string;
  compiledTruth?: string;
  quote?: string;
  sourceSlug?: string;
  fingerprint?: string;
  replaces?: string[];
  extraFrontmatter?: Record<string, unknown>;
}): Promise<FactFixture> {
  const uuid = options.id ?? crypto.randomUUID();
  const companySlug = options.companySlug ?? `companies/migration-${options.suffix}`;
  const client = options.client ?? `Client ${options.suffix}`;
  const clientSlug = client.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-');
  const statement = options.statement ?? `Statement ${options.suffix}`;
  const quote = options.quote ?? `Evidence quote ${options.suffix}`;
  const sourceSlug = options.sourceSlug ?? `meetings/migration-${options.suffix}`;
  if (options.companyExists !== false) {
    await engine.putPage(companySlug, {
      type: 'company',
      title: `Company ${options.suffix}`,
      compiled_truth: `Company page ${options.suffix}`,
    }, { sourceId: DEFAULT_SOURCE });
  }
  const source = await engine.putPage(sourceSlug, {
    type: 'meeting',
    title: `Meeting ${options.suffix}`,
    compiled_truth: `Meeting source ${options.suffix}`,
  }, { sourceId: DEFAULT_SOURCE });
  const slug = `facts/${clientSlug}/${uuid}`;
  const page = await engine.putPage(slug, {
    type: 'client-fact' as never,
    title: `Client fact ${options.suffix}`,
    compiled_truth: options.compiledTruth ?? `# ${statement}`,
    frontmatter: {
      id: uuid,
      client,
      company_page: companySlug,
      statement,
      fact_type: 'stated',
      statement_fingerprint: options.fingerprint ?? `fingerprint-${options.suffix}`,
      replaces: options.replaces ?? [],
      is_automatic_rule_authorization: false,
      sources: [{ kind: 'meeting', slug: source.slug }],
      evidence: [{ quote, speaker: 'Speaker Example' }],
      ...options.extraFrontmatter,
    },
  }, { sourceId: DEFAULT_SOURCE });
  return { page, uuid, companySlug, client, statement, quote, sourceSlug: source.slug };
}

function run(
  pages: Page | Page[],
  options: { apply?: boolean; backupDir?: string; limit?: number; slug?: string } = {},
  beforeReadback?: MigrationDependencies['beforeReadback'],
) {
  const list = Array.isArray(pages) ? pages : [pages];
  return runMigrateStatementFacts(engine, {
    apply: options.apply ?? false,
    pageIds: list.map(page => Number(page.id)),
    backupDir: options.backupDir ?? join(testRoot, 'backup'),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.slug !== undefined ? { slug: options.slug } : {}),
  }, beforeReadback ? { beforeReadback } : undefined);
}

function filesIn(directory: string): string[] {
  try {
    return readdirSync(directory).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function factRows(sourceSession?: string) {
  return engine.executeRaw<{
    id: number;
    source_id: string;
    entity_slug: string;
    kind: string;
    fact: string;
    context: string;
    valid_from: string;
    source: string;
    source_session: string;
    source_page_id: number | null;
    superseded_by: number | null;
  }>(
    `SELECT id, source_id, entity_slug, kind, fact, context,
            to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_from,
            source, source_session, source_page_id, superseded_by
       FROM facts ${sourceSession === undefined ? '' : 'WHERE source_session=$1'} ORDER BY id`,
    sourceSession === undefined ? [] : [sourceSession],
  );
}

async function pageRowJson(id: number): Promise<string> {
  const rows = await engine.executeRaw<{ row_json: string }>(
    'SELECT row_to_json(p)::text AS row_json FROM pages p WHERE source_id=$1 AND id=$2',
    [DEFAULT_SOURCE, id],
  );
  if (!rows[0]) throw new Error('fixture_page_row_missing');
  return rows[0].row_json;
}

async function createdDate(id: number): Promise<string> {
  const rows = await engine.executeRaw<{ created_date: string }>(
    `SELECT to_char((created_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS created_date
       FROM pages WHERE source_id=$1 AND id=$2`,
    [DEFAULT_SOURCE, id],
  );
  if (!rows[0]) throw new Error('fixture_created_date_missing');
  return rows[0].created_date;
}

async function factFor(fixture: FactFixture) {
  const rows = await factRows(`client-fact-statement:${fixture.uuid}`);
  return rows[0] ?? null;
}

test('maps statement facts, links the byte-identical transcript archive, backs up, and soft-deletes', async () => {
  const data = await seedStatementPage({
    suffix: 'happy',
    statement: 'A statement with exact whitespace',
    compiledTruth: '# Compiled text is not the statement',
    quote: 'Quote with\r\nline breaks and trailing spaces  ',
  });
  const backupDir = join(testRoot, 'happy-backup');
  const originalRow = await pageRowJson(Number(data.page.id));
  const expectedDate = await createdDate(Number(data.page.id));
  const result = await run(data.page, { apply: true, backupDir });
  const archive = await engine.getPage(data.page.slug, { sourceId: ARCHIVE_SOURCE });
  const fact = await factFor(data);
  const pageAfter = await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
  const backupPath = join(backupDir, `${data.page.id}.json`);

  expect(result).toMatchObject({
    pages_checked: 1,
    pages_migrated: 1,
    pages_already_done: 0,
    facts_inserted: 1,
    facts_existing: 0,
    archive_created: 1,
    archive_reused: 0,
    failures: 0,
  });
  expect(fact).toMatchObject({
    source_id: DEFAULT_SOURCE,
    entity_slug: data.companySlug,
    kind: 'state',
    fact: data.statement,
    context: `Migrated client fact ${data.page.slug}; source: ${data.sourceSlug}; evidence: "${data.quote}"`,
    valid_from: `${expectedDate}T00:00:00Z`,
    source: 'client-fact-migration',
    source_session: `client-fact-statement:${data.uuid}`,
    source_page_id: archive?.id,
    superseded_by: null,
  });
  expect(archive).toMatchObject({
    slug: data.page.slug,
    type: 'source',
    title: data.page.title,
    compiled_truth: data.page.compiled_truth,
    frontmatter: { ...data.page.frontmatter, kind: 'transcript' },
  });
  expect(archive?.compiled_truth).toBe(data.page.compiled_truth);
  expect(pageAfter?.deleted_at).toBeTruthy();
  expect(filesIn(backupDir)).toEqual([`${data.page.id}.json`]);
  expect(readFileSync(backupPath, 'utf8')).toBe(originalRow);
  expect(statSync(backupPath).mode & 0o777).toBe(0o600);
});

test('strips only a leading markdown heading from the statement and context fact text', async () => {
  const cases = [
    ['# Foo', 'Foo'],
    ['  ## Foo  ', 'Foo'],
    ['Foo', 'Foo'],
    ['Foo #1 bar', 'Foo #1 bar'],
    ['#hashtag', '#hashtag'],
  ] as const;
  for (const [index, [statement, expected]] of cases.entries()) {
    const data = await seedStatementPage({ suffix: `heading-${index}`, statement });
    const result = await run(data.page, { apply: true });
    const fact = await factFor(data);
    expect(result.failures).toBe(0);
    expect(fact?.fact).toBe(expected);
    expect(fact?.context).toContain(`evidence: "${data.quote}"`);
    expect(fact?.context.startsWith(`Migrated client fact ${data.page.slug};`)).toBe(true);
  }
});

test('sets superseded_by for replacement chains by uuid, slug, and fingerprint', async () => {
  const first = await seedStatementPage({ suffix: 'replace-1' });
  const second = await seedStatementPage({ suffix: 'replace-2', replaces: [first.uuid] });
  const third = await seedStatementPage({ suffix: 'replace-3', replaces: [second.page.slug] });
  const fourth = await seedStatementPage({
    suffix: 'replace-4',
    replaces: ['fingerprint-replace-3', 'outside-the-run'],
  });
  const dryRun = await run([first.page, second.page, third.page, fourth.page]);
  expect(dryRun).toMatchObject({
    pages_migrated: 4,
    facts_inserted: 4,
    superseded_links: 3,
    replaces_unresolved: 1,
    failures: 0,
  });
  expect(await factFor(first)).toBeNull();
  const result = await run([first.page, second.page, third.page, fourth.page], { apply: true });
  const facts = await Promise.all([first, second, third, fourth].map(factFor));

  expect(result).toMatchObject({
    pages_migrated: 4,
    facts_inserted: 4,
    superseded_links: 3,
    replaces_unresolved: 1,
    failures: 0,
  });
  expect(facts[0]?.superseded_by).toBe(facts[1]?.id);
  expect(facts[1]?.superseded_by).toBe(facts[2]?.id);
  expect(facts[2]?.superseded_by).toBe(facts[3]?.id);
  expect(facts[3]?.superseded_by).toBeNull();
});

test('reuses only an identical archive page with the same slug', async () => {
  const data = await seedStatementPage({ suffix: 'archive-reuse' });
  const archive = await engine.putPage(data.page.slug, {
    type: 'source',
    title: data.page.title,
    compiled_truth: data.page.compiled_truth,
    frontmatter: { ...data.page.frontmatter, kind: 'transcript' },
  }, { sourceId: ARCHIVE_SOURCE, inline: true });
  const reused = await run(data.page, { apply: true });
  expect(reused).toMatchObject({ archive_created: 0, archive_reused: 1, facts_inserted: 1, failures: 0 });
  expect((await factFor(data))?.source_page_id).toBe(archive.id);

  const conflict = await seedStatementPage({ suffix: 'archive-conflict' });
  await engine.putPage(conflict.page.slug, {
    type: 'source',
    title: conflict.page.title,
    compiled_truth: 'different archive content',
    frontmatter: { ...conflict.page.frontmatter, kind: 'transcript' },
  }, { sourceId: ARCHIVE_SOURCE, inline: true });
  const dryRun = await run(conflict.page);
  const applied = await run(conflict.page, { apply: true });
  expect(dryRun.failure_details[0]?.error).toBe('archive_slug_conflict');
  expect(applied).toMatchObject({ pages_migrated: 0, failures: 1 });
  expect(applied.failure_details[0]?.error).toBe('archive_slug_conflict');
  expect(await factFor(conflict)).toBeNull();
  expect((await engine.getPage(conflict.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeNull();
});

test('rolls back the page transaction when fact read-back fails', async () => {
  const data = await seedStatementPage({ suffix: 'rollback' });
  const backupDir = join(testRoot, 'rollback-backup');
  const result = await run(data.page, { apply: true, backupDir }, async (transactionEngine, context) => {
    await transactionEngine.executeRaw('UPDATE facts SET fact=$2 WHERE id=$1', [context.factId, 'changed before read-back']);
  });

  const pageAfter = await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
  const archive = await engine.getPage(data.page.slug, { sourceId: ARCHIVE_SOURCE, includeDeleted: true });

  expect(result.pages_migrated).toBe(0);
  expect(result.failures).toBe(1);
  expect(result.failure_details).toHaveLength(1);
  expect(result.failure_details[0]?.slug).toBe(data.page.slug);
  expect(result.failure_details[0]?.error).toBe('fact_readback_mismatch');
  expect(await factFor(data)).toBeNull();
  expect(archive).toBeNull();
  expect(pageAfter?.deleted_at).toBeNull();
  expect(filesIn(backupDir)).toEqual([`${data.page.id}.json`]);
});

test('is idempotent on a second run and repairs a fact-only crash state', async () => {
  const complete = await seedStatementPage({ suffix: 'idempotent' });
  const first = await run(complete.page, { apply: true });
  const second = await run(complete.page, { apply: true });
  expect(first.facts_inserted).toBe(1);
  expect(second).toMatchObject({ pages_already_done: 1, facts_inserted: 0, facts_existing: 1, failures: 0 });
  expect((await factRows(`client-fact-statement:${complete.uuid}`))).toHaveLength(1);

  const crash = await seedStatementPage({ suffix: 'crash-state', statement: '# Crash state statement' });
  const statement = crash.statement.replace(/^\s*#+\s+/, '').trim();
  const rows = await engine.insertFact({
    fact: statement,
    kind: 'state',
    entity_slug: crash.companySlug,
    context: `Migrated client fact ${crash.page.slug}; source: ${crash.sourceSlug}; evidence: "${crash.quote}"`,
    valid_from: new Date(`${await createdDate(Number(crash.page.id))}T00:00:00.000Z`),
    source: 'client-fact-migration',
    source_session: `client-fact-statement:${crash.uuid}`,
    embedding: null,
  }, { source_id: DEFAULT_SOURCE });
  expect(rows.id).toBeGreaterThan(0);
  const recovered = await run(crash.page, { apply: true });
  expect(recovered).toMatchObject({ pages_migrated: 1, facts_inserted: 0, facts_existing: 1, archive_created: 1, failures: 0 });
  expect((await factFor(crash))?.source_page_id).toBe((await engine.getPage(crash.page.slug, { sourceId: ARCHIVE_SOURCE }))?.id);
  expect((await engine.getPage(crash.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeTruthy();
});

test('refuses JHC and privacy-sensitive pages without writes or backups', async () => {
  const jhc = await seedStatementPage({ suffix: 'jhc', client: 'JHC Makler' });
  const privatePage = await seedStatementPage({
    suffix: 'privacy',
    statement: 'A patient diagnosis was discussed.',
  });
  const backupDir = join(testRoot, 'refusal-backup');
  const result = await run([jhc.page, privatePage.page], { apply: true, backupDir });

  expect(result.pages_rejected).toBe(1);
  expect(result.rejected_slugs).toEqual([jhc.page.slug]);
  expect(result.privacy_skipped).toBe(1);
  expect(result.privacy_skipped_slugs).toEqual([privatePage.page.slug]);
  expect(result.pages_migrated).toBe(0);
  expect(result.failures).toBe(0);
  expect(await factFor(jhc)).toBeNull();
  expect(await factFor(privatePage)).toBeNull();
  expect(await engine.getPage(jhc.page.slug, { sourceId: ARCHIVE_SOURCE })).toBeNull();
  expect(await engine.getPage(privatePage.page.slug, { sourceId: ARCHIVE_SOURCE })).toBeNull();
  expect(filesIn(backupDir)).toEqual([]);
});

test('dry-run predicts fact and archive counts without writing', async () => {
  const data = await seedStatementPage({ suffix: 'dry-run' });
  const backupDir = join(testRoot, 'dry-run-backup');
  const result = await run(data.page, { backupDir });

  expect(result).toMatchObject({
    mode: 'dry-run',
    pages_checked: 1,
    pages_migrated: 1,
    facts_inserted: 1,
    facts_existing: 0,
    archive_created: 1,
    failures: 0,
  });
  expect(await factFor(data)).toBeNull();
  expect(await engine.getPage(data.page.slug, { sourceId: ARCHIVE_SOURCE })).toBeNull();
  expect((await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeNull();
  expect(filesIn(backupDir)).toEqual([]);
});

test('reports missing company pages, non-stated facts, and missing statements', async () => {
  const noCompany = await seedStatementPage({ suffix: 'no-company', companyExists: false });
  const wrongType = await seedStatementPage({ suffix: 'wrong-type', extraFrontmatter: { fact_type: 'inferred' } });
  const noStatement = await seedStatementPage({ suffix: 'no-statement', extraFrontmatter: { statement: null } });
  const result = await run([noCompany.page, wrongType.page, noStatement.page]);

  expect(result.failures).toBe(3);
  expect(result.failure_details.map(item => item.error).sort()).toEqual([
    'company_page_missing',
    'invalid_fact_type',
    'missing_statement',
  ]);
  expect(result.pages_migrated).toBe(0);
});

test('parsePageIds reads the WP-E2 id and slug inventory shape', () => {
  expect(parsePageIds('[{"id":"117463","slug":"facts/a"},{"id":124254,"slug":"facts/b"}]')).toEqual([117463, 124254]);
  expect(parsePageIds('12\n13\n12\n')).toEqual([12, 13]);
});

test('counts replacement targets outside the selected page set as unresolved', async () => {
  const outside = await seedStatementPage({ suffix: 'outside-run' });
  const replacer = await seedStatementPage({ suffix: 'outside-run-replacer', replaces: [outside.uuid] });
  const result = await run(replacer.page, { apply: true });

  expect(result.replaces_unresolved).toBe(1);
  expect(result.superseded_links).toBe(0);
  expect(await factFor(outside)).toBeNull();
});

