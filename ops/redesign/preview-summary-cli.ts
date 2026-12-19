/**
 * Read-only synthetic preview CLI.
 * Exact fixture command from the worktree root: `bun ops/redesign/preview-summary-cli.ts --fixture`.
 * It reads raw fixture rows through the injected SQL executor and saves the
 * six-input transcript to `./proof/cli-six-inputs.txt`.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqlPreviewReader } from './preview-summary-reader.ts';
import { runSummaryPreview, type SummaryPreviewModelOutput } from './preview-summary.ts';
import { createPreviewFixtureExecutor, type SummaryPreviewFixture } from './fixture-sql-executor.ts';

const DEFAULT_FIXTURE = fileURLToPath(new URL('../../test/fixtures/redesign-summary-preview.json', import.meta.url));
const DEFAULT_TRANSCRIPT = resolve(process.cwd(), 'proof/cli-six-inputs.txt');

export async function runPreviewFixture(
  fixturePath: string = DEFAULT_FIXTURE,
  transcriptPath: string = DEFAULT_TRANSCRIPT,
): Promise<{ mode: string; input_count: number; report: Awaited<ReturnType<typeof runSummaryPreview>> }> {
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8')) as SummaryPreviewFixture;
  if (!fixture || fixture.slugs?.length !== 6 || typeof fixture.asOf !== 'string') {
    throw new Error('invalid_six_input_summary_preview_fixture');
  }
  const database = await createPreviewFixtureExecutor(fixture);
  try {
    const report = await runSummaryPreview({
      slugs: fixture.slugs,
      asOf: fixture.asOf,
      reader: createSqlPreviewReader(database.executor),
      model: request => {
        const output = fixture.model_outputs[request.payload.slug];
        if (output === undefined) throw new Error(`missing_scripted_model_output:${request.payload.slug}`);
        return output as SummaryPreviewModelOutput;
      },
    });
    const transcript = {
      mode: 'read-only synthetic fixture preview',
      input_count: fixture.slugs.length,
      report,
    };
    await mkdir(dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, `${JSON.stringify(transcript, null, 2)}\n`, 'utf8');
    return transcript;
  } finally {
    await database.close();
  }
}

async function main(args: string[]): Promise<void> {
  if (args.length !== 1 || args[0] !== '--fixture') {
    throw new Error('usage: bun ops/redesign/preview-summary-cli.ts --fixture');
  }
  const result = await runPreviewFixture();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (import.meta.main) {
  void main(Bun.argv.slice(2)).catch(error => {
    const message = error instanceof Error ? error.message : 'summary_preview_cli_failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
