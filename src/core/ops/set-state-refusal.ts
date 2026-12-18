import { opError, type Logger } from './contract.ts';
import type { RegistryCode } from '../error-registry.ts';

export const SET_STATE_MAX_PAGE_ID = 2_147_483_647;

export type SetStateField =
  | 'params' | 'slug' | 'fact' | 'source_page_id' | 'caused_by_event'
  | 'supersedes_fact_id' | 'claim_metric' | 'claim_value' | 'claim_unit'
  | 'claim_period' | 'valid_from' | 'expected_revision' | 'engine';

export type SetStateRefusalCode =
  | 'missing_required' | 'missing_flag_value' | 'invalid_params' | 'invalid_page_id' | 'invalid_date'
  | 'target_unavailable' | 'page_unavailable' | 'page_not_public' | 'page_not_readable'
  | 'cross_source_refused' | 'archive_page_invalid' | 'checkout_backed_source'
  | 'revision_conflict' | 'supersede_unavailable' | 'writer_unavailable' | 'write_failed'
  | 'write_fence_refused';

const FIELDS = new Set<SetStateField>([
  'params', 'slug', 'fact', 'source_page_id', 'caused_by_event', 'supersedes_fact_id',
  'claim_metric', 'claim_value', 'claim_unit', 'claim_period', 'valid_from', 'expected_revision', 'engine',
]);

const REFUSALS: Record<SetStateRefusalCode, { error: RegistryCode; message: string; suggestion: string }> = {
  missing_required: {
    error: 'invalid_params',
    message: 'A required set_state parameter is missing.',
    suggestion: 'Pass slug, fact, and a readable archive page id with --source-page-id.',
  },
  missing_flag_value: {
    error: 'invalid_params',
    message: 'A set_state flag requires a value.',
    suggestion: 'Pass each flag a value; page and fact ids need positive whole database ids.',
  },
  invalid_params: {
    error: 'invalid_params',
    message: 'The set_state parameters are invalid.',
    suggestion: 'Check the required parameters and their documented types.',
  },
  invalid_page_id: {
    error: 'invalid_params',
    message: 'A page or fact id must be a positive whole database id.',
    suggestion: 'Pass a positive safe integer id within the database key range.',
  },
  invalid_date: {
    error: 'invalid_params',
    message: 'valid_from must be a real ISO YYYY-MM-DD calendar date.',
    suggestion: 'Pass a valid calendar date such as 2026-04-15.',
  },
  target_unavailable: {
    error: 'not_found',
    message: 'The entity page is unavailable in this source or is not readable by this caller.',
    suggestion: 'Use a readable entity page in the current source.',
  },
  page_unavailable: {
    error: 'not_found',
    message: 'The referenced page is unavailable in this source or is not readable by this caller.',
    suggestion: 'Use a readable page in the current source.',
  },
  page_not_public: {
    error: 'permission_denied',
    message: 'The referenced page is private, restricted, or a memory page.',
    suggestion: 'Use an ordinary public page readable by this caller.',
  },
  page_not_readable: {
    error: 'not_found',
    message: 'The referenced page is unavailable in this caller’s readable scope.',
    suggestion: 'Use a page readable by this caller.',
  },
  cross_source_refused: {
    error: 'permission_denied',
    message: 'The referenced page belongs to a different source.',
    suggestion: 'Use a page from the entity page’s source.',
  },
  archive_page_invalid: {
    error: 'invalid_params',
    message: 'source_page_id must identify an archive page of type source.',
    suggestion: 'Pass a readable archive page id from the entity page’s source.',
  },
  checkout_backed_source: {
    error: 'unavailable',
    message: 'State-fact writes refuse checkout-backed sources; fence integration is a later slice.',
    suggestion: 'Use an unmanaged database-only source for this operation.',
  },
  revision_conflict: {
    error: 'revision_conflict',
    message: 'The entity page changed since expected_revision was read.',
    suggestion: 'Read the entity page again and retry with its current expected_revision.',
  },
  supersede_unavailable: {
    error: 'not_found',
    message: 'supersedes_fact_id is not an active state fact for this entity in this source.',
    suggestion: 'Pass an active state fact id for this entity and source.',
  },
  writer_unavailable: {
    error: 'unavailable',
    message: 'The set_state writer is unavailable for this brain.',
    suggestion: 'Run this operation on an unmanaged local PGLite brain.',
  },
  write_failed: {
    error: 'unavailable',
    message: 'The set_state write could not be completed.',
    suggestion: 'Read the current facts before deciding whether to retry.',
  },
  write_fence_refused: {
    error: 'permission_denied',
    message: 'The set_state target is outside this caller’s writable scope.',
    suggestion: 'Use an entity page within the caller’s authorized write scope.',
  },
};

export function isValidSetStateId(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= SET_STATE_MAX_PAGE_ID;
}

export function parseSetStateIdToken(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return isValidSetStateId(parsed) ? parsed : null;
}

export function formatSetStateRefusal(field: string, code: string): string {
  const safeField: SetStateField = FIELDS.has(field as SetStateField) ? field as SetStateField : 'params';
  const safeCode: SetStateRefusalCode = Object.prototype.hasOwnProperty.call(REFUSALS, code)
    ? code as SetStateRefusalCode
    : 'invalid_params';
  return `[gbrain:set_state:refusal] ${JSON.stringify({ operation: 'set_state', field: safeField, code: safeCode })}`;
}

export function setStateRefusal(field: string, code: SetStateRefusalCode, logger?: Pick<Logger, 'warn'>) {
  const line = formatSetStateRefusal(field, code);
  try {
    if (logger) logger.warn(line);
    else process.stderr.write(`${line}\n`);
  } catch {
    // Refusal logging is best effort; a failed log must never permit a write.
  }
  const refusal = REFUSALS[code];
  return opError(refusal.error, refusal.message, refusal.suggestion);
}

export function setStateSchemaRefusal(
  field: string,
  code: 'missing_required' | 'missing_flag_value' | 'invalid_page_id' | 'invalid_params',
  logger?: Pick<Logger, 'warn'>,
) {
  return setStateRefusal(field, code, logger);
}
