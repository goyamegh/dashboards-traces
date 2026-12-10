/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Overview — what a sample of production traces says, and what it suggests
 * testing: which questions are asked most and have no similar test, which
 * calls are common or failing, how long runs take, and what the traces did
 * not capture.
 *
 * Pure and deterministic — no model. It works on whatever spans it is given
 * and reports that as a SAMPLE (`sample.truncated` when the read was capped);
 * every number is "of the sample".
 *
 * Honest limits, stated where they show:
 *   - questions are grouped by WORDING (shared two-word runs), so paraphrases
 *     land in different groups;
 *   - "similar test" means a test case whose prompt is nearly the same text,
 *     or one created from a trace of the group — a candidate for a missing
 *     test, not a coverage verdict;
 *   - a trace with no captured question / answer / tokens is counted under
 *     `notCaptured` and left out of the figures that need it.
 */

import type { Span } from '@/types';
import { buildTraceBrief, isToolSpan, spanError, toolName } from '@/services/testAuthoring/traceBrief';

export interface QuestionGroup {
  /** The question of the group's first trace, trimmed. */
  question: string;
  traces: number;
  /** Share of the traces that have a question, 0–100. */
  sharePct: number;
  /** A test case with nearly the same prompt, or one created from a trace of this group. */
  similarTest: boolean;
  withErrors: number;
  /** A trace to open (and to start the test chat from). */
  exampleTraceId: string;
}

export interface ToolSummary {
  tool: string;
  calls: number;
  traces: number;
  tracesPct: number;
  errors: number;
  /** One decimal, 0–100. */
  errorPct: number;
  p50Ms: number | null;
  p95Ms: number | null;
  /** A trace where this call failed. */
  errorTraceId?: string;
}

export interface ProductionSummary {
  sample: { traces: number; spans: number; from: string | null; to: string | null; truncated: boolean };
  agents: number;
  errors: { traces: number; tracesPct: number; calls: number };
  duration: { p50Ms: number | null; p95Ms: number | null; overTenMin: number; slowTraceId?: string };
  callsPerTrace: { p50: number | null; p95: number | null };
  notCaptured: { question: number; answer: number; tokens: number };
  tracesPerDay: Array<{ day: string; traces: number; withError: number }>;
  questions: { withQuestion: number; groups: number; askedOnce: number; withSimilarTest: number; top: QuestionGroup[] };
  tools: ToolSummary[];
}

export interface TestCasePrompt {
  prompt: string;
  sourceTraceId?: string;
}

/** Two questions belong to one group at this word-pair overlap. */
export const SAME_QUESTION_JACCARD = 0.5;
/** A test case prompt is "similar" to a group's question at this overlap. */
export const SIMILAR_TEST_JACCARD = 0.6;
const MAX_WORDS = 60;

/** The set of consecutive word pairs of a text (lower-cased, punctuation dropped, words of 3+ letters, first 60). */
export function wordPairs(text: string): Set<string> {
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2).slice(0, MAX_WORDS);
  const out = new Set<string>();
  for (let i = 0; i < words.length - 1; i++) out.add(`${words[i]} ${words[i + 1]}`);
  if (words.length === 1) out.add(words[0]);
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared / (a.size + b.size - shared);
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((100 * part) / whole) : 0);

