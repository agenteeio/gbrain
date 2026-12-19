import type { Operation, OperationContext } from './contract.ts';
import { enforceClientSlugFence, enforceSubagentSlugFence, readPolicyOpts, requireWritablePage, sourceScopeOpts } from './context.ts';
import type { PageReadPolicy } from '../types.ts';
import { MERGE_PRECONDITION_PARAMS } from '../persistence/params.ts';
import { setStateFactLive, type SetStateFactEngine, type SetStateFactEntryHold, type SetStateFactEntryResult } from '../state-fact-entry.ts';
import { maintenanceAttribution, principalAttribution, type WriteAttribution } from '../persistence/attribution.ts';
import { effectiveWriteTrust } from '../trust/tier.ts';
import { unquoteTranscriptText } from '../search/transcript-quote.ts';
import { OperationError } from './contract.ts';
import {
  isValidSetStateId,
  setStateRefusal,
  type SetStateRefusalCode,
} from './set-state-refusal.ts';

function validIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function holdRefusal(ctx: OperationContext, hold: SetStateFactEntryHold): OperationError {
  const code: SetStateRefusalCode = hold.code === 'write_tool_not_enabled' ? 'writer_unavailable'
    : hold.code === 'live_requirements_invalid' ? 'write_fence_refused'
      : hold.code === 'write_gate_blocked' ? 'write_fence_refused'
      : hold.code;
  return setStateRefusal(hold.field, code, ctx.logger);
}

