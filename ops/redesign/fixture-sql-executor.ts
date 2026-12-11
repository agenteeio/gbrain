/**
 * Offline raw-row SQL fixture for summary-preview tests and the --fixture CLI.
 * The plain export omits the visibility-policy source/dependency chain, so a
 * PGLiteEngine cannot be loaded here. This adapter exercises the same injected
 * SQL boundary without connecting to any database.
 */
import { MAX_SEARCH_LIMIT } from '../../src/core/engine.ts';
import { renderFragment, type SqlFragment } from '../../src/core/engine-sql/fragment.ts';
import type { ExecResult, QueryOpts, Row, SqlExecutor } from '../../src/core/engine-sql/executor.ts';

export type PreviewFixtureRow = Record<string, unknown>;

export interface SummaryPreviewFixture {
  asOf: string;
  slugs: string[];
  pages: PreviewFixtureRow[];
  facts: PreviewFixtureRow[];
  events: PreviewFixtureRow[];
  model_outputs: Record<string, unknown>;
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
  const raw = row.frontmatter;
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
  }
  return {};
}

function isPageVisible(row: PreviewFixtureRow): boolean {
  return (frontmatter(row).visibility ?? row.visibility) !== 'private';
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
        ...['id', 'page_id', 'date', 'source', 'summary', 'detail', 'event_page_id', 'source_page_id']
          .map(column => `timeline_entries.${column}`),
      ].filter(column => !this.fixture.missing_columns?.includes(column));
      return result<T>(columns.map(column => {
        const [table_name, column_name] = column.split('.');
        return { table_name, column_name };
      }));
    }

    if (tag === 'page') {
      const [slug, sourceId] = params;
      return result<T>(this.fixture.pages.filter(row => row.slug === slug && row.source_id === sourceId
        && row.deleted_at == null && row.body_storage !== 'segmented'));
    }

    if (tag === 'page-body') {
      const [pageId, sourceId, asOf] = params;
      return result<T>(this.fixture.pages.filter(row => row.id === pageId && row.source_id === sourceId
        && row.deleted_at == null && isPageVisible(row) && epoch(row.created_at) <= epoch(asOf) && epoch(row.updated_at) <= epoch(asOf))
        .map(row => ({ id: row.id })));
    }

    if (tag === 'facts') {
      const [sourceId, slug, kinds, asOf, requestedLimit, offset] = params;
      const eligible = this.fixture.facts.filter(row => row.source_id === sourceId && row.entity_slug === slug
        && Array.isArray(kinds) && kinds.includes(row.kind) && row.visibility === 'world'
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
        && epoch(row.valid_from) <= epoch(asOf)
        && (row.valid_until == null || epoch(row.valid_until) > epoch(asOf))
        && (row.expired_at == null || epoch(row.expired_at) > epoch(asOf))
        && (row.superseded_by == null || row.valid_until != null || row.expired_at != null));
      return result<T>([{ has_more: eligible.length > Number(offset) }]);
    }

    if (tag === 'causes') {
      const [ids, ownerId, sourceId, slug, cutoff] = params;
      const wanted = new Set(Array.isArray(ids) ? ids : []);
      const owner = this.fixture.pages.find(row => row.id === ownerId && row.source_id === sourceId && row.slug === slug
        && row.deleted_at == null && isPageVisible(row));
      if (!owner) return result<T>([]);
      const rows = this.fixture.events.filter(row => wanted.has(row.id) && row.page_id === ownerId
        && String(row.date).slice(0, 10) <= String(cutoff)).sort((a, b) => Number(a.id) - Number(b.id));
      return result<T>(rows);
    }

    if (tag === 'events') {
      const [slug, sourceId, ownerId, cutoff, limit] = params;
      const owner = this.fixture.pages.find(row => row.id === ownerId && row.source_id === sourceId && row.slug === slug
        && row.deleted_at == null && isPageVisible(row));
      if (!owner) return result<T>([]);
      const rows = this.fixture.events.filter(row => row.page_id === ownerId && String(row.date).slice(0, 10) <= String(cutoff))
        .sort((a, b) => String(b.date).localeCompare(String(a.date)) || Number(b.id) - Number(a.id))
        .slice(0, Number(limit));
      return result<T>(rows);
    }

    if (tag === 'linked-pages') {
      const [eventIds, sourceIds, type, sourceId, asOf] = params;
      const eventWanted = new Set(Array.isArray(eventIds) ? eventIds : []);
      const sourceWanted = new Set(Array.isArray(sourceIds) ? sourceIds : []);
      const rows = this.fixture.pages.filter(row => ((eventWanted.has(row.id) && row.type === type) || sourceWanted.has(row.id))
        && row.source_id === sourceId && row.deleted_at == null && row.body_storage !== 'segmented' && isPageVisible(row)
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
