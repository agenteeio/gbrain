/** Fixed SQL predicate: set_state facts are database-only, never owned by a page Facts fence. */
export const FENCE_OWNED_SOURCE_PREDICATE = "source IS DISTINCT FROM 'set_state'" as const;

export function fenceOwnedSourcePredicate(alias?: 'f' | 'facts'): string {
  return alias ? FENCE_OWNED_SOURCE_PREDICATE.replace(/^source\b/, `${alias}.source`) : FENCE_OWNED_SOURCE_PREDICATE;
}
