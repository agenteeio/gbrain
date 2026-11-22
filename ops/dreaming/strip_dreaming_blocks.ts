import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { createEngine } from '../../src/core/engine-factory.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { toEngineConfig } from '../../src/core/config.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { serializeMarkdown } from '../../src/core/markdown.ts';
import { storeDreamRequest } from './gbrain-dream-store.ts';

type Phase = 'migrate' | 'strip' | 'all';

interface Options {
  apply: boolean;
  phase: Phase;
  slug?: string;
  limit?: number;
  backupDir?: string;
}

interface PageRow {
  slug: string;
  title: string;
  type: string;
  compiled_truth: string;
}

interface DreamFact {
  id: string;
  date: string;
  summary: string;
  source: string;
  quote: string;
}

interface ParsedPage {
  facts: DreamFact[];
  markerLineIndexes: number[];
  dreamingHeadingIndexes: number[];
}

interface LinePart {
  text: string;
  eol: string;
}

interface StripPlan {
  text: string;
  markerLinesRemoved: number;
  markerIds: string[];
}

export interface StripDreamingResult {
  mode: 'dry-run' | 'apply';
  phase: Phase;
  pages_checked: number;
  pages_migrated: number;
  facts_inserted: number;
  facts_already_rows: number;
  pages_skipped_privacy: number;
  pages_stripped: number;
  marker_lines_removed: number;
  failures: number;
  privacy_skipped_slugs: string[];
  failure_slugs: string[];
}

const SOURCE_ID = 'default';
const FACT_SOURCE = 'dream-cycle';
const MARKER_PREFIX = '<!-- dream:';
const DREAMING_HEADING = /^## Dreaming facts(?:[ \t].*)?$/;
const DREAMING_INTRO = 'Dated source observations; older entries do not supersede later facts.';
const MARKER_LINE = /^- \*\*(\d{4}-\d{2}-\d{2})\*\* — (.+?) \[Source: (.+?), (\d{4}-\d{2}-\d{2}); evidence: “(.*)”\] <!-- dream:(.+?) -->$/;

class PageHashChanged extends Error {}
class PageMissing extends Error {}
class FactRowsMissing extends Error {}
class ReadbackMismatch extends Error {}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function lineParts(text: string): LinePart[] {
  const parts: LinePart[] = [];
  let start = 0;
  while (start < text.length) {
    let end = start;
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end++;
    let eol = '';
    if (end < text.length) {
      if (text[end] === '\r' && text[end + 1] === '\n') eol = '\r\n';
      else eol = text[end]!;
    }
    parts.push({ text: text.slice(start, end), eol });
    start = end + eol.length;
  }
  if (parts.length === 0) parts.push({ text: '', eol: '' });
  return parts;
}

function isValidIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function headingLevel(line: string): number | null {
  const match = /^(#{1,6})[ \t]+/.exec(line);
  return match ? match[1]!.length : null;
}

function hasDreamingHeading(text: string): boolean {
  return lineParts(text).some(line => DREAMING_HEADING.test(line.text));
}

function parsePage(text: string): { lines: LinePart[]; parsed: ParsedPage } {
  const lines = lineParts(text);
  const facts: DreamFact[] = [];
  const markerLineIndexes: number[] = [];
  const dreamingHeadingIndexes: number[] = [];
  const seenIds = new Set<string>();

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.text;
    if (DREAMING_HEADING.test(line)) dreamingHeadingIndexes.push(index);
    if (!line.includes(MARKER_PREFIX)) continue;

    const match = MARKER_LINE.exec(line);
    if (!match) throw new Error('malformed_marker');
    const [, date, summary, source, sourceDate, quote, id] = match;
    if (!date || !summary || !source || !sourceDate || !quote || !id) throw new Error('malformed_marker');
    if (!isValidIsoDate(date) || !isValidIsoDate(sourceDate)) throw new Error('malformed_marker');
    if (seenIds.has(id)) throw new Error('duplicate_marker_id');
    seenIds.add(id);
    markerLineIndexes.push(index);
    facts.push({ id, date, summary, source, quote });
  }

  return { lines, parsed: { facts, markerLineIndexes, dreamingHeadingIndexes } };
}

