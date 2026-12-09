/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * First-turn context of a test-authoring thread: the trace is read through
 * the server's own traces API, the brief + benchmarks + deterministic opening
 * become the kickoff prompt, and an unreadable / empty trace never reaches a
 * model. Also: which system prompt a thread gets.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import { buildTestChatSnapshot, listBenchmarkOptions, TEST_CHAT_BENCHMARK_LIMIT, TEST_CHAT_SPAN_LIMIT } from '@/server/services/ask/testChatContext';
import { systemPromptFor, toolsFor, ASK_TOOLS } from '@/server/services/ask/askService';
import { openingTurn } from '@/services/testAuthoring/interview';
import { buildTraceBrief } from '@/services/testAuthoring/traceBrief';
import { buildAskSystemPrompt } from '@/server/services/ask/askContext';
import { INTERVIEW_SPEC } from '@/services/testAuthoring/interview';
import { helpCenterTrace, HELP_CENTER } from '../../../../fixtures/testAuthoring/helpCenterTrace';

const TRACE = 'a1b2c3d4000000000000000000000001';

function storage(benchmarks: any[] | Error) {
  return { benchmarks: { getAll: jest.fn(async () => { if (benchmarks instanceof Error) throw benchmarks; return { items: benchmarks, total: benchmarks.length }; }) } } as any;
}

describe('buildTestChatSnapshot', () => {
  let server: http.Server;
  let url: string;
  let bodies: any[];
  let respond: (body: any) => { status: number; json: unknown };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
        bodies.push({ url: req.url, method: req.method, body });
        const r = respond(body);
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(r.json));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });
  beforeEach(() => { bodies = []; });

  it('reads the trace by id through POST /api/traces and builds the kickoff from brief + benchmarks + opening', async () => {
    // A neighbour trace in the same response (a composite backend can return more) is not part of the brief.
    respond = () => ({ status: 200, json: { spans: [...helpCenterTrace({ traceId: TRACE }), ...helpCenterTrace({ traceId: 'ffff0000000000000000000000000002' })] } });
    const benchmarks = [
      { id: 'demo-bench', name: 'Sample', testCaseIds: ['x'], updatedAt: '2026-06-09T00:00:00Z' },
      { id: 'b-old', name: 'Refund FAQs', testCaseIds: ['a', 'b'], updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'b-new', name: 'Refund FAQs', testCaseIds: [], updatedAt: '2026-06-01T00:00:00Z' },
    ];
    const snap = await buildTestChatSnapshot(storage(benchmarks), { traceId: TRACE }, url, 5000);

    expect(bodies).toEqual([{ url: '/api/traces', method: 'POST', body: { traceId: TRACE, size: TEST_CHAT_SPAN_LIMIT } }]);
    expect(snap.loaded).toEqual([`trace ${TRACE} (4 spans)`]);
    expect(snap.refs).toEqual({ traceId: TRACE });
    expect(snap.markdown).toContain(`# Trace brief ${TRACE}`);
    expect(snap.markdown).toContain('## Tool calls (1)');

    const kickoff = snap.kickoff(' No, wrong ');
    expect(kickoff.startsWith(`<trace-brief>\n${snap.markdown}\n</trace-brief>`)).toBe(true);
    // The canonical reading the UI shows and validates against — the same one the model is given.
    const brief = buildTraceBrief(helpCenterTrace({ traceId: TRACE }), { traceId: TRACE });
    expect(snap.interview.brief).toEqual(brief);
    expect(snap.interview.opening).toEqual(openingTurn(brief));
    expect(snap.interview.benchmarks.map((b) => b.id)).toEqual(['b-new', 'b-old']);
    expect(snap.interview.truncated).toBe(false);
    // Sample benchmarks are not save targets; newest first; identical names told apart by id.
    expect(kickoff).toContain('## Benchmarks\n- Refund FAQs (id b-new, 0 cases)\n- Refund FAQs (id b-old, 2 cases)\n');
    expect(kickoff).not.toContain('demo-bench');
    expect(kickoff).toContain(`You opened with:\n**What happened.** The user asked “${HELP_CENTER.question}”`);
    expect(kickoff.endsWith('## The person replied\nNo, wrong')).toBe(true);
  });

  it('an empty trace, an unreadable trace and a missing id never produce a prompt', async () => {
    respond = () => ({ status: 200, json: { spans: [] } });
    await expect(buildTestChatSnapshot(storage([]), { traceId: TRACE }, url, 5000)).rejects.toThrow(`Trace ${TRACE} has no spans in the trace store.`);
    respond = () => ({ status: 502, json: { error: 'backend down' } });
    await expect(buildTestChatSnapshot(storage([]), { traceId: TRACE }, url, 5000)).rejects.toThrow(`Could not read trace ${TRACE}: HTTP 502`);
    await expect(buildTestChatSnapshot(storage([]), {}, url, 5000)).rejects.toThrow('needs a traceId');
  });

  it('a read that hit the span limit says so to the model and to the UI — never presented as the whole trace', async () => {
    const many = Array.from({ length: TEST_CHAT_SPAN_LIMIT }, (_, i) => ({ ...helpCenterTrace({ traceId: TRACE })[0], spanId: `s${i}`, parentSpanId: i ? 's0' : undefined }));
    respond = () => ({ status: 200, json: { spans: many } });
    const snap = await buildTestChatSnapshot(storage([]), { traceId: TRACE }, url, 15000);
    expect(snap.interview.truncated).toBe(true);
    expect(snap.loaded).toEqual([`trace ${TRACE} (${TEST_CHAT_SPAN_LIMIT}+ spans)`]);
    expect(snap.kickoff('x')).toContain(`Only the first ${TEST_CHAT_SPAN_LIMIT} spans of this trace were read`);
  });

  it('benchmarks: capped, and a storage failure degrades to "none" instead of failing the thread', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `b-${i}`, name: `Bench ${i}`, testCaseIds: [], createdAt: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
    const options = await listBenchmarkOptions(storage(many));
    expect(options).toHaveLength(TEST_CHAT_BENCHMARK_LIMIT);
    expect(options[0]).toEqual({ id: 'b-29', name: 'Bench 29', testCaseCount: 0 });
    expect(await listBenchmarkOptions(storage(new Error('cluster unreachable')))).toEqual([]);
    respond = () => ({ status: 200, json: { spans: helpCenterTrace({ traceId: TRACE }) } });
    const snap = await buildTestChatSnapshot(storage(new Error('cluster unreachable')), { traceId: TRACE }, url, 5000);
    expect(snap.kickoff('Yes, correct')).toContain('(none yet');
  });
});

describe('systemPromptFor / toolsFor', () => {
  it('a test-from-trace thread has NO tools (trace text cannot steer lookups); every other thread keeps the read-only five', () => {
    expect(toolsFor({ intent: 'test-from-trace' })).toEqual([]);
    expect(toolsFor({})).toEqual([...ASK_TOOLS]);
    expect(toolsFor(undefined)).toEqual([...ASK_TOOLS]);
  });

  it('a test-from-trace thread gets the interview spec; every other thread the page assistant', () => {
    expect(systemPromptFor({ intent: 'test-from-trace' })).toBe(INTERVIEW_SPEC);
    expect(systemPromptFor({})).toBe(buildAskSystemPrompt());
    expect(systemPromptFor(undefined)).toBe(buildAskSystemPrompt());
  });
});
