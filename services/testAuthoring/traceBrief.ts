/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Trace brief — the ONE compact, LLM-ready summary of a trace that every
 * test-authoring surface starts from (UI chat, CLI, the coding-agent skill,
 * the SDK emitter): what the user asked, what the agent answered, the calls
 * it made (trimmed arguments / results), the ids it retrieved, its reasoning,
 * timings, token usage and errors.
 *
 * Pure and isomorphic (browser + server): no I/O, no dependence on span
 * order. Agent-agnostic — only OTel GenAI semconv, OpenInference and the
 * attribute shapes the trace views already read.
 *
 * Missing data is `null` / listed in `notCaptured` and rendered as
 * "not captured" — never 0, never an empty string that looks like a value.
 */

import type { Span } from '@/types';
import { extractTestCaseSeedFromTrace } from '@/services/traces/testCaseFromTrace';

// ─── shape ────────────────────────────────────────────────────────────────

export interface BriefCall {
  /** 1-based position among ALL tool calls of the trace (execution order). */
  i: number;
  tool: string;
  spanId?: string;
  /** Trimmed, single-line. Absent = not captured. */
  args?: string;
  /** Trimmed, single-line. Absent = not captured. */
  result?: string;
  durationMs: number | null;
  /** `unset` = the span carried no status; it is NOT a success claim. */
  status: 'ok' | 'error' | 'unset';
  error?: string;
}

export interface BriefToolRollup {
  name: string;
  calls: number;
  errors: number;
  totalMs: number | null;
}

export type BriefGap = 'question' | 'answer' | 'tool arguments' | 'tool results' | 'reasoning' | 'token usage' | 'duration';

export interface TraceBrief {
  traceId: string;
  /** `gen_ai.agent.name`, else `service.name`. */
  agent: string | null;
  startedAt: string | null;
  durationMs: number | null;
  question: string | null;
  /** Span the question was read from. */
  sourceSpanId?: string;
  answer: string | null;
  /** Tool calls, capped (head + tail + every errored call); see `callsOmitted`. */
  calls: BriefCall[];
  callsTotal: number;
  callsOmitted: number;
  /** Every tool of the trace, uncapped counts. */
  tools: BriefToolRollup[];
  llmCalls: number;
  models: string[];
  /** Document / record ids found in tool results and retrieval spans. */
  retrievedIds: string[];
  /** Trimmed reasoning / thinking snippets, in order. */
  reasoning: string[];
  tokens: { input: number | null; output: number | null };
  errors: Array<{ spanId: string; name: string; message: string }>;
  notCaptured: BriefGap[];
  spanCount: number;
}

export interface TraceBriefOptions {
  traceId?: string;
  serviceName?: string;
  /** Most tool calls listed individually (default 12). */
  maxCalls?: number;
  argChars?: number;
  resultChars?: number;
  questionChars?: number;
  answerChars?: number;
}

export const BRIEF_DEFAULTS = {
  maxCalls: 12,
  argChars: 160,
  resultChars: 240,
  questionChars: 800,
  answerChars: 1000,
  reasoningSnippets: 3,
  reasoningChars: 240,
  retrievedIds: 20,
  errors: 5,
} as const;

// ─── build ────────────────────────────────────────────────────────────────

const INFERENCE_OPS = new Set(['chat', 'text_completion', 'generate_content', 'completion']);

