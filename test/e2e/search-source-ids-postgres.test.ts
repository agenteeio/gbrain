import { test, expect } from 'bun:test';
import { registerPostgresTests } from '../helpers/test-backends.ts';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { createManagedFixtureSource, withManagedFixtureWrite } from '../helpers/managed-e2e-fixture-write.ts';

await registerPostgresTests(() => import('../search/search-source-ids.test.ts'));

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl) {
  test('CLI and authenticated HTTP search keep explicit-only archive out of implicit scopes', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-search-explicit-only-'));
    const archivePath = join(home, 'archive');
    const neutralPath = join(home, 'neutral');
    mkdirSync(archivePath);
    mkdirSync(neutralPath);
    const isolated = await isolatedPersistencePostgres(databaseUrl);
    const engine: BrainEngine = isolated.engine;
    let server: ChildProcess | undefined;
    let provider: ReturnType<typeof Bun.serve> | undefined;
    let env: Record<string, string> | undefined;
    let embeddingCalls = 0;
    const tokens = {
      both: `gbrain_${randomBytes(32).toString('hex')}`,
      default: `gbrain_${randomBytes(32).toString('hex')}`,
      legacy: `gbrain_${randomBytes(32).toString('hex')}`,
      archive: `gbrain_${randomBytes(32).toString('hex')}`,
    };
    const config = { engine: 'postgres', database_url: isolated.databaseUrl, embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536 };
    const sourceRows = (rows: Array<{ source_id?: string; slug: string }>) => rows.map(row => `${row.source_id ?? 'default'}:${row.slug}`).sort();
    const stopServer = async (child: ChildProcess) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.kill('SIGTERM');
      });
    };
    const runCli = async (args: string[], cwd = neutralPath, envOverrides: Record<string, string | undefined> = {}): Promise<string> => {
      const childEnv = { ...env! };
      for (const [key, value] of Object.entries(envOverrides)) {
        if (value === undefined) delete childEnv[key];
        else childEnv[key] = value;
      }
      const child = Bun.spawn(['bun', '--no-env-file', 'run', join(process.cwd(), 'src/cli.ts'), ...args], {
        cwd, env: childEnv, stdout: 'pipe', stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect(exitCode, `CLI ${args[0]} failed: ${stderr.slice(-1200)}`).toBe(0);
      return stdout;
    };
    const withHttp = async <T>(token: string, port: number, run: (client: Client) => Promise<T>): Promise<T> => {
      const client = new Client({ name: 'search-source-scope-fixture', version: '1' });
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      try {
        await client.connect(transport);
        return await run(client);
      } finally {
        await client.close();
        await transport.close();
      }
    };
    const rowsFor = async (client: Client, tool: 'search' | 'query' = 'search', args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name: tool, arguments: {
        query: 'marigoldledger', fields: 'full', limit: 20,
        ...(tool === 'search' ? { match: 'keyword' } : { autocut: false }), ...args,
      } });
      const validated = CallToolResultSchema.parse(result);
      const text = validated.content.find(item => item.type === 'text')?.text ?? '[]';
      return { result: validated, rows: validated.isError ? [] : JSON.parse(text) as Array<{ source_id: string; slug: string }> };
    };

    try {
      provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
        if (request.method === 'GET') return Response.json({ data: [{ id: 'text-embedding-3-small' }] });
        embeddingCalls++;
        const body = await request.json() as { input: string | string[] };
        const input = Array.isArray(body.input) ? body.input : [body.input];
        return Response.json({ object: 'list', model: 'text-embedding-3-small', data: input.map((_, index) => {
          const embedding = Array(1536).fill(0); embedding[0] = 1;
          return { object: 'embedding', index, embedding };
        }), usage: { prompt_tokens: input.length, total_tokens: input.length } });
      } });
      env = keylessBrainEnv(process.env, home, {
        DATABASE_URL: isolated.databaseUrl, GBRAIN_DATABASE_URL: isolated.databaseUrl, GBRAIN_ENGINE: 'postgres',
        GBRAIN_SOURCE: undefined, GBRAIN_SCHEMA_PACK: 'gbrain-base-v2', GBRAIN_SWEEP: '0',
        GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_NO_RETRY_CONNECT: '1', GBRAIN_NO_SNAPSHOT: '1', TMPDIR: home,
        OPENAI_API_KEY: 'synthetic-fixture', OPENAI_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
      });
      configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env });
      mkdirSync(join(home, '.gbrain'));
      writeFileSync(join(home, '.gbrain/config.json'), JSON.stringify(config));

      await engine.executeRaw(`UPDATE sources SET config = '{}'::jsonb, archived = false WHERE id = 'default'`);
      await createManagedFixtureSource(engine, 'archive', { federated: true });
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'archive'`, [archivePath]);
      const fixtureWrite = async (sourceId: string, slug: string, marker: string) => {
        const body = `---\ntitle: ${sourceId} ${slug}\ntype: note\nvisibility: world\n---\n\nmarigoldledger ${marker}.`;
        await importFromContent(engine, slug, body, {
          sourceId, noEmbed: false,
          prepare: async prepared => {
            await withManagedFixtureWrite(engine, [sourceId], tx => prepared.apply(tx));
            return prepared.result;
          },
        });
      };
      for (let index = 1; index <= 3; index++) {
        const slug = `notes/item-${index}`;
        await fixtureWrite('default', slug, `memory-marker-${index}`);
        await fixtureWrite('archive', slug, `archive-marker-${index}`);
      }
      const tokenRows = [
        ['p2-both', tokens.both, { source_id: ['default', 'archive'], takes_holders: ['world'] }],
        ['p2-default', tokens.default, { source_id: 'default', takes_holders: ['world'] }],
        ['p2-legacy', tokens.legacy, { takes_holders: ['world'] }],
        ['p2-archive', tokens.archive, { source_id: ['archive'], takes_holders: ['world'] }],
      ] as const;
      for (const [name, token, permissions] of tokenRows) {
        await engine.executeRaw(`INSERT INTO access_tokens (id, name, token_hash, scopes, permissions)
          VALUES (gen_random_uuid(), $1, $2, ARRAY['read']::text[], $3::text::jsonb)`, [
          name, createHash('sha256').update(token).digest('hex'), JSON.stringify(permissions),
        ]);
      }
      await engine.disconnect();
      await runCli(['sources', 'default', 'default']);

      const portServer = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') });
      const port = portServer.port;
      if (port === undefined) {
        portServer.stop(true);
        throw new Error('Bun did not allocate a port for the HTTP fixture');
      }
      portServer.stop(true);
      const base = `http://127.0.0.1:${port}`;
      server = spawn('bun', ['--no-env-file', 'run', 'src/cli.ts', 'serve', '--http', '--surface', 'full',
        '--bind', '127.0.0.1', '--port', String(port), '--public-url', base, '--suppress-bootstrap-token'],
      { cwd: process.cwd(), env, stdio: ['ignore', 'ignore', 'pipe'] });
      let ready = false;
      for (let index = 0; index < 120; index++) {
        try { ready = (await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) })).ok; } catch { /* wait for ready */ }
        if (ready || server.exitCode !== null) break;
        await Bun.sleep(250);
      }
      expect(ready, 'HTTP MCP fixture did not become ready').toBe(true);

      await withHttp(tokens.both, port, async client => {
        expect(sourceRows((await rowsFor(client)).rows)).toHaveLength(6);
        const legacyUnfederate = JSON.parse(await runCli(['sources', 'unfederate', 'archive', '--json']));
        expect(legacyUnfederate).toMatchObject({ federated: false, explicit_search_only: false });
        expect(sourceRows((await rowsFor(client)).rows)).toHaveLength(6);
        const explicitOnly = JSON.parse(await runCli(['sources', 'unfederate', 'archive', 'explicit-only', '--json']));
        expect(explicitOnly).toMatchObject({ id: 'archive', federated: false, explicit_search_only: true });

        const implicitSearch = await rowsFor(client);
        expect(sourceRows(implicitSearch.rows)).toEqual([
          'default:notes/item-1', 'default:notes/item-2', 'default:notes/item-3',
        ]);
        expect(JSON.stringify(implicitSearch.result)).not.toContain('archive-marker');
        expect(sourceRows((await rowsFor(client, 'query')).rows)).toEqual(sourceRows(implicitSearch.rows));
        expect(sourceRows((await rowsFor(client, 'search', { source_id: 'archive' })).rows)).toEqual([
          'archive:notes/item-1', 'archive:notes/item-2', 'archive:notes/item-3',
        ]);
        expect(sourceRows((await rowsFor(client, 'search', { source_ids: ['archive'] })).rows)).toHaveLength(3);
        expect(sourceRows((await rowsFor(client, 'search', { source_id: '__all__' })).rows)).toHaveLength(6);
        expect(sourceRows((await rowsFor(client, 'search', { source_ids: [] })).rows)).toHaveLength(3);
      });

      const neutralRows = JSON.parse(await runCli(['search', 'marigoldledger', '--match', 'keyword', '--limit', '20', '--json']));
      expect(sourceRows(neutralRows)).toEqual(['default:notes/item-1', 'default:notes/item-2', 'default:notes/item-3']);
      const archiveCwdRows = JSON.parse(await runCli(['search', 'marigoldledger', '--match', 'keyword', '--limit', '20', '--json'], archivePath));
      expect(sourceRows(archiveCwdRows)).toEqual(sourceRows(neutralRows));
      const namedArchiveRows = JSON.parse(await runCli(['search', 'marigoldledger', '--match', 'keyword', '--source', 'archive', '--limit', '20', '--json']));
      expect(sourceRows(namedArchiveRows)).toEqual(['archive:notes/item-1', 'archive:notes/item-2', 'archive:notes/item-3']);

      const allSourceRows = [
        'archive:notes/item-1', 'archive:notes/item-2', 'archive:notes/item-3',
        'default:notes/item-1', 'default:notes/item-2', 'default:notes/item-3',
      ];
      for (const op of ['search', 'query'] as const) {
        const args = op === 'search'
          ? ['search', 'marigoldledger', '--match', 'keyword', '--limit', '20', '--json']
          : ['query', 'marigoldledger', '--autocut=false', '--limit', '20', '--json'];
        const byFlag = JSON.parse(await runCli([...args, '--source', '__all__'])) as Array<{ source_id?: string; slug: string }>;
        expect(sourceRows(byFlag), `${op} --source __all__ returns both rows for all three duplicate slugs`).toEqual(allSourceRows);
        const byEnvironment = JSON.parse(await runCli(args, neutralPath, { GBRAIN_SOURCE: '__all__' })) as Array<{ source_id?: string; slug: string }>;
        expect(sourceRows(byEnvironment), `${op} with GBRAIN_SOURCE=__all__ returns both rows for all three duplicate slugs`).toEqual(allSourceRows);
      }

      await withHttp(tokens.default, port, async client => {
        expect(sourceRows((await rowsFor(client)).rows)).toHaveLength(3);
        expect(sourceRows((await rowsFor(client, 'search', { source_id: '__all__' })).rows)).toHaveLength(3);
        const refusal = await rowsFor(client, 'search', { source_id: 'archive' });
        expect(refusal.result.isError).toBe(true);
        expect(JSON.stringify(refusal.result)).toContain('permission_denied');
        expect(JSON.stringify(refusal.result)).not.toContain('archive-marker');
      });
      await withHttp(tokens.legacy, port, async client => {
        expect(sourceRows((await rowsFor(client)).rows)).toHaveLength(3);
        expect(sourceRows((await rowsFor(client, 'search', { source_id: '__all__' })).rows)).toHaveLength(3);
      });
      await withHttp(tokens.archive, port, async client => {
        expect((await rowsFor(client)).rows).toEqual([]);
        expect((await rowsFor(client, 'search', { source_ids: [] })).rows).toEqual([]);
        expect(sourceRows((await rowsFor(client, 'search', { source_id: 'archive' })).rows)).toHaveLength(3);
      });

      await engine.connect(config as never);
      await importFromContent(engine, 'notes/item-1', `---\ntitle: archive private page\ntype: note\nvisibility: private\n---\n\nmarigoldledger restricted-archive-marker.`, {
        sourceId: 'archive', noEmbed: false,
        prepare: async prepared => {
          await withManagedFixtureWrite(engine, ['archive'], tx => prepared.apply(tx));
          return prepared.result;
        },
      });
      await engine.disconnect();
      await withHttp(tokens.both, port, async client => {
        for (const tool of ['search', 'query'] as const) {
          const result = await rowsFor(client, tool, { source_id: 'archive' });
          expect(sourceRows(result.rows)).toEqual(['archive:notes/item-2', 'archive:notes/item-3']);
          expect(JSON.stringify(result.result)).not.toContain('restricted-archive-marker');
          expect(JSON.stringify(result.result)).not.toContain('archive private page');
        }
      });
      expect(embeddingCalls).toBeGreaterThan(0);
    } finally {
      if (server) await stopServer(server);
      await engine.disconnect().catch(() => {});
      await isolated.close();
      provider?.stop(true);
      resetGateway();
      rmSync(home, { recursive: true, force: true });
    }
  }, 180_000);
}
