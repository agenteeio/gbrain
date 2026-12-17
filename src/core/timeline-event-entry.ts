import type { BrainEngine } from './engine.ts';
import type { WriteAttribution } from './persistence/attribution.ts';
import type { WriteTrust } from './trust/tier.ts';
import { addEventEntrySql } from './engine-sql/timeline.ts';
import type { SqlExecutor } from './engine-sql/executor.ts';
import { withCoordinatedWrite, withWriteAttribution } from './persistence/context.ts';
import { readManagedMode } from './persistence/managed-mode.ts';
import type { PageReadScope, TimelineProvenanceScope } from './types.ts';

/** Input for one event timeline write; page ids resolve source and event provenance. */
export interface AddEventEntryParams {
  source_id?: string;
  page_slug: string;
  date: string;
  summary: string;
  detail?: string;
  source_page_id: number;
  event_page_id?: number;
  /** P6a live cause pointer; stored only in timeline_entries.caused_by_event. */
  cause_page_id?: number;
}

/** Resolved by a trusted caller and carried through the local live doorway. */
export interface AddEventEntryLiveRequirements {
  targetSourceId: string;
  archiveSourceId: string;
  /** The source whose write grant authorizes this target. */
  authorizedWriteSourceId: string;
  /** Current pages.knowledge_revision observed by the caller. */
  expectedRevision: string;
  /** Resolved caller scope; source ids and access policy are never tool arguments. */
  readScope: PageReadScope & TimelineProvenanceScope;
}

/** Explicit attribution, managed-mode selection and opt-in for the local live writer. */
export interface AddEventEntryContext {
  attribution: WriteAttribution;
  trust: WriteTrust;
  managed: boolean;
  live?: boolean;
  requirements?: AddEventEntryLiveRequirements;
}

export type AddEventEntryHold =
  | { code: 'write_tool_not_enabled'; field: 'engine'; reason: string }
  | { code: 'cross_source_refused'; field: 'source_page_id' | 'event_page_id' | 'cause_page_id'; reason: string }
  | { code: 'source_missing'; field: 'source_page_id'; reason: string }
  | { code: 'archive_source_invalid'; field: 'source_page_id'; reason: string }
  | { code: 'page_missing'; field: 'page_slug'; reason: string }
  | { code: 'revision_conflict'; field: 'expected_revision'; reason: string }
  | { code: 'date_invalid'; field: 'date' | 'summary'; reason: string }
  | { code: 'event_page_missing'; field: 'event_page_id'; reason: string }
  | { code: 'cause_page_missing'; field: 'cause_page_id'; reason: string }
  | { code: 'live_requirements_invalid'; field: 'requirements'; reason: string }
  | { code: 'private_source_refused'; field: 'source_page_id' | 'event_page_id' | 'cause_page_id' | 'page_readers' | 'folder_rule_ids'; reason: string }
  | { code: 'event_date_taken'; field: 'event_page_id'; reason: string }
  | { code: 'existing_row_differs'; field: 'source_page_id' | 'event_page_id' | 'cause_page_id'; reason: string };

export interface AddEventEntryStoredRow {
  id: number;
  page_id: number;
  date: string;
  source: string;
  summary: string;
  detail: string;
  source_page_id: number | null;
  event_page_id: number | null;
  caused_by_event: number | null;
}

export interface AddEventEntryWriteReceipt {
  row_id: number;
  request_id: string | null;
  principal: { kind: string; id: string };
}

export interface AddEventEntryWrite {
  inserted: boolean;
  id: number;
  source_page_id: number;
  event_page_id: number | null;
  /** Present on the strict live path; legacy fixture callers keep their old shape. */
  stored_row?: AddEventEntryStoredRow;
  write_receipt?: AddEventEntryWriteReceipt;
  gate_receipt_id?: number | null;
}

export type AddEventEntryResult = AddEventEntryHold | AddEventEntryWrite;

const managedModeHold = Symbol('add_event_managed_mode_hold');

/** Engine-level transaction, managed-mode guard and attribution seam for add_event. */
export async function addEventEntry(
  engine: BrainEngine,
  transactionSql: (tx: BrainEngine) => SqlExecutor,
  params: AddEventEntryParams,
  ctx: AddEventEntryContext,
  fixtureAllowed: boolean,
): Promise<AddEventEntryResult> {
  if (!fixtureAllowed) {
    return { code: 'write_tool_not_enabled', field: 'engine', reason: 'Event-entry writes are enabled only on in-memory fixtures and on local on-disk PGLite brains through the live path.' };
  }

  const sourceId = params.source_id ?? 'default';
  const attribution = { ...ctx.attribution, trust: ctx.trust };
  try {
    if (ctx.live === true && ctx.managed) throw managedModeHold;
    return await engine.transaction(async tx => {
      const managed = ctx.live === true
        ? await readManagedMode(tx, { lock: 'share' }).catch(() => { throw managedModeHold; })
        : false;
      if (managed) throw managedModeHold;
      const write = () => addEventEntrySql(transactionSql(tx), tx, params,
        ctx.live === true ? { requirements: ctx.requirements } : undefined); // gbrain-allow-direct-insert: fixture and guarded local live event-entry path
      return ctx.managed
        ? withCoordinatedWrite(tx, [sourceId], write, attribution)
        : withWriteAttribution(tx, attribution, write);
    });
  } catch (error) {
    if (error === managedModeHold) {
      return { code: 'write_tool_not_enabled', field: 'engine', reason: 'Event-entry writes are enabled only on in-memory fixtures and on local on-disk PGLite brains through the live path.' };
    }
    throw error;
  }
}

/** Explicit local add_event doorway; the engine method owns disk, mode and attribution guards. */
export function addEventLive(
  engine: Pick<BrainEngine, 'addEventEntry'>,
  params: AddEventEntryParams,
  attribution: WriteAttribution,
  trust: WriteTrust,
  requirements?: AddEventEntryLiveRequirements,
): Promise<AddEventEntryResult> {
  return engine.addEventEntry(params, { attribution, trust, managed: false, live: true, requirements }); // gbrain-allow-direct-insert: live add_event wrapper; engine method enforces on-disk, managed and attribution guards
}
