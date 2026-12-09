/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `agent-health test-case from-trace` end to end, on real processes:
 *
 *   - a REAL server (server/dist) on FILE storage + the FILE trace store, in a
 *     throwaway project dir (deleted afterwards — nothing to clean up on any
 *     shared cluster);
 *   - a trace ingested through the server's OTLP receiver (`POST /v1/traces`)
 *     the way an agent's OTel exporter delivers it: system instructions,
 *     a multi-turn `gen_ai.input.messages`, retrieved context as a tool result;
 *   - the REAL CLI bundle (cli/dist) spawned under `withCliCoverage()`.
 *
 * Covers: create → read back → reverse lookup (`?sourceTraceId=`) → benchmark
 * version bump on a second case; `--expect` required; `--emit` writes the stub
 * and stores nothing; `--emit` exclusive with `--expect`; the emitted stub run
 * through `benchmark -f` against a REST stub agent is a FAILED case (verdict
 * `failed`, not an agent/judge error) whose matcher carries the TODO.
 */

import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer, request as httpRequest, type Server } from 'http';
import { tmpdir } from 'os';
import * as path from 'path';
import { withCliCoverage } from '../../helpers/cliCoverage';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SERVER_BUNDLE = path.join(REPO_ROOT, 'server', 'dist', 'index.js');
const CLI_BUNDLE = path.join(REPO_ROOT, 'cli', 'dist', 'index.js');
const TEST_TIMEOUT = 180_000;

const TRACE_REFUND = '0af7651916cd43dd8448eb211c80319c';
const TRACE_CANCEL = '1bf7651916cd43dd8448eb211c80319d';
const TRACE_NO_INPUT = '2cf7651916cd43dd8448eb211c80319e';
const SYSTEM = 'You are a help-center assistant. Answer only from the knowledge base.';
const RETRIEVED = 'Doc 17: Refunds are processed within 5 business days.';

// ─── helpers ──────────────────────────────────────────────────────────────────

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
function httpJson<T = any>(method: string, url: string, body?: unknown, timeoutMs = 15_000): Promise<{ status: number; body: T; text: string }> {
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
        let parsed: any; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = undefined; }
        resolve({ status: res.statusCode || 0, body: parsed, text });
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
  let last = '';
  while (Date.now() - start < timeoutMs) {
    try { if ((await httpJson('GET', `${baseUrl}/health`, undefined, 3000)).status === 200) return; } catch (e: any) { last = e?.message; }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`server at ${baseUrl} not healthy in ${timeoutMs}ms (${last})`);
}
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'USER', 'TMPDIR']) if (process.env[k]) env[k] = process.env[k]!;
  return Object.assign(env, {
    AH_HEADLESS: '1', AGENT_HEALTH_STORAGE: 'file', BENCHMARK_RUN_RECOVERY_DISABLED: '1', EVALUATION_RUN_RECOVERY_DISABLED: '1',
    AH_SUPPRESS_EXPERIMENTAL: '1', AH_QUIET_DEPRECATIONS: '1', NO_COLOR: '1', NODE_ENV: 'test',
    TRACE_POLL_MAX_ATTEMPTS: '1', TRACE_POLL_INTERVAL_MS: '100',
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
function spawnServer(project: string, port: number): Spawned {
  let log = '';
  const child = spawn(process.execPath, [SERVER_BUNDLE], { cwd: project, env: cleanEnv({ AH_PORT: String(port), PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe'] });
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
/** Async CLI spawn (the REST stub agent lives in THIS process; spawnSync would starve it). */
function runCli(args: string[], cwd: string, port: number, timeoutMs: number): Promise<{ status: number | null; stdout: string; stderr: string; output: string }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI_BUNDLE, ...args], { cwd, env: withCliCoverage(cleanEnv({ AH_PORT: String(port) })) });
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ status: signal ? null : code, stdout, stderr, output: stdout + stderr }); });
  });
}

// ─── fixtures: OTLP payloads the way an exporter sends them ───────────────────

