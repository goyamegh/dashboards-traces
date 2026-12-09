/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Test case from a trace stored in a REAL OpenSearch cluster (the Data Prepper
 * `otel-v1-apm-span-*` schema: `span.attributes.<name with '.' → '@'>`),
 * read through a REAL server process (server/dist) on FILE storage whose
 * observability source is that cluster, and created with the REAL CLI bundle.
 *
 * Strictly opt-in — see tests/helpers/rawOpenSearchCluster.ts: it runs against
 * `TEST_OPENSEARCH_ENDPOINT` (or the CI job's disposable container) and skips
 * otherwise; it never guesses localhost:9200. Everything it writes goes to a
 * uniquely-named `ahtest-*` throwaway index that is dropped afterwards.
 */

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, request as httpRequest, type Server } from 'http';
import { tmpdir } from 'os';
import * as path from 'path';
import type { Client } from '@opensearch-project/opensearch';
import {
  createRawOpenSearchClient,
  RawOpenSearchTestData,
  rawClusterReachable,
  rawOpenSearchOptInHint,
  resolveRawOpenSearchEndpoint,
} from '../../helpers/rawOpenSearchCluster';
import { withCliCoverage } from '../../helpers/cliCoverage';
import { INDEX_MAPPINGS } from '@/server/constants/indexMappings';
import { STORAGE_CONFIG } from '@/server/config';

// The adapter reads its index name from STORAGE_INDEXES at call time; point it
// at whichever throwaway index the storage-adapter test is exercising.
let adapterTestCasesIndex = '';
jest.mock('@/server/middleware/dataSourceConfig', () => {
  const actual = jest.requireActual('@/server/middleware/dataSourceConfig');
  return {
    ...actual,
    get STORAGE_INDEXES() { return { ...actual.STORAGE_INDEXES, testCases: adapterTestCasesIndex }; },
  };
});
jest.mock('@/server/services/migrationLock', () => ({
  assertNotMigrating: jest.fn(),
  MigrationInProgressError: class MigrationInProgressError extends Error {},
}));
import { OpenSearchStorageModule } from '@/server/adapters/opensearch/StorageModule';

const ENDPOINT = resolveRawOpenSearchEndpoint();
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SERVER_BUNDLE = path.join(REPO_ROOT, 'server', 'dist', 'index.js');
const CLI_BUNDLE = path.join(REPO_ROOT, 'cli', 'dist', 'index.js');
const TEST_TIMEOUT = 180_000;

const TRACE_ID = '7d3f9c1e2b4a4f6d8e9f0a1b2c3d4e5f';
const SYSTEM = 'You are a help-center assistant. Answer only from the knowledge base.';

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve((server.address() as { port: number }).port); });
  });
}
function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
}
function httpJson<T = any>(method: string, url: string, body?: unknown, timeoutMs = 15_000): Promise<{ status: number; body: T }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, agent: false, timeout: timeoutMs,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let parsed: any; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = text; }
        resolve({ status: res.statusCode || 0, body: parsed });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if ((await httpJson('GET', `${baseUrl}/health`, undefined, 3000)).status === 200) return; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`server at ${baseUrl} not healthy in ${timeoutMs}ms`);
}
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'USER', 'TMPDIR']) if (process.env[k]) env[k] = process.env[k]!;
  return Object.assign(env, {
    AH_HEADLESS: '1', AGENT_HEALTH_STORAGE: 'file', BENCHMARK_RUN_RECOVERY_DISABLED: '1', EVALUATION_RUN_RECOVERY_DISABLED: '1',
    AH_SUPPRESS_EXPERIMENTAL: '1', AH_QUIET_DEPRECATIONS: '1', NO_COLOR: '1', NODE_ENV: 'test',
  }, extra);
}
function ensureBuilt(): void {
  for (const [bundle, script] of [[SERVER_BUNDLE, 'build:server'], [CLI_BUNDLE, 'build:cli']] as const) {
    if (existsSync(bundle)) continue;
    const b = spawnSync('npm', ['run', script], { cwd: REPO_ROOT, encoding: 'utf-8' });
    if (b.status !== 0) throw new Error(`${script} failed: ${b.stderr}`);
  }
}
interface Spawned { child: ChildProcess; log: () => string }
function spawnServer(project: string, port: number, env: Record<string, string>): Spawned {
  let log = '';
  const child = spawn(process.execPath, [SERVER_BUNDLE], { cwd: project, env: cleanEnv({ AH_PORT: String(port), PORT: String(port), ...env }), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', c => { log += c; });
  child.stderr!.on('data', c => { log += c; });
  return { child, log: () => log };
}
async function stopServer(s: Spawned | undefined): Promise<void> {
  if (!s?.child.pid) return;
  try { s.child.kill('SIGTERM'); } catch { /* gone */ }
  const start = Date.now();
  while (Date.now() - start < 8000) {
    try { process.kill(s.child.pid, 0); } catch { return; }
    await new Promise(r => setTimeout(r, 100));
  }
  try { s.child.kill('SIGKILL'); } catch { /* noop */ }
}
function runCli(args: string[], cwd: string, port: number): { status: number | null; output: string } {
  const res = spawnSync(process.execPath, [CLI_BUNDLE, ...args], { cwd, env: withCliCoverage(cleanEnv({ AH_PORT: String(port) })), encoding: 'utf-8', timeout: 60_000 });
  return { status: res.status, output: (res.stdout ?? '') + (res.stderr ?? '') };
}

/** One Data Prepper span doc: top-level fields + flattened `span.attributes.*` with '@' for dots. */
function apmSpanDoc(spanId: string, name: string, startMs: number, durationMs: number, attrs: Record<string, string>, parentSpanId = ''): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    traceId: TRACE_ID, spanId, parentSpanId, name, kind: 'SPAN_KIND_INTERNAL', serviceName: 'help-center-agent',
    startTime: new Date(startMs).toISOString(), endTime: new Date(startMs + durationMs).toISOString(),
    durationInNanos: durationMs * 1_000_000, 'status.code': 1,
    'resource.attributes.service@name': 'help-center-agent',
  };
  for (const [k, v] of Object.entries(attrs)) doc[`span.attributes.${k.replace(/\./g, '@')}`] = v;
  return doc;
}

