import { submitPageMutation } from '../persistence/page-mutations.ts';
import { MERGE_PRECONDITION_PARAMS, WRITE_REQUEST_PARAM } from '../persistence/params.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { addEventLive, type AddEventEntryHold, type AddEventEntryParams } from '../timeline-event-entry.ts';
import type { WriteTrust } from '../trust/tier.ts';
/**
 * Timeline operation cluster — pure move from operations.ts (v0.46.x
 * tranche 1). Op consts stay module-private; `timelineOperations` below
 * lists them in EXACTLY the order they appear in the canonical `operations`
 * array in ../operations.ts. Never import from '../operations.ts' here
 * (cycle).
 */

import { opError, type Operation, type OperationContext } from './contract.ts';
import { opTransport } from './op-fix.ts';
import { parseSourceIdParam, readPolicyOpts } from './context.ts';
import { parseSourceIdsParam, requestSourceScope, SOURCE_IDS_PARAM } from './search-source-scope.ts';
import { MIN_TRUST_PARAM, resolveReadEligibility } from '../eligibility/policy.ts';
import { stampRowTrust } from '../eligibility/stamp.ts';
import { quoteTimelineRows } from './timeline-quote.ts';
import { unquoteTranscriptText } from '../search/transcript-quote.ts';
import {
  enforceSubagentSlugFence,
  enforceClientSlugFence,
} from './context.ts';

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

const ADD_EVENT_HOLD_CODES: Record<AddEventEntryHold['code'], 'page_not_found' | 'permission_denied' | 'invalid_params'> = {
  source_missing: 'page_not_found',
  page_missing: 'page_not_found',
  event_page_missing: 'page_not_found',
  write_tool_not_enabled: 'permission_denied',
  cross_source_refused: 'permission_denied',
  private_source_refused: 'permission_denied',
  date_invalid: 'invalid_params',
  event_date_taken: 'invalid_params',
  existing_row_differs: 'invalid_params',
};

const add_event: Operation = {
  name: 'add_event',
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Add a sourced event to a page timeline. Set caused_by_event to the page id of the event that caused this one; it is stored as the timeline event page link.',
  params: {
    source_id: { type: 'string', description: 'Write to this source. Defaults to the active source.' },
    page_slug: { type: 'string', required: true, description: 'Slug of the page whose timeline receives this event.' },
    date: { type: 'string', required: true, description: 'Event date as YYYY-MM-DD.' },
    summary: { type: 'string', required: true, description: 'A short event summary.' },
    detail: { type: 'string', description: 'Optional event detail.' },
    source_page_id: { type: 'integer', required: true, description: 'Page id for the source that supports this event.' },
    caused_by_event: { type: 'integer', description: 'Optional page id for the event that caused this one.' },
  },
  mutating: true,
  scope: 'write',
  localOnly: true,
  cliOnly: { argv: ['gbrain', 'call', 'add_event', '<params_json>'] },
  handler: async (ctx, p) => {
    if (ctx.remote !== false) {
      throw opError('permission_denied', 'add_event is available only to a trusted local caller.', 'Run this write through the local GBrain host.');
    }
    if (ctx.dryRun) return { dry_run: true, action: 'add_event', page_slug: p.page_slug };
    assertTimelineDate(ctx, p.date);

    const sourceId = parseSourceIdParam(p.source_id, 'add_event') ?? ctx.sourceId ?? 'default';
    const attribution = await maintenanceAttribution(ctx.engine);
    const trust: WriteTrust = { tier: 'agent_written', origin: null };
    const params: AddEventEntryParams = {
      source_id: sourceId,
      page_slug: String(p.page_slug),
      date: String(p.date),
      summary: String(p.summary),
      source_page_id: Number(p.source_page_id),
      ...(typeof p.detail === 'string' ? { detail: p.detail } : {}),
      ...(typeof p.caused_by_event === 'number' ? { event_page_id: p.caused_by_event } : {}),
    };

    const result = await addEventLive(ctx.engine, params, {
      attribution: { ...attribution, trust },
      trust,
      managed: false,
      live: true,
    });
    if ('code' in result) throw opError(ADD_EVENT_HOLD_CODES[result.code], result.reason,
      `No event was written; resolve the ${result.field} hold before retrying.`, { reason: result.code });
    return result;
  },
  cliHints: { name: 'add-event', positional: ['page_slug', 'date', 'summary'] },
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


// Ops in EXACTLY the canonical `operations` array order.
export const timelineOperations: Operation[] = [add_timeline_entry, add_event, get_timeline];
