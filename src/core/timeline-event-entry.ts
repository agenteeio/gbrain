import type { BrainEngine } from './engine.ts';
import type { WriteAttribution } from './persistence/attribution.ts';
import type { WriteTrust } from './trust/tier.ts';
import { addEventEntrySql } from './engine-sql/timeline.ts';
import type { SqlExecutor } from './engine-sql/executor.ts';
import { withCoordinatedWrite, withWriteAttribution } from './persistence/context.ts';
import { readManagedMode } from './persistence/managed-mode.ts';

/** Input for one event timeline write; page ids resolve source and event provenance. */
export interface AddEventEntryParams {
  source_id?: string;
  page_slug: string;
  date: string;
  summary: string;
  detail?: string;
  source_page_id: number;
  event_page_id?: number;
}

/** Attribution and managed-mode selection for fixture and local live writes. */
export interface AddEventEntryContext {
  attribution: WriteAttribution;
  trust: WriteTrust;
  managed: boolean;
  live?: boolean;
}

export type AddEventEntryHold =
  | { code: 'write_tool_not_enabled'; field: 'engine'; reason: string }
  | { code: 'cross_source_refused'; field: 'source_page_id' | 'event_page_id'; reason: string }
  | { code: 'source_missing'; field: 'source_page_id'; reason: string }
  | { code: 'page_missing'; field: 'page_slug'; reason: string }
  | { code: 'date_invalid'; field: 'date' | 'summary'; reason: string }
  | { code: 'event_page_missing'; field: 'event_page_id'; reason: string }
  | { code: 'private_source_refused'; field: 'source_page_id' | 'event_page_id' | 'page_readers' | 'folder_rule_ids'; reason: string }
  | { code: 'event_date_taken'; field: 'event_page_id'; reason: string }
  | { code: 'existing_row_differs'; field: 'source_page_id' | 'event_page_id'; reason: string };

export interface AddEventEntryWrite {
  inserted: boolean;
  id: number;
  source_page_id: number;
  event_page_id: number | null;
}

export type AddEventEntryResult = AddEventEntryHold | AddEventEntryWrite;

const managedModeHold = Symbol('add_event_managed_mode_hold');

const liveModeHold: AddEventEntryHold = {
  code: 'write_tool_not_enabled',
  field: 'engine',
  reason: 'Event-entry writes are enabled only on in-memory fixtures and unmanaged local Postgres or on-disk PGLite brains through the live path.',
};

/** Engine-level transaction, managed-mode guard and attribution seam for add_event. */
export async function addEventEntry(
  engine: BrainEngine,
  transactionSql: (tx: BrainEngine) => SqlExecutor,
  params: AddEventEntryParams,
  ctx: AddEventEntryContext,
  fixtureAllowed: boolean,
): Promise<AddEventEntryResult> {
  if (!fixtureAllowed) {
    return liveModeHold;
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
      const write = () => addEventEntrySql(transactionSql(tx), tx, params); // gbrain-allow-direct-insert: fixture and guarded local live event-entry path
      return ctx.managed
        ? withCoordinatedWrite(tx, [sourceId], write, attribution)
        : withWriteAttribution(tx, attribution, write);
    });
  } catch (error) {
    if (error === managedModeHold) {
      return liveModeHold;
    }
    throw error;
  }
}

/**
 * Explicit local add_event doorway. The wrapper rejects a managed context
 * immediately; the connected engine reads persisted mode under the write
 * transaction so a managed brain also rolls back before inserting anything.
 */
export function addEventLive(
  engine: Pick<BrainEngine, 'addEventEntry'>,
  params: AddEventEntryParams,
  ctx: AddEventEntryContext,
): Promise<AddEventEntryResult> {
  if (ctx.managed) return Promise.resolve(liveModeHold);
  return engine.addEventEntry(params, { ...ctx, live: true }); // gbrain-allow-direct-insert: live add_event wrapper; engine method enforces engine and persisted-mode guards
}
