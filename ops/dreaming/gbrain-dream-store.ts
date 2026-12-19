// Local deterministic write boundary; extraction itself runs only on Codex.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { createEngine } from '/Users/danielstojanovic/code/gbrain/src/core/engine-factory.ts';
import type { BrainEngine } from '/Users/danielstojanovic/code/gbrain/src/core/engine.ts';
import { toEngineConfig } from '/Users/danielstojanovic/code/gbrain/src/core/config.ts';
import { importFromContent } from '/Users/danielstojanovic/code/gbrain/src/core/import-file.ts';
import { serializeMarkdown } from '/Users/danielstojanovic/code/gbrain/src/core/markdown.ts';

interface DreamFact {
  id: string;
  date: string;
  summary: string;
  source: string;
  quote: string;
  caused_by_task_id?: number | string | null;
}

interface DreamReference {
  slug: string;
  title: string;
  context: string;
}

interface DreamPage {
  slug: string;
  title: string;
  type: string;
  facts: DreamFact[];
  references: DreamReference[];
  must_be_new?: boolean;
  aliases?: string[];
}

interface DreamLink {
  from: string;
  to: string;
  link_type: string;
  context?: string;
}

interface DreamRequest {
  run_id: string;
  pages: DreamPage[];
  links: DreamLink[];
}

export interface DreamStoreResult {
  database: string;
  created: string[];
  updated: string[];
  unchanged: string[];
  links_created: number;
  links_verified: number;
  timeline_entries: number;
  timeline_verified: number;
  facts_inserted: number;
  facts_verified: number;
  readbacks: Array<Record<string, unknown>>;
  failures: Array<Record<string, unknown>>;
  readback_mismatches: number;
  privacy_skipped: string[];
  page_count_before: number | null;
  page_count_after: number | null;
}

interface DreamStoreOptions {
  databaseName?: string;
  recordTouched?: (slug: string, compiledTruth: string, runId: string) => void;
}

const DREAM_FACT_SOURCE = 'dream-cycle';
const DREAM_FACT_COLUMNS = ['source_page_id', 'caused_by_event', 'caused_by_task_id'] as const;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const safeError = (e: any) => [
  'write_not_imported', 'readback_mismatch', 'timeline_readback_missing', 'fact_readback_missing',
  'fact_source_missing', 'link_endpoint_missing', 'link_readback_missing',
].includes(e?.message) ? e.message : (e?.name || 'store_error');
const sensitive = (s: string) => /\bjhc\b|jhc-makler|jhc-service|\bCASE-\d{4}-\d{4}\b|\bD-N-[A-Z0-9-]+\b|\bMED-DE-[A-Z0-9-]+\b|\bpatient\w*\b|\bdiagnos\w*\b|medical record|gesundheitsdaten|krankengeschichte|\bversicherungsnehmer\w*\b|\bversicherte[rsn]?\b|\b(?:brustkrebs|krebserkrank\w*|behandlung\w*|erkrankung\w*|krankheit\w*|arztbericht\w*|befund\w*|therapie\w*|schadenfall\w*|schadensfall\w*|schadennummer\w*|schadensnummer\w*)\b/i.test(s);

export function isDreamPagePrivacySensitive(action: unknown, existingPage: unknown | null): boolean {
  return sensitive(JSON.stringify(action) ?? '')
    || (existingPage !== null && sensitive(JSON.stringify(existingPage) ?? ''));
}

function emptyResult(databaseName: string): DreamStoreResult {
  return {
    database: databaseName,
    created: [],
    updated: [],
    unchanged: [],
    links_created: 0,
    links_verified: 0,
    timeline_entries: 0,
    timeline_verified: 0,
    facts_inserted: 0,
    facts_verified: 0,
    readbacks: [],
    failures: [],
    readback_mismatches: 0,
    privacy_skipped: [],
    page_count_before: null,
    page_count_after: null,
  };
}

function dreamFactSession(slug: string, factId: string): string {
  return `${DREAM_FACT_SOURCE}:${encodeURIComponent(slug)}:${encodeURIComponent(factId)}`;
}

