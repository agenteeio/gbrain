import assert from 'node:assert/strict';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { withWriteTrust } from '../../src/core/persistence/context.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';

const ALPHA = 'redesign-alpha';
const BETA = 'redesign-beta';
const GAMMA = 'redesign-gamma';
const OWNER = 'people/redesign-event-reader';

async function source(engine: BrainEngine, id: string): Promise<void> {
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
}

async function page(engine: BrainEngine, sourceId: string, slug: string, readers?: string[]): Promise<number> {
  await source(engine, sourceId);
  const pageReaders = readers?.map(reader => reader.startsWith('member:') || reader.startsWith('group:') ? reader : `member:${reader}`) ?? null;
  const rows = await engine.executeRaw<{ id: number | string }>(`INSERT INTO pages
    (source_id, slug, type, title, compiled_truth, frontmatter, page_readers)
    VALUES ($1, $2, 'note', $2, '', $3::text::jsonb, $4::text[]) RETURNING id`,
  [sourceId, slug, JSON.stringify(readers ? { readable_by: readers } : {}), pageReaders]);
  const id = Number(rows[0]?.id);
  assert(Number.isSafeInteger(id) && id > 0, `page ${sourceId}/${slug} receives a database id`);
  return id;
}

async function event(
  engine: BrainEngine,
  pageId: number,
  date: string,
  summary: string,
  pointers: { source_page_id?: number | null; caused_by_event?: number | null; event_page_id?: number | null } = {},
): Promise<number> {
  const rows = await engine.executeRaw<{ id: number | string }>(`INSERT INTO timeline_entries
    (page_id, date, source, summary, detail, source_page_id, caused_by_event, event_page_id)
    VALUES ($1, $2::date, 'fixture', $3, '', $4, $5, $6) RETURNING id`,
  [pageId, date, summary, pointers.source_page_id ?? null, pointers.caused_by_event ?? null, pointers.event_page_id ?? null]);
  const id = Number(rows[0]?.id);
  assert(Number.isSafeInteger(id) && id > 0, `timeline row ${summary} receives a database id`);
  return id;
}

type TimelineReadScope = NonNullable<Parameters<BrainEngine['getTimeline']>[1]>;

function readScope(provenanceSourceIds: string[], extra: Partial<TimelineReadScope> = {}): TimelineReadScope {
  return {
    sourceId: ALPHA,
    provenanceSourceIds,
    excludePrivate: true,
    enforceCallerPageAccess: true,
    ...extra,
  };
}

