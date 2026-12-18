import type { BrainEngine, NewFact } from './engine.ts';
import type { WriteAttribution } from './persistence/attribution.ts';
import type { WriteTrust } from './trust/tier.ts';
import { checkSetStateFactEntry, linkStateFactReferences } from './engine-sql/state-facts.ts';
import { expireFact } from './engine-sql/facts.ts';
import type { SqlExecutor } from './engine-sql/executor.ts';
import { withWriteAttribution } from './persistence/context.ts';
import { readManagedMode } from './persistence/managed-mode.ts';
import type { PageReadScope } from './types.ts';
import { derivedGateConfig, derivedGateInput } from './trust/derived-gate.ts';
import { decideFactWrite, recordWriteGateReceipt } from './write-gate-store.ts';
import { writeGateRejectedError, type WriteGateAssessment } from './write-gate.ts';

export interface SetStateFactEntryParams {
  source_id: string;
  slug: string;
  fact: string;
  source_page_id: number;
  caused_by_event?: number;
  supersedes_fact_id?: number;
  claim_metric?: string;
  claim_value?: number;
  claim_unit?: string;
  claim_period?: string;
  valid_from?: Date;
}

export interface SetStateFactEntryLiveRequirements {
  targetSourceId: string;
  expectedRevision?: string;
  force?: boolean;
  /** Omitted callers fail closed as untrusted; the operation supplies its resolved trust boundary. */
  remote?: boolean;
  readScope: PageReadScope;
}

export interface SetStateFactEntryContext {
  attribution: WriteAttribution;
  trust: WriteTrust;
  managed: boolean;
  live?: boolean;
  dryRun?: boolean;
  requirements?: SetStateFactEntryLiveRequirements;
}

export type SetStateFactEntryHold = {
  code:
    | 'write_tool_not_enabled'
    | 'live_requirements_invalid'
    | 'page_unavailable'
    | 'page_not_public'
    | 'page_not_readable'
    | 'cross_source_refused'
    | 'archive_page_invalid'
    | 'checkout_backed_source'
    | 'revision_conflict'
    | 'supersede_unavailable'
    | 'write_gate_blocked';
  field: 'engine' | 'slug' | 'source_page_id' | 'caused_by_event' | 'supersedes_fact_id' | 'expected_revision';
  reason: string;
};

export interface SetStateFactEntryPreview {
  dry_run: true;
  action: 'set_state';
  slug: string;
  source_page_id: number;
  caused_by_event?: number;
  supersedes_fact_id?: number;
}

export interface SetStateFactEntryWrite {
  inserted: boolean;
  id: number;
  status: 'inserted' | 'duplicate' | 'superseded';
  kind: 'state';
  source_page_id: number;
  caused_by_event: number | null;
}

export type SetStateFactEntryResult = SetStateFactEntryHold | SetStateFactEntryPreview | SetStateFactEntryWrite;

/** Local writer capability implemented by PGLite and closed by Postgres. */
export interface SetStateFactEngine extends Pick<BrainEngine, 'transaction' | 'insertFact'> {
  setStateFactEntry(params: SetStateFactEntryParams, ctx: SetStateFactEntryContext): Promise<SetStateFactEntryResult>;
}

const managedModeHold = Symbol('set_state_managed_mode_hold');

