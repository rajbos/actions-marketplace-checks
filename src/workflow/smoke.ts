import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DependentLookup } from '../collector/dependents.js';
import { runWorkflowCli } from '../collector/collector-workflow-cli.js';
import { runMirrorWorkflowCli } from '../collector/mirror-workflow-cli.js';
import { runCreationWorkflowCli } from '../collector/creation-workflow-cli.js';
import { runLocalMirrorRetries } from '../collector/local-mirror-retry.js';
import { runReportCli } from '../collector/report-cli.js';
import { runStatusSchemaCli } from '../collector/status-schema-cli.js';
import { runRequestMirrorsCli, runUpstreamRecheckCli } from '../collector/upstream-maintenance-cli.js';
import type { CollectorPipelineDependencies } from '../collector/collector-pipeline.js';

function expectCode(actual: number, expected: number, stage: string): void {
  if (actual !== expected) throw new Error(`${stage}: expected exit ${expected}, got ${actual}`);
}

async function findRun(directory: string, prefix: string): Promise<string> {
  const matches = (await readdir(directory)).filter((name) => name.startsWith(prefix));
  if (matches.length !== 1) throw new Error(`Expected one ${prefix} directory`);
  return join(directory, matches[0]!);
}

/** All I/O is local; external integrations are replaced with fail-closed fixture dependencies. */
export async function runOfflineSmoke(directory: string): Promise<void> {
  await mkdir(directory); // Deliberately refuse to overwrite any existing directory.
  const directWork = join(directory, 'direct'), chunkWork = join(directory, 'chunked');
  await mkdir(directWork); await mkdir(chunkWork);
  const directStatus = join(directory, 'direct-fixture.json'), status = join(directory, 'status-fixture.json');
  const marketplace = join(directory, 'marketplace-fixture.json'), alerts = join(directory, 'alerts-fixture.json');
  const initial = ['a', 'b', 'c'].map((name) => ({ name: `o_${name}`, owner: 'o', mirrorFound: true }));
  await writeFile(directStatus, JSON.stringify(initial));
  await writeFile(status, JSON.stringify(initial));
  await writeFile(marketplace, '[]'); await writeFile(alerts, '[]');
  const now = () => new Date('2026-03-01T12:00:00Z');
  const deps: Omit<CollectorPipelineDependencies, 'save' | 'scanMetrics'> = {
    client: { stoppedReason: null, request: async () => ({ kind: 'error', status: 404, message: 'fixture not found', url: 'fixture' }) },
    dependents: new DependentLookup(async () => { throw new Error('Unexpected dependents request'); }, () => {}),
    scanner: { unavailable: false, async scan() { throw new Error('Unexpected scanner request'); } },
    now, report: () => {},
  };
  const runtime = async () => ({ dependencies: deps, close: async () => {} });
  const common = ['--marketplace', marketplace, '--organization', 'fixtures', '--limit', '2', '--chunks', '2'];
  expectCode(await runWorkflowCli(['collect', '--status', directStatus, '--work', directWork, '--mode', 'direct', ...common], {}, runtime), 0, 'direct collector');
  expectCode(await runWorkflowCli(['prepare', '--status', status, '--work', chunkWork, '--mode', 'chunked', ...common], {}, runtime), 0, 'collector prepare');
  const run = await findRun(chunkWork, 'collector-run-');
  const manifest = JSON.parse(await readFile(join(run, 'run.json'), 'utf8')) as { chunks: unknown[] };
  if (manifest.chunks.length !== 2) throw new Error('Expected two collector chunks');
  for (let id = 0; id < manifest.chunks.length; id++) {
    const worker = join(chunkWork, `worker-${id}`);
    expectCode(await runWorkflowCli(['export', '--run', run, '--artifact', worker], {}), 0, 'collector export');
    expectCode(await runWorkflowCli(['chunk', '--run', worker, '--chunk', String(id)], {}, runtime), 0, 'collector chunk');
    expectCode(await runWorkflowCli(['import', '--run', run, '--artifact', worker, '--chunk', String(id)], {}), 0, 'collector import');
  }
  expectCode(await runWorkflowCli(['consolidate', '--run', run, '--status', status], {}), 0, 'collector consolidation');
  expectCode(await runStatusSchemaCli(['--status', status], {}), 0, 'status schema');
  expectCode(await runReportCli(['--status', status, '--output-directory', join(directory, 'report'), '--alerts-fixture', alerts], {},
    async () => { throw new Error('Unexpected GitHub request'); }, now(), async () => { throw new Error('Unexpected blob request'); }), 0, 'report');

  const maintenance = join(directory, 'maintenance-fixture.json');
  await writeFile(maintenance, JSON.stringify([{ name: 'o_back', upstreamFound: false }, { name: 'o_unmirrored', upstreamFound: true }]));
  const lookups = async () => ({ stoppedReason: null, request: async ({ url }: { url: string }) =>
    ({ kind: 'success' as const, etag: null, data: { full_name: url.replace(/^repos\//, '') } }) });
  expectCode(await runUpstreamRecheckCli(['--status', maintenance, '--apply'], {}, lookups, now), 0, 'upstream recheck');
  expectCode(await runRequestMirrorsCli(['--status', maintenance, '--apply'], {}, lookups, now), 0, 'mirror requests');
  const requested = JSON.parse(await readFile(maintenance, 'utf8')) as Array<{ mirrorRequestedAt?: string }>;
  if (requested.some((item) => !item.mirrorRequestedAt)) throw new Error('Expected a mirror request for both actions');

  const mirrorWork = join(directory, 'mirror'); await mkdir(mirrorWork);
  const queue = join(directory, 'mirror-retry-fixture.json');
  const mirrorRuntime = async () => ({
    now, report: () => {},
    async sync() { return { kind: 'error' as const, errorType: 'mirror_not_found', message: 'fixture missing' }; },
    async create() { return { kind: 'error' as const, message: 'fixture creation failure' }; },
  });
  expectCode(await runMirrorWorkflowCli(['prepare', '--status', status, '--work', mirrorWork, '--limit', '3', '--chunks', '1'], {}, mirrorRuntime, now), 0, 'mirror prepare');
  const mirrorRun = await findRun(mirrorWork, 'mirror-run-');
  const mirrorManifest = JSON.parse(await readFile(join(mirrorRun, 'run.json'), 'utf8')) as { chunks: unknown[] };
  if (mirrorManifest.chunks.length !== 1) throw new Error('Expected a mirrored action to update');
  const chunkExitCode = await runMirrorWorkflowCli(['chunk', '--run', mirrorRun, '--chunk', '0', '--queue', queue, '--organization', 'fixtures', '--injection', 'fixture'], {}, mirrorRuntime, now);
  expectCode(chunkExitCode, 1, 'injected mirror chunk failure');
  const consolidateExitCode = await runMirrorWorkflowCli(['consolidate', '--run', mirrorRun, '--status', status], {}, mirrorRuntime, now);
  expectCode(consolidateExitCode, 1, 'injected mirror incomplete consolidation');
  const retry = await runLocalMirrorRetries(queue, 3, {
    now: () => new Date('2026-03-01T13:00:00Z'), report: () => {},
    async create() { return { kind: 'success' }; },
    async sync() { return { kind: 'success', mergeType: 'none' }; },
  });
  if (retry.succeeded !== 1 || retry.remaining !== 0) throw new Error('Mirror retry did not drain fixture queue');
  console.log('Expected injected mirror failure observed; fixture retry succeeded.');
  const creationMarketplace = join(directory, 'creation-marketplace-fixture.json');
  await writeFile(creationMarketplace, JSON.stringify([{ repoUrl: 'o/new' }]));
  const creationRuntime = async () => ({
    now, report: () => {}, stoppedReason: () => null,
    async create() { return { kind: 'success' as const }; },
  });
  expectCode(await runCreationWorkflowCli(['run', '--status', status, '--marketplace', creationMarketplace,
    '--queue', join(directory, 'creation-failures-fixture.json'), '--organization', 'fixtures', '--injection', 'fixture', '--limit', '1'],
  {}, creationRuntime, now), 0, 'mirror creation');
  const finalStatus = JSON.parse(await readFile(status, 'utf8')) as Array<{ name: string }>;
  if (!finalStatus.some((item) => item.name === 'o_new')) throw new Error('Created mirror missing from status');
  await writeFile(join(directory, 'smoke-result.json'), JSON.stringify({
    success: true, injectedMirrorFailure: { chunkExitCode, consolidateExitCode, recovered: true },
    retry, created: 'o_new',
  }, null, 2));
  console.log('Offline fixture smoke passed.');
}
