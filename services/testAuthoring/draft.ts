/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Test-case draft — the ONE schema every test-authoring surface ends in
 * (UI chat card, CLI, the coding-agent skill, the SDK emitter).
 *
 * A draft is a proposal. Nothing here saves; a human confirms the expectation
 * by pressing Save (UI), answering `y` (CLI) or passing the draft file
 * explicitly (`--draft`). `validateDraft` is what every surface runs first.
 */

import { SOURCE_TRACE_LABEL } from '@/services/traces/testCaseFromTrace';
import type { TraceBrief } from './traceBrief';

export type DraftCheck =
  /** The agent must call this tool. */
  | { kind: 'tool_called'; tool: string }
  /** The agent's sources must include these ids. */
  | { kind: 'sources_include'; ids: string[] }
  /** The run must finish within this many milliseconds. */
  | { kind: 'max_latency_ms'; ms: number };

export interface DraftBenchmark {
  /** Existing benchmark id; absent when `isNew`. */
  id?: string;
  name: string;
  isNew?: boolean;
}

export interface TestCaseDraft {
  name: string;
  prompt: string;
  /** What a correct answer looks like — the human's words, never the agent's answer by default. */
  expectedOutcomes: string[];
  checks: DraftCheck[];
  benchmark: DraftBenchmark | null;
  sourceTraceId: string;
  sourceSpanId?: string;
}

export interface DraftIssue {
  level: 'error' | 'warning';
  code:
    | 'missing_name' | 'missing_prompt' | 'missing_expectation' | 'missing_benchmark_name'
    | 'ungrounded_tool' | 'ungrounded_id' | 'echoes_agent_answer' | 'bad_latency' | 'unknown_benchmark';
  message: string;
}

const NAME_MAX = 80;
const OUTCOME_MAX = 400;
const OUTCOMES_MAX = 5;

/**
 * Coerce whatever a model / a file / a form produced into a draft. Unknown
 * check kinds and malformed values are dropped, never guessed. Provenance
 * (`sourceTraceId`, `sourceSpanId`) and the default prompt always come from
 * the brief, not from the author of `raw`.
 */
export function normalizeDraft(raw: unknown, brief: Pick<TraceBrief, 'traceId' | 'question' | 'sourceSpanId'>): TestCaseDraft {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const prompt = text(r.prompt) || brief.question || '';
  const outcomesRaw = Array.isArray(r.expectedOutcomes) ? r.expectedOutcomes : r.expected !== undefined ? [r.expected] : [];
  const expectedOutcomes = outcomesRaw.map((o) => text(o).slice(0, OUTCOME_MAX)).filter(Boolean).slice(0, OUTCOMES_MAX);

  const checks: DraftCheck[] = [];
  for (const c of Array.isArray(r.checks) ? r.checks : []) {
    if (!c || typeof c !== 'object') continue;
    const k = (c as any).kind;
    if (k === 'tool_called' && text((c as any).tool)) {
      const tool = text((c as any).tool);
      if (!checks.some((x) => x.kind === 'tool_called' && x.tool === tool)) checks.push({ kind: 'tool_called', tool });
    } else if (k === 'sources_include') {
      const ids = (Array.isArray((c as any).ids) ? (c as any).ids : []).map(text).filter(Boolean);
      if (ids.length) checks.push({ kind: 'sources_include', ids: Array.from(new Set<string>(ids)) });
    } else if (k === 'max_latency_ms') {
      const n = Number((c as any).ms);
      if (Number.isFinite(n)) checks.push({ kind: 'max_latency_ms', ms: Math.round(n) });
    }
  }

  let benchmark: DraftBenchmark | null = null;
  const b = r.benchmark;
  if (b && typeof b === 'object') {
    const id = text((b as any).id);
    const name = text((b as any).name);
    if (id && !(b as any).isNew) benchmark = { id, name: name || id };
    else if (name) benchmark = { name, isNew: true };
  }

  return {
    name: (text(r.name) || defaultDraftName(prompt, brief.traceId)).slice(0, NAME_MAX),
    prompt,
    expectedOutcomes,
    checks,
    benchmark,
    sourceTraceId: brief.traceId,
    // The span is only the source while the prompt is still the trace's own.
    ...(brief.sourceSpanId && prompt.trim() === (brief.question ?? '').trim() ? { sourceSpanId: brief.sourceSpanId } : {}),
  };
}