export function buildTraceBrief(spansIn: Span[], opts: TraceBriefOptions = {}): TraceBrief {
  const o = { ...BRIEF_DEFAULTS, ...opts };
  const spans = flatten(spansIn).filter((s) => s && s.spanId);
  const sorted = [...spans].sort((a, b) => (ms(a.startTime) - ms(b.startTime)) || a.spanId.localeCompare(b.spanId));
  const traceId = opts.traceId ?? sorted[0]?.traceId ?? '';

  const seed = extractTestCaseSeedFromTrace(sorted, opts.serviceName);
  const question = seed.prompt ? clip(seed.prompt, o.questionChars) : null;
  const answer = seed.agentOutput ? clip(seed.agentOutput, o.answerChars) : null;

  const toolSpans = sorted.filter(isToolSpan);
  const inference = sorted.filter(isInferenceSpan);

  let allCalls: BriefCall[] = toolSpans.map((s, idx) => callFromSpan(s, idx + 1, o));
  // No tool spans (many SDKs only emit the chat span): read the calls from the
  // message history of the last inference span.
  if (allCalls.length === 0) allCalls = callsFromMessages(inference, o);

  const tools = rollup(allCalls);
  const calls = capCalls(allCalls, o.maxCalls);

  const models = uniq(inference.map((s) => str(s.attributes?.['gen_ai.request.model'] ?? s.attributes?.['gen_ai.response.model'] ?? s.attributes?.['model'])).filter(Boolean));
  const tokens = sumTokens(inference.length ? inference : sorted);
  const reasoning = collectReasoning(inference, o.reasoningSnippets, o.reasoningChars);
  const retrievedIds = collectRetrievedIds(sorted, toolSpans, o.retrievedIds);
  const errors = collectErrors(sorted, o.errors);

  const starts = sorted.map((s) => ms(s.startTime)).filter((n) => n > 0);
  const ends = sorted.map((s) => ms(s.endTime)).filter((n) => n > 0);
  const durationMs = starts.length && ends.length ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : null;

  const agentSpan = sorted.find((s) => s.attributes?.['gen_ai.agent.name']);
  const agent = str(agentSpan?.attributes?.['gen_ai.agent.name']) || str(sorted[0]?.attributes?.['service.name']) || opts.serviceName || null;

  const notCaptured: BriefGap[] = [];
  if (!question) notCaptured.push('question');
  if (!answer) notCaptured.push('answer');
  if (allCalls.length > 0 && allCalls.every((c) => c.args === undefined)) notCaptured.push('tool arguments');
  if (allCalls.length > 0 && allCalls.every((c) => c.result === undefined)) notCaptured.push('tool results');
  if (reasoning.length === 0) notCaptured.push('reasoning');
  if (tokens.input === null && tokens.output === null) notCaptured.push('token usage');
  if (durationMs === null) notCaptured.push('duration');

  return {
    traceId,
    agent,
    startedAt: starts.length ? new Date(Math.min(...starts)).toISOString() : null,
    durationMs,
    question,
    ...(seed.sourceSpanId ? { sourceSpanId: seed.sourceSpanId } : {}),
    answer,
    calls,
    callsTotal: allCalls.length,
    callsOmitted: allCalls.length - calls.length,
    tools,
    llmCalls: inference.length,
    models,
    retrievedIds,
    reasoning,
    tokens,
    errors,
    notCaptured,
    spanCount: spans.length,
  };
}

// ─── render ───────────────────────────────────────────────────────────────

const NOT_CAPTURED = 'not captured';

/** The LLM-ready text of a brief. Deterministic; the same on every surface. */
export function renderTraceBrief(b: TraceBrief): string {
  const lines: string[] = [];
  lines.push(`# Trace brief ${b.traceId}`);
  lines.push(`Agent: ${b.agent ?? NOT_CAPTURED} · Took: ${formatMs(b.durationMs)} · LLM calls: ${b.llmCalls}${b.models.length ? ` (${b.models.join(', ')})` : ''} · Tokens: ${formatTokens(b.tokens)} · Spans: ${b.spanCount}`);
  lines.push('', '## User asked', b.question ?? `(${NOT_CAPTURED})`);
  lines.push('', '## Agent answered', b.answer ?? `(${NOT_CAPTURED})`);

  lines.push('', `## Tool calls (${b.callsTotal})`);
  if (b.callsTotal === 0) lines.push('(none recorded)');
  let prev = 0;
  for (const c of b.calls) {
    if (c.i - prev > 1) lines.push(`… ${c.i - prev - 1} call(s) omitted …`);
    prev = c.i;
    const status = c.status === 'error' ? ` ✗ ERROR${c.error ? `: ${c.error}` : ''}` : '';
    lines.push(`${c.i}. ${c.tool}(${c.args ?? NOT_CAPTURED}) → ${c.result ?? NOT_CAPTURED} [${formatMs(c.durationMs)}]${status}`);
  }
  if (b.callsTotal - prev > 0 && b.calls.length > 0) lines.push(`… ${b.callsTotal - prev} call(s) omitted …`);
  if (b.tools.length > 0) {
    lines.push('', 'Per tool: ' + b.tools.map((t) => `${t.name} ×${t.calls}${t.errors ? ` (${t.errors} errored)` : ''}`).join(', '));
  }

  lines.push('', '## Retrieved ids', b.retrievedIds.length ? b.retrievedIds.join(', ') : '(none found)');
  if (b.reasoning.length) {
    lines.push('', '## Reasoning (trimmed)');
    for (const r of b.reasoning) lines.push(`- ${r}`);
  }
  lines.push('', '## Errors');
  if (b.errors.length === 0) lines.push('(none recorded)');
  for (const e of b.errors) lines.push(`- ${e.name}: ${e.message}`);
  if (b.notCaptured.length) lines.push('', `Not captured in this trace: ${b.notCaptured.join(', ')}.`);
  return lines.join('\n');
}

