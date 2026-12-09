/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Prompt extraction for "create a test case from a trace" — one pure function
 * over the span attribute shapes agents actually emit, the precedence between
 * them, and the empty-with-reason case.
 */

import {
  extractTestCaseSeedFromTrace,
  userMessagesFromSpan,
  defaultTestCaseNameForTrace,
  NO_USER_INPUT_REASON,
  SOURCE_TRACE_LABEL,
} from '@/services/traces/testCaseFromTrace';
import { groupSpansByTrace } from '@/services/traces/traceGrouping';
import type { Span } from '@/types';
import cloudWatchFixture from '../../../fixtures/cloudwatch/aws-spans-trace.json';

const T0 = Date.parse('2026-06-01T10:00:00.000Z');
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

function span(partial: Partial<Span> & { spanId: string; name: string }, startOffsetMs = 0, durationMs = 1000): Span {
  return {
    traceId: 'trace-1',
    status: 'OK',
    startTime: iso(startOffsetMs),
    endTime: iso(startOffsetMs + durationMs),
    attributes: {},
    events: [],
    ...partial,
  };
}

const SYSTEM = 'You are a help-center assistant. Answer only from the knowledge base.';
const RETRIEVED = 'Doc 17: Refunds are processed within 5 business days. Doc 22: …';

/** Multi-turn chat, system instructions present, retrieved context as a tool result. */
function multiTurnInferenceInput(lastUserTurn: string): string {
  return JSON.stringify([
    { role: 'system', parts: [{ type: 'text', content: SYSTEM }] },
    { role: 'user', parts: [{ type: 'text', content: 'Hi, I have a question about my order.' }] },
    { role: 'assistant', parts: [{ type: 'text', content: 'Sure — what would you like to know?' }] },
    { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'search_docs', arguments: { q: 'refund' } }] },
    { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c1', result: RETRIEVED }] },
    { role: 'user', parts: [{ type: 'text', content: lastUserTurn }] },
  ]);
}

