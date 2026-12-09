/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Test case from a trace — the ONE pure function that turns a trace's spans
 * into the seed of a test case: the user's prompt, the span it came from, and
 * the agent's final output (shown read-only for reference, never copied into
 * the expectation).
 *
 * Which span attributes carry the prompt, in order of preference:
 *
 *   (a) the user message on the root / agent span (`invoke_agent`,
 *       `agent.run`, the agent's top-level span);
 *   (b) the LAST user-role message of the FIRST inference span (a multi-turn
 *       chat replays the history on every call — the last user turn is the
 *       one this trace answered);
 *   (c) otherwise empty, with a reason the UI shows verbatim.
 *
 * Shapes read, per span:
 *   - OTel GenAI semconv ≥ 1.37: `gen_ai.input.messages` (user-role text parts
 *     only) and the older `gen_ai.user.message` / `gen_ai.content.prompt`
 *     span events;
 *   - OpenInference: `input.value` and the flattened `llm.input_messages.N.*`;
 *   - the legacy attributes `extractMessagesFromSpans` already reads
 *     (`gen_ai.prompt`, `llm.prompt`, `user_prompt`, `test.case.input`, …).
 *
 * System instructions (`gen_ai.system_instructions`, system-role messages),
 * tool results / retrieved context (tool-role messages, `tool_call_response`
 * parts) and assistant turns are never taken as the prompt.
 */

import type { Span } from '@/types';
import { extractMessagesFromSpans } from './messageExtraction';

/** Label stamped on every test case created from a trace. */
export const SOURCE_TRACE_LABEL = 'source:trace';

/** Reason shown when no prompt could be extracted. */
export const NO_USER_INPUT_REASON = 'no user input recorded in this trace';

export interface TestCaseSeed {
  /** The prompt to pre-fill; `''` when the trace carries no user input. */
  prompt: string;
  /** Span the prompt was read from (absent when `prompt` is empty). */
  sourceSpanId?: string;
  /** The agent's final answer, for reference; `''` when not recorded. */
  agentOutput: string;
  /** Why `prompt` is empty — set only in that case. */
  reason?: string;
}

const INFERENCE_OPERATIONS = new Set(['chat', 'text_completion', 'generate_content', 'completion']);
const AGENT_NAME_RE = /invoke_agent|agent\.run|agent_run|claude_code\.interaction/i;
const INFERENCE_NAME_RE = /\b(chat|llm|completion|generate|converse|api_request|llm_request)\b/i;

/** Default name for a test case created from a trace. */
export function defaultTestCaseNameForTrace(traceId: string): string {
  return `from trace ${traceId.slice(0, 8)}`;
}

/**
 * Turn a trace's spans into the seed of a test case. Pure: no I/O, no
 * dependence on span order (sorted by `startTime` internally).
 */
export function extractTestCaseSeedFromTrace(spans: Span[], serviceName?: string): TestCaseSeed {
  const valid = (spans || []).filter(s => s && s.spanId);
  if (valid.length === 0) {
    return { prompt: '', agentOutput: '', reason: NO_USER_INPUT_REASON };
  }
  // Deterministic for equal or missing timestamps too (spanId as the tie-breaker).
  const sorted = [...valid].sort((a, b) => (toMs(a.startTime) - toMs(b.startTime)) || a.spanId.localeCompare(b.spanId));
  const legacy = legacyMessagesBySpan(sorted, serviceName);

  const agentSpan = findAgentSpan(sorted);
  const roots = sorted.filter(s => isRoot(s, sorted));
  const inferenceSpans = sorted.filter(s => s !== agentSpan && isInferenceSpan(s));

  // (a) root / agent span
  let prompt = '';
  let sourceSpanId: string | undefined;
  for (const span of uniq([agentSpan, ...roots])) {
    if (!span) continue;
    const users = userMessagesFromSpan(span, legacy.get(span.spanId)?.user);
    if (users.length > 0) {
      prompt = users[users.length - 1];
      sourceSpanId = span.spanId;
      break;
    }
  }
  // (b) last user message of the FIRST inference span
  if (!prompt && inferenceSpans.length > 0) {
    const first = inferenceSpans[0];
    const users = userMessagesFromSpan(first, legacy.get(first.spanId)?.user);
    if (users.length > 0) {
      prompt = users[users.length - 1];
      sourceSpanId = first.spanId;
    }
  }

  const agentOutput = extractAgentOutput(agentSpan, roots, inferenceSpans, legacy);

  if (!prompt) {
    return { prompt: '', agentOutput, reason: NO_USER_INPUT_REASON };
  }
  return { prompt, sourceSpanId, agentOutput };
}

/**
 * Every user-role message recorded on ONE span, in the order they appear.
 * Exported for the per-shape unit tests; `extractTestCaseSeedFromTrace` is
 * the function callers use.
 */
export function userMessagesFromSpan(span: Span, legacyUserMessages?: string[]): string[] {
  const attrs = span.attributes || {};
  const events = span.events || [];
  // One shape per span: the first shape that carries any user text wins, so a
  // span emitting the same prompt in two conventions is never read twice.
  const shapes: Array<() => string[]> = [
    // OTel GenAI ≥ 1.37 — `gen_ai.input.messages`
    () => userTextFromMessages(attrs['gen_ai.input.messages']),
    // Older semconv span events: `gen_ai.user.message` (one per user turn) and
    // `gen_ai.content.prompt` (whole prompt as a message list or plain text).
    () => {
      const out: string[] = [];
      for (const ev of events) {
        if (ev.name === 'gen_ai.user.message') {
          const text = eventText(ev.attributes);
          if (text) out.push(text);
        } else if (ev.name === 'gen_ai.content.prompt') {
          const raw = ev.attributes?.['gen_ai.prompt'] ?? ev.attributes?.['content'] ?? ev.attributes?.['body'];
          pushAll(out, userTextFromMessagesOrText(raw));
        }
      }
      return out;
    },
    // OpenInference — flattened `llm.input_messages.N.message.{role,content}`
    () => userTextFromFlattenedMessages(attrs),
    // OpenInference — `input.value` (plain text or a JSON chat payload)
    () => userTextFromMessagesOrText(attrs['input.value']),
    // Legacy attribute names (`gen_ai.prompt`, `llm.prompt`, `user_prompt`, …)
    // — through extractMessagesFromSpans so one reader owns those shapes. A
    // `gen_ai.prompt` that is itself a JSON message list is filtered to user
    // turns like any other list.
    () => (legacyUserMessages ?? []).flatMap(m => userTextFromMessagesOrText(m)),
  ];
  for (const shape of shapes) {
    const found = shape().map(s => s.trim()).filter(Boolean);
    if (found.length > 0) return found;
  }
  return [];
}

// ─── agent output ──────────────────────────────────────────────────────────

function extractAgentOutput(
  agentSpan: Span | undefined,
  roots: Span[],
  inferenceSpans: Span[],
  legacy: Map<string, { user: string[]; assistant: string[] }>,
): string {
  for (const span of uniq([agentSpan, ...roots])) {
    if (!span) continue;
    const text = assistantTextFromSpan(span, legacy.get(span.spanId)?.assistant);
    if (text) return text;
  }
  for (let i = inferenceSpans.length - 1; i >= 0; i--) {
    const text = assistantTextFromSpan(inferenceSpans[i], legacy.get(inferenceSpans[i].spanId)?.assistant);
    if (text) return text;
  }
  // Last assistant message anywhere in the trace (Claude Code events etc.).
  let last = '';
  for (const entry of legacy.values()) {
    if (entry.assistant.length > 0) last = entry.assistant[entry.assistant.length - 1];
  }
  return last;
}

function assistantTextFromSpan(span: Span, legacyAssistant?: string[]): string {
  const attrs = span.attributes || {};
  const fromMessages = assistantTextFromMessages(attrs['gen_ai.output.messages']);
  if (fromMessages) return fromMessages;
  // Several completion events on one span (streamed chunks, multi-turn): the LAST one is the final answer.
  let lastEventText = '';
  for (const ev of span.events || []) {
    if (ev.name === 'gen_ai.content.completion' || ev.name === 'gen_ai.choice' || ev.name === 'gen_ai.assistant.message') {
      const raw = ev.attributes?.['gen_ai.completion'] ?? ev.attributes?.['content'] ?? ev.attributes?.['body'] ?? ev.attributes?.['message'];
      const text = assistantTextFromMessages(raw) || plainText(raw);
      if (text) lastEventText = text;
    }
  }
  if (lastEventText) return lastEventText;
  const flattened = assistantTextFromFlattenedMessages(attrs);
  if (flattened) return flattened;
  for (const key of ['gen_ai.agent.output', 'agent.output', 'output.value', 'gen_ai.completion']) {
    const v = attrs[key];
    const text = assistantTextFromMessages(v) || plainText(v);
    if (text) return text;
  }
  if (legacyAssistant && legacyAssistant.length > 0) return legacyAssistant[legacyAssistant.length - 1];
  return '';
}

// ─── span classification ──────────────────────────────────────────────────

function isRoot(span: Span, all: Span[]): boolean {
  if (!span.parentSpanId) return true;
  return !all.some(s => s.spanId === span.parentSpanId);
}

function findAgentSpan(sorted: Span[]): Span | undefined {
  return sorted.find(s => {
    const attrs = s.attributes || {};
    if (attrs['gen_ai.operation.name'] === 'invoke_agent') return true;
    if (attrs['gen_ai.agent.name'] && !isInferenceSpan(s)) return true;
    if (attrs['openinference.span.kind'] === 'AGENT') return true;
    return AGENT_NAME_RE.test(s.name || '');
  });
}

function isInferenceSpan(span: Span): boolean {
  const attrs = span.attributes || {};
  const op = attrs['gen_ai.operation.name'];
  if (typeof op === 'string') {
    if (INFERENCE_OPERATIONS.has(op)) return true;
    if (op === 'invoke_agent' || op === 'execute_tool' || op === 'embeddings') return false;
  }
  if (attrs['openinference.span.kind'] === 'LLM') return true;
  if (attrs['gen_ai.tool.name']) return false;
  if (attrs['gen_ai.request.model'] && !attrs['gen_ai.agent.name']) return true;
  return INFERENCE_NAME_RE.test(span.name || '');
}

// ─── message shapes ───────────────────────────────────────────────────────

/** User-role text out of a GenAI message list (`[{role, parts|content}]`) or a `{messages:[…]}` wrapper. */
function userTextFromMessages(raw: unknown): string[] {
  const messages = asMessageList(raw);
  if (!messages) return [];
  const out: string[] = [];
  for (const msg of messages) {
    if (!isUserRole(msg?.role)) continue;
    const text = messageText(msg);
    if (text) out.push(text);
  }
  return out;
}

function assistantTextFromMessages(raw: unknown): string {
  const messages = asMessageList(raw);
  if (!messages) return '';
  let last = '';
  for (const msg of messages) {
    const role = String(msg?.role ?? '').toLowerCase();
    if (role !== 'assistant' && role !== 'model' && role !== 'ai') continue;
    const text = messageText(msg);
    if (text) last = text;
  }
  return last;
}

/**
 * A message list → user text; plain text → the text itself. A JSON object or
 * array that is NOT a message list (a request envelope, a retriever payload)
 * is not a prompt and yields nothing — never JSON-dumped into the test.
 */
function userTextFromMessagesOrText(raw: unknown): string[] {
  if (raw === undefined || raw === null || raw === '') return [];
  const list = asMessageList(raw);
  if (list) return userTextFromMessages(list);
  if (typeof raw === 'object') return [];
  if (typeof raw === 'string' && isJsonContainer(raw)) return [];
  const text = plainText(raw);
  return text ? [text] : [];
}

/** True for a string that parses as a JSON object/array. */
function isJsonContainer(s: string): boolean {
  const t = s.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return false;
  try { const v = JSON.parse(t); return v !== null && typeof v === 'object'; } catch { return false; }
}

/** OpenInference flattened `llm.input_messages.N.message.role` / `.content` / `.contents.M.message_content.text`. */
function userTextFromFlattenedMessages(attrs: Record<string, unknown>): string[] {
  return flattenedMessages(attrs, 'llm.input_messages')
    .filter(m => isUserRole(m.role))
    .map(m => m.text)
    .filter(Boolean);
}

function assistantTextFromFlattenedMessages(attrs: Record<string, unknown>): string {
  const all = flattenedMessages(attrs, 'llm.output_messages').filter(m => String(m.role).toLowerCase() === 'assistant');
  return all.length > 0 ? all[all.length - 1].text : '';
}

function flattenedMessages(attrs: Record<string, unknown>, prefix: string): Array<{ role: string; text: string }> {
  const byIndex = new Map<number, { role: string; parts: Map<number, string>; content: string }>();
  const re = new RegExp(`^${prefix.replace(/\./g, '\\.')}\\.(\\d+)\\.message\\.(role|content|contents\\.(\\d+)\\.message_content\\.text)$`);
  for (const [key, value] of Object.entries(attrs)) {
    const m = re.exec(key);
    if (!m) continue;
    const idx = Number(m[1]);
    const entry = byIndex.get(idx) ?? { role: '', parts: new Map(), content: '' };
    if (m[2] === 'role') entry.role = String(value ?? '');
    else if (m[2] === 'content') entry.content = plainText(value);
    else entry.parts.set(Number(m[3]), plainText(value));
    byIndex.set(idx, entry);
  }
  return [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, e]) => ({
      role: e.role,
      text: e.content || [...e.parts.entries()].sort((a, b) => a[0] - b[0]).map(p => p[1]).filter(Boolean).join('\n'),
    }));
}