export function formatMs(v: number | null): string {
  if (v === null) return NOT_CAPTURED;
  if (v < 1000) return `${Math.round(v)} ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(1)} s`;
  return `${Math.floor(v / 60_000)} min ${Math.round((v % 60_000) / 1000)} s`;
}

function formatTokens(t: TraceBrief['tokens']): string {
  if (t.input === null && t.output === null) return NOT_CAPTURED;
  return `${t.input ?? '—'} in / ${t.output ?? '—'} out`;
}

// ─── spans → calls ────────────────────────────────────────────────────────

export function isToolSpan(s: Span): boolean {
  const a = s.attributes || {};
  if (a['gen_ai.operation.name'] === 'execute_tool') return true;
  if (a['openinference.span.kind'] === 'TOOL') return true;
  if (a['gen_ai.tool.name'] && !INFERENCE_OPS.has(String(a['gen_ai.operation.name'] ?? ''))) return true;
  return /^(execute_tool|tool\.execute)\b/i.test(s.name || '');
}

function isInferenceSpan(s: Span): boolean {
  const a = s.attributes || {};
  const op = a['gen_ai.operation.name'];
  if (typeof op === 'string') return INFERENCE_OPS.has(op);
  if (a['openinference.span.kind'] === 'LLM') return true;
  if (a['gen_ai.tool.name']) return false;
  return !!a['gen_ai.request.model'] && !a['gen_ai.agent.name'];
}

export function toolName(s: Span): string {
  const a = s.attributes || {};
  const named = str(a['gen_ai.tool.name'] ?? a['tool.name'] ?? a['tool_name']);
  if (named) return named;
  const m = /^(?:execute_tool|tool\.execute)\s+(\S+)/i.exec(s.name || '');
  return m ? m[1] : (s.name || 'tool');
}

const ARG_KEYS = ['gen_ai.tool.call.arguments', 'gen_ai.tool.input', 'tool.parameters', 'tool.input', 'tool_input', 'input.value', 'full_command'];
const RESULT_KEYS = ['gen_ai.tool.call.result', 'gen_ai.tool.output', 'tool.output', 'tool_output', 'output.value'];

function callFromSpan(s: Span, i: number, o: { argChars: number; resultChars: number }): BriefCall {
  const a = s.attributes || {};
  const rawArgs = firstPresent(a, ARG_KEYS);
  let rawResult = firstPresent(a, RESULT_KEYS);
  if (rawResult === undefined) {
    for (const ev of s.events || []) {
      if (/tool\.(output|result)|gen_ai\.tool\.message/.test(ev.name || '')) {
        rawResult = ev.attributes?.['output'] ?? ev.attributes?.['content'] ?? ev.attributes?.['result'];
        if (rawResult !== undefined) break;
      }
    }
  }
  const error = spanError(s);
  const status: BriefCall['status'] = error !== undefined || s.status === 'ERROR' ? 'error' : s.status === 'OK' ? 'ok' : 'unset';
  return {
    i,
    tool: toolName(s),
    spanId: s.spanId,
    ...(rawArgs !== undefined ? { args: oneLine(rawArgs, o.argChars) } : {}),
    ...(rawResult !== undefined ? { result: oneLine(unwrapToolResult(rawResult), o.resultChars) } : {}),
    durationMs: spanDuration(s),
    status,
    ...(status === 'error' ? { error: error || 'span status ERROR' } : {}),
  };
}

