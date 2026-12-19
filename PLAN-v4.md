# PLAN-v4

Reuse v3.1's read-only summary pipeline, typed evidence/citations, fixture SQL executor, CLI shape, and regression tests; preserve its one-result-per-input and honest-limit behavior.
New: resolve fact reason links by exact owned event ID, page facts at the producer's 100-row cap with a 20-page hold, filter page text before comparison/model use, and make `--fixture` produce six pilot-like results through `readEvidence`.
No new state machine.

## Files

- `ops/redesign/preview-summary.ts` — carry forward v3.1 model, typed citations, holds, and counts.
- `ops/redesign/preview-summary-reader.ts` — add cause resolution, bounded producer paging, schema capability holds, and injected body filters.
- `ops/redesign/fixture-sql-executor.ts` — serve synthetic raw rows through the injected SQL seam (PGLiteEngine and its dependency chain are unavailable in this plain export).
- `ops/redesign/preview-summary-cli.ts` — wire a six-page synthetic `--fixture` through the same SQL reader and write the transcript.
- `test/fixtures/redesign-summary-preview.json` — generic pilot-like rows, including test-only pointer columns.
- `test/redesign-summary-preview.test.ts` — adapt the v3.1 fixture tests; cover all six acceptance checks and capability holds.
- `proof/cli-six-inputs.txt` — synthetic six-input CLI transcript.
- `proof/PROOF.md` and `proof/raw/` — targeted test and acceptance-check counts with raw command outputs.
- `RESULT-v4.md` — changed files, evidence, and remaining limits.

## Sequence

1. Copy the v3.1 implementation/test into the target paths and keep its existing contracts.
2. Keep the synthetic executor schema limited to fixture rows; do not add a product migration.
3. Implement and test cause ownership, page caps, protected text filtering, and CLI fixture execution.
4. Run only the preview test and touched neighbors; save raw outputs and count executed tests/checks.
5. Write proof and result reports. This folder is a plain export, so do not run Git or commit.
