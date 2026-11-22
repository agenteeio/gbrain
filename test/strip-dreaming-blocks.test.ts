/**
 * Contract: migrate every legacy dream marker into its deterministic fact row before removing it from compiled truth.
 * Regression: prose lookalikes, Related entities markers, privacy skips, missing rows, races, and failed read-backs must not lose or corrupt page text.
 * Existing coverage: dream-store tests exercise fact insertion, but not the strip tool's parser, backup, lock, or rollback behavior.
 * Production seam: the runner accepts a BrainEngine so the suite uses one in-memory PGLite engine and no live configuration.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';

type RunOptions = {
  apply: boolean;
  phase: 'migrate' | 'strip' | 'all';
  slug?: string;
  limit?: number;
  backupDir?: string;
};

type StripResult = {
  mode: 'dry-run' | 'apply';
  phase: 'migrate' | 'strip' | 'all';
  pages_checked: number;
  pages_migrated: number;
  facts_inserted: number;
  facts_already_rows: number;
  pages_skipped_privacy: number;
  pages_stripped: number;
  marker_lines_removed: number;
  failures: number;
  privacy_skipped_slugs: string[];
  failure_slugs: string[];
};

type DreamFact = { id: string; date: string; summary: string; source: string; quote: string };
type BackupFileSystemAdapter = {
  mkdirSync(path: string, options: { recursive: true; mode: number }): void;
  writeFileSync(path: string, data: string, options: { encoding: 'utf8'; flag: 'wx'; mode: number }): void;
  readFileSync(path: string): Uint8Array;
};
type StripDependencies = {
  backupFileSystem?: BackupFileSystemAdapter;
  afterPageTextWrite?: (engine: BrainEngine, slug: string) => Promise<void>;
};
type Runner = (engine: PGLiteEngine, options: RunOptions, dependencies?: StripDependencies) => Promise<StripResult>;
type StoreDreamRequest = (
  engine: PGLiteEngine,
  request: {
    run_id: string;
    pages: Array<{
      slug: string;
      title: string;
      type: string;
      facts: DreamFact[];
      references: Array<{ slug: string; title: string; context: string }>;
    }>;
    links: unknown[];
  },
) => Promise<{
  updated: string[];
  readbacks: unknown[];
  failures: unknown[];
  facts_inserted: number;
  readback_mismatches: number;
}>;

const toolPath = resolve(import.meta.dir, '../ops/dreaming/strip_dreaming_blocks.ts');
const writerPath = resolve(import.meta.dir, '../ops/dreaming/gbrain-dream-store.ts');
const coreModules = ['engine-factory', 'engine', 'config', 'import-file', 'markdown'] as const;

let engine: PGLiteEngine;
let runner: Runner | undefined;
let storeDreamRequest: StoreDreamRequest | undefined;
let testRoot: string;

function rewriteCoreImports(source: string, loaderDirectory: string): string {
  let result = source;
  for (const module of coreModules) {
    const localPath = resolve(import.meta.dir, `../src/core/${module}.ts`);
    let testSpecifier = relative(loaderDirectory, localPath);
    if (!testSpecifier.startsWith('.')) testSpecifier = `./${testSpecifier}`;
    result = result.replace(new RegExp(`(['"])[^'"]*/src/core/${module}\\.ts\\1`, 'g'), (_match, quote: string) => `${quote}${testSpecifier}${quote}`);
  }
  return result;
}

beforeAll(async () => {
  testRoot = mkdtempSync(join(import.meta.dir, '.strip-dreaming-test-'));
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();

  const loaderDirectory = mkdtempSync(join(dirname(toolPath), '.strip-dreaming-loader-'));
  const loaderPath = join(loaderDirectory, 'strip_dreaming_blocks.ts');
  const writerLoaderPath = join(loaderDirectory, 'gbrain-dream-store.ts');
  const originalHome = process.env.HOME;
  const isolatedHome = mkdtempSync(join(testRoot, 'home-'));
  process.env.HOME = isolatedHome;
  try {
    writeFileSync(writerLoaderPath, rewriteCoreImports(readFileSync(writerPath, 'utf8'), loaderDirectory), 'utf8');
    writeFileSync(loaderPath, rewriteCoreImports(readFileSync(toolPath, 'utf8'), loaderDirectory), 'utf8');
    const loadedWriter = await import(pathToFileURL(writerLoaderPath).href) as unknown as { storeDreamRequest?: unknown };
    if (typeof loadedWriter.storeDreamRequest !== 'function') throw new Error('missing dream store writer export');
    storeDreamRequest = loadedWriter.storeDreamRequest as StoreDreamRequest;
    const loaded = await import(pathToFileURL(loaderPath).href) as unknown as { runStripDreamingBlocks?: unknown };
    if (typeof loaded.runStripDreamingBlocks !== 'function') throw new Error('missing strip runner export');
    runner = loaded.runStripDreamingBlocks as Runner;
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    rmSync(isolatedHome, { recursive: true, force: true });
    rmSync(loaderDirectory, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(testRoot, { recursive: true, force: true });
}, 60_000);

function fact(id: string, summary = `Summary ${id}`, quote = `Evidence ${id}`): DreamFact {
  return { id, date: '2026-11-21', summary, source: 'archive/sessions/session-a', quote };
}

function marker(value: DreamFact): string {
  return `- **${value.date}** — ${value.summary} [Source: ${value.source}, 2026-11-21; evidence: “${value.quote}”] <!-- dream:${value.id} -->`;
}

async function seedPage(slug: string, body: string) {
  const title = slug.split('/').at(-1)!.replaceAll('-', ' ');
  const content = `---\ntype: company\ntitle: ${title}\n---\n\n# ${title}\n\n${body}`;
  const imported = await importFromContent(engine, slug, content, { sourceId: 'default', noEmbed: true, remote: false });
  expect(imported.status).toBe('imported');
  const page = await engine.getPage(slug, { sourceId: 'default' });
  expect(page).not.toBeNull();
  return page!;
}

