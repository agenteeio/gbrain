import { submitPageMutation } from '../persistence/page-mutations.ts';
import { MERGE_PRECONDITION_PARAMS, WRITE_REQUEST_PARAM } from '../persistence/params.ts';
/**
 * Timeline operation cluster — pure move from operations.ts (v0.46.x
 * tranche 1). Op consts stay module-private; `timelineOperations` below
 * lists them in EXACTLY the order they appear in the canonical `operations`
 * array in ../operations.ts. Never import from '../operations.ts' here
 * (cycle).
 */

import { OperationError, opError, type Operation, type OperationContext } from './contract.ts';
import { opTransport } from './op-fix.ts';
import {
  enforceClientSlugFence,
  enforceSubagentSlugFence,
  parseSourceIdParam,
  readPolicyOpts,
  requireWritablePage,
  timelineProvenanceScopeOpts,
} from './context.ts';
import { parseSourceIdsParam, requestSourceScope, SOURCE_IDS_PARAM } from './search-source-scope.ts';
import { MIN_TRUST_PARAM, resolveReadEligibility } from '../eligibility/policy.ts';
import { stampRowTrust } from '../eligibility/stamp.ts';
import { quoteTimelineRows } from './timeline-quote.ts';
import { unquoteTranscriptText } from '../search/transcript-quote.ts';
import { addEventLive, type AddEventEntryHold } from '../timeline-event-entry.ts';
import { maintenanceAttribution, principalAttribution } from '../persistence/attribution.ts';
import { remoteTargetHidden } from '../persistence/page-visibility.ts';
import { effectiveWriteTrust } from '../trust/tier.ts';
import type { PageReadScope, TimelineProvenanceScope } from '../types.ts';
import {
  addEventRefusal,
  addEventDiagnosticField,
  isValidAddEventPageId,
} from './add-event-refusal.ts';

// --- Timeline ---

/**
 * A timeline date: a strict YYYY-MM-DD with year 1900-2199 and a real calendar day. PG DATE accepts year 5874897
 * silently, a semantic bug nobody wants. Shared by add_timeline_entry and memory_propose, which checks it before
 * anything is held.
 */