/** Tool calls recorded only as message parts (`tool_call` / `tool_call_response`) on an inference span. */
function callsFromMessages(inference: Span[], o: { argChars: number; resultChars: number }): BriefCall[] {
  const calls: BriefCall[] = [];
  const byId = new Map<string, BriefCall>();
  const seen = new Set<string>();
  const add = (name: string, args: unknown, id?: string) => {
    const key = id ?? `${name}:${JSON.stringify(args)}`;
    if (seen.has(key)) return;
    seen.add(key);
    const call: BriefCall = { i: calls.length + 1, tool: name, ...(args !== undefined ? { args: oneLine(args, o.argChars) } : {}), durationMs: null, status: 'unset' };
    calls.push(call);
    if (id) byId.set(id, call);
  };
  for (const s of inference) {
    for (const key of ['gen_ai.input.messages', 'gen_ai.output.messages']) {
      for (const msg of messageList(s.attributes?.[key])) {
        const parts = Array.isArray(msg?.parts) ? msg.parts : Array.isArray(msg?.content) ? msg.content : [];
        for (const p of parts) {
          if (!p || typeof p !== 'object') continue;
          if (p.type === 'tool_call' || p.type === 'tool_use') add(str(p.name) || 'tool', p.arguments ?? p.input, p.id ? String(p.id) : undefined);
          else if ((p.type === 'tool_call_response' || p.type === 'tool_result') && p.id && byId.has(String(p.id))) {
            const call = byId.get(String(p.id))!;
            if (call.result === undefined) call.result = oneLine(unwrapToolResult(p.result ?? p.response ?? p.content), o.resultChars);
          }
        }
      }
    }
  }
  return calls;
}

function rollup(calls: BriefCall[]): BriefToolRollup[] {
  const m = new Map<string, BriefToolRollup>();
  for (const c of calls) {
    const r = m.get(c.tool) ?? { name: c.tool, calls: 0, errors: 0, totalMs: null };
    r.calls += 1;
    if (c.status === 'error') r.errors += 1;
    if (c.durationMs !== null) r.totalMs = (r.totalMs ?? 0) + c.durationMs;
    m.set(c.tool, r);
  }
  return [...m.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

/** Head + tail + every errored call, in execution order. */
function capCalls(all: BriefCall[], max: number): BriefCall[] {
  if (all.length <= max) return all;
  const head = Math.ceil(max / 2);
  const tail = Math.floor(max / 2);
  const keep = new Set<number>();
  all.slice(0, head).forEach((c) => keep.add(c.i));
  all.slice(-tail).forEach((c) => keep.add(c.i));
  let extra = 0;
  for (const c of all) {
    if (c.status === 'error' && !keep.has(c.i) && extra < max) { keep.add(c.i); extra += 1; }
  }
  return all.filter((c) => keep.has(c.i));
}

// ─── tokens / reasoning / ids / errors ────────────────────────────────────

function sumTokens(spans: Span[]): TraceBrief['tokens'] {
  let input: number | null = null;
  let output: number | null = null;
  for (const s of spans) {
    const a = s.attributes || {};
    const i = num(a['gen_ai.usage.input_tokens'] ?? a['gen_ai.usage.prompt_tokens'] ?? a['input_tokens']);
    const o = num(a['gen_ai.usage.output_tokens'] ?? a['gen_ai.usage.completion_tokens'] ?? a['output_tokens']);
    if (i !== null) input = (input ?? 0) + i;
    if (o !== null) output = (output ?? 0) + o;
  }
  return { input, output };
}

function collectReasoning(inference: Span[], max: number, chars: number): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    const text = clip(plain(v).replace(/\s+/g, ' '), chars);
    if (text && !out.includes(text) && out.length < max) out.push(text);
  };
  for (const s of inference) {
    const a = s.attributes || {};
    for (const msg of messageList(a['gen_ai.output.messages'])) {
      const parts = Array.isArray(msg?.parts) ? msg.parts : Array.isArray(msg?.content) ? msg.content : [];
      for (const p of parts) {
        if (p && (p.type === 'reasoning' || p.type === 'thinking')) push(p.content ?? p.text ?? p.thinking);
      }
    }
    for (const key of ['gen_ai.reasoning', 'gen_ai.thinking', 'llm.reasoning']) if (a[key]) push(a[key]);
  }
  return out;
}

const ID_KEY_RE = /^(_?id|doc(ument)?_?id|chunk_?id|source_?id|record_?id|uri|url)$/i;

