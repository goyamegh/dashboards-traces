/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Synthetic, generic traces for the test-authoring core (unit, integration,
 * e2e and screenshots share them): a help-center agent that looks a refund
 * policy up and answers from the OLD policy document.
 */

import type { Span } from '../../../types';

export const HELP_CENTER = {
  service: 'help-center-agent',
  question: 'How long does a refund take?',
  answer: 'Refunds take 5 business days once the return arrives at our warehouse.',
  tool: 'search_help_center',
  oldDoc: 'refund-policy-v1',
  newDoc: 'refund-policy-v2',
  reasoning: 'The user asks about refund timing. I should search the help center for the refund policy.',
} as const;

const SYSTEM = 'You are a help-center assistant. Answer only from the knowledge base.';

export interface HelpCenterOptions {
  traceId?: string;
  /** Epoch ms of the root span start (default: a fixed instant). */
  startMs?: number;
  /** Add a second lookup that errored. */
  withErroredCall?: boolean;
  /** Drop the execute_tool span: the call exists only as message parts on the chat span. */
  toolCallsInMessagesOnly?: boolean;
  /** Drop every recorded user input. */
  noUserInput?: boolean;
  /** Drop the recorded answer. */
  noAnswer?: boolean;
  /** Extra identical lookups (a long trace). */
  extraCalls?: number;
}

export function helpCenterTrace(opts: HelpCenterOptions = {}): Span[] {
  const traceId = opts.traceId ?? 'a1b2c3d4000000000000000000000001';
  const t0 = opts.startMs ?? Date.parse('2026-06-01T10:00:00.000Z');
  const iso = (ms: number) => new Date(t0 + ms).toISOString();
  const id = (n: number) => `${traceId.slice(0, 12)}${String(n).padStart(4, '0')}`;
  const base = { 'service.name': HELP_CENTER.service };
  const result = JSON.stringify({ hits: [
    { id: HELP_CENTER.oldDoc, title: 'Refund policy (2023)', text: 'Refunds are processed within 5 business days of the return arriving.' },
    { id: 'shipping-faq', title: 'Shipping FAQ', text: 'Standard shipping takes 3-5 days.' },
  ] });
  const userMessages = opts.noUserInput ? [] : [{ role: 'user', parts: [{ type: 'text', content: HELP_CENTER.question }] }];
  const finalOutput = opts.noAnswer ? [] : [{ role: 'assistant', parts: [{ type: 'text', content: HELP_CENTER.answer }], finish_reason: 'stop' }];

  const spans: Span[] = [
    {
      traceId, spanId: id(0), name: 'invoke_agent help-center', status: 'OK',
      startTime: iso(0), endTime: iso(5000), duration: 5000,
      attributes: {
        ...base, 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'help-center',
        ...(userMessages.length ? { 'gen_ai.input.messages': JSON.stringify(userMessages) } : {}),
        ...(finalOutput.length ? { 'gen_ai.output.messages': JSON.stringify(finalOutput) } : {}),
      },
      events: [],
    },
    {
      traceId, spanId: id(1), parentSpanId: id(0), name: 'chat demo-model', status: 'OK',
      startTime: iso(50), endTime: iso(1250), duration: 1200,
      attributes: {
        ...base, 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'demo-model',
        'gen_ai.system_instructions': SYSTEM,
        'gen_ai.input.messages': JSON.stringify([{ role: 'system', parts: [{ type: 'text', content: SYSTEM }] }, ...userMessages]),
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [
          { type: 'reasoning', content: HELP_CENTER.reasoning },
          { type: 'tool_call', id: 'call-1', name: HELP_CENTER.tool, arguments: { query: 'refund time' } },
        ] }]),
        'gen_ai.usage.input_tokens': 412, 'gen_ai.usage.output_tokens': 38,
      },
      events: [],
    },
  ];
  let next = 2;
  let clock = 1300;
  const addCall = (query: string, errored = false) => {
    spans.push({
      traceId, spanId: id(next++), parentSpanId: id(0), name: `execute_tool ${HELP_CENTER.tool}`, status: errored ? 'ERROR' : 'OK',
      startTime: iso(clock), endTime: iso(clock + 300), duration: 300,
      attributes: {
        ...base, 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': HELP_CENTER.tool,
        'gen_ai.tool.call.arguments': JSON.stringify({ query }),
        ...(errored ? { 'error.type': 'timeout' } : { 'gen_ai.tool.call.result': result }),
      },
      events: errored ? [{ name: 'exception', time: iso(clock + 300), attributes: { 'exception.message': 'help center search timed out after 300 ms' } }] : [],
    } as Span);
    clock += 350;
  };
  if (!opts.toolCallsInMessagesOnly) {
    addCall('refund time');
    for (let i = 0; i < (opts.extraCalls ?? 0); i++) addCall(`refund time ${i + 2}`);
    if (opts.withErroredCall) addCall('refund time international', true);
  }
  spans.push({
    traceId, spanId: id(next++), parentSpanId: id(0), name: 'chat demo-model', status: 'OK',
    startTime: iso(clock), endTime: iso(clock + 1400), duration: 1400,
    attributes: {
      ...base, 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'demo-model',
      'gen_ai.input.messages': JSON.stringify([
        { role: 'system', parts: [{ type: 'text', content: SYSTEM }] },
        ...userMessages,
        { role: 'assistant', parts: [{ type: 'tool_call', id: 'call-1', name: HELP_CENTER.tool, arguments: { query: 'refund time' } }] },
        { role: 'tool', parts: [{ type: 'tool_call_response', id: 'call-1', result }] },
      ]),
      ...(finalOutput.length ? { 'gen_ai.output.messages': JSON.stringify(finalOutput) } : {}),
      'gen_ai.usage.input_tokens': 398, 'gen_ai.usage.output_tokens': 25,
    },
    events: [],
  });
  return spans;
}
