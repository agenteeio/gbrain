import { opError, type Logger } from './contract.ts';
import type { RegistryCode } from '../error-registry.ts';

export const ADD_EVENT_MAX_PAGE_ID = 2_147_483_647;

const PAGE_ID_PARAMS = new Set(['source_page_id', 'event_page_id']);

export function isAddEventPageIdParam(name: string): boolean {
  return PAGE_ID_PARAMS.has(name);
}

export function isValidAddEventPageId(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= ADD_EVENT_MAX_PAGE_ID;
}

export function parseAddEventPageIdToken(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return isValidAddEventPageId(parsed) ? parsed : null;
}

export type AddEventRefusalCode =
  | 'missing_required'
  | 'missing_flag_value'
  | 'invalid_page_id'
  | 'invalid_date'
  | 'invalid_summary'
  | 'invalid_params'
  | 'write_fence_refused'
  | 'target_unavailable'
  | 'source_unavailable'
  | 'cause_unavailable'
  | 'revision_conflict'
  | 'writer_unavailable'
  | 'managed_mode'
  | 'event_date_taken'
  | 'provenance_conflict'
  | 'write_gate_refused'
  | 'write_failed';

export type AddEventRefusalField =
  | 'params'
  | 'slug'
  | 'date'
  | 'summary'
  | 'detail'
  | 'source_page_id'
  | 'event_page_id'
  | 'expected_revision'
  | 'engine';

const FIELDS = new Set<AddEventRefusalField>([
  'params', 'slug', 'date', 'summary', 'detail', 'source_page_id',
  'event_page_id', 'expected_revision', 'engine',
]);

const REFUSALS: Record<AddEventRefusalCode, { error: RegistryCode; message: string; suggestion: string }> = {
  missing_required: {
    error: 'invalid_params',
    message: 'A required add_event parameter is missing.',
    suggestion: 'Pass the target slug, event date, statement, and required --source-page-id archive reason.',
  },
  missing_flag_value: {
    error: 'invalid_params',
    message: 'An add_event flag requires a value.',
    suggestion: 'Pass each flag a value; page id flags need a positive whole database page id.',
  },
  invalid_page_id: {
    error: 'invalid_params',
    message: 'A page id must be a positive whole database page id.',
    suggestion: 'Pass a positive safe integer page id within the database key range.',
  },
  invalid_date: {
    error: 'invalid_params',
    message: 'date must be a real YYYY-MM-DD calendar date.',
    suggestion: 'Pass a calendar date with a year from 1900 through 2199.',
  },
  invalid_summary: {
    error: 'invalid_params',
    message: 'summary must contain nonblank text.',
    suggestion: 'Pass a short, nonblank event statement.',
  },
  invalid_params: {
    error: 'invalid_params',
    message: 'The add_event parameters are invalid.',
    suggestion: 'Check the required parameters and their documented types.',
  },
  write_fence_refused: {
    error: 'permission_denied',
    message: 'The target page is outside this caller’s writable scope.',
    suggestion: 'Use a target page within the caller’s authorized write scope.',
  },
  target_unavailable: {
    error: 'page_not_found',
    message: 'The target page is unavailable in this caller’s writable scope.',
    suggestion: 'Check that the target page exists and is writable in the current source.',
  },
  source_unavailable: {
    error: 'not_found',
    message: 'The archive reason page is unavailable in this caller’s readable scope.',
    suggestion: 'Pass a readable source page from an active archive source.',
  },
  cause_unavailable: {
    error: 'not_found',
    message: 'The cause page is unavailable in this caller’s readable scope.',
    suggestion: 'Pass a readable decision or incident page from the current source.',
  },
  revision_conflict: {
    error: 'revision_conflict',
    message: 'The target page changed since expected_revision was read.',
    suggestion: 'Read the target page again and retry with its current revision, or pass force when appropriate.',
  },
  writer_unavailable: {
    error: 'unavailable',
    message: 'The add_event writer is unavailable for this brain.',
    suggestion: 'Run this operation on an unmanaged local PGLite brain.',
  },
  managed_mode: {
    error: 'unavailable',
    message: 'The add_event writer is disabled for this brain mode.',
    suggestion: 'Use the configured managed writer for this brain.',
  },
  event_date_taken: {
    error: 'invalid_params',
    message: 'A different timeline event already uses this cause page and date.',
    suggestion: 'Read the current timeline and choose an available cause page or date.',
  },
  provenance_conflict: {
    error: 'invalid_params',
    message: 'An event with this date and summary already has different provenance.',
    suggestion: 'Read the current timeline entry before choosing different provenance.',
  },
  write_gate_refused: {
    error: 'permission_denied',
    message: 'The event was refused by the write safety gate.',
    suggestion: 'Review the event content and the active write gate policy.',
  },
  write_failed: {
    error: 'unavailable',
    message: 'The add_event write could not be completed.',
    suggestion: 'Read the current timeline before deciding whether to retry.',
  },
};

export function formatAddEventRefusal(field: string, code: string): string {
  const safeField: AddEventRefusalField = FIELDS.has(field as AddEventRefusalField)
    ? field as AddEventRefusalField
    : 'params';
  const safeCode: AddEventRefusalCode = Object.prototype.hasOwnProperty.call(REFUSALS, code)
    ? code as AddEventRefusalCode
    : 'invalid_params';
  return `[gbrain:add_event:refusal] ${JSON.stringify({ operation: 'add_event', field: safeField, code: safeCode })}`;
}

export function logAddEventRefusal(
  field: string,
  code: string,
  logger?: Pick<Logger, 'warn'>,
): void {
  const line = formatAddEventRefusal(field, code);
  try {
    if (logger) logger.warn(line);
    else process.stderr.write(`${line}\n`);
  } catch {
    // Refusal logging is best effort and must never turn a safe refusal into a write.
  }
}

export function addEventRefusal(
  field: string,
  code: AddEventRefusalCode,
  logger?: Pick<Logger, 'warn'>,
) {
  logAddEventRefusal(field, code, logger);
  const refusal = REFUSALS[code];
  return opError(refusal.error, refusal.message, refusal.suggestion);
}

export function addEventSchemaRefusal(
  field: string,
  code: AddEventRefusalCode,
  logger?: Pick<Logger, 'warn'>,
) {
  return addEventRefusal(field, code, logger);
}

export function addEventDiagnosticField(field: string): AddEventRefusalField {
  switch (field) {
    case 'page_slug':
    case 'page_readers': return 'slug';
    case 'cause_page_id': return 'event_page_id';
    case 'folder_rule_ids':
    case 'requirements': return 'engine';
    case 'source_page_id': return 'source_page_id';
    case 'event_page_id': return 'event_page_id';
    case 'expected_revision': return 'expected_revision';
    case 'date': return 'date';
    case 'summary': return 'summary';
    default:
      return 'params';
  }
}
