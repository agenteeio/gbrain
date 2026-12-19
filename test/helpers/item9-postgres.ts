import { assertSafeE2eDatabaseUrl } from './db-guard.ts';

/** Local Postgres target selection for the item 9 add_event acceptance files. */
export function item9PostgresUrl(): string | undefined {
  const url = process.env.GBRAIN_TEST_POSTGRES_URL;
  if (process.env.GBRAIN_TEST_ITEM9_RUN === '1' && !url) {
    throw new Error('Item 9 requires GBRAIN_TEST_POSTGRES_URL; refusing to run against PGLite.');
  }
  if (url) {
    assertSafeE2eDatabaseUrl(url);
  }
  return url;
}
