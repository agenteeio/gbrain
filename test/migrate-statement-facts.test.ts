import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { Page } from '../src/core/types.ts';
import { parsePageIds, parsePageKinds, runMigrateStatementFacts, type MigrationDependencies } from '../ops/wp-e2/migrate_statement_facts.ts';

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
  options: {
    apply?: boolean;
    backupDir?: string;
    limit?: number;
    slug?: string;
    kind?: string | null;
    beforeSupersededReadback?: MigrationDependencies['beforeSupersededReadback'];
  } = {},
  beforeReadback?: MigrationDependencies['beforeReadback'],
) {
  const list = Array.isArray(pages) ? pages : [pages];
  const kinds = new Map<number, string>();
  if (options.kind !== null) {
    for (const page of list) kinds.set(Number(page.id), options.kind ?? 'state');
  }
  const dependencies: MigrationDependencies = {};
  if (beforeReadback) dependencies.beforeReadback = beforeReadback;
  if (options.beforeSupersededReadback) dependencies.beforeSupersededReadback = options.beforeSupersededReadback;
  return runMigrateStatementFacts(engine, {
    apply: options.apply ?? false,
    pageIds: list.map(page => Number(page.id)),
    kinds,
    backupDir: options.backupDir ?? join(testRoot, 'backup'),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.slug !== undefined ? { slug: options.slug } : {}),
  }, Object.keys(dependencies).length > 0 ? dependencies : undefined);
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
    valid_until: string | null;
    expired_at: string | null;
  }>(
    `SELECT id, source_id, entity_slug, kind, fact, context,
            to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_from,
            to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_until,
            to_char(expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expired_at,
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
  await engine.executeRaw(
    "UPDATE pages SET created_at=TIMESTAMPTZ '2000-01-01 00:00:00+00' WHERE source_id=$1 AND id=$2",
    [DEFAULT_SOURCE, Number(first.page.id)],
  );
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
  expect(Date.parse(facts[0]!.valid_from)).toBeLessThan(Date.parse(facts[1]!.valid_from));
  expect(facts[0]?.valid_until).toBe(facts[1]?.valid_from);
  for (const [index, successorIndex] of [[0, 1], [1, 2], [2, 3]] as const) {
    expect(facts[index]?.expired_at).not.toBeNull();
    expect(facts[index]?.valid_until).not.toBeNull();
    if (index === 0) {
      expect(Date.parse(facts[index]!.valid_until!)).toBeLessThanOrEqual(Date.parse(facts[successorIndex]!.valid_from));
    } else {
      expect(Date.parse(facts[index]!.valid_until!)).toBeGreaterThanOrEqual(Date.parse(facts[index]!.valid_from));
    }
  }
});

test('repairs a pre-linked supersession that is still open on a re-run', async () => {
  const target = await seedStatementPage({ suffix: 'prelinked-open-target' });
  const replacing = await seedStatementPage({ suffix: 'prelinked-open-replacer', replaces: [target.uuid] });
  await run([target.page, replacing.page], { apply: true });
  const targetFact = await factFor(target);
  const replacingFact = await factFor(replacing);
  expect(targetFact?.superseded_by).toBe(replacingFact?.id);

  await engine.executeRaw('UPDATE facts SET expired_at=NULL, valid_until=NULL WHERE id=$1', [targetFact!.id]);
  const repaired = await run([target.page, replacing.page], { apply: true });
  const repairedFact = await factFor(target);

  expect(repaired.failures).toBe(0);
  expect(repairedFact?.superseded_by).toBe(replacingFact?.id);
  expect(repairedFact?.expired_at).not.toBeNull();
  expect(repairedFact?.valid_until).not.toBeNull();
});

test('rejects a changed valid_until on an already-linked supersession and rolls it back', async () => {
  const target = await seedStatementPage({ suffix: 'prelinked-readback-target' });
  const replacing = await seedStatementPage({ suffix: 'prelinked-readback-replacer', replaces: [target.uuid] });
  await engine.executeRaw(
    `UPDATE pages
        SET created_at = CASE id
          WHEN $2 THEN TIMESTAMPTZ '2020-01-01 00:00:00+00'
          WHEN $3 THEN TIMESTAMPTZ '2020-03-01 00:00:00+00'
        END
      WHERE source_id=$1 AND id IN ($2, $3)`,
    [DEFAULT_SOURCE, Number(target.page.id), Number(replacing.page.id)],
  );

  const initial = await run([target.page, replacing.page], { apply: true });
  const initiallyTargetFact = await factFor(target);
  const initiallyReplacingFact = await factFor(replacing);
  expect(initial.failures).toBe(0);
  expect(initiallyTargetFact).toMatchObject({
    valid_until: '2020-03-01T00:00:00Z',
    superseded_by: initiallyReplacingFact?.id,
  });

  const rerun = await run([target.page, replacing.page], { apply: true });
  const rerunTargetFact = await factFor(target);
  const rerunReplacingFact = await factFor(replacing);
  expect(rerun.failures).toBe(0);
  expect(rerun.facts_inserted).toBe(0);
  expect(rerunTargetFact?.id).toBe(initiallyTargetFact?.id);
  expect(rerunReplacingFact?.id).toBe(initiallyReplacingFact?.id);
  expect(rerunTargetFact?.valid_until).toBe('2020-03-01T00:00:00Z');

  const corruptedRerun = await run([target.page, replacing.page], {
    apply: true,
    beforeSupersededReadback: async (transactionEngine, context) => {
      await transactionEngine.executeRaw(
        "UPDATE facts SET valid_until=TIMESTAMPTZ '2019-01-01 00:00:00+00' WHERE id=$1",
        [context.targetFactId],
      );
    },
  });

  expect(corruptedRerun.failures).toBe(1);
  expect(corruptedRerun.failure_details).toContainEqual({
    slug: target.page.slug,
    error: 'superseded_by_readback_mismatch',
  });
  expect(await factFor(target)).toMatchObject({
    valid_until: '2020-03-01T00:00:00Z',
    superseded_by: initiallyReplacingFact?.id,
  });
});

test('rolls back supersessions when valid_until differs from the exact engine expiry', async () => {
  const cases = [
    {
      suffix: 'superseded-readback-early',
      targetCreatedAt: '2020-01-01 00:00:00+00',
      replacingCreatedAt: '2020-03-01 00:00:00+00',
      forcedValidUntil: '2020-02-01 00:00:00+00',
    },
    {
      suffix: 'superseded-readback-equal-start',
      targetCreatedAt: '2020-01-01 00:00:00+00',
      replacingCreatedAt: '2020-01-01 00:00:00+00',
      forcedValidUntil: null,
    },
  ] as const;

  for (const item of cases) {
    const target = await seedStatementPage({ suffix: `${item.suffix}-target` });
    const replacing = await seedStatementPage({ suffix: `${item.suffix}-replacer`, replaces: [target.uuid] });
    await engine.executeRaw(
      `UPDATE pages SET created_at = CASE id
         WHEN $2 THEN $3::timestamptz
         WHEN $4 THEN $5::timestamptz
       END
       WHERE source_id=$1 AND id IN ($2, $4)`,
      [DEFAULT_SOURCE, Number(target.page.id), item.targetCreatedAt, Number(replacing.page.id), item.replacingCreatedAt],
    );
    const targetStart = `${item.targetCreatedAt.slice(0, 10)}T00:00:00Z`;

    const result = await run([target.page, replacing.page], {
      apply: true,
      beforeSupersededReadback: async (transactionEngine, context) => {
        if (item.forcedValidUntil === null) {
          await transactionEngine.executeRaw(
            'UPDATE facts SET valid_until=valid_from WHERE id=$1',
            [context.targetFactId],
          );
        } else {
          await transactionEngine.executeRaw(
            'UPDATE facts SET valid_until=$2::timestamptz WHERE id=$1',
            [context.targetFactId, item.forcedValidUntil],
          );
        }
      },
    });

    expect(result.failures).toBe(1);
    expect(result.failure_details).toContainEqual({ slug: target.page.slug, error: 'superseded_by_readback_mismatch' });
    expect(await factFor(target)).toMatchObject({
      valid_from: targetStart,
      superseded_by: null,
      expired_at: null,
      valid_until: null,
    });
    expect((await factFor(replacing))?.superseded_by).toBeNull();
  }
});

test('rejects mutual replacement cycles with the same dry-run and apply failures', async () => {
  const firstId = crypto.randomUUID();
  const secondId = crypto.randomUUID();
  const first = await seedStatementPage({ suffix: 'mutual-cycle-a', id: firstId, replaces: [secondId] });
  const second = await seedStatementPage({ suffix: 'mutual-cycle-b', id: secondId, replaces: [firstId] });

  const dryRun = await run([first.page, second.page]);
  const applied = await run([first.page, second.page], { apply: true });

  expect(dryRun.failure_details).toEqual([
    { slug: second.page.slug, error: 'superseded_cycle' },
    { slug: first.page.slug, error: 'superseded_cycle' },
  ]);
  expect(applied.failure_details).toEqual(dryRun.failure_details);
  expect((await factFor(first))?.superseded_by).toBeNull();
  expect((await factFor(second))?.superseded_by).toBeNull();
});

test('rejects three-page replacement cycles', async () => {
  const firstId = crypto.randomUUID();
  const secondId = crypto.randomUUID();
  const thirdId = crypto.randomUUID();
  const first = await seedStatementPage({ suffix: 'three-cycle-a', id: firstId, replaces: [thirdId] });
  const second = await seedStatementPage({ suffix: 'three-cycle-b', id: secondId, replaces: [firstId] });
  const third = await seedStatementPage({ suffix: 'three-cycle-c', id: thirdId, replaces: [secondId] });

  const result = await run([first.page, second.page, third.page], { apply: true });

  expect(result.failure_details).toHaveLength(3);
  expect(result.failure_details.every(item => item.error === 'superseded_cycle')).toBe(true);
  expect((await Promise.all([first, second, third].map(factFor))).every(fact => fact?.superseded_by === null)).toBe(true);
});

test('rejects a cycle closed by an existing successor chain and applies independent links', async () => {
  const first = await seedStatementPage({ suffix: 'stored-cycle-a' });
  const second = await seedStatementPage({ suffix: 'stored-cycle-b', replaces: [first.uuid] });
  const bridge = await seedStatementPage({ suffix: 'stored-cycle-bridge' });
  const independentOld = await seedStatementPage({ suffix: 'stored-cycle-independent-old' });
  const independentNew = await seedStatementPage({ suffix: 'stored-cycle-independent-new', replaces: [independentOld.uuid] });
  for (const fixture of [first, second, bridge, independentOld, independentNew]) {
    await run(fixture.page, { apply: true });
  }
  const [firstFact, secondFact, bridgeFact, oldFact, newFact] = await Promise.all(
    [first, second, bridge, independentOld, independentNew].map(factFor),
  );
  await engine.executeRaw('UPDATE facts SET superseded_by=$2 WHERE id=$1', [secondFact!.id, bridgeFact!.id]);
  await engine.executeRaw('UPDATE facts SET superseded_by=$2 WHERE id=$1', [bridgeFact!.id, firstFact!.id]);

  const result = await run([first.page, second.page, bridge.page, independentOld.page, independentNew.page], { apply: true });

  expect(result.failure_details).toEqual([{ slug: first.page.slug, error: 'superseded_cycle' }]);
  expect(result.superseded_links).toBe(1);
  expect((await factFor(first))?.superseded_by).toBeNull();
  expect((await factFor(independentOld))?.superseded_by).toBe(newFact?.id);
  expect(oldFact?.superseded_by).toBeNull();
});

test('rejects a self replacement cycle', async () => {
  const id = crypto.randomUUID();
  const self = await seedStatementPage({ suffix: 'self-cycle', id, replaces: [id] });

  const result = await run(self.page, { apply: true });

  expect(result.failure_details).toEqual([{ slug: self.page.slug, error: 'superseded_cycle' }]);
  expect((await factFor(self))?.superseded_by).toBeNull();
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
  const archive = await engine.getPage(crash.page.slug, { sourceId: ARCHIVE_SOURCE });
  if (!archive) throw new Error('recovered_archive_missing');
  expect((await factFor(crash))?.source_page_id).toBe(Number(archive.id));
  expect((await engine.getPage(crash.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeTruthy();
});

test('reports a deleted-page fact kind conflict on dry-run and apply without changing the fact', async () => {
  const data = await seedStatementPage({ suffix: 'deleted-kind-conflict' });
  const first = await run(data.page, { apply: true, kind: 'state' });
  const backupDir = join(testRoot, 'deleted-kind-conflict-backup');
  const dryRun = await run(data.page, { kind: 'rule', backupDir });
  const applied = await run(data.page, { apply: true, kind: 'rule', backupDir });

  expect(first.failures).toBe(0);
  expect(dryRun).toMatchObject({
    pages_already_done: 0,
    failures: 1,
    failure_details: [{ slug: data.page.slug, error: 'fact_idempotency_conflict' }],
  });
  expect(applied).toMatchObject({
    pages_already_done: 0,
    failures: 1,
    failure_details: [{ slug: data.page.slug, error: 'fact_idempotency_conflict' }],
  });
  expect(await factRows(`client-fact-statement:${data.uuid}`)).toHaveLength(1);
  expect(await factFor(data)).toMatchObject({ kind: 'state', fact: data.statement });
  expect((await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeTruthy();
  expect(filesIn(backupDir)).toEqual([]);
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

test('parsePageKinds reads the real WP-E2 per-page kinds and rejects invalid kinds', () => {
  const contents = readFileSync(join(import.meta.dir, '../WP-E2/pages-36.json'), 'utf8');
  const kinds = parsePageKinds(contents);

  expect(kinds.size).toBe(36);
  for (const id of [112721, 112722, 123381, 124254, 124255, 124258, 124260, 124263, 124264, 124266, 124267, 124268, 124270]) {
    expect(kinds.get(id)).toBe('rule');
  }
  expect([...kinds.values()].filter(kind => kind === 'state')).toHaveLength(23);
  expect(parsePageKinds('[117463,124254]')).toEqual(new Map());
  expect(() => parsePageKinds('[{"id":1,"kind":"unknown"}]')).toThrow('invalid_pages_file_kind');
  expect(() => parsePageKinds('[{"id":1,"kind":"commitment"}]')).toThrow('invalid_pages_file_kind');
  expect(() => parsePageKinds('[{"id":1,"kind":"event"}]')).toThrow('invalid_pages_file_kind');
});

test('refuses pages without a kind in dry-run and apply without writes or backups', async () => {
  const data = await seedStatementPage({ suffix: 'missing-kind' });
  const backupDir = join(testRoot, 'missing-kind-backup');
  const dryRun = await run(data.page, { kind: null });
  const applied = await run(data.page, { apply: true, backupDir, kind: null });

  expect(dryRun.failure_details).toEqual([{ slug: data.page.slug, error: 'missing_kind' }]);
  expect(applied.failure_details).toEqual(dryRun.failure_details);
  expect(await factFor(data)).toBeNull();
  expect(await engine.getPage(data.page.slug, { sourceId: ARCHIVE_SOURCE })).toBeNull();
  expect((await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeNull();
  expect(filesIn(backupDir)).toEqual([]);
});

test('rejects disallowed direct kinds in dry-run and apply before writes or backups', async () => {
  for (const kind of ['commitment', 'event']) {
    const data = await seedStatementPage({ suffix: `invalid-kind-${kind}` });
    for (const apply of [false, true]) {
      const backupDir = join(testRoot, `invalid-kind-${kind}-${apply ? 'apply' : 'dry'}`);
      const result = await run(data.page, { apply, kind, backupDir });

      expect(result.failure_details).toEqual([{ slug: data.page.slug, error: 'invalid_kind' }]);
      expect(result.pages_migrated).toBe(0);
      expect(await factFor(data)).toBeNull();
      expect(await engine.getPage(data.page.slug, { sourceId: ARCHIVE_SOURCE })).toBeNull();
      expect((await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeNull();
      expect(filesIn(backupDir)).toEqual([]);
    }
  }
});

test('stores per-page kinds and validates them on read-back and existing rows', async () => {
  const stored = await seedStatementPage({ suffix: 'kind-rule-stored' });
  const storedResult = await run(stored.page, { apply: true, kind: 'rule' });
  expect(storedResult.failures).toBe(0);
  expect((await factFor(stored))?.kind).toBe('rule');

  const readback = await seedStatementPage({ suffix: 'kind-rule-readback' });
  const readbackResult = await run(readback.page, { apply: true, kind: 'rule' }, async (transactionEngine, context) => {
    await transactionEngine.executeRaw('UPDATE facts SET kind=$2 WHERE id=$1', [context.factId, 'state']);
  });
  expect(readbackResult.failure_details).toEqual([{ slug: readback.page.slug, error: 'fact_readback_mismatch' }]);
  expect(await factFor(readback)).toBeNull();
  expect(await engine.getPage(readback.page.slug, { sourceId: ARCHIVE_SOURCE })).toBeNull();

  const existing = await seedStatementPage({ suffix: 'kind-rule-existing' });
  await engine.insertFact({
    fact: existing.statement,
    kind: 'state',
    entity_slug: existing.companySlug,
    context: `Migrated client fact ${existing.page.slug}; source: ${existing.sourceSlug}; evidence: "${existing.quote}"`,
    valid_from: new Date(`${await createdDate(Number(existing.page.id))}T00:00:00.000Z`),
    source: 'client-fact-migration',
    source_session: `client-fact-statement:${existing.uuid}`,
    embedding: null,
  }, { source_id: DEFAULT_SOURCE });
  const existingResult = await run(existing.page, { kind: 'rule' });
  expect(existingResult.failure_details).toEqual([{ slug: existing.page.slug, error: 'fact_idempotency_conflict' }]);
  expect(existingResult.pages_migrated).toBe(0);
});

test('counts replacement targets outside the selected page set as unresolved', async () => {
  const outside = await seedStatementPage({ suffix: 'outside-run' });
  const replacer = await seedStatementPage({ suffix: 'outside-run-replacer', replaces: [outside.uuid] });
  const result = await run(replacer.page, { apply: true });

  expect(result.replaces_unresolved).toBe(1);
  expect(result.superseded_links).toBe(0);
  expect(await factFor(outside)).toBeNull();
});

