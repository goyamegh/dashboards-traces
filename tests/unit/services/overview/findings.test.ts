/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/** "Needs you" — one ranked list from results + production, each item with evidence and a primary action. */

import { buildFindings, overviewLinks, FAILING_TOOL, COMMON_QUESTION_MIN_TRACES } from '@/services/overview/findings';
import { summarizeResults, type RunLite } from '@/services/overview/resultsSummary';
import type { ProductionSummary } from '@/services/overview/productionSummary';

const NOW = Date.parse('2026-06-30T12:00:00.000Z');
const at = (daysAgo: number, hour = 9) => new Date(NOW - daysAgo * 86_400_000 + (hour - 12) * 3_600_000).toISOString();
let seq = 0;
const run = (agentKey: string, createdAt: string, passed: number, failed: number, extra: Partial<RunLite> = {}): RunLite =>
  ({ id: `r${++seq}`, agentKey, benchmarkId: 'bench 1', status: 'completed', createdAt, stats: { total: passed + failed, passed, failed, errored: 0, notRun: 0 }, ...extra });

function results() {
  seq = 0;
  return summarizeResults([
    run('a', at(1, 1), 17, 3), run('a', at(1, 2), 14, 6), run('a', at(1, 3), 17, 3), run('a', at(1, 4), 14, 6), // a noisy day: 85 → 70 inside a 70–85 spread
    run('b', at(5), 19, 1), run('b', at(2), 9, 11, { stats: { total: 23, passed: 9, failed: 11, errored: 2, notRun: 1 } }),
    run('c', at(9), 0, 0, { status: 'running' }),
  ], { now: NOW, days: 30, agentNames: { a: 'Demo Agent', b: 'Help Bot' }, benchmarkNames: { 'bench 1': 'Help-center QA' } });
}

const production = (over: Partial<ProductionSummary> = {}): ProductionSummary => ({
  sample: { traces: 40, spans: 900, from: at(2), to: at(0), truncated: true },
  agents: 1,
  errors: { traces: 6, tracesPct: 15, calls: 9 },
  duration: { p50Ms: 5000, p95Ms: 700_000, overTenMin: 2, slowTraceId: 'slow-trace' },
  callsPerTrace: { p50: 2, p95: 9 },
  notCaptured: { question: 1, answer: 12, tokens: 0 },
  tracesPerDay: [],
  questions: {
    withQuestion: 39, groups: 12, askedOnce: 8, withSimilarTest: 5,
    top: [
      { question: 'How long does a refund take?', traces: 9, sharePct: 23, similarTest: false, withErrors: 2, exampleTraceId: 'trace q1' },
      { question: 'Where is my parcel?', traces: 5, sharePct: 13, similarTest: true, withErrors: 0, exampleTraceId: 'trace-q2' },
      { question: 'Can I change my address?', traces: COMMON_QUESTION_MIN_TRACES - 1, sharePct: 5, similarTest: false, withErrors: 0, exampleTraceId: 'trace-q3' },
    ],
  },
  tools: [
    { tool: 'search_help_center', calls: 80, traces: 38, tracesPct: 95, errors: 1, errorPct: 1.3, p50Ms: 300, p95Ms: 900 },
    { tool: 'lookup_order', calls: 30, traces: 20, tracesPct: 50, errors: 6, errorPct: 20, p50Ms: 400, p95Ms: 800, errorTraceId: 'trace-err' },
    { tool: 'rare_tool', calls: FAILING_TOOL.minCalls - 1, traces: 3, tracesPct: 8, errors: 10, errorPct: 52.6, p50Ms: 1, p95Ms: 2, errorTraceId: 'x' },
  ],
  ...over,
});

