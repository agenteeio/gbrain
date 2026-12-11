/Users/molty/remote-runs/run2_-20261211090807-98910/work
# RESULT-v4

## Changed files

- `PLAN-v4.md` — implementation plan written first, with no new state machine.
- `ops/redesign/preview-summary.ts` — carried forward the v3.1 model contract, typed citations, holds, and one-result-per-input behavior; added separately cited cause events and typed read-block handling.
- `ops/redesign/preview-summary-reader.ts` — exact cause lookup by event ID and owner page, 100-row fact pages, a 20-page safety hold, schema capability holds, and text filtering before baseline/model evidence.
- `ops/redesign/fixture-sql-executor.ts` — read-only raw-row SQL fixture adapter for offline tests and CLI because PGLiteEngine dependencies are unavailable in this export.
- `ops/redesign/preview-summary-cli.ts` — documented `--fixture` command that runs the same reader and saves a six-result transcript.
- `test/fixtures/redesign-summary-preview.json` — six generic pilot-like fixture pages with synthetic reason links and protected-body sentinels.
- `test/redesign-summary-preview.test.ts` — eight targeted cases, including all six acceptance checks.
- `proof/PROOF.md`, `proof/raw/*`, and `proof/cli-six-inputs.txt` — counts, raw outputs, and the CLI transcript.

## Verification

- Preview tests: 8 passed, 0 failed, 44 assertions (`bun --no-install --config=/dev/null test test/redesign-summary-preview.test.ts`).
- Acceptance checks: 6 executed and passed.
- CLI fixture: `bun --no-install ops/redesign/preview-summary-cli.ts --fixture` exited 0; six results printed and saved.
- Standard `bun test` was blocked before collection by missing `@ai-sdk/provider-utils` in the repository preload. The targeted test passed with `bun --config=/dev/null`.

## Open limits

This plain export omits `src/core/search/private-visibility.ts`, and `@electric-sql/pglite` is unavailable without installing, so the PGLite path and neighbor takes-fence test cannot load. The preview tests and CLI used the injected raw-row fixture executor and its fail-closed body-filter fallback. A complete checkout dynamically loads `privatePagesFilterForCaller`, `sanitizeRemoteBody`, and `stripTakesFence`. No live database was used. One exploratory Bun eval import ran without `--no-install`; Bun's auto-resolution may have attempted package resolution. I issued no explicit network command, and final passing test/CLI runs used `--no-install`. Git was not run and nothing was committed, as required by Addendum 2.