function collectRetrievedIds(all: Span[], toolSpans: Span[], max: number): string[] {
  const ids: string[] = [];
  const add = (v: unknown) => {
    if (typeof v !== 'string' && typeof v !== 'number') return;
    const s = String(v).trim();
    if (!s || s.length > 120 || ids.includes(s) || ids.length >= max) return;
    ids.push(s);
  };
  const walk = (v: unknown, depth: number) => {
    if (depth > 6 || v === null || v === undefined || ids.length >= max) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    if (typeof v !== 'object') return;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (ID_KEY_RE.test(k)) add(val);
      else if (typeof val === 'string' && /^[[{]/.test(val.trim())) walk(parse(val), depth + 1);
      else walk(val, depth + 1);
    }
  };
  for (const s of all) {
    const a = s.attributes || {};
    // Semconv / OpenInference retrieval documents.
    walk(parse(a['gen_ai.retrieval.documents']), 0);
    for (const [k, v] of Object.entries(a)) {
      if (/^retrieval\.documents\.\d+\.document\.id$/.test(k)) add(v);
    }
  }
  for (const s of toolSpans) {
    const a = s.attributes || {};
    const raw = firstPresent(a, RESULT_KEYS) ?? (s.events || []).find((e) => /tool\.(output|result)/.test(e.name || ''))?.attributes?.['output'];
    walk(parse(raw), 0);
  }
  return ids;
}

function collectErrors(sorted: Span[], max: number): TraceBrief['errors'] {
  const out: TraceBrief['errors'] = [];
  for (const s of sorted) {
    const message = spanError(s) ?? (s.status === 'ERROR' ? 'span status ERROR' : undefined);
    if (message === undefined) continue;
    if (out.length < max) out.push({ spanId: s.spanId, name: s.name || 'span', message: clip(message, 240) });
  }
  return out;
}

/** The error a span recorded, or undefined when it recorded none. */
export function spanError(s: Span): string | undefined {
  const a = s.attributes || {};
  for (const ev of s.events || []) {
    if (ev.name === 'exception') return str(ev.attributes?.['exception.message'] ?? ev.attributes?.['exception.type']) || 'exception';
  }
  const explicit = str(a['error.message'] ?? a['exception.message'] ?? a['otel.status_description']);
  if (explicit) return explicit;
  if (a['error.type']) return String(a['error.type']);
  if (a['success'] === false || a['success'] === 'false') return 'reported success=false';
  if (s.status === 'ERROR') return 'span status ERROR';
  return undefined;
}

// ─── helpers ──────────────────────────────────────────────────────────────

function flatten(spans: Span[]): Span[] {
  const out: Span[] = [];
  const seen = new Set<string>();
  const visit = (s: Span) => {
    if (!s || seen.has(s.spanId)) return;
    seen.add(s.spanId);
    out.push(s);
    for (const c of s.children || []) visit(c);
  };
  for (const s of spans || []) visit(s);
  return out;
}

function spanDuration(s: Span): number | null {
  const a = ms(s.startTime);
  const b = ms(s.endTime);
  if (a > 0 && b > 0 && b >= a) return b - a;
  return typeof s.duration === 'number' && Number.isFinite(s.duration) ? s.duration : null;
}

function firstPresent(attrs: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) {
    const v = attrs[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

/** `{content:[{type:'text',text}]}` (MCP-style tool results) → the text. */
function unwrapToolResult(raw: unknown): unknown {
  const v = parse(raw);
  if (v && typeof v === 'object' && !Array.isArray(v) && Array.isArray((v as any).content)) {
    const texts = (v as any).content.filter((p: any) => p && typeof p.text === 'string').map((p: any) => p.text);
    if (texts.length) return texts.join('\n');
  }
  return raw;
}

function messageList(raw: unknown): any[] {
  const v = parse(raw);
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object' && Array.isArray((v as any).messages)) return (v as any).messages;
  return [];
}

function parse(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const s = raw.trim();
  if (!(s.startsWith('{') || s.startsWith('['))) return raw;
  try { return JSON.parse(s); } catch { return raw; }
}

function plain(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try { return JSON.stringify(v); } catch { return String(v); }
}

function oneLine(v: unknown, max: number): string {
  return clip(plain(v).replace(/\s+/g, ' '), max);
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}… (+${s.length - max} chars)` : s;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
}

function num(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function ms(iso: string | undefined): number {
  const t = iso ? new Date(iso).getTime() : NaN;
  return Number.isNaN(t) ? 0 : t;
}

function uniq<T>(items: T[]): T[] {
  return items.filter((x, i) => items.indexOf(x) === i);
}