async function seedPageTruth(slug: string, compiledTruth: string) {
  const imported = await importFromContent(
    engine,
    slug,
    '---\ntype: company\ntitle: P\n---\n\n' + compiledTruth,
    { sourceId: 'default', noEmbed: true, remote: false },
  );
  expect(imported.status).toBe('imported');
  const page = await engine.getPage(slug, { sourceId: 'default' });
  expect(page).not.toBeNull();
  return page!;
}

function run(options: Partial<RunOptions> = {}, dependencies?: StripDependencies): Promise<StripResult> {
  if (!runner) throw new Error('strip runner not loaded');
  return runner(engine, {
    apply: options.apply ?? false,
    phase: options.phase ?? 'all',
    ...(options.slug !== undefined ? { slug: options.slug } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.backupDir !== undefined ? { backupDir: options.backupDir } : {}),
  }, dependencies);
}

async function factRows(slug: string, id: string) {
  const sourceSession = `dream-cycle:${encodeURIComponent(slug)}:${encodeURIComponent(id)}`;
  return engine.executeRaw<{ id: number; source_session: string }>(
    'SELECT id, source_session FROM facts WHERE source_id=$1 AND source=$2 AND source_session=$3',
    ['default', 'dream-cycle', sourceSession],
  );
}

function backupFiles(directory: string): string[] {
  try { return readdirSync(directory).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

test('migrates a block under its own heading, backs it up, strips it, then finds nothing on rerun', async () => {
  const slug = 'companies/strip-own-section';
  const value = fact('own-section');
  const seeded = await seedPage(slug, `## Summary\nKeep this line.\n\n## Dreaming facts\nDated source observations; older entries do not supersede later facts.\n\n${marker(value)}\n\n## Related entities\n- [Neighbor](../neighbor.md) — Keep this reference. <!-- dream-ref:companies/neighbor -->`);
  const backupDir = join(testRoot, 'own-backup');

  const result = await run({ slug, apply: true, phase: 'all', backupDir });
  const page = await engine.getPage(slug, { sourceId: 'default' });
  const backups = backupFiles(backupDir);

  expect(result.pages_checked).toBe(1);
  expect(result.pages_migrated).toBe(1);
  expect(result.facts_inserted).toBe(1);
  expect(result.facts_already_rows).toBe(0);
  expect(result.pages_stripped).toBe(1);
  expect(result.marker_lines_removed).toBe(1);
  expect(result.failures).toBe(0);
  expect(page?.compiled_truth).not.toContain('<!-- dream:');
  expect(page?.compiled_truth).not.toContain('## Dreaming facts');
  expect(page?.compiled_truth).not.toContain('Dated source observations; older entries do not supersede later facts.');
  expect(page?.compiled_truth).toContain('Keep this line.');
  expect(page?.compiled_truth).toContain('Keep this reference. <!-- dream-ref:companies/neighbor -->');
  expect(backups).toEqual(['companies__strip-own-section.md']);
  expect(readFileSync(join(backupDir, backups[0]!), 'utf8')).toBe(seeded.compiled_truth);
  expect(await factRows(slug, value.id)).toHaveLength(1);

  const rerun = await run({ slug, apply: true, phase: 'all', backupDir });
  expect(rerun.pages_checked).toBe(0);
  expect(rerun.pages_migrated).toBe(0);
  expect(rerun.pages_stripped).toBe(0);
  expect(rerun.failures).toBe(0);
  expect(backupFiles(backupDir)).toHaveLength(1);
});

test('parses and strips marker lines appended under Related entities', async () => {
  const slug = 'companies/strip-related-entities';
  const value = fact('related-section');
  await seedPage(slug, `## Dreaming facts\nDated source observations; older entries do not supersede later facts.\n\n## Related entities\n- [Neighbor](../neighbor.md) — Keep this reference. <!-- dream-ref:companies/neighbor -->\n\n${marker(value)}`);

  const result = await run({ slug, apply: true, phase: 'all', backupDir: join(testRoot, 'related-backup') });
  const page = await engine.getPage(slug, { sourceId: 'default' });

  expect(result.pages_stripped).toBe(1);
  expect(result.marker_lines_removed).toBe(1);
  expect(result.failures).toBe(0);
  expect(await factRows(slug, value.id)).toHaveLength(1);
  expect(page?.compiled_truth).not.toContain('<!-- dream:');
  expect(page?.compiled_truth).not.toContain('## Dreaming facts');
  expect(page?.compiled_truth).toContain('Keep this reference. <!-- dream-ref:companies/neighbor -->');
});

test('does not match a heading quoted in prose', async () => {
  const slug = 'companies/strip-quoted-heading';
  const seeded = await seedPage(slug, 'The words “## Dreaming facts” appear inside this sentence.\n\n## Notes\nKeep this section.');
  const result = await run({ slug, apply: true, phase: 'all', backupDir: join(testRoot, 'quoted-backup') });
  const page = await engine.getPage(slug, { sourceId: 'default' });

  expect(result.pages_checked).toBe(0);
  expect(result.pages_stripped).toBe(0);
  expect(result.failures).toBe(0);
  expect(page?.compiled_truth).toBe(seeded.compiled_truth);
});

test('dry-run predicts inserts without calling the writer, creating backups, or changing page text', async () => {
  const slug = 'companies/strip-dry-run';
  const value = fact('dry-run');
  const seeded = await seedPage(slug, `## Dreaming facts\n${marker(value)}`);
  const backupDir = join(testRoot, 'dry-run-backup');

  const result = await run({ slug, phase: 'all', backupDir });
  const page = await engine.getPage(slug, { sourceId: 'default' });

  expect(result.mode).toBe('dry-run');
  expect(result.pages_migrated).toBe(1);
  expect(result.facts_inserted).toBe(1);
  expect(result.pages_stripped).toBe(1);
  expect(result.marker_lines_removed).toBe(1);
  expect(await factRows(slug, value.id)).toHaveLength(0);
  expect(page?.compiled_truth).toBe(seeded.compiled_truth);
  expect(backupFiles(backupDir)).toEqual([]);
});

test('does not strip a privacy-skipped page', async () => {
  const slug = 'companies/strip-sensitive';
  const value = fact('private-marker', 'Patient diagnosis was discussed', 'The medical record contains a diagnosis.');
  const seeded = await seedPage(slug, `## Dreaming facts\nDated source observations; older entries do not supersede later facts.\n\n${marker(value)}`);

  const result = await run({ slug, apply: true, phase: 'all', backupDir: join(testRoot, 'sensitive-backup') });
  const page = await engine.getPage(slug, { sourceId: 'default' });

  expect(result.pages_skipped_privacy).toBe(1);
  expect(result.privacy_skipped_slugs).toEqual([slug]);
  expect(result.pages_stripped).toBe(0);
  expect(result.marker_lines_removed).toBe(0);
  expect(page?.compiled_truth).toBe(seeded.compiled_truth);
  expect(await factRows(slug, value.id)).toHaveLength(0);
});

test('malformed marker lines fail closed and remain untouched', async () => {
  const slug = 'companies/strip-malformed';
  const seeded = await seedPage(slug, '## Dreaming facts\n- An unparseable marker <!-- dream:broken -->');

  const result = await run({ slug, apply: true, phase: 'all', backupDir: join(testRoot, 'malformed-backup') });
  const page = await engine.getPage(slug, { sourceId: 'default' });

  expect(result.failures).toBe(1);
  expect(result.failure_slugs).toEqual([slug]);
  expect(result.pages_stripped).toBe(0);
  expect(page?.compiled_truth).toBe(seeded.compiled_truth);
});

test('strip phase refuses a marker whose fact row is missing', async () => {
  const slug = 'companies/strip-missing-row';
  const seeded = await seedPage(slug, `## Dreaming facts\n${marker(fact('missing-row'))}`);

  const result = await run({ slug, apply: true, phase: 'strip', backupDir: join(testRoot, 'missing-row-backup') });
  const page = await engine.getPage(slug, { sourceId: 'default' });

  expect(result.failures).toBe(1);
  expect(result.failure_slugs).toEqual([slug]);
  expect(result.pages_stripped).toBe(0);
  expect(page?.compiled_truth).toBe(seeded.compiled_truth);
});

test('skips sensitive pages before strip-only and dry-run work is counted', async () => {
  const slug = 'companies/strip-private-phases';
  const value = fact('private-phase', 'Patient diagnosis was discussed', 'The medical record contains a diagnosis.');
  const seeded = await seedPage(
    slug,
    '## Dreaming facts\nDated source observations; older entries do not supersede later facts.\n\n' + marker(value),
  );

  const stripOnly = await run({ slug, apply: true, phase: 'strip', backupDir: join(testRoot, 'private-strip-backup') });
  const afterStripOnly = await engine.getPage(slug, { sourceId: 'default' });
  expect(stripOnly.pages_skipped_privacy).toBe(1);
  expect(stripOnly.privacy_skipped_slugs).toEqual([slug]);
  expect(stripOnly.facts_inserted).toBe(0);
  expect(stripOnly.pages_migrated).toBe(0);
  expect(stripOnly.pages_stripped).toBe(0);
  expect(stripOnly.marker_lines_removed).toBe(0);
  expect(stripOnly.failures).toBe(0);
  expect(afterStripOnly?.compiled_truth).toBe(seeded.compiled_truth);
  expect(await factRows(slug, value.id)).toHaveLength(0);

  const dryRun = await run({ slug, phase: 'all', backupDir: join(testRoot, 'private-dry-run-backup') });
  const afterDryRun = await engine.getPage(slug, { sourceId: 'default' });
  expect(dryRun.pages_skipped_privacy).toBe(1);
  expect(dryRun.privacy_skipped_slugs).toEqual([slug]);
  expect(dryRun.facts_inserted).toBe(0);
  expect(dryRun.pages_migrated).toBe(0);
  expect(dryRun.pages_stripped).toBe(0);
  expect(dryRun.marker_lines_removed).toBe(0);
  expect(dryRun.failures).toBe(0);
  expect(afterDryRun?.compiled_truth).toBe(seeded.compiled_truth);
  expect(await factRows(slug, value.id)).toHaveLength(0);
  expect(backupFiles(join(testRoot, 'private-dry-run-backup'))).toEqual([]);
});

test('preserves the final retained line ending when the dreaming section is at EOF', async () => {
  const slug = 'companies/strip-eof-line-ending';
  const exactMarker = '- **2026-11-21** — Safe fact [Source: archive/a, 2026-11-21; evidence: “Evidence”] <!-- dream:a -->';
  await seedPageTruth(slug, '# P\nKEEP\n## Dreaming facts\n' + exactMarker + '\n');

  const result = await run({ slug, apply: true, phase: 'all', backupDir: join(testRoot, 'eof-backup') });
  const page = await engine.getPage(slug, { sourceId: 'default' });

  expect(result.failures).toBe(0);
  expect(result.pages_stripped).toBe(1);
  expect(result.marker_lines_removed).toBe(1);
  expect(page?.compiled_truth).toBe('# P\nKEEP\n');
});

test('stores facts on a stripped page without changing its final line ending', async () => {
  const slug = 'companies/p-eof-then-facts';
  const exactMarker = '- **2026-11-21** — Safe fact [Source: archive/a, 2026-11-21; evidence: “Evidence”] <!-- dream:a -->';
  await seedPageTruth(slug, '# P\nKEEP\n## Dreaming facts\n' + exactMarker);

  const stripped = await run({ slug, apply: true, phase: 'all', backupDir: join(testRoot, 'eof-facts-backup') });
  const strippedPage = await engine.getPage(slug, { sourceId: 'default' });
  expect(stripped.failures).toBe(0);
  expect(strippedPage?.compiled_truth).toBe('# P\nKEEP\n');

  const writer = storeDreamRequest;
  if (!writer) throw new Error('dream store writer not loaded');
  const stored = await writer(engine, {
    run_id: 'eof-facts',
    pages: [{
      slug,
      title: strippedPage!.title,
      type: strippedPage!.type,
      facts: [{ id: 'b', date: '2026-11-21', summary: 'Second safe fact', source: 'archive/a', quote: 'Evidence' }],
      references: [],
    }],
    links: [],
  });
  const finalPage = await engine.getPage(slug, { sourceId: 'default' });

  expect(stored.facts_inserted).toBe(1);
  expect(stored.failures).toHaveLength(0);
  expect(stored.readback_mismatches).toBe(0);
  expect(finalPage?.compiled_truth).toBe('# P\nKEEP\n');
});

test('rejects a truncated backup before writing page text', async () => {
  const slug = 'companies/strip-truncated-backup';
  const value = fact('truncated-backup');
  const seeded = await seedPage(slug, '## Dreaming facts\n' + marker(value));
  const migration = await run({ slug, apply: true, phase: 'migrate' });
  expect(migration.failures).toBe(0);
  expect(await factRows(slug, value.id)).toHaveLength(1);

  let backupWrites = 0;
  let backupReads = 0;
  let pageWrites = 0;
  let retainedBytes = Buffer.from('TRUNCATED');
  const backupFileSystem: BackupFileSystemAdapter = {
    mkdirSync() {},
    writeFileSync() {
      backupWrites++;
      retainedBytes = Buffer.from('TRUNCATED');
    },
    readFileSync() {
      backupReads++;
      return retainedBytes;
    },
  };

  const originalTransaction = engine.transaction;
  const boundTransaction = engine.transaction.bind(engine);
  (engine as unknown as { transaction: typeof engine.transaction }).transaction = async callback => boundTransaction(async transactionEngine => {
    const originalPutPage = transactionEngine.putPage.bind(transactionEngine);
    (transactionEngine as unknown as { putPage: typeof transactionEngine.putPage }).putPage = async (...args) => {
      pageWrites++;
      return originalPutPage(...args);
    };
    return callback(transactionEngine);
  });
  try {
    const result = await run(
      { slug, apply: true, phase: 'strip', backupDir: join(testRoot, 'truncated-backup') },
      { backupFileSystem },
    );
    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(result.failures).toBe(1);
    expect(result.failure_slugs).toEqual([slug]);
    expect(result.pages_stripped).toBe(0);
    expect(backupWrites).toBe(1);
    expect(backupReads).toBe(1);
    expect(pageWrites).toBe(0);
    expect(page?.compiled_truth).toBe(seeded.compiled_truth);
  } finally {
    (engine as unknown as { transaction: typeof engine.transaction }).transaction = originalTransaction;
  }
});

test('replans after a concurrent page change instead of overwriting the new text', async () => {
  const slug = 'companies/strip-concurrent-change';
  const value = fact('concurrent-change');
  const seeded = await seedPage(slug, `## Dreaming facts\n${marker(value)}`);
  const migration = await run({ slug, apply: true, phase: 'migrate' });
  expect(migration.failures).toBe(0);
  expect(await factRows(slug, value.id)).toHaveLength(1);

  const originalTransaction = engine.transaction;
  const boundTransaction = engine.transaction.bind(engine);
  let changed = false;
  let transactionCalls = 0;
  (engine as unknown as { transaction: typeof engine.transaction }).transaction = async callback => {
    transactionCalls++;
    if (!changed) {
      changed = true;
      await engine.executeRaw(
        'UPDATE pages SET compiled_truth=$1 WHERE source_id=$2 AND slug=$3',
        [`${seeded.compiled_truth}\nConcurrent note retained.`, 'default', slug],
      );
    }
    return boundTransaction(callback);
  };
  try {
    const result = await run({ slug, apply: true, phase: 'strip', backupDir: join(testRoot, 'concurrent-backup') });
    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(transactionCalls).toBe(2);
    expect(result.pages_stripped).toBe(1);
    expect(result.failures).toBe(0);
    expect(page?.compiled_truth).toContain('Concurrent note retained.');
    expect(page?.compiled_truth).not.toContain('<!-- dream:');
  } finally {
    (engine as unknown as { transaction: typeof engine.transaction }).transaction = originalTransaction;
  }
});

test('rolls back the strip when a writer changes the page before the in-transaction read-back', async () => {
  const slug = 'companies/strip-concurrent-reference';
  const value = fact('concurrent-reference');
  const seeded = await seedPage(slug, '## Dreaming facts\n' + marker(value));
  const migration = await run({ slug, apply: true, phase: 'migrate' });
  expect(migration.failures).toBe(0);
  expect(await factRows(slug, value.id)).toHaveLength(1);
  const pageBeforeStrip = await engine.getPage(slug, { sourceId: 'default' });
  expect(pageBeforeStrip).not.toBeNull();
  const writer = storeDreamRequest;
  if (!writer) throw new Error('dream store writer not loaded');

  const originalTransaction = engine.transaction;
  const boundTransaction = engine.transaction.bind(engine);
  let stripTransactions = 0;
  let concurrentWriteDone = false;
  (engine as unknown as { transaction: typeof engine.transaction }).transaction = async callback => {
    stripTransactions++;
    return boundTransaction(callback);
  };
  try {
    const result = await run(
      { slug, apply: true, phase: 'strip', backupDir: join(testRoot, 'concurrent-reference-backup') },
      {
        afterPageTextWrite: async transactionEngine => {
          concurrentWriteDone = true;
          const writerEngine = Object.create(transactionEngine) as PGLiteEngine;
          writerEngine.transaction = async callback => callback(writerEngine);
          const writerResult = await writer(writerEngine, {
            run_id: 'strip-concurrent-reference',
            pages: [{
              slug,
              title: pageBeforeStrip!.title,
              type: pageBeforeStrip!.type,
              facts: [],
              references: [{ slug: 'companies/neighbor', title: 'Neighbor', context: 'Added concurrently' }],
            }],
            links: [],
          });
          expect(writerResult.updated).toContain(slug);
          expect(writerResult.readbacks).toHaveLength(1);
          expect(writerResult.failures).toHaveLength(0);
          const concurrentPage = await transactionEngine.getPage(slug, { sourceId: 'default' });
          expect(concurrentPage?.compiled_truth).toContain('<!-- dream-ref:companies/neighbor -->');
        },
      },
    );
    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(concurrentWriteDone).toBe(true);
    expect(stripTransactions).toBe(1);
    expect(result.failures).toBe(1);
    expect(result.failure_slugs).toEqual([slug]);
    expect(result.pages_stripped).toBe(0);
    expect(result.marker_lines_removed).toBe(0);
    expect(page?.compiled_truth).toBe(seeded.compiled_truth);
    expect(await factRows(slug, value.id)).toHaveLength(1);
    const backupDir = join(testRoot, 'concurrent-reference-backup');
    expect(backupFiles(backupDir)).toEqual(['companies__strip-concurrent-reference.md']);
    expect(readFileSync(join(backupDir, backupFiles(backupDir)[0]!), 'utf8')).toBe(seeded.compiled_truth);
  } finally {
    (engine as unknown as { transaction: typeof engine.transaction }).transaction = originalTransaction;
  }
});

test('rolls back the original page when the in-transaction read-back mismatches', async () => {
  const slug = 'companies/strip-readback-restore';
  const value = fact('readback-restore');
  const seeded = await seedPage(slug, `## Dreaming facts\nDated source observations; older entries do not supersede later facts.\n\n${marker(value)}`);
  const migration = await run({ slug, apply: true, phase: 'migrate' });
  expect(migration.failures).toBe(0);
  const backupDir = join(testRoot, 'readback-backup');

  let injected = false;
  const originalTransaction = engine.transaction;
  const boundTransaction = engine.transaction.bind(engine);
  (engine as unknown as { transaction: typeof engine.transaction }).transaction = async callback => boundTransaction(async transactionEngine => {
    const originalPutPage = transactionEngine.putPage.bind(transactionEngine);
    (transactionEngine as unknown as { putPage: typeof transactionEngine.putPage }).putPage = async (...args) => {
      const written = await originalPutPage(...args);
      injected = true;
      return written;
    };
    const originalGetPage = transactionEngine.getPage.bind(transactionEngine);
    (transactionEngine as unknown as { getPage: typeof transactionEngine.getPage }).getPage = async (...args) => {
      const page = await originalGetPage(...args);
      if (injected && page && !page.compiled_truth.includes('<!-- dream:')) {
        return { ...page, compiled_truth: page.compiled_truth + '\nreadback mismatch' };
      }
      return page;
    };
    return callback(transactionEngine);
  });
  try {
    const result = await run({ slug, apply: true, phase: 'strip', backupDir });
    const page = await engine.getPage(slug, { sourceId: 'default' });
    expect(injected).toBe(true);
    expect(result.failures).toBe(1);
    expect(result.failure_slugs).toEqual([slug]);
    expect(result.pages_stripped).toBe(0);
    expect(result.marker_lines_removed).toBe(0);
    expect(page?.compiled_truth).toBe(seeded.compiled_truth);
    expect(backupFiles(backupDir)).toEqual(['companies__strip-readback-restore.md']);
    expect(readFileSync(join(backupDir, backupFiles(backupDir)[0]!), 'utf8')).toBe(seeded.compiled_truth);
  } finally {
    (engine as unknown as { transaction: typeof engine.transaction }).transaction = originalTransaction;
  }
}, 60_000);
