/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/** The draft schema: normalisation, validation against the trace, and what each surface writes from it. */

import {
  defaultDraftName, describeCheck, draftToEvalFile, draftToTestCaseInput, echoes, normalizeDraft, validateDraft,
  type TestCaseDraft,
} from '@/services/testAuthoring/draft';
import { buildTraceBrief } from '@/services/testAuthoring/traceBrief';
import { SOURCE_TRACE_LABEL } from '@/services/traces/testCaseFromTrace';
import { helpCenterTrace, HELP_CENTER } from '../../../fixtures/testAuthoring/helpCenterTrace';

const brief = buildTraceBrief(helpCenterTrace());
const draft = (over: Partial<TestCaseDraft> = {}): TestCaseDraft => ({
  name: 'refund-time', prompt: HELP_CENTER.question, expectedOutcomes: ['Says refunds take up to 10 business days'],
  checks: [], benchmark: null, sourceTraceId: brief.traceId, ...over,
});

describe('normalizeDraft', () => {
  it('drops unknown checks and malformed values, de-duplicates, never guesses', () => {
    const d = normalizeDraft({
      name: '  ', prompt: '', expected: 'One outcome',
      checks: [
        { kind: 'tool_called', tool: 'a' }, { kind: 'tool_called', tool: 'a' }, { kind: 'tool_called' },
        { kind: 'sources_include', ids: ['x', 'x', 3, ''] }, { kind: 'sources_include', ids: [] },
        { kind: 'max_latency_ms', ms: '8000' }, { kind: 'max_latency_ms', ms: 'soon' }, 'nonsense', null,
      ],
      benchmark: { name: 'New one' },
    }, brief);
    expect(d.name).toBe('long-refund-take');
    expect(d.prompt).toBe(HELP_CENTER.question);
    expect(d.expectedOutcomes).toEqual(['One outcome']);
    expect(d.checks).toEqual([{ kind: 'tool_called', tool: 'a' }, { kind: 'sources_include', ids: ['x', '3'] }, { kind: 'max_latency_ms', ms: 8000 }]);
    expect(d.benchmark).toEqual({ name: 'New one', isNew: true });
    expect(d.sourceTraceId).toBe(brief.traceId);
    expect(d.sourceSpanId).toBe(brief.sourceSpanId);
  });

  it('an edited prompt no longer claims the source span; garbage in → an empty, invalid draft (never a throw)', () => {
    expect(normalizeDraft({ prompt: 'Something else' }, brief).sourceSpanId).toBeUndefined();
    const empty = normalizeDraft('not an object', { traceId: 'abcdef1234', question: null });
    expect(empty).toEqual({ name: 'from-trace-abcdef12', prompt: '', expectedOutcomes: [], checks: [], benchmark: null, sourceTraceId: 'abcdef1234' });
    expect(validateDraft(empty).map((i) => i.code)).toEqual(['missing_prompt', 'missing_expectation']);
  });

  it('defaultDraftName', () => {
    expect(defaultDraftName('How long does a refund take after the return?', 't')).toBe('long-refund-take-after-return');
    expect(defaultDraftName('Why?', '0123456789')).toBe('from-trace-01234567');
  });
});

