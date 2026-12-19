import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';

const context = {
  attribution: { requestId: null, principal: { kind: 'application', id: 'add-event-demo' } },
  trust: { tier: 'agent_written' as const, origin: null },
  managed: false,
};

const engine = new PGLiteEngine();
await engine.connect({});
try {
  await engine.initSchema();
  await engine.putPage('notes/demo-source', { type: 'note', title: 'Source', compiled_truth: 'Demo source page.' });
  await engine.putPage('people/demo-target', { type: 'person', title: 'Target', compiled_truth: 'Demo target page.' });
  const [source] = await engine.executeRaw<{ id: number }>(
    "SELECT id::int AS id FROM pages WHERE source_id='default' AND slug='notes/demo-source'");
  const params = {
    page_slug: 'people/demo-target', date: '2026-04-15', summary: 'Demo event', source_page_id: Number(source!.id),
  };
  const insert = await engine.addEventEntry(params, context);
  const repeat = await engine.addEventEntry(params, context);
  const hold = await engine.addEventEntry({ ...params, source_page_id: 2_000_000_000 }, context);
  const rows = await engine.getTimeline('people/demo-target', { sourceId: 'default' });
  const postgres = new PostgresEngine();
  const disabled = await postgres.addEventEntry(params, context);
  console.log(JSON.stringify({ insert, repeat, hold, timeline_ids: rows.map(row => row.id), postgres: disabled }, null, 2));
} finally {
  await engine.disconnect();
}
