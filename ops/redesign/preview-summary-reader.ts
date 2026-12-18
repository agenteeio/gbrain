/**
 * Read-only evidence reader for the summary preview. All SQL goes through the
 * injected executor; body text is filtered before it can become a baseline or
 * model evidence. The preview is read-only and has no write API.
 */
import { MAX_SEARCH_LIMIT } from '../../src/core/engine.ts';
import { access } from 'node:fs/promises';
import type { SqlExecutor } from '../../src/core/engine-sql/executor.ts';
import { fileURLToPath } from 'node:url';
import { heldRowsForCaller } from '../../src/core/eligibility/fence-overlay.ts';
import { privateFactFilterForCaller, privateTimelineEventFilterForCaller } from '../../src/core/search/private-visibility.ts';
import { pageEligibleSql, projectionEligibleSql } from '../../src/core/eligibility/sql.ts';
import { resolveReadEligibility, type ReadEligibility } from '../../src/core/eligibility/policy.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type {
  PreviewEvent, PreviewFact, PreviewLinkedPage, PreviewPageEvidence, PreviewRefusal,
  PreviewReaderResult, PreviewEvidenceRow, SummaryEvidenceSet, SummaryPreviewReader,
} from './preview-summary.ts';

const PAGE_SOURCE = 'default';
// listFactsByEntity clamps to this shared producer limit; never request 500.
const FACT_PAGE_SIZE = MAX_SEARCH_LIMIT;
const MAX_FACT_PAGES = 20;
const DISPLAY_EVENT_LIMIT = 20;

export interface PreviewBodyFilters {
  /** Existing world-only body projection; injectable for focused reader tests. */
  visibilityFilter: (body: string, omitRows?: ReadonlySet<number>) => string;
  /** Existing takes-fence stripper; injectable for focused reader tests. */
  takesFenceStripper: (body: string) => string;
  /** Existing SQL and row visibility policy; optional only for offline fixture fakes. */
  pageVisibilitySql?: (alias: string) => string;
  pageVisibilityFilter?: (row: RawRow) => boolean;
  /** Rows held from a caller's world-only facts view, passed to body sanitization. */
  omitRowsForPage?: (executor: SqlExecutor, row: RawRow) => Promise<ReadonlySet<number> | undefined>;
}

const FACTS_BEGIN = '<!--- gbrain:facts:begin -->';
const FACTS_END = '<!--- gbrain:facts:end -->';
const TAKES_BEGIN = '<!--- gbrain:takes:begin -->';
const TAKES_END = '<!--- gbrain:takes:end -->';

function stripProtectedBlock(body: string, begin: string, end: string): string {
  let output = '';
  let cursor = 0;
  while (true) {
    const start = body.indexOf(begin, cursor);
    if (start < 0) return output + body.slice(cursor);
    output += body.slice(cursor, start);
    const close = body.indexOf(end, start + begin.length);
    if (close < 0) return output;
    cursor = close + end.length;
  }
}

export const offlinePreviewBodyFilters: PreviewBodyFilters = {
  // Fail closed in the plain export by removing the entire Facts region.
  // Normal checkouts load sanitizeRemoteBody and retain only world rows.
  visibilityFilter: body => stripProtectedBlock(body, FACTS_BEGIN, FACTS_END),
  takesFenceStripper: body => stripProtectedBlock(body, TAKES_BEGIN, TAKES_END),
  pageVisibilitySql: alias => `(${alias}.frontmatter->>'visibility' IS DISTINCT FROM 'private')`,
};

function isMissingModule(error: unknown): boolean {
  return error instanceof Error && /Cannot find module|module not found/i.test(error.message);
}

