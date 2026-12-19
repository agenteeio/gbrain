import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { Page } from '../src/core/types.ts';
import { parsePageIds, runMigrateClientFacts } from '../ops/wp-e/migrate_client_facts.ts';

const DEFAULT_SOURCE = 'default';
const ARCHIVE_SOURCE = 'archive';

let engine: PGLiteEngine;
let testRoot: string;

beforeAll(async () => {
  testRoot = mkdtempSync(join(import.meta.dir, '.migrate-client-facts-test-'));
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.executeRaw('ALTER TABLE timeline_entries ADD COLUMN source_page_id INTEGER');
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('archive', 'archive') ON CONFLICT (id) DO NOTHING");
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(testRoot, { recursive: true, force: true });
}, 60_000);

interface FactFixture {
  page: Page;
  companySlug: string;
  meetingSlug: string;
  quote: string;
  speaker: string;
  offsetSeconds: number | string;
  statement: string;
}

async function seedFactPage(options: {
  suffix: string;
  companySlug?: string;
  client?: string;
  statement?: string;
  quote?: string;
  compiledTruth?: string;
  speaker?: string;
  offsetSeconds?: number | string;
  sourceSlug?: string;
  extraFrontmatter?: Record<string, unknown>;
}): Promise<FactFixture> {
  const companySlug = options.companySlug ?? `companies/migration-${options.suffix}`;
  const meetingSlug = options.sourceSlug ?? `meetings/migration-${options.suffix}`;
  const factSlug = `facts/client-${options.suffix}`;
  const quote = options.quote ?? `Exact quote ${options.suffix}`;
  const speaker = options.speaker ?? 'Speaker Example';
  const offsetSeconds = options.offsetSeconds ?? 37;
  const statement = options.statement ?? `Statement ${options.suffix}`;

  await engine.putPage(companySlug, {
    type: 'company',
    title: `Company ${options.suffix}`,
    compiled_truth: `Company page ${options.suffix}`,
  }, { sourceId: DEFAULT_SOURCE });
  await engine.putPage(meetingSlug, {
    type: 'meeting',
    title: `Meeting ${options.suffix}`,
    compiled_truth: `Meeting source ${options.suffix}`,
  }, { sourceId: DEFAULT_SOURCE });
  const page = await engine.putPage(factSlug, {
    type: 'client-fact' as never,
    title: `Fact ${options.suffix}`,
    compiled_truth: options.compiledTruth ?? statement,
    frontmatter: {
      client: options.client ?? `Client ${options.suffix}`,
      company_page: companySlug,
      event_date: '2026-11-20',
      source_slug: meetingSlug,
      statement,
      evidence: [{ quote, speaker, offset_seconds: offsetSeconds }],
      ...options.extraFrontmatter,
    },
  }, { sourceId: DEFAULT_SOURCE });
  return { page, companySlug, meetingSlug, quote, speaker, offsetSeconds, statement };
}

