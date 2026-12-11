import { afterAll, describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPreviewFixtureExecutor, type SummaryPreviewFixture } from '../ops/redesign/fixture-sql-executor.ts';
import { runPreviewFixture } from '../ops/redesign/preview-summary-cli.ts';
import { createSqlPreviewReader, readEvidence } from '../ops/redesign/preview-summary-reader.ts';
import { runSummaryPreview, type SummaryPreviewModelRequest } from '../ops/redesign/preview-summary.ts';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/redesign-summary-preview.json', import.meta.url));
const TRANSCRIPT_PATH = fileURLToPath(new URL('../proof/cli-six-inputs.txt', import.meta.url));
let assertions = 0;

function check(value: unknown, message: string): asserts value {
  assertions++;
  expect(value, message).toBeTruthy();
}

function equal<T>(actual: T, expected: T, message: string): void {
  assertions++;
  expect(actual, message).toEqual(expected);
}

async function fixture(): Promise<SummaryPreviewFixture> {
  return JSON.parse(await readFile(FIXTURE_PATH, 'utf8')) as SummaryPreviewFixture;
}

async function withExecutor<T>(input: SummaryPreviewFixture, callback: (executor: Awaited<ReturnType<typeof createPreviewFixtureExecutor>>['executor']) => Promise<T>): Promise<T> {
  const database = await createPreviewFixtureExecutor(input);
  try { return await callback(database.executor); }
  finally { await database.close(); }
}

function fact(input: SummaryPreviewFixture, id: number): Record<string, unknown> {
  const row = input.facts.find(candidate => candidate.id === id);
  if (!row) throw new Error(`missing_fixture_fact:${id}`);
  return row;
}

