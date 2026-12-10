/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Overview — what the evaluation runs of a time window say, as one small
 * object: pass rate over JUDGED cases, what changed against the previous run
 * of the same agent on the same benchmark, the agents with the most failing
 * cases, the latest runs, runs that are stuck, and ready-made pairs to compare.
 *
 * Pure. Rules that keep it honest:
 *   - errored and not-run cases are never failures and never in the pass rate;
 *   - a run with no judged case has `pass: null` ("not judged"), never 0%;
 *   - a change is a move of REGRESSION_POINTS or more between two consecutive
 *     completed, judged runs of one agent on one benchmark — and it carries
 *     the spread of that day's runs, because a swing inside the usual spread
 *     is noise, not a regression.
 */

export interface RunLite {
  id: string;
  name?: string;
  agentKey: string;
  benchmarkId?: string;
  status: string;
  createdAt: string;
  /** Last sign of life of the executor (lease heartbeat), when recorded. */
  heartbeatAt?: string;
  stats?: { total?: number; passed?: number; failed?: number; pending?: number; errored?: number; notRun?: number };
}

export interface ResultsChange {
  agentKey: string;
  agentName: string;
  benchmarkId: string;
  benchmarkName: string;
  /** Pass rate (0–100) of the previous and of the latest run. */
  from: number;
  to: number;
  /** Judged cases in the latest run. */
  cases: number;
  /** Failing cases gained (regression) or lost (improvement) against the previous run. */
  failingDelta: number;
  when: string;
  prevRunId: string;
  runId: string;
  /** Pass-rate spread of every judged run of this pair on the day of the latest run. */
  sameDay: { runs: number; min: number; max: number };
}

export interface AgentResults {
  agentKey: string;
  agentName: string;
  /** Latest judged run. */
  pass: number;
  failed: number;
  total: number;
  errored: number;
  runs: number;
  benchmarks: number;
  /** Pass rates of the last runs, oldest first. */
  trend: number[];
  lastRunAt: string;
  lastRunId: string;
  lastBenchmarkId?: string;
}

export interface LatestRun {
  runId: string;
  benchmarkId?: string;
  agentName: string;
  benchmarkName: string;
  status: string;
  /** null = no judged case (not judged) — never 0. */
  pass: number | null;
  total: number | null;
  failed: number | null;
  errored: number | null;
  createdAt: string;
}

export interface ComparePair {
  agentName: string;
  benchmarkId: string;
  benchmarkName: string;
  /** [previous, latest] — the order the comparison page treats as baseline → candidate. */
  runIds: [string, string];
  from: number;
  to: number;
  runsInWindow: number;
  when: string;
}

export interface BenchmarkResults {
  benchmarkId: string;
  benchmarkName: string;
  /** Test cases in the benchmark; null when the benchmark is not in storage any more. */
  cases: number | null;
  runs: number;
  agents: number;
  /** Pass rate of the latest judged run / the best judged run in the window; null = none judged. */
  lastPass: number | null;
  bestPass: number | null;
}

export interface ResultsSummary {
  window: { days: number; from: string; to: string };
  runs: number;
  agents: number;
  statuses: Record<string, number>;
  cases: { passed: number; failed: number; errored: number; notRun: number; judged: number };
  /** Percent of judged cases that passed; null when nothing was judged. */
  passRate: number | null;
  runsPerDay: Array<{ day: string; runs: number }>;
  regressions: ResultsChange[];
  improvements: ResultsChange[];
  agentsByFailing: AgentResults[];
  latest: LatestRun[];
  stuck: { count: number; olderThanHours: number; runIds: string[] };
  comparePairs: ComparePair[];
  benchmarks: { total: number; ranInWindow: number; testCases: number; top: BenchmarkResults[] };
}

export const REGRESSION_POINTS = 5;
export const STUCK_AFTER_HOURS = 48;
const DAY_MS = 86_400_000;

export interface ResultsSummaryOptions {
  now: number;
  days: number;
  agentNames?: Record<string, string>;
  benchmarkNames?: Record<string, string>;
  /** Test cases per benchmark id, for every benchmark in storage. */
  benchmarkCases?: Record<string, number>;
  /** Test cases in storage (a case can sit in several benchmarks, so this is not the sum above). */
  testCases?: number;
}

