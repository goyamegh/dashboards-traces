/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Test case from a trace read from the CloudWatch backend — HTTP integration.
 *
 * Real routers (traces + storage test-cases/benchmarks) over the REAL file
 * storage adapter in a temp dir, `OBSERVABILITY_TYPE=cloudwatch`; only the AWS
 * network hop is faked at `CloudWatchLogsClient.send()` with the same
 * `aws/spans` fixture the CloudWatch backend suite uses. Drives the exact
 * sequence the UI and the CLI perform: `POST /api/traces {traceId}` → extract
 * the prompt → `POST /api/storage/test-cases` with the provenance →
 * `GET /api/storage/test-cases?sourceTraceId=` finds it.
 */

import express, { Express } from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { FilterLogEventsCommand, StartQueryCommand, GetQueryResultsCommand, DescribeLogGroupsCommand } from '@aws-sdk/client-cloudwatch-logs';
import spanFixture from '../../fixtures/cloudwatch/aws-spans-trace.json';

const spanRecords: string[] = (spanFixture as any[]).map(r => JSON.stringify(r));
const FIXTURE_TRACE = (spanFixture as any[])[0].traceId as string; // a54f35c518ca4fe4b86b07f10aeea457

function recordMs(message: string): number | undefined {
  try { const n = JSON.parse(message)?.startTimeUnixNano; return n === undefined ? undefined : Math.floor(Number(n) / 1e6); } catch { return undefined; }
}
function fakeSend(command: any): any {
  const input = command.input;
  if (command instanceof DescribeLogGroupsCommand) {
    return { logGroups: ['aws/spans'].filter(g => g.startsWith(input.logGroupNamePrefix || '')).map(n => ({ logGroupName: n })) };
  }
  if (command instanceof FilterLogEventsCommand) {
    if (input.logGroupName !== 'aws/spans') throw Object.assign(new Error('The specified log group does not exist.'), { name: 'ResourceNotFoundException' });
    const m = /\{ \$\.traceId = "([0-9a-f]+)" \}/.exec(input.filterPattern || '');
    const events = spanRecords
      .filter(s => (m ? JSON.parse(s).traceId === m[1] : true))
      .map(s => ({ message: s, timestamp: recordMs(s) ?? 0, logStreamName: 'default' }));
    return { events };
  }
  if (command instanceof StartQueryCommand) return { queryId: 'q-1' };
  if (command instanceof GetQueryResultsCommand) {
    return { status: 'Complete', results: spanRecords.map(m => [{ field: '@message', value: m }]), statistics: { recordsMatched: spanRecords.length } };
  }
  throw new Error(`unexpected command ${command.constructor.name}`);
}
jest.mock('@aws-sdk/client-cloudwatch-logs', () => {
  const actual = jest.requireActual('@aws-sdk/client-cloudwatch-logs');
  return {
    ...actual,
    CloudWatchLogsClient: jest.fn().mockImplementation(() => ({ send: (cmd: any) => Promise.resolve().then(() => fakeSend(cmd)), destroy: () => {} })),
  };
});

import tracesRoutes from '@/server/routes/traces';
import testCaseRoutes from '@/server/routes/storage/testCases';
import benchmarkRoutes from '@/server/routes/storage/benchmarks';
import { setStorageModule } from '@/server/adapters';
import { FileStorageModule } from '@/server/adapters/file/StorageModule';
import { __resetObservabilityCachesForTests } from '@/server/services/observabilityClient';
import { extractTestCaseSeedFromTrace, SOURCE_TRACE_LABEL } from '@/services/traces/testCaseFromTrace';
import type { Span } from '@/types';

