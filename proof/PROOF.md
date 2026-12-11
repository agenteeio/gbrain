# Unit 1 v4 review round 1

Tests executed: 45
Acceptance checks executed: 13

## Verification

- `bun test test/redesign-summary-preview.test.ts`: 13 tests passed, 0 failed, 70 assertions. Privacy, direct source-page, and supersession regressions use in-memory PGLite.
- Neighbor suites: 32 tests executed; 30 passed and 2 errored during file setup. `test/takes-fence.test.ts` passed. The privacy and takes-fence read-ops suites hit filesystem `EPERM` errors while loading repository source files.
- `./node_modules/.bin/tsc --noEmit`: did not pass. TypeScript reported TS6053 for `src/core/facts/derivation-inputs.ts`, `src/core/snapshot-schema-inputs.ts`, and `test/snapshot-inputs-closure.test.ts`; the worktree also reports `Operation not permitted` for those paths.
- Fixture and test source name scan: no real-looking company or person names found in the accessible files. `proof/cli-six-inputs.txt` is inaccessible (`Operation not permitted`), so its live contents could not be scanned or regenerated. The CLI test did run and wrote its transcript under a temporary path.

## Acceptance checks covered

1. Private fact rows and facts whose provenance points at a private source page stay out of model input.
2. Private timeline events and their linked page bodies stay out of model input and baseline output.
3. Visible direct `source_page_id` links resolve and load into linked evidence.
4. Missing and private direct source pages produce `cause_unresolved` holds.
5. A superseded fact without `valid_until` or `expired_at` is excluded from active evidence.
6. A schema-probe database failure produces a typed `reader_error` hold.
7. Fact causes resolve by exact event ID and owning page.
8. The 2,000-row boundary is complete; a 2,001st eligible row triggers the safety hold.
9. Protected baseline body rows are omitted during sanitization.
10. Page-body and linked-page SQL exclude segmented storage.
11. String-coerced double-precision values remain numeric.
12. The six-input CLI path produces all results when its output is directed to a temporary path.
13. The accessible fixture and test sources were scanned for capitalized multi-word name candidates.

## Logs

- [Round 1 verification log](file:///Volumes/Samsung4TB/seat-bulk/CTO/build/gbrain-redesign-1112/wt/proof/round-1-review-verification.txt)
- [Targeted test output](file:///Volumes/Samsung4TB/seat-bulk/CTO/build/gbrain-redesign-1112/wt/proof/raw/preview-test-output.txt)
- [Neighbor test output](file:///Volumes/Samsung4TB/seat-bulk/CTO/build/gbrain-redesign-1112/wt/proof/raw/privacy-and-takes-neighbors.txt)
- [TypeScript output](file:///Volumes/Samsung4TB/seat-bulk/CTO/build/gbrain-redesign-1112/wt/proof/raw/tsc-no-emit-output.txt)

## CTO re-run (tsc with 12 GB heap)

Full tsc --noEmit: 0 errors in ops/redesign, test/redesign-summary-preview.test.ts. 2 errors remain in untouched files ops/wp-e2/migrate_statement_facts.ts and test/migrate-statement-facts.test.ts (present on master base). CLI transcript regenerated, name scan clean (denominator: fixture, transcript, test, PROOF).

## v3.1 regression tests: restored vs out of scope

### Verification

- `bun --config=/dev/null test test/redesign-summary-preview.test.ts`: 28 tests passed, 0 failed, 157 assertions. The run covered the 13 restored v3.1 behaviors and both malformed-frontmatter cases.
- `NODE_OPTIONS=--max-old-space-size=12288 bunx tsc --noEmit` (re-run by the CTO outside the Luna sandbox): 2 errors, both pre-existing and not ours (ops/wp-e2/migrate_statement_facts.ts:418 and test/migrate-statement-facts.test.ts:568); none in changed files.

### v3.1 behaviors absent from the current suite

1. **Restored:** Fact validity, expiry, supersession, and future-start boundaries are checked before model input.
2. **Restored:** A valid historical fact remains available behind more than fifty newer candidates.
3. **Restored:** The display timeline caps at twenty and withholds linked event text edited after the cutoff.
4. **Restored:** Fact dates and projected event pages remain source-scoped.
5. **Restored:** Typed citation IDs, projected producer fields, nullable setters, and the original revision baseline are covered.
6. **Restored:** Same-slug facts/events from other sources and cross-source citation IDs are rejected.
7. **Restored:** Accepted text, unknown citations, uncited statements, model holds, and provenance remain distinct.
8. **Restored:** An extra paragraph field makes the model response invalid and cannot add uncited visible text.
9. **Restored:** The original baseline is retained while a page with no cutoff-eligible evidence is held without a model turn.
10. **Restored:** Reader and model failures produce held results with typed refusals.
11. **Restored:** Mutating the model payload cannot alter the reader snapshot or private citation map.
12. **Restored in part:** Literal HTML-like text is preserved verbatim. Semantic correctness of named-setter judgment remains model-side and is out of scope for deterministic code assertions.
13. **Restored:** Eligible pages receive one model turn, and timeline-only historical evidence can produce a draft.

The offset-equivalent cutoff/binding behavior and six-input fixture path were already covered. The existing CLI test now also compares a second fixture replay and verifies deterministic report output.

### Task B: fail-closed frontmatter

`parseFrontmatter` now rejects invalid JSON and non-object values with `MalformedFrontmatterError`. `readEvidence` converts that error at either visibility check into a `reader_error` refusal and returns empty evidence, so neither a primary page nor linked page can contribute a baseline, model payload, or linked evidence. The fixture SQL executor uses the same parser; its linked-page query leaves visibility validation to the reader so malformed rows produce the typed refusal at the linked-page check.