function cutBlankLinesAtDeletions(lines: LinePart[], removed: Set<number>): string {
  const kept: Array<{ index: number; line: LinePart }> = [];
  const cuts: number[] = [];
  let previousOriginalIndex = -1;

  for (let index = 0; index < lines.length; index++) {
    if (removed.has(index)) continue;
    if (previousOriginalIndex >= 0 && index > previousOriginalIndex + 1) cuts.push(kept.length);
    if (previousOriginalIndex < 0 && index > 0) cuts.push(0);
    kept.push({ index, line: lines[index]! });
    previousOriginalIndex = index;
  }
  if (previousOriginalIndex >= 0 && previousOriginalIndex < lines.length - 1) cuts.push(kept.length);

  const collapsed = new Set<number>();
  let cursor = 0;
  while (cursor < kept.length) {
    if (kept[cursor]!.line.text !== '') {
      cursor++;
      continue;
    }
    const start = cursor;
    while (cursor < kept.length && kept[cursor]!.line.text === '') cursor++;
    const end = cursor;
    if (end - start > 1 && cuts.some(cut => cut >= start && cut <= end)) {
      for (let index = start + 1; index < end; index++) collapsed.add(index);
    }
  }

  const output = kept.filter((_, index) => !collapsed.has(index));
  const trailingCut = cuts.includes(kept.length);
  if (trailingCut) {
    while (output.at(-1)?.line.text === '') output.pop();
    const last = output.at(-1);
    if (last) output[output.length - 1] = { ...last, line: { ...last.line, eol: '' } };
  }
  const result = output.map(entry => `${entry.line.text}${entry.line.eol}`).join('');
  const expectedNonblankLines = lines
    .filter((line, index) => !removed.has(index) && line.text !== '')
    .map(line => `${line.text}${line.eol}`);
  if (trailingCut && expectedNonblankLines.length > 0) {
    expectedNonblankLines[expectedNonblankLines.length - 1] = expectedNonblankLines.at(-1)!.replace(/(?:\r\n|\r|\n)$/, '');
  }
  const actualNonblankLines = lineParts(result)
    .filter(line => line.text !== '')
    .map(line => `${line.text}${line.eol}`);
  if (JSON.stringify(actualNonblankLines) !== JSON.stringify(expectedNonblankLines)) {
    throw new Error('preservation_mismatch');
  }
  return result;
}

function makeStripPlan(text: string): StripPlan {
  const { lines, parsed } = parsePage(text);
  const removed = new Set(parsed.markerLineIndexes);

  for (const headingIndex of parsed.dreamingHeadingIndexes) {
    let sectionEnd = lines.length;
    for (let index = headingIndex + 1; index < lines.length; index++) {
      const level = headingLevel(lines[index]!.text);
      if (level !== null && level <= 2) {
        sectionEnd = index;
        break;
      }
    }
    const markerRemainsUnderHeading = lines.some(
      (line, index) => index > headingIndex && index < sectionEnd && line.text.includes(MARKER_PREFIX) && !removed.has(index),
    );
    if (!markerRemainsUnderHeading) {
      removed.add(headingIndex);
      for (let index = headingIndex + 1; index < sectionEnd; index++) {
        if (lines[index]!.text === DREAMING_INTRO) removed.add(index);
      }
    }
  }

  const result = cutBlankLinesAtDeletions(lines, removed);
  if (result.includes(MARKER_PREFIX)) throw new Error('marker_remains');
  return { text: result, markerLinesRemoved: parsed.markerLineIndexes.length, markerIds: parsed.facts.map(fact => fact.id) };
}

function factSession(slug: string, id: string): string {
  return `${FACT_SOURCE}:${encodeURIComponent(slug)}:${encodeURIComponent(id)}`;
}

async function selectPageRows(engine: BrainEngine, slug?: string): Promise<PageRow[]> {
  const params: unknown[] = [SOURCE_ID];
  let sql = 'SELECT slug, title, type, compiled_truth FROM pages WHERE source_id=$1';
  if (slug !== undefined) {
    params.push(slug);
    sql += ' AND slug=$2';
  }
  sql += ' ORDER BY slug';
  return engine.executeRaw<PageRow>(sql, params);
}

async function loadPageRow(engine: BrainEngine, slug: string): Promise<PageRow | null> {
  const rows = await engine.executeRaw<PageRow>(
    'SELECT slug, title, type, compiled_truth FROM pages WHERE source_id=$1 AND slug=$2',
    [SOURCE_ID, slug],
  );
  return rows[0] ?? null;
}