function run(page: Page, options: { apply?: boolean; backupDir?: string } = {}, beforeReadback?: (engine: BrainEngine, context: { archiveSlug: string; timelineId: number }) => Promise<void>) {
  return runMigrateClientFacts(engine, {
    apply: options.apply ?? false,
    pageIds: [page.id],
    backupDir: options.backupDir ?? join(testRoot, 'backup'),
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

async function timelineRows(source?: string) {
  return engine.executeRaw<{
    id: number;
    page_id: number;
    date: string;
    source: string;
    summary: string;
    detail: string;
    source_page_id: number | null;
    event_page_id: number | null;
  }>(
    `SELECT id, page_id, to_char(date, 'YYYY-MM-DD') AS date, source, summary, detail, source_page_id, event_page_id
       FROM timeline_entries ${source === undefined ? '' : 'WHERE source=$1'} ORDER BY id`,
    source === undefined ? [] : [source],
  );
}

async function seedArchiveRecord(data: FactFixture, slug: string): Promise<Page> {
  return engine.putPage(slug, {
    type: 'source',
    title: 'Previously archived quote',
    compiled_truth: data.quote,
    frontmatter: {
      kind: 'transcript',
      source_slug: data.meetingSlug,
      speaker: data.speaker,
      offset_seconds: data.offsetSeconds,
    },
  }, { sourceId: ARCHIVE_SOURCE });
}

test('migrates a fact with a byte-exact quote archive, timeline link, backup, and soft-delete', async () => {
  const data = await seedFactPage({
    suffix: 'happy',
    quote: '  Wörtliches Zitat\r\nmit Tab\tund Leerzeichen  ',
  });
  const backupDir = join(testRoot, 'happy-backup');
  const result = await run(data.page, { apply: true, backupDir });

  const archiveSlug = `client-fact-quotes/${data.page.id}`;
  const archivePage = await engine.getPage(archiveSlug, { sourceId: ARCHIVE_SOURCE });
  const rows = await timelineRows(archiveSlug);
  const deletedPage = await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });

  expect(result.pages_checked).toBe(1);
  expect(result.pages_moved).toBe(1);
  expect(result.pages_already_rows).toBe(0);
  expect(result.archive_created).toBe(1);
  expect(result.archive_reused).toBe(0);
  expect(result.failures).toBe(0);
  expect(archivePage?.type).toBe('source');
  expect(archivePage?.frontmatter.kind).toBe('transcript');
  expect(archivePage?.frontmatter.source_slug).toBe(data.meetingSlug);
  expect(archivePage?.compiled_truth).toBe(data.quote);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    page_id: Number((await engine.getPage(data.companySlug, { sourceId: DEFAULT_SOURCE }))?.id),
    date: '2026-11-20',
    source: archiveSlug,
    summary: data.statement,
    detail: `${data.quote}\n\nSpeaker: ${data.speaker}\nOffset seconds: ${data.offsetSeconds}`,
    source_page_id: archivePage?.id,
    event_page_id: null,
  });
  expect(rows[0]!.detail.startsWith(data.quote)).toBe(true);
  expect(deletedPage?.deleted_at).toBeTruthy();
  expect(filesIn(backupDir)).toEqual([`${data.page.id}.json`]);
  const backupPath = join(backupDir, `${data.page.id}.json`);
  const backupRow = JSON.parse(readFileSync(backupPath, 'utf8')) as Record<string, unknown>;
  expect(backupRow.id).toBe(data.page.id);
  expect(backupRow.slug).toBe(data.page.slug);
  expect(statSync(backupPath).mode & 0o777).toBe(0o600);
});

test('is idempotent when the timeline row and soft-delete already exist', async () => {
  const data = await seedFactPage({ suffix: 'idempotent' });
  const backupDir = join(testRoot, 'idempotent-backup');
  const first = await run(data.page, { apply: true, backupDir });
  const backupsAfterFirst = filesIn(backupDir);
  const second = await run(data.page, { apply: true, backupDir });

  expect(first.pages_moved).toBe(1);
  expect(second.pages_checked).toBe(1);
  expect(second.pages_moved).toBe(0);
  expect(second.pages_already_rows).toBe(1);
  expect(second.archive_created).toBe(0);
  expect(second.archive_reused).toBe(1);
  expect(second.failures).toBe(0);
  expect(await timelineRows(`client-fact-quotes/${data.page.id}`)).toHaveLength(1);
  expect(filesIn(backupDir)).toEqual(backupsAfterFirst);
});

