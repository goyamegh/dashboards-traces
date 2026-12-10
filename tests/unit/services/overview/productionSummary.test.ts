/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/** Overview production summary — a real-shaped sample: one question asked four times, others once, failed calls, missing answers. */

import { jaccard, summarizeProduction, wordPairs } from '@/services/overview/productionSummary';
import type { Span } from '@/types';
import { helpCenterTrace, HELP_CENTER } from '../../../fixtures/testAuthoring/helpCenterTrace';

const NOW = Date.parse('2026-06-03T00:00:00.000Z');
const START = Date.parse('2026-06-01T10:00:00.000Z');
const id = (n: number) => `${n.toString(16).padStart(8, '0')}000000000000000000000000`;
function withQuestion(spans: Span[], question: string): Span[] {
  return spans.map((s) => {
    const raw = s.attributes?.['gen_ai.input.messages'];
    if (typeof raw !== 'string') return s;
    const messages = JSON.parse(raw).map((m: any) => (m.role === 'user' ? { ...m, parts: [{ type: 'text', content: question }] } : m));
    return { ...s, attributes: { ...s.attributes, 'gen_ai.input.messages': JSON.stringify(messages) } };
  });
}
const sample: Span[] = [
  ...helpCenterTrace({ traceId: id(1), startMs: START }),
  ...helpCenterTrace({ traceId: id(2), startMs: START + 3_600_000, withErroredCall: true }),
  ...helpCenterTrace({ traceId: id(3), startMs: START + 7_200_000, noAnswer: true }),
  ...helpCenterTrace({ traceId: id(4), startMs: START + 86_400_000 }),
  ...withQuestion(helpCenterTrace({ traceId: id(5), startMs: START + 86_400_000 + 60_000 }), 'Where is my parcel right now and when does it arrive?'),
  ...helpCenterTrace({ traceId: id(6), startMs: START + 1000, noUserInput: true }),
];

describe('summarizeProduction', () => {
  const s = summarizeProduction(sample, [], { days: 3, now: NOW, truncated: true });

  it('reports itself as a sample, with what was not captured kept out of the figures', () => {
    expect(s.sample).toMatchObject({ traces: 6, truncated: true, from: '2026-06-01T10:00:00.000Z' });
    expect(s.agents).toBe(1);
    expect(s.notCaptured).toEqual({ question: 1, answer: 1, tokens: 0 });
    expect(s.questions.withQuestion).toBe(5);
    expect(s.tracesPerDay).toEqual([
      { day: '2026-06-01', traces: 4, withError: 1 },
      { day: '2026-06-02', traces: 2, withError: 0 },
      { day: '2026-06-03', traces: 0, withError: 0 }, // today, so far
    ]);
  });

  it('groups questions by wording, largest first; the example trace is one whose answer was captured', () => {
    expect(s.questions).toMatchObject({ groups: 2, askedOnce: 1, withSimilarTest: 0 });
    expect(s.questions.top[0]).toEqual({ question: HELP_CENTER.question, traces: 4, sharePct: 80, similarTest: false, withErrors: 1, exampleTraceId: id(1) });
    expect(s.questions.top[1]).toMatchObject({ traces: 1, sharePct: 20, exampleTraceId: id(5) });
  });

  it('a failed call is counted on its tool with a trace to open — and never as a failed answer', () => {
    expect(s.errors).toEqual({ traces: 1, tracesPct: 17, calls: 1 });
    expect(s.tools).toEqual([{ tool: HELP_CENTER.tool, calls: 7, traces: 6, tracesPct: 100, errors: 1, errorPct: 14.3, p50Ms: 300, p95Ms: 300, errorTraceId: id(2) }]);
    expect(s.duration).toMatchObject({ overTenMin: 0 });
    expect(s.duration.slowTraceId).toBeUndefined();
    expect(s.callsPerTrace).toEqual({ p50: 1, p95: 2 });
  });

  it('"similar test" = a nearly identical prompt, or a case created from a trace of the group; a loosely related prompt is not', () => {
    const byPrompt = summarizeProduction(sample, [{ prompt: 'How long does a refund take?' }, { prompt: 'Refunds and returns policy overview for the help center' }], { days: 3, now: NOW });
    expect(byPrompt.questions.top.map((q) => q.similarTest)).toEqual([true, false]);
    expect(byPrompt.questions.withSimilarTest).toBe(4);
    const byTrace = summarizeProduction(sample, [{ prompt: 'something else entirely', sourceTraceId: id(5) }], { days: 3, now: NOW });
    expect(byTrace.questions.top.map((q) => q.similarTest)).toEqual([false, true]);
  });

  it('duplicate spans (two pages of one read) are counted once; no spans gives an empty, non-throwing summary', () => {
    expect(summarizeProduction([...sample, ...sample], [], { days: 3, now: NOW }).sample).toMatchObject({ traces: 6, spans: s.sample.spans });
    const empty = summarizeProduction([], [], { days: 2, now: NOW });
    expect(empty.sample).toEqual({ traces: 0, spans: 0, from: null, to: null, truncated: false });
    expect(empty.duration).toEqual({ p50Ms: null, p95Ms: null, overTenMin: 0 });
    expect(empty.errors.tracesPct).toBe(0);
  });

  it('span ids repeat across traces (they are unique per trace only): two traces with the same span ids are two traces', () => {
    const twin = (traceId: string) => helpCenterTrace({ traceId: id(1) }).map((sp) => ({ ...sp, traceId }));
    const two = summarizeProduction([...twin('aaaa0000000000000000000000000001'), ...twin('bbbb0000000000000000000000000002')], [], { days: 3, now: NOW });
    expect(two.sample.traces).toBe(2);
    expect(two.questions.top[0].traces).toBe(2);
    expect(two.tools[0].calls).toBe(2);
  });

  it('wordPairs / jaccard', () => {
    expect([...wordPairs('How long does a refund take?')]).toEqual(['how long', 'long does', 'does refund', 'refund take']);
    expect(jaccard(wordPairs('How long does a refund take?'), wordPairs('how long does a refund take'))).toBe(1);
    expect(jaccard(wordPairs('refund'), wordPairs(''))).toBe(0);
  });
});