function asMessageList(raw: unknown): any[] | null {
  let v: unknown = raw;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!(s.startsWith('[') || s.startsWith('{'))) return null;
    try { v = JSON.parse(s); } catch { return null; }
  }
  if (Array.isArray(v)) return v.every(m => m && typeof m === 'object' && 'role' in m) ? v : null;
  if (v && typeof v === 'object') {
    const messages = (v as any).messages ?? (v as any).input;
    if (Array.isArray(messages)) return asMessageList(messages);
  }
  return null;
}

function isUserRole(role: unknown): boolean {
  const r = String(role ?? '').toLowerCase();
  return r === 'user' || r === 'human';
}

/** Text of one message: `parts[].content` (type text) or a string/`{text}` `content`. Tool results are skipped. */
function messageText(msg: any): string {
  if (Array.isArray(msg?.parts)) {
    return msg.parts
      .filter((p: any) => p && (p.type === 'text' || p.type === undefined) && p.type !== 'tool_call_response' && p.type !== 'tool_call')
      .map((p: any) => plainText(p.content ?? p.text))
      .filter(Boolean)
      .join('\n');
  }
  const content = msg?.content ?? msg?.text;
  if (Array.isArray(content)) {
    return content
      .filter((p: any) => p && (p.type === 'text' || p.type === undefined || p.type === 'input_text') && p.type !== 'tool_result')
      .map((p: any) => plainText(p.text ?? p.content))
      .filter(Boolean)
      .join('\n');
  }
  return plainText(content);
}

