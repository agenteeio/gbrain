import { assertSafeE2eDatabaseUrl } from './db-guard.ts';

/** Local Postgres target selection for the item 9 add_event acceptance files. */
export function item9PostgresUrl(): string | undefined {
  const url = process.env.GBRAIN_TEST_POSTGRES_URL;
  if (process.env.GBRAIN_TEST_ITEM9_RUN === '1' && !url) {
    throw new Error('Item 9 requires GBRAIN_TEST_POSTGRES_URL; refusing to run against PGLite.');
  }
  if (url) {
    assertSafeE2eDatabaseUrl(url);
    const hostname = new URL(url).hostname;
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
      throw new Error('Item 9 accepts only a local Postgres test database.');
    }
  }
  return url;
}

/** Restore the embedding identity before schema initialization on a reused test database. */
export async function ensureItem9EmbeddingConfig(engine: {
  executeRaw: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
}): Promise<void> {
  const [table] = await engine.executeRaw<{ present: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='config') AS present",
  );
  if (!table?.present) return;
  for (const [key, value] of [['embedding_model', 'openai:text-embedding-3-large'], ['embedding_dimensions', '1536']]) {
    await engine.executeRaw(
      'INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [key, value],
    );
  }
}
