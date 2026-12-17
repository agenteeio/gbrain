/**
 * Offline raw-row SQL fixture for summary-preview tests and the --fixture CLI.
 * The plain export omits the visibility-policy source/dependency chain, so a
 * PGLiteEngine cannot be loaded here. This adapter exercises the same injected
 * SQL boundary without connecting to any database.
 */
import { MAX_SEARCH_LIMIT } from '../../src/core/engine.ts';
import { renderFragment, type SqlFragment } from '../../src/core/engine-sql/fragment.ts';
import type { ExecResult, QueryOpts, Row, SqlExecutor } from '../../src/core/engine-sql/executor.ts';
import { ACTIVATION_REASON_FAMILIES, ACTIVATION_TIER_CEILING } from '../../src/core/eligibility/sql.ts';
import { TRUST_TIER_RANK } from '../../src/core/trust/tier.ts';
import { parseFrontmatter } from './preview-summary-reader.ts';

export type PreviewFixtureRow = Record<string, unknown>;

export interface SummaryPreviewFixture {
  asOf: string;
  slugs: string[];
  pages: PreviewFixtureRow[];
  facts: PreviewFixtureRow[];
  events: PreviewFixtureRow[];
  model_outputs: Record<string, unknown>;
  config?: Record<string, string>;
  write_gate_receipts?: Array<{ target_table: string; target_id: string; verdict: string; reason_families: string[] }>;
  archived_sources?: string[];
  missing_columns?: string[];
}

export interface CapturedPreviewSql {
  sql: string;
  params: unknown[];
}

function epoch(value: unknown): number {
  if (value == null) return Number.NaN;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return parsed.getTime();
}

function result<T>(rows: unknown[]): ExecResult<T> {
  return { rows: rows as T[], affectedRows: rows.length };
}

function frontmatter(row: PreviewFixtureRow): Record<string, unknown> {
  return parseFrontmatter(row.frontmatter, typeof row.slug === 'string' ? row.slug : '(unknown page)');
}

function isPageVisible(row: PreviewFixtureRow): boolean {
  return (frontmatter(row).visibility ?? row.visibility) !== 'private';
}

function isPageLive(fixture: SummaryPreviewFixture, row: PreviewFixtureRow | undefined): row is PreviewFixtureRow {
  return !!row && row.deleted_at == null && !fixture.archived_sources?.includes(String(row.source_id));
}

function hasActivationFlag(fixture: SummaryPreviewFixture, table: string, row: PreviewFixtureRow): boolean {
  const tier = String(row.trust_tier ?? 'unknown');
  const ceiling = TRUST_TIER_RANK[ACTIVATION_TIER_CEILING];
  return TRUST_TIER_RANK[tier as keyof typeof TRUST_TIER_RANK] <= ceiling
    && (fixture.write_gate_receipts ?? []).some(receipt => receipt.target_table === table
      && receipt.target_id === String(row.id) && receipt.verdict === 'flag'
      && receipt.reason_families.some(reason => (ACTIVATION_REASON_FAMILIES as readonly string[]).includes(reason)));
}

function isEligible(fixture: SummaryPreviewFixture, table: string, row: PreviewFixtureRow): boolean {
  const config = fixture.config ?? {};
  const floor = config['trust.read_policy'] === 'filter' ? TRUST_TIER_RANK.unknown : undefined;
  const rowTier = TRUST_TIER_RANK[String(row.trust_tier ?? 'unknown') as keyof typeof TRUST_TIER_RANK];
  if (floor !== undefined && (rowTier === undefined || rowTier < floor)) return false;
  if (config['trust.agent_activation'] === 'suppress' && hasActivationFlag(fixture, table, row)) return false;
  return true;
}

function visiblePage(fixture: SummaryPreviewFixture, row: PreviewFixtureRow | undefined): row is PreviewFixtureRow {
  return isPageLive(fixture, row) && isPageVisible(row) && isEligible(fixture, 'pages', row);
}

function timelineReadable(fixture: SummaryPreviewFixture, row: PreviewFixtureRow, ownerId: unknown, sourceId: unknown, slug?: unknown): boolean {
  const owner = fixture.pages.find(page => page.id === ownerId);
  if (!visiblePage(fixture, owner) || owner.source_id !== sourceId || owner.id !== row.page_id
    || (slug !== undefined && owner.slug !== slug) || !isEligible(fixture, 'timeline_entries', row)) return false;
  for (const column of ['source_page_id', 'caused_by_event', 'event_page_id'] as const) {
    const pointer = row[column];
    if (pointer == null) continue;
    const page = fixture.pages.find(candidate => candidate.id === pointer);
    if (!visiblePage(fixture, page) || page.source_id !== sourceId) return false;
  }
  return true;
}