/** Load the repository's real body filters; use a fail-closed fixture fallback only in incomplete exports. */
export async function loadPreviewBodyFilters(): Promise<PreviewBodyFilters> {
  const visibilitySource = fileURLToPath(new URL('../../src/core/search/private-visibility.ts', import.meta.url));
  try { await access(visibilitySource); }
  catch { return offlinePreviewBodyFilters; }
  try {
    const [visibility, body, takes] = await Promise.all([
      import('../../src/core/search/private-visibility.ts'),
      import('../../src/core/remote-body.ts'),
      import('../../src/core/takes-fence.ts'),
    ]);
    return {
      visibilityFilter: (value, omitRows) => body.sanitizeRemoteBody(value, { omitRows }),
      takesFenceStripper: takes.stripTakesFence,
      pageVisibilitySql: visibility.privatePagesFilterForCaller,
      pageVisibilityFilter: row => !visibility.isPrivatePage(row as never),
      omitRowsForPage: async (executor, row) => heldRowsForCaller(
        executor as unknown as Pick<BrainEngine, 'executeRaw'>,
        true,
        {
          sourceId: String(row.source_id ?? ''),
          slug: String(row.slug ?? ''),
          compiled_truth: typeof row.compiled_truth === 'string' ? row.compiled_truth : '',
          timeline: typeof row.timeline === 'string' ? row.timeline : null,
        }),
    };
  } catch (error) {
    if (isMissingModule(error)) return offlinePreviewBodyFilters;
    throw error;
  }
}

interface RawRow extends Record<string, unknown> {}

interface FactRead {
  rows: RawRow[];
  pageSizes: number[];
  capHit: boolean;
}

function normalizedInstant(value: string | Date): Date {
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error('invalid_as_of');
  return parsed;
}

