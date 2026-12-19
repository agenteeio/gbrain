import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { Page, PageInput } from '../../src/core/types.ts';

export interface RunOptions {
  apply: boolean;
  pageIds: number[];
  slug?: string;
  limit?: number;
  backupDir?: string;
}

interface CliOptions {
  apply: boolean;
  slug?: string;
  limit?: number;
  backupDir?: string;
  pagesFile?: string;
}

interface PageIdentity {
  id: number;
  slug: string;
}

interface FactPageData {
  page: Page;
  clientFactId: number;
  companySlug: string;
  client: string;
  eventDate: string;
  meetingSlug: string;
  statement: string;
  quote: string;
  speaker: string;
  offsetSeconds: number | string;
  summary: string;
  detail: string;
  archiveSlug: string;
}

interface ArchiveMatch {
  page: Page;
  created: boolean;
}

interface TimelineRow {
  id: number;
  page_id: number;
  date: string;
  source: string;
  summary: string;
  detail: string;
  source_page_id: number | null;
  event_page_id: number | null;
}

interface BackupFileSystem {
  mkdirSync(path: string, options: { recursive: true; mode: number }): void;
  writeFileSync(path: string, data: string, options: { encoding: 'utf8'; flag: 'wx'; mode: number }): void;
  readFileSync(path: string): Uint8Array;
}

export interface MigrationDependencies {
  backupFileSystem?: BackupFileSystem;
  /** Test seam for making the in-transaction read-back fail. */
  beforeReadback?: (engine: BrainEngine, context: { archiveSlug: string; timelineId: number }) => Promise<void>;
}

export interface MigrationResult {
  mode: 'dry-run' | 'apply';
  pages_checked: number;
  pages_moved: number;
  pages_already_rows: number;
  archive_created: number;
  archive_reused: number;
  pages_skipped_privacy: number;
  pages_rejected: number;
  failures: number;
  moved_slugs: string[];
  already_row_slugs: string[];
  archive_created_slugs: string[];
  archive_reused_slugs: string[];
  privacy_skipped_slugs: string[];
  rejected_slugs: string[];
  failure_slugs: string[];
  failure_details: { slug: string; error: string }[];
  error?: string;
}

const DEFAULT_SOURCE = 'default';
const ARCHIVE_SOURCE = 'archive';
const REQUIRED_TIMELINE_COLUMN = 'source_page_id';
const DEFAULT_BACKUP_DIR = 'agents/CTO/state/gbrain-wp-e-backup-2311';
const DREAM_PAGE_PRIVACY_PATTERN = /\bjhc\b|jhc-makler|jhc-service|\bCASE-\d{4}-\d{4}\b|\bD-N-[A-Z0-9-]+\b|\bMED-DE-[A-Z0-9-]+\b|\bpatient\w*\b|\bdiagnos\w*\b|medical record|gesundheitsdaten|krankengeschichte|\bversicherungsnehmer\w*\b|\bversicherte[rsn]?\b|\b(?:brustkrebs|krebserkrank\w*|behandlung\w*|erkrankung\w*|krankheit\w*|arztbericht\w*|befund\w*|therapie\w*|schadenfall\w*|schadensfall\w*|schadennummer\w*|schadensnummer\w*)\b/i;

class ReadbackMismatch extends Error {}

/** Kept byte-for-byte aligned with isDreamPagePrivacySensitive in gbrain-dream-store.ts. */
function isDreamPagePrivacySensitive(action: unknown, existingPage: unknown | null): boolean {
  return DREAM_PAGE_PRIVACY_PATTERN.test(JSON.stringify(action) ?? '')
    || (existingPage !== null && DREAM_PAGE_PRIVACY_PATTERN.test(JSON.stringify(existingPage) ?? ''));
}