export function summarizeProduction(
  spans: Span[],
  testCases: TestCasePrompt[],
  opts: { days: number; now: number; truncated?: boolean; topQuestions?: number; topTools?: number } = { days: 7, now: Date.now() },
): ProductionSummary {
  const byTrace = new Map<string, Span[]>();
  const seen = new Set<string>();
  for (const s of spans) {
    // A span id is unique within its trace, not across traces.
    const key = `${s?.traceId}:${s?.spanId}`;
    if (!s || !s.traceId || !s.spanId || seen.has(key)) continue;
    seen.add(key);
    (byTrace.get(s.traceId) ?? byTrace.set(s.traceId, []).get(s.traceId)!).push(s);
  }

  const traces = [...byTrace.entries()].map(([traceId, list]) => {
    const brief = buildTraceBrief(list, { traceId, maxCalls: 2 });
    return { traceId, brief, pairs: wordPairs(brief.question ?? ''), toolSpans: list.filter(isToolSpan), agent: String(list[0]?.attributes?.['service.name'] ?? '') };
  });
  const withQuestion = traces.filter((t) => t.brief.question);
  const withError = traces.filter((t) => t.brief.errors.length > 0);

  // Questions: greedy grouping by wording, largest group first.
  const groups: Array<{ rep: (typeof traces)[number]; members: typeof traces }> = [];
  for (const t of withQuestion) {
    const g = groups.find((x) => jaccard(x.rep.pairs, t.pairs) >= SAME_QUESTION_JACCARD);
    if (g) g.members.push(t); else groups.push({ rep: t, members: [t] });
  }
  groups.sort((a, b) => b.members.length - a.members.length);
  const casePairs = testCases.filter((c) => c.prompt).map((c) => wordPairs(c.prompt));
  const linkedTraces = new Set(testCases.map((c) => c.sourceTraceId).filter(Boolean) as string[]);
  const similar = (g: (typeof groups)[number]) =>
    g.members.some((m) => linkedTraces.has(m.traceId)) || casePairs.some((p) => jaccard(p, g.rep.pairs) >= SIMILAR_TEST_JACCARD);
  const similarFlags = groups.map(similar);

  // Calls.
  const tools = new Map<string, { calls: number; errors: number; traces: Set<string>; ms: number[]; errorTraceId?: string }>();
  for (const t of traces) {
    for (const s of t.toolSpans) {
      const name = toolName(s);
      const e = tools.get(name) ?? { calls: 0, errors: 0, traces: new Set<string>(), ms: [] };
      e.calls++;
      e.traces.add(t.traceId);
      if (spanError(s) !== undefined) { e.errors++; e.errorTraceId ??= t.traceId; }
      const d = Date.parse(s.endTime) - Date.parse(s.startTime);
      if (Number.isFinite(d) && d >= 0) e.ms.push(d);
      tools.set(name, e);
    }
  }

  const durations = traces.map((t) => t.brief.durationMs).filter((d): d is number => d !== null);
  const slow = traces.filter((t) => (t.brief.durationMs ?? 0) > 600_000).sort((a, b) => (b.brief.durationMs ?? 0) - (a.brief.durationMs ?? 0));
  const starts = traces.map((t) => t.brief.startedAt).filter(Boolean).sort() as string[];
  const perDay = new Map<string, { traces: number; withError: number }>();
  for (const t of traces) {
    const day = (t.brief.startedAt ?? '').slice(0, 10);
    if (!day) continue;
    const e = perDay.get(day) ?? { traces: 0, withError: 0 };
    e.traces++;
    if (t.brief.errors.length) e.withError++;
    perDay.set(day, e);
  }

  return {
    sample: { traces: traces.length, spans: seen.size, from: starts[0] ?? null, to: starts[starts.length - 1] ?? null, truncated: !!opts.truncated },
    agents: new Set(traces.map((t) => t.agent).filter(Boolean)).size,
    errors: { traces: withError.length, tracesPct: pct(withError.length, traces.length), calls: [...tools.values()].reduce((a, t) => a + t.errors, 0) },
    duration: { p50Ms: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95), overTenMin: slow.length, ...(slow[0] ? { slowTraceId: slow[0].traceId } : {}) },
    callsPerTrace: { p50: percentile(traces.map((t) => t.brief.callsTotal), 0.5), p95: percentile(traces.map((t) => t.brief.callsTotal), 0.95) },
    notCaptured: {
      question: traces.length - withQuestion.length,
      answer: traces.filter((t) => !t.brief.answer).length,
      tokens: traces.filter((t) => t.brief.tokens.input === null && t.brief.tokens.output === null).length,
    },
    tracesPerDay: Array.from({ length: opts.days }, (_, i) => {
      const day = new Date(opts.now - (opts.days - 1 - i) * 86_400_000).toISOString().slice(0, 10);
      return { day, traces: perDay.get(day)?.traces ?? 0, withError: perDay.get(day)?.withError ?? 0 };
    }),
    questions: {
      withQuestion: withQuestion.length,
      groups: groups.length,
      askedOnce: groups.filter((g) => g.members.length === 1).length,
      withSimilarTest: groups.reduce((a, g, i) => a + (similarFlags[i] ? g.members.length : 0), 0),
      top: groups.slice(0, opts.topQuestions ?? 6).map((g, i) => ({
        question: (g.rep.brief.question ?? '').replace(/\s+/g, ' ').slice(0, 140),
        traces: g.members.length,
        sharePct: pct(g.members.length, withQuestion.length),
        similarTest: similarFlags[i],
        withErrors: g.members.filter((m) => m.brief.errors.length > 0).length,
        exampleTraceId: (g.members.find((m) => m.brief.answer) ?? g.rep).traceId,
      })),
    },
    tools: [...tools.entries()].sort((a, b) => b[1].calls - a[1].calls).slice(0, opts.topTools ?? 8).map(([tool, e]) => ({
      tool, calls: e.calls, traces: e.traces.size, tracesPct: pct(e.traces.size, traces.length), errors: e.errors,
      errorPct: Math.round((1000 * e.errors) / e.calls) / 10, p50Ms: percentile(e.ms, 0.5), p95Ms: percentile(e.ms, 0.95),
      ...(e.errorTraceId ? { errorTraceId: e.errorTraceId } : {}),
    })),
  };
}