function safeId(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function isoInstant(value: unknown): string | null {
  if (value == null) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function utcDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function timelineDate(value: unknown): string | null {
  const date = value instanceof Date ? value.toISOString().slice(0, 10)
    : typeof value === 'string' ? value.slice(0, 10) : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function eventOrder(left: PreviewEvent, right: PreviewEvent): number {
  return codeUnitCompare(left.date, right.date) || left.id - right.id;
}

function filteredBody(value: unknown, filters: PreviewBodyFilters, omitRows?: ReadonlySet<number>): string {
  const body = typeof value === 'string' ? value : '';
  return filters.takesFenceStripper(filters.visibilityFilter(body, omitRows));
}

export class MalformedFrontmatterError extends Error {
  constructor(pageSlug: string, reason: string) {
    super(`Could not verify visibility for page ${pageSlug}: malformed frontmatter (${reason}).`);
    this.name = 'MalformedFrontmatterError';
  }
}

export function parseFrontmatter(value: unknown, pageSlug: string): Record<string, unknown> {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); }
    catch { throw new MalformedFrontmatterError(pageSlug, 'invalid JSON'); }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MalformedFrontmatterError(pageSlug, 'expected a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function pageIsVisible(row: RawRow, filters: PreviewBodyFilters): boolean {
  const pageSlug = typeof row.slug === 'string' ? row.slug : '(unknown page)';
  const frontmatter = parseFrontmatter(row.frontmatter, pageSlug);
  if (filters.pageVisibilityFilter) return filters.pageVisibilityFilter({ ...row, frontmatter });
  const visibility = frontmatter.visibility ?? row.visibility;
  return visibility !== 'private';
}

function pageVisibilitySql(filters: PreviewBodyFilters, alias: string): string {
  return filters.pageVisibilitySql?.(alias) ?? offlinePreviewBodyFilters.pageVisibilitySql!(alias);
}

function emptyEvidence(
  slug: string,
  original: SummaryEvidenceSet['original'] = null,
  page: PreviewPageEvidence | null = null,
  factRead: SummaryEvidenceSet['fact_read'] = { rows_seen: 0, page_sizes: [] },
): SummaryEvidenceSet {
  return { slug, original, page, facts: [], events: [], cause_events: [], linked: [], citations: [], fact_read: factRead };
}

function refusal(slug: string, code: string, message: string, itemId?: number): PreviewRefusal {
  return { code, ...(['cause_unresolved', 'reader_error'].includes(code) ? { kind: code } : {}), slug, message,
    ...(itemId === undefined ? {} : { item_id: itemId }) };
}

async function queryRows<T extends RawRow>(executor: SqlExecutor, sql: string, params: readonly unknown[] = []): Promise<T[]> {
  return (await executor.query<T>(sql, params)).rows;
}

/** Resolve the proactive policy once for a reader; injected policy wins in tests and offline callers. */
async function resolvePreviewEligibility(executor: SqlExecutor, supplied?: ReadEligibility): Promise<ReadEligibility> {
  if (supplied) return supplied;
  const engine: Pick<BrainEngine, 'getConfig'> = {
    getConfig: async key => {
      const rows = await queryRows<{ value: string | null }>(executor,
        '/* preview:config */ SELECT value FROM config WHERE key = $1', [key]);
      return rows[0]?.value ?? null;
    },
  };
  return resolveReadEligibility({ engine }, { proactive: true });
}

function timelinePointerPredicate(
  column: 'source_page_id' | 'caused_by_event' | 'event_page_id',
  alias: string,
  sourceParam: string,
  filters: PreviewBodyFilters,
  eligibility: ReadEligibility,
): string {
  return `(te.${column} IS NULL OR EXISTS (
    SELECT 1 FROM pages ${alias}
    JOIN sources ${alias}_source ON ${alias}_source.id = ${alias}.source_id AND ${alias}_source.archived IS NOT TRUE
    WHERE ${alias}.id = te.${column} AND ${alias}.source_id = ${sourceParam}
      AND ${alias}.deleted_at IS NULL AND ${pageVisibilitySql(filters, alias)}
      AND ${pageEligibleSql(alias, eligibility)}
  ))`;
}

async function schemaCapabilities(executor: SqlExecutor, eligibility: ReadEligibility): Promise<string[]> {
  const required = new Set([
    ...['id', 'slug', 'source_id', 'type', 'title', 'compiled_truth', 'body_storage', 'created_at', 'updated_at', 'deleted_at', 'frontmatter', 'knowledge_revision', 'page_readers', 'folder_rule_ids']
      .map(column => `pages.${column}`),
    ...['id', 'source_id', 'entity_slug', 'fact', 'kind', 'source', 'visibility', 'valid_from', 'valid_until', 'expired_at',
      'source_markdown_slug', 'superseded_by', 'source_page_id', 'caused_by_event', 'attributed_to', 'claim_metric', 'claim_value', 'claim_unit', 'claim_period']
      .map(column => `facts.${column}`),
    ...['id', 'page_id', 'date', 'source', 'summary', 'detail', 'event_page_id', 'source_page_id', 'caused_by_event']
      .map(column => `timeline_entries.${column}`),
    'sources.id', 'sources.archived',
    'needs_rederive.derived_table', 'needs_rederive.derived_id',
  ]);
  if (eligibility.floor || eligibility.suppressFlagged) {
    required.add('pages.trust_tier');
    required.add('facts.trust_tier');
    required.add('timeline_entries.trust_tier');
  }
  if (eligibility.suppressFlagged) {
    for (const column of ['target_table', 'target_id', 'verdict', 'reason_families']) {
      required.add(`write_gate_receipts.${column}`);
    }
  }
  const tables = ['pages', 'facts', 'timeline_entries', 'sources', 'needs_rederive',
    ...(eligibility.suppressFlagged ? ['write_gate_receipts'] : [])];
  const rows = await queryRows<RawRow>(executor,
    `/* preview:capabilities */ SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])`, [tables]);
  for (const row of rows) required.delete(`${String(row.table_name)}.${String(row.column_name)}`);
  return [...required].sort();
}

async function readFacts(executor: SqlExecutor, slug: string, asOf: Date, eligibility: ReadEligibility): Promise<FactRead> {
  const rows: RawRow[] = [];
  const pageSizes: number[] = [];
  for (let page = 0; page < MAX_FACT_PAGES; page++) {
    const offset = page * FACT_PAGE_SIZE;
    const batch = await queryRows<RawRow>(executor, `/* preview:facts */
      SELECT f.id, f.source_id, f.entity_slug, f.fact, f.kind, f.source, f.visibility, f.valid_from, f.valid_until,
        f.expired_at, f.superseded_by, f.source_page_id, f.caused_by_event, f.attributed_to,
        f.source_markdown_slug, f.claim_metric, f.claim_value, f.claim_unit, f.claim_period
      FROM facts f
      WHERE f.source_id = $1 AND f.entity_slug = $2
        AND f.kind = ANY($3::text[]) AND f.visibility = 'world'
        AND f.valid_from <= $4::timestamptz
        AND (f.valid_until IS NULL OR f.valid_until > $4::timestamptz)
        AND (f.expired_at IS NULL OR f.expired_at > $4::timestamptz)
        AND (f.superseded_by IS NULL OR f.valid_until IS NOT NULL OR f.expired_at IS NOT NULL)
        AND ${privateFactFilterForCaller('f')}
        AND ${projectionEligibleSql('facts', 'f', eligibility)}
      ORDER BY f.valid_from DESC, f.id DESC LIMIT $5 OFFSET $6`,
    [PAGE_SOURCE, slug, ['state', 'rule', 'preference'], asOf, FACT_PAGE_SIZE, offset]);
    pageSizes.push(batch.length);
    rows.push(...batch);
    if (batch.length < FACT_PAGE_SIZE) return { rows, pageSizes, capHit: false };
  }
  const [probe] = await queryRows<{ has_more: boolean }>(executor, `/* preview:fact-cap-probe */
    SELECT EXISTS (
      SELECT 1 FROM facts f
      WHERE f.source_id = $1 AND f.entity_slug = $2
        AND f.kind = ANY($3::text[]) AND f.visibility = 'world'
        AND f.valid_from <= $4::timestamptz
        AND (f.valid_until IS NULL OR f.valid_until > $4::timestamptz)
        AND (f.expired_at IS NULL OR f.expired_at > $4::timestamptz)
        AND (f.superseded_by IS NULL OR f.valid_until IS NOT NULL OR f.expired_at IS NOT NULL)
        AND ${privateFactFilterForCaller('f')}
        AND ${projectionEligibleSql('facts', 'f', eligibility)}
      ORDER BY f.valid_from DESC, f.id DESC LIMIT 1 OFFSET $5
    ) AS has_more`, [PAGE_SOURCE, slug, ['state', 'rule', 'preference'], asOf, MAX_FACT_PAGES * FACT_PAGE_SIZE]);
  return { rows, pageSizes, capHit: probe?.has_more === true };
}

function projectEvent(row: RawRow): PreviewEvent | null {
  const id = safeId(row.id);
  const pageId = safeId(row.page_id);
  const date = timelineDate(row.date);
  if (id === null || pageId === null || date === null) return null;
  return {
    kind: 'event', id, page_id: pageId, date,
    source: typeof row.source === 'string' ? row.source : '',
    summary: typeof row.summary === 'string' ? row.summary : '',
    detail: typeof row.detail === 'string' ? row.detail : '',
    source_page_id: row.source_page_id == null ? null : safeId(row.source_page_id),
    event_page_id: row.event_page_id == null ? null : safeId(row.event_page_id),
  };
}

function projectFact(row: RawRow): PreviewFact | null {
  if (row.kind !== 'state' && row.kind !== 'rule' && row.kind !== 'preference') return null;
  const id = safeId(row.id);
  const validFrom = isoInstant(row.valid_from);
  if (id === null || !validFrom || typeof row.source_id !== 'string' || typeof row.entity_slug !== 'string' || typeof row.fact !== 'string') return null;
  const validUntil = isoInstant(row.valid_until);
  const expiredAt = isoInstant(row.expired_at);
  if ((row.valid_until != null && !validUntil) || (row.expired_at != null && !expiredAt)) return null;
  const attribution = row.attributed_to === 'user' || row.attributed_to === 'assistant' || row.attributed_to === 'other'
    ? row.attributed_to : null;
  return {
    kind: 'fact', id, source_id: row.source_id, entity_slug: row.entity_slug,
    fact: row.fact, fact_kind: row.kind, source: typeof row.source === 'string' ? row.source : '',
    source_page_id: row.source_page_id == null ? null : safeId(row.source_page_id),
    caused_by_event: row.caused_by_event == null ? null : safeId(row.caused_by_event),
    valid_from: validFrom, valid_until: validUntil, expired_at: expiredAt,
    superseded_by: row.superseded_by == null ? null : safeId(row.superseded_by),
    set_by: null, attributed_to: attribution,
    claim_metric: typeof row.claim_metric === 'string' ? row.claim_metric : null,
    claim_value: row.claim_value == null ? null : Number.isFinite(Number(row.claim_value)) ? Number(row.claim_value) : null,
    claim_unit: typeof row.claim_unit === 'string' ? row.claim_unit : null,
    claim_period: typeof row.claim_period === 'string' ? row.claim_period : null,
  };
}

function projectLinkedPage(row: RawRow, filters: PreviewBodyFilters, omitRows?: ReadonlySet<number>): PreviewLinkedPage | null {
  const id = safeId(row.id);
  if (id === null || typeof row.slug !== 'string' || typeof row.source_id !== 'string'
    || typeof row.type !== 'string' || typeof row.title !== 'string') return null;
  return {
    kind: row.linked_kind === 'event_page' ? 'event_page' : 'source_page', id, slug: row.slug, source_id: row.source_id,
    type: row.type, title: row.title, quote_text: filteredBody(row.compiled_truth, filters, omitRows),
  };
}

function citationRows(evidence: SummaryEvidenceSet): SummaryEvidenceSet['citations'] {
  const rows: PreviewEvidenceRow[] = [
    ...(evidence.page ? [evidence.page] : []),
    ...evidence.facts,
    ...evidence.events,
    ...evidence.cause_events,
    ...evidence.linked,
  ];
  const unique = new Map<string, PreviewEvidenceRow>();
  for (const row of rows) unique.set(`${row.kind}:${row.id}`, row);
  return [...unique].map(([id, row]) => ({ id, kind: row.kind, row }));
}

/** Execute one page's scoped read through the injected SQL executor. */
async function readEvidenceUnchecked(
  executor: SqlExecutor,
  slug: string,
  asOfInput: string | Date,
  bodyFilters?: PreviewBodyFilters,
  eligibility: ReadEligibility = {},
): Promise<PreviewReaderResult> {
  const asOf = normalizedInstant(asOfInput);
  const cutoffDate = utcDate(asOf);
  const filters = bodyFilters ?? await loadPreviewBodyFilters();
  let missingColumns: string[];
  try {
    missingColumns = await schemaCapabilities(executor, eligibility);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The schema probe failed.';
    return { evidence: emptyEvidence(slug), refusals: [refusal(slug, 'reader_error', `Could not verify the preview schema: ${message}`)] };
  }
  if (missingColumns.length) {
    return {
      evidence: emptyEvidence(slug),
      refusals: [refusal(slug, 'capability_missing', `Summary preview requires pilot columns: ${missingColumns.join(', ')}.`)],
    };
  }

  const pages = await queryRows<RawRow>(executor, `/* preview:page */
    SELECT p.id, p.slug, p.source_id, p.type, p.title, p.compiled_truth, p.body_storage, p.timeline, p.created_at,
      p.updated_at, p.deleted_at, p.frontmatter, p.knowledge_revision
    FROM pages p
    JOIN sources page_source ON page_source.id = p.source_id AND page_source.archived IS NOT TRUE
    WHERE p.slug = $1 AND p.source_id = $2 AND p.deleted_at IS NULL
      AND p.body_storage <> 'segmented'
      AND ${pageVisibilitySql(filters, 'p')}
    ORDER BY p.id LIMIT 2`, [slug, PAGE_SOURCE]);
  const rawPage = pages.find(row => row.slug === slug && row.source_id === PAGE_SOURCE && pageIsVisible(row, filters));
  if (!rawPage) {
    return { evidence: emptyEvidence(slug), refusals: [refusal(slug, 'missing_page', 'No visible page exists in the default source.')] };
  }

  const pageId = safeId(rawPage.id);
  if (pageId === null) {
    return { evidence: emptyEvidence(slug), refusals: [refusal(slug, 'out_of_scope_page', 'The page read did not return a valid page ID.')] };
  }
  const pageOmitRows = filters.omitRowsForPage ? await filters.omitRowsForPage(executor, rawPage) : undefined;
  const summary = filteredBody(rawPage.compiled_truth, filters, pageOmitRows);
  const original = { id: pageId, summary, revision: String(rawPage.knowledge_revision ?? '') };
  const page: PreviewPageEvidence = {
    kind: 'page', id: pageId, slug, source_id: PAGE_SOURCE,
    type: String(rawPage.type ?? ''), title: String(rawPage.title ?? ''),
  };
  const bodyRows = await queryRows<RawRow>(executor, `/* preview:page-body */
    SELECT p.id FROM pages p
    JOIN sources page_source ON page_source.id = p.source_id AND page_source.archived IS NOT TRUE
    WHERE p.id = $1 AND p.source_id = $2 AND p.deleted_at IS NULL
      AND p.body_storage <> 'segmented'
      AND ${pageVisibilitySql(filters, 'p')}
      AND ${pageEligibleSql('p', eligibility)}
      AND p.created_at <= $3::timestamptz AND p.updated_at <= $3::timestamptz
    LIMIT 1`, [pageId, PAGE_SOURCE, asOf]);
  const pageBodyEligible = bodyRows.some(row => safeId(row.id) === pageId);
  const bodyPolicyRows = pageBodyEligible ? [] : await queryRows<RawRow>(executor, `/* preview:page-body-policy */
    SELECT p.id FROM pages p
    JOIN sources page_source ON page_source.id = p.source_id AND page_source.archived IS NOT TRUE
    WHERE p.id = $1 AND p.source_id = $2 AND p.deleted_at IS NULL
      AND p.body_storage <> 'segmented'
      AND ${pageVisibilitySql(filters, 'p')}
      AND ${pageEligibleSql('p', eligibility)}
    LIMIT 1`, [pageId, PAGE_SOURCE]);
  const pagePolicyEligible = bodyPolicyRows.some(row => safeId(row.id) === pageId);
  const visiblePage = pageBodyEligible ? page : null;
  const refusals: PreviewRefusal[] = [];
  if (!pageBodyEligible) {
    refusals.push(pagePolicyEligible
      ? refusal(slug, 'page_body_after_cutoff', 'The current summary body was not present by the cutoff and was withheld from model evidence.')
      : refusal(slug, 'page_ineligible', 'The page failed the proactive trust eligibility policy and was withheld from model evidence.'));
  }

  const factRead = await readFacts(executor, slug, asOf, eligibility);
  const pageSizes = factRead.pageSizes;
  if (factRead.capHit) {
    const evidence = emptyEvidence(slug, original, visiblePage, { rows_seen: factRead.rows.length, page_sizes: pageSizes });
    return { evidence, refusals: [...refusals, refusal(slug, 'fact_page_cap', `Fact paging reached the ${MAX_FACT_PAGES}-page safety cap; the input was held rather than summarized from a partial read.`, pageId)] };
  }

  const facts: PreviewFact[] = [];
  const causeIds = new Set<number>();
  const candidateRows: RawRow[] = [];
  for (const row of factRead.rows) {
    if (row.source_id !== PAGE_SOURCE || row.entity_slug !== slug) {
      refusals.push(refusal(slug, 'wrong_fact_owner', 'A fact row did not belong to the requested default-source page and was withheld.', safeId(row.id) ?? undefined));
      continue;
    }
    if (row.visibility !== 'world') continue;
    const fact = projectFact(row);
    if (!fact) continue;
    candidateRows.push(row);
    if (fact.caused_by_event !== null) causeIds.add(fact.caused_by_event);
  }

  const causeRows = causeIds.size === 0 ? [] : await queryRows<RawRow>(executor, `/* preview:causes */
    SELECT te.id, te.page_id, te.date, te.source, te.summary, te.detail,
      te.source_page_id, te.event_page_id, te.caused_by_event
    FROM timeline_entries te
    JOIN pages owner ON owner.id = te.page_id
    JOIN sources owner_source ON owner_source.id = owner.source_id AND owner_source.archived IS NOT TRUE
    WHERE te.id = ANY($1::int[]) AND te.page_id = $2
      AND owner.source_id = $3 AND owner.slug = $4 AND owner.deleted_at IS NULL
      AND ${pageVisibilitySql(filters, 'owner')}
      AND ${pageEligibleSql('owner', eligibility)}
      AND ${privateTimelineEventFilterForCaller('te')}
      AND ${projectionEligibleSql('timeline_entries', 'te', eligibility)}
      AND ${timelinePointerPredicate('source_page_id', 'cause_source_pointer', '$3', filters, eligibility)}
      AND ${timelinePointerPredicate('caused_by_event', 'cause_page_pointer', '$3', filters, eligibility)}
      AND ${timelinePointerPredicate('event_page_id', 'cause_event_pointer', '$3', filters, eligibility)}
      AND te.date <= $5::date
    ORDER BY te.id`, [[...causeIds].sort((a, b) => a - b), pageId, PAGE_SOURCE, slug, cutoffDate]);
  const causes = new Map<number, PreviewEvent>();
  for (const row of causeRows) {
    if (safeId(row.page_id) !== pageId) continue;
    const event = projectEvent(row);
    if (event) causes.set(event.id, event);
  }

  const displayRows = await queryRows<RawRow>(executor, `/* preview:events */
    SELECT te.id, te.page_id, te.date, te.source, te.summary, te.detail,
      te.source_page_id, te.event_page_id, te.caused_by_event
    FROM timeline_entries te
    JOIN pages owner ON owner.id = te.page_id
    JOIN sources owner_source ON owner_source.id = owner.source_id AND owner_source.archived IS NOT TRUE
    WHERE owner.slug = $1 AND owner.source_id = $2 AND owner.deleted_at IS NULL
      AND ${pageVisibilitySql(filters, 'owner')}
      AND ${pageEligibleSql('owner', eligibility)}
      AND ${privateTimelineEventFilterForCaller('te')}
      AND ${projectionEligibleSql('timeline_entries', 'te', eligibility)}
      AND ${timelinePointerPredicate('source_page_id', 'display_source_pointer', '$2', filters, eligibility)}
      AND ${timelinePointerPredicate('caused_by_event', 'display_cause_pointer', '$2', filters, eligibility)}
      AND ${timelinePointerPredicate('event_page_id', 'display_event_pointer', '$2', filters, eligibility)}
      AND te.page_id = $3 AND te.date <= $4::date
    ORDER BY te.date DESC, te.id DESC LIMIT $5`, [slug, PAGE_SOURCE, pageId, cutoffDate, DISPLAY_EVENT_LIMIT]);
  const events = displayRows.flatMap(row => {
    if (safeId(row.page_id) !== pageId) {
      refusals.push(refusal(slug, 'wrong_event_owner', 'A timeline row was not owned by the resolved page and was withheld.', safeId(row.id) ?? undefined));
      return [];
    }
    const event = projectEvent(row);
    return event ? [event] : [];
  }).sort(eventOrder);
  const causeEvents = [...causes.values()].filter(event => !events.some(display => display.id === event.id)).sort(eventOrder);

  const eventLinkedIds = [...new Set([...events, ...causeEvents]
    .map(event => event.event_page_id).filter((id): id is number => id !== null))].sort((a, b) => a - b);
  const sourceLinkedIds = [...new Set(candidateRows.flatMap(row => {
    if (row.caused_by_event != null) return [];
    const id = safeId(row.source_page_id);
    return id === null ? [] : [id];
  }))].sort((a, b) => a - b);
  const linkedIds = [...new Set([...eventLinkedIds, ...sourceLinkedIds])].sort((a, b) => a - b);
  const linkedRows = linkedIds.length === 0 ? [] : await queryRows<RawRow>(executor, `/* preview:linked-pages */
    SELECT p.id, p.slug, p.source_id, p.type, p.title, p.compiled_truth,
      p.created_at, p.updated_at, p.deleted_at, p.frontmatter,
      CASE WHEN p.id = ANY($1::int[]) AND p.type = $3 THEN 'event_page' ELSE 'source_page' END AS linked_kind
    FROM pages p
    JOIN sources linked_source ON linked_source.id = p.source_id AND linked_source.archived IS NOT TRUE
    WHERE ((p.id = ANY($1::int[]) AND p.type = $3) OR p.id = ANY($2::int[]))
      AND p.source_id = $4 AND p.deleted_at IS NULL
      AND p.created_at <= $5::timestamptz AND p.updated_at <= $5::timestamptz
      AND p.body_storage <> 'segmented'
      AND ${pageVisibilitySql(filters, 'p')}
      AND ${pageEligibleSql('p', eligibility)}
    ORDER BY p.id`, [eventLinkedIds, sourceLinkedIds, 'event', PAGE_SOURCE, asOf]);
  const linked: PreviewLinkedPage[] = [];
  for (const row of linkedRows.filter(candidate => pageIsVisible(candidate, filters))) {
    const omitRows = filters.omitRowsForPage ? await filters.omitRowsForPage(executor, row) : undefined;
    const projected = projectLinkedPage(row, filters, omitRows);
    if (projected) linked.push(projected);
  }
  const foundLinked = new Set(linked.map(row => row.id));
  for (const id of eventLinkedIds) if (!foundLinked.has(id)) {
    refusals.push(refusal(slug, 'linked_page_unavailable_at_cutoff', 'The linked event page was unavailable, out of scope, private, or edited after the cutoff and was withheld.', id));
  }

  for (const row of candidateRows) {
    const fact = projectFact(row);
    if (!fact) continue;
    const causeResolved = fact.caused_by_event !== null
      ? causes.has(fact.caused_by_event)
      : fact.source_page_id !== null && foundLinked.has(fact.source_page_id);
    if (!causeResolved) {
      refusals.push(refusal(slug, 'cause_unresolved', 'The fact reason link could not be resolved to a visible exact event or source page.', fact.id));
      continue;
    }
    facts.push(fact);
  }

  facts.sort((a, b) => b.valid_from.localeCompare(a.valid_from) || b.id - a.id);
  const evidence = emptyEvidence(slug, original, visiblePage, { rows_seen: factRead.rows.length, page_sizes: pageSizes });
  evidence.facts = facts;
  evidence.events = events;
  evidence.cause_events = causeEvents;
  evidence.linked = linked.sort((a, b) => a.id - b.id);
  evidence.citations = citationRows(evidence);
  return { evidence, refusals };
}

export async function readEvidence(
  executor: SqlExecutor,
  slug: string,
  asOfInput: string | Date,
  bodyFilters?: PreviewBodyFilters,
  eligibility?: ReadEligibility,
): Promise<PreviewReaderResult> {
  try {
    const resolved = await resolvePreviewEligibility(executor, eligibility);
    return await readEvidenceUnchecked(executor, slug, asOfInput, bodyFilters, resolved);
  } catch (error) {
    if (!(error instanceof MalformedFrontmatterError)) throw error;
    return {
      evidence: emptyEvidence(slug),
      refusals: [refusal(slug, 'reader_error', error.message)],
    };
  }
}

export function createSqlPreviewReader(
  executor: SqlExecutor,
  bodyFilters?: PreviewBodyFilters,
  eligibility?: ReadEligibility,
): SummaryPreviewReader {
  const resolved = resolvePreviewEligibility(executor, eligibility);
  return { readEvidence: async (slug, asOf) => readEvidence(executor, slug, asOf, bodyFilters, await resolved) };
}