const str = (v: string) => ({ stringValue: v });
function otlpSpan(traceId: string, spanId: string, name: string, startNs: bigint, durationNs: bigint, attrs: Record<string, string>, parentSpanId?: string) {
  return {
    traceId, spanId, ...(parentSpanId ? { parentSpanId } : {}), name, kind: 1,
    startTimeUnixNano: startNs.toString(), endTimeUnixNano: (startNs + durationNs).toString(),
    attributes: Object.entries(attrs).map(([key, value]) => ({ key, value: str(value) })),
    status: { code: 1 },
  };
}
function otlpPayload(spans: object[], service = 'help-center-agent') {
  return { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: str(service) }] }, scopeSpans: [{ scope: { name: 'demo' }, spans }] }] };
}
const T0 = BigInt(Date.now() - 60 * 60 * 1000) * 1_000_000n; // one hour ago, in ns
const messages = (lastUser: string) => JSON.stringify([
  { role: 'system', parts: [{ type: 'text', content: SYSTEM }] },
  { role: 'user', parts: [{ type: 'text', content: 'Hi, I have a question about my order.' }] },
  { role: 'assistant', parts: [{ type: 'text', content: 'Sure — what would you like to know?' }] },
  { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'search_docs', arguments: { q: 'refund' } }] },
  { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c1', result: RETRIEVED }] },
  { role: 'user', parts: [{ type: 'text', content: lastUser }] },
]);
const answer = (text: string) => JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: text }] }]);

/** Root HTTP span → chat span (multi-turn input) → tool span. The prompt lives on the chat span. */
function helpCenterTrace(traceId: string, lastUser: string, finalAnswer: string) {
  const root = traceId.slice(0, 16);
  return otlpPayload([
    otlpSpan(traceId, root, 'POST /invoke', T0, 5_000_000_000n, { 'http.request.method': 'POST' }),
    otlpSpan(traceId, `${root.slice(0, 15)}a`, 'chat demo-model', T0 + 100_000_000n, 900_000_000n, {
      'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'demo-model',
      'gen_ai.system_instructions': SYSTEM, 'gen_ai.input.messages': messages(lastUser), 'gen_ai.output.messages': answer(finalAnswer),
    }, root),
    otlpSpan(traceId, `${root.slice(0, 15)}b`, 'execute_tool search_docs', T0 + 1_100_000_000n, 300_000_000n, {
      'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'search_docs', 'gen_ai.tool.call.arguments': '{"q":"refund"}', 'gen_ai.tool.call.result': RETRIEVED,
    }, root),
  ]);
}
/** A trace with system instructions and a tool call but NO user turn anywhere. */
function noInputTrace(traceId: string) {
  const root = traceId.slice(0, 16);
  return otlpPayload([
    otlpSpan(traceId, root, 'POST /invoke', T0, 2_000_000_000n, {}),
    otlpSpan(traceId, `${root.slice(0, 15)}a`, 'chat demo-model', T0 + 100_000_000n, 500_000_000n, {
      'gen_ai.operation.name': 'chat', 'gen_ai.system_instructions': SYSTEM,
      'gen_ai.input.messages': JSON.stringify([{ role: 'system', parts: [{ type: 'text', content: SYSTEM }] }]),
    }, root),
  ]);
}

/** REST agent stub: always answers the same thing (whatever the prompt). */
function startAgentStub(): Promise<{ server: Server; endpoint: string; prompts: string[] }> {
  const prompts: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try { prompts.push(JSON.parse(body)?.prompt ?? JSON.parse(body)?.message ?? body); } catch { prompts.push(body); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response: 'Refunds take 5 business days.' }));
    });
  });
  return listen(server).then(port => ({ server, endpoint: `http://127.0.0.1:${port}/ask`, prompts }));
}
/** Agents only — deliberately NO `storage` block (a config with one would override AGENT_HEALTH_STORAGE=file). */
function configModule(agentEndpoint: string): string {
  return `export default {
  agents: [{ key: 'stub-agent', name: 'Stub Agent', connectorType: 'rest', endpoint: ${JSON.stringify(agentEndpoint)}, useTraces: false }],
  models: [{ key: 'demo-model', name: 'Demo model', provider: 'demo', modelId: 'demo-model' }],
};
`;
}

