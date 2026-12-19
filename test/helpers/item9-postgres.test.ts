import { expect, test } from 'bun:test';
import { item9PostgresUrl } from './item9-postgres.ts';
import { withEnv } from './with-env.ts';

test('item 9 accepts guarded Docker Compose Postgres test hosts', async () => {
  for (const host of ['postgres-1', 'pgbouncer']) {
    const url = `postgresql://postgres:postgres@${host}:5432/gbrain_test`;
    await withEnv({ GBRAIN_TEST_POSTGRES_URL: url, GBRAIN_TEST_ITEM9_RUN: '1' }, async () => {
      expect(item9PostgresUrl()).toBe(url);
    });
  }
});