/** Shared real-database regression for PGLite and Postgres timeline reads. */
export async function assertRedesignEventReadFiltering(engine: BrainEngine): Promise<void> {
  await source(engine, ALPHA);
  await source(engine, BETA);
  await source(engine, GAMMA);
  const ownerId = await page(engine, ALPHA, OWNER);
  const alphaPointer = await page(engine, ALPHA, 'notes/alpha-pointer');
  const betaPointer = await page(engine, BETA, 'notes/beta-pointer');
  const betaMixedPointer = await page(engine, BETA, 'notes/beta-mixed-pointer');
  const gammaPointer = await page(engine, GAMMA, 'notes/gamma-pointer');
  const gonePointer = await page(engine, ALPHA, 'notes/gone-pointer');
  const alicePointer = await page(engine, ALPHA, 'notes/alice-pointer', ['alice-example']);
  const restrictedOwner = await page(engine, ALPHA, 'people/redesign-restricted-owner', ['alice-example']);
  const betaOwnerId = await page(engine, BETA, OWNER);
  const crossSourceIds = [
    await event(engine, ownerId, '2026-06-18', 'HIDDEN_SOURCE_POINTER', { source_page_id: betaPointer }),
    await event(engine, ownerId, '2026-06-18', 'HIDDEN_CAUSE_PAGE_POINTER', { caused_by_event: betaPointer }),
    await event(engine, ownerId, '2026-06-18', 'HIDDEN_EVENT_PAGE_POINTER', { event_page_id: betaPointer }),
    await event(engine, ownerId, '2026-06-18', 'HIDDEN_MIXED_POINTERS', { source_page_id: alphaPointer, event_page_id: betaMixedPointer }),
    await event(engine, ownerId, '2026-06-18', 'HIDDEN_MISSING_POINTER', { source_page_id: 2_000_000_001 }),
    await event(engine, ownerId, '2026-06-18', 'HIDDEN_ARCHIVED_POINTER', { event_page_id: gammaPointer }),
    await event(engine, ownerId, '2026-06-18', 'HIDDEN_DELETED_POINTER', { source_page_id: gonePointer }),
  ];
  await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [gonePointer]);
  await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [GAMMA]);

  const dateHidden = await event(engine, ownerId, '2026-06-15', 'HIDDEN_DATE_BEFORE_LIMIT', { event_page_id: betaPointer });
  const visibleNull = await event(engine, ownerId, '2026-06-18', 'VISIBLE_NULL_POINTERS');
  const visibleSameSource = await event(engine, ownerId, '2026-06-18', 'VISIBLE_SAME_SOURCE', { source_page_id: alphaPointer });
  const sinceHidden = await event(engine, ownerId, '2025-01-01', 'HIDDEN_SINCE_FIRST', { source_page_id: betaPointer });
  const sinceVisible = await event(engine, ownerId, '2025-01-02', 'VISIBLE_SINCE_FALLBACK');
  const anniversaryVisible = await event(engine, ownerId, '2025-07-01', 'VISIBLE_ANNIVERSARY_FALLBACK');
  const anniversaryHidden = await event(engine, ownerId, '2026-07-01', 'HIDDEN_ANNIVERSARY', { caused_by_event: betaPointer });
  const latestHidden = await event(engine, ownerId, '2026-07-02', 'HIDDEN_BEFORE_LIMIT', { event_page_id: betaPointer });
  const seenVisible = await event(engine, ownerId, '2026-06-30', 'VISIBLE_LAST_SEEN_FALLBACK');
  const seenHidden = await event(engine, ownerId, '2026-07-01', 'HIDDEN_LAST_SEEN', { event_page_id: betaPointer });
  const otherOwnerId = await page(engine, ALPHA, 'people/redesign-other-owner');
  await engine.executeRaw(`UPDATE pages
    SET frontmatter = $1::text::jsonb WHERE id = $2`, [JSON.stringify({ event: { who: [OWNER] } }), betaPointer]);
  const seenEventPointerHidden = await event(engine, otherOwnerId, '2026-07-03', 'HIDDEN_LAST_SEEN_EVENT_PAGE_ARM', { event_page_id: betaPointer });
  const restrictedOwnerEvent = await event(engine, restrictedOwner, '2026-06-22', 'OWNER_PAGE_READER_CONTROL');

  const narrow = readScope([ALPHA]);
  const narrowTimeline = await engine.getTimeline(OWNER, { ...narrow, limit: 1 });
  assert.deepEqual(narrowTimeline.map(row => row.id), [seenVisible], 'getTimeline filters hidden rows before its limit');
  assert(!narrowTimeline.some(row => crossSourceIds.includes(Number(row.id)) || Number(row.id) === latestHidden || Number(row.id) === seenHidden));

  const emptyProvenanceTimeline = await engine.getTimeline(OWNER, {
    ...narrow, provenanceSourceIds: [], after: '2026-06-18', before: '2026-06-18',
  });
  assert.deepEqual(emptyProvenanceTimeline.map(row => row.summary), ['VISIBLE_NULL_POINTERS'],
    'an explicit empty provenance grant withholds rows with any page pointer');
  const legacyEmptyOwnerScope = await engine.getTimeline(OWNER, {
    sourceIds: [], after: '2026-06-18', before: '2026-06-18',
  });
  assert(legacyEmptyOwnerScope.some(row => row.summary === 'HIDDEN_SOURCE_POINTER'),
    'an empty legacy owner sourceIds scope retains its unscoped behavior');

  const broad = readScope([ALPHA, BETA]);
  const authorized = await engine.getTimeline(OWNER, { ...broad, after: '2026-06-18', before: '2026-06-18' });
  assert(authorized.some(row => Number(row.id) === crossSourceIds[0]), 'the provenance grant admits a live beta pointer');
  assert(!authorized.some(row => Number(row.id) === crossSourceIds[5]), 'an archived pointer source remains hidden');

  const onDate = await engine.getTimelineForDate('2026-06-18', { ...narrow, week: true, limit: 1 });
  const onDateSummaries = onDate.map(row => row.summary);
  assert.deepEqual(onDateSummaries, ['VISIBLE_NULL_POINTERS'], 'getTimelineForDate filters the earliest hidden row before its limit');
  assert(!onDateSummaries.includes('VISIBLE_SAME_SOURCE'));
  assert(!onDateSummaries.some(summary => [
    'HIDDEN_SOURCE_POINTER', 'HIDDEN_CAUSE_PAGE_POINTER', 'HIDDEN_EVENT_PAGE_POINTER',
    'HIDDEN_MIXED_POINTERS', 'HIDDEN_MISSING_POINTER', 'HIDDEN_ARCHIVED_POINTER', 'HIDDEN_DELETED_POINTER',
  ].includes(summary)), 'all three pointers and mixed pointers are checked');
  assert(!onDateSummaries.includes('HIDDEN_DATE_BEFORE_LIMIT'));
  assert.notEqual(visibleNull, visibleSameSource);

  const emptyProvenanceChronicle = await engine.getTimelineForDate('2026-06-18', {
    ...narrow, provenanceSourceIds: [],
  });
  assert.deepEqual(emptyProvenanceChronicle.map(row => row.summary), ['VISIBLE_NULL_POINTERS'],
    'chronicle reads fail closed for an explicit empty provenance grant');

  const since = await engine.getSince('2025-01-01', { ...narrow, limit: 1 });
  assert.deepEqual(since.map(row => row.summary), ['VISIBLE_SINCE_FALLBACK'], 'getSince filters before its limit');
  assert.equal(Number(since[0]?.page_id), ownerId);
  assert.notEqual(sinceHidden, sinceVisible);

  const onThisDay = await engine.getOnThisDay({ ...narrow, date: '2027-07-01', limit: 1 });
  assert.deepEqual(onThisDay.map(row => row.summary), ['VISIBLE_ANNIVERSARY_FALLBACK'], 'getOnThisDay filters before its limit');
  assert.notEqual(anniversaryVisible, anniversaryHidden);

  const lastSeen = await engine.getLastSeen(OWNER, { ...narrow, asof: '2027-01-01' });
  assert.equal(lastSeen.last_date, '2026-06-30', 'getLastSeen uses the next eligible row after a hidden latest row');
  assert.notEqual(seenVisible, seenHidden);
  assert.notEqual(seenEventPointerHidden, seenHidden, 'the event-page who arm has its own hidden candidate');

  const aliceOwnerRead = withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true, restricted: true, applyRemoteReadPolicy: true },
    () => engine.getTimeline('people/redesign-restricted-owner', { ...narrow, after: '2026-06-22', before: '2026-06-22' }));
  const bobOwnerRead = withCallerAccess({ identity: ['member:bob-example'], hidePrivate: true, restricted: true, applyRemoteReadPolicy: true },
    () => engine.getTimeline('people/redesign-restricted-owner', { ...narrow, after: '2026-06-22', before: '2026-06-22' }));
  assert((await aliceOwnerRead).some(row => Number(row.id) === restrictedOwnerEvent), 'the current owner-page reader can inspect its timeline');
  assert(!(await bobOwnerRead).some(row => Number(row.id) === restrictedOwnerEvent), 'an excluded owner-page reader cannot inspect its timeline');

  const flaggedFallback = await event(engine, ownerId, '2026-06-21', 'VISIBLE_AFTER_FLAGGED_PROJECTION');
  const flagged = await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: null },
    () => event(tx, ownerId, '2026-06-21', 'FLAGGED_PROJECTION')));
  await engine.executeRaw(`INSERT INTO write_gate_receipts
    (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families)
    VALUES ('timeline_entries', $1::text, $2, 'fixture-hash', 'agent_written', 2, 'flag', ARRAY['standing_instruction']::text[])`, [flagged, ALPHA]);
  const allowFlagged = await engine.getTimeline(OWNER, { ...narrow, after: '2026-06-21', before: '2026-06-21' });
  assert(allowFlagged.some(row => Number(row.id) === flagged), 'explicit reads retain flagged rows when suppression is off');
  const suppressFlagged = await engine.getTimeline(OWNER, {
    ...narrow, after: '2026-06-21', before: '2026-06-21', limit: 1, eligibility: { suppressFlagged: true },
  });
  assert.deepEqual(suppressFlagged.map(row => row.summary), ['VISIBLE_AFTER_FLAGGED_PROJECTION'], 'proactive eligibility filters the flagged projection before the limit');
  assert.notEqual(flaggedFallback, flagged);

  const readerEvent = await event(engine, ownerId, '2026-06-22', 'READERS_TIGHTENED_AFTER_WRITE', { source_page_id: alicePointer });
  const aliceScope = () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true, restricted: true, applyRemoteReadPolicy: true },
    () => engine.getTimeline(OWNER, { ...narrow, after: '2026-06-22', before: '2026-06-22' }));
  assert((await aliceScope()).some(row => Number(row.id) === readerEvent), 'the current reader can read the authorized pointer');
  await engine.executeRaw(`UPDATE pages
    SET frontmatter = jsonb_set(COALESCE(frontmatter, '{}'::jsonb), '{readable_by}', '["bob-example"]'::jsonb),
        page_readers = ARRAY['member:bob-example']::text[]
    WHERE id = $1`, [alicePointer]);
  const narrowedAfterChange = await aliceScope();
  assert(!narrowedAfterChange.some(row => Number(row.id) === readerEvent), 'a reader change takes effect on the next read');
  const bobScope = withCallerAccess({ identity: ['member:bob-example'], hidePrivate: true, restricted: true, applyRemoteReadPolicy: true },
    () => engine.getTimeline(OWNER, { ...narrow, after: '2026-06-22', before: '2026-06-22' }));
  assert((await bobScope).some(row => Number(row.id) === readerEvent), 'the newly admitted reader can still inspect the stored row');

  const betaOnly = await event(engine, betaOwnerId, '2026-06-23', 'B_ONLY_CONTROL');
  const betaToAlpha = await event(engine, betaOwnerId, '2026-06-23', 'B_TO_A_POINTER', { source_page_id: alphaPointer });
  const betaToGamma = await event(engine, betaOwnerId, '2026-06-23', 'B_TO_C_POINTER', { source_page_id: gammaPointer });
  const alphaOwnerSentinel = await event(engine, ownerId, '2026-06-23', 'A_OWNER_SENTINEL');
  const betaOwnerGrant = await engine.getTimeline(OWNER, {
    sourceId: BETA, provenanceSourceIds: [ALPHA, BETA], excludePrivate: true, enforceCallerPageAccess: true,
  });
  const betaOwnerSummaries = betaOwnerGrant.map(row => row.summary);
  assert(betaOwnerGrant.some(row => Number(row.id) === betaOnly), 'the beta owner keeps its source-local row');
  assert(betaOwnerGrant.some(row => Number(row.id) === betaToAlpha), 'the beta owner keeps an independently granted alpha pointer');
  assert(!betaOwnerGrant.some(row => Number(row.id) === betaToGamma), 'a gamma pointer outside the grant withholds its beta row');
  assert(!betaOwnerGrant.some(row => Number(row.id) === alphaOwnerSentinel), 'the beta owner selection excludes the alpha owner sentinel');
  assert(!betaOwnerSummaries.includes('B_TO_C_POINTER') && !betaOwnerSummaries.includes('A_OWNER_SENTINEL'));
  const betaOnlyGrant = await engine.getTimeline(OWNER, {
    sourceId: BETA, provenanceSourceIds: [BETA], excludePrivate: true, enforceCallerPageAccess: true,
  });
  assert(betaOnlyGrant.some(row => Number(row.id) === betaOnly), 'a beta-only reader keeps the beta-only control');
  assert(!betaOnlyGrant.some(row => Number(row.id) === betaToAlpha), 'a beta-only reader cannot inspect the alpha pointer row');

  const orientContext = {
    engine,
    config: {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    dryRun: false,
    remote: false,
    sourceId: BETA,
    localTimelineProvenanceSourceIds: [ALPHA, BETA],
  } as unknown as OperationContext;
  const operationRows = await operationsByName.get_timeline.handler(orientContext, {
    slug: OWNER, after: '2026-06-23', before: '2026-06-23',
  }) as Array<{ summary: string }>;
  const operationSummaries = operationRows.map(row => row.summary);
  assert(operationSummaries.includes('B_ONLY_CONTROL'), 'get_timeline keeps the selected B owner row');
  assert(operationSummaries.includes('B_TO_A_POINTER'), 'get_timeline keeps an independently authorized A pointer');
  assert(!operationSummaries.includes('B_TO_C_POINTER'), 'get_timeline withholds a C pointer outside the grant');
  assert(!operationSummaries.includes('A_OWNER_SENTINEL'), 'get_timeline keeps the B owner selection separate from A');
}
