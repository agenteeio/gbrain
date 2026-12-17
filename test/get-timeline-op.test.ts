import { describe, expect, test } from 'bun:test';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import type { TimelineOpts, PageReadPolicy } from '../src/core/types.ts';
import { timelineProvenanceScopeOpts } from '../src/core/ops/context.ts';

const getTimeline = operationsByName['get_timeline'];

function makeCtx(): OperationContext {
  const calls: Array<{ slug: string; opts?: TimelineOpts & PageReadPolicy }> = [];
  const engine = {
    getTimeline: async (slug: string, opts?: TimelineOpts & PageReadPolicy) => {
      calls.push({ slug, opts });
      return [];
    },
    // Remote callers resolve the private-pages config (no opt-out here).
    getConfig: async () => null,
    executeRaw: async (sql: string) => sql.includes('FROM sources WHERE id = $1') ? [{ ok: 1 }] : [],
  };

  return {
    engine,
    config: {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    dryRun: false,
    remote: true,
    sourceId: 'default',
    auth: {
      token: 'test',
      clientId: 'client',
      scopes: ['read'],
      sourceId: 'default',
      allowedSources: ['alpha', 'beta'],
    },
    __calls: calls,
  } as unknown as OperationContext & { __calls: Array<{ slug: string; opts?: TimelineOpts & PageReadPolicy }> };
}

describe('get_timeline op', () => {
  test('declares date-window and limit params', () => {
    expect(getTimeline.params.after.type).toBe('string');
    expect(getTimeline.params.before.type).toBe('string');
    expect(getTimeline.params.since.type).toBe('string');
    expect(getTimeline.params.until.type).toBe('string');
    expect(getTimeline.params.limit.type).toBe('number');
  });

  test('threads after/before/limit with federated source scope', async () => {
    const ctx = makeCtx();
    await getTimeline.handler(ctx, {
      slug: 'people/alice-example',
      after: '2026-01-01',
      before: '2026-03-31',
      limit: 7,
    });

    expect((ctx as typeof ctx & { __calls: Array<{ slug: string; opts?: TimelineOpts & PageReadPolicy }> }).__calls).toEqual([{
      slug: 'people/alice-example',
      opts: {
        sourceIds: ['alpha', 'beta'],
        excludePrivate: true,
        requireSafeChunks: true,
        takesHoldersAllowList: ['world'],
        after: '2026-01-01',
        before: '2026-03-31',
        limit: 7,
        provenanceSourceIds: ['alpha', 'beta'],
        enforceCallerPageAccess: true,
        eligibility: {},
      },
    }]);
  });

  test('accepts since/until as aliases for after/before', async () => {
    const ctx = makeCtx();
    await getTimeline.handler(ctx, {
      slug: 'people/alice-example',
      since: '2026-04-01',
      until: '2026-04-30',
    });

    expect((ctx as typeof ctx & { __calls: Array<{ slug: string; opts?: TimelineOpts & PageReadPolicy }> }).__calls[0]?.opts).toMatchObject({
      sourceIds: ['alpha', 'beta'],
      excludePrivate: true,
      requireSafeChunks: true,
      takesHoldersAllowList: ['world'],
      after: '2026-04-01',
      before: '2026-04-30',
    });
  });

  test('keeps the narrowed owner target separate from the full admitted pointer grant', async () => {
    const ctx = makeCtx();
    await getTimeline.handler(ctx, { slug: 'people/alice-example', source_id: 'alpha' });
    const opts = (ctx as typeof ctx & { __calls: Array<{ slug: string; opts?: TimelineOpts & PageReadPolicy }> }).__calls[0]?.opts;
    expect(opts).toMatchObject({
      sourceId: 'alpha',
      provenanceSourceIds: ['alpha', 'beta'],
      enforceCallerPageAccess: true,
    });
  });

  test('explicit local owner selection keeps the independently resolved pointer grant', async () => {
    const ctx = makeCtx();
    ctx.remote = false;
    ctx.sourceId = 'default';
    ctx.auth = undefined;
    ctx.localFederatedSourceIds = undefined;
    ctx.localTimelineProvenanceSourceIds = ['default', 'alpha', 'beta'];
    await getTimeline.handler(ctx, { slug: 'people/alice-example', source_id: 'beta' });
    const opts = (ctx as typeof ctx & { __calls: Array<{ slug: string; opts?: TimelineOpts & PageReadPolicy }> }).__calls[0]?.opts;
    expect(opts).toMatchObject({
      sourceId: 'beta',
      provenanceSourceIds: ['default', 'alpha', 'beta'],
      enforceCallerPageAccess: false,
    });
  });

  test('preserves trusted local all-source provenance when an owner target is named', () => {
    const ctx = makeCtx();
    ctx.remote = false;
    ctx.sourceId = '__all__';
    ctx.localFederatedSourceIds = ['alpha', 'beta'];
    ctx.auth = undefined;
    expect(timelineProvenanceScopeOpts(ctx, { sourceId: 'alpha' })).toEqual({
      provenanceUnscoped: true,
      enforceCallerPageAccess: false,
    });
  });

  test('uses an explicitly admitted remote target when no ambient scalar scope exists', () => {
    const ctx = makeCtx();
    Object.assign(ctx, { sourceId: undefined });
    ctx.auth = undefined;
    expect(timelineProvenanceScopeOpts(ctx, { sourceId: 'alpha' })).toEqual({
      provenanceSourceIds: ['alpha'],
      enforceCallerPageAccess: true,
    });
  });
});