const set_state: Operation = {
  name: 'set_state',
  area: 'memory',
  idempotent: true,
  mutating: true,
  scope: 'write',
  localOnly: true,
  outputRedaction: 'no_stored_text',
  description: 'Write one public state fact for an entity page, linked to a readable archive page. An optional cause page and active state fact can be linked; repeats are idempotent.',
  params: {
    ...MERGE_PRECONDITION_PARAMS,
    slug: { type: 'string', required: true, description: 'Entity page slug in the current source.' },
    fact: { type: 'string', required: true, description: 'One current state statement.' },
    source_page_id: { type: 'integer', required: true, description: 'Positive page id for a readable archive page of type source in the entity page’s source.' },
    caused_by_event: { type: 'integer', description: 'Optional positive page id for a readable cause page in the entity page’s source.' },
    supersedes_fact_id: { type: 'integer', description: 'Optional active state fact id for this entity page and source to supersede.' },
    claim_metric: { type: 'string', description: 'Optional metric name.' },
    claim_value: { type: 'number', description: 'Optional numeric metric value.' },
    claim_unit: { type: 'string', description: 'Optional metric unit.' },
    claim_period: { type: 'string', description: 'Optional metric period.' },
    valid_from: { type: 'string', description: 'Optional strict ISO calendar date (YYYY-MM-DD).' },
  },
  handler: async (ctx, p) => {
    const invalid = (field: string, code: SetStateRefusalCode = 'invalid_params'): never => {
      throw setStateRefusal(field, code, ctx.logger);
    };

    if (typeof p.slug !== 'string' || p.slug.trim().length === 0) invalid('slug');
    if (typeof p.fact !== 'string' || p.fact.trim().length === 0) invalid('fact');
    if (!isValidSetStateId(p.source_page_id)) {
      invalid('source_page_id', p.source_page_id === undefined || p.source_page_id === null ? 'missing_required' : 'invalid_page_id');
    }
    if (p.caused_by_event === null || (p.caused_by_event !== undefined && !isValidSetStateId(p.caused_by_event))) {
      invalid('caused_by_event', 'invalid_page_id');
    }
    if (p.supersedes_fact_id === null || (p.supersedes_fact_id !== undefined && !isValidSetStateId(p.supersedes_fact_id))) {
      invalid('supersedes_fact_id', 'invalid_page_id');
    }
    for (const key of ['claim_metric', 'claim_unit', 'claim_period'] as const) {
      if (p[key] !== undefined && typeof p[key] !== 'string') invalid(key);
    }
    if (p.claim_value !== undefined && (typeof p.claim_value !== 'number' || !Number.isFinite(p.claim_value))) invalid('claim_value');
    if (p.valid_from !== undefined && !validIsoDate(p.valid_from)) invalid('valid_from', 'invalid_date');
    if (p.expected_revision !== undefined && (typeof p.expected_revision !== 'string' || p.expected_revision.length === 0)) {
      invalid('expected_revision');
    }
    if (p.force !== undefined && typeof p.force !== 'boolean') invalid('params');

    if (ctx.remote !== false && ctx.transport !== 'stdio') invalid('engine', 'write_fence_refused');
    const slug = p.slug as string;
    const factText = p.fact as string;
    const sourcePageId = p.source_page_id as number;
    const causedByEvent = p.caused_by_event as number | undefined;
    const supersedesFactId = p.supersedes_fact_id as number | undefined;
    const claimMetric = p.claim_metric as string | undefined;
    const claimValue = p.claim_value as number | undefined;
    const claimUnit = p.claim_unit as string | undefined;
    const claimPeriod = p.claim_period as string | undefined;
    const validFrom = p.valid_from as string | undefined;
    const targetSourceId = ctx.sourceId || 'default';
    if (targetSourceId === '__all__') invalid('engine', 'write_fence_refused');

    let callerScope: ReturnType<typeof sourceScopeOpts>;
    try { callerScope = sourceScopeOpts(ctx); }
    catch { return invalid('engine', 'write_fence_refused'); }
    if (callerScope.sourceId !== undefined && callerScope.sourceId !== targetSourceId) {
      invalid('engine', 'write_fence_refused');
    }
    if (callerScope.sourceIds !== undefined && !callerScope.sourceIds.includes(targetSourceId)) {
      invalid('engine', 'write_fence_refused');
    }

    try {
      enforceSubagentSlugFence(ctx, slug, 'set_state');
      enforceClientSlugFence(ctx, slug, 'set_state');
    } catch { return invalid('slug', 'write_fence_refused'); }
    try { await requireWritablePage(ctx, slug, 'set_state', 'page'); }
    catch { return invalid('slug', 'target_unavailable'); }

    let readScope: PageReadPolicy;
    try {
      readScope = await readPolicyOpts(ctx, {
        sourceId: targetSourceId,
        ...(callerScope.sourceIds ? { sourceIds: [targetSourceId] } : {}),
      });
    } catch {
      return invalid('engine', 'write_fence_refused');
    }

    let attribution: WriteAttribution;
    try {
      attribution = ctx.auth?.principal
        ? principalAttribution(ctx.auth.principal)
        : await maintenanceAttribution(ctx.engine);
    } catch {
      return invalid('engine', 'writer_unavailable');
    }
    const trust = effectiveWriteTrust({
      channel: 'agent_written',
      origin: { channel: `${ctx.remote === false ? 'cli' : 'mcp'}:set_state` },
    });

    const stateWriter = ctx.engine as Partial<SetStateFactEngine>;
    if (typeof stateWriter.setStateFactEntry !== 'function') invalid('engine', 'writer_unavailable');
    let result: SetStateFactEntryResult;
    try {
      result = await setStateFactLive(ctx.engine as unknown as SetStateFactEngine, {
        source_id: targetSourceId,
        slug,
        fact: ctx.remote === false ? factText : unquoteTranscriptText(factText, slug.toLowerCase()),
        source_page_id: sourcePageId,
        ...(causedByEvent === undefined ? {} : { caused_by_event: causedByEvent }),
        ...(supersedesFactId === undefined ? {} : { supersedes_fact_id: supersedesFactId }),
        ...(claimMetric === undefined ? {} : { claim_metric: claimMetric }),
        ...(claimValue === undefined ? {} : { claim_value: claimValue }),
        ...(claimUnit === undefined ? {} : { claim_unit: claimUnit }),
        ...(claimPeriod === undefined ? {} : { claim_period: claimPeriod }),
        ...(validFrom === undefined ? {} : { valid_from: new Date(`${validFrom}T00:00:00.000Z`) }),
      }, {
        attribution,
        trust,
        managed: false,
        live: true,
        dryRun: ctx.dryRun === true,
        requirements: {
          targetSourceId,
          ...(p.expected_revision === undefined ? {} : { expectedRevision: p.expected_revision as string }),
          force: p.force === true,
          remote: ctx.remote !== false,
          readScope,
        },
      });
    } catch (error) {
      if (error instanceof OperationError && error.code === 'write_gate_rejected') invalid('engine', 'write_fence_refused');
      return invalid('engine', 'write_failed');
    }
    if ('code' in result) throw holdRefusal(ctx, result);
    return result;
  },
  cliHints: { name: 'set-state', positional: ['slug', 'fact'] },
};

export const setStateOperations: Operation[] = [set_state];