/** `refund-time-after-return` from "How long does a refund take after return?"; falls back to the trace id. */
export function defaultDraftName(prompt: string, traceId: string): string {
  const STOP = new Set(['a', 'an', 'the', 'is', 'are', 'do', 'does', 'did', 'to', 'of', 'for', 'in', 'on', 'my', 'me', 'i', 'it', 'and', 'or', 'how', 'what', 'why', 'when', 'can', 'you', 'please', 'with', 'this', 'that']);
  const words = prompt.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w)).slice(0, 5);
  return words.length >= 2 ? words.join('-') : `from-trace-${traceId.slice(0, 8)}`;
}

/**
 * Check a draft against the trace it came from. Errors BLOCK saving;
 * warnings are shown on the card and need the human's eye.
 *
 * `answerConfirmedCorrect` = the human said, in so many words, that the
 * agent's answer was right. Only then may the expectation repeat that answer:
 * otherwise an echoed answer is an ERROR, not a warning — the rule is "never
 * silently", and a warning does not enforce a rule. (The check is lexical: it
 * catches a copied answer, not a paraphrase — the card, which the human reads
 * before Save, is what catches those.)
 *
 * `knownBenchmarkIds` = the benchmarks the person can actually save into. A
 * draft that names any other id is blocked (a model must not pick a target
 * the person never saw).
 */
export function validateDraft(
  draft: TestCaseDraft,
  brief?: Pick<TraceBrief, 'answer' | 'tools' | 'retrievedIds'>,
  opts: { answerConfirmedCorrect?: boolean; knownBenchmarkIds?: string[] } = {},
): DraftIssue[] {
  const issues: DraftIssue[] = [];
  if (!draft.name.trim()) issues.push({ level: 'error', code: 'missing_name', message: 'Give the test a name.' });
  if (!draft.prompt.trim()) issues.push({ level: 'error', code: 'missing_prompt', message: 'The prompt is empty — the trace recorded no user input. Type the request to replay.' });
  if (draft.expectedOutcomes.length === 0) issues.push({ level: 'error', code: 'missing_expectation', message: 'Say what a correct answer looks like.' });
  if (draft.benchmark?.isNew && !draft.benchmark.name.trim()) issues.push({ level: 'error', code: 'missing_benchmark_name', message: 'Name the new benchmark.' });
  if (opts.knownBenchmarkIds && draft.benchmark?.id && !opts.knownBenchmarkIds.includes(draft.benchmark.id)) {
    issues.push({ level: 'error', code: 'unknown_benchmark', message: `"${draft.benchmark.name}" is not one of your benchmarks. Pick the benchmark under Edit details.` });
  }

  for (const c of draft.checks) {
    if (c.kind === 'max_latency_ms' && !(c.ms > 0)) issues.push({ level: 'error', code: 'bad_latency', message: 'The latency bound must be a positive number of milliseconds.' });
    if (!brief) continue;
    if (c.kind === 'tool_called' && !brief.tools.some((t) => t.name === c.tool)) {
      issues.push({ level: 'warning', code: 'ungrounded_tool', message: `The tool "${c.tool}" was not called in this trace.` });
    }
    if (c.kind === 'sources_include') {
      const missing = c.ids.filter((id) => !brief.retrievedIds.includes(id));
      if (missing.length) issues.push({ level: 'warning', code: 'ungrounded_id', message: `Not among the ids this trace retrieved: ${missing.join(', ')}.` });
    }
  }

  if (brief?.answer && !opts.answerConfirmedCorrect && draft.expectedOutcomes.some((o) => echoes(o, brief.answer!))) {
    issues.push({ level: 'error', code: 'echoes_agent_answer', message: 'The expectation repeats what the agent answered in this trace. Confirm that answer was correct, or change the expectation.' });
  }
  return issues;
}

/**
 * True when `outcome` is (nearly) the agent's own answer: at least 80% of its
 * words appear in the answer AND it states no number the answer lacks ("10
 * business days" against an answer of "5 business days" is a correction, not
 * an echo).
 */