describe('CLI — test-case from-trace (real server on file storage, real CLI)', () => {
  let project: string;
  let port: number;
  let baseUrl: string;
  let server: Spawned | undefined;
  let agent: Awaited<ReturnType<typeof startAgentStub>> | undefined;

  beforeAll(async () => {
    ensureBuilt();
    agent = await startAgentStub();
    project = mkdtempSync(path.join(tmpdir(), 'ah-from-trace-'));
    writeFileSync(path.join(project, '.env'), '');
    writeFileSync(path.join(project, 'agent-health.config.mjs'), configModule(agent.endpoint));
    const reservation = createServer();
    port = await listen(reservation);
    await closeServer(reservation);
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawnServer(project, port);
    try { await waitForHealth(baseUrl, 60_000); } catch (e) { throw new Error(`${(e as Error).message}\n${server.log()}`); }
    // SHARED-CLUSTER guard: this suite must never talk to a real cluster.
    const health = await httpJson('GET', `${baseUrl}/api/storage/health`);
    expect(health.body?.backend).toBe('file');

    for (const payload of [
      helpCenterTrace(TRACE_REFUND, 'How long does a refund take?', 'Refunds take 5 business days.'),
      helpCenterTrace(TRACE_CANCEL, 'Can I cancel an order that already shipped?', 'Not after it shipped — start a return instead.'),
      noInputTrace(TRACE_NO_INPUT),
    ]) {
      const ingest = await httpJson('POST', `${baseUrl}/v1/traces`, payload);
      expect(ingest.status).toBe(200);
    }
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await stopServer(server);
    if (agent) await closeServer(agent.server);
    if (project) rmSync(project, { recursive: true, force: true });
  }, TEST_TIMEOUT);

  it('stores the case with the prompt from the trace, sourceTraceId/sourceSpanId and `source:trace`; reverse lookup finds it; the benchmark gains a version per case', async () => {
    const first = await runCli(['test-case', 'from-trace', TRACE_REFUND, '--expect', 'States the refund window is 5 business days', '--benchmark', 'Real traffic'], project, port, 60_000);
    expect(first.status).toBe(0);
    expect(first.output).toMatch(/Created test case from trace 0af76519 \(tc-[A-Za-z0-9-]+\)/);
    expect(first.output).toContain('Prompt: How long does a refund take?');
    expect(first.output).toMatch(/Created benchmark Real traffic/);
    const tcId = /\((tc-[A-Za-z0-9-]+)\)/.exec(first.output)![1];

    const stored = await httpJson('GET', `${baseUrl}/api/storage/test-cases/${tcId}`);
    expect(stored.status).toBe(200);
    expect(stored.body).toMatchObject({
      name: 'from trace 0af76519',
      initialPrompt: 'How long does a refund take?',
      expectedOutcomes: ['States the refund window is 5 business days'],
      labels: ['source:trace'],
      sourceTraceId: TRACE_REFUND,
      sourceSpanId: `${TRACE_REFUND.slice(0, 15)}a`, // the chat span, not the HTTP root
    });
    // System instructions and retrieved context never become the prompt.
    expect(stored.body.initialPrompt).not.toContain('help-center assistant');
    expect(stored.body.initialPrompt).not.toContain('Doc 17');
    // The agent's answer is never the expectation.
    expect(JSON.stringify(stored.body.expectedOutcomes)).not.toContain('5 business days.');

    // Reverse lookup — red on main: the query string was ignored and every test case came back.
    const reverse = await httpJson('GET', `${baseUrl}/api/storage/test-cases?sourceTraceId=${TRACE_REFUND}`);
    expect(reverse.status).toBe(200);
    expect(reverse.body.total).toBe(1);
    expect(reverse.body.testCases.map((t: any) => t.id)).toEqual([tcId]);
    expect(reverse.body.meta.sampleDataIncluded).toBe(false);
    const none = await httpJson('GET', `${baseUrl}/api/storage/test-cases?sourceTraceId=${TRACE_CANCEL}`);
    expect(none.body.testCases).toEqual([]);
    expect((await httpJson('GET', `${baseUrl}/api/storage/test-cases?sourceTraceId=`)).status).toBe(400);

    // A second case into the same benchmark → the existing version-bump path.
    const second = await runCli(['test-case', 'from-trace', TRACE_CANCEL, '--expect', 'Says a shipped order cannot be cancelled and points to returns', '--benchmark', 'Real traffic', '--name', 'cancel after shipping'], project, port, 60_000);
    expect(second.status).toBe(0);
    expect(second.output).toMatch(/Added to benchmark Real traffic \(bench-[A-Za-z0-9-]+\) → v2/);
    const benchmarks = await httpJson('GET', `${baseUrl}/api/storage/benchmarks?includeSample=false`);
    const bench = (benchmarks.body.benchmarks as any[]).find(b => b.name === 'Real traffic');
    expect(bench.currentVersion).toBe(2);
    expect(bench.testCaseIds).toHaveLength(2);
    expect(bench.versions.map((v: any) => v.testCaseIds.length)).toEqual([1, 2]);
    const cancelCase = (await httpJson('GET', `${baseUrl}/api/storage/test-cases?sourceTraceId=${TRACE_CANCEL}`)).body.testCases[0];
    expect(cancelCase).toMatchObject({ name: 'cancel after shipping', initialPrompt: 'Can I cancel an order that already shipped?' });
  }, TEST_TIMEOUT);

  it('refuses to store without --expect, and a trace with no user input is an error that names the reason', async () => {
    const before = (await httpJson('GET', `${baseUrl}/api/storage/test-cases?sourceTraceId=${TRACE_NO_INPUT}`)).body.total;
    const noExpect = await runCli(['test-case', 'from-trace', TRACE_REFUND], project, port, 60_000);
    expect(noExpect.status).toBe(1);
    expect(noExpect.output).toMatch(/needs an expected outcome.*--expect/);

    const noInput = await runCli(['test-case', 'from-trace', TRACE_NO_INPUT, '--expect', 'x'], project, port, 60_000);
    expect(noInput.status).toBe(1);
    expect(noInput.output).toContain('No user input recorded in this trace');
    expect(noInput.output).toContain('--emit');
    expect((await httpJson('GET', `${baseUrl}/api/storage/test-cases?sourceTraceId=${TRACE_NO_INPUT}`)).body.total).toBe(before);

    const unknown = await runCli(['test-case', 'from-trace', 'ffffffffffffffffffffffffffffffff', '--expect', 'x'], project, port, 60_000);
    expect(unknown.status).toBe(1);
    expect(unknown.output).toMatch(/No spans found for trace ffffffff/);
  }, TEST_TIMEOUT);

  it('--emit writes the SDK stub with the real prompt and stores nothing; it is exclusive with --expect / --benchmark', async () => {
    const stubPath = path.join(project, 'refund.eval.ts');
    const countBefore = (await httpJson('GET', `${baseUrl}/api/storage/test-cases?includeSample=false`)).body.total;

    const emit = await runCli(['test-case', 'from-trace', TRACE_REFUND, '--emit', stubPath], project, port, 60_000);
    expect(emit.status).toBe(0);
    expect(emit.output).toContain(`Wrote SDK stub ${stubPath}`);
    const stub = readFileSync(stubPath, 'utf-8');
    expect(stub).toContain("import { test } from '@opensearch-project/agent-health';");
    expect(stub).toContain('prompt: "How long does a refund take?"');
    expect(stub).toContain('labels: ["source:trace"]');
    expect(stub).toContain('expect.fail("TODO: state what a correct answer looks like")');
    expect(stub).toContain('//   Refunds take 5 business days.');
    expect((await httpJson('GET', `${baseUrl}/api/storage/test-cases?includeSample=false`)).body.total).toBe(countBefore);

    const both = await runCli(['test-case', 'from-trace', TRACE_REFUND, '--emit', path.join(project, 'other.eval.ts'), '--expect', 'x'], project, port, 60_000);
    expect(both.status).toBe(1);
    expect(both.output).toMatch(/cannot be combined with --expect or --benchmark/);
    expect(existsSync(path.join(project, 'other.eval.ts'))).toBe(false);

    const exists = await runCli(['test-case', 'from-trace', TRACE_REFUND, '--emit', stubPath], project, port, 60_000);
    expect(exists.status).toBe(1);
    expect(exists.output).toMatch(/exists\. Pass --force/);

    // A trace without input still emits — with an empty prompt and the reason.
    const empty = await runCli(['test-case', 'from-trace', TRACE_NO_INPUT, '--emit', path.join(project, 'empty.eval.js')], project, port, 60_000);
    expect(empty.status).toBe(0);
    expect(empty.output).toContain('Prompt left empty: no user input recorded in this trace');
    const emptyStub = readFileSync(path.join(project, 'empty.eval.js'), 'utf-8');
    expect(emptyStub).toContain("require('@opensearch-project/agent-health')");
    expect(emptyStub).toContain('prompt: ""');
  }, TEST_TIMEOUT);

  it('the emitted stub run unchanged through `benchmark -f` is a FAILED case (not an agent/judge error) carrying the TODO', async () => {
    const stubPath = path.join(project, 'refund.eval.ts');
    if (!existsSync(stubPath)) {
      const emit = await runCli(['test-case', 'from-trace', TRACE_REFUND, '--emit', stubPath], project, port, 60_000);
      expect(emit.status).toBe(0);
    }
    const run = await runCli(['benchmark', '-f', stubPath, '-a', 'stub-agent', '-n', 'stub-smoke'], project, port, TEST_TIMEOUT - 30_000);
    expect(run.status).not.toBeNull();
    expect(run.output).toMatch(/Failed: 1/);
    expect(run.output).toMatch(/Passed: 0/);
    expect(run.output).not.toMatch(/Errored: [1-9]/);
    // The agent WAS invoked with the trace's prompt.
    expect(agent!.prompts.some(p => String(p).includes('How long does a refund take?'))).toBe(true);
    // docs/CLI.md "Exit Codes": a judged FAILED verdict is data, not an error → exit 0.
    expect(run.status).toBe(0);

    const m = /\/evaluations\/benchmarks\/(bench-[A-Za-z0-9-]+)\/runs\/((?:eval-)?run-[A-Za-z0-9-]+)/.exec(run.stdout);
    expect(m).not.toBeNull();
    const doc = (await httpJson('GET', `${baseUrl}/api/storage/evaluation-runs/${m![2]}`)).body;
    const evaluationRun = doc.evaluationRun ?? doc;
    const results = Object.values(evaluationRun.results as Record<string, any>);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ status: 'failed', passFailStatus: 'failed' });
    const rep = (await httpJson('GET', `${baseUrl}/api/storage/runs/${results[0].reportId}`)).body;
    const report = rep.report ?? rep.run ?? rep;
    expect(report.passFailStatus).toBe('failed');
    expect(report.failureStage).toBeUndefined();
    expect(report.metricsStatus).toBe('completed');
    expect(report.assertionError).toBe('TODO: state what a correct answer looks like');
    const gate = (report.matcherResults || []).find((r: any) => r.method === 'code-assertion' && !r.notReached);
    expect(gate).toMatchObject({ pass: false, description: 'TODO: state what a correct answer looks like' });
    // The imported case carries the label from the stub.
    const snapshot = (evaluationRun.testCaseSnapshots || [])[0];
    const tc = (await httpJson('GET', `${baseUrl}/api/storage/test-cases/${snapshot.id}`)).body;
    expect(tc.labels).toContain('source:trace');
    expect(tc.initialPrompt).toBe('How long does a refund take?');
  }, TEST_TIMEOUT);
});