export function assertTimelineDate(ctx: Pick<OperationContext, 'transport' | 'remote'>, value: unknown): void {
  const date = String(value);
  const badDate = (message: string) => opError('invalid_params', message,
    `Nothing was written. Pass ${opTransport(ctx) === 'cli' ? 'the date argument' : '`date`'} as a strict YYYY-MM-DD calendar date (year 1900-2199), for example 2026-04-03.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badDate(`Invalid date format "${date}" (expected YYYY-MM-DD)`);
  const [y, m, d] = date.split('-').map(Number);
  if (y < 1900 || y > 2199 || m < 1 || m > 12 || d < 1 || d > 31) throw badDate(`Invalid date "${date}" (year 1900-2199, month 1-12, day 1-31)`);
  // Round-trip through Date to catch e.g. Feb 30.
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw badDate(`Invalid calendar date "${date}"`);
}


const add_timeline_entry: Operation = {
  name: 'add_timeline_entry',
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Append a dated entry to a page timeline. Replays change nothing; the Timeline section needs no call. To change or remove one, edit its bullet via edit_page with expected_revision.',
  params: {
    request_id: WRITE_REQUEST_PARAM,
    ...MERGE_PRECONDITION_PARAMS,
    slug: { type: 'string', description: 'Page slug.', required: true },
    date: { type: 'string', required: true, description: 'YYYY-MM-DD.' },
    summary: { type: 'string', required: true, description: 'One line.' },
    detail: { type: 'string', description: 'Details.' },
    source: { type: 'string', description: 'Source slug or URL.' },
  },
  mutating: true,
  scope: 'write',
  handler: async (ctx, p) => {
    // #2778: same fail-closed slug fence as put_page. add_timeline_entry is
    // subagent-allowlisted (brain-allowlist.ts), so timeline writes must be
    // confined to the same namespace/allow-list as page writes. Runs before
    // the dry-run short-circuit so preview calls surface the same rejection.
    enforceSubagentSlugFence(ctx, p.slug as string, 'add_timeline_entry');
    enforceClientSlugFence(ctx, p.slug as string, 'add_timeline_entry');
    if (ctx.dryRun) return { dry_run: true, action: 'add_timeline_entry', slug: p.slug };
    assertTimelineDate(ctx, p.date);
    // #8377: an entry an agent copied out of a quoted read (get_timeline, chronicle) is stored without the fence, so its replay key matches; #8384: its source too.
    const unquote = (v: unknown) => typeof v === 'string' && ctx.remote !== false ? unquoteTranscriptText(v, String(p.slug).toLowerCase()) : v;
    return submitPageMutation(ctx, { operation: 'add_timeline_entry', params: { ...p, summary: unquote(p.summary), ...(p.detail !== undefined ? { detail: unquote(p.detail) } : {}), ...(p.source !== undefined ? { source: unquote(p.source) } : {}) } });
  },
  cliHints: { name: 'timeline-add', positional: ['slug', 'date', 'summary'] },
};

const get_timeline: Operation = {
  name: 'get_timeline',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Get timeline entries for a page, optionally filtered by date window. To change or remove an entry, edit its bullet in the page\'s Timeline section with edit_page (expected_revision from get_page include_content:true): the row follows the page.',
  params: {
    slug: { type: 'string', required: true, description: 'Slug of the page whose timeline entries to return.' },
    after: { type: 'string', description: 'Return entries on or after this date (YYYY-MM-DD)' },
    before: { type: 'string', description: 'Return entries on or before this date (YYYY-MM-DD)' },
    since: { type: 'string', description: 'Alias for after; accepted for agent callers' },
    until: { type: 'string', description: 'Alias for before; accepted for agent callers' },
    limit: { type: 'number', description: 'Maximum number of timeline entries to return' },
    min_trust: MIN_TRUST_PARAM,
    source_id: { type: 'string', description: 'Read only this source.' },
    source_ids: SOURCE_IDS_PARAM,
  },
  handler: async (ctx, p) => {
    // #2200: route through sourceScopeOpts so a federated grant reaches the
    // engine via TimelineOpts.sourceIds; scalar/unset unchanged.
    // GST-1158 E1: source_id / source_ids narrow inside the grant, as search does.
    const sourceIdParam = parseSourceIdParam(p.source_id, 'get_timeline');
    const sourceIds = parseSourceIdsParam(ctx, 'get_timeline', p.source_ids);
    const named = sourceIdParam !== undefined || sourceIds !== undefined ? await requestSourceScope(ctx, sourceIdParam, sourceIds) : undefined;
    if (named?.sourceIds?.length === 0) return [];
    const scope = await readPolicyOpts(ctx, named);
    // #4352 remediation: a `visibility: private` page's timeline reads
    // exactly like a missing page's ([]) for untrusted callers — no
    // existence oracle.
    const after = typeof p.after === 'string' ? p.after : typeof p.since === 'string' ? p.since : undefined;
    const before = typeof p.before === 'string' ? p.before : typeof p.until === 'string' ? p.until : undefined;
    const limit = typeof p.limit === 'number' ? p.limit : undefined;
    const eligibility = await resolveReadEligibility(ctx, { minTrust: p.min_trust });
    const entries = await ctx.engine.getTimeline(p.slug as string, {
      ...scope,
      ...timelineProvenanceScopeOpts(ctx, named ?? scope),
      ...(after ? { after } : {}),
      ...(before ? { before } : {}),
      ...(limit !== undefined ? { limit } : {}),
      eligibility,
    });
    return quoteTimelineRows(ctx, p.slug as string, await stampRowTrust(ctx.engine, 'timeline_entries', entries, e => (e as { id: number }).id));
  },
  scope: 'read',
  cliHints: { name: 'timeline', positional: ['slug'] },
};

function validAddEventDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1900 || year > 2199 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function liveScopeSourceIds(scope: TimelineProvenanceScope, targetSourceId: string): string[] {
  if (scope.provenanceUnscoped === true) return [];
  const ids = scope.provenanceSourceIds
    ?? (scope.provenanceSourceId === undefined ? undefined : [scope.provenanceSourceId]);
  return [...new Set([...(ids ?? []), targetSourceId])];
}

interface AddEventPointerPage {
  source_id: string;
  slug: string;
  type: string;
}

async function readableAddEventPointer(
  ctx: OperationContext,
  pageId: number,
  sourceIds: string[] | undefined,
): Promise<AddEventPointerPage | null> {
  try {
    const sourceFilter = sourceIds === undefined ? '' : 'AND p.source_id = ANY($2::text[])';
    const values: unknown[] = sourceIds === undefined ? [pageId] : [pageId, sourceIds];
    const [page] = await ctx.engine.executeRaw<AddEventPointerPage>(
      `SELECT p.source_id, p.slug, p.type
       FROM pages p JOIN sources s ON s.id = p.source_id
       WHERE p.id = $1 AND p.deleted_at IS NULL AND s.archived IS NOT TRUE ${sourceFilter}
       LIMIT 1`,
      values,
    );
    if (!page || await remoteTargetHidden(ctx.engine, ctx.remote, page.source_id, page.slug)) return null;
    return page;
  } catch {
    return null;
  }
}

function addEventHoldRefusal(ctx: OperationContext, hold: AddEventEntryHold): OperationError {
  switch (hold.code) {
    case 'write_tool_not_enabled':
      return addEventRefusal('engine', 'writer_unavailable', ctx.logger);
    case 'live_requirements_invalid':
      return addEventRefusal('engine', 'write_fence_refused', ctx.logger);
    case 'revision_conflict':
      return addEventRefusal('expected_revision', 'revision_conflict', ctx.logger);
    case 'source_missing':
    case 'archive_source_invalid':
      return addEventRefusal('source_page_id', 'source_unavailable', ctx.logger);
    case 'cause_page_missing':
      return addEventRefusal('event_page_id', 'cause_unavailable', ctx.logger);
    case 'event_page_missing':
      return addEventRefusal('event_page_id', 'cause_unavailable', ctx.logger);
    case 'page_missing':
      return addEventRefusal('slug', 'target_unavailable', ctx.logger);
    case 'private_source_refused':
      if (hold.field === 'cause_page_id') return addEventRefusal('event_page_id', 'cause_unavailable', ctx.logger);
      if (hold.field === 'source_page_id') return addEventRefusal('source_page_id', 'source_unavailable', ctx.logger);
      return addEventRefusal(addEventDiagnosticField(hold.field), 'target_unavailable', ctx.logger);
    case 'cross_source_refused':
      return hold.field === 'cause_page_id'
        ? addEventRefusal('event_page_id', 'cause_unavailable', ctx.logger)
        : addEventRefusal('source_page_id', 'source_unavailable', ctx.logger);
    case 'event_date_taken':
      return addEventRefusal('event_page_id', 'event_date_taken', ctx.logger);
    case 'existing_row_differs':
      return addEventRefusal(hold.field === 'cause_page_id' ? 'event_page_id' : 'source_page_id', 'provenance_conflict', ctx.logger);
    case 'date_invalid':
      return addEventRefusal(hold.field === 'summary' ? 'summary' : 'date', hold.field === 'summary' ? 'invalid_summary' : 'invalid_date', ctx.logger);
  }
}

const add_event: Operation = {
  name: 'add_event',
  idempotent: true,
  mutating: true,
  scope: 'write',
  localOnly: true,
  outputRedaction: 'retrieval',
  description: 'Add a dated event with a required archive source-page reason link and an optional decision or incident cause page. Replays return the original row and receipt without replacing its detail.',
  params: {
    ...MERGE_PRECONDITION_PARAMS,
    slug: { type: 'string', required: true, description: 'Target page slug.' },
    date: { type: 'string', required: true, description: 'A real YYYY-MM-DD date, year 1900-2199.' },
    summary: { type: 'string', required: true, description: 'Nonblank event statement.' },
    source_page_id: {
      type: 'integer', required: true,
      description: 'Positive database page id from 1 through 2,147,483,647 for the readable archive source reason.',
    },
    event_page_id: {
      type: 'integer',
      description: 'Optional positive database page id from 1 through 2,147,483,647 for a readable decision or incident cause.',
    },
    detail: { type: 'string', description: 'Optional supporting detail.' },
  },
  handler: async (ctx, p) => {
    // Validate every caller value before any engine lookup. IDs are checked
    // again by the MCP schema and CLI parser; this is the direct-dispatch guard.
    if (typeof p.slug !== 'string' || p.slug.trim().length === 0) {
      throw addEventRefusal('slug', 'invalid_params', ctx.logger);
    }
    if (!validAddEventDate(p.date)) throw addEventRefusal('date', 'invalid_date', ctx.logger);
    if (typeof p.summary !== 'string' || p.summary.trim().length === 0) {
      throw addEventRefusal('summary', 'invalid_summary', ctx.logger);
    }
    if (!isValidAddEventPageId(p.source_page_id)) {
      throw addEventRefusal('source_page_id', p.source_page_id === undefined ? 'missing_required' : 'invalid_page_id', ctx.logger);
    }
    if (p.event_page_id === null || (p.event_page_id !== undefined && !isValidAddEventPageId(p.event_page_id))) {
      throw addEventRefusal('event_page_id', 'invalid_page_id', ctx.logger);
    }
    if (p.detail !== undefined && typeof p.detail !== 'string') {
      throw addEventRefusal('detail', 'invalid_params', ctx.logger);
    }
    if (p.expected_revision !== undefined && (typeof p.expected_revision !== 'string' || p.expected_revision.length === 0)) {
      throw addEventRefusal('expected_revision', 'invalid_params', ctx.logger);
    }
    if (p.force !== undefined && typeof p.force !== 'boolean') {
      throw addEventRefusal('params', 'invalid_params', ctx.logger);
    }

    // LocalOnly grants the CLI and the local stdio pipe this operation.
    // Keep an explicit handler guard too, so another remote dispatcher cannot
    // acquire local-writer authority by bypassing that transport filter.
    if (ctx.remote !== false && ctx.transport !== 'stdio') {
      throw addEventRefusal('engine', 'write_fence_refused', ctx.logger);
    }

    const slug = p.slug;
    const targetSourceId = ctx.sourceId || 'default';
    if (targetSourceId === '__all__') throw addEventRefusal('engine', 'write_fence_refused', ctx.logger);

    try {
      enforceSubagentSlugFence(ctx, slug, 'add_event');
      enforceClientSlugFence(ctx, slug, 'add_event');
    } catch {
      throw addEventRefusal('slug', 'write_fence_refused', ctx.logger);
    }

    try {
      await requireWritablePage(ctx, slug, 'add_event', 'page');
    } catch {
      // The helper deliberately distinguishes some internal cases; add_event
      // keeps missing and hidden targets identical at its public boundary.
      throw addEventRefusal('slug', 'target_unavailable', ctx.logger);
    }

    let pageReadScope: PageReadScope;
    let provenanceScope: TimelineProvenanceScope;
    try {
      pageReadScope = await readPolicyOpts(ctx);
      provenanceScope = timelineProvenanceScopeOpts(ctx, { sourceId: targetSourceId });
    } catch {
      throw addEventRefusal('engine', 'write_fence_refused', ctx.logger);
    }
    const provenanceSourceIds = liveScopeSourceIds(provenanceScope, targetSourceId);
    if (provenanceScope.provenanceUnscoped !== true && provenanceSourceIds.length === 0) {
      throw addEventRefusal('engine', 'write_fence_refused', ctx.logger);
    }

    let target: Awaited<ReturnType<typeof ctx.engine.getPage>>;
    try {
      target = await ctx.engine.getPage(slug, {
        sourceId: targetSourceId,
        excludePrivate: pageReadScope.excludePrivate,
        requireSafeChunks: pageReadScope.requireSafeChunks,
        minTrust: pageReadScope.minTrust,
        suppressFlagged: pageReadScope.suppressFlagged,
      });
    } catch {
      throw addEventRefusal('slug', 'target_unavailable', ctx.logger);
    }
    if (!target || target.deleted_at != null) throw addEventRefusal('slug', 'target_unavailable', ctx.logger);
    const currentRevision = target.knowledge_revision;
    if (typeof currentRevision !== 'string' || currentRevision.length === 0) {
      throw addEventRefusal('engine', 'writer_unavailable', ctx.logger);
    }
    if (p.expected_revision !== undefined && p.expected_revision !== currentRevision && p.force !== true) {
      throw addEventRefusal('expected_revision', 'revision_conflict', ctx.logger);
    }

    const readScope = {
      ...pageReadScope,
      sourceId: targetSourceId,
      ...provenanceScope,
      // The live engine doorway requires the caller's page access to be
      // checked even for trusted CLI calls; its source and target fences are
      // still resolved above from the current operation context.
      enforceCallerPageAccess: true,
    } satisfies PageReadScope & TimelineProvenanceScope;

    const archivePage = await readableAddEventPointer(
      ctx,
      p.source_page_id,
      provenanceScope.provenanceUnscoped === true ? undefined : provenanceSourceIds,
    );
    if (!archivePage || archivePage.source_id === targetSourceId || archivePage.type !== 'source') {
      throw addEventRefusal('source_page_id', 'source_unavailable', ctx.logger);
    }
    const causePage = p.event_page_id === undefined
      ? null
      : await readableAddEventPointer(ctx, p.event_page_id, [targetSourceId]);
    if (p.event_page_id !== undefined
      && (!causePage || (causePage.type !== 'decision' && causePage.type !== 'incident'))) {
      throw addEventRefusal('event_page_id', 'cause_unavailable', ctx.logger);
    }

    if (ctx.dryRun) {
      return {
        dry_run: true,
        action: 'add_event',
        slug,
        date: p.date,
        source_page_id: p.source_page_id,
        ...(p.event_page_id === undefined ? {} : { event_page_id: p.event_page_id }),
      };
    }

    let attribution;
    try {
      attribution = ctx.auth?.principal
        ? principalAttribution(ctx.auth.principal)
        : await maintenanceAttribution(ctx.engine);
    } catch {
      throw addEventRefusal('engine', 'writer_unavailable', ctx.logger);
    }
    const trust = effectiveWriteTrust({
      channel: 'agent_written',
      origin: { channel: `${ctx.remote === false ? 'cli' : 'mcp'}:add_event` },
    });
    let result: Awaited<ReturnType<typeof addEventLive>>;
    try {
      result = await addEventLive(ctx.engine, {
        source_id: targetSourceId,
        page_slug: slug,
        date: p.date,
        summary: p.summary,
        ...(p.detail === undefined ? {} : { detail: p.detail }),
        source_page_id: p.source_page_id,
        ...(p.event_page_id === undefined ? {} : { cause_page_id: p.event_page_id }),
      }, attribution, trust, {
        targetSourceId,
        archiveSourceId: archivePage.source_id,
        authorizedWriteSourceId: targetSourceId,
        expectedRevision: p.force === true ? currentRevision : (p.expected_revision as string | undefined) ?? currentRevision,
        readScope,
      });
    } catch (error) {
      if (error instanceof OperationError && error.code === 'write_gate_rejected') {
        throw addEventRefusal('engine', 'write_gate_refused', ctx.logger);
      }
      throw addEventRefusal('engine', 'write_failed', ctx.logger);
    }

    if ('code' in result) throw addEventHoldRefusal(ctx, result);
    return result;
  },
  cliHints: { name: 'add-event', positional: ['slug', 'date', 'summary'] },
};


// Ops in EXACTLY the canonical `operations` array order.
export const timelineOperations: Operation[] = [add_timeline_entry, get_timeline, add_event];
