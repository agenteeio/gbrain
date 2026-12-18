import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { BrainEngine, FactKind } from '../../src/core/engine.ts';
import type { Page, PageInput } from '../../src/core/types.ts';

export interface RunOptions {
  apply: boolean;
  pageIds: number[];
  kinds: Map<number, string>;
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

interface StatementPageData {
  page: Page;
  kind: StatementFactKind;
  pageUuid: string;
  companySlug: string;
  client: string;
  statement: string;
  context: string;
  createdDate: string;
  replaces: string[];
  fingerprint?: string;
}

interface ArchiveMatch {
  page: Page;
  created: boolean;
}

interface FactRow {
  id: number;
  source_id: string;
  entity_slug: string;
  kind: string;
  fact: string;
  context: string;
  valid_from: string;
  valid_until: string | null;
  expired_at: string | null;
  source: string;
  source_session: string;
  source_page_id: number | null;
  superseded_by: number | null;
}

interface BackupFileSystem {
  mkdirSync(path: string, options: { recursive: true; mode: number }): void;
  writeFileSync(path: string, data: string, options: { encoding: 'utf8'; flag: 'wx'; mode: number }): void;
  readFileSync(path: string): Uint8Array;
}

export interface MigrationDependencies {
  backupFileSystem?: BackupFileSystem;
  /** Test seam for making the in-transaction read-back fail. */
  beforeReadback?: (engine: BrainEngine, context: { archiveSlug: string; factId: number }) => Promise<void>;
  /** Test seam for making a supersession validity read-back fail. */
  beforeSupersededReadback?: (engine: BrainEngine, context: { targetFactId: number; replacingFactId: number }) => Promise<void>;
}

export interface MigrationResult {
  mode: 'dry-run' | 'apply';
  pages_checked: number;
  pages_migrated: number;
  pages_already_done: number;
  facts_inserted: number;
  facts_existing: number;
  archive_created: number;
  archive_reused: number;
  superseded_links: number;
  replaces_unresolved: number;
  privacy_skipped: number;
  pages_rejected: number;
  failures: number;
  counts_by_client: Record<string, number>;
  migrated_slugs: string[];
  already_done_slugs: string[];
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
const REQUIRED_FACT_COLUMN = 'source_page_id';
const FACT_SOURCE = 'client-fact-migration';
const DEFAULT_BACKUP_DIR = 'agents/CTO/state/gbrain-wp-e2-backup-2311';
const FACT_KINDS = new Set(['state', 'rule', 'preference']);
type StatementFactKind = Extract<FactKind, 'state' | 'rule' | 'preference'>;

function isStatementFactKind(kind: string): kind is StatementFactKind {
  return FACT_KINDS.has(kind);
}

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
    pages_migrated: 0,
    pages_already_done: 0,
    facts_inserted: 0,
    facts_existing: 0,
    archive_created: 0,
    archive_reused: 0,
    superseded_links: 0,
    replaces_unresolved: 0,
    privacy_skipped: 0,
    pages_rejected: 0,
    failures: 0,
    counts_by_client: {},
    migrated_slugs: [],
    already_done_slugs: [],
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

function safeFailureText(error: unknown): string {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  if (/^[a-zA-Z0-9_-]+$/.test(message)) return message;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && /^[a-zA-Z0-9_-]+$/.test(name) ? name : 'migration_error';
}

function recordFailure(result: MigrationResult, slug: string, error?: unknown): void {
  result.failures++;
  addSlug(result.failure_slugs, slug);
  result.failure_details.push({ slug, error: safeFailureText(error ?? 'migration_error') });
}

function isJhcPage(page: Page): boolean {
  const values = [page.frontmatter.client, page.frontmatter.company, page.frontmatter.company_page];
  return values.some(value => typeof value === 'string' && /jhc/i.test(value));
}

function isStatementFactPage(page: Page): boolean {
  const type = String(page.type || page.frontmatter.type || '').toLowerCase().replaceAll('_', '-');
  return type === 'client-fact';
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`invalid_${label}`);
  return value;
}

function normalizeStatement(value: string): string {
  return value.replace(/^\s*#+\s+/, '').trim();
}

function optionalSlug(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  return value.trim();
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function extractStatementPage(page: Page, createdDate: string, kind: StatementFactKind): StatementPageData {
  const frontmatter = page.frontmatter ?? {};
  const pageUuid = requireNonEmptyString(frontmatter.id, 'page_id');
  const companySlug = requireNonEmptyString(frontmatter.company_page, 'company_page');
  const client = requireNonEmptyString(frontmatter.client, 'client');
  if (frontmatter.fact_type !== 'stated') throw new Error('invalid_fact_type');
  if (typeof frontmatter.statement !== 'string') throw new Error('missing_statement');
  const statement = normalizeStatement(frontmatter.statement);
  if (!statement) throw new Error('missing_statement');
  if (frontmatter.replaces !== undefined && !Array.isArray(frontmatter.replaces)) throw new Error('invalid_replaces');
  const replaces = Array.isArray(frontmatter.replaces)
    ? frontmatter.replaces.filter((value): value is string => typeof value === 'string' && value.trim().length > 0).map(value => value.trim())
    : [];
  const sources = Array.isArray(frontmatter.sources) ? frontmatter.sources : [];
  const firstSource = sources[0] && typeof sources[0] === 'object'
    ? optionalSlug((sources[0] as Record<string, unknown>).slug)
    : null;
  const evidence = Array.isArray(frontmatter.evidence) ? frontmatter.evidence : [];
  const firstEvidence = evidence[0] && typeof evidence[0] === 'object'
    ? optionalText((evidence[0] as Record<string, unknown>).quote)
    : null;
  const contextParts = [`Migrated client fact ${page.slug}`];
  if (firstSource) contextParts.push(`source: ${firstSource}`);
  if (firstEvidence) contextParts.push(`evidence: "${firstEvidence}"`);
  const fingerprint = optionalSlug(frontmatter.statement_fingerprint) ?? undefined;
  return {
    page,
    kind,
    pageUuid,
    companySlug,
    client,
    statement,
    context: contextParts.join('; '),
    createdDate,
    replaces,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
  };
}

function jsonSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonSort);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, jsonSort(entry)]),
    );
  }
  return value;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(jsonSort(left)) === JSON.stringify(jsonSort(right));
}