test('rolls the whole page unit back when timeline read-back fails', async () => {
  const data = await seedFactPage({ suffix: 'rollback' });
  const backupDir = join(testRoot, 'rollback-backup');
  const result = await run(data.page, { apply: true, backupDir }, async (transactionEngine, context) => {
    await transactionEngine.executeRaw('UPDATE timeline_entries SET detail=$2 WHERE id=$1', [context.timelineId, 'changed before read-back']);
  });

  const deletedPage = await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
  const archivePage = await engine.getPage(`client-fact-quotes/${data.page.id}`, { sourceId: ARCHIVE_SOURCE, includeDeleted: true });
  const timeline = await timelineRows(`client-fact-quotes/${data.page.id}`);

  expect(result.pages_moved).toBe(0);
  expect(result.failures).toBe(1);
  expect(result.failure_slugs).toEqual([data.page.slug]);
  expect(result.failure_details).toHaveLength(1);
  expect(result.failure_details[0].slug).toBe(data.page.slug);
  expect(typeof result.failure_details[0].error).toBe('string');
  expect(result.failure_details[0].error.length).toBeGreaterThan(0);
  expect(result.failure_details[0].error).not.toContain('://');
  expect(archivePage).toBeNull();
  expect(timeline).toHaveLength(0);
  expect(deletedPage?.deleted_at).toBeNull();
  expect(filesIn(backupDir)).toEqual([`${data.page.id}.json`]);
});

test('skips privacy-sensitive pages without writing or backing them up', async () => {
  const data = await seedFactPage({
    suffix: 'privacy',
    compiledTruth: 'The patient diagnosis was discussed.',
  });
  const backupDir = join(testRoot, 'privacy-backup');
  const result = await run(data.page, { apply: true, backupDir });

  expect(result.pages_skipped_privacy).toBe(1);
  expect(result.privacy_skipped_slugs).toEqual([data.page.slug]);
  expect(result.pages_moved).toBe(0);
  expect(result.failures).toBe(0);
  expect(await engine.getPage(`client-fact-quotes/${data.page.id}`, { sourceId: ARCHIVE_SOURCE })).toBeNull();
  expect(await timelineRows(`client-fact-quotes/${data.page.id}`)).toHaveLength(0);
  expect(filesIn(backupDir)).toEqual([]);
});

