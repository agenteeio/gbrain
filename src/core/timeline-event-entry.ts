import type { BrainEngine } from './engine.ts';
import type { WriteAttribution } from './persistence/attribution.ts';
import type { WriteTrust } from './trust/tier.ts';
import { addEventEntrySql } from './engine-sql/timeline.ts';
import type { SqlExecutor } from './engine-sql/executor.ts';
import { withCoordinatedWrite, withWriteAttribution } from './persistence/context.ts';

/** Input for a fixture-only event timeline write; page ids resolve source and event provenance. */
export interface AddEventEntryParams {
  source_id?: string;
  page_slug: string;
  date: string;
  summary: string;
  detail?: string;
  source_page_id: number;
  event_page_id?: number;
}

/** Explicit attribution and managed-mode selection for the fixture writer. */
export interface AddEventEntryContext {
  attribution: WriteAttribution;
  trust: WriteTrust;
  managed: boolean;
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

/** Engine-level transaction and attribution seam for the fixture-only writer. */
export async function addEventEntry(
  engine: BrainEngine,
  transactionSql: (tx: BrainEngine) => SqlExecutor,
  params: AddEventEntryParams,
  ctx: AddEventEntryContext,
  fixtureAllowed: boolean,
): Promise<AddEventEntryResult> {
  if (!fixtureAllowed) {
    return { code: 'write_tool_not_enabled', field: 'engine', reason: 'Event-entry writes are enabled only on in-memory PGLite fixtures.' };
  }

  const sourceId = params.source_id ?? 'default';
  const attribution = { ...ctx.attribution, trust: ctx.trust };
  return engine.transaction(async tx => {
    const write = () => addEventEntrySql(transactionSql(tx), tx, params); // gbrain-allow-direct-insert: fixture-only event-entry method; live write-through is deferred to slice 2a1b
    return ctx.managed
      ? withCoordinatedWrite(tx, [sourceId], write, attribution)
      : withWriteAttribution(tx, attribution, write);
  });
}