async function factOptionalColumns(engine: BrainEngine): Promise<Set<string>> {
  const rows = await engine.executeRaw<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'facts'
        AND column_name IN ('source_page_id', 'caused_by_event', 'caused_by_task_id')`,
  );
  return new Set(rows.map(row => row.column_name));
}

async function writeFactLinks(
  engine: BrainEngine,
  factId: number,
  sourcePageId: number | null,
  eventId: number | null,
  taskId: number | string | null | undefined,
  columns: ReadonlySet<string>,
): Promise<void> {
  const values: unknown[] = [factId];
  const assignments: string[] = [];
  const add = (column: typeof DREAM_FACT_COLUMNS[number], value: unknown) => {
    if (!columns.has(column) || value == null) return;
    values.push(value);
    assignments.push(`${column} = COALESCE(${column}, $${values.length})`);
  };

  if (columns.has('source_page_id')) {
    values.push(sourcePageId);
    assignments.push(`source_page_id = $${values.length}`);
  }
  add('caused_by_event', eventId);
  add('caused_by_task_id', taskId);
  if (assignments.length === 0) return;
  await engine.executeRaw(`UPDATE facts SET ${assignments.join(', ')} WHERE id = $1`, values);
}

export async function storeDreamRequest(
  engine: BrainEngine,
  request: DreamRequest,
  options: DreamStoreOptions = {},
): Promise<DreamStoreResult> {
  const result = emptyResult(options.databaseName ?? '');
  const optionalColumns = await factOptionalColumns(engine);

  try {
    const pageCount = await engine.executeRaw<{ count: number }>('SELECT COUNT(*)::int AS count FROM pages');
    result.page_count_before = Number(pageCount[0]?.count ?? 0);
    for (const action of request.pages) {
      try {
        let committed: {
          privacy: boolean;
          status?: 'created' | 'updated' | 'unchanged';
          timelineAdded: number;
          timelineVerified: number;
          factsInserted: number;
          factsVerified: number;
          readback?: Record<string, unknown>;
        };
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            committed = await engine.transaction(async (transactionEngine: BrainEngine) => {
              await transactionEngine.executeRaw('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
              await transactionEngine.executeRaw("SELECT id FROM pages WHERE source_id='default' AND slug=$1 FOR UPDATE", [action.slug]);
              // importFromContent owns an internal transaction. Reuse this already
              // locked transaction rather than opening an unsupported nested BEGIN.
              const tx = Object.create(transactionEngine) as BrainEngine;
              tx.transaction = async fn => fn(tx);
              const old = await tx.getPage(action.slug, { sourceId: 'default' });
              if (isDreamPagePrivacySensitive(action, old)) {
                return { privacy: true, timelineAdded: 0, timelineVerified: 0, factsInserted: 0, factsVerified: 0 };
              }
              if (action.must_be_new && old) throw new Error('expected_new_page_exists');

              const fm: Record<string, unknown> = { ...(old?.frontmatter ?? {}), title: old?.title || action.title, type: old?.type || action.type };
              if (action.type === 'project') fm.type = 'project';
              if (!old && action.aliases?.length) fm.aliases = action.aliases;
              let truth = old?.compiled_truth ?? `# ${action.title}\n`;
              const facts = [...action.facts].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
              if (facts.some(fact => typeof fact.source !== 'string' || fact.source.trim().length === 0)) {
                throw new Error('fact_source_missing');
              }
              const refs = action.references.filter(r => !truth.includes(`<!-- dream-ref:${r.slug} -->`));
              const knownFactIds = new Map<string, number>();
              const checkedFactSessions = new Set<string>();
              for (const fact of facts) {
                const sourceSession = dreamFactSession(action.slug, fact.id);
                if (checkedFactSessions.has(sourceSession)) continue;
                checkedFactSessions.add(sourceSession);
                const prior = await tx.executeRaw<{ id: number }>(
                  'SELECT id FROM facts WHERE source_id=$1 AND source=$2 AND source_session=$3 ORDER BY id LIMIT 1',
                  ['default', DREAM_FACT_SOURCE, sourceSession],
                );
                if (prior.length) knownFactIds.set(sourceSession, Number(prior[0]!.id));
              }
              const firstFreshFact = facts.find(fact => !knownFactIds.has(dreamFactSession(action.slug, fact.id)));
              const metadataChanged = Boolean(old && fm.type !== old.type);
              // Facts are rows now. References and required metadata changes
              // update existing pages; facts create a page when none exists.
              const bodyChanged = refs.length > 0 || (!old && facts.length > 0) || metadataChanged;
              if (old && bodyChanged) options.recordTouched?.(action.slug, old.compiled_truth, request.run_id);
              if (refs.length) {
                if (!truth.includes('## Related entities')) truth += '\n\n## Related entities\n';
                for (const r of refs) truth += `\n- [${r.title}](${'../'.repeat(action.slug.split('/').length - 1)}${r.slug}.md) — ${r.context} <!-- dream-ref:${r.slug} -->`;
              }
              if (bodyChanged) {
                const content = serializeMarkdown(fm, truth, old?.timeline || '', { type: fm.type as any, title: fm.title as string, tags: [] });
                const written = await importFromContent(tx, action.slug, content, {
                  sourceId: 'default', noEmbed: true, remote: false,
                  source_kind: 'dream-cycle', source_uri: firstFreshFact?.source ?? null,
                  ingested_via: 'codex-luna-dreaming',
                });
                if (!['imported', 'skipped'].includes(written.status) || written.quarantined) throw new Error('write_not_imported');
              }

              let timelineAdded = 0;
              let timelineVerified = 0;
              const timelineIds = new Map<string, number>();
              for (const fact of facts) {
                const params = [action.slug, fact.date, fact.summary, fact.source];
                const query = "SELECT t.id FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.source_id='default' AND p.slug=$1 AND t.date=$2::date AND t.summary=$3 AND t.source=$4";
                const prior = await tx.executeRaw<{ id: number }>(query, params);
                await tx.addTimelineEntry(action.slug, {
                  date: fact.date, summary: fact.summary, detail: `Evidence: ${fact.quote}`, source: fact.source,
                }, { sourceId: 'default' });
                const check = await tx.executeRaw<{ id: number }>(query, params);
                if (!check.length) throw new Error('timeline_readback_missing');
                timelineIds.set(fact.id, Number(check[0]!.id));
                timelineVerified++;
                if (!prior.length) timelineAdded++;
              }

              const page = await tx.getPage(action.slug, { sourceId: 'default' });
              if (!page) throw new Error('write_not_imported');
              let factsInserted = 0;
              let factsVerified = 0;
              for (const fact of facts) {
                const sourceSession = dreamFactSession(action.slug, fact.id);
                let factId = knownFactIds.get(sourceSession);
                if (factId !== undefined) {
                  // The deterministic source session already identifies this fact.
                } else {
                  const inserted = await tx.insertFact({
                    fact: fact.summary,
                    kind: 'state',
                    entity_slug: action.slug,
                    context: `Source: ${fact.source}; evidence: “${fact.quote}”`,
                    valid_from: new Date(fact.date),
                    source: DREAM_FACT_SOURCE,
                    source_session: sourceSession,
                  }, { source_id: 'default' });
                  factId = inserted.id;
                  knownFactIds.set(sourceSession, factId);
                  factsInserted++;
                }
                const sourcePage = optionalColumns.has('source_page_id')
                  ? await tx.getPage(fact.source, { sourceId: 'default' })
                  : null;
                await writeFactLinks(tx, factId, sourcePage ? Number(sourcePage.id) : null, timelineIds.get(fact.id) ?? null, fact.caused_by_task_id, optionalColumns);
                const factCheck = await tx.executeRaw<{ id: number }>(
                  'SELECT id FROM facts WHERE id=$1 AND source_id=$2 AND source=$3 AND source_session=$4 AND fact=$5',
                  [factId, 'default', DREAM_FACT_SOURCE, sourceSession, fact.summary],
                );
                if (!factCheck.length) throw new Error('fact_readback_missing');
                factsVerified++;
              }

              const check = await tx.getPage(action.slug, { sourceId: 'default' });
              const expectedTruth = bodyChanged ? truth.trim() : truth;
              if (!check || check.compiled_truth !== expectedTruth || (action.type === 'project' && check.type !== 'project')) throw new Error('readback_mismatch');
              const expectedSha256 = digest(expectedTruth);
              const readbackSha256 = digest(check.compiled_truth);
              if (expectedSha256 !== readbackSha256) throw new Error('readback_mismatch');
              const changed = bodyChanged || timelineAdded > 0 || factsInserted > 0;
              return {
                privacy: false,
                status: changed ? (old ? 'updated' : 'created') : 'unchanged',
                timelineAdded,
                timelineVerified,
                factsInserted,
                factsVerified,
                readback: {
                  slug: action.slug,
                  type: check.type,
                  source_id: check.source_id,
                  expected_sha256: expectedSha256,
                  sha256: readbackSha256,
                  sha_matches: expectedSha256 === readbackSha256,
                  facts_verified: facts.length,
                  references_verified: action.references.length,
                },
              };
            });
            break;
          } catch (e: any) {
            if (attempt === 2 || !['40001', '40P01'].includes(e?.code)) throw e;
          }
        }
        if (committed!.privacy) result.privacy_skipped.push(action.slug);
        else {
          result[committed!.status!].push(action.slug);
          result.timeline_entries += committed!.timelineAdded;
          result.timeline_verified += committed!.timelineVerified;
          result.facts_inserted += committed!.factsInserted;
          result.facts_verified += committed!.factsVerified;
          result.readbacks.push(committed!.readback!);
        }
      } catch (e: any) {
        if (e?.message === 'readback_mismatch') result.readback_mismatches++;
        result.failures.push({ page: action.slug, error: safeError(e) });
      }
    }

    for (const link of request.links) {
      try {
        if (result.privacy_skipped.includes(link.from) || result.privacy_skipped.includes(link.to)) continue;
        const from = await engine.getPage(link.from, { sourceId: 'default' });
        const to = await engine.getPage(link.to, { sourceId: 'default' });
        if (!from || !to) throw new Error('link_endpoint_missing');
        const prior = await engine.executeRaw('SELECT id FROM links WHERE from_page_id=$1 AND to_page_id=$2 AND link_type=$3 AND link_source=$4', [from.id, to.id, link.link_type, DREAM_FACT_SOURCE]);
        await engine.addLink(link.from, link.to, link.context ?? '', link.link_type, DREAM_FACT_SOURCE, undefined, undefined, {
          fromSourceId: 'default', toSourceId: 'default',
        });
        const check = await engine.executeRaw('SELECT id FROM links WHERE from_page_id=$1 AND to_page_id=$2 AND link_type=$3 AND link_source=$4', [from.id, to.id, link.link_type, DREAM_FACT_SOURCE]);
        if (!check.length) throw new Error('link_readback_missing');
        result.links_created += prior.length ? 0 : check.length;
        result.links_verified++;
      } catch (e: any) { result.failures.push({ link: [link.from, link.to], error: safeError(e) }); }
    }
  } catch (e: any) {
    result.failures.push({ error: e?.name || 'store_error' });
  } finally {
    try {
      const pageCount = await engine.executeRaw<{ count: number }>('SELECT COUNT(*)::int AS count FROM pages');
      result.page_count_after = Number(pageCount[0]?.count ?? 0);
    } catch { /* Preserve the original failure; page-count evidence stays null. */ }
  }
  return result;
}