function eventText(attrs?: Record<string, unknown>): string {
  if (!attrs) return '';
  const raw = attrs['content'] ?? attrs['gen_ai.content'] ?? attrs['body'] ?? attrs['message'];
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s.startsWith('{')) {
      try {
        const parsed = JSON.parse(s);
        if (parsed && typeof parsed === 'object' && 'content' in parsed) return plainText(parsed.content);
      } catch { /* plain text */ }
    }
    return s;
  }
  if (typeof raw === 'object' && 'content' in (raw as any)) return plainText((raw as any).content);
  return plainText(raw);
}

function plainText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try { return JSON.stringify(v); } catch { return String(v); }
}

// ─── helpers ──────────────────────────────────────────────────────────────

/** User / assistant texts `extractMessagesFromSpans` attributes to each span. */
function legacyMessagesBySpan(sorted: Span[], serviceName?: string): Map<string, { user: string[]; assistant: string[] }> {
  const map = new Map<string, { user: string[]; assistant: string[] }>();
  let messages: ReturnType<typeof extractMessagesFromSpans> = [];
  try { messages = extractMessagesFromSpans(sorted, serviceName); } catch { messages = []; }
  for (const m of messages) {
    const spanId = m.metadata?.spanId;
    if (!spanId || !m.content) continue;
    if (m.content.startsWith('[User prompt — content not captured')) continue;
    const entry = map.get(spanId) ?? { user: [], assistant: [] };
    if (m.role === 'user') entry.user.push(m.content);
    else if (m.role === 'assistant') entry.assistant.push(m.content);
    map.set(spanId, entry);
  }
  return map;
}

function toMs(iso: string | undefined): number {
  const t = iso ? new Date(iso).getTime() : NaN;
  return Number.isNaN(t) ? 0 : t;
}

function uniq<T>(items: T[]): T[] {
  return items.filter((x, i) => x !== undefined && items.indexOf(x) === i);
}

function pushAll(target: string[], items: string[]): void {
  for (const i of items) target.push(i);
}