export function echoes(outcome: string, answer: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const o = norm(outcome);
  const a = new Set(norm(answer));
  if (o.length < 4 || a.size === 0) return false;
  if (o.some((w) => /^\d+$/.test(w) && !a.has(w))) return false;
  const shared = o.filter((w) => a.has(w)).length;
  return shared / o.length >= 0.8;
}

/** One line per check, as shown on the draft card and written into judge-read outcomes. */
export function describeCheck(c: DraftCheck): string {
  if (c.kind === 'tool_called') return `Calls the ${c.tool} tool`;
  if (c.kind === 'sources_include') return `Uses source${c.ids.length === 1 ? '' : 's'} ${c.ids.join(', ')}`;
  return `Finishes within ${c.ms >= 1000 ? `${Math.round(c.ms / 100) / 10} s` : `${c.ms} ms`}`;
}

/** The storage payload of a draft (`POST /api/storage/test-cases`). */
export interface TestCaseCreateInput {
  name: string;
  description: string;
  labels: string[];
  initialPrompt: string;
  context: [];
  expectedOutcomes: string[];
  expected?: { ids: string[] };
  isPromoted: true;
  sourceTraceId: string;
  sourceSpanId?: string;
}

/**
 * The stored test case for a draft. Tool and source checks are also written as
 * expected outcomes (the judge reads them) and source ids as `expected.ids`
 * (deterministic retrieval evaluators read those). A latency bound is not
 * written into a stored case — only the SDK file can assert it today.
 */
export function draftToTestCaseInput(draft: TestCaseDraft): TestCaseCreateInput {
  const ids = Array.from(new Set(draft.checks.flatMap((c) => (c.kind === 'sources_include' ? c.ids : []))));
  const checkOutcomes = draft.checks.filter((c) => c.kind !== 'max_latency_ms').map((c) => `${describeCheck(c)}.`);
  return {
    name: draft.name.trim(),
    description: `Created from trace ${draft.sourceTraceId}`,
    labels: [SOURCE_TRACE_LABEL],
    initialPrompt: draft.prompt.trim(),
    context: [],
    expectedOutcomes: [...draft.expectedOutcomes.map((o) => o.trim()), ...checkOutcomes],
    ...(ids.length ? { expected: { ids } } : {}),
    isPromoted: true,
    sourceTraceId: draft.sourceTraceId,
    ...(draft.sourceSpanId ? { sourceSpanId: draft.sourceSpanId } : {}),
  };
}

/**
 * The SDK test for a draft: the judge call carries the expectation, each check
 * is a real assertion. Unlike the `--emit` stub (which fails until edited),
 * this file is complete — the human already confirmed the expectation.
 */
export function draftToEvalFile(draft: TestCaseDraft, language: 'esm' | 'cjs' = 'esm'): string {
  const importLine = language === 'esm'
    ? "import { test } from '@opensearch-project/agent-health';"
    : "const { test } = require('@opensearch-project/agent-health');";
  const lines: string[] = [];
  for (const c of draft.checks) {
    if (c.kind === 'tool_called') lines.push(`  expect(result.trajectory).to.haveCalledTool(${JSON.stringify(c.tool)});`);
    else if (c.kind === 'max_latency_ms') lines.push(`  expect(result).to.haveCompletedWithin(${c.ms});`);
    else for (const id of c.ids) lines.push(`  expect(JSON.stringify(result.trajectory)).to.include(${JSON.stringify(id)}); // source ${id}`);
  }
  for (const o of draft.expectedOutcomes) lines.push(`  await judge(result, ${JSON.stringify(o)});`);
  return `/*
 * Test case written from trace ${draft.sourceTraceId}.
 * Run with: npx @opensearch-project/agent-health benchmark -f <this file> -a <agent>
 */

${importLine}

test(${JSON.stringify(draft.name)}, {
  prompt: ${JSON.stringify(draft.prompt)},
  labels: [${JSON.stringify(SOURCE_TRACE_LABEL)}],
}, async ({ agent, judge, expect }) => {
  const result = await agent.run();
${lines.join('\n')}
});
`;
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}