async function existingFactSessions(engine: BrainEngine, slug: string, facts: DreamFact[]): Promise<Set<string>> {
  return existingFactSessionsForIds(engine, slug, facts.map(fact => fact.id));
}

async function existingFactSessionsForIds(engine: BrainEngine, slug: string, ids: string[]): Promise<Set<string>> {
  const sessions = [...new Set(ids.map(id => factSession(slug, id)))];
  if (!sessions.length) return new Set();
  const rows = await engine.executeRaw<{ source_session: string | null }>(
    'SELECT source_session FROM facts WHERE source_id=$1 AND source=$2 AND source_session = ANY($3::text[])',
    [SOURCE_ID, FACT_SOURCE, sessions],
  );
  return new Set(rows.map(row => row.source_session).filter((value): value is string => Boolean(value)));
}

function allFactsHaveRows(slug: string, facts: DreamFact[], sessions: Set<string>): boolean {
  return facts.every(fact => sessions.has(factSession(slug, fact.id)));
}

function makeRequest(page: PageRow, facts: DreamFact[], runId: string) {
  return {
    run_id: runId,
    pages: [{ slug: page.slug, title: page.title || page.slug, type: page.type || 'entity', facts, references: [] }],
    links: [],
  };
}

function safeSlugPart(slug: string): string {
  let safe = slug.replaceAll('/', '__').replaceAll('\\', '__').replace(/[^A-Za-z0-9._-]/g, '_');
  if (safe === '.' || safe === '..' || safe.length === 0) safe = `_${safe || 'page'}`;
  return safe;
}