const defaultBackupFileSystem: BackupFileSystem = {
  mkdirSync(path, options) {
    mkdirSync(path, options);
  },
  writeFileSync(path, data, options) {
    writeFileSync(path, data, options);
  },
  readFileSync(path) {
    return readFileSync(path);
  },
};

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function emptyResult(options: Pick<RunOptions, 'apply'>): MigrationResult {
  return {
    mode: options.apply ? 'apply' : 'dry-run',
    pages_checked: 0,
    pages_moved: 0,
    pages_already_rows: 0,
    archive_created: 0,
    archive_reused: 0,
    pages_skipped_privacy: 0,
    pages_rejected: 0,
    failures: 0,
    moved_slugs: [],
    already_row_slugs: [],
    archive_created_slugs: [],
    archive_reused_slugs: [],
    privacy_skipped_slugs: [],
    rejected_slugs: [],
    failure_slugs: [],
    failure_details: [],
  };
}

function addSlug(list: string[], slug: string): void {
  if (!list.includes(slug)) list.push(slug);
}

function redactError(error: unknown): string {
  const raw = String((error as { message?: unknown } | null)?.message ?? error);
  return raw
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, '<redacted-url>')
    .slice(0, 240);
}

function recordFailure(result: MigrationResult, slug: string, error?: unknown): void {
  result.failures++;
  addSlug(result.failure_slugs, slug);
  result.failure_details.push({ slug, error: redactError(error) });
}

function isJhcPage(page: Page): boolean {
  const values = [page.frontmatter.client, page.frontmatter.company, page.frontmatter.company_page];
  return values.some(value => typeof value === 'string' && /jhc/i.test(value));
}

function isClientFactPage(page: Page): boolean {
  const type = String(page.type || page.frontmatter.type || '').toLowerCase().replaceAll('_', '-');
  return type === 'client-fact';
}

function isIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function first200Characters(value: string): string {
  return Array.from(value).slice(0, 200).join('');
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`invalid_${label}`);
  return value;
}

function extractFactPage(page: Page): FactPageData {
  const frontmatter = page.frontmatter;
  const companySlug = requireNonEmptyString(frontmatter.company_page, 'company_page');
  const client = requireNonEmptyString(frontmatter.client, 'client');
  const eventDate = requireNonEmptyString(frontmatter.event_date, 'event_date');
  const meetingSlug = requireNonEmptyString(frontmatter.source_slug, 'source_slug');
  if (!isIsoDate(eventDate)) throw new Error('invalid_event_date');

  const evidence = Array.isArray(frontmatter.evidence) ? frontmatter.evidence[0] : null;
  if (!evidence || typeof evidence !== 'object') throw new Error('missing_evidence');
  const evidenceRecord = evidence as Record<string, unknown>;
  const quote = requireNonEmptyString(evidenceRecord.quote, 'quote');
  const speaker = requireNonEmptyString(evidenceRecord.speaker ?? frontmatter.speaker, 'speaker');
  const offsetValue = evidenceRecord.offset_seconds ?? frontmatter.offset_seconds;
  const offsetSeconds = typeof offsetValue === 'number' && Number.isFinite(offsetValue)
    ? offsetValue
    : typeof offsetValue === 'string' && offsetValue.length > 0
      ? offsetValue
      : null;
  if (offsetSeconds === null) throw new Error('invalid_offset_seconds');

  const statementValue = frontmatter.statement;
  const statement = typeof statementValue === 'string' ? statementValue : page.compiled_truth ?? '';
  const summary = statement.trim().length > 0 ? statement : first200Characters(quote);
  const detail = `${quote}\n\nSpeaker: ${speaker}\nOffset seconds: ${String(offsetSeconds)}`;

  return {
    page,
    clientFactId: page.id,
    companySlug,
    client,
    eventDate,
    meetingSlug,
    statement,
    quote,
    speaker,
    offsetSeconds,
    summary,
    detail,
    archiveSlug: `client-fact-quotes/${page.id}`,
  };
}

function isValidArchiveQuote(page: Page, quote: string): boolean {
  const fm = page.frontmatter ?? {};
  const offset = fm.offset_seconds;
  const offsetOk = (typeof offset === 'number' && Number.isFinite(offset))
    || (typeof offset === 'string' && offset.trim().length > 0);
  return page.type === 'source'
    && page.deleted_at == null
    && page.compiled_truth === quote
    && fm.kind === 'transcript'
    && typeof fm.source_slug === 'string' && fm.source_slug.length > 0
    && typeof fm.speaker === 'string' && fm.speaker.length > 0
    && offsetOk;
}

