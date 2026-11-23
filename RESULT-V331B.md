# GBrain v331b result

## Implemented in this worktree

- Added the idempotent v332 facts-kind migration and rollback SQL.
- Added a dry-run-by-default dream-cycle backfill with 500-row batches and an explicit `--apply` write mode.
- Changed the dream writer to insert `state`; its existing `source_session` lookup has no kind filter.
- Extended the engine, facts-fence, extractor, decay, and import-time fence-repair kind lists, and updated the relevant tests. Frozen `remember` and QM `memory_write` input enums were left unchanged.
- Added fixture cleanup to the v332 PGLite test so earlier spec-kind fixtures cannot contaminate the rollback assertion.

## Verification

- `git diff --check` — passed for the tracked diff across 10 modified files.
- `env -u DATABASE_URL -u GBRAIN_DATABASE_URL bun test test/facts-kind-spec-v332.test.ts test/facts-fence.test.ts test/facts-decay.test.ts test/migrations-v145.test.ts test/dream-store-facts-c31.test.ts` — **5 files, 0 passed, 5 errors**. The runner reported missing `@ai-sdk/provider-utils` from `src/core/ai/gateway.ts`; the other unhandled errors did not include details.
- `env -u DATABASE_URL -u GBRAIN_DATABASE_URL bun test test/facts-fence.test.ts test/facts-decay.test.ts` — **2 files, 0 passed, 2 errors**; the runner again reported missing `@ai-sdk/provider-utils` for the decay test and gave no detail for the fence test.
- `env -u DATABASE_URL -u GBRAIN_DATABASE_URL bun test test/fence-repair-normalize.test.ts` — **1 file, 0 passed, 1 error**; missing `@ai-sdk/provider-utils` from `src/core/ai/gateway.ts`.
- Local `tsc --noEmit` — not run: no local `tsc` executable is installed. The earlier `bunx tsc --noEmit` attempt unexpectedly downloaded packages; no package manifest or lockfile diff remains, and it was not repeated under the brief's no-network constraint.
- `bun run build:schema-migrations` — blocked with `EPERM` reading `src/core/schema-migrations/v136-minion-private-queue-owner-metadata.ts`. The generated registry was not changed; `latest.generated.ts` still reports v330. The generator says to regenerate rather than hand-edit, so v332 remains unregistered until its normal generator can read the migration set.

No live brain was accessed. No commit or push was made.

## Remaining blockers

1. The protected migration file blocks the repository's registry generator, so v332 is not yet in `registry.generated.ts` and `LATEST_VERSION` remains 330.
2. The local dependency set is incomplete (`@ai-sdk/provider-utils` and `tsc` are unavailable); the requested test and typecheck gates could not complete without installing packages, which the brief forbids.

The migration registry generation and prescribed verification need to be rerun once those local access and dependency blockers are resolved.