/** One-transaction local state write, including the shared dry-run preflight. */
export async function setStateFactEntry(
  engine: BrainEngine,
  transactionSql: (tx: BrainEngine) => SqlExecutor,
  params: SetStateFactEntryParams,
  ctx: SetStateFactEntryContext,
  fixtureAllowed: boolean,
): Promise<SetStateFactEntryResult> {
  if (!fixtureAllowed) {
    return { code: 'write_tool_not_enabled', field: 'engine', reason: 'State-fact writes are enabled only on in-memory fixtures and local unmanaged PGLite brains.' };
  }
  if (!ctx.requirements) {
    return { code: 'live_requirements_invalid', field: 'slug', reason: 'The local state writer requires a resolved source, revision and caller read scope.' };
  }

  try {
    return await engine.transaction(async tx => {
      if (ctx.live === true) {
        if (ctx.managed) throw managedModeHold;
        const managed = await readManagedMode(tx, { lock: 'share' }).catch(() => { throw managedModeHold; });
        if (managed) throw managedModeHold;
      }

      const check = await checkSetStateFactEntry(transactionSql(tx), tx, params, ctx.requirements!, ctx.trust.tier);
      if ('hold' in check) return check.hold;

      const claimContext = [
        params.claim_metric === undefined ? null : `claim_metric: ${params.claim_metric}`,
        params.claim_unit === undefined ? null : `claim_unit: ${params.claim_unit}`,
        params.claim_period === undefined ? null : `claim_period: ${params.claim_period}`,
      ].filter((value): value is string => value !== null).join('\n') || null;
      const gateDecision = decideFactWrite({
        fact: params.fact,
        context: claimContext,
        value: params.claim_value === undefined ? null : String(params.claim_value),
        source: 'set_state',
      }, {
        sourceId: params.source_id,
        slug: params.slug,
        payload: {
          fact: params.fact,
          ...(params.claim_metric === undefined ? {} : { claim_metric: params.claim_metric }),
          ...(params.claim_value === undefined ? {} : { claim_value: params.claim_value }),
          ...(params.claim_unit === undefined ? {} : { claim_unit: params.claim_unit }),
          ...(params.claim_period === undefined ? {} : { claim_period: params.claim_period }),
        },
        input: derivedGateInput(ctx.trust),
        cfg: await derivedGateConfig(tx),
      });
      if (gateDecision.action === 'reject') throw writeGateRejectedError(gateDecision.assessment);
      if (gateDecision.action === 'hold') {
        return { code: 'write_gate_blocked', field: 'engine', reason: 'State fact was refused by the write gate.' };
      }

      if (ctx.dryRun) {
        return {
          dry_run: true,
          action: 'set_state',
          slug: params.slug,
          source_page_id: params.source_page_id,
          ...(params.caused_by_event === undefined ? {} : { caused_by_event: params.caused_by_event }),
          ...(params.supersedes_fact_id === undefined ? {} : { supersedes_fact_id: params.supersedes_fact_id }),
        };
      }

      const sourceId = ctx.requirements!.targetSourceId;
      if (check.status === 'duplicate') {
        await withWriteAttribution(tx, { ...ctx.attribution, trust: ctx.trust }, async () => {
          if (check.supersedeIdToLink !== undefined) await expireFact(
            transactionSql(tx), check.supersedeIdToLink, {
              supersededBy: check.id,
              successorFrom: check.duplicateValidFrom instanceof Date ? check.duplicateValidFrom : new Date(check.duplicateValidFrom),
            },
          );
          await recordStateGateFlag(tx, check.id, sourceId, gateDecision.assessment);
        });
        return {
          inserted: false,
          id: check.id,
          status: 'duplicate',
          kind: 'state',
          source_page_id: params.source_page_id,
          caused_by_event: params.caused_by_event ?? null,
        };
      }

      const fact: NewFact = {
        fact: params.fact,
        kind: 'state',
        entity_slug: params.slug,
        visibility: 'world',
        notability: 'medium',
        source: 'set_state',
        ...(params.valid_from === undefined ? {} : { valid_from: params.valid_from }),
        ...(params.claim_metric === undefined ? {} : { claim_metric: params.claim_metric }),
        ...(params.claim_value === undefined ? {} : { claim_value: params.claim_value }),
        ...(params.claim_unit === undefined ? {} : { claim_unit: params.claim_unit }),
        ...(params.claim_period === undefined ? {} : { claim_period: params.claim_period }),
      };
      const inserted = await withWriteAttribution(tx, { ...ctx.attribution, trust: ctx.trust }, async () => {
        const result = await tx.insertFact(fact, {
          source_id: sourceId,
          ...(check.supersedeId === undefined ? {} : { supersedeId: check.supersedeId }),
        });
        if (result.status !== 'duplicate') {
          const linked = await linkStateFactReferences(transactionSql(tx), result.id, sourceId, params.slug,
            params.source_page_id, params.caused_by_event);
          if (!linked) throw new Error('inserted state fact was not available for provenance linking');
        }
        await recordStateGateFlag(tx, result.id, sourceId, gateDecision.assessment);
        return result;
      });
      return {
        inserted: inserted.status !== 'duplicate',
        id: inserted.id,
        status: inserted.status,
        kind: 'state',
        source_page_id: params.source_page_id,
        caused_by_event: params.caused_by_event ?? null,
      };
    });
  } catch (error) {
    if (error === managedModeHold) {
      return { code: 'write_tool_not_enabled', field: 'engine', reason: 'State-fact writes are disabled on managed brains.' };
    }
    throw error;
  }
}

async function recordStateGateFlag(
  tx: BrainEngine,
  factId: number,
  sourceId: string,
  assessment: WriteGateAssessment,
): Promise<void> {
  if (assessment.verdict !== 'flag') return;
  const receiptId = await recordWriteGateReceipt(tx, {
    targetTable: 'facts', targetId: factId, sourceId, assessment,
  });
  if (receiptId === null) throw new Error('set_state flag receipt could not be persisted');
}

/** Explicit local doorway; the engine method owns the persisted mode and PGLite-only checks. */
export function setStateFactLive(
  engine: SetStateFactEngine,
  params: SetStateFactEntryParams,
  ctx: SetStateFactEntryContext,
): Promise<SetStateFactEntryResult> {
  return engine.setStateFactEntry(params, ctx); // gbrain-allow-direct-insert: local state fact doorway checks managed mode and uses the canonical insertFact path
}