if (!ENDPOINT) {
  // eslint-disable-next-line no-console
  console.warn(rawOpenSearchOptInHint('test case from an OpenSearch-stored trace'));
}

(ENDPOINT ? describe : describe.skip)('test case from a trace in a REAL OpenSearch cluster, via a real file-storage server + the real CLI', () => {
  let client: Client;
  let data: RawOpenSearchTestData;
  let index: string;
  let project: string;
  let port: number;
  let baseUrl: string;
  let server: Spawned | undefined;
  let available = false;

  beforeAll(async () => {
    client = createRawOpenSearchClient(ENDPOINT!);
    available = await rawClusterReachable(client);
    if (!available) {
      // eslint-disable-next-line no-console
      console.warn(`[skip] OpenSearch not reachable at ${ENDPOINT} — skipping`);
      return;
    }
    ensureBuilt();
    data = new RawOpenSearchTestData(client);
    // Data Prepper template: keyword leaves under span.attributes.*; a term query on traceId needs keyword too.
    index = await data.createThrowawayIndex('otel-v1-apm-span-from-trace', {
      mappings: {
        dynamic_templates: [
          { span_attributes_map: { path_match: 'span.attributes.*', mapping: { type: 'keyword', ignore_above: 32766 } } },
          { resource_attributes_map: { path_match: 'resource.attributes.*', mapping: { type: 'keyword' } } },
        ],
        properties: {
          traceId: { type: 'keyword' }, spanId: { type: 'keyword' }, parentSpanId: { type: 'keyword' },
          serviceName: { type: 'keyword' }, name: { type: 'text', fields: { keyword: { type: 'keyword' } } },
          startTime: { type: 'date' }, endTime: { type: 'date' }, durationInNanos: { type: 'long' }, kind: { type: 'keyword' },
        },
      },
    });
    const t0 = Date.now() - 30 * 60 * 1000;
    const docs = [
      apmSpanDoc('a1b2c3d4e5f60001', 'POST /invoke', t0, 5000, { 'http.request.method': 'POST' }),
      apmSpanDoc('a1b2c3d4e5f60002', 'chat demo-model', t0 + 100, 900, {
        'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'demo-model', 'gen_ai.system_instructions': SYSTEM,
        'gen_ai.input.messages': JSON.stringify([
          { role: 'system', parts: [{ type: 'text', content: SYSTEM }] },
          { role: 'user', parts: [{ type: 'text', content: 'Do you ship to Canada?' }] },
        ]),
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'Yes, 5–8 business days.' }] }]),
      }, 'a1b2c3d4e5f60001'),
      apmSpanDoc('a1b2c3d4e5f60003', 'execute_tool search_docs', t0 + 1100, 300, { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'search_docs', 'gen_ai.tool.call.result': 'Doc 9: Shipping zones …' }, 'a1b2c3d4e5f60001'),
    ];
    const body: unknown[] = [];
    docs.forEach((d, i) => { body.push({ index: { _index: index, _id: `span-${i}` } }, d); data.trackDoc(index, `span-${i}`); });
    await client.bulk({ refresh: true, body });

    project = mkdtempSync(path.join(tmpdir(), 'ah-from-trace-os-'));
    writeFileSync(path.join(project, '.env'), '');
    const reservation = createServer();
    port = await listen(reservation);
    await closeServer(reservation);
    baseUrl = `http://127.0.0.1:${port}`;
    // File STORAGE, OpenSearch OBSERVABILITY: only the trace read goes to the cluster, scoped to the throwaway index.
    server = spawnServer(project, port, { OPENSEARCH_LOGS_ENDPOINT: ENDPOINT!, OPENSEARCH_LOGS_TRACES_INDEX: index });
    try { await waitForHealth(baseUrl, 60_000); } catch (e) { throw new Error(`${(e as Error).message}\n${server.log()}`); }
    const health = await httpJson('GET', `${baseUrl}/api/storage/health`);
    expect(health.body?.backend).toBe('file');
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await stopServer(server);
    if (project) rmSync(project, { recursive: true, force: true });
    if (data) await data.cleanup();
    await client?.close().catch(() => {});
  }, TEST_TIMEOUT);

  it('the server reads the trace from the cluster, the CLI stores the case, and the reverse lookup finds it', async () => {
    if (!available) return;
    const traces = await httpJson('POST', `${baseUrl}/api/traces`, { traceId: TRACE_ID });
    expect(traces.status).toBe(200);
    expect(traces.body.backend).toBe('opensearch');
    expect(traces.body.spans).toHaveLength(3);
    // '@' → '.' normalisation is what the extractor depends on.
    const chat = (traces.body.spans as any[]).find(s => s.spanId === 'a1b2c3d4e5f60002');
    expect(chat.attributes['gen_ai.input.messages']).toContain('Do you ship to Canada?');

    const cli = runCli(['test-case', 'from-trace', TRACE_ID, '--expect', 'Confirms shipping to Canada and gives the delivery window'], project, port);
    expect(cli.status).toBe(0);
    expect(cli.output).toContain('Prompt: Do you ship to Canada?');
    const tcId = /\((tc-[A-Za-z0-9-]+)\)/.exec(cli.output)![1];

    const stored = await httpJson('GET', `${baseUrl}/api/storage/test-cases/${tcId}`);
    expect(stored.body).toMatchObject({
      initialPrompt: 'Do you ship to Canada?',
      labels: ['source:trace'],
      sourceTraceId: TRACE_ID,
      sourceSpanId: 'a1b2c3d4e5f60002',
      expectedOutcomes: ['Confirms shipping to Canada and gives the delivery window'],
    });
    expect(stored.body.initialPrompt).not.toContain('help-center assistant');

    const reverse = await httpJson('GET', `${baseUrl}/api/storage/test-cases?sourceTraceId=${TRACE_ID}`);
    expect(reverse.body.total).toBe(1);
    expect(reverse.body.testCases[0].id).toBe(tcId);
  }, TEST_TIMEOUT);

  it('OpenSearch storage adapter: the reverse lookup is exact on the mapped keyword field AND on a dynamically-mapped index (text + .keyword)', async () => {
    if (!available) return;
    const mod = new OpenSearchStorageModule(client, { get: jest.fn(), put: jest.fn(), list: jest.fn() } as any);
    const docs = [
      { id: 'tc-a', name: 'from trace 7d3f9c1e', version: 1, sourceTraceId: TRACE_ID, createdAt: '2026-06-01T00:00:00Z' },
      { id: 'tc-a', name: 'from trace 7d3f9c1e (edited)', version: 2, sourceTraceId: TRACE_ID, createdAt: '2026-06-02T00:00:00Z' },
      { id: 'tc-b', name: 'other trace', version: 1, sourceTraceId: 'ffffffffffffffffffffffffffffffff', createdAt: '2026-06-01T00:00:00Z' },
      { id: 'tc-c', name: 'hand-written', version: 1, createdAt: '2026-06-01T00:00:00Z' },
      // An X-Ray-style id with hyphens — tokenised by a `text` mapping, so only an exact keyword clause can match it.
      { id: 'tc-d', name: 'xray trace', version: 1, sourceTraceId: '1-5759e988-bd862e3fe1be46a994272793', createdAt: '2026-06-01T00:00:00Z' },
    ];
    const seed = async (index: string) => {
      const body: unknown[] = [];
      docs.forEach(d => { body.push({ index: { _index: index, _id: `${d.id}-v${d.version}` } }, d); data.trackDoc(index, `${d.id}-v${d.version}`); });
      await client.bulk({ refresh: true, body });
    };
    const mapped = await data.createThrowawayIndex('evals-test-cases-mapped', INDEX_MAPPINGS[STORAGE_CONFIG.indexes.testCases] as any);
    const dynamic = await data.createThrowawayIndex('evals-test-cases-dynamic', { mappings: { properties: { id: { type: 'keyword' }, version: { type: 'integer' } } } });
    await seed(mapped);
    await seed(dynamic);

    for (const index of [mapped, dynamic]) {
      adapterTestCasesIndex = index;
      const found = await mod.testCases.search({ sourceTraceId: TRACE_ID });
      expect(found.total).toBe(1);
      expect(found.items[0]).toMatchObject({ id: 'tc-a', name: 'from trace 7d3f9c1e (edited)' });
      const xray = await mod.testCases.search({ sourceTraceId: '1-5759e988-bd862e3fe1be46a994272793' });
      expect(xray.items.map(i => i.id)).toEqual(['tc-d']);
      // A partial token of the hyphenated id must NOT match (that is what a plain `match` on text would do).
      expect((await mod.testCases.search({ sourceTraceId: 'bd862e3fe1be46a994272793' })).items).toEqual([]);
      expect((await mod.testCases.search({ sourceTraceId: 'nope' })).items).toEqual([]);
    }
  }, TEST_TIMEOUT);
});
