/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/** Overview results summary — real-shaped runs: several agents, identical names, a noisy day, stuck and unjudged runs. */

import { passRateOf, summarizeResults, REGRESSION_POINTS, type RunLite } from '@/services/overview/resultsSummary';

const NOW = Date.parse('2026-06-30T12:00:00.000Z');
const at = (daysAgo: number, hour = 9) => new Date(NOW - daysAgo * 86_400_000 + (hour - 12) * 3_600_000).toISOString();
let seq = 0;
const run = (agentKey: string, benchmarkId: string, createdAt: string, passed: number, failed: number, extra: Partial<RunLite> & { errored?: number; notRun?: number } = {}): RunLite => ({
  id: `run-${++seq}`, agentKey, benchmarkId, status: 'completed', createdAt,
  stats: { total: passed + failed + (extra.errored ?? 0) + (extra.notRun ?? 0), passed, failed, errored: extra.errored ?? 0, notRun: extra.notRun ?? 0 },
  ...(extra.status ? { status: extra.status } : {}), ...(extra.heartbeatAt ? { heartbeatAt: extra.heartbeatAt } : {}),
});
const opts = { now: NOW, days: 30, agentNames: { a: 'Demo Agent', b: 'Demo Agent' }, benchmarkNames: { b1: 'Help-center QA', b2: 'Refund FAQs' }, benchmarkCases: { b1: 20, b2: 10, b3: 5 }, testCases: 31 };

describe('summarizeResults', () => {
  beforeEach(() => { seq = 0; });

  it('pass rate is over JUDGED cases; errored and not-run are counted apart; nothing judged is null, never 0', () => {
    const s = summarizeResults([run('a', 'b1', at(2), 15, 5, { errored: 3, notRun: 2 }), run('b', 'b2', at(1), 0, 0, { errored: 4 })], opts);
    expect(s.cases).toEqual({ passed: 15, failed: 5, errored: 7, notRun: 2, judged: 20 });
    expect(s.passRate).toBe(75);
    expect(s.latest[0]).toMatchObject({ pass: null, failed: null, errored: 4 });
    expect(passRateOf({ stats: { passed: 0, failed: 0 } })).toBeNull();
    expect(summarizeResults([], opts).passRate).toBeNull();
    expect(summarizeResults([], opts).runsPerDay).toHaveLength(30);
  });

  it(`a regression is a drop of ${REGRESSION_POINTS}+ points against the previous run of the SAME agent on the SAME benchmark — the baseline may predate the window`, () => {
    const runs = [
      run('a', 'b1', at(45), 18, 2),   // 90% — outside the window, still the baseline
      run('a', 'b1', at(3), 14, 6),    // 70% → regression of 20 points, 4 more failing
      run('a', 'b2', at(5), 9, 1), run('a', 'b2', at(4), 9, 1),          // no change
      run('b', 'b1', at(6), 16, 4), run('b', 'b1', at(2), 15.2, 4.8),    // -4 points: not a regression
      run('b', 'b2', at(8), 2, 8), run('b', 'b2', at(1), 7, 3),          // +50 points: improvement
    ];
    const s = summarizeResults(runs, opts);
    expect(s.regressions).toHaveLength(1);
    expect(s.regressions[0]).toMatchObject({ agentName: 'Demo Agent', benchmarkName: 'Help-center QA', from: 90, to: 70, cases: 20, failingDelta: 4, prevRunId: 'run-1', runId: 'run-2' });
    expect(s.improvements).toHaveLength(1);
    expect(s.improvements[0]).toMatchObject({ agentKey: 'b', benchmarkId: 'b2', from: 20, to: 70, failingDelta: 5 });
    expect(s.runs).toBe(7); // the 45-day-old run is not in the window
  });

  it('a change carries the spread of that day\'s runs, so a swing inside the usual spread can be called noise', () => {
    const day = (h: number, p: number) => run('a', 'b1', at(1, h), p, 20 - p);
    const s = summarizeResults([day(1, 14), day(2, 17), day(3, 15), day(4, 17), day(5, 14)], opts);
    expect(s.regressions[0]).toMatchObject({ from: 85, to: 70, sameDay: { runs: 5, min: 70, max: 85 } });
  });

  it('compare pairs are [previous, latest], newest first; runs with no benchmark or no verdict never pair up', () => {
    const runs = [
      run('a', 'b1', at(9), 10, 10), run('a', 'b1', at(7), 12, 8), run('a', 'b1', at(2), 13, 7),
      run('b', 'b2', at(4), 5, 5), run('b', 'b2', at(1), 5, 5),
      run('b', 'b1', at(3), 0, 0, { errored: 20 }), run('b', 'b1', at(2), 0, 0, { errored: 20 }),
      { ...run('a', 'b9', at(1), 1, 1), benchmarkId: undefined },
    ];
    const s = summarizeResults(runs, opts);
    expect(s.comparePairs.map((p) => [p.benchmarkId, p.runIds, p.from, p.to, p.runsInWindow])).toEqual([
      ['b2', ['run-4', 'run-5'], 50, 50, 2],
      ['b1', ['run-2', 'run-3'], 60, 65, 3],
    ]);
  });

  it('agents are ranked by failing cases in their latest judged run; identical display names stay separate agents', () => {
    const s = summarizeResults([run('a', 'b1', at(6), 10, 10), run('a', 'b1', at(2), 4, 16, { errored: 2 }), run('b', 'b2', at(1), 9, 1)], opts);
    expect(s.agentsByFailing.map((a) => [a.agentKey, a.agentName, a.pass, a.failed, a.total, a.errored, a.runs, a.trend])).toEqual([
      ['a', 'Demo Agent', 20, 16, 22, 2, 2, [50, 20]],
      ['b', 'Demo Agent', 90, 1, 10, 0, 1, [90]],
    ]);
    expect(s.agents).toBe(2);
  });

  it('a run is stuck after two days without a heartbeat — a fresh heartbeat or a recent start is not', () => {
    const runs = [
      run('a', 'b1', at(10), 0, 0, { status: 'running' }),
      run('a', 'b1', at(10), 0, 0, { status: 'running', heartbeatAt: at(0, 11) }),
      run('a', 'b1', at(1), 0, 0, { status: 'running' }),
      run('a', 'b1', at(60), 0, 0, { status: 'running' }), // older than the window: still stuck
    ];
    const s = summarizeResults(runs, opts);
    expect(s.stuck).toEqual({ count: 2, olderThanHours: 48, runIds: ['run-4', 'run-1'] });
    expect(s.statuses).toEqual({ running: 3 });
  });

  it('benchmarks: most run first, with case counts from storage; a deleted benchmark shows its id and unknown cases', () => {
    const s = summarizeResults([run('a', 'b1', at(3), 8, 2), run('b', 'b1', at(2), 9, 1), run('a', 'b1', at(1), 6, 4), run('a', 'gone', at(1), 1, 1)], opts);
    expect(s.benchmarks).toMatchObject({ total: 3, ranInWindow: 2, testCases: 31 });
    expect(s.benchmarks.top).toEqual([
      { benchmarkId: 'b1', benchmarkName: 'Help-center QA', cases: 20, runs: 3, agents: 2, lastPass: 60, bestPass: 90 },
      { benchmarkId: 'gone', benchmarkName: 'gone', cases: null, runs: 1, agents: 1, lastPass: 50, bestPass: 50 },
    ]);
  });
});
