/**
 * Timeline and Life Chronicle reads: one SQL implementation for both engines
 * (refactor wave 1, W1-extended). Statement text is PostgresEngine's master
 * text (SQL-text golden `sql-text/timeline.json`); PGLite runs the same
 * statements (docs/designs/refactor-wave-1/w1-inventory.md, "timeline").
 *
 * The JSONB batch insert keeps master's executeRaw path (executeRawJsonb over
 * the executor); the engine re-resolves the executor on each batchRetry
 * attempt. Every read was unscoped on master (EO4 inventory):
 * `LegacyUnscopedRead`.
 */
import type { AddEventEntryParams, AddEventEntryResult, BrainEngine, TimelineBatchInput } from '../engine.ts';
import type {
  PageReadScope, TimelineProvenanceScope,
  TimelineEntry, TimelineInput, TimelineOpts,
  ChronicleTimelineRow, ChronicleTimelineOpts, LastSeenResult,
} from '../types.ts';
import { executeRawJsonb } from '../sql-query.ts';
import { sanitizeForJsonb, buildTimelineRows } from '../batch-rows.ts';
import { finalizeLastSeen } from '../chronicle/last-seen.ts';
import { callerAccessAllowedSql, privatePagesFilterForCaller, privateTimelineEventFilterForCaller } from '../search/private-visibility.ts';
import { PageMissingError } from '../engine-errors.ts';
import type { SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { pageEligibleSql, projectionEligibleSql } from '../eligibility/sql.ts';
import { sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { isCalendarDate } from '../link-validity.ts';
import { NOBODY, normalizeReaders } from '../access/principals.ts';
import { validQualifiedRuleId } from '../access/folder-rules.ts';
import { ownerOnlyForm, ownerOnlyPageSql } from '../access/owner-only.ts';
import { schemaVersionSeen } from '../migrate-pending.ts';
import { folderRestricted, isPrivacyDerivationPrivate, isPrivacyPrivatePage, privacyPartSql } from '../search/private-visibility.ts';

export async function addTimelineEntry(
  exec: SqlExecutor,
    slug: string,
    entry: TimelineInput,
    opts?: { skipExistenceCheck?: boolean; sourceId?: string },
  ): Promise<boolean> {
    const sourceId = opts?.sourceId ?? 'default';
    // #4109: page resolution and insertion share ONE statement snapshot, so a
    // concurrent hard delete linearizes before the lookup (missing) or after
    // the insert (success) instead of surfacing a raw FK violation; FOR KEY
    // SHARE holds the referenced row through the insert. ON CONFLICT DO
    // NOTHING via the (page_id, date, md5(summary), source) unique index
    // (#3737: md5-keyed so long summaries fit the btree row cap).
    // #3827: the `inserted` flag makes the outcome observable — with the
    // page_exists throw below (default) a false return unambiguously means
    // "deduplicated", and under skipExistenceCheck the caller asserts the
    // page exists. Source-qualify the page-id lookup so multi-source brains
    // don't fan timeline rows out across every source containing the slug.
    // Free-text body fields are NUL + lone-surrogate sanitized (#2011) so a
    // surrogate from sliced/imported content can't reach the (later) ::jsonb
    // batch path or corrupt the row; identity fields (slug, date) are left raw.
    const [result] = (await exec.run(sqlFragment`
      WITH page_state AS (
        SELECT id FROM pages WHERE slug = ${slug} AND source_id = ${sourceId} FOR KEY SHARE
      ), inserted AS (
        INSERT INTO timeline_entries (page_id, date, source, summary, detail)
        SELECT id, ${entry.date}::date, ${sanitizeForJsonb(entry.source || '')}, ${sanitizeForJsonb(entry.summary)}, ${sanitizeForJsonb(entry.detail || '')}
        FROM page_state
        ON CONFLICT (page_id, date, md5(summary), source) DO NOTHING
        RETURNING 1
      )
      SELECT
        EXISTS(SELECT 1 FROM page_state) AS page_exists,
        EXISTS(SELECT 1 FROM inserted) AS inserted
    `)).rows;
    if (!result?.page_exists && !opts?.skipExistenceCheck) {
      throw new PageMissingError('addTimelineEntry', 'page', slug, sourceId);
    }
    return result?.inserted === true;
  }

interface AddEventPage {
  id: number;
  slug: string;
  source_id: string;
  deleted_at: Date | string | null;
  type: string | null;
  frontmatter: unknown;
  page_readers: string[] | null;
  folder_rule_ids: string[] | null;
}

interface AddEventPageStatus extends AddEventPage {
  privacy_private: boolean;
  origin_restricted: boolean;
  owner_only: boolean;
  current_folder_rule_ids: string[] | null;
  pending_folder: boolean;
  access_state_unreadable: boolean;
}

interface TimelineDedupRow {
  id: number;
  source_page_id: number | null;
  event_page_id: number | null;
}

const addEventPageColumns = sqlFragment`p.id, p.slug, p.source_id, p.deleted_at, p.type, p.frontmatter,
  p.page_readers, p.folder_rule_ids`;

async function addEventTargetPage(exec: SqlExecutor, slug: string, sourceId: string): Promise<AddEventPage | null> {
  const [row] = (await exec.run(sqlFragment`
    SELECT ${addEventPageColumns} FROM pages p
    WHERE p.slug = ${slug} AND p.source_id = ${sourceId}
    FOR SHARE`)).rows;
  return row as unknown as AddEventPage | undefined ?? null;
}

async function addEventInputPage(exec: SqlExecutor, id: number): Promise<AddEventPage | null> {
  const [row] = (await exec.run(sqlFragment`
    SELECT ${addEventPageColumns} FROM pages p
    WHERE p.id = ${id}
    FOR SHARE`)).rows;
  return row as unknown as AddEventPage | undefined ?? null;
}

async function addEventPageStatuses(exec: SqlExecutor, engine: BrainEngine, ids: number[]): Promise<Map<number, AddEventPageStatus>> {
  if (!ids.length) return new Map();
  const form = ownerOnlyForm(schemaVersionSeen(engine));
  const rows = (await exec.run(sqlFragment`
    SELECT p.id, p.slug, p.source_id, p.deleted_at, p.type, p.frontmatter, p.page_readers, p.folder_rule_ids,
      COALESCE(NOT ${trustedSql(privacyPartSql('p'))}, true) AS privacy_private,
      COALESCE(gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter), true) AS origin_restricted,
      COALESCE(${trustedSql(ownerOnlyPageSql('p', form))}, true) AS owner_only,
      gbrain_access_folder_rules(p.source_id, p.slug) AS current_folder_rule_ids,
      COALESCE(gbrain_access_pending_covers(p.source_id, p.slug), true) AS pending_folder,
      COALESCE(gbrain_access_state_unreadable(), true) AS access_state_unreadable
    FROM pages p WHERE p.id = ANY(${ids}::int[])
    FOR SHARE`)).rows as unknown as AddEventPageStatus[];
  return new Map(rows.map(row => [Number(row.id), row]));
}

const hasReadableBy = (frontmatter: unknown): boolean =>
  typeof frontmatter === 'object' && frontmatter !== null && !Array.isArray(frontmatter)
  && Object.prototype.hasOwnProperty.call(frontmatter, 'readable_by');

const stringArray = (value: string[] | null | undefined): string[] => value ? [...value] : [];
const sameStrings = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((value, index) => value === sortedRight[index]);
};
const subset = (left: readonly string[], right: readonly string[]): boolean => left.every(value => right.includes(value));

async function validateEventPagePrivacy(
  engine: BrainEngine,
  statuses: Map<number, AddEventPageStatus>,
  target: AddEventPage,
  inputs: Array<{ page: AddEventPage; field: 'source_page_id' | 'event_page_id' }>,
): Promise<AddEventEntryResult | null> {
  const all = [target, ...inputs.map(input => input.page)];
  const unique = [...new Map(all.map(page => [page.id, page])).values()];
  const restrictedFolder = new Set<number>();
  try {
    await Promise.all(unique.map(async page => {
      if (await folderRestricted(engine, page.source_id, page.slug)) restrictedFolder.add(page.id);
    }));
  } catch {
    return { code: 'private_source_refused', field: 'folder_rule_ids', reason: 'Folder-access state could not be verified.' };
  }

  for (const page of unique) {
    const status = statuses.get(page.id);
    if (!status || status.access_state_unreadable || status.pending_folder) {
      return { code: 'private_source_refused', field: 'folder_rule_ids', reason: 'Folder-access state is pending, invalid, or unreadable.' };
    }
    const storedRules = stringArray(page.folder_rule_ids);
    const currentRules = stringArray(status.current_folder_rule_ids);
    if (!storedRules.every(validQualifiedRuleId) || !currentRules.every(validQualifiedRuleId)
      || !sameStrings(storedRules, currentRules)
      || (restrictedFolder.has(page.id) && currentRules.length === 0)) {
      return { code: 'private_source_refused', field: 'folder_rule_ids', reason: 'Folder-rule state is invalid or does not match the live rules.' };
    }

    const normalized = normalizeReaders(page.frontmatter);
    if (!sameNullableStrings(normalized, page.page_readers)
      || normalized?.includes(NOBODY) || page.page_readers?.includes(NOBODY)) {
      return { code: 'private_source_refused', field: 'page_readers', reason: 'Page readers could not be verified from frontmatter.' };
    }
  }

  const targetReaders = target.page_readers;
  const targetRules = stringArray(target.folder_rule_ids);
  for (const { page, field } of inputs) {
    const status = statuses.get(page.id)!;
    if (status.privacy_private || status.origin_restricted || status.owner_only
      || isPrivacyPrivatePage({ type: page.type, frontmatter: page.frontmatter })
      || isPrivacyDerivationPrivate({ type: page.type, frontmatter: page.frontmatter })) {
      return { code: 'private_source_refused', field, reason: 'Private, derived-private, origin-restricted, or owner-only input pages cannot be recorded.' };
    }

    const inputRules = stringArray(page.folder_rule_ids);
    if (!subset(inputRules, targetRules)) {
      return { code: 'private_source_refused', field: 'folder_rule_ids', reason: 'The target page is readable by a wider audience than an input folder rule.' };
    }

    if (hasReadableBy(page.frontmatter)) {
      if (page.page_readers === null || targetReaders === null || targetReaders.includes(NOBODY)
        || !subset(targetReaders, page.page_readers)) {
        return { code: 'private_source_refused', field: 'page_readers', reason: 'The target page readers are wider than an input page readers list.' };
      }
    }
  }
  return null;
}

function sameNullableStrings(left: string[] | null, right: string[] | null): boolean {
  if (left === null || right === null) return left === right;
  return sameStrings(left, right);
}

async function timelineDedupRow(exec: SqlExecutor, pageId: number, date: string, summary: string, source: string): Promise<TimelineDedupRow | null> {
  const [row] = (await exec.run(sqlFragment`
    SELECT id, source_page_id, event_page_id FROM timeline_entries
    WHERE page_id = ${pageId} AND date = ${date}::date AND md5(summary) = md5(${summary}) AND source = ${source}
    ORDER BY id LIMIT 1`)).rows;
  return row as unknown as TimelineDedupRow | undefined ?? null;
}

async function timelineEventDateRow(exec: SqlExecutor, eventPageId: number, date: string): Promise<TimelineDedupRow | null> {
  const [row] = (await exec.run(sqlFragment`
    SELECT id, source_page_id, event_page_id FROM timeline_entries
    WHERE event_page_id = ${eventPageId} AND date = ${date}::date
    ORDER BY id LIMIT 1`)).rows;
  return row as unknown as TimelineDedupRow | undefined ?? null;
}

function eventDateTaken(): AddEventEntryResult {
  return { code: 'event_date_taken', field: 'event_page_id', reason: 'That event already has a timeline row on this date.' };
}

function existingRowDiffers(field: 'source_page_id' | 'event_page_id'): AddEventEntryResult {
  return { code: 'existing_row_differs', field, reason: 'The existing deduplication row stores different source or event page pointers.' };
}

function matchingPointers(row: TimelineDedupRow, sourcePageId: number, eventPageId: number | null): boolean {
  return Number(row.source_page_id) === sourcePageId && (row.event_page_id == null ? null : Number(row.event_page_id)) === eventPageId;
}

/** Shared SQL implementation for the fixture-only add_event engine method. */
export async function addEventEntrySql(
  exec: SqlExecutor,
  engine: BrainEngine,
  params: AddEventEntryParams,
): Promise<AddEventEntryResult> {
  const sourceId = params.source_id ?? 'default';
  const target = await addEventTargetPage(exec, params.page_slug, sourceId);
  const sourcePageId = Number.isInteger(params.source_page_id) && params.source_page_id > 0 ? params.source_page_id : null;
  const eventPageId = params.event_page_id == null ? null
    : Number.isInteger(params.event_page_id) && params.event_page_id > 0 ? params.event_page_id : null;
  const sourcePage = sourcePageId === null ? null : await addEventInputPage(exec, sourcePageId);
  const eventPage = eventPageId === null ? null : await addEventInputPage(exec, eventPageId);

  if (target && sourcePage && sourcePage.source_id !== target.source_id) {
    return { code: 'cross_source_refused', field: 'source_page_id', reason: 'The source page belongs to a different source than the target page.' };
  }
  if (target && eventPage && eventPage.source_id !== target.source_id) {
    return { code: 'cross_source_refused', field: 'event_page_id', reason: 'The event page belongs to a different source than the target page.' };
  }
  if (!sourcePage) return { code: 'source_missing', field: 'source_page_id', reason: 'The source page does not exist.' };
  if (sourcePage.deleted_at != null) return { code: 'source_missing', field: 'source_page_id', reason: 'The source page is deleted.' };
  if (!target || target.deleted_at != null) return { code: 'page_missing', field: 'page_slug', reason: 'The target page does not exist or is deleted in the requested source.' };
  if (!isCalendarDate(params.date)) return { code: 'date_invalid', field: 'date', reason: 'date must be a valid ISO calendar date in YYYY-MM-DD form.' };
  if (typeof params.summary !== 'string' || params.summary.trim().length === 0) {
    return { code: 'date_invalid', field: 'summary', reason: 'summary must be non-empty.' };
  }
  if (params.event_page_id != null && !eventPage) {
    return { code: 'event_page_missing', field: 'event_page_id', reason: 'The event page does not exist.' };
  }
  if (eventPage?.deleted_at != null) return { code: 'event_page_missing', field: 'event_page_id', reason: 'The event page is deleted.' };

  let statuses: Map<number, AddEventPageStatus>;
  try {
    statuses = await addEventPageStatuses(exec, engine, [target.id, sourcePage.id, ...(eventPage ? [eventPage.id] : [])]);
  } catch {
    return { code: 'private_source_refused', field: 'folder_rule_ids', reason: 'Page privacy and access state could not be verified.' };
  }
  const privacyHold = await validateEventPagePrivacy(engine, statuses, target, [
    { page: sourcePage, field: 'source_page_id' },
    ...(eventPage ? [{ page: eventPage, field: 'event_page_id' as const }] : []),
  ]);
  if (privacyHold) return privacyHold;

  const summary = sanitizeForJsonb(params.summary);
  const detail = sanitizeForJsonb(params.detail ?? '');
  const source = sourcePage.slug;
  const eventExisting = eventPageId === null ? null : await timelineEventDateRow(exec, eventPageId, params.date);
  const dedupExisting = await timelineDedupRow(exec, target.id, params.date, summary, source);
  if (eventExisting && eventExisting.id !== dedupExisting?.id) return eventDateTaken();
  if (dedupExisting && !matchingPointers(dedupExisting, sourcePage.id, eventPageId)) {
    return existingRowDiffers(dedupExisting.source_page_id !== sourcePage.id ? 'source_page_id' : 'event_page_id');
  }
  if (dedupExisting) {
    return { inserted: false, id: Number(dedupExisting.id), source_page_id: Number(dedupExisting.source_page_id), event_page_id: dedupExisting.event_page_id == null ? null : Number(dedupExisting.event_page_id) };
  }

  const [inserted] = (await exec.run(sqlFragment`
    INSERT INTO timeline_entries (page_id, date, source, summary, detail, source_page_id, event_page_id)
    VALUES (${target.id}, ${params.date}::date, ${source}, ${summary}, ${detail}, ${sourcePage.id}, ${eventPageId})
    ON CONFLICT DO NOTHING
    RETURNING id`)).rows as Array<{ id: number }>;
  if (inserted) {
    return { inserted: true, id: Number(inserted.id), source_page_id: sourcePage.id, event_page_id: eventPageId };
  }

  const racedDedup = await timelineDedupRow(exec, target.id, params.date, summary, source);
  const racedEvent = eventPageId === null ? null : await timelineEventDateRow(exec, eventPageId, params.date);
  if (racedEvent && racedEvent.id !== racedDedup?.id) return eventDateTaken();
  if (racedDedup) {
    if (!matchingPointers(racedDedup, sourcePage.id, eventPageId)) {
      return existingRowDiffers(racedDedup.source_page_id !== sourcePage.id ? 'source_page_id' : 'event_page_id');
    }
    return { inserted: false, id: Number(racedDedup.id), source_page_id: Number(racedDedup.source_page_id), event_page_id: racedDedup.event_page_id == null ? null : Number(racedDedup.event_page_id) };
  }
  if (racedEvent) return eventDateTaken();
  return existingRowDiffers('source_page_id');
}


export async function addTimelineEntriesBatch(exec: SqlExecutor, entries: TimelineBatchInput[]): Promise<number> {
    // #1861: JSONB jsonb_to_recordset instead of unnest(${arr}::text[]). Meeting
    // summary/detail/source are free text with the same array-literal crash
    // hazard as link context. See links.ts addLinksBatch for the full rationale.
    // `date` stays text in the recordset and is cast v.date::date in the SELECT,
    // exactly as the old unnest shape did.
    const rows = buildTimelineRows(entries);
    const result = await executeRawJsonb(
      exec,
      `INSERT INTO timeline_entries (page_id, date, source, summary, detail)
       SELECT p.id, v.date::date, v.source, v.summary, v.detail
       FROM jsonb_to_recordset(($1::jsonb)->'rows')
         AS v(slug text, date text, source text, summary text, detail text, source_id text)
       JOIN pages p ON p.slug = v.slug AND p.source_id = v.source_id AND p.deleted_at IS NULL
       ON CONFLICT (page_id, date, md5(summary), source) DO NOTHING
       RETURNING 1`,
      [],
      [{ rows }],
    );
    return result.length;
  }


export async function getTimeline(exec: LegacyUnscopedRead, slug: string, opts?: TimelineOpts): Promise<TimelineEntry[]> {
    const limit = opts?.limit || 100;
    // #2200 (D5A): collapse the former 8-branch (sourceId × after × before)
    // cartesian tree into ONE query built from composed WHERE fragments — the
    // same postgres.js `sqlFragment`` idiom getPage/getBacklinks/listLinkSources use.
    // Scope precedence: federated sourceIds[] > scalar sourceId > unscoped. The
    // federated arm unions entries across every same-slug page in the grant.
    // (PGLite builds the equivalent via its dynamic where[]/params[] array —
    // different idiom by design, same behavior; lockstep is on result, not builder.)
    const sourceCond = timelineSourceCond('p', opts);
    const afterCond = opts?.after ? sqlFragment`AND te.date >= ${opts.after}::date` : sqlFragment``;
    const beforeCond = opts?.before ? sqlFragment`AND te.date <= ${opts.before}::date` : sqlFragment``;
    // Cat7-1: no index leads with slug, so an unscoped `p.slug = $1` scans all
    // of pages_source_slug_key whenever statistics steer the planner to drive
    // from pages. The unscoped arm probes (source_id, slug) once per source
    // instead, in a LATERAL fenced with OFFSET 0 so no plan can reorder it.
    const pagesJoin = opts?.sourceIds?.length || opts?.sourceId
      ? sqlFragment`timeline_entries te JOIN pages p ON p.id = te.page_id`
      : sqlFragment`sources s
      CROSS JOIN LATERAL (SELECT * FROM pages owner_probe WHERE owner_probe.source_id = s.id AND owner_probe.slug = ${slug} OFFSET 0) p
      JOIN timeline_entries te ON te.page_id = p.id`;
    const rows = (await exec.run(sqlFragment`
      SELECT te.* FROM ${pagesJoin}
      WHERE p.slug = ${slug} ${sourceCond} ${afterCond} ${beforeCond}
        AND ${timelineOwnerPageAllowed('p', opts)}
        ${timelinePointerChecks(opts)}
        ${opts?.excludePrivate ? trustedSql(`AND ${privateTimelineEventFilterForCaller('te')}`) : sqlFragment``}
        ${opts?.eligibility ? sqlFragment` AND ${trustedSql(projectionEligibleSql('timeline_entries', 'te', opts.eligibility))}` : sqlFragment``}
      ORDER BY te.date DESC, te.id DESC LIMIT ${limit}`)).rows;
    return rows as unknown as TimelineEntry[];
  }


  // ── v0.42.x Life Chronicle (#2390) timeline reads ───────────────────────
  // Shared shape: timeline_entries JOIN depth page (deleted_at IS NULL) LEFT
  // JOIN event page; hide soft-deleted event projections (read-time, not just
  // doctor); order by COALESCE(event effective_date, date) for intra-day
  // sequence. Source scope: federated sourceIds[] > scalar sourceId > unscoped.
  // ep=true: the ep LEFT JOIN carries the same scope so out-of-scope event fields null out (#2200 origin-join shape).
const TIMELINE_PAGE_ALIASES = {
  p: 'p',
  ep: 'ep',
  provenance_source: 'provenance_source',
  provenance_event: 'provenance_event',
} as const;
type TimelinePageAlias = keyof typeof TIMELINE_PAGE_ALIASES;

const TIMELINE_SOURCE_COLUMNS = {
  p: 'p.source_id',
  ep: 'ep.source_id',
  provenance_source: 'provenance_source.source_id',
  provenance_event: 'provenance_event.source_id',
} as const;

const TIMELINE_POINTER_COLUMNS = {
  source_page_id: 'source_page_id',
  caused_by_event: 'caused_by_event',
  event_page_id: 'event_page_id',
} as const;

function timelineSourceCond(alias: TimelinePageAlias, opts?: PageReadScope): SqlFragment {
  const sourceIds = opts?.sourceIds;
  const sourceId = opts?.sourceId;
  const column = trustedSql(TIMELINE_SOURCE_COLUMNS[alias]);
  if (sourceIds && sourceIds.length > 0) return sqlFragment`AND ${column} = ANY(${sourceIds}::text[])`;
  if (sourceId) return sqlFragment`AND ${column} = ${sourceId}`;
  if (sourceIds !== undefined) return sqlFragment`AND FALSE`;
  return sqlFragment``;
}

/** A page is in the resolved caller scope and remains readable at query time. */
function timelinePageAllowed(alias: TimelinePageAlias, scope: PageReadScope | undefined, opts?: TimelineProvenanceScope & PageReadScope): SqlFragment {
  const pageAlias = trustedSql(TIMELINE_PAGE_ALIASES[alias]);
  const sourceCond = timelineSourceCond(alias, scope);
  const accessCond = opts?.excludePrivate
    ? trustedSql(`AND ${privatePagesFilterForCaller(alias)}`)
    : opts?.enforceCallerPageAccess
      ? trustedSql(`AND ${callerAccessAllowedSql(TIMELINE_PAGE_ALIASES[alias])}`)
      : sqlFragment``;
  const eligibleCond = opts?.eligibility ? trustedSql(`AND ${pageEligibleSql(TIMELINE_PAGE_ALIASES[alias], opts.eligibility)}`) : sqlFragment``;
  return sqlFragment`${pageAlias}.deleted_at IS NULL
    AND EXISTS (SELECT 1 FROM sources live_source WHERE live_source.id = ${pageAlias}.source_id AND live_source.archived IS NOT TRUE)
    ${sourceCond} ${accessCond} ${eligibleCond}`;
}

function timelineOwnerPageAllowed(alias: 'p', opts?: TimelineProvenanceScope & PageReadScope): SqlFragment {
  return timelinePageAllowed(alias, opts, opts);
}

/** The pointer grant is independent of the owner page's target scope. */
function timelineProvenanceScope(opts?: TimelineProvenanceScope & PageReadScope): PageReadScope | undefined {
  if (opts?.provenanceUnscoped === true) return undefined;
  if (opts?.provenanceSourceIds !== undefined) return { sourceIds: opts.provenanceSourceIds };
  if (opts?.provenanceSourceId !== undefined) return { sourceId: opts.provenanceSourceId };
  return opts;
}

/** Withhold the whole projection when any stored page pointer is no longer readable. */
function timelinePointerChecks(opts?: TimelineProvenanceScope & PageReadScope): SqlFragment {
  const scope = timelineProvenanceScope(opts);
  const pointer = (column: keyof typeof TIMELINE_POINTER_COLUMNS, alias: 'provenance_source' | 'provenance_event') => {
    const pointerColumn = trustedSql(TIMELINE_POINTER_COLUMNS[column]);
    const pageAlias = trustedSql(TIMELINE_PAGE_ALIASES[alias]);
    return sqlFragment`
    AND (te.${pointerColumn} IS NULL OR EXISTS (
      SELECT 1 FROM pages ${pageAlias}
      WHERE ${pageAlias}.id = te.${pointerColumn}
        AND ${timelinePageAllowed(alias, scope, opts)}
    ))`;
  };
  return sqlFragment`${pointer('source_page_id', 'provenance_source')}
    ${pointer('caused_by_event', 'provenance_event')}
    ${pointer('event_page_id', 'provenance_event')}`;
}

function chronicleSourceCond(opts?: ChronicleTimelineOpts, ep = false) {
  if (ep) {
    const scope = timelineProvenanceScope(opts);
    return sqlFragment`AND ${timelinePageAllowed('ep', scope, opts)}`;
  }
  return sqlFragment`${timelineSourceCond('p', opts)}
    ${opts?.excludePrivate ? trustedSql(`AND ${privatePagesFilterForCaller('p')} AND ${privateTimelineEventFilterForCaller('te')}`) : sqlFragment``}`;
}


export async function getTimelineForDate(exec: LegacyUnscopedRead, date: string, opts?: ChronicleTimelineOpts): Promise<ChronicleTimelineRow[]> {
    const limit = opts?.limit ?? 200;
    // ISO week (date_trunc('week') → Monday) or the single day.
    const lower = opts?.week ? sqlFragment`date_trunc('week', ${date}::date)::date` : sqlFragment`${date}::date`;
    const upper = opts?.week ? sqlFragment`(date_trunc('week', ${date}::date) + interval '6 days')::date` : sqlFragment`${date}::date`;
    const rows = (await exec.run(sqlFragment`
      SELECT te.date::text AS date, te.summary, te.detail, te.source, te.trust_tier,
             te.page_id, p.slug AS page_slug,
             te.event_page_id, ep.slug AS event_slug,
             ep.effective_date::text AS effective_date,
             ep.frontmatter->'event'->>'kind' AS kind
      FROM timeline_entries te
      JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
      LEFT JOIN pages ep ON ep.id = te.event_page_id ${chronicleSourceCond(opts, true)}
      WHERE te.date >= ${lower} AND te.date <= ${upper}
        AND (te.event_page_id IS NULL OR ep.deleted_at IS NULL)
        ${chronicleSourceCond(opts)}
        AND ${timelineOwnerPageAllowed('p', opts)}
        ${timelinePointerChecks(opts)}
        ${opts?.eligibility ? sqlFragment`AND ${trustedSql(projectionEligibleSql('timeline_entries', 'te', opts.eligibility))}` : sqlFragment``}
      ORDER BY COALESCE(ep.effective_date, te.date::timestamptz) ASC, te.id ASC
      LIMIT ${limit}`)).rows;
    return rows as unknown as ChronicleTimelineRow[];
  }


export async function getSince(exec: LegacyUnscopedRead, date: string, opts?: ChronicleTimelineOpts): Promise<ChronicleTimelineRow[]> {
    const limit = opts?.limit ?? 200;
    const kindCond = opts?.kind ? sqlFragment`AND ep.frontmatter->'event'->>'kind' = ${opts.kind}` : sqlFragment``;
    const rows = (await exec.run(sqlFragment`
      SELECT te.date::text AS date, te.summary, te.detail, te.source, te.trust_tier,
             te.page_id, p.slug AS page_slug,
             te.event_page_id, ep.slug AS event_slug,
             ep.effective_date::text AS effective_date,
             ep.frontmatter->'event'->>'kind' AS kind
      FROM timeline_entries te
      JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
      LEFT JOIN pages ep ON ep.id = te.event_page_id ${chronicleSourceCond(opts, true)}
      WHERE te.date >= ${date}::date
        AND (te.event_page_id IS NULL OR ep.deleted_at IS NULL)
        ${kindCond}
        ${chronicleSourceCond(opts)}
        AND ${timelineOwnerPageAllowed('p', opts)}
        ${timelinePointerChecks(opts)}
        ${opts?.eligibility ? sqlFragment`AND ${trustedSql(projectionEligibleSql('timeline_entries', 'te', opts.eligibility))}` : sqlFragment``}
      ORDER BY COALESCE(ep.effective_date, te.date::timestamptz) ASC, te.id ASC
      LIMIT ${limit}`)).rows;
    return rows as unknown as ChronicleTimelineRow[];
  }


export async function getOnThisDay(exec: LegacyUnscopedRead, opts?: ChronicleTimelineOpts & { date?: string }): Promise<ChronicleTimelineRow[]> {
    const limit = opts?.limit ?? 50;
    const target = opts?.date ? sqlFragment`${opts.date}::date` : sqlFragment`current_date`;
    const rows = (await exec.run(sqlFragment`
      SELECT te.date::text AS date, te.summary, te.detail, te.source, te.trust_tier,
             te.page_id, p.slug AS page_slug,
             te.event_page_id, ep.slug AS event_slug,
             ep.effective_date::text AS effective_date,
             ep.frontmatter->'event'->>'kind' AS kind
      FROM timeline_entries te
      JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
      LEFT JOIN pages ep ON ep.id = te.event_page_id ${chronicleSourceCond(opts, true)}
      WHERE EXTRACT(MONTH FROM te.date) = EXTRACT(MONTH FROM ${target})
        AND EXTRACT(DAY FROM te.date) = EXTRACT(DAY FROM ${target})
        AND te.date < ${target}
        AND (te.event_page_id IS NULL OR ep.deleted_at IS NULL)
        ${chronicleSourceCond(opts)}
        AND ${timelineOwnerPageAllowed('p', opts)}
        ${timelinePointerChecks(opts)}
        ${opts?.eligibility ? sqlFragment`AND ${trustedSql(projectionEligibleSql('timeline_entries', 'te', opts.eligibility))}` : sqlFragment``}
      ORDER BY te.date DESC, te.id ASC
      LIMIT ${limit}`)).rows;
    return rows as unknown as ChronicleTimelineRow[];
  }


export async function getLastSeen(exec: LegacyUnscopedRead, entitySlug: string, opts?: ChronicleTimelineOpts & { asof?: string }): Promise<LastSeenResult> {
    // "Seen" = the entity's own page has a timeline row, OR an event's `who`
    // array references the entity: the exact slug, or a wikilink to exactly
    // that slug ([[slug]] / [[slug|label]]). Never a substring — a slug that
    // prefixes another slug must not inherit its sightings — and LIKE
    // metacharacters in the slug are escaped.
    // "Last seen" is a PAST relation: the chronicle legitimately stores
    // future events (calendar-event is eligibility-eligible), so bound to
    // <= asof/today or a scheduled event reads as "seen today". Mirrors
    // getOnThisDay's `te.date < target` bound.
    // The newest sighting is the newest projected day (te.date is already the
    // chronicle.tz local day); the event instant only orders within a day, so
    // a late-evening event never outranks a plain row dated the next day.
    const seenThrough = opts?.asof ? sqlFragment`${opts.asof}::date` : sqlFragment`current_date`;
    const likeSlug = entitySlug.replace(/[\\%_]/g, (c) => '\\' + c);
    const rows = (await exec.run(sqlFragment`
      SELECT te.date::text AS last_date, ep.slug AS last_event_slug
      FROM timeline_entries te
      JOIN pages p ON p.id = te.page_id AND p.deleted_at IS NULL
      LEFT JOIN pages ep ON ep.id = te.event_page_id ${chronicleSourceCond(opts, true)}
      WHERE (te.event_page_id IS NULL OR ep.deleted_at IS NULL)
        AND te.date <= ${seenThrough}
        ${chronicleSourceCond(opts)}
        AND ${timelineOwnerPageAllowed('p', opts)}
        ${timelinePointerChecks(opts)}
        ${opts?.eligibility ? sqlFragment`AND ${trustedSql(projectionEligibleSql('timeline_entries', 'te', opts.eligibility))}` : sqlFragment``}
        AND (
          p.slug = ${entitySlug}
          OR (ep.id IS NOT NULL AND EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(ep.frontmatter->'event'->'who') = 'array'
                   THEN ep.frontmatter->'event'->'who' ELSE '[]'::jsonb END
            ) AS w(name)
            WHERE w.name = ${entitySlug}
               OR w.name LIKE ${'%[[' + likeSlug + ']]%'} ESCAPE '\\'
               OR w.name LIKE ${'%[[' + likeSlug + '|%'} ESCAPE '\\'
          ))
        )
      ORDER BY te.date DESC, COALESCE(ep.effective_date, te.date::timestamptz) DESC, te.id DESC
      LIMIT 1`)).rows;
    const row = rows[0] as { last_date?: string; last_event_slug?: string } | undefined;
    return finalizeLastSeen(entitySlug, row?.last_date ?? null, row?.last_event_slug ?? null, opts?.asof);
  }


export async function upsertEventProjection(exec: SqlExecutor, opts: { depthSlug: string; eventSlug: string; date: string; summary: string; detail?: string; sourceId?: string }): Promise<{ projected: boolean }> {
    const sourceId = opts.sourceId ?? 'default';
    const rows = (await exec.run(sqlFragment`
      INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
      SELECT dp.id, ${opts.date}::date, ${'life-chronicle:event:' + opts.eventSlug}, ${opts.summary}, ${opts.detail ?? ''}, ep.id
      FROM pages dp, pages ep
      WHERE dp.slug = ${opts.depthSlug} AND dp.source_id = ${sourceId}
        AND ep.slug = ${opts.eventSlug} AND ep.source_id = ${sourceId}
      ON CONFLICT (event_page_id, date) WHERE event_page_id IS NOT NULL
      DO UPDATE SET summary = EXCLUDED.summary, detail = EXCLUDED.detail,
                    page_id = EXCLUDED.page_id, source = EXCLUDED.source
      RETURNING id`)).rows;
    return { projected: rows.length > 0 };
  }
