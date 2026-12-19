import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { cliSocketIdentity } from '../src/core/cli-socket/identity.ts';
import { executeCliSocketRequest } from '../src/core/cli-socket/execute.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { _uninstallOutputCaptureForTests, installOutputCapture } from '../src/core/cli-socket/output-capture.ts';
import { withEnv } from './helpers/with-env.ts';

/** Models a role that can resolve a source id but cannot read sources.config. */
function engineWithoutSourceConfigReads() {
  const configReadFailures: string[] = [];
  const resolvedIds: unknown[] = [];
  const pageReadScopes: Array<Record<string, unknown> | undefined> = [];
  const engine = {
    kind: 'postgres',
    getConfig: async () => null,
    getAllConfig: async () => ({}),
    executeRaw: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM sources') && sql.includes('config')) {
        configReadFailures.push(sql);
        throw new Error('permission denied for column config');
      }
      if (sql.includes('FROM sources') && sql.includes('WHERE id = $1')) {
        resolvedIds.push(params?.[0]);
        return [{ id: params?.[0] }];
      }
      return [];
    },
    readPageSnapshot: async (_slug: string, opts?: Record<string, unknown>) => {
      pageReadScopes.push(opts);
      return null;
    },
    getPage: async () => null,
  } as unknown as BrainEngine;
  return { engine, configReadFailures, resolvedIds, pageReadScopes };
}

function expectProvenanceConfigReadsDenied(queries: string[]): void {
  expect(queries).toHaveLength(3);
  expect(queries.some(sql => sql.includes('archived = false'))).toBe(true);
  expect(queries.some(sql => sql.includes('SELECT id, config FROM sources ORDER BY id'))).toBe(true);
}

const getPage = operationsByName.get_page;

afterEach(() => _uninstallOutputCaptureForTests());

describe('CLI source provenance lookup failure', () => {
  test('cold CLI preserves GBRAIN_SOURCE when provenance config reads fail', async () => {
    const restricted = engineWithoutSourceConfigReads();
    const ctx = await withEnv({ GBRAIN_SOURCE: 'source-b' }, () => makeContext(restricted.engine, {}, getPage));

    expect(restricted.resolvedIds).toEqual(['source-b']);
    expectProvenanceConfigReadsDenied(restricted.configReadFailures);
    expect(ctx.sourceId).toBe('source-b');
    await expect(getPage.handler(ctx, { slug: 'same-slug' })).rejects.toThrow(/not found/);
    expect(restricted.pageReadScopes).toEqual([expect.objectContaining({ sourceId: 'source-b' })]);
  });

  test('socket CLI preserves .gbrain-source when provenance config reads fail', async () => {
    installOutputCapture();
    const cwd = mkdtempSync(join(tmpdir(), 'gbrain-source-b-'));
    writeFileSync(join(cwd, '.gbrain-source'), 'source-b\n', { mode: 0o600 });
    const restricted = engineWithoutSourceConfigReads();
    try {
      const { frame, settled } = await executeCliSocketRequest(restricted.engine, {
        v: 1,
        identity: cliSocketIdentity({ config: { engine: 'postgres' }, brainId: 'host', configDir: '/nonexistent', configFile: '/nonexistent/config.json', version: 'x', env: {} }),
        command: 'get',
        kind: 'op',
        op: 'get_page',
        params: { slug: 'same-slug' },
        routing: { cwd, source_env: null },
        cli: { quiet: false, timeout_ms: null },
      });
      await settled;

      expect(restricted.resolvedIds).toEqual(['source-b']);
      expectProvenanceConfigReadsDenied(restricted.configReadFailures);
      expect(restricted.pageReadScopes).toEqual([expect.objectContaining({ sourceId: 'source-b' })]);
      expect(frame.kind).toBe('error');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
