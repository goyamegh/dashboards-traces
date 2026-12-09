/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import { generateEvalStub, stubLanguageForFile, STUB_TODO_MESSAGE } from '@/cli/utils/evalStub';
import { SOURCE_TRACE_LABEL } from '@/services/traces/testCaseFromTrace';

const TRACE = 'a54f35c518ca4fe4b86b07f10aeea457';

describe('generateEvalStub (test-case from-trace --emit)', () => {
  it('TypeScript stub: ESM import, real prompt, source:trace label, failing placeholder after agent.run()', () => {
    const out = generateEvalStub({
      traceId: TRACE,
      name: 'from trace a54f35c5',
      prompt: 'How long does a refund take?',
      agentOutput: 'Refunds take 5 business days.',
      language: 'esm',
    });
    expect(out).toContain("import { test } from '@opensearch-project/agent-health';");
    expect(out).not.toContain('require(');
    expect(out).toContain(`test("from trace a54f35c5", {`);
    expect(out).toContain('prompt: "How long does a refund take?"');
    expect(out).toContain(`labels: ["${SOURCE_TRACE_LABEL}"]`);
    expect(out).toContain('const result = await agent.run();');
    expect(out).toContain(`expect.fail("${STUB_TODO_MESSAGE}")`);
    // the agent's answer appears only in a comment, never as an assertion
    expect(out).toContain('//   Refunds take 5 business days.');
    expect(out).not.toMatch(/expect\([^)]*Refunds take/);
    expect(out).toContain(`trace ${TRACE}`);
  });

  it('CommonJS stub (.eval.js) uses require', () => {
    const out = generateEvalStub({ traceId: TRACE, name: 'n', prompt: 'p', language: 'cjs' });
    expect(out).toContain("const { test } = require('@opensearch-project/agent-health');");
    expect(out).not.toContain('import {');
  });

  it('escapes quotes, backslashes and newlines in the prompt as a valid string literal', () => {
    const prompt = 'Say "hi"\\ then\nstop';
    const out = generateEvalStub({ traceId: TRACE, name: 'n', prompt, language: 'esm' });
    const m = /prompt: (".*"),\n/.exec(out);
    expect(m).not.toBeNull();
    expect(JSON.parse(m![1])).toBe(prompt);
  });

  it('an empty prompt stays an empty literal with a comment saying why', () => {
    const out = generateEvalStub({ traceId: TRACE, name: 'n', prompt: '', language: 'esm' });
    expect(out).toContain('prompt: ""');
    expect(out).toContain(`No user input was recorded in trace ${TRACE}`);
    expect(out).toContain("The agent's output was not recorded");
  });

  it('a multi-line agent output is commented line by line and capped', () => {
    const agentOutput = Array.from({ length: 30 }, (_, i) => `line ${i} */ end`).join('\n');
    const out = generateEvalStub({ traceId: TRACE, name: 'n', prompt: 'p', agentOutput, language: 'esm' });
    expect(out).toContain('//   line 0 * / end'); // a `*/` inside the output cannot close the comment
    expect(out).toContain('//   line 19 * / end');
    expect(out).not.toContain('line 20');
    expect(out).toContain('//   …');
  });

  it('picks the module style from the file extension (.mjs is ESM: `require` would be invalid there)', () => {
    expect(stubLanguageForFile('/x/case.eval.ts')).toBe('esm');
    expect(stubLanguageForFile('/x/case.eval.mts')).toBe('esm');
    expect(stubLanguageForFile('/x/case.eval.mjs')).toBe('esm');
    expect(stubLanguageForFile('/x/case.eval.js')).toBe('cjs');
    expect(stubLanguageForFile('/x/case.eval.cjs')).toBe('cjs');
  });

  it('caps the quoted agent output by characters as well as lines', () => {
    const agentOutput = 'x'.repeat(5000);
    const out = generateEvalStub({ traceId: TRACE, name: 'n', prompt: 'p', agentOutput, language: 'esm' });
    const quoted = out.split('\n').filter(l => l.startsWith('//   x'))[0];
    expect(quoted.length).toBeLessThan(1300);
    expect(quoted.endsWith('…')).toBe(true);
  });
});
