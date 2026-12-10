/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Overview — "Needs you": ONE ranked list of what wants a decision, built
 * from the results summary and the production summary together. Pure.
 *
 * The order is fixed and stated on the page: regressions, calls that fail in
 * production, common questions with no similar test, the lowest pass rate,
 * stuck runs, work that could not be judged, data that was not captured,
 * slow runs. Every item carries the evidence it was made from and one
 * primary action.
 */

import type { ProductionSummary } from './productionSummary';
import type { ResultsSummary } from './resultsSummary';

export type FindingGroup = 'results' | 'production' | 'setup';

export interface FindingAction {
  label: string;
  /** `link` = an existing page (already filtered); `chat` = the test chat on a trace; `ask` = a question for the assistant. */
  kind: 'link' | 'chat' | 'ask';
  /** Path for `link` / `chat`; the question for `ask`. */
  to: string;
}

export interface Finding {
  id: string;
  group: FindingGroup;
  tone: 'results' | 'error' | 'production' | 'setup';
  kind: string;
  title: string;
  why: string;
  actions: FindingAction[];
}

const enc = encodeURIComponent;
export const overviewLinks = {
  compare: (benchmarkId: string, runIds: string[]) => `/compare/${enc(benchmarkId)}?runs=${runIds.map(enc).join(',')}`,
  report: (benchmarkId: string | undefined, runId: string) =>
    benchmarkId ? `/evaluations/benchmarks/${enc(benchmarkId)}/runs/${enc(runId)}/inspect` : `/evaluations/runs/${enc(runId)}/inspect`,
  trace: (traceId: string) => `/agent-traces?traceId=${enc(traceId)}`,
  testChat: (traceId: string) => `/agent-traces?traceId=${enc(traceId)}&newTest=1`,
  runs: () => '/evaluations/runs',
  traces: () => '/agent-traces',
  benchmark: (benchmarkId: string) => `/evaluations/benchmarks/${enc(benchmarkId)}`,
};

/** A tool that fails often enough to be worth a test: at least this many calls and this error rate. */
export const FAILING_TOOL = { minCalls: 20, minErrorPct: 5 } as const;
/** "Slow" is reported only when at most this share of the sampled traces ran longer than ten minutes. */
export const SLOW_IS_AN_EXCEPTION = 0.25;
/** A question asked in at least this many traces is "asked often". */
export const COMMON_QUESTION_MIN_TRACES = 3;

