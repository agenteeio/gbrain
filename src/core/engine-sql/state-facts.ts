import type { BrainEngine } from '../engine.ts';
import type { PageReadScope } from '../types.ts';
import type { SetStateFactEntryHold, SetStateFactEntryLiveRequirements, SetStateFactEntryParams } from '../state-fact-entry.ts';
import { hasReaders } from '../access/principals.ts';
import { ownerOnlyFactSql, ownerOnlyForm, ownerOnlyPageSql } from '../access/owner-only.ts';
import { schemaVersionSeen } from '../migrate-pending.ts';
import { folderRestricted, isPrivacyDerivationPrivate, isPrivacyPrivatePage, privacyPartSql } from '../search/private-visibility.ts';
import { supersessionGuarded } from '../trust/supersede-handlers.ts';
import type { TrustTier } from '../trust/tier.ts';
import type { SqlExecutor } from './executor.ts';
import { sqlFragment, trustedSql } from './fragment.ts';

interface StatePage {
  id: number;
  source_id: string;
  slug: string;
  type: string;
  deleted_at: Date | string | null;
  frontmatter: unknown;
  page_readers: unknown;
  folder_rule_ids: unknown;
  knowledge_revision: string | null;
}

interface StatePageAccess {
  privacy_private: boolean;
  origin_restricted: boolean;
  owner_only: boolean;
  pending_folder: boolean;
  access_state_unreadable: boolean;
  current_folder_rule_ids: unknown;
}

interface SupersededFact {
  id: number;
  source_id: string;
  entity_slug: string | null;
  kind: string;
  visibility: string;
  expired_at: Date | string | null;
  superseded_by: number | null;
  source_page_id: number | null;
  caused_by_event: number | null;
  valid_from: Date | string;
  owner_only: boolean;
  trust_tier: string;
}

export type SetStateFactCheck =
  | { hold: SetStateFactEntryHold }
  | { status: 'duplicate'; id: number; duplicateValidFrom: Date | string; supersedeIdToLink?: number }
  | { status: 'write'; supersedeId?: number };

/** Attach already-validated provenance to the fact created by the canonical insert path. */
export async function linkStateFactReferences(
  exec: SqlExecutor,
  factId: number,
  sourceId: string,
  entitySlug: string,
  sourcePageId: number,
  causedByEvent?: number,
): Promise<boolean> {
  const result = await exec.run(sqlFragment`UPDATE facts
    SET source_page_id = ${sourcePageId}, caused_by_event = ${causedByEvent ?? null}
    WHERE id = ${factId} AND source_id = ${sourceId} AND entity_slug = ${entitySlug}
      AND kind = 'state' AND source = 'set_state' AND expired_at IS NULL AND superseded_by IS NULL
    RETURNING id`);
  return result.rows.length === 1;
}

const PAGE_COLUMNS = sqlFragment`p.id, p.source_id, p.slug, p.type, p.deleted_at, p.frontmatter,
  p.page_readers, p.folder_rule_ids, p.knowledge_revision`;

function hold(code: SetStateFactEntryHold['code'], field: SetStateFactEntryHold['field']): SetStateFactEntryHold {
  return { code, field, reason: code };
}

function memoryPage(page: StatePage): boolean {
  const slug = page.slug.toLowerCase();
  const type = page.type.toLowerCase();
  return /^memory\/members(?:\/|$)/.test(slug) || slug.startsWith('memory/scope')
    || type === 'member' || type === 'memory';
}

function listState(value: unknown): 'none' | 'some' | 'invalid' {
  if (value === null || value === undefined) return 'none';
  if (!Array.isArray(value)) return 'invalid';
  return 'some';
}

function opaquePointerHold(
  result: SetStateFactEntryHold | null,
  field: SetStateFactEntryHold['field'],
  remote: boolean,
): SetStateFactEntryHold | null {
  if (!result || !remote) return result;
  return ['cross_source_refused', 'page_not_public', 'page_not_readable', 'archive_page_invalid'].includes(result.code)
    ? hold('page_unavailable', field)
    : result;
}

async function pageBySlug(exec: SqlExecutor, slug: string, sourceId: string): Promise<StatePage | null> {
  const [row] = (await exec.run(sqlFragment`SELECT ${PAGE_COLUMNS} FROM pages p
    WHERE p.slug = ${slug} AND p.source_id = ${sourceId} FOR UPDATE`)).rows;
  return row as unknown as StatePage | undefined ?? null;
}

async function pageById(exec: SqlExecutor, id: number): Promise<StatePage | null> {
  const [row] = (await exec.run(sqlFragment`SELECT ${PAGE_COLUMNS} FROM pages p WHERE p.id = ${id} FOR SHARE`)).rows;
  return row as unknown as StatePage | undefined ?? null;
}

