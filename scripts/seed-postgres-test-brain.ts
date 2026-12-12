import type { BrainEngine } from '../src/core/engine.ts';
import { assertSafeE2eDatabaseUrl } from '../test/helpers/db-guard.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../test/helpers/legacy-embedding-config.ts';

const ITEM9_SOURCE_ID = 'item9-test';

const FIXTURE_PAGES = [
  { slug: 'notes/source', type: 'note', title: 'Synthetic source page' },
  { slug: 'people/target', type: 'person', title: 'Synthetic target page' },
  { slug: 'events/cause', type: 'event', title: 'Synthetic causal event' },
] as const;

/** Seed only fixed synthetic item 9 fixtures into an explicitly test-named database. */
export async function seedPostgresTestBrain(engine: BrainEngine): Promise<{
  source_id: string;
  source_page_id: number;
  target_page_id: number;
  caused_by_event: number;
}> {
  await engine.transaction(async tx => {
    await tx.setConfig('embedding_model', LEGACY_EMBEDDING_CONFIG.embedding_model);
    await tx.setConfig('embedding_dimensions', String(LEGACY_EMBEDDING_CONFIG.embedding_dimensions));
  });

  await engine.executeRaw(
    'INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING',
    [ITEM9_SOURCE_ID],
  );

  for (const page of FIXTURE_PAGES) {
    await engine.putPage(page.slug, {
      type: page.type,
      title: page.title,
      compiled_truth: `Synthetic item 9 fixture for ${page.slug}.`,
    }, { sourceId: ITEM9_SOURCE_ID });
  }

  const pageId = async (slug: string): Promise<number> => {
    const [row] = await engine.executeRaw<{ id: number }>(
      'SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug=$2',
      [ITEM9_SOURCE_ID, slug],
    );
    if (!row) throw new Error(`Synthetic item 9 fixture page is missing: ${ITEM9_SOURCE_ID}/${slug}`);
    return Number(row.id);
  };

  return {
    source_id: ITEM9_SOURCE_ID,
    source_page_id: await pageId('notes/source'),
    target_page_id: await pageId('people/target'),
    caused_by_event: await pageId('events/cause'),
  };
}

async function seedFromEnvironment(): Promise<void> {
  const databaseUrl = process.env.GBRAIN_TEST_POSTGRES_URL;
  if (!databaseUrl) throw new Error('Set GBRAIN_TEST_POSTGRES_URL to a disposable local Postgres test database.');
  assertSafeE2eDatabaseUrl(databaseUrl);

  const hostname = new URL(databaseUrl).hostname;
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
    throw new Error('Refusing to seed a non-local Postgres host.');
  }

  const { PostgresEngine } = await import('../src/core/postgres-engine.ts');
  const engine = new PostgresEngine();
  await engine.connect({ database_url: databaseUrl, poolSize: 2 });
  try {
    await engine.initSchema();
    const seeded = await seedPostgresTestBrain(engine);
    console.log(JSON.stringify({ seeded: true, source_id: seeded.source_id, pages: FIXTURE_PAGES.map(page => page.slug) }));
  } finally {
    await engine.disconnect();
  }
}

if (import.meta.main) {
  await seedFromEnvironment();
}