test('dry-run predicts the migration without creating backups or rows', async () => {
  const data = await seedFactPage({ suffix: 'dry-run' });
  const backupDir = join(testRoot, 'dry-run-backup');
  const result = await run(data.page, { backupDir });

  expect(result.mode).toBe('dry-run');
  expect(result.pages_checked).toBe(1);
  expect(result.pages_moved).toBe(1);
  expect(result.archive_created).toBe(1);
  expect(result.failures).toBe(0);
  expect(await engine.getPage(`client-fact-quotes/${data.page.id}`, { sourceId: ARCHIVE_SOURCE })).toBeNull();
  expect(await timelineRows(`client-fact-quotes/${data.page.id}`)).toHaveLength(0);
  expect((await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeNull();
  expect(filesIn(backupDir)).toEqual([]);
});

test('reuses a matching existing archive quote', async () => {
  const data = await seedFactPage({ suffix: 'reuse' });
  const priorArchive = await seedArchiveRecord(data, `transcript-quotes/existing-${data.page.id}`);
  const result = await run(data.page, { apply: true, backupDir: join(testRoot, 'reuse-backup') });
  const rows = await timelineRows(priorArchive.slug);

  expect(result.pages_moved).toBe(1);
  expect(result.archive_created).toBe(0);
  expect(result.archive_reused).toBe(1);
  expect(result.failures).toBe(0);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.source_page_id).toBe(priorArchive.id);
  expect(await engine.getPage(priorArchive.slug, { sourceId: ARCHIVE_SOURCE })).not.toBeNull();
  expect(await engine.getPage(`client-fact-quotes/${data.page.id}`, { sourceId: ARCHIVE_SOURCE })).toBeNull();
});

test('reuses one archive quote across numeric and string offsets', async () => {
  const first = await seedFactPage({
    suffix: 'shared-offset-number',
    statement: 'Statement with numeric offset',
    quote: 'Shared quote across offset types',
    offsetSeconds: 37,
  });
  const second = await seedFactPage({
    suffix: 'shared-offset-string',
    companySlug: first.companySlug,
    sourceSlug: first.meetingSlug,
    statement: 'Statement with string offset',
    quote: first.quote,
    speaker: first.speaker,
    offsetSeconds: '37',
  });
  const result = await runMigrateClientFacts(engine, {
    apply: true,
    pageIds: [first.page.id, second.page.id],
    backupDir: join(testRoot, 'shared-offset-backup'),
  });
  const archives = await engine.executeRaw<{ id: number; slug: string }>(
    `SELECT id, slug FROM pages
      WHERE source_id=$1 AND type='source' AND compiled_truth=$2 AND deleted_at IS NULL
      ORDER BY id`,
    [ARCHIVE_SOURCE, first.quote],
  );

  expect(result.pages_moved).toBe(2);
  expect(result.archive_created).toBe(1);
  expect(result.archive_reused).toBe(1);
  expect(result.failures).toBe(0);
  expect(archives).toHaveLength(1);
  const archive = archives[0]!;
  const rows = await timelineRows(archive.slug);
  expect(rows).toHaveLength(2);
  expect(rows.every(row => row.source_page_id === archive.id)).toBe(true);
  expect(rows.map(row => row.summary).sort()).toEqual([
    'Statement with numeric offset',
    'Statement with string offset',
  ]);
  expect((await engine.getPage(first.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeTruthy();
  expect((await engine.getPage(second.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeTruthy();
});

test('keeps distinct statements as separate rows for one quote and archive', async () => {
  const first = await seedFactPage({
    suffix: 'distinct-statement-one',
    statement: 'Distinct statement one',
    quote: 'Shared quote with distinct statements',
    offsetSeconds: 41,
  });
  const second = await seedFactPage({
    suffix: 'distinct-statement-two',
    companySlug: first.companySlug,
    sourceSlug: first.meetingSlug,
    statement: 'Distinct statement two',
    quote: first.quote,
    speaker: first.speaker,
    offsetSeconds: first.offsetSeconds,
  });
  const result = await runMigrateClientFacts(engine, {
    apply: true,
    pageIds: [first.page.id, second.page.id],
    backupDir: join(testRoot, 'distinct-statements-backup'),
  });
  const archives = await engine.executeRaw<{ id: number; slug: string }>(
    `SELECT id, slug FROM pages
      WHERE source_id=$1 AND type='source' AND compiled_truth=$2 AND deleted_at IS NULL
      ORDER BY id`,
    [ARCHIVE_SOURCE, first.quote],
  );

  expect(result.pages_moved).toBe(2);
  expect(result.archive_created).toBe(1);
  expect(result.archive_reused).toBe(1);
  expect(result.failures).toBe(0);
  expect(archives).toHaveLength(1);
  const archive = archives[0]!;
  const rows = await timelineRows(archive.slug);
  expect(rows).toHaveLength(2);
  expect(rows.every(row => row.source_page_id === archive.id)).toBe(true);
  expect(rows.map(row => row.summary).sort()).toEqual([
    'Distinct statement one',
    'Distinct statement two',
  ]);
  expect((await engine.getPage(first.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeTruthy();
  expect((await engine.getPage(second.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeTruthy();
});

test('rolls back when a reused archive record attribution changes before read-back', async () => {
  const data = await seedFactPage({ suffix: 'attr-reuse' });
  const prior = await seedArchiveRecord(data, `transcript-quotes/attr-${data.page.id}`);
  const result = await run(data.page, { apply: true }, async (transactionEngine) => {
    await transactionEngine.executeRaw(
      `UPDATE pages
          SET frontmatter = jsonb_build_object('kind','transcript','source_slug','meetings/WRONG','speaker','WRONG','offset_seconds',999)
        WHERE source_id=$1 AND slug=$2`,
      [ARCHIVE_SOURCE, prior.slug],
    );
  });

  const factPage = await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
  const archivePage = await engine.getPage(prior.slug, { sourceId: ARCHIVE_SOURCE, includeDeleted: true });

  expect(result.failures).toBe(1);
  expect(result.pages_moved).toBe(0);
  expect(await timelineRows(prior.slug)).toHaveLength(0);
  expect(factPage?.deleted_at).toBeNull();
  expect(archivePage?.frontmatter).toEqual({
    kind: 'transcript',
    source_slug: data.meetingSlug,
    speaker: data.speaker,
    offset_seconds: data.offsetSeconds,
  });
});

test('rolls back when a newly created archive record loses attribution before read-back', async () => {
  const data = await seedFactPage({ suffix: 'attr-new' });
  const result = await run(data.page, { apply: true }, async (transactionEngine, context) => {
    await transactionEngine.executeRaw(
      `UPDATE pages SET frontmatter = jsonb_build_object('kind','transcript') WHERE source_id=$1 AND slug=$2`,
      [ARCHIVE_SOURCE, context.archiveSlug],
    );
  });

  const factPage = await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
  const archivePage = await engine.getPage(`client-fact-quotes/${data.page.id}`, {
    sourceId: ARCHIVE_SOURCE,
    includeDeleted: true,
  });

  expect(result.failures).toBe(1);
  expect(result.pages_moved).toBe(0);
  expect(archivePage).toBeNull();
  expect(await timelineRows(`client-fact-quotes/${data.page.id}`)).toHaveLength(0);
  expect(factPage?.deleted_at).toBeNull();
});

test('does not reuse an incomplete archive record', async () => {
  const data = await seedFactPage({ suffix: 'incomplete' });
  await engine.putPage(`transcript-quotes/incomplete-${data.page.id}`, {
    type: 'source',
    title: 'Incomplete',
    compiled_truth: data.quote,
    frontmatter: { kind: 'transcript' },
  }, { sourceId: ARCHIVE_SOURCE });
  const result = await run(data.page, { apply: true });

  const rows = await timelineRows(`client-fact-quotes/${data.page.id}`);

  expect(result.failures).toBe(0);
  expect(result.pages_moved).toBe(1);
  expect(result.archive_created).toBe(1);
  expect(result.archive_reused).toBe(0);
  expect(rows[0]?.source).toBe(`client-fact-quotes/${data.page.id}`);
});

test('dry-run matches apply for conflicting offsets on a shared quote', async () => {
  const first = await seedFactPage({
    suffix: 'dry-conflict-offset-number',
    statement: 'Same statement for conflicting offsets',
    quote: 'Shared quote with conflicting offsets',
    offsetSeconds: 37,
  });
  const second = await seedFactPage({
    suffix: 'dry-conflict-offset-string',
    companySlug: first.companySlug,
    sourceSlug: first.meetingSlug,
    statement: first.statement,
    quote: first.quote,
    speaker: first.speaker,
    offsetSeconds: '38',
  });
  const pageIds = [first.page.id, second.page.id];
  const backupDir = join(testRoot, 'dry-conflict-offset-backup');
  const dryRun = await runMigrateClientFacts(engine, { apply: false, pageIds, backupDir });
  const applied = await runMigrateClientFacts(engine, { apply: true, pageIds, backupDir });
  const expected = {
    pages_checked: 2,
    pages_moved: 1,
    failures: 1,
    archive_created: 1,
    archive_reused: 0,
  };

  expect(dryRun).toMatchObject(expected);
  expect(applied).toMatchObject(expected);
});

test('dry-run predicts one archive for numeric and string offsets with distinct statements', async () => {
  const first = await seedFactPage({
    suffix: 'dry-distinct-statement-number',
    statement: 'Planned statement one',
    quote: 'Shared quote with distinct planned statements',
    offsetSeconds: 37,
  });
  const second = await seedFactPage({
    suffix: 'dry-distinct-statement-string',
    companySlug: first.companySlug,
    sourceSlug: first.meetingSlug,
    statement: 'Planned statement two',
    quote: first.quote,
    speaker: first.speaker,
    offsetSeconds: '37',
  });
  const pageIds = [first.page.id, second.page.id];
  const backupDir = join(testRoot, 'dry-distinct-statements-backup');
  const timelineCountBefore = (await timelineRows()).length;
  const dryRun = await runMigrateClientFacts(engine, { apply: false, pageIds, backupDir });
  const archivesAfterDryRun = await engine.executeRaw<{ id: number; slug: string }>(
    `SELECT id, slug FROM pages
      WHERE source_id=$1 AND type='source' AND compiled_truth=$2 AND deleted_at IS NULL
      ORDER BY id`,
    [ARCHIVE_SOURCE, first.quote],
  );
  const expected = {
    pages_checked: 2,
    pages_moved: 2,
    archive_created: 1,
    archive_reused: 1,
    failures: 0,
  };

  expect(dryRun).toMatchObject(expected);
  expect(archivesAfterDryRun).toHaveLength(0);
  expect(await timelineRows()).toHaveLength(timelineCountBefore);

  const applied = await runMigrateClientFacts(engine, { apply: true, pageIds, backupDir });
  expect(applied).toMatchObject(expected);
});

test('dry-run rejects an existing timeline row without an archive record like apply', async () => {
  const data = await seedFactPage({ suffix: 'dry-orphan-row' });
  const company = await engine.getPage(data.companySlug, { sourceId: DEFAULT_SOURCE });
  const archiveSlug = `client-fact-quotes/${data.page.id}`;
  await engine.executeRaw(
    `INSERT INTO timeline_entries (page_id, date, source, summary, detail, source_page_id)
      VALUES ($1, '2026-11-20', $2, $3, $4, NULL)`,
    [company!.id, archiveSlug, data.statement, `${data.quote}\n\nSpeaker: ${data.speaker}\nOffset seconds: ${data.offsetSeconds}`],
  );

  const dryRun = await runMigrateClientFacts(engine, {
    apply: false,
    pageIds: [data.page.id],
    backupDir: join(testRoot, 'dry-orphan-backup'),
  });
  const expected = {
    pages_checked: 1,
    pages_moved: 0,
    failures: 1,
    archive_created: 0,
  };
  expect(dryRun).toMatchObject(expected);

  const applied = await runMigrateClientFacts(engine, {
    apply: true,
    pageIds: [data.page.id],
    backupDir: join(testRoot, 'dry-orphan-backup-apply'),
  });
  expect(applied).toMatchObject(expected);
  expect(await engine.getPage(archiveSlug, { sourceId: ARCHIVE_SOURCE, includeDeleted: true })).toBeNull();
  expect(await timelineRows(archiveSlug)).toHaveLength(1);
  expect((await engine.getPage(data.page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true }))?.deleted_at).toBeNull();
});

test('rejects JHC client pages without writing or backing them up', async () => {
  const data = await seedFactPage({ suffix: 'jhc', client: 'JHC Makler' });
  const backupDir = join(testRoot, 'jhc-backup');
  const result = await run(data.page, { apply: true, backupDir });

  expect(result.pages_rejected).toBe(1);
  expect(result.rejected_slugs).toEqual([data.page.slug]);
  expect(result.pages_moved).toBe(0);
  expect(result.failures).toBe(0);
  expect(await engine.getPage(`client-fact-quotes/${data.page.id}`, { sourceId: ARCHIVE_SOURCE })).toBeNull();
  expect(await timelineRows(`client-fact-quotes/${data.page.id}`)).toHaveLength(0);
  expect(filesIn(backupDir)).toEqual([]);
});

test('reads IDs from the copied page inventory and from an explicit ID list', () => {
  expect(parsePageIds('[{"id":"117463"},{"id":124254}]')).toEqual([117463, 124254]);
  expect(parsePageIds('12\n13\n12\n')).toEqual([12, 13]);
});