class PreviewFixtureSqlExecutor implements SqlExecutor {
  readonly dialect = 'pglite' as const;
  readonly capabilities = {
    maxBindParamsPerStatement: 30_000,
    transactionAdvisoryLocks: false,
    probesEmbeddingCast: false,
  } as const;
  readonly captures: CapturedPreviewSql[] = [];

  constructor(private readonly fixture: SummaryPreviewFixture) {}

  async query<T = Row>(sql: string, params: readonly unknown[] = [], _opts?: QueryOpts): Promise<ExecResult<T>> {
    this.captures.push({ sql, params: structuredClone([...params]) });
    const tag = sql.match(/\/\* preview:([a-z-]+) \*\//)?.[1];

    if (tag === 'capabilities') {
      const columns = [
        ...['id', 'slug', 'source_id', 'type', 'title', 'compiled_truth', 'body_storage', 'created_at', 'updated_at', 'deleted_at', 'frontmatter', 'knowledge_revision', 'page_readers', 'folder_rule_ids']
          .map(column => `pages.${column}`),
        ...['id', 'source_id', 'entity_slug', 'fact', 'kind', 'source', 'visibility', 'valid_from', 'valid_until', 'expired_at',
          'source_markdown_slug', 'superseded_by', 'source_page_id', 'caused_by_event', 'attributed_to', 'claim_metric', 'claim_value', 'claim_unit', 'claim_period']
          .map(column => `facts.${column}`),
        ...['id', 'page_id', 'date', 'source', 'summary', 'detail', 'event_page_id', 'source_page_id', 'caused_by_event']
          .map(column => `timeline_entries.${column}`),
        ...['id', 'archived'].map(column => `sources.${column}`),
        ...['derived_table', 'derived_id'].map(column => `needs_rederive.${column}`),
        ...['target_table', 'target_id', 'verdict', 'reason_families'].map(column => `write_gate_receipts.${column}`),
        'pages.trust_tier', 'facts.trust_tier', 'timeline_entries.trust_tier',
      ].filter(column => !this.fixture.missing_columns?.includes(column));
      return result<T>(columns.map(column => {
        const [table_name, column_name] = column.split('.');
        return { table_name, column_name };
      }));
    }

    if (tag === 'config') {
      const [key] = params;
      const value = typeof key === 'string' ? this.fixture.config?.[key] : undefined;
      return result<T>(value === undefined ? [] : [{ value }]);
    }

    if (tag === 'page') {
      const [slug, sourceId] = params;
      return result<T>(this.fixture.pages.filter(row => row.slug === slug && row.source_id === sourceId
        && isPageLive(this.fixture, row) && row.body_storage !== 'segmented'));
    }

    if (tag === 'page-body') {
      const [pageId, sourceId, asOf] = params;
      return result<T>(this.fixture.pages.filter(row => row.id === pageId && row.source_id === sourceId
        && isPageLive(this.fixture, row) && isPageVisible(row) && row.body_storage !== 'segmented'
        && isEligible(this.fixture, 'pages', row)
        && epoch(row.created_at) <= epoch(asOf) && epoch(row.updated_at) <= epoch(asOf))
        .map(row => ({ id: row.id })));
    }

    if (tag === 'page-body-policy') {
      const [pageId, sourceId] = params;
      return result<T>(this.fixture.pages.filter(row => row.id === pageId && row.source_id === sourceId
        && isPageLive(this.fixture, row) && isPageVisible(row) && row.body_storage !== 'segmented'
        && isEligible(this.fixture, 'pages', row))
        .map(row => ({ id: row.id })));
    }

    if (tag === 'facts') {
      const [sourceId, slug, kinds, asOf, requestedLimit, offset] = params;
      const eligible = this.fixture.facts.filter(row => row.source_id === sourceId && row.entity_slug === slug
        && Array.isArray(kinds) && kinds.includes(row.kind) && row.visibility === 'world'
        && isEligible(this.fixture, 'facts', row)
        && epoch(row.valid_from) <= epoch(asOf)
        && (row.valid_until == null || epoch(row.valid_until) > epoch(asOf))
        && (row.expired_at == null || epoch(row.expired_at) > epoch(asOf))
        && (row.superseded_by == null || row.valid_until != null || row.expired_at != null))
        .sort((a, b) => epoch(b.valid_from) - epoch(a.valid_from) || Number(b.id) - Number(a.id));
      const cap = Math.min(Number(requestedLimit) || MAX_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
      const start = Number(offset) || 0;
      return result<T>(eligible.slice(start, start + cap));
    }

    if (tag === 'fact-cap-probe') {
      const [sourceId, slug, kinds, asOf, offset] = params;
      const eligible = this.fixture.facts.filter(row => row.source_id === sourceId && row.entity_slug === slug
        && Array.isArray(kinds) && kinds.includes(row.kind) && row.visibility === 'world'
        && isEligible(this.fixture, 'facts', row)
        && epoch(row.valid_from) <= epoch(asOf)
        && (row.valid_until == null || epoch(row.valid_until) > epoch(asOf))
        && (row.expired_at == null || epoch(row.expired_at) > epoch(asOf))
        && (row.superseded_by == null || row.valid_until != null || row.expired_at != null));
      return result<T>([{ has_more: eligible.length > Number(offset) }]);
    }

    if (tag === 'causes') {
      const [ids, ownerId, sourceId, slug, cutoff] = params;
      const wanted = new Set(Array.isArray(ids) ? ids : []);
      const owner = this.fixture.pages.find(row => row.id === ownerId && row.source_id === sourceId && row.slug === slug);
      if (!owner) return result<T>([]);
      const rows = this.fixture.events.filter(row => wanted.has(row.id) && timelineReadable(this.fixture, row, ownerId, sourceId, slug)
        && String(row.date).slice(0, 10) <= String(cutoff)).sort((a, b) => Number(a.id) - Number(b.id));
      return result<T>(rows);
    }

    if (tag === 'events') {
      const [slug, sourceId, ownerId, cutoff, limit] = params;
      const owner = this.fixture.pages.find(row => row.id === ownerId && row.source_id === sourceId && row.slug === slug);
      if (!owner) return result<T>([]);
      const rows = this.fixture.events.filter(row => timelineReadable(this.fixture, row, ownerId, sourceId, slug)
        && String(row.date).slice(0, 10) <= String(cutoff))
        .sort((a, b) => String(b.date).localeCompare(String(a.date)) || Number(b.id) - Number(a.id))
        .slice(0, Number(limit));
      return result<T>(rows);
    }

    if (tag === 'linked-pages') {
      const [eventIds, sourceIds, type, sourceId, asOf] = params;
      const eventWanted = new Set(Array.isArray(eventIds) ? eventIds : []);
      const sourceWanted = new Set(Array.isArray(sourceIds) ? sourceIds : []);
      const rows = this.fixture.pages.filter(row => ((eventWanted.has(row.id) && row.type === type) || sourceWanted.has(row.id))
        // Let the reader validate linked-page frontmatter and return its typed hold.
        && row.source_id === sourceId && visiblePage(this.fixture, row) && row.body_storage !== 'segmented'
        && epoch(row.created_at) <= epoch(asOf) && epoch(row.updated_at) <= epoch(asOf))
        .sort((a, b) => Number(a.id) - Number(b.id))
        .map(row => ({ ...row, linked_kind: eventWanted.has(row.id) && row.type === type ? 'event_page' : 'source_page' }));
      return result<T>(rows);
    }

    throw new Error(`unsupported_fixture_sql:${tag ?? sql.slice(0, 60)}`);
  }

  async run<T = Row>(fragment: SqlFragment, opts?: QueryOpts): Promise<ExecResult<T>> {
    const rendered = renderFragment(fragment);
    return this.query<T>(rendered.text, rendered.params, opts);
  }

  async executeRaw<T = Row>(_sql: string, _params?: unknown[], _opts?: QueryOpts): Promise<T[]> {
    throw new Error('fixture_executor_read_only');
  }

  async unsafe<T = Row>(_sql: string, _params: readonly unknown[]): Promise<ExecResult<T>> {
    throw new Error('fixture_executor_read_only');
  }

  async transaction<T>(_fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    throw new Error('fixture_executor_read_only');
  }
}

export interface PreviewFixtureExecutor {
  executor: SqlExecutor & { readonly captures: CapturedPreviewSql[] };
  close(): Promise<void>;
}

/** Supplies fixture rows at the same injected executor seam used by readEvidence. */
export async function createPreviewFixtureExecutor(fixture: SummaryPreviewFixture): Promise<PreviewFixtureExecutor> {
  const executor = new PreviewFixtureSqlExecutor(fixture) as SqlExecutor & { readonly captures: CapturedPreviewSql[] };
  return { executor, async close() {} };
}