function archiveInput(data: StatementPageData): PageInput {
  return {
    type: 'source',
    title: data.page.title,
    compiled_truth: data.page.compiled_truth,
    frontmatter: { ...data.page.frontmatter, kind: 'transcript' },
  };
}

function sameArchivePage(page: Page, expected: PageInput): boolean {
  return page.type === 'source'
    && page.title === expected.title
    && page.compiled_truth === expected.compiled_truth
    && sameJson(page.frontmatter, expected.frontmatter);
}

async function ensureFactSourcePageColumn(engine: BrainEngine): Promise<void> {
  const rows = await engine.executeRaw<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'facts'
        AND column_name = $1`,
    [REQUIRED_FACT_COLUMN],
  );
  if (!rows.some(row => row.column_name === REQUIRED_FACT_COLUMN)) {
    throw new Error('missing_required_column_facts_source_page_id');
  }
}

async function ensureArchiveSource(engine: BrainEngine): Promise<void> {
  const rows = await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE id=$1', [ARCHIVE_SOURCE]);
  if (rows.length === 0) throw new Error('missing_archive_source');
}

async function readCreatedDate(engine: BrainEngine, id: number): Promise<string> {
  const rows = await engine.executeRaw<{ created_date: string }>(
    `SELECT to_char((created_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS created_date
       FROM pages WHERE source_id=$1 AND id=$2`,
    [DEFAULT_SOURCE, id],
  );
  if (!rows[0]?.created_date) throw new Error('page_created_at_missing');
  return rows[0].created_date;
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

async function findFactBySession(engine: BrainEngine, sourceSession: string): Promise<FactRow | null> {
  const rows = await engine.executeRaw<FactRow>(
    `SELECT id, source_id, entity_slug, kind, fact, context,
            to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_from,
            to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_until,
            to_char(expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expired_at,
            source, source_session, source_page_id, superseded_by
       FROM facts
      WHERE source_id=$1 AND source_session=$2
      ORDER BY id`,
    [DEFAULT_SOURCE, sourceSession],
  );
  if (rows.length > 1) throw new Error('fact_source_session_ambiguous');
  return rows[0] ?? null;
}

function expectedValidFrom(data: StatementPageData): string {
  return `${data.createdDate}T00:00:00Z`;
}

function assertExistingFactMatches(row: FactRow, data: StatementPageData): void {
  if (
    row.source_id !== DEFAULT_SOURCE
    || row.entity_slug !== data.companySlug
    || row.kind !== data.kind
    || row.fact !== data.statement
    || row.valid_from !== expectedValidFrom(data)
    || row.source !== FACT_SOURCE
    || row.source_session !== `client-fact-statement:${data.pageUuid}`
  ) throw new Error('fact_idempotency_conflict');
}

async function findArchivePage(engine: BrainEngine, data: StatementPageData): Promise<Page | null> {
  const existing = await engine.getPage(data.page.slug, { sourceId: ARCHIVE_SOURCE, includeDeleted: true });
  if (!existing) return null;
  if (existing.deleted_at != null || !sameArchivePage(existing, archiveInput(data))) {
    throw new Error('archive_slug_conflict');
  }
  return existing;
}

async function createOrReuseArchivePage(engine: BrainEngine, data: StatementPageData): Promise<ArchiveMatch> {
  const existing = await findArchivePage(engine, data);
  if (existing) return { page: existing, created: false };
  const input = archiveInput(data);
  await engine.putPage(data.page.slug, input, { sourceId: ARCHIVE_SOURCE, inline: true });
  const created = await engine.getPage(data.page.slug, { sourceId: ARCHIVE_SOURCE, includeDeleted: true });
  if (!created || created.deleted_at != null || !sameArchivePage(created, input)) {
    throw new ReadbackMismatch('archive_readback_mismatch');
  }
  return { page: created, created: true };
}

async function readFactById(engine: BrainEngine, id: number): Promise<FactRow | null> {
  const rows = await engine.executeRaw<FactRow>(
    `SELECT id, source_id, entity_slug, kind, fact, context,
            to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_from,
            to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_until,
            to_char(expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expired_at,
            source, source_session, source_page_id, superseded_by
       FROM facts WHERE id=$1 AND source_id=$2`,
    [id, DEFAULT_SOURCE],
  );
  return rows[0] ?? null;
}

async function ensureFactSourcePageLink(engine: BrainEngine, factId: number, archiveId: number): Promise<void> {
  const current = await readFactById(engine, factId);
  if (!current) throw new Error('fact_readback_missing');
  await engine.executeRaw(
    'UPDATE facts SET source_page_id=$2 WHERE id=$1 AND source_id=$3',
    [factId, archiveId, DEFAULT_SOURCE],
  );
}

async function ensureFact(
  engine: BrainEngine,
  data: StatementPageData,
): Promise<{ id: number; inserted: boolean }> {
  const sourceSession = `client-fact-statement:${data.pageUuid}`;
  const existing = await findFactBySession(engine, sourceSession);
  if (existing) {
    assertExistingFactMatches(existing, data);
    return { id: Number(existing.id), inserted: false };
  }
  const inserted = await engine.insertFact({
    fact: data.statement,
    kind: data.kind,
    entity_slug: data.companySlug,
    context: data.context,
    valid_from: new Date(`${data.createdDate}T00:00:00.000Z`),
    source: FACT_SOURCE,
    source_session: sourceSession,
    embedding: null,
  }, { source_id: DEFAULT_SOURCE });
  return { id: Number(inserted.id), inserted: true };
}

function matchesFactRow(row: FactRow, data: StatementPageData, archiveId: number): boolean {
  return row.id > 0
    && row.source_id === DEFAULT_SOURCE
    && row.entity_slug === data.companySlug
    && row.kind === data.kind
    && row.fact === data.statement
    && row.valid_from === expectedValidFrom(data)
    && row.source === FACT_SOURCE
    && row.source_session === `client-fact-statement:${data.pageUuid}`
    && Number(row.source_page_id) === archiveId;
}

interface ProcessResult {
  archiveCreated: boolean;
  factInserted: boolean;
  factId: number;
  alreadyDone: boolean;
}

async function processPage(
  engine: BrainEngine,
  page: Page,
  data: StatementPageData,
  expectedRowJson: string,
  backupDir: string,
  fileSystem: BackupFileSystem,
  dependencies: MigrationDependencies,
): Promise<ProcessResult | { privacySkipped: true } | { rejected: true } | { alreadyDone: true; factId: number | null }> {
  return engine.transaction(async transactionEngine => {
    await transactionEngine.executeRaw(
      'SELECT id FROM pages WHERE source_id=$1 AND id=$2 FOR UPDATE',
      [DEFAULT_SOURCE, page.id],
    );
    const lockedRowJson = await readPageRowJson(transactionEngine, Number(page.id));
    if (!lockedRowJson) throw new Error('page_missing');
    if (lockedRowJson !== expectedRowJson) throw new Error('page_changed_after_backup');
    const current = await transactionEngine.getPage(page.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
    if (!current || current.id !== page.id) throw new Error('page_missing');
    if (current.deleted_at != null) {
      const uuid = optionalSlug(current.frontmatter.id);
      const existing = uuid
        ? await findFactBySession(transactionEngine, `client-fact-statement:${uuid}`)
        : null;
      if (existing) {
        const currentData = extractStatementPage(
          current,
          await readCreatedDate(transactionEngine, Number(current.id)),
          data.kind,
        );
        assertExistingFactMatches(existing, currentData);
      }
      return { alreadyDone: true as const, factId: existing ? Number(existing.id) : null };
    }
    if (isJhcPage(current)) return { rejected: true as const };
    if (isDreamPagePrivacySensitive(current, current)) return { privacySkipped: true as const };
    if (!isStatementFactPage(current)) throw new Error('not_a_client_fact_page');
    const currentDate = await readCreatedDate(transactionEngine, Number(current.id));
    const currentData = extractStatementPage(current, currentDate, data.kind);
    if (
      currentData.pageUuid !== data.pageUuid
      || currentData.statement !== data.statement
      || currentData.companySlug !== data.companySlug
      || currentData.context !== data.context
    ) throw new Error('page_changed_after_backup');
    const company = await transactionEngine.getPage(currentData.companySlug, { sourceId: DEFAULT_SOURCE });
    if (!company) throw new Error('company_page_missing');

    writeBackup(backupDir, Number(current.id), lockedRowJson, fileSystem);
    const archive = await createOrReuseArchivePage(transactionEngine, currentData);
    const fact = await ensureFact(transactionEngine, currentData);
    await ensureFactSourcePageLink(transactionEngine, fact.id, Number(archive.page.id));
    await dependencies.beforeReadback?.(transactionEngine, {
      archiveSlug: archive.page.slug,
      factId: fact.id,
    });

    const archiveAfterWrite = await transactionEngine.getPage(archive.page.slug, {
      sourceId: ARCHIVE_SOURCE,
      includeDeleted: true,
    });
    const factAfterWrite = await readFactById(transactionEngine, fact.id);
    if (
      !archiveAfterWrite
      || archiveAfterWrite.deleted_at != null
      || !sameArchivePage(archiveAfterWrite, archiveInput(currentData))
      || !factAfterWrite
      || !matchesFactRow(factAfterWrite, currentData, Number(archive.page.id))
    ) throw new ReadbackMismatch('fact_readback_mismatch');

    await transactionEngine.softDeletePage(current.slug, { sourceId: DEFAULT_SOURCE });
    const pageAfterDelete = await transactionEngine.getPage(current.slug, {
      sourceId: DEFAULT_SOURCE,
      includeDeleted: true,
    });
    if (!pageAfterDelete || pageAfterDelete.deleted_at == null) {
      throw new ReadbackMismatch('page_soft_delete_readback_mismatch');
    }
    return {
      archiveCreated: archive.created,
      factInserted: fact.inserted,
      factId: fact.id,
      alreadyDone: false,
    };
  });
}

interface Candidate {
  data: StatementPageData;
  factId: number | null;
}

interface ProposedReplacement {
  targetPageId: number;
  replacingPageId: number;
  targetFactId: number | null;
  replacingFactId: number | null;
  targetNode: string;
  replacingNode: string;
  targetSlug: string;
}

function factNode(factId: number): string {
  return `fact:${factId}`;
}

function pageNode(pageId: number): string {
  return `page:${pageId}`;
}

function nodeFactId(node: string): number | null {
  if (!node.startsWith('fact:')) return null;
  const id = Number(node.slice('fact:'.length));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function addCandidateTokens(tokenMap: Map<string, Set<number>>, candidate: Candidate): void {
  const tokens = [candidate.data.pageUuid, candidate.data.page.slug, candidate.data.fingerprint]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  for (const token of tokens) {
    const ids = tokenMap.get(token) ?? new Set<number>();
    ids.add(Number(candidate.data.page.id));
    tokenMap.set(token, ids);
  }
}

async function setSupersededBy(
  engine: BrainEngine,
  targetId: number,
  replacingId: number,
  dependencies: MigrationDependencies,
): Promise<void> {
  await engine.transaction(async transactionEngine => {
    const rows = await transactionEngine.executeRaw<{
      superseded_by: number | null;
      valid_from: string;
      valid_until: string | null;
      valid_until_seconds: string | null;
      expired_at: string | null;
    }>(
      `SELECT superseded_by,
              to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS valid_from,
              to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS valid_until,
              to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_until_seconds,
              to_char(expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expired_at
         FROM facts WHERE id=$1 AND source_id=$2 FOR UPDATE`,
      [targetId, DEFAULT_SOURCE],
    );
    if (!rows[0]) throw new Error('superseded_target_missing');
    const current = rows[0].superseded_by === null ? null : Number(rows[0].superseded_by);
    if (current !== null && current !== replacingId) throw new Error('superseded_by_conflict');
    const replacingRows = await transactionEngine.executeRaw<{ valid_from: string }>(
      `SELECT to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS valid_from
         FROM facts WHERE id=$1 AND source_id=$2`,
      [replacingId, DEFAULT_SOURCE],
    );
    if (!replacingRows[0]?.valid_from) throw new Error('superseded_replacer_missing');
    const replacingValidFrom = new Date(replacingRows[0].valid_from);
    if (!Number.isFinite(replacingValidFrom.getTime())) throw new Error('superseded_replacer_missing');
    let expectedValidUntil: string | null = null;
    const alreadyExpiredAndLinked = rows[0].expired_at !== null && current === replacingId;
    if (alreadyExpiredAndLinked) {
      expectedValidUntil = rows[0].valid_until_seconds;
    } else if (rows[0].expired_at === null) {
      await transactionEngine.expireFact(targetId, {
        supersededBy: replacingId,
        successorFrom: replacingValidFrom,
      });
      expectedValidUntil = await expectedSupersededValidUntil(
        transactionEngine,
        rows[0].valid_from,
        rows[0].valid_until,
        replacingValidFrom.toISOString(),
      );
    }
    await dependencies.beforeSupersededReadback?.(transactionEngine, {
      targetFactId: targetId,
      replacingFactId: replacingId,
    });
    await verifySupersededReadback(
      transactionEngine,
      targetId,
      replacingId,
      expectedValidUntil,
    );
  });
}

async function readFactSuccessor(engine: BrainEngine, factId: number): Promise<number | null> {
  const rows = await engine.executeRaw<{ superseded_by: number | null }>(
    'SELECT superseded_by FROM facts WHERE id=$1 AND source_id=$2',
    [factId, DEFAULT_SOURCE],
  );
  if (!rows[0] || rows[0].superseded_by === null) return null;
  return Number(rows[0].superseded_by);
}

async function verifySupersededReadback(
  engine: BrainEngine,
  targetId: number,
  replacingId: number,
  expectedValidUntil: string | null,
): Promise<void> {
  const readback = await engine.executeRaw<{
    superseded_by: number | null;
    valid_from: string;
    valid_until: string | null;
    expired_at: string | null;
  }>(
    `SELECT superseded_by,
            to_char(valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_from,
            to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS valid_until,
            to_char(expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expired_at
       FROM facts WHERE id=$1 AND source_id=$2`,
    [targetId, DEFAULT_SOURCE],
  );
  const row = readback[0];
  if (
    !row
    || row.superseded_by === null
    || Number(row.superseded_by) !== replacingId
    || row.expired_at === null
    || row.valid_until !== expectedValidUntil
  ) {
    throw new ReadbackMismatch('superseded_by_readback_mismatch');
  }
}

async function expectedSupersededValidUntil(
  engine: BrainEngine,
  validFrom: string,
  validUntil: string | null,
  successorFrom: string | null,
): Promise<string | null> {
  const rows = await engine.executeRaw<{ expected_valid_until: string | null }>(
    `SELECT to_char((
              CASE
                WHEN $3::timestamptz IS NULL THEN $2::timestamptz
                WHEN $1::timestamptz < $3::timestamptz
                  AND $3::timestamptz < COALESCE($2::timestamptz, now()) THEN $3::timestamptz
                ELSE GREATEST($1::timestamptz, LEAST(COALESCE($2::timestamptz, now()), now()))
              END
            ) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expected_valid_until`,
    [validFrom, validUntil, successorFrom],
  );
  if (!rows[0]) throw new ReadbackMismatch('superseded_by_readback_mismatch');
  return rows[0].expected_valid_until;
}

async function readPageFactId(engine: BrainEngine, data: StatementPageData): Promise<number | null> {
  const row = await findFactBySession(engine, `client-fact-statement:${data.pageUuid}`);
  return row ? Number(row.id) : null;
}

function countClient(result: MigrationResult, client: string): void {
  result.counts_by_client[client] = (result.counts_by_client[client] ?? 0) + 1;
}

async function previewPage(
  engine: BrainEngine,
  data: StatementPageData,
): Promise<{ archiveCreated: boolean; factInserted: boolean }> {
  const company = await engine.getPage(data.companySlug, { sourceId: DEFAULT_SOURCE });
  if (!company) throw new Error('company_page_missing');
  const archive = await findArchivePage(engine, data);
  const existingFact = await findFactBySession(engine, `client-fact-statement:${data.pageUuid}`);
  if (existingFact) {
    assertExistingFactMatches(existingFact, data);
  }
  return { archiveCreated: archive === null, factInserted: existingFact === null };
}

export async function runMigrateStatementFacts(
  engine: BrainEngine,
  options: RunOptions,
  dependencies: MigrationDependencies = {},
): Promise<MigrationResult> {
  const result = emptyResult(options);
  await ensureFactSourcePageColumn(engine);
  await ensureArchiveSource(engine);

  const backupDir = resolve(options.backupDir ?? join(process.env.HOME ?? '.', DEFAULT_BACKUP_DIR));
  const fileSystem = dependencies.backupFileSystem ?? defaultBackupFileSystem;
  const ids = [...new Set(options.pageIds)];
  if (ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('invalid_page_ids');
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new Error('invalid_limit');
  }
  const selectedIds = options.limit === undefined ? ids : ids.slice(0, options.limit);
  const identityRows = selectedIds.length === 0
    ? []
    : await engine.executeRaw<PageIdentity>(
      'SELECT id, slug FROM pages WHERE source_id=$1 AND id = ANY($2::int[]) ORDER BY id',
      [DEFAULT_SOURCE, selectedIds],
    );
  const identityById = new Map<number, PageIdentity>(identityRows.map(row => [Number(row.id), row] as const));
  const candidates = new Map<number, Candidate>();

  for (const id of selectedIds) {
    const identity = identityById.get(id);
    if (options.slug !== undefined && identity?.slug !== options.slug) continue;
    result.pages_checked++;
    if (!identity) {
      recordFailure(result, `id:${id}`, 'page_missing');
      continue;
    }
    const kind = options.kinds.get(id);
    if (kind === undefined) {
      recordFailure(result, identity.slug, 'missing_kind');
      continue;
    }
    if (!isStatementFactKind(kind)) {
      recordFailure(result, identity.slug, 'invalid_kind');
      continue;
    }

    try {
      const page = await engine.getPage(identity.slug, { sourceId: DEFAULT_SOURCE, includeDeleted: true });
      if (!page || Number(page.id) !== id) throw new Error('page_missing');
      if (typeof page.frontmatter.client === 'string' && page.frontmatter.client.trim()) {
        countClient(result, page.frontmatter.client);
      }
      if (page.deleted_at != null) {
        const uuid = optionalSlug(page.frontmatter.id);
        if (uuid) {
          const existing = await findFactBySession(engine, `client-fact-statement:${uuid}`);
          if (existing) {
            if (isStatementFactPage(page) && !isJhcPage(page) && !isDreamPagePrivacySensitive(page, page)) {
              const data = extractStatementPage(page, await readCreatedDate(engine, id), kind);
              assertExistingFactMatches(existing, data);
              candidates.set(id, { data, factId: Number(existing.id) });
            }
            result.facts_existing++;
          }
        }
        result.pages_already_done++;
        addSlug(result.already_done_slugs, page.slug);
        continue;
      }
      if (isJhcPage(page)) {
        result.pages_rejected++;
        addSlug(result.rejected_slugs, page.slug);
        continue;
      }
      if (isDreamPagePrivacySensitive(page, page)) {
        result.privacy_skipped++;
        addSlug(result.privacy_skipped_slugs, page.slug);
        continue;
      }
      if (!isStatementFactPage(page)) throw new Error('not_a_client_fact_page');
      const data = extractStatementPage(page, await readCreatedDate(engine, id), kind);
      const company = await engine.getPage(data.companySlug, { sourceId: DEFAULT_SOURCE });
      if (!company) throw new Error('company_page_missing');

      if (!options.apply) {
        const preview = await previewPage(engine, data);
        result.pages_migrated++;
        addSlug(result.migrated_slugs, page.slug);
        if (preview.factInserted) result.facts_inserted++;
        else result.facts_existing++;
        if (preview.archiveCreated) {
          result.archive_created++;
          addSlug(result.archive_created_slugs, page.slug);
        } else {
          result.archive_reused++;
          addSlug(result.archive_reused_slugs, page.slug);
        }
        candidates.set(id, {
          data,
          factId: preview.factInserted ? null : await readPageFactId(engine, data),
        });
        continue;
      }

      const backupRowJson = await readPageRowJson(engine, id);
      if (backupRowJson === null) throw new Error('page_backup_source_missing');
      const committed = await processPage(engine, page, data, backupRowJson, backupDir, fileSystem, dependencies);
      if ('privacySkipped' in committed) {
        result.privacy_skipped++;
        addSlug(result.privacy_skipped_slugs, page.slug);
        continue;
      }
      if ('rejected' in committed) {
        result.pages_rejected++;
        addSlug(result.rejected_slugs, page.slug);
        continue;
      }
      if ('alreadyDone' in committed && committed.alreadyDone === true) {
        result.pages_already_done++;
        addSlug(result.already_done_slugs, page.slug);
        if (committed.factId !== null) result.facts_existing++;
        continue;
      }
      result.pages_migrated++;
      addSlug(result.migrated_slugs, page.slug);
      if (committed.factInserted) result.facts_inserted++;
      else result.facts_existing++;
      if (committed.archiveCreated) {
        result.archive_created++;
        addSlug(result.archive_created_slugs, page.slug);
      } else {
        result.archive_reused++;
        addSlug(result.archive_reused_slugs, page.slug);
      }
      candidates.set(id, { data, factId: committed.factId });
    } catch (error) {
      recordFailure(result, identity.slug, error);
    }
  }

  const tokenMap = new Map<string, Set<number>>();
  for (const candidate of candidates.values()) addCandidateTokens(tokenMap, candidate);
  const factIdByPageId = new Map<number, number | null>();
  const nodeByPageId = new Map<number, string>();
  for (const [replacingPageId, candidate] of candidates) {
    const factId = options.apply
      ? candidate.factId ?? await readPageFactId(engine, candidate.data)
      : candidate.factId;
    factIdByPageId.set(replacingPageId, factId);
    nodeByPageId.set(replacingPageId, factId === null ? pageNode(replacingPageId) : factNode(factId));
  }

  const proposedReplacements: ProposedReplacement[] = [];
  for (const [replacingPageId, candidate] of candidates) {
    const replacingFactId = factIdByPageId.get(replacingPageId) ?? null;
    if (options.apply && replacingFactId === null) continue;
    const targetPageIds = new Set<number>();
    const unresolvedTokens = new Set<string>();
    for (const token of candidate.data.replaces) {
      const matches = tokenMap.get(token);
      if (!matches || matches.size !== 1) {
        unresolvedTokens.add(token);
        continue;
      }
      const targetPageId = [...matches][0]!;
      targetPageIds.add(targetPageId);
    }
    result.replaces_unresolved += unresolvedTokens.size;
    for (const targetPageId of targetPageIds) {
      const target = candidates.get(targetPageId);
      if (!target) {
        result.replaces_unresolved++;
        continue;
      }
      const targetFactId = options.apply
        ? factIdByPageId.get(targetPageId) ?? null
        : target.factId;
      if (targetFactId === null) {
        if (options.apply) {
          result.replaces_unresolved++;
          continue;
        }
      }
      proposedReplacements.push({
        targetPageId,
        replacingPageId,
        targetFactId,
        replacingFactId,
        targetNode: nodeByPageId.get(targetPageId) ?? pageNode(targetPageId),
        replacingNode: nodeByPageId.get(replacingPageId) ?? pageNode(replacingPageId),
        targetSlug: target.data.page.slug,
      });
    }
  }

  const plannedSuperseders = new Map<number, number>();
  const uniqueReplacements: ProposedReplacement[] = [];
  const seenReplacementPairs = new Set<string>();
  for (const replacement of proposedReplacements) {
    const pair = `${replacement.targetPageId}:${replacement.replacingPageId}`;
    if (seenReplacementPairs.has(pair)) continue;
    seenReplacementPairs.add(pair);
    const plannedForTarget = plannedSuperseders.get(replacement.targetPageId);
    if (plannedForTarget !== undefined && plannedForTarget !== replacement.replacingPageId) {
      recordFailure(result, replacement.targetSlug, 'superseded_by_conflict');
      continue;
    }
    plannedSuperseders.set(replacement.targetPageId, replacement.replacingPageId);
    uniqueReplacements.push(replacement);
  }

  const proposedSuccessorByNode = new Map<string, string>();
  for (const replacement of uniqueReplacements) {
    proposedSuccessorByNode.set(replacement.targetNode, replacement.replacingNode);
  }
  const storedSuccessorCache = new Map<number, number | null>();
  const nextSuccessor = async (node: string): Promise<string | null> => {
    const factId = nodeFactId(node);
    if (factId !== null) {
      let storedSuccessor = storedSuccessorCache.get(factId);
      if (storedSuccessor === undefined) {
        storedSuccessor = await readFactSuccessor(engine, factId);
        storedSuccessorCache.set(factId, storedSuccessor);
      }
      if (storedSuccessor !== null) {
        const candidatePageId = [...factIdByPageId.entries()].find(([, id]) => id === storedSuccessor)?.[0];
        return candidatePageId === undefined
          ? factNode(storedSuccessor)
          : nodeByPageId.get(candidatePageId) ?? factNode(storedSuccessor);
      }
    }
    return proposedSuccessorByNode.get(node) ?? null;
  };

  const cyclicReplacements = new Set<ProposedReplacement>();
  for (const replacement of uniqueReplacements) {
    let currentNode: string | null = replacement.replacingNode;
    const visited = new Set<string>();
    while (currentNode !== null) {
      if (currentNode === replacement.targetNode) {
        cyclicReplacements.add(replacement);
        break;
      }
      if (visited.has(currentNode)) break;
      visited.add(currentNode);
      currentNode = await nextSuccessor(currentNode);
    }
  }

  for (const replacement of uniqueReplacements) {
    if (cyclicReplacements.has(replacement)) {
      recordFailure(result, replacement.targetSlug, 'superseded_cycle');
      continue;
    }
    try {
      if (options.apply && replacement.targetFactId !== null && replacement.replacingFactId !== null) {
        await setSupersededBy(engine, replacement.targetFactId, replacement.replacingFactId, dependencies);
      }
      result.superseded_links++;
    } catch (error) {
      recordFailure(result, replacement.targetSlug, error);
    }
  }

  for (const values of [
    result.migrated_slugs,
    result.already_done_slugs,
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
    parsed = contents.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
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
    const id = typeof candidate === 'number'
      ? candidate
      : typeof candidate === 'string' && /^\d+$/.test(candidate)
        ? Number(candidate)
        : NaN;
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('invalid_pages_file_id');
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function parsePageKinds(contents: string): Map<number, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return new Map();
  }
  const values = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { ids?: unknown }).ids)
      ? (parsed as { ids: unknown[] }).ids
      : null;
  if (!values) throw new Error('invalid_pages_file');

  const kinds = new Map<number, string>();
  for (const value of values) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (!('kind' in entry)) continue;
    if (typeof entry.kind !== 'string' || !isStatementFactKind(entry.kind)) {
      throw new Error('invalid_pages_file_kind');
    }
    const rawId = entry.id;
    const id = typeof rawId === 'number'
      ? rawId
      : typeof rawId === 'string' && /^\d+$/.test(rawId)
        ? Number(rawId)
        : NaN;
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('invalid_pages_file_id');
    kinds.set(id, entry.kind);
  }
  return kinds;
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

function safeFatalError(error: unknown): string {
  const message = String((error as { message?: unknown } | null)?.message ?? error);
  if (/^(?:missing_required_column_|missing_archive_source$|missing_home$|invalid_pages_file|invalid_page_ids|invalid_limit|invalid_argument|missing_slug|missing_backup_dir|missing_pages_file)/.test(message)) {
    return message;
  }
  return safeFailureText(error);
}

function resultWithFatalError(options: Pick<CliOptions, 'apply'>, error: unknown): MigrationResult {
  return { ...emptyResult(options), failures: 1, error: safeFatalError(error) };
}

async function main(): Promise<void> {
  let options: CliOptions = { apply: false };
  let engine: BrainEngine | null = null;
  try {
    options = parseArgs(process.argv.slice(2));
    const home = process.env.HOME;
    if (!home) throw new Error('missing_home');
    const pagesFile = resolve(options.pagesFile ?? join(import.meta.dir, '../../WP-E2/pages-36.json'));
    const pagesContents = readFileSync(pagesFile, 'utf8');
    const pageIds = parsePageIds(pagesContents);
    const kinds = parsePageKinds(pagesContents);
    const config = JSON.parse(readFileSync(resolve(home, '.gbrain/config.json'), 'utf8'));
    const [{ createEngine }, { toEngineConfig }] = await Promise.all([
      import('../../src/core/engine-factory.ts'),
      import('../../src/core/config.ts'),
    ]);
    const engineConfig = toEngineConfig(config);
    engine = await createEngine(engineConfig);
    await engine.connect(engineConfig);
    const result = await runMigrateStatementFacts(engine, {
      apply: options.apply,
      pageIds,
      kinds,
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