describe('extractTestCaseSeedFromTrace — attribute shapes', () => {
  it('semconv ≥ 1.37 `gen_ai.input.messages`: last user turn only; system instructions and retrieved context never', () => {
    const spans = [
      span({ spanId: 'root', name: 'POST /invoke' }, 0, 5000),
      span({
        spanId: 'chat-1', name: 'chat demo-model', parentSpanId: 'root',
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.request.model': 'demo-model',
          'gen_ai.system_instructions': SYSTEM,
          'gen_ai.input.messages': multiTurnInferenceInput('How long does a refund take?'),
          'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'Refunds take 5 business days.' }] }]),
        },
      }, 100, 900),
    ];
    const seed = extractTestCaseSeedFromTrace(spans);
    expect(seed.prompt).toBe('How long does a refund take?');
    expect(seed.sourceSpanId).toBe('chat-1');
    expect(seed.agentOutput).toBe('Refunds take 5 business days.');
    expect(seed.reason).toBeUndefined();
    expect(seed.prompt).not.toContain(SYSTEM);
    expect(seed.prompt).not.toContain('Doc 17');
  });

  it('older semconv `gen_ai.user.message` span events (one per user turn) → the last one', () => {
    const s = span({
      spanId: 'llm', name: 'chat', attributes: { 'gen_ai.request.model': 'm' },
      events: [
        { name: 'gen_ai.system.message', time: iso(1), attributes: { content: SYSTEM } },
        { name: 'gen_ai.user.message', time: iso(2), attributes: { content: 'first turn' } },
        { name: 'gen_ai.assistant.message', time: iso(3), attributes: { content: 'reply' } },
        { name: 'gen_ai.user.message', time: iso(4), attributes: { content: JSON.stringify({ content: 'second turn' }) } },
      ],
    });
    expect(userMessagesFromSpan(s)).toEqual(['first turn', 'second turn']);
    expect(extractTestCaseSeedFromTrace([s]).prompt).toBe('second turn');
  });

  it('OpenInference `input.value` as plain text', () => {
    const s = span({
      spanId: 'llm', name: 'ChatCompletion',
      attributes: { 'openinference.span.kind': 'LLM', 'input.value': 'Where is my package?', 'input.mime_type': 'text/plain' },
    });
    expect(extractTestCaseSeedFromTrace([s])).toMatchObject({ prompt: 'Where is my package?', sourceSpanId: 'llm' });
  });

  it('OpenInference `input.value` as a JSON chat payload → user role only', () => {
    const s = span({
      spanId: 'llm', name: 'ChatCompletion',
      attributes: {
        'openinference.span.kind': 'LLM',
        'input.mime_type': 'application/json',
        'input.value': JSON.stringify({
          messages: [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: 'Cancel my subscription' },
          ],
        }),
      },
    });
    expect(extractTestCaseSeedFromTrace([s]).prompt).toBe('Cancel my subscription');
  });

  it('an `input.value` that is a JSON envelope but not a message list is NOT a prompt (never JSON-dumped into the test)', () => {
    const retriever = span({
      spanId: 'r', name: 'ChatCompletion',
      attributes: { 'openinference.span.kind': 'LLM', 'input.mime_type': 'application/json', 'input.value': JSON.stringify({ query: 'refund', top_k: 5 }) },
    });
    expect(extractTestCaseSeedFromTrace([retriever]).prompt).toBe('');
    const arr = span({ spanId: 'a', name: 'ChatCompletion', attributes: { 'openinference.span.kind': 'LLM', 'input.value': '[1,2,3]' } });
    expect(extractTestCaseSeedFromTrace([arr]).prompt).toBe('');
    // A prompt that merely starts with a bracket but is not JSON stays a prompt.
    const bracket = span({ spanId: 'b', name: 'ChatCompletion', attributes: { 'openinference.span.kind': 'LLM', 'input.value': '[urgent] where is my order?' } });
    expect(extractTestCaseSeedFromTrace([bracket]).prompt).toBe('[urgent] where is my order?');
  });

  it('several completion events on one span: the LAST one is the agent output (streamed chunks)', () => {
    const s = span({
      spanId: 'llm', name: 'chat', attributes: { 'gen_ai.request.model': 'm', 'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: 'q' }] }]) },
      events: [
        { name: 'gen_ai.choice', time: iso(1), attributes: { content: 'Refunds' } },
        { name: 'gen_ai.choice', time: iso(2), attributes: { content: 'Refunds take 5 business days.' } },
      ],
    });
    expect(extractTestCaseSeedFromTrace([s]).agentOutput).toBe('Refunds take 5 business days.');
  });

  it('OpenInference flattened `llm.input_messages.N.message.*` (incl. `contents.M.message_content.text`)', () => {
    const s = span({
      spanId: 'llm', name: 'ChatCompletion',
      attributes: {
        'openinference.span.kind': 'LLM',
        'llm.input_messages.0.message.role': 'system',
        'llm.input_messages.0.message.content': SYSTEM,
        'llm.input_messages.1.message.role': 'user',
        'llm.input_messages.1.message.contents.0.message_content.type': 'text',
        'llm.input_messages.1.message.contents.0.message_content.text': 'Reset my password',
        'llm.output_messages.0.message.role': 'assistant',
        'llm.output_messages.0.message.content': 'Use the link in your email.',
      },
    });
    const seed = extractTestCaseSeedFromTrace([s]);
    expect(seed.prompt).toBe('Reset my password');
    expect(seed.agentOutput).toBe('Use the link in your email.');
  });

  it('legacy `gen_ai.prompt` / `user_prompt` through extractMessagesFromSpans (Claude Code interaction span)', () => {
    const s = span({
      spanId: 'inter', name: 'claude_code.interaction',
      attributes: { 'service.name': 'claude-code-agent', user_prompt: 'List the failing tests' },
    });
    expect(extractTestCaseSeedFromTrace([s], 'claude-code-agent')).toMatchObject({ prompt: 'List the failing tests', sourceSpanId: 'inter' });

    const legacy = span({ spanId: 'g', name: 'llm.generate', attributes: { 'gen_ai.prompt': 'Summarise the incident' } });
    expect(extractTestCaseSeedFromTrace([legacy]).prompt).toBe('Summarise the incident');
  });

  it('a `gen_ai.prompt` that is itself a JSON message list is filtered to user turns', () => {
    const s = span({
      spanId: 'g', name: 'llm.generate',
      attributes: { 'gen_ai.prompt': JSON.stringify([{ role: 'system', content: SYSTEM }, { role: 'user', content: 'What changed?' }]) },
    });
    expect(extractTestCaseSeedFromTrace([s]).prompt).toBe('What changed?');
  });

  it('reads the same prompt from the CloudWatch fixture the server tests use (first chat span, user part)', () => {
    const spans: Span[] = (cloudWatchFixture as any[]).map(r => ({
      traceId: r.traceId, spanId: r.spanId, parentSpanId: r.parentSpanId, name: r.name, status: 'OK',
      startTime: new Date(Number(r.startTimeUnixNano) / 1e6).toISOString(),
      endTime: new Date(Number(r.endTimeUnixNano) / 1e6).toISOString(),
      attributes: { ...r.attributes, ...r.resource?.attributes },
      events: [],
    }));
    const seed = extractTestCaseSeedFromTrace(spans, 'demo-retrieval-agent');
    expect(seed.prompt).toBe('Which products …');
    expect(seed.sourceSpanId).toBe('3000000000000001'); // the FIRST chat span
    expect(seed.prompt).not.toContain('retrieval agent');
  });
});