describe('validateDraft', () => {
  it('a complete, grounded draft has no issues', () => {
    expect(validateDraft(draft({ checks: [{ kind: 'tool_called', tool: HELP_CENTER.tool }, { kind: 'sources_include', ids: [HELP_CENTER.oldDoc] }] }), brief)).toEqual([]);
  });

  it('errors block saving: no expectation, no prompt, unnamed new benchmark, non-positive latency', () => {
    const issues = validateDraft(draft({ prompt: ' ', expectedOutcomes: [], benchmark: { name: ' ', isNew: true }, checks: [{ kind: 'max_latency_ms', ms: 0 }] }), brief);
    expect(issues.filter((i) => i.level === 'error').map((i) => i.code)).toEqual(['missing_prompt', 'missing_expectation', 'missing_benchmark_name', 'bad_latency']);
  });

  it('warns about a tool that was not called and an id that was not retrieved in this trace', () => {
    const issues = validateDraft(draft({ checks: [{ kind: 'tool_called', tool: 'lookup_order' }, { kind: 'sources_include', ids: [HELP_CENTER.oldDoc, HELP_CENTER.newDoc] }] }), brief);
    expect(issues).toEqual([
      { level: 'warning', code: 'ungrounded_tool', message: 'The tool "lookup_order" was not called in this trace.' },
      { level: 'warning', code: 'ungrounded_id', message: `Not among the ids this trace retrieved: ${HELP_CENTER.newDoc}.` },
    ]);
  });

  it('the agent\'s own answer as the expectation BLOCKS saving until the human says it was correct', () => {
    const echo = draft({ expectedOutcomes: ['Says refunds take 5 business days once the return arrives at the warehouse'] });
    expect(validateDraft(echo, brief)).toEqual([{ level: 'error', code: 'echoes_agent_answer', message: expect.stringContaining('Confirm that answer was correct') }]);
    expect(validateDraft(echo, brief, { answerConfirmedCorrect: true })).toEqual([]);
    // A correction that shares most words but changes the number is NOT an echo.
    expect(validateDraft(draft(), brief)).toEqual([]);
  });

  it('a benchmark id the person cannot save into blocks saving; a new benchmark and a listed one do not', () => {
    const known = { knownBenchmarkIds: ['b1', 'b2'] };
    expect(validateDraft(draft({ benchmark: { id: 'b9', name: 'Someone else\'s' } }), brief, known).map((i) => [i.level, i.code])).toEqual([['error', 'unknown_benchmark']]);
    expect(validateDraft(draft({ benchmark: { id: 'b2', name: 'Refund FAQs' } }), brief, known)).toEqual([]);
    expect(validateDraft(draft({ benchmark: { name: 'Brand new', isNew: true } }), brief, known)).toEqual([]);
    expect(validateDraft(draft({ benchmark: { id: 'b9', name: 'x' } }), brief)).toEqual([]); // no list given (CLI validates server-side)
  });

  it('echoes()', () => {
    expect(echoes(HELP_CENTER.answer, HELP_CENTER.answer)).toBe(true);
    expect(echoes('Says refunds take up to 10 business days', HELP_CENTER.answer)).toBe(false);
    expect(echoes('Asks which country the order shipped to', HELP_CENTER.answer)).toBe(false);
    expect(echoes('ok', HELP_CENTER.answer)).toBe(false);
  });
});

describe('what each surface writes from a draft', () => {
  const full = draft({
    checks: [{ kind: 'tool_called', tool: HELP_CENTER.tool }, { kind: 'sources_include', ids: [HELP_CENTER.newDoc] }, { kind: 'max_latency_ms', ms: 8000 }],
    benchmark: { id: 'b1', name: 'Refund FAQs' }, sourceSpanId: 'span-1',
  });

  it('describeCheck', () => {
    expect(full.checks.map(describeCheck)).toEqual([`Calls the ${HELP_CENTER.tool} tool`, `Uses source ${HELP_CENTER.newDoc}`, 'Finishes within 8 s']);
    expect(describeCheck({ kind: 'max_latency_ms', ms: 750 })).toBe('Finishes within 750 ms');
  });

  it('stored test case: provenance + label, checks as judge-read outcomes, source ids as expected.ids, no latency line', () => {
    expect(draftToTestCaseInput(full)).toEqual({
      name: 'refund-time',
      description: `Created from trace ${brief.traceId}`,
      labels: [SOURCE_TRACE_LABEL],
      initialPrompt: HELP_CENTER.question,
      context: [],
      expectedOutcomes: ['Says refunds take up to 10 business days', `Calls the ${HELP_CENTER.tool} tool.`, `Uses source ${HELP_CENTER.newDoc}.`],
      expected: { ids: [HELP_CENTER.newDoc] },
      isPromoted: true,
      sourceTraceId: brief.traceId,
      sourceSpanId: 'span-1',
    });
    expect(draftToTestCaseInput(draft())).not.toHaveProperty('expected');
  });

  it('SDK file: a judge call per outcome and a real assertion per check — no failing placeholder', () => {
    const file = draftToEvalFile(full);
    expect(file).toContain("import { test } from '@opensearch-project/agent-health';");
    expect(file).toContain('test("refund-time", {');
    expect(file).toContain(`prompt: ${JSON.stringify(HELP_CENTER.question)},`);
    expect(file).toContain(`labels: ["${SOURCE_TRACE_LABEL}"],`);
    expect(file).toContain('const result = await agent.run();');
    expect(file).toContain(`expect(result.trajectory).to.haveCalledTool("${HELP_CENTER.tool}");`);
    expect(file).toContain('expect(result).to.haveCompletedWithin(8000);');
    expect(file).toContain(`.to.include("${HELP_CENTER.newDoc}");`);
    expect(file).toContain('await judge(result, "Says refunds take up to 10 business days");');
    expect(file).not.toContain('expect.fail');
    expect(draftToEvalFile(full, 'cjs')).toContain("const { test } = require('@opensearch-project/agent-health');");
  });

  it('a prompt with quotes / newlines / template characters is emitted as a safe literal', () => {
    const file = draftToEvalFile(draft({ prompt: 'Say "hi"\n`${process.exit(1)}`', name: "it's" }));
    expect(file).toContain(`prompt: ${JSON.stringify('Say "hi"\n`${process.exit(1)}`')},`);
    expect(file).toContain('test("it\'s", {');
  });
});
