import { afterAll, beforeAll, describe, test } from 'bun:test';
import { getEngine, hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { assertRedesignEventReadFiltering } from '../helpers/redesign-event-reads.ts';

const d = hasDatabase() ? describe : describe.skip;

beforeAll(async () => {
  if (!hasDatabase()) return;
  await setupDB();
}, 60_000);

afterAll(async () => {
  if (!hasDatabase()) return;
  await teardownDB();
}, 60_000);

d('redesign timeline event reads on Postgres', () => {
  test('checks all page pointers before ordering and limits, including current readers and proactive eligibility', async () => {
    await assertRedesignEventReadFiltering(getEngine());
  }, 60_000);
});