function makeTouchedRecorder(portRoot: string, databaseName: string) {
  return (slug: string, compiledTruth: string, runId: string) => {
    const path = resolve(portRoot, 'touched.json');
    let state: any = { database: databaseName, pages: [] };
    try {
      state = JSON.parse(readFileSync(path, 'utf8'));
      // Prior blocked attempts used an empty array as the manifest format.
      if (Array.isArray(state)) {
        if (state.length) throw new Error('touched_manifest_legacy_entries');
        state = { database: databaseName, pages: [] };
      }
    } catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    if (state.database !== databaseName || !Array.isArray(state.pages)) throw new Error('touched_manifest_invalid');
    if (!state.pages.some((p: any) => p.slug === slug)) {
      state.pages.push({ slug, prior_compiled_truth_sha256: digest(compiledTruth), first_run_id: runId });
      mkdirSync(portRoot, { recursive: true, mode: 0o700 });
      writeFileSync(path, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    }
  };
}

async function main(): Promise<void> {
  const request = JSON.parse(readFileSync(0, 'utf8')) as DreamRequest;
  // LIVE (GBrain 0.60 switch, CTO 2026-11-20): copy-DB guard removed; touched manifest under ~/.gbrain/dreaming/store-060.
  const liveHome = resolve(process.env.HOME || '');
  const portRoot = resolve(liveHome, '.gbrain/dreaming/store-060');
  const config = JSON.parse(readFileSync(resolve(liveHome, '.gbrain/config.json'), 'utf8'));
  const databaseName = decodeURIComponent(new URL(config.database_url).pathname.split('/').filter(Boolean).pop() || '');
  const engine = await createEngine(toEngineConfig(config));
  let result = emptyResult(databaseName);
  try {
    await engine.connect(toEngineConfig(config));
    result = await storeDreamRequest(engine, request, {
      databaseName,
      recordTouched: makeTouchedRecorder(portRoot, databaseName),
    });
  } catch (e: any) {
    result.failures.push({ error: safeError(e) });
    try {
      const pageCount = await engine.executeRaw<{ count: number }>('SELECT COUNT(*)::int AS count FROM pages');
      result.page_count_after = Number(pageCount[0]?.count ?? 0);
    } catch { /* Keep the page-count evidence null when the engine is unavailable. */ }
  } finally {
    await engine.disconnect().catch(() => {});
  }
  console.log(JSON.stringify(result));
  process.exitCode = result.failures.length ? 1 : 0;
}

if (import.meta.main) await main();