function writeBackup(backupDir: string, slug: string, text: string): string {
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const base = join(backupDir, `${safeSlugPart(slug)}.md`);
  for (let suffix = 0; suffix < 10000; suffix++) {
    const candidate = suffix === 0 ? base : join(backupDir, `${safeSlugPart(slug)}-${suffix}.md`);
    try {
      writeFileSync(candidate, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('backup_name_exhausted');
}

function markdownForPage(page: { frontmatter: Record<string, unknown>; title: string; type: string; timeline?: string | null }, truth: string): string {
  const frontmatter = { ...page.frontmatter, title: page.title, type: page.type };
  return serializeMarkdown(frontmatter, truth, page.timeline || '', {
    type: page.type as never,
    title: page.title,
    tags: [],
  });
}

async function writePageText(engine: BrainEngine, page: { slug: string; frontmatter: Record<string, unknown>; title: string; type: string; timeline?: string | null }, truth: string): Promise<void> {
  const content = markdownForPage(page, truth);
  const written = await importFromContent(engine, page.slug, content, {
    sourceId: SOURCE_ID,
    noEmbed: true,
    remote: false,
  });
  if (!['imported', 'skipped'].includes(written.status) || written.quarantined) throw new Error('write_not_imported');
}

function resultFor(options: Options): StripDreamingResult {
  return {
    mode: options.apply ? 'apply' : 'dry-run',
    phase: options.phase,
    pages_checked: 0,
    pages_migrated: 0,
    facts_inserted: 0,
    facts_already_rows: 0,
    pages_skipped_privacy: 0,
    pages_stripped: 0,
    marker_lines_removed: 0,
    failures: 0,
    privacy_skipped_slugs: [],
    failure_slugs: [],
  };
}

interface WorkPage {
  row: PageRow;
  facts: DreamFact[];
  plan?: StripPlan;
  preexistingRows: Set<string>;
  privacySkipped: boolean;
  failed: boolean;
}

function recordFailure(result: StripDreamingResult, page: WorkPage | null, slug?: string): void {
  const value = page?.row.slug ?? slug;
  if (value && !result.failure_slugs.includes(value)) {
    result.failure_slugs.push(value);
    result.failures++;
  } else if (!value) {
    result.failures++;
  }
  if (page) page.failed = true;
}

function recordPrivacySkip(result: StripDreamingResult, page: WorkPage): void {
  page.privacySkipped = true;
  if (!result.privacy_skipped_slugs.includes(page.row.slug)) {
    result.privacy_skipped_slugs.push(page.row.slug);
    result.pages_skipped_privacy++;
  }
}

async function stripOnePage(engine: BrainEngine, page: WorkPage, backupDir: string): Promise<{ removed: number } | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await loadPageRow(engine, page.row.slug);
    if (!current) throw new PageMissing();

    let parsed: ReturnType<typeof parsePage>;
    try {
      parsed = parsePage(current.compiled_truth ?? '');
    } catch {
      throw new Error('malformed_marker');
    }
    const existing = await existingFactSessions(engine, current.slug, parsed.parsed.facts);
    if (!allFactsHaveRows(current.slug, parsed.parsed.facts, existing)) throw new FactRowsMissing();
    const plannedHash = sha256(current.compiled_truth ?? '');

    try {
      const committed = await engine.transaction(async (transactionEngine: BrainEngine) => {
        await transactionEngine.executeRaw('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
        await transactionEngine.executeRaw(
          'SELECT id FROM pages WHERE source_id=$1 AND slug=$2 FOR UPDATE',
          [SOURCE_ID, current.slug],
        );
        const oldPage = await transactionEngine.getPage(current.slug, { sourceId: SOURCE_ID });
        if (!oldPage) throw new PageMissing();
        const oldTruth = oldPage.compiled_truth ?? '';
        if (sha256(oldTruth) !== plannedHash) throw new PageHashChanged();

        const lockedParsed = parsePage(oldTruth);
        const lockedRows = await existingFactSessions(transactionEngine, current.slug, lockedParsed.parsed.facts);
        if (!allFactsHaveRows(current.slug, lockedParsed.parsed.facts, lockedRows)) throw new FactRowsMissing();

        const lockedPlan = makeStripPlan(oldTruth);
        const backupPath = writeBackup(backupDir, current.slug, oldTruth);
        const tx = Object.create(transactionEngine) as BrainEngine;
        tx.transaction = async fn => fn(tx);
        await writePageText(tx, oldPage, lockedPlan.text);
        return { backupPath, oldTruth, plan: lockedPlan };
      });

      const finalPlan = committed.plan;

      const readback = await engine.getPage(current.slug, { sourceId: SOURCE_ID });
      const idsToVerify = [...new Set([...page.facts.map(fact => fact.id), ...finalPlan.markerIds])];
      const rowSessions = await existingFactSessionsForIds(engine, current.slug, idsToVerify);
      const rowsPresent = idsToVerify.every(id => rowSessions.has(factSession(current.slug, id)));
      if (!readback || readback.compiled_truth !== finalPlan.text || readback.compiled_truth.includes(MARKER_PREFIX) || !rowsPresent) {
        await restoreFromBackup(engine, current.slug, committed.backupPath);
        throw new ReadbackMismatch();
      }
      return { removed: finalPlan.markerLinesRemoved };
    } catch (error) {
      if (error instanceof PageHashChanged && attempt < 3) continue;
      if (error instanceof ReadbackMismatch) throw error;
      throw error;
    }
  }
  throw new PageHashChanged();
}

async function restoreFromBackup(engine: BrainEngine, slug: string, backupPath: string): Promise<void> {
  const text = readFileSync(backupPath, 'utf8');
  const current = await engine.getPage(slug, { sourceId: SOURCE_ID });
  if (!current) throw new PageMissing();
  await writePageText(engine, current, text);
  const restored = await engine.getPage(slug, { sourceId: SOURCE_ID });
  if (!restored || restored.compiled_truth !== text) throw new ReadbackMismatch();
}

export async function runStripDreamingBlocks(engine: BrainEngine, options: Options): Promise<StripDreamingResult> {
  const result = resultFor(options);
  const backupDir = resolve(options.backupDir ?? 'strip-backup');
  const allRows = await selectPageRows(engine, options.slug);
  const candidates = allRows.filter(row => hasDreamingHeading(row.compiled_truth ?? ''));
  const selected = options.limit === undefined ? candidates : candidates.slice(0, options.limit);
  result.pages_checked = selected.length;
  const runId = `strip-migrate-${Date.now()}`;

  const work: WorkPage[] = [];
  for (const row of selected) {
    try {
      const { parsed } = parsePage(row.compiled_truth ?? '');
      const preexistingRows = await existingFactSessions(engine, row.slug, parsed.facts);
      const alreadyCount = parsed.facts.filter(fact => preexistingRows.has(factSession(row.slug, fact.id))).length;
      result.facts_already_rows += alreadyCount;
      work.push({
        row,
        facts: parsed.facts,
        preexistingRows,
        privacySkipped: false,
        failed: false,
      });
    } catch {
      recordFailure(result, null, row.slug);
    }
  }

  if (options.phase !== 'strip') {
    for (const page of work) {
      const missingFacts = page.facts.filter(fact => !page.preexistingRows.has(factSession(page.row.slug, fact.id)));
      if (!options.apply) {
        result.facts_inserted += missingFacts.length;
        if (missingFacts.length > 0) result.pages_migrated++;
        continue;
      }
      if (page.facts.length === 0) continue;
      try {
        const stored = await storeDreamRequest(engine, makeRequest(page.row, page.facts, runId));
        result.facts_inserted += stored.facts_inserted;
        if (stored.facts_inserted > 0) result.pages_migrated++;
        if (stored.privacy_skipped.includes(page.row.slug)) {
          recordPrivacySkip(result, page);
          continue;
        }
        if (stored.failures.length > 0) {
          recordFailure(result, page);
          continue;
        }
        const verifiedRows = await existingFactSessions(engine, page.row.slug, page.facts);
        if (!allFactsHaveRows(page.row.slug, page.facts, verifiedRows)) recordFailure(result, page);
      } catch {
        recordFailure(result, page);
      }
    }
  }

  if (options.phase === 'migrate') {
    result.privacy_skipped_slugs.sort();
    result.failure_slugs.sort();
    return result;
  }

  for (const page of work) {
    if (page.failed || page.privacySkipped) continue;
    let current = page.row;
    if (options.apply && options.phase === 'all') {
      const refreshed = await loadPageRow(engine, page.row.slug);
      if (!refreshed) {
        recordFailure(result, page);
        continue;
      }
      current = refreshed;
    }
    try {
      const { parsed } = parsePage(current.compiled_truth ?? '');
      const factRows = await existingFactSessions(engine, current.slug, parsed.facts);
      const rowsReady = allFactsHaveRows(current.slug, parsed.facts, factRows);
      if (!options.apply && options.phase === 'all') {
        // A dry run counts the rows the migration would create, then previews the safe strip.
        if (!rowsReady && parsed.facts.length === 0) recordFailure(result, page);
      } else if (!rowsReady) {
        recordFailure(result, page);
        continue;
      }
      const plan = makeStripPlan(current.compiled_truth ?? '');
      page.plan = plan;
      if (!options.apply) {
        result.pages_stripped++;
        result.marker_lines_removed += plan.markerLinesRemoved;
        continue;
      }
      const stripped = await stripOnePage(engine, page, backupDir);
      if (stripped) {
        result.pages_stripped++;
        result.marker_lines_removed += stripped.removed;
      }
    } catch {
      recordFailure(result, page);
    }
  }

  result.privacy_skipped_slugs.sort();
  result.failure_slugs.sort();
  return result;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { apply: false, phase: 'all' };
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
    } else if (arg === '--phase') {
      const value = argv[++index];
      if (value !== 'migrate' && value !== 'strip' && value !== 'all') throw new Error('invalid_phase');
      options.phase = value;
    } else if (arg === '--backup-dir') {
      const value = argv[++index];
      if (!value) throw new Error('missing_backup_dir');
      options.backupDir = value;
    } else {
      throw new Error('invalid_argument');
    }
  }
  return options;
}

function emptyFailureResult(options: Options): StripDreamingResult {
  return { ...resultFor(options), failures: 1 };
}

async function main(): Promise<void> {
  let options: Options = { apply: false, phase: 'all' };
  let engine: BrainEngine | null = null;
  try {
    options = parseArgs(process.argv.slice(2));
    const home = process.env.HOME;
    if (!home) throw new Error('missing_home');
    const config = JSON.parse(readFileSync(resolve(home, '.gbrain/config.json'), 'utf8'));
    const engineConfig = toEngineConfig(config);
    engine = await createEngine(engineConfig);
    await engine.connect(engineConfig);
    const result = await runStripDreamingBlocks(engine, options);
    console.log(JSON.stringify(result));
    process.exitCode = result.failures ? 1 : 0;
  } catch {
    console.log(JSON.stringify(emptyFailureResult(options)));
    process.exitCode = 1;
  } finally {
    if (engine) await engine.disconnect().catch(() => {});
  }
}

if (import.meta.main) await main();