/** Pass rate 0–100 over judged cases, or null when the run judged nothing. */
export function passRateOf(run: Pick<RunLite, 'stats'>): number | null {
  const passed = run.stats?.passed ?? 0;
  const failed = run.stats?.failed ?? 0;
  return passed + failed > 0 ? (100 * passed) / (passed + failed) : null;
}

const round = (n: number) => Math.round(n);
const time = (iso: string | undefined) => { const t = iso ? Date.parse(iso) : NaN; return Number.isNaN(t) ? 0 : t; };

export function summarizeResults(all: RunLite[], opts: ResultsSummaryOptions): ResultsSummary {
  const { now, days } = opts;
  const from = now - days * DAY_MS;
  const agentName = (k: string) => opts.agentNames?.[k] || k;
  const benchmarkName = (id: string | undefined) => (id ? opts.benchmarkNames?.[id] || id : 'no benchmark');
  const byTime = [...all].filter((r) => r && r.id && time(r.createdAt) > 0).sort((a, b) => time(a.createdAt) - time(b.createdAt));
  const recent = byTime.filter((r) => time(r.createdAt) >= from && time(r.createdAt) <= now);

  const statuses: Record<string, number> = {};
  const cases = { passed: 0, failed: 0, errored: 0, notRun: 0, judged: 0 };
  for (const r of recent) {
    statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    cases.passed += r.stats?.passed ?? 0;
    cases.failed += r.stats?.failed ?? 0;
    cases.errored += r.stats?.errored ?? 0;
    cases.notRun += r.stats?.notRun ?? 0;
  }
  cases.judged = cases.passed + cases.failed;

  const perDay = new Map<string, number>();
  for (const r of recent) perDay.set(r.createdAt.slice(0, 10), (perDay.get(r.createdAt.slice(0, 10)) ?? 0) + 1);
  const runsPerDay = Array.from({ length: days }, (_, i) => {
    const day = new Date(now - (days - 1 - i) * DAY_MS).toISOString().slice(0, 10);
    return { day, runs: perDay.get(day) ?? 0 };
  });

  // Consecutive judged runs of one agent on one benchmark (the whole history: the previous run may predate the window).
  const judged = byTime.filter((r) => r.status === 'completed' && passRateOf(r) !== null);
  const pairs = new Map<string, RunLite[]>();
  for (const r of judged) {
    if (!r.benchmarkId) continue;
    const key = `${r.agentKey}\u0000${r.benchmarkId}`;
    (pairs.get(key) ?? pairs.set(key, []).get(key)!).push(r);
  }
  const regressions: ResultsChange[] = [];
  const improvements: ResultsChange[] = [];
  const comparePairs: ComparePair[] = [];
  for (const runs of pairs.values()) {
    if (runs.length < 2) continue;
    const prev = runs[runs.length - 2];
    const last = runs[runs.length - 1];
    if (time(last.createdAt) < from) continue;
    const a = passRateOf(prev)!;
    const b = passRateOf(last)!;
    const day = last.createdAt.slice(0, 10);
    const sameDayRates = runs.filter((r) => r.createdAt.slice(0, 10) === day).map((r) => passRateOf(r)!);
    const inWindow = runs.filter((r) => time(r.createdAt) >= from).length;
    comparePairs.push({
      agentName: agentName(last.agentKey), benchmarkId: last.benchmarkId!, benchmarkName: benchmarkName(last.benchmarkId),
      runIds: [prev.id, last.id], from: round(a), to: round(b), runsInWindow: inWindow, when: last.createdAt,
    });
    if (Math.abs(b - a) < REGRESSION_POINTS) continue;
    const change: ResultsChange = {
      agentKey: last.agentKey, agentName: agentName(last.agentKey), benchmarkId: last.benchmarkId!, benchmarkName: benchmarkName(last.benchmarkId),
      from: round(a), to: round(b), cases: (last.stats?.passed ?? 0) + (last.stats?.failed ?? 0),
      failingDelta: Math.abs((last.stats?.failed ?? 0) - (prev.stats?.failed ?? 0)),
      when: last.createdAt, prevRunId: prev.id, runId: last.id,
      sameDay: { runs: sameDayRates.length, min: round(Math.min(...sameDayRates)), max: round(Math.max(...sameDayRates)) },
    };
    (b < a ? regressions : improvements).push(change);
  }
  // Biggest impact first: cases newly failing / newly passing.
  regressions.sort((x, y) => y.failingDelta - x.failingDelta || (x.to - x.from) - (y.to - y.from));
  improvements.sort((x, y) => y.failingDelta - x.failingDelta || (y.to - y.from) - (x.to - x.from));
  comparePairs.sort((x, y) => time(y.when) - time(x.when));

  const perAgent = new Map<string, RunLite[]>();
  for (const r of judged) {
    if (time(r.createdAt) < from) continue;
    (perAgent.get(r.agentKey) ?? perAgent.set(r.agentKey, []).get(r.agentKey)!).push(r);
  }
  const agentsByFailing: AgentResults[] = [...perAgent.entries()].map(([key, runs]) => {
    const last = runs[runs.length - 1];
    return {
      agentKey: key, agentName: agentName(key), pass: round(passRateOf(last)!), failed: last.stats?.failed ?? 0,
      total: last.stats?.total ?? (last.stats?.passed ?? 0) + (last.stats?.failed ?? 0), errored: last.stats?.errored ?? 0,
      runs: runs.length, benchmarks: new Set(runs.map((r) => r.benchmarkId)).size,
      trend: runs.slice(-12).map((r) => round(passRateOf(r)!)), lastRunAt: last.createdAt, lastRunId: last.id, lastBenchmarkId: last.benchmarkId,
    };
  }).sort((x, y) => y.failed - x.failed || x.pass - y.pass);

  const latest: LatestRun[] = [...recent].reverse().slice(0, 8).map((r) => {
    const rate = passRateOf(r);
    return {
      runId: r.id, benchmarkId: r.benchmarkId, agentName: agentName(r.agentKey), benchmarkName: benchmarkName(r.benchmarkId), status: r.status,
      pass: rate === null ? null : round(rate), total: r.stats?.total ?? null, failed: rate === null ? null : r.stats?.failed ?? 0,
      errored: r.stats?.errored ?? null, createdAt: r.createdAt,
    };
  });

  // "running" with no sign of life for two days: nothing is executing it.
  const stuckRuns = byTime.filter((r) => r.status === 'running' && now - Math.max(time(r.heartbeatAt), time(r.createdAt)) > STUCK_AFTER_HOURS * 3_600_000);

  const perBenchmark = new Map<string, RunLite[]>();
  for (const r of recent) {
    if (!r.benchmarkId) continue;
    (perBenchmark.get(r.benchmarkId) ?? perBenchmark.set(r.benchmarkId, []).get(r.benchmarkId)!).push(r);
  }
  const topBenchmarks: BenchmarkResults[] = [...perBenchmark.entries()].map(([id, runs]) => {
    const rates = runs.filter((r) => r.status === 'completed').map(passRateOf).filter((x): x is number => x !== null);
    return {
      benchmarkId: id, benchmarkName: benchmarkName(id), cases: opts.benchmarkCases?.[id] ?? null, runs: runs.length,
      agents: new Set(runs.map((r) => r.agentKey)).size,
      lastPass: rates.length ? round(rates[rates.length - 1]) : null, bestPass: rates.length ? round(Math.max(...rates)) : null,
    };
  }).sort((x, y) => y.runs - x.runs);

  return {
    window: { days, from: new Date(from).toISOString(), to: new Date(now).toISOString() },
    runs: recent.length,
    agents: new Set(recent.map((r) => r.agentKey)).size,
    statuses,
    cases,
    passRate: cases.judged > 0 ? Math.round((1000 * cases.passed) / cases.judged) / 10 : null,
    runsPerDay,
    regressions,
    improvements,
    agentsByFailing: agentsByFailing.slice(0, 10),
    latest,
    stuck: { count: stuckRuns.length, olderThanHours: STUCK_AFTER_HOURS, runIds: stuckRuns.slice(-5).map((r) => r.id) },
    comparePairs: comparePairs.slice(0, 8),
    benchmarks: {
      total: Object.keys(opts.benchmarkCases ?? {}).length,
      ranInWindow: perBenchmark.size,
      testCases: opts.testCases ?? 0,
      top: topBenchmarks.slice(0, 6),
    },
  };
}