async function publicAndReadable(
  exec: SqlExecutor,
  engine: BrainEngine,
  page: StatePage,
  field: SetStateFactEntryHold['field'],
  readScope: PageReadScope,
): Promise<SetStateFactEntryHold | null> {
  if (page.deleted_at != null) return hold('page_unavailable', field);
  if (memoryPage(page)) return hold('page_not_public', field);
  if (isPrivacyPrivatePage({ type: page.type, frontmatter: page.frontmatter })
    || isPrivacyDerivationPrivate({ type: page.type, frontmatter: page.frontmatter })
    || hasReaders(page.frontmatter)) return hold('page_not_public', field);

  const readers = listState(page.page_readers);
  const storedFolders = listState(page.folder_rule_ids);
  if (readers !== 'none' || storedFolders !== 'none') return hold('page_not_public', field);

  try {
    const form = ownerOnlyForm(schemaVersionSeen(engine));
    const ownerOnly = trustedSql(ownerOnlyPageSql('p', form));
    const privatePage = trustedSql(privacyPartSql('p'));
    const [access] = (await exec.run(sqlFragment`SELECT
        COALESCE(NOT ${privatePage}, true) AS privacy_private,
        COALESCE(gbrain_access_origin_restricted(p.id, p.source_id, p.type, p.frontmatter), true) AS origin_restricted,
        COALESCE(${ownerOnly}, true) AS owner_only,
        COALESCE(gbrain_access_pending_covers(p.source_id, p.slug), true) AS pending_folder,
        COALESCE(gbrain_access_state_unreadable(), true) AS access_state_unreadable,
        gbrain_access_folder_rules(p.source_id, p.slug) AS current_folder_rule_ids
      FROM pages p WHERE p.id = ${page.id}`)).rows as unknown as StatePageAccess[];
    if (!access || access.privacy_private || access.origin_restricted || access.owner_only || access.pending_folder || access.access_state_unreadable
      || listState(access.current_folder_rule_ids) !== 'none') return hold('page_not_public', field);
  } catch {
    return hold('page_not_public', field);
  }

  if (await folderRestricted(engine, page.source_id, page.slug)) return hold('page_not_public', field);

  try {
    const visible = await engine.getPage(page.slug, {
      ...readScope,
      sourceId: page.source_id,
      excludePrivate: true,
      requireLiveSource: true,
    });
    if (!visible || visible.deleted_at != null) return hold('page_not_readable', field);
  } catch {
    return hold('page_not_readable', field);
  }
  return null;
}

async function readSupersededFact(
  exec: SqlExecutor,
  engine: BrainEngine,
  id: number,
  sourceId: string,
  entitySlug: string,
  readScope: PageReadScope,
  writerTier: TrustTier,
  allowLinkedTo?: number,
): Promise<{ fact: SupersededFact; active: boolean } | SetStateFactEntryHold> {
  try {
    const factOwnerOnly = trustedSql(ownerOnlyFactSql('f', ownerOnlyForm(schemaVersionSeen(engine))));
    const [row] = (await exec.run(sqlFragment`SELECT f.id, f.source_id, f.entity_slug, f.kind, f.visibility,
        f.expired_at, f.superseded_by, f.source_page_id, f.caused_by_event, f.valid_from, f.trust_tier,
        COALESCE(${factOwnerOnly}, true) AS owner_only
      FROM facts f WHERE f.id = ${id} FOR UPDATE`)).rows as unknown as SupersededFact[];
    if (!row || row.source_id !== sourceId || row.entity_slug !== entitySlug || row.kind !== 'state'
      || row.visibility !== 'world' || row.owner_only
      || supersessionGuarded(writerTier, row.trust_tier)) return hold('supersede_unavailable', 'supersedes_fact_id');

    const alreadyLinked = allowLinkedTo !== undefined && Number(row.superseded_by) === allowLinkedTo && row.expired_at != null;
    const active = row.expired_at == null && row.superseded_by == null;
    if (!active && !alreadyLinked) return hold('supersede_unavailable', 'supersedes_fact_id');

    if (row.source_page_id == null) return hold('supersede_unavailable', 'supersedes_fact_id');
    const reason = await pageById(exec, Number(row.source_page_id));
    if (!reason || reason.source_id !== sourceId || reason.type !== 'source'
      || await publicAndReadable(exec, engine, reason, 'supersedes_fact_id', readScope)) {
      return hold('supersede_unavailable', 'supersedes_fact_id');
    }
    if (row.caused_by_event != null) {
      const cause = await pageById(exec, Number(row.caused_by_event));
      if (!cause || cause.source_id !== sourceId
        || await publicAndReadable(exec, engine, cause, 'supersedes_fact_id', readScope)) {
        return hold('supersede_unavailable', 'supersedes_fact_id');
      }
    }
    return { fact: row, active };
  } catch {
    return hold('supersede_unavailable', 'supersedes_fact_id');
  }
}