function sameArchiveMetadata(page: Page, data: FactPageData): boolean {
  return isValidArchiveQuote(page, data.quote)
    && page.frontmatter.source_slug === data.meetingSlug
    && page.frontmatter.speaker === data.speaker
    && page.frontmatter.offset_seconds === data.offsetSeconds;
}

function sameArchiveRecord(page: Page, expected: Page): boolean {
  return page.type === 'source'
    && page.id === expected.id
    && page.slug === expected.slug
    && isValidArchiveQuote(page, expected.compiled_truth)
    && page.frontmatter.kind === expected.frontmatter.kind
    && page.frontmatter.source_slug === expected.frontmatter.source_slug
    && page.frontmatter.speaker === expected.frontmatter.speaker
    && page.frontmatter.offset_seconds === expected.frontmatter.offset_seconds;
}

async function ensureSourcePageIdColumn(engine: BrainEngine): Promise<void> {
  const rows = await engine.executeRaw<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'timeline_entries'
        AND column_name = $1`,
    [REQUIRED_TIMELINE_COLUMN],
  );
  if (!rows.some(row => row.column_name === REQUIRED_TIMELINE_COLUMN)) {
    throw new Error('missing_required_column_timeline_entries_source_page_id');
  }
}

async function ensureArchiveSource(engine: BrainEngine): Promise<void> {
  const rows = await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE id=$1', [ARCHIVE_SOURCE]);
  if (rows.length === 0) throw new Error('missing_archive_source');
}

async function readPageRowJson(engine: BrainEngine, id: number): Promise<string | null> {
  const rows = await engine.executeRaw<{ row_json: string }>(
    'SELECT row_to_json(p)::text AS row_json FROM pages p WHERE p.source_id=$1 AND p.id=$2',
    [DEFAULT_SOURCE, id],
  );
  return rows[0]?.row_json ?? null;
}

function writeBackup(backupDir: string, id: number, rowJson: string, fileSystem: BackupFileSystem): string {
  fileSystem.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const expected = Buffer.from(rowJson, 'utf8');
  for (let suffix = 0; suffix < 10000; suffix++) {
    const filename = suffix === 0 ? `${id}.json` : `${id}-${suffix}.json`;
    const path = join(backupDir, filename);
    try {
      fileSystem.writeFileSync(path, rowJson, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    const actual = Buffer.from(fileSystem.readFileSync(path));
    if (!actual.equals(expected) || sha256(actual) !== sha256(expected)) throw new Error('backup_readback_mismatch');
    return path;
  }
  throw new Error('backup_name_exhausted');
}

async function findArchivePage(engine: BrainEngine, data: FactPageData): Promise<Page | null> {
  const deterministic = await engine.getPage(data.archiveSlug, { sourceId: ARCHIVE_SOURCE, includeDeleted: true });
  if (deterministic) {
    if (deterministic.deleted_at) throw new Error('archive_slug_is_deleted');
    if (!isValidArchiveQuote(deterministic, data.quote)) throw new Error('archive_slug_conflict');
  }

  const exactRows = await engine.executeRaw<{ id: number; slug: string }>(
    `SELECT id, slug FROM pages
      WHERE source_id=$1 AND type='source' AND compiled_truth=$2 AND deleted_at IS NULL
      ORDER BY id`,
    [ARCHIVE_SOURCE, data.quote],
  );
  for (const row of exactRows) {
    const candidate = await engine.getPage(row.slug, { sourceId: ARCHIVE_SOURCE });
    if (candidate?.id === row.id && candidate.slug === row.slug && isValidArchiveQuote(candidate, data.quote)) {
      return candidate;
    }
  }
  return deterministic ?? null;
}

async function createOrReuseArchivePage(engine: BrainEngine, data: FactPageData): Promise<ArchiveMatch> {
  const existing = await findArchivePage(engine, data);
  if (existing) return { page: existing, created: false };

  const input: PageInput = {
    type: 'source',
    title: `Client fact quote ${data.clientFactId}`,
    compiled_truth: data.quote,
    frontmatter: {
      kind: 'transcript',
      source_slug: data.meetingSlug,
      speaker: data.speaker,
      offset_seconds: data.offsetSeconds,
    },
  };
  await engine.putPage(data.archiveSlug, input, { sourceId: ARCHIVE_SOURCE, inline: true });
  const created = await engine.getPage(data.archiveSlug, { sourceId: ARCHIVE_SOURCE });
  if (!created || !sameArchiveMetadata(created, data)) throw new ReadbackMismatch('archive_readback_mismatch');
  return { page: created, created: true };
}

async function timelineRowsForFact(
  engine: BrainEngine,
  companyId: number,
  data: FactPageData,
): Promise<TimelineRow[]> {
  return engine.executeRaw<TimelineRow>(
    `SELECT id, page_id, to_char(date, 'YYYY-MM-DD') AS date, source, summary, detail,
            source_page_id, event_page_id
       FROM timeline_entries
      WHERE page_id=$1 AND date=$2::date AND source=$3 AND summary=$4 AND event_page_id IS NULL
      ORDER BY id`,
    [companyId, data.eventDate, data.archiveSlug, data.summary],
  );
}

function verifyTimelineRow(row: TimelineRow, companyId: number, archiveId: number, data: FactPageData): boolean {
  return Number(row.page_id) === companyId
    && row.date === data.eventDate
    && row.source === data.archiveSlug
    && row.summary === data.summary
    && row.detail === data.detail
    && Number(row.source_page_id) === archiveId
    && row.event_page_id === null;
}

async function readTimelineById(engine: BrainEngine, id: number): Promise<TimelineRow | null> {
  const rows = await engine.executeRaw<TimelineRow>(
    `SELECT id, page_id, to_char(date, 'YYYY-MM-DD') AS date, source, summary, detail,
            source_page_id, event_page_id
       FROM timeline_entries WHERE id=$1`,
    [id],
  );
  return rows[0] ?? null;
}

async function ensureTimelineRow(
  engine: BrainEngine,
  companyId: number,
  archiveId: number,
  companySlug: string,
  data: FactPageData,
): Promise<{ row: TimelineRow; alreadyExisted: boolean }> {
  const priorRows = await timelineRowsForFact(engine, companyId, data);
  if (priorRows.length > 1) throw new Error('timeline_row_ambiguous');
  if (priorRows.length === 1) {
    const prior = priorRows[0]!;
    if (Number(prior.source_page_id) !== archiveId || prior.summary !== data.summary || prior.detail !== data.detail) {
      throw new Error('timeline_row_conflict');
    }
    if (!verifyTimelineRow(prior, companyId, archiveId, data)) throw new ReadbackMismatch('timeline_readback_mismatch');
    return { row: prior, alreadyExisted: true };
  }

  await engine.addTimelineEntry(companySlug, {
    date: data.eventDate,
    summary: data.summary,
    detail: data.detail,
    source: data.archiveSlug,
  }, { sourceId: DEFAULT_SOURCE });

  const insertedRows = await engine.executeRaw<{ id: number }>(
    `SELECT id FROM timeline_entries
      WHERE page_id=$1 AND date=$2::date AND source=$3 AND summary=$4 AND event_page_id IS NULL
      ORDER BY id`,
    [companyId, data.eventDate, data.archiveSlug, data.summary],
  );
  if (insertedRows.length !== 1) throw new Error('timeline_insert_readback_missing');

  await engine.executeRaw(
    'UPDATE timeline_entries SET source_page_id=$2 WHERE id=$1',
    [insertedRows[0]!.id, archiveId],
  );
  const row = await readTimelineById(engine, insertedRows[0]!.id);
  if (!row || !verifyTimelineRow(row, companyId, archiveId, data)) throw new ReadbackMismatch('timeline_readback_mismatch');
  return { row, alreadyExisted: false };
}

async function processPage(
  engine: BrainEngine,
  page: Page,
  data: FactPageData,
  backupRowJson: string | null,
  dependencies: MigrationDependencies,
): Promise<{ archiveCreated: boolean; alreadyExisted: boolean; deletedNow: boolean } | { privacySkipped: true } | { rejected: true }> {
  return engine.transaction(async transactionEngine => {
    await transactionEngine.executeRaw(
      'SELECT id FROM pages WHERE source_id=$1 AND id=$2 FOR UPDATE',
      [DEFAULT_SOURCE, page.id],
    );
    const lockedRowJson = await readPageRowJson(transactionEngine, page.id);
    if (!lockedRowJson) throw new Error('page_missing');
    if (backupRowJson !== null && lockedRowJson !== backupRowJson) throw new Error('page_changed_after_backup');

    const current = await transactionEngine.getPage(page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
    if (!current || current.id !== page.id) throw new Error('page_missing');
    if (isJhcPage(current)) return { rejected: true as const };
    if (isDreamPagePrivacySensitive(current, current)) return { privacySkipped: true as const };
    if (!isClientFactPage(current)) throw new Error('not_a_client_fact_page');

    const currentData = extractFactPage(current);
    if (currentData.quote !== data.quote || currentData.meetingSlug !== data.meetingSlug) throw new Error('page_changed_after_backup');

    const company = await transactionEngine.getPage(currentData.companySlug, { sourceId: DEFAULT_SOURCE });
    if (!company) throw new Error('company_page_missing');

    const archive = await createOrReuseArchivePage(transactionEngine, currentData);
    const archiveReadback = await transactionEngine.getPage(archive.page.slug, { sourceId: ARCHIVE_SOURCE });
    if (!archiveReadback || !sameArchiveRecord(archiveReadback, archive.page)) {
      throw new ReadbackMismatch('archive_readback_mismatch');
    }

    const timeline = await ensureTimelineRow(
      transactionEngine,
      company.id,
      archiveReadback.id,
      currentData.companySlug,
      { ...currentData, archiveSlug: archiveReadback.slug },
    );
    await dependencies.beforeReadback?.(transactionEngine, {
      archiveSlug: archiveReadback.slug,
      timelineId: timeline.row.id,
    });

    const archiveAfterWrite = await transactionEngine.getPage(archiveReadback.slug, { sourceId: ARCHIVE_SOURCE });
    const timelineAfterWrite = await readTimelineById(transactionEngine, timeline.row.id);
    if (
      !archiveAfterWrite
      || !sameArchiveRecord(archiveAfterWrite, archive.page)
      || !timelineAfterWrite
      || !verifyTimelineRow(timelineAfterWrite, company.id, archiveReadback.id, { ...currentData, archiveSlug: archiveReadback.slug })
    ) throw new ReadbackMismatch('migration_readback_mismatch');

    const wasDeleted = current.deleted_at != null;
    if (!wasDeleted) await transactionEngine.softDeletePage(current.slug, { sourceId: DEFAULT_SOURCE });
    const pageAfterDelete = await transactionEngine.getPage(current.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
    if (!pageAfterDelete || pageAfterDelete.deleted_at == null) throw new ReadbackMismatch('page_soft_delete_readback_mismatch');
    return {
      archiveCreated: archive.created,
      alreadyExisted: timeline.alreadyExisted,
      deletedNow: !wasDeleted,
    };
  });
}

interface PlannedState {
  archives: Map<string, { slug: string; id: number }>;
  rows: Map<string, string>;
}

async function previewPage(
  engine: BrainEngine,
  data: FactPageData,
  planned: PlannedState,
): Promise<{ archiveCreated: boolean; alreadyExisted: boolean }> {
  const company = await engine.getPage(data.companySlug, { sourceId: DEFAULT_SOURCE });
  if (!company) throw new Error('company_page_missing');
  const persisted = await findArchivePage(engine, data);
  const plannedArchive = persisted ? undefined : planned.archives.get(data.quote);
  const archiveSlug = persisted?.slug ?? plannedArchive?.slug ?? data.archiveSlug;
  const archiveExists = persisted !== null || plannedArchive !== undefined;

  const priorRows = await timelineRowsForFact(engine, company.id, { ...data, archiveSlug });
  if (priorRows.length > 1) throw new Error('timeline_row_ambiguous');
  if (priorRows.length === 1) {
    const prior = priorRows[0]!;
    if (persisted && verifyTimelineRow(prior, company.id, persisted.id, { ...data, archiveSlug })) {
      return { archiveCreated: false, alreadyExisted: true };
    }
    throw new Error('timeline_row_conflict');
  }

  const rowKey = `${company.id}|${data.eventDate}|${archiveSlug}|${data.summary}`;
  if (planned.rows.has(rowKey)) {
    if (planned.rows.get(rowKey) === data.detail) {
      return { archiveCreated: false, alreadyExisted: true };
    }
    throw new Error('timeline_row_conflict');
  }

  if (!archiveExists) planned.archives.set(data.quote, { slug: data.archiveSlug, id: -1 });
  planned.rows.set(rowKey, data.detail);
  return { archiveCreated: !archiveExists, alreadyExisted: false };
}

export async function runMigrateClientFacts(
  engine: BrainEngine,
  options: RunOptions,
  dependencies: MigrationDependencies = {},
): Promise<MigrationResult> {
  const result = emptyResult(options);
  const planned: PlannedState = { archives: new Map(), rows: new Map() };
  await ensureSourcePageIdColumn(engine);
  await ensureArchiveSource(engine);

  const backupDir = resolve(options.backupDir ?? join(process.env.HOME ?? '.', DEFAULT_BACKUP_DIR));
  const fileSystem = dependencies.backupFileSystem ?? defaultBackupFileSystem;
  const ids = [...new Set(options.pageIds)];
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('invalid_page_ids');
  const selectedIds = options.limit === undefined ? ids : ids.slice(0, options.limit);
  const identityRows = selectedIds.length === 0
    ? []
    : await engine.executeRaw<PageIdentity>(
      'SELECT id, slug FROM pages WHERE source_id=$1 AND id = ANY($2::int[]) ORDER BY id',
      [DEFAULT_SOURCE, selectedIds],
    );
  const identityById = new Map<number, PageIdentity>(identityRows.map(row => [Number(row.id), row] as const));

  for (const id of selectedIds) {
    const identity = identityById.get(id);
    if (options.slug !== undefined && identity?.slug !== options.slug) continue;
    result.pages_checked++;
    if (!identity) {
      recordFailure(result, `id:${id}`);
      continue;
    }

    try {
      const page = await engine.getPage(identity.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
      if (!page || page.id !== id) throw new Error('page_missing');
      if (isJhcPage(page)) {
        result.pages_rejected++;
        addSlug(result.rejected_slugs, page.slug);
        continue;
      }
      if (isDreamPagePrivacySensitive(page, page)) {
        result.pages_skipped_privacy++;
        addSlug(result.privacy_skipped_slugs, page.slug);
        continue;
      }
      if (!isClientFactPage(page)) throw new Error('not_a_client_fact_page');
      const data = extractFactPage(page);
      const company = await engine.getPage(data.companySlug, { sourceId: DEFAULT_SOURCE });
      if (!company) throw new Error('company_page_missing');

      if (!options.apply) {
        const preview = await previewPage(engine, data, planned);
        if (preview.alreadyExisted) {
          result.pages_already_rows++;
          addSlug(result.already_row_slugs, page.slug);
        } else {
          result.pages_moved++;
          addSlug(result.moved_slugs, page.slug);
        }
        if (preview.archiveCreated) {
          result.archive_created++;
          addSlug(result.archive_created_slugs, page.slug);
        } else {
          result.archive_reused++;
          addSlug(result.archive_reused_slugs, page.slug);
        }
        continue;
      }

      const backupRowJson = page.deleted_at == null ? await readPageRowJson(engine, page.id) : null;
      if (page.deleted_at == null && backupRowJson === null) throw new Error('page_backup_source_missing');
      if (backupRowJson !== null) writeBackup(backupDir, page.id, backupRowJson, fileSystem);

      const committed = await processPage(engine, page, data, backupRowJson, dependencies);
      if ('privacySkipped' in committed) {
        result.pages_skipped_privacy++;
        addSlug(result.privacy_skipped_slugs, page.slug);
        continue;
      }
      if ('rejected' in committed) {
        result.pages_rejected++;
        addSlug(result.rejected_slugs, page.slug);
        continue;
      }
      if (committed.archiveCreated) {
        result.archive_created++;
        addSlug(result.archive_created_slugs, page.slug);
      } else {
        result.archive_reused++;
        addSlug(result.archive_reused_slugs, page.slug);
      }
      if (committed.alreadyExisted) {
        result.pages_already_rows++;
        addSlug(result.already_row_slugs, page.slug);
      } else {
        result.pages_moved++;
        addSlug(result.moved_slugs, page.slug);
      }
    } catch (error) {
      recordFailure(result, identity.slug, error);
    }
  }

  for (const values of [
    result.moved_slugs,
    result.already_row_slugs,
    result.archive_created_slugs,
    result.archive_reused_slugs,
    result.privacy_skipped_slugs,
    result.rejected_slugs,
    result.failure_slugs,
  ]) values.sort();
  return result;
}

export function parsePageIds(contents: string): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    const lines = contents.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
    parsed = lines;
  }
  const values = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { ids?: unknown }).ids)
      ? (parsed as { ids: unknown[] }).ids
      : null;
  if (!values) throw new Error('invalid_pages_file');
  const ids: number[] = [];
  for (const value of values) {
    const candidate = typeof value === 'object' && value !== null && 'id' in value
      ? (value as { id: unknown }).id
      : value;
    const id = typeof candidate === 'number' ? candidate : typeof candidate === 'string' && /^\d+$/.test(candidate) ? Number(candidate) : NaN;
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('invalid_pages_file_id');
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { apply: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--apply') options.apply = true;
    else if (arg === '--dry-run') options.apply = false;
    else if (arg === '--slug') {
      const value = argv[++index];
      if (!value) throw new Error('missing_slug');
      options.slug = value;
    } else if (arg === '--limit') {
      const value = argv[++index];
      const limit = Number(value);
      if (!value || !Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid_limit');
      options.limit = limit;
    } else if (arg === '--backup-dir') {
      const value = argv[++index];
      if (!value) throw new Error('missing_backup_dir');
      options.backupDir = value;
    } else if (arg === '--pages-file') {
      const value = argv[++index];
      if (!value) throw new Error('missing_pages_file');
      options.pagesFile = value;
    } else {
      throw new Error('invalid_argument');
    }
  }
  return options;
}

function safeError(error: unknown): string {
  if (error instanceof Error && /^missing_required_column_|^missing_archive_source$|^missing_home$|^invalid_pages_file/.test(error.message)) {
    return error.message;
  }
  if (error instanceof Error && /^invalid_limit$|^invalid_argument$|^missing_slug$|^missing_backup_dir$|^missing_pages_file$/.test(error.message)) {
    return error.message;
  }
  return error instanceof Error ? error.name || 'migration_error' : 'migration_error';
}

function resultWithFatalError(options: Pick<CliOptions, 'apply'>, error: unknown): MigrationResult {
  return { ...emptyResult(options), failures: 1, error: safeError(error) };
}

async function main(): Promise<void> {
  let options: CliOptions = { apply: false };
  let engine: BrainEngine | null = null;
  try {
    options = parseArgs(process.argv.slice(2));
    const home = process.env.HOME;
    if (!home) throw new Error('missing_home');
    const pagesFile = resolve(options.pagesFile ?? join(import.meta.dir, '../../WP-E/pages.json'));
    const pageIds = parsePageIds(readFileSync(pagesFile, 'utf8'));
    const config = JSON.parse(readFileSync(resolve(home, '.gbrain/config.json'), 'utf8'));
    const [{ createEngine }, { toEngineConfig }] = await Promise.all([
      import('../../src/core/engine-factory.ts'),
      import('../../src/core/config.ts'),
    ]);
    const engineConfig = toEngineConfig(config);
    engine = await createEngine(engineConfig);
    await engine.connect(engineConfig);
    const result = await runMigrateClientFacts(engine, {
      apply: options.apply,
      pageIds,
      ...(options.slug !== undefined ? { slug: options.slug } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.backupDir !== undefined ? { backupDir: options.backupDir } : {}),
    });
    console.log(JSON.stringify(result));
    process.exitCode = result.failures > 0 ? 1 : 0;
  } catch (error) {
    console.log(JSON.stringify(resultWithFatalError(options, error)));
    process.exitCode = 1;
  } finally {
    if (engine) await engine.disconnect().catch(() => {});
  }
}

if (import.meta.main) await main();