describe('extractTestCaseSeedFromTrace — precedence', () => {
  const agentSpan = (userMessage?: string) => span({
    spanId: 'agent', name: 'invoke_agent help-center',
    attributes: {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'help-center',
      ...(userMessage ? { 'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: userMessage }] }]) } : {}),
      'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'FINAL ANSWER' }] }]),
    },
  }, 0, 5000);
  const chat = (id: string, offset: number, lastUser: string) => span({
    spanId: id, name: 'chat demo-model', parentSpanId: 'agent',
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.input.messages': multiTurnInferenceInput(lastUser),
      'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: `answer after ${id}` }] }]),
    },
  }, offset, 500);

  it('(a) the user message on the agent span wins over every inference span', () => {
    const seed = extractTestCaseSeedFromTrace([agentSpan('AGENT PROMPT'), chat('chat-1', 100, 'turn one'), chat('chat-2', 1000, 'turn two')]);
    expect(seed).toMatchObject({ prompt: 'AGENT PROMPT', sourceSpanId: 'agent', agentOutput: 'FINAL ANSWER' });
  });

  it('(b) without one, the LAST user turn of the FIRST inference span — not a later span', () => {
    const seed = extractTestCaseSeedFromTrace([agentSpan(), chat('chat-2', 1000, 'turn two'), chat('chat-1', 100, 'turn one')]);
    expect(seed).toMatchObject({ prompt: 'turn one', sourceSpanId: 'chat-1' });
  });

  it('two inference spans with the SAME start time still pick one deterministically (spanId tie-break)', () => {
    const a = chat('chat-a', 100, 'from a');
    const b = chat('chat-b', 100, 'from b');
    expect(extractTestCaseSeedFromTrace([agentSpan(), b, a]).sourceSpanId).toBe('chat-a');
    expect(extractTestCaseSeedFromTrace([agentSpan(), a, b]).sourceSpanId).toBe('chat-a');
  });

  it('is independent of the order spans arrive in', () => {
    const spans = [agentSpan(), chat('chat-1', 100, 'turn one'), chat('chat-2', 1000, 'turn two'), span({ spanId: 'tool', name: 'execute_tool search_docs', parentSpanId: 'agent', attributes: { 'gen_ai.tool.name': 'search_docs', 'gen_ai.tool.call.result': RETRIEVED } }, 600, 200)];
    const forward = extractTestCaseSeedFromTrace(spans);
    const reversed = extractTestCaseSeedFromTrace([...spans].reverse());
    expect(reversed).toEqual(forward);
    expect(forward.prompt).toBe('turn one');
  });

  it('agent output falls back to the LAST inference span when the agent span has none', () => {
    const agentNoOutput = span({ spanId: 'agent', name: 'invoke_agent x', attributes: { 'gen_ai.operation.name': 'invoke_agent' } }, 0, 5000);
    const seed = extractTestCaseSeedFromTrace([agentNoOutput, chat('chat-1', 100, 'q'), chat('chat-2', 1000, 'q')]);
    expect(seed.agentOutput).toBe('answer after chat-2');
  });

  it('three traces with identical prompts each yield that prompt (identity is the trace, not the text)', () => {
    const all: Span[] = [];
    for (const t of ['t-a', 't-b', 't-c']) {
      all.push({ ...chat(`${t}-chat`, 100, 'How long does a refund take?'), traceId: t, parentSpanId: undefined });
    }
    const groups = groupSpansByTrace(all);
    expect(groups).toHaveLength(3);
    for (const g of groups) {
      const seed = extractTestCaseSeedFromTrace(g.spans);
      expect(seed.prompt).toBe('How long does a refund take?');
      expect(seed.sourceSpanId).toBe(`${g.traceId}-chat`);
    }
  });
});

describe('extractTestCaseSeedFromTrace — empty with a reason', () => {
  it('a trace with only tool spans and system instructions has no prompt and says why', () => {
    const spans = [
      span({ spanId: 'root', name: 'POST /invoke' }, 0, 3000),
      span({ spanId: 'chat', name: 'chat demo-model', parentSpanId: 'root', attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.system_instructions': SYSTEM, 'gen_ai.input.messages': JSON.stringify([{ role: 'system', parts: [{ type: 'text', content: SYSTEM }] }]) } }, 100),
      span({ spanId: 'tool', name: 'execute_tool search_docs', parentSpanId: 'root', attributes: { 'gen_ai.tool.name': 'search_docs', 'gen_ai.tool.call.arguments': '{"q":"refund"}', 'gen_ai.tool.call.result': RETRIEVED } }, 200),
    ];
    const seed = extractTestCaseSeedFromTrace(spans);
    expect(seed.prompt).toBe('');
    expect(seed.sourceSpanId).toBeUndefined();
    expect(seed.reason).toBe(NO_USER_INPUT_REASON);
    expect(seed.reason).toBe('no user input recorded in this trace');
  });

  it('an empty span list is empty with the same reason', () => {
    expect(extractTestCaseSeedFromTrace([])).toEqual({ prompt: '', agentOutput: '', reason: NO_USER_INPUT_REASON });
  });

  it('a redacted Claude Code prompt is not a prompt', () => {
    const s = span({ spanId: 'i', name: 'claude_code.interaction', attributes: { user_prompt: '<REDACTED>' } });
    expect(extractTestCaseSeedFromTrace([s], 'claude-code-agent').prompt).toBe('');
  });
});

describe('helpers', () => {
  it('default name uses the first 8 characters of the trace id', () => {
    expect(defaultTestCaseNameForTrace('a54f35c518ca4fe4b86b07f10aeea457')).toBe('from trace a54f35c5');
  });
  it('the provenance label is `source:trace`', () => {
    expect(SOURCE_TRACE_LABEL).toBe('source:trace');
  });
});
