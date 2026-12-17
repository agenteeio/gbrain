/**
 * v0.42.x — Life Chronicle (#2390) agent-context loader (Phase B.12).
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadChronicleContext } from '../src/core/context/chronicle-context.ts';
import type { BrainEngine } from '../src/core/engine.ts';

let engine: PGLiteEngine;
const SARAH = 'people/sarah-chen';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  // An entity with a public role + a diary-sourced affect.
  await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'role', value: 'advisor', source: 'meetings/a', visibility: 'world' });
  await engine.mergeOntologyFact({ entitySlug: SARAH, dimension: 'affect', value: 'anxious', source: 'life/diary/2026-06-18', status: 'active', visibility: 'world' });
});
afterAll(async () => { await engine.disconnect(); });

describe('loadChronicleContext', () => {
  test('bundles recent timeline + resolved ontology for named entities', async () => {
    const ctx = await loadChronicleContext(engine, { days: 30, entities: [SARAH], remote: false });
    expect(ctx.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Array.isArray(ctx.recent_timeline)).toBe(true);
    expect(ctx.ontologies[SARAH].map((v) => v.dimension).sort()).toEqual(['affect', 'role']);
  });

  test('redacts diary-sourced ontology for remote callers', async () => {
    const ctx = await loadChronicleContext(engine, { entities: [SARAH], remote: true });
    const dims = (ctx.ontologies[SARAH] ?? []).map((v) => v.dimension);
    expect(dims).toContain('role');
    expect(dims).not.toContain('affect'); // diary-sourced → redacted remotely
  });

  test('forwards the separate provenance grant and proactive eligibility to the timeline reader', async () => {
    let timelineOpts: Record<string, unknown> | undefined;
    const stub = {
      getSince: async (_since: string, opts: Record<string, unknown>) => {
        timelineOpts = opts;
        return [];
      },
      getOntology: async () => [],
    } as unknown as BrainEngine;
    await loadChronicleContext(stub, {
      sourceId: 'owner-source',
      sourceIds: ['owner-source'],
      provenanceSourceIds: ['owner-source', 'pointer-source'],
      enforceCallerPageAccess: true,
      eligibility: { suppressFlagged: true },
      remote: true,
    });
    expect(timelineOpts).toMatchObject({
      sourceId: 'owner-source',
      sourceIds: ['owner-source'],
      provenanceSourceIds: ['owner-source', 'pointer-source'],
      enforceCallerPageAccess: true,
      eligibility: { suppressFlagged: true },
    });
  });

  test('forwards unrestricted provenance when the owner target is narrowed', async () => {
    let timelineOpts: Record<string, unknown> | undefined;
    const stub = {
      getSince: async (_since: string, opts: Record<string, unknown>) => {
        timelineOpts = opts;
        return [];
      },
      getOntology: async () => [],
    } as unknown as BrainEngine;
    await loadChronicleContext(stub, {
      sourceId: 'owner-source',
      provenanceUnscoped: true,
      enforceCallerPageAccess: false,
      remote: false,
    });
    expect(timelineOpts).toMatchObject({
      sourceId: 'owner-source',
      provenanceUnscoped: true,
      enforceCallerPageAccess: false,
    });
  });
});