describe('test case from a CloudWatch trace (file storage, real routes, faked AWS transport)', () => {
  let app: Express;
  let dataDir: string;
  const ENV = ['OBSERVABILITY_TYPE', 'CLOUDWATCH_REGION', 'CLOUDWATCH_AWS_PROFILE', 'OPENSEARCH_LOGS_ENDPOINT', 'OPENSEARCH_LOGS_USERNAME', 'OPENSEARCH_LOGS_PASSWORD'];
  const saved: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const k of ENV) saved[k] = process.env[k];
    delete process.env.OPENSEARCH_LOGS_ENDPOINT;
    process.env.OBSERVABILITY_TYPE = 'cloudwatch';
    process.env.CLOUDWATCH_REGION = 'us-east-1';
    process.env.CLOUDWATCH_AWS_PROFILE = 'test-profile';
    __resetObservabilityCachesForTests();
    dataDir = mkdtempSync(path.join(tmpdir(), 'ah-from-trace-cw-'));
    setStorageModule(new FileStorageModule(dataDir), { backend: 'file', configKey: null, error: null, configuredEndpoint: null });
    app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use(tracesRoutes);
    app.use(testCaseRoutes);
    app.use(benchmarkRoutes);
  });

  afterAll(() => {
    rmSync(dataDir, { recursive: true, force: true });
    setStorageModule(new FileStorageModule(), { backend: 'file', configKey: null, error: null, configuredEndpoint: null });
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    __resetObservabilityCachesForTests();
  });

  it('reads the trace by id, extracts the first chat span\'s user turn (not the system instructions), stores the case and finds it by sourceTraceId', async () => {
    const traces = await request(app).post('/api/traces').send({ traceId: FIXTURE_TRACE });
    expect(traces.status).toBe(200);
    expect(traces.body.backend).toBe('cloudwatch');
    const spans = traces.body.spans as Span[];
    expect(spans.length).toBe(spanRecords.length);

    const seed = extractTestCaseSeedFromTrace(spans, 'demo-retrieval-agent');
    expect(seed.prompt).toBe('Which products …');
    expect(seed.sourceSpanId).toBe('3000000000000001');
    expect(seed.prompt).not.toContain('retrieval agent');

    const created = await request(app).post('/api/storage/test-cases').send({
      name: 'from trace a54f35c5',
      description: `Created from trace ${FIXTURE_TRACE}`,
      labels: [SOURCE_TRACE_LABEL],
      initialPrompt: seed.prompt,
      context: [],
      expectedOutcomes: ['Lists the matching products with their datasource'],
      sourceTraceId: FIXTURE_TRACE,
      sourceSpanId: seed.sourceSpanId,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ sourceTraceId: FIXTURE_TRACE, sourceSpanId: '3000000000000001', labels: ['source:trace'] });

    // A second, unrelated case must not show up in the reverse lookup.
    await request(app).post('/api/storage/test-cases').send({ name: 'hand-written', initialPrompt: 'x', context: [] }).expect(201);

    const reverse = await request(app).get(`/api/storage/test-cases?sourceTraceId=${FIXTURE_TRACE}`);
    expect(reverse.status).toBe(200);
    expect(reverse.body.total).toBe(1);
    expect(reverse.body.testCases[0]).toMatchObject({ id: created.body.id, initialPrompt: 'Which products …' });
    expect(reverse.body.meta).toMatchObject({ sampleDataIncluded: false, sampleDataCount: 0 });

    // Summary projection keeps the provenance (the trace view asks for it).
    const summary = await request(app).get(`/api/storage/test-cases?sourceTraceId=${FIXTURE_TRACE}&fields=summary`);
    expect(summary.body.testCases[0]).toMatchObject({ id: created.body.id, sourceTraceId: FIXTURE_TRACE });
    expect(summary.body.testCases[0].expectedOutcomes).toEqual([]);

    const other = await request(app).get('/api/storage/test-cases?sourceTraceId=ffffffffffffffffffffffffffffffff');
    expect(other.body.testCases).toEqual([]);
  });

  it('rejects a malformed provenance on create and a blank sourceTraceId on lookup', async () => {
    const bad = await request(app).post('/api/storage/test-cases').send({ name: 'n', initialPrompt: 'p', context: [], sourceTraceId: 42 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/sourceTraceId must be a non-empty string/);
    const blank = await request(app).get('/api/storage/test-cases?sourceTraceId=%20');
    expect(blank.status).toBe(400);
  });
});