export function buildFindings(results: ResultsSummary | null, production: ProductionSummary | null): Finding[] {
  const out: Finding[] = [];

  // 1. Regressions — biggest first (the summary already sorted them by cases newly failing).
  for (const r of (results?.regressions ?? []).slice(0, 3)) {
    const noisy = r.sameDay.runs > 2 && r.sameDay.max - r.sameDay.min >= r.from - r.to;
    out.push({
      id: `regression:${r.runId}`, group: 'results', tone: 'results', kind: 'Results · regressed',
      title: `${r.agentName} dropped ${r.from}% → ${r.to}% on ${r.benchmarkName}`,
      why: `${r.failingDelta} more case${r.failingDelta === 1 ? '' : 's'} failing than the run before (${r.cases} judged).` +
        (noisy ? ` Its ${r.sameDay.runs} runs that day ranged ${r.sameDay.min}–${r.sameDay.max}%, so part of this may be run-to-run noise.` : ''),
      actions: [
        { label: 'Compare the two runs', kind: 'link', to: overviewLinks.compare(r.benchmarkId, [r.prevRunId, r.runId]) },
        { label: 'Open the report', kind: 'link', to: overviewLinks.report(r.benchmarkId, r.runId) },
      ],
    });
  }

  // 2. Calls that fail in production.
  const failing = (production?.tools ?? [])
    .filter((t) => t.calls >= FAILING_TOOL.minCalls && t.errorPct >= FAILING_TOOL.minErrorPct)
    .sort((a, b) => b.errorPct - a.errorPct)[0];
  if (failing) {
    out.push({
      id: `tool:${failing.tool}`, group: 'production', tone: 'error', kind: 'Production · fails often',
      title: `${failing.tool} fails in ${failing.errors} of ${failing.calls} calls (${failing.errorPct}%)`,
      why: `Used in ${failing.traces} of the ${production!.sample.traces} sampled traces. A test from one failed call pins what the agent should do when it fails.`,
      actions: [
        ...(failing.errorTraceId ? [{ label: 'Write this test →', kind: 'chat' as const, to: overviewLinks.testChat(failing.errorTraceId) }, { label: 'See the failed call', kind: 'link' as const, to: overviewLinks.trace(failing.errorTraceId) }] : []),
      ],
    });
  }

  // 3. Common questions with no similar test.
  for (const q of (production?.questions.top ?? []).filter((x) => !x.similarTest && x.traces >= COMMON_QUESTION_MIN_TRACES).slice(0, 2)) {
    out.push({
      id: `question:${q.exampleTraceId}`, group: 'production', tone: 'production', kind: 'Production · asked often, no similar test',
      title: `“${q.question.length > 90 ? `${q.question.slice(0, 90)}…` : q.question}” — asked in ${q.traces} traces (${q.sharePct}%)`,
      why: `No test case has a nearly identical prompt.${q.withErrors ? ` ${q.withErrors} of those traces had a failed call.` : ''} Grouped by wording, so this is a candidate, not a coverage verdict.`,
      actions: [
        { label: 'Write this test →', kind: 'chat', to: overviewLinks.testChat(q.exampleTraceId) },
        { label: 'See a trace', kind: 'link', to: overviewLinks.trace(q.exampleTraceId) },
      ],
    });
  }

  // 4. The agent with the most failing cases.
  const lowest = results?.agentsByFailing[0];
  if (lowest && lowest.failed > 0) {
    out.push({
      id: `agent:${lowest.agentKey}`, group: 'results', tone: 'results', kind: 'Results · most failing cases',
      title: `${lowest.agentName} passes ${lowest.pass}% — ${lowest.failed} of ${lowest.total} cases failing`,
      why: `${lowest.errored ? `${lowest.errored} more errored (not counted as failed). ` : ''}Latest run ${lowest.lastRunAt.slice(0, 10)}; ${lowest.runs} run${lowest.runs === 1 ? '' : 's'} in the window.`,
      actions: [
        { label: 'Open the report', kind: 'link', to: overviewLinks.report(lowest.lastBenchmarkId, lowest.lastRunId) },
        { label: 'Why is it failing?', kind: 'ask', to: `Why is ${lowest.agentName} failing in its latest run?` },
      ],
    });
  }

  // 5. Stuck runs.
  if (results && results.stuck.count > 0) {
    out.push({
      id: 'stuck', group: 'setup', tone: 'setup', kind: 'Runs · stuck',
      title: `${results.stuck.count} run${results.stuck.count === 1 ? ' has' : 's have'} shown “running” for more than ${results.stuck.olderThanHours / 24} days`,
      why: 'No executor has reported on them since. They hold their cases as pending.',
      actions: [{ label: 'Review the runs', kind: 'link', to: overviewLinks.runs() }],
    });
  }

  // 6. Could not be judged.
  if (results && results.cases.errored + results.cases.notRun > 0) {
    out.push({
      id: 'unjudged', group: 'results', tone: 'setup', kind: 'Results · could not be judged',
      title: `${results.cases.errored} case${results.cases.errored === 1 ? '' : 's'} errored and ${results.cases.notRun} did not run`,
      why: 'Errored is not failed: the agent or the judge broke before a verdict. They are left out of the pass rate.',
      actions: [{ label: 'Open the runs', kind: 'link', to: overviewLinks.runs() }],
    });
  }

  // 7. Not captured.
  if (production && production.sample.traces > 0 && production.notCaptured.answer > 0) {
    out.push({
      id: 'not-captured', group: 'production', tone: 'setup', kind: 'Production · not captured',
      title: `Answer not captured in ${production.notCaptured.answer} of ${production.sample.traces} traces`,
      why: 'Those traces can seed a prompt, but nobody can say whether the answer was right. Shown as “not captured”, never as empty.',
      actions: [{ label: 'Open traces', kind: 'link', to: overviewLinks.traces() }],
    });
  }

  // 8. Slow — only when long runs are the exception. Where most runs are long (agents that work for hours), length is not a finding.
  if (production && production.duration.overTenMin > 0 && production.duration.overTenMin / production.sample.traces <= SLOW_IS_AN_EXCEPTION) {
    out.push({
      id: 'slow', group: 'production', tone: 'production', kind: 'Production · slow',
      title: `${production.duration.overTenMin} of ${production.sample.traces} traces ran longer than 10 minutes`,
      why: 'A test with a time bound would catch this getting worse.',
      actions: production.duration.slowTraceId
        ? [{ label: 'Write this test →', kind: 'chat', to: overviewLinks.testChat(production.duration.slowTraceId) }, { label: 'See the trace', kind: 'link', to: overviewLinks.trace(production.duration.slowTraceId) }]
        : [{ label: 'Open traces', kind: 'link', to: overviewLinks.traces() }],
    });
  }

  return out;
}