/** Shared public-page, source, duplicate and supersession preflight for dry-run and real set_state writes. */
export async function checkSetStateFactEntry(
  exec: SqlExecutor,
  engine: BrainEngine,
  params: SetStateFactEntryParams,
  requirements: SetStateFactEntryLiveRequirements,
  writerTier: TrustTier,
): Promise<SetStateFactCheck> {
  const sourceId = requirements.targetSourceId;
  if (params.source_id !== sourceId) return { hold: hold('live_requirements_invalid', 'slug') };

  try {
    if (exec.capabilities.transactionAdvisoryLocks) {
      (await exec.run(sqlFragment`SELECT pg_advisory_xact_lock(hashtextextended(${sourceId} || ':' || ${params.slug}, 0))`)).rows;
    }
    const [source] = (await exec.run(sqlFragment`SELECT local_path, archived FROM sources WHERE id = ${sourceId} FOR SHARE`)).rows as Array<{ local_path: string | null; archived: boolean | null }>;
    if (!source) return { hold: hold('page_unavailable', 'slug') };
    if (source.archived !== false) return { hold: hold('page_unavailable', 'slug') };
    if (source.local_path !== null) return { hold: hold('checkout_backed_source', 'slug') };

    const target = await pageBySlug(exec, params.slug, sourceId);
    if (!target || target.deleted_at != null) return { hold: hold('page_unavailable', 'slug') };
    if (requirements.expectedRevision !== undefined && requirements.force !== true
      && target.knowledge_revision !== requirements.expectedRevision) return { hold: hold('revision_conflict', 'expected_revision') };
    const targetPublic = await publicAndReadable(exec, engine, target, 'slug', requirements.readScope);
    if (targetPublic) return { hold: targetPublic };

    const sourcePage = await pageById(exec, params.source_page_id);
    if (!sourcePage || sourcePage.deleted_at != null) return { hold: hold('page_unavailable', 'source_page_id') };
    if (sourcePage.source_id !== sourceId) {
      return { hold: opaquePointerHold(hold('cross_source_refused', 'source_page_id'), 'source_page_id', requirements.remote !== false)! };
    }
    const sourcePublic = await publicAndReadable(exec, engine, sourcePage, 'source_page_id', requirements.readScope);
    if (sourcePublic) return { hold: opaquePointerHold(sourcePublic, 'source_page_id', requirements.remote !== false)! };
    if (sourcePage.type !== 'source') {
      return { hold: opaquePointerHold(hold('archive_page_invalid', 'source_page_id'), 'source_page_id', requirements.remote !== false)! };
    }

    if (params.caused_by_event !== undefined) {
      const causePage = await pageById(exec, params.caused_by_event);
      if (!causePage || causePage.deleted_at != null) return { hold: hold('page_unavailable', 'caused_by_event') };
      if (causePage.source_id !== sourceId) {
        return { hold: opaquePointerHold(hold('cross_source_refused', 'caused_by_event'), 'caused_by_event', requirements.remote !== false)! };
      }
      const causePublic = await publicAndReadable(exec, engine, causePage, 'caused_by_event', requirements.readScope);
      if (causePublic) return { hold: opaquePointerHold(causePublic, 'caused_by_event', requirements.remote !== false)! };
    }

    const duplicateValidFrom = params.valid_from === undefined
      ? sqlFragment``
      : sqlFragment`AND f.valid_from = ${params.valid_from}`;
    const [duplicate] = (await exec.run(sqlFragment`SELECT f.id, f.valid_from FROM facts f
      WHERE f.source_id = ${sourceId} AND f.entity_slug = ${params.slug} AND f.kind = 'state' AND f.visibility = 'world'
        AND f.fact = ${params.fact} AND f.source_page_id = ${params.source_page_id}
        AND f.caused_by_event IS NOT DISTINCT FROM ${params.caused_by_event ?? null}
        AND f.claim_metric IS NOT DISTINCT FROM ${params.claim_metric ?? null}
        AND f.claim_value IS NOT DISTINCT FROM ${params.claim_value ?? null}
        AND f.claim_unit IS NOT DISTINCT FROM ${params.claim_unit ?? null}
        AND f.claim_period IS NOT DISTINCT FROM ${params.claim_period ?? null}
        AND f.expired_at IS NULL AND f.superseded_by IS NULL ${duplicateValidFrom}
      ORDER BY f.id LIMIT 1 FOR SHARE`)).rows as Array<{ id: number; valid_from: Date | string }>;

    if (duplicate) {
      if (params.supersedes_fact_id === undefined || params.supersedes_fact_id === Number(duplicate.id)) {
        return { status: 'duplicate', id: Number(duplicate.id), duplicateValidFrom: duplicate.valid_from };
      }
      const old = await readSupersededFact(exec, engine, params.supersedes_fact_id, sourceId, params.slug,
        requirements.readScope, writerTier, Number(duplicate.id));
      if ('code' in old) return { hold: old };
      if (!old.active && Number(old.fact.superseded_by) === Number(duplicate.id)) {
        return { status: 'duplicate', id: Number(duplicate.id), duplicateValidFrom: duplicate.valid_from };
      }
      return { status: 'duplicate', id: Number(duplicate.id), duplicateValidFrom: duplicate.valid_from,
        supersedeIdToLink: params.supersedes_fact_id };
    }

    if (params.supersedes_fact_id !== undefined) {
      const old = await readSupersededFact(exec, engine, params.supersedes_fact_id, sourceId, params.slug, requirements.readScope, writerTier);
      if ('code' in old) return { hold: old };
      return { status: 'write', supersedeId: old.fact.id };
    }
    return { status: 'write' };
  } catch {
    return { hold: hold('page_unavailable', 'slug') };
  }
}
