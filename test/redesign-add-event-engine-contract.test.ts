/** Source-level checks that remain runnable in host copies missing engine dependencies. */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { item9PostgresUrl } from './helpers/item9-postgres.ts';

const ROOT = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const engineSource = read('src/core/engine.ts');
const engineSqlSource = read('src/core/engine-sql/timeline.ts');
const wrapperSource = read('src/core/timeline-event-entry.ts');
const pgliteSource = read('src/core/pglite-engine.ts');
const postgresSource = read('src/core/postgres-engine.ts');
const timelineOpsSource = read('src/core/ops/timeline.ts');
const seedScriptPath = join(ROOT, 'scripts/seed-postgres-test-brain.ts');

item9PostgresUrl();

describe('addEventEntry acceptance source contracts', () => {
  test('acceptance 1: typed input/output and timeline readback id', () => {
    expect(engineSource).toContain('addEventEntry(params: AddEventEntryParams, ctx: AddEventEntryContext)');
    expect(wrapperSource).toContain('live?: boolean;');
    expect(wrapperSource).toContain('Promise<AddEventEntryResult>');
    expect(engineSqlSource).toContain('RETURNING id');
    expect(engineSqlSource).toContain('source_page_id: Number(dedupExisting.source_page_id)');
  });

  test('acceptance 2: repeat and concurrent dedup resolve the stored row', () => {
    expect(engineSqlSource).toContain('ON CONFLICT DO NOTHING');
    expect(engineSqlSource).toContain('timelineDedupRow(exec, target.id, params.date, summary, source)');
    expect(engineSqlSource).toContain('const racedDedup = await timelineDedupRow');
    expect(engineSqlSource).toContain('inserted: false, id: Number(racedDedup.id)');
  });

  test('acceptance 3: typed validation holds precede insertion', () => {
    for (const code of ['cross_source_refused', 'source_missing', 'page_missing', 'date_invalid', 'event_page_missing']) {
      expect(engineSqlSource).toContain(`code: '${code}'`);
    }
    expect(engineSqlSource.indexOf("if (!sourcePage) return { code: 'source_missing'"))
      .toBeLessThan(engineSqlSource.indexOf('const [inserted]'));
  });

  test('acceptance 4: private lineage and input reader/folder scope stay fenced', () => {
    expect(engineSqlSource).toContain('gbrain_access_origin_restricted');
    expect(engineSqlSource).toContain('ownerOnlyPageSql');
    expect(engineSqlSource).toContain('isPrivacyPrivatePage');
    expect(engineSqlSource).toContain('isPrivacyDerivationPrivate');
    expect(engineSqlSource).toContain('subset(inputRules, targetRules)');
    expect(engineSqlSource).toContain('subset(targetReaders, page.page_readers)');
    expect(engineSqlSource).toContain('hasReadableBy(page.frontmatter)');
  });

  test('acceptance 5: event-date collisions and changed pointers have typed holds', () => {
    expect(engineSqlSource).toContain("code: 'event_date_taken'");
    expect(engineSqlSource).toContain("code: 'existing_row_differs'");
    expect(engineSqlSource).toContain('if (racedEvent && racedEvent.id !== racedDedup?.id) return eventDateTaken()');
    expect(engineSqlSource).toContain('if (!matchingPointers(racedDedup, sourcePage.id, eventPageId))');
  });

  test('acceptance 6: managed and unmanaged paths stamp explicit attribution/trust', () => {
    expect(wrapperSource).toContain('engine.transaction(async tx =>');
    expect(wrapperSource).toContain("readManagedMode(tx, { lock: 'share' })");
    expect(wrapperSource).toContain('withCoordinatedWrite(tx, [sourceId], write, attribution)');
    expect(wrapperSource).toContain('withWriteAttribution(tx, attribution, write)');
    expect(wrapperSource).toContain('trust: ctx.trust');
    expect(wrapperSource).toContain('engine.addEventEntry(params, { ...ctx, live: true })');
    expect(wrapperSource).toContain('if (ctx.managed) return Promise.resolve(liveModeHold)');
    expect(wrapperSource).toContain('local add_event doorway');
    expect(wrapperSource).toContain('if (error === managedModeHold)');
  });

  test('acceptance 7: Postgres and saved PGLite require the explicit unmanaged live path', () => {
    expect(pgliteSource).toContain('!this._savedConfig?.database_path || (ctx.live === true && !ctx.managed)');
    expect(postgresSource).toContain('ctx.live === true && !ctx.managed');
    expect(wrapperSource.indexOf('if (!fixtureAllowed)')).toBeLessThan(wrapperSource.indexOf('engine.transaction(async tx =>'));
    expect(wrapperSource).toContain('unmanaged local Postgres or on-disk PGLite brains through the live path');
    expect(engineSqlSource).toContain('export async function addTimelineEntry(');
  });

  test('item 9: Postgres TEST brain seed is synthetic and add_event has one live wiring', () => {
    expect(existsSync(seedScriptPath)).toBe(true);
    const seedScript = readFileSync(seedScriptPath, 'utf8');
    expect(seedScript).toContain('item9-test');
    expect(seedScript).toContain('events/');
    expect(seedScript).not.toMatch(/client[_ -]name|private|credentials/i);

    expect(timelineOpsSource).toContain("name: 'add_event'");
    expect(timelineOpsSource).toContain('caused_by_event');
    expect(timelineOpsSource.match(/addEventLive\s*\(/g) ?? []).toHaveLength(1);
  });
});
