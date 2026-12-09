/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Trace brief — the one LLM-ready summary every test-authoring surface starts
 * from. Real-shaped inputs: a normal agent trace, an errored call, calls that
 * exist only as message parts, a long trace (capped), a trace with nothing
 * captured, MCP-wrapped tool results, and a CloudWatch-sourced trace.
 */

import { buildTraceBrief, renderTraceBrief, formatMs, BRIEF_DEFAULTS } from '@/services/testAuthoring/traceBrief';
import { groupSpansByTrace } from '@/services/traces/traceGrouping';
import type { Span } from '@/types';
import { helpCenterTrace, HELP_CENTER } from '../../../fixtures/testAuthoring/helpCenterTrace';
import cloudWatchFixture from '../../../fixtures/cloudwatch/aws-spans-trace.json';

describe('buildTraceBrief', () => {
  it('question, answer, calls with trimmed args/results, retrieved ids, reasoning, timings and tokens', () => {
    const b = buildTraceBrief(helpCenterTrace());
    expect(b.question).toBe(HELP_CENTER.question);
    expect(b.answer).toBe(HELP_CENTER.answer);
    expect(b.agent).toBe('help-center');
    expect(b.callsTotal).toBe(1);
    expect(b.calls[0]).toMatchObject({ i: 1, tool: HELP_CENTER.tool, args: '{"query":"refund time"}', status: 'ok', durationMs: 300 });
    expect(b.calls[0].result).toContain(HELP_CENTER.oldDoc);
    expect(b.tools).toEqual([{ name: HELP_CENTER.tool, calls: 1, errors: 0, totalMs: 300 }]);
    expect(b.retrievedIds).toEqual([HELP_CENTER.oldDoc, 'shipping-faq']);
    expect(b.reasoning).toEqual([HELP_CENTER.reasoning]);
    expect(b.llmCalls).toBe(2);
    expect(b.models).toEqual(['demo-model']);
    // Summed over the inference spans only — the agent span is not counted twice.
    expect(b.tokens).toEqual({ input: 810, output: 63 });
    expect(b.durationMs).toBe(5000);
    expect(b.errors).toEqual([]);
    expect(b.notCaptured).toEqual([]);
  });

  it('is independent of span order and accepts a span TREE', () => {
    const spans = helpCenterTrace({ withErroredCall: true });
    const shuffled = [...spans].reverse();
    expect(buildTraceBrief(shuffled)).toEqual(buildTraceBrief(spans));
    const [root, ...rest] = spans;
    const tree = [{ ...root, children: rest }];
    expect(renderTraceBrief(buildTraceBrief(tree))).toBe(renderTraceBrief(buildTraceBrief(spans)));
  });

  it('an errored call is an ERROR with its message — never a wrong answer, never dropped', () => {
    const b = buildTraceBrief(helpCenterTrace({ withErroredCall: true }));
    expect(b.callsTotal).toBe(2);
    expect(b.calls[1]).toMatchObject({ status: 'error', error: 'help center search timed out after 300 ms' });
    expect(b.calls[1].result).toBeUndefined();
    expect(b.tools[0]).toMatchObject({ calls: 2, errors: 1 });
    expect(b.errors).toHaveLength(1);
    expect(renderTraceBrief(b)).toContain('✗ ERROR: help center search timed out after 300 ms');
  });

  it('reads tool calls from message parts when the trace has no tool spans', () => {
    const b = buildTraceBrief(helpCenterTrace({ toolCallsInMessagesOnly: true }));
    expect(b.callsTotal).toBe(1);
    expect(b.calls[0]).toMatchObject({ tool: HELP_CENTER.tool, args: '{"query":"refund time"}', durationMs: null, status: 'unset' });
    expect(b.calls[0].result).toContain(HELP_CENTER.oldDoc);
    expect(renderTraceBrief(b)).toContain('[not captured]'); // the duration of that call
  });

  it('missing data is "not captured" — never 0 and never an empty value', () => {
    const bare: Span[] = [{
      traceId: 't-bare', spanId: 's1', name: 'POST /invoke', status: 'UNSET',
      startTime: '', endTime: '', attributes: { 'service.name': 'some-agent' }, events: [],
    }];
    const b = buildTraceBrief(bare);
    expect(b.question).toBeNull();
    expect(b.answer).toBeNull();
    expect(b.durationMs).toBeNull();
    expect(b.tokens).toEqual({ input: null, output: null });
    expect(b.notCaptured).toEqual(['question', 'answer', 'reasoning', 'token usage', 'duration']);
    const text = renderTraceBrief(b);
    expect(text).toContain('Took: not captured');
    expect(text).toContain('Tokens: not captured');
    expect(text).toContain('## User asked\n(not captured)');
    expect(text).not.toMatch(/Took: 0|Tokens: 0/);
  });

  it('a status-less span is `unset`, not ok', () => {
    const spans = helpCenterTrace().map((s) => ({ ...s, status: 'UNSET' as const }));
    expect(buildTraceBrief(spans).calls[0].status).toBe('unset');
  });

  it('a long trace is capped: head + tail + every errored call, with the omissions stated and the rollup complete', () => {
    const b = buildTraceBrief(helpCenterTrace({ extraCalls: 40, withErroredCall: true }));
    expect(b.callsTotal).toBe(42);
    expect(b.calls.length).toBeLessThanOrEqual(BRIEF_DEFAULTS.maxCalls + 1);
    expect(b.callsOmitted).toBe(42 - b.calls.length);
    expect(b.calls.some((c) => c.status === 'error')).toBe(true);
    expect(b.tools[0]).toMatchObject({ calls: 42, errors: 1 });
    const text = renderTraceBrief(b);
    expect(text).toMatch(/… \d+ call\(s\) omitted …/);
    expect(text.length).toBeLessThan(8000);
  });

  it('long arguments and results are trimmed with the cut stated', () => {
    const spans = helpCenterTrace();
    const tool = spans.find((s) => s.name.startsWith('execute_tool'))!;
    tool.attributes!['gen_ai.tool.call.arguments'] = JSON.stringify({ query: 'x'.repeat(2000) });
    const b = buildTraceBrief(spans);
    expect(b.calls[0].args!.length).toBeLessThan(BRIEF_DEFAULTS.argChars + 30);
    expect(b.calls[0].args).toMatch(/… \(\+\d+ chars\)$/);
  });

  it('unwraps MCP-style tool results and coding-agent attribute names', () => {
    const spans: Span[] = [{
      traceId: 't-mcp', spanId: 's1', name: 'execute_tool read', status: 'UNSET',
      startTime: '2026-06-01T10:00:00.000Z', endTime: '2026-06-01T10:00:00.040Z',
      attributes: {
        'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'read',
        'gen_ai.tool.input': '{"path":"README.md"}',
        'gen_ai.tool.output': JSON.stringify({ content: [{ type: 'text', text: '# Title\nHello' }] }),
      },
      events: [],
    }];
    const b = buildTraceBrief(spans);
    expect(b.calls[0]).toMatchObject({ tool: 'read', args: '{"path":"README.md"}', result: '# Title Hello', durationMs: 40 });
  });

  it('OpenInference retrieval documents are retrieved ids', () => {
    const spans: Span[] = [{
      traceId: 't-oi', spanId: 's1', name: 'retrieve', status: 'OK',
      startTime: '2026-06-01T10:00:00.000Z', endTime: '2026-06-01T10:00:00.100Z',
      attributes: { 'openinference.span.kind': 'RETRIEVER', 'retrieval.documents.0.document.id': 'doc-7', 'retrieval.documents.1.document.id': 'doc-9' },
      events: [],
    }];
    expect(buildTraceBrief(spans).retrievedIds).toEqual(['doc-7', 'doc-9']);
  });

  it('a CloudWatch-sourced trace (aws/spans shape) yields a brief with its calls', () => {
    const spans = cloudWatchFixture as unknown as Span[];
    const groups = groupSpansByTrace(spans);
    expect(groups.length).toBeGreaterThan(0);
    const b = buildTraceBrief(groups[0].spans, { traceId: groups[0].traceId });
    expect(b.traceId).toBe(groups[0].traceId);
    expect(b.spanCount).toBe(groups[0].spans.length);
    const text = renderTraceBrief(b);
    expect(text).toContain(`# Trace brief ${groups[0].traceId}`);
    expect(text).not.toContain('undefined');
    expect(text).not.toContain('NaN');
  });
});

describe('renderTraceBrief', () => {
  it('is deterministic and names every section', () => {
    const b = buildTraceBrief(helpCenterTrace());
    const text = renderTraceBrief(b);
    expect(renderTraceBrief(buildTraceBrief(helpCenterTrace()))).toBe(text);
    for (const h of ['## User asked', '## Agent answered', '## Tool calls (1)', '## Retrieved ids', '## Reasoning (trimmed)', '## Errors']) expect(text).toContain(h);
    expect(text).toContain(`1. ${HELP_CENTER.tool}({"query":"refund time"}) →`);
    expect(text).toContain('Tokens: 810 in / 63 out');
    expect(text).toContain('Took: 5.0 s');
  });

  it('formatMs', () => {
    expect(formatMs(null)).toBe('not captured');
    expect(formatMs(0)).toBe('0 ms');
    expect(formatMs(850)).toBe('850 ms');
    expect(formatMs(5000)).toBe('5.0 s');
    expect(formatMs(125_000)).toBe('2 min 5 s');
  });
});