describe('read-only summary preview v4', () => {
  test('resolves a fact cause by exact event ID and owning page in one batch read', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      const cause = read.evidence.facts.find(row => row.id === 7);
      equal(cause?.caused_by_event, 7, 'fact pointer is projected');
      equal(cause?.source_page_id, 3001, 'direct source pointer is projected');
      check(read.evidence.citations.some(row => row.id === 'event:7'), 'cause has a typed event citation');
      const causeReads = executor.captures.filter(row => row.sql.includes('/* preview:causes */'));
      equal(causeReads.length, 1, 'all cause IDs use one extra read for the page');
      check(causeReads[0]!.sql.includes('te.id = ANY($1::int[])') && causeReads[0]!.sql.includes('te.page_id = $2'), 'cause SQL uses exact IDs and the owner page');
      equal(causeReads[0]!.params[1], 1000, 'cause lookup binds the page resolved by exact slug and source');
    });
  });

  test('holds a fact whose cause ID is missing or belongs to another page', async () => {
    const input = await fixture();
    fact(input, 7).caused_by_event = 31;
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      check(!read.evidence.facts.some(row => row.id === 7), 'unresolved fact never enters admitted evidence');
      check(read.refusals.some(row => row.code === 'cause_unresolved' && row.kind === 'cause_unresolved' && row.item_id === 7), 'unresolved cause is a typed hold');
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-a'], asOf: input.asOf, reader: createSqlPreviewReader(executor),
        model: () => input.model_outputs['clients/pilot-a'],
      });
      check(output.results[0]?.holds.some(row => row.kind === 'cause_unresolved' && row.reason === 'cause_unresolved'), 'typed cause hold reaches the result');
      check(output.results[0]?.holds.some(row => row.reason === 'unknown_citation'), 'the model cannot cite the withheld fact');
    });
  });

  test('reads 250 open facts in three producer-sized pages and records page counts', async () => {
    const input = await fixture();
    input.facts = input.facts.filter(row => row.entity_slug !== 'clients/pilot-a');
    for (let id = 8000; id < 8250; id++) {
      input.facts.push({
        id, source_id: 'default', entity_slug: 'clients/pilot-a', fact: `Synthetic open fact ${id}`,
        kind: 'state', visibility: 'world', source: 'fixture', valid_from: '2025-10-01T00:00:00Z',
        valid_until: null, expired_at: null, superseded_by: null, source_page_id: 3001,
        caused_by_event: 7, attributed_to: null,
      });
    }
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      equal(read.evidence.facts.length, 250, 'all open facts are admitted');
      equal(read.evidence.fact_read.rows_seen, 250, 'seen count includes every row');
      equal(read.evidence.fact_read.page_sizes, [100, 100, 50], 'producer cap controls page size and termination');
      check(read.evidence.facts.some(row => row.id === 8000), 'oldest ID from the third page is retained');
      equal(executor.captures.filter(row => row.sql.includes('/* preview:facts */')).length, 3, 'three producer-sized fact reads were issued');
    });
  });

  test('holds the whole input at the 20-page safety cap instead of summarizing a partial read', async () => {
    const input = await fixture();
    input.facts = input.facts.filter(row => row.entity_slug !== 'clients/pilot-a');
    for (let id = 9000; id < 11000; id++) {
      input.facts.push({ id, source_id: 'default', entity_slug: 'clients/pilot-a', fact: `Open fact ${id}`,
        kind: 'state', visibility: 'world', source: 'fixture', valid_from: '2025-01-01T00:00:00Z',
        valid_until: null, expired_at: null, superseded_by: null, source_page_id: 3001, caused_by_event: 7 });
    }
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      check(read.refusals.some(row => row.code === 'fact_page_cap'), 'page cap produces a typed hold');
      equal(read.evidence.fact_read.page_sizes.length, 20, 'reader stops at twenty pages');
      const output = await runSummaryPreview({ slugs: ['clients/pilot-a'], asOf: input.asOf,
        reader: createSqlPreviewReader(executor), model: () => input.model_outputs['clients/pilot-a'] });
      equal(output.results[0]?.status, 'held', 'partial facts never reach the model');
    });
  });

  test('filters protected body text from baseline and model payload, with injectable filters', async () => {
    const input = await fixture();
    await withExecutor(input, async executor => {
      let modelInput: SummaryPreviewModelRequest | null = null;
      const output = await runSummaryPreview({
        slugs: ['clients/pilot-a'], asOf: input.asOf,
        reader: createSqlPreviewReader(executor),
        model: request => { modelInput = request; return input.model_outputs['clients/pilot-a']; },
      });
      check(!output.results[0]!.original!.summary.includes('PRIVATE_FACT_SENTINEL_DO_NOT_LEAK'), 'baseline excludes private fact text');
      check(!output.results[0]!.original!.summary.includes('TAKES_SENTINEL_DO_NOT_LEAK'), 'baseline excludes takes text');
      const capturedModelInput = JSON.stringify(modelInput);
      check(!capturedModelInput.includes('PRIVATE_FACT_SENTINEL_DO_NOT_LEAK'), 'private fact text never reaches model input');
      check(!capturedModelInput.includes('TAKES_SENTINEL_DO_NOT_LEAK'), 'takes text never reaches model input');
      check(!modelInput!.payload.facts.some(row => row.id === 700), 'private fact row is excluded by SQL and code');
      const factSql = executor.captures.find(row => row.sql.includes('/* preview:facts */'))?.sql ?? '';
      check(factSql.includes("visibility = 'world'"), 'fact SQL excludes non-public visibility before rows reach the reader');

      let visibilityCalls = 0;
      let takesCalls = 0;
      await readEvidence(executor, 'clients/pilot-a', input.asOf, {
          visibilityFilter: body => { visibilityCalls++; return body; },
          takesFenceStripper: body => { takesCalls++; return body; },
      });
      check(visibilityCalls > 0 && takesCalls > 0, 'body filters are injected and used by the reader');
    });
  });

  test('returns one typed capability hold for an executor missing pilot pointer columns', async () => {
    const input = await fixture();
    input.missing_columns = ['facts.caused_by_event'];
    await withExecutor(input, async executor => {
      const read = await readEvidence(executor, 'clients/pilot-a', input.asOf);
      equal(read.refusals.length, 1, 'missing schema produces one refusal for the input');
      equal(read.refusals[0]?.code, 'capability_missing', 'missing pointer is a typed capability hold');
      const output = await runSummaryPreview({ slugs: ['clients/pilot-a'], asOf: input.asOf,
        reader: createSqlPreviewReader(executor), model: () => { throw new Error('model_must_not_run'); } });
      equal(output.results[0]?.status, 'held', 'capability refusal holds the result without calling the model');
    });
  });

  test('normalizes offset-equivalent cutoffs and binds the same UTC instant in SQL', async () => {
    const input = await fixture();
    const offset = '2026-02-28T22:00:00-02:00';
    const utc = '2026-03-01T00:00:00Z';
    const utcInstant = '2026-03-01T00:00:00.000Z';
    const left = await withExecutor(input, executor => readEvidence(executor, 'clients/pilot-f', offset));
    const right = await withExecutor(input, executor => readEvidence(executor, 'clients/pilot-f', utc));
    equal(left.evidence, right.evidence, 'equivalent UTC instants produce identical evidence');
    await withExecutor(input, async executor => {
      await readEvidence(executor, 'clients/pilot-f', offset);
      const timedReads = executor.captures.filter(row => row.sql.includes('/* preview:page-body */')
        || row.sql.includes('/* preview:facts */') || row.sql.includes('/* preview:linked-pages */'));
      check(timedReads.some(row => row.params.some(value => value instanceof Date && value.toISOString() === utcInstant)), 'SQL binds one normalized UTC instant');
      check(timedReads.every(row => row.params.every(value => valueIsUtc(value, utcInstant))), 'all instant bindings agree');
    });
  });

  test('preserves typed citations and the six-input --fixture CLI transcript', async () => {
    const fixtureData = await fixture();
    const replay = await runPreviewFixture(FIXTURE_PATH, TRANSCRIPT_PATH);
    equal(replay.report.results.length, 6, 'fixture pipeline returns one result per input');
    equal(replay.report.counts.input, 6, 'fixture reports six inputs');
    equal(replay.report.counts.input, replay.report.counts.drafted + replay.report.counts.drafted_with_holds + replay.report.counts.held, 'page states reconcile');
    check(replay.report.results.some(row => row.status === 'drafted'), 'fixture has a drafted result');
    check(replay.report.results.some(row => row.status === 'drafted_with_holds'), 'fixture has a mixed result');
    check(replay.report.results.some(row => row.status === 'held'), 'fixture has a held result');
    equal(replay.report.results[0]?.draft?.statements[0]?.provenance.map(row => row.id), ['fact:7', 'event:7'], 'citations retain typed IDs');
    const fileText = await readFile(TRANSCRIPT_PATH, 'utf8');
    check(JSON.parse(fileText).report.results.length === 6, 'CLI transcript file contains six results');
    check(!fileText.includes('PRIVATE_FACT_SENTINEL_DO_NOT_LEAK') && !fileText.includes('TAKES_SENTINEL_DO_NOT_LEAK'), 'transcript does not contain protected body text');

    const child = spawnSync('bun', ['--no-install', 'ops/redesign/preview-summary-cli.ts', '--fixture'], { cwd: process.cwd(), encoding: 'utf8' });
    equal(child.status, 0, 'exact documented CLI command exits cleanly');
    const stdout = JSON.parse(child.stdout) as { report: { results: unknown[] } };
    equal(stdout.report.results.length, 6, 'CLI prints all six results');
    check(fixtureData.slugs.length === 6, 'fixture contains six generic pilot-like pages');
    const firstCitation = replay.report.results[0]?.draft?.statements[0]?.provenance[0]?.row;
    equal(firstCitation?.kind === 'fact' ? firstCitation.set_by : undefined, null, 'setter remains nullable');
  });
});

function valueIsUtc(value: unknown, expected: string): boolean {
  return !(value instanceof Date) || value.toISOString() === expected;
}

afterAll(() => process.stdout.write(`[redesign-summary-preview] assertions=${assertions}\n`));
