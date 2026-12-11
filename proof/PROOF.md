Tests executed: 8
Acceptance checks executed: 6

## Per-file pass counts

- `test/redesign-summary-preview.test.ts`: 8 passed, 0 failed (`bun --no-install --config=/dev/null test test/redesign-summary-preview.test.ts`).
- `test/takes-fence.test.ts`: 0 passed, 0 executed; module load was blocked by the export's missing `src/core/search/private-visibility.ts` (`bun --no-install --config=/dev/null test test/takes-fence.test.ts`).

## Acceptance checks

- (a) A fact with `caused_by_event` resolves by exact event ID and owning `page_id`; one batched cause read is captured.
- (b) A missing cause is withheld from evidence and returned as a typed `cause_unresolved` hold.
- (c) All 250 open facts are seen across page sizes `[100, 100, 50]`; the oldest ID is present.
- (d) A private fact line and takes block are absent from model input and baseline output; injected filters are called.
- (e) A missing pilot column returns one `capability_missing` hold without throwing.
- (f) `bun ops/redesign/preview-summary-cli.ts --fixture` exits 0, prints six results, and writes `proof/cli-six-inputs.txt`.

## Run evidence

- Passing targeted command: `bun --no-install --config=/dev/null test test/redesign-summary-preview.test.ts` — exit 0, 8 pass, 44 assertions. Raw output: `proof/raw/preview-test.log`.
- Standard repository test command: `bun test test/redesign-summary-preview.test.ts` — exit 1 before test collection because the configured preload cannot import `@ai-sdk/provider-utils`. Raw output: `proof/raw/preview-test-repo-config.log`.
- Neighbor test command: `bun --no-install --config=/dev/null test test/takes-fence.test.ts` — exit 1 before test collection because `src/core/search/private-visibility.ts` is absent from this plain export. Raw output: `proof/raw/takes-fence-test.log`.
- Fixture CLI command: `bun --no-install ops/redesign/preview-summary-cli.ts --fixture` — exit 0, six results (the documented command in the CLI header omits the safety flag). Raw output: `proof/raw/cli-fixture.log`; saved transcript: `proof/cli-six-inputs.txt`.
- PGLite dependency probe: `bun --no-install --config=/dev/null -e 'await import("@electric-sql/pglite")'` — exit 1 because the package is unavailable without installing. Raw output: `proof/raw/pglite-unavailable.log`.

This export omits the visibility-policy source and the PGLite package is unavailable without installation, so the PGLite fixture path could not load. The tests and CLI use the injected raw-row SQL fixture executor instead. Its fail-closed body filter removes protected Facts regions and takes blocks; a complete checkout dynamically loads `privatePagesFilterForCaller`, `sanitizeRemoteBody`, and `stripTakesFence`. No live database was used. One exploratory Bun eval import ran without `--no-install`; Bun's auto-resolution may have attempted package resolution. No explicit network command was issued, and the final passing test and CLI runs used `--no-install`. All raw logs are below 1 MB.
