if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required for the local add_event Postgres lane.');
}

process.env.GBRAIN_TEST_POSTGRES_URL = process.env.DATABASE_URL;
process.env.GBRAIN_TEST_ITEM9_RUN = '1';

await import('../redesign-add-event-live.test.ts');
export {};