describe('buildFindings', () => {
  it('ranks: regressions, failing calls, untested common questions, most failing agent, stuck, unjudged, not captured, slow', () => {
    const f = buildFindings(results(), production());
    expect(f.map((x) => x.id.split(':')[0])).toEqual(['regression', 'regression', 'tool', 'question', 'agent', 'stuck', 'unjudged', 'not-captured', 'slow']);
    expect(f.map((x) => x.group)).toEqual(['results', 'results', 'production', 'production', 'results', 'setup', 'results', 'production', 'production']);
  });

  it('a regression names the two runs, links to their comparison (ids URL-encoded) and says when it may be noise', () => {
    const [big, noisy] = buildFindings(results(), null);
    expect(big.title).toBe('Help Bot dropped 95% → 45% on Help-center QA');
    expect(big.why).toBe('10 more cases failing than the run before (20 judged).');
    expect(big.actions).toEqual([
      { label: 'Compare the two runs', kind: 'link', to: '/compare/bench%201?runs=r5,r6' },
      { label: 'Open the report', kind: 'link', to: '/evaluations/benchmarks/bench%201/runs/r6/inspect' },
    ]);
    expect(noisy.title).toBe('Demo Agent dropped 85% → 70% on Help-center QA');
    expect(noisy.why).toContain('Its 4 runs that day ranged 70–85%, so part of this may be run-to-run noise.');
  });

  it('production findings open the test chat on a real trace; rare tools, covered questions and rare questions are not findings', () => {
    const f = buildFindings(null, production());
    const tool = f.find((x) => x.id.startsWith('tool'))!;
    expect(tool.title).toBe('lookup_order fails in 6 of 30 calls (20%)');
    expect(tool.actions[0]).toEqual({ label: 'Write this test →', kind: 'chat', to: '/agent-traces?traceId=trace-err&newTest=1' });
    const questions = f.filter((x) => x.id.startsWith('question'));
    expect(questions).toHaveLength(1);
    expect(questions[0].title).toBe('“How long does a refund take?” — asked in 9 traces (23%)');
    expect(questions[0].why).toContain('candidate, not a coverage verdict');
    expect(questions[0].actions[0].to).toBe(overviewLinks.testChat('trace q1'));
    expect(questions[0].actions[0].to).toBe('/agent-traces?traceId=trace%20q1&newTest=1');
  });

  it('errored is not failed: the most-failing agent says how many errored, and unjudged work is its own item', () => {
    const f = buildFindings(results(), null);
    const agent = f.find((x) => x.id.startsWith('agent'))!;
    expect(agent.title).toBe('Help Bot passes 45% — 11 of 23 cases failing');
    expect(agent.why).toContain('2 more errored (not counted as failed).');
    expect(agent.actions.map((a) => a.kind)).toEqual(['link', 'ask']);
    expect(f.find((x) => x.id === 'unjudged')!.title).toBe('2 cases errored and 1 did not run');
    expect(f.find((x) => x.id === 'stuck')!.title).toBe('1 run has shown “running” for more than 2 days');
  });

  it('"slow" is a finding only when long runs are the exception', () => {
    const norm = production({ duration: { p50Ms: 3_600_000, p95Ms: 9_000_000, overTenMin: 30, slowTraceId: 't' } });
    expect(buildFindings(null, norm).some((x) => x.id === 'slow')).toBe(false);
    expect(buildFindings(null, production()).find((x) => x.id === 'slow')!.actions[0].to).toBe('/agent-traces?traceId=slow-trace&newTest=1');
  });

  it('nothing to say gives an empty list', () => {
    expect(buildFindings(null, null)).toEqual([]);
    expect(buildFindings(summarizeResults([], { now: NOW, days: 30 }), production({ sample: { traces: 0, spans: 0, from: null, to: null, truncated: false }, tools: [], questions: { withQuestion: 0, groups: 0, askedOnce: 0, withSimilarTest: 0, top: [] }, duration: { p50Ms: null, p95Ms: null, overTenMin: 0 }, notCaptured: { question: 0, answer: 0, tokens: 0 } }))).toEqual([]);
  });
});
