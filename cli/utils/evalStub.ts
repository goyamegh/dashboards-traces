/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SDK stub for a test case created from a trace (`test-case from-trace --emit`).
 *
 * The stub carries the real prompt and a placeholder that FAILS until the
 * author writes the expectation — a stub that passed with no assertion would
 * add a green test that checks nothing. `expect.fail()` after `agent.run()` is
 * a failing check (recorded by the SDK's `expect` plugin and classified as
 * FAILED, not ERRORED — see services/evaluation/classifyCaseOutcome.ts). The
 * emitted file is the source of truth: it is imported with
 * `agent-health benchmark -f <file>`, nothing is stored on emit.
 */

import { SOURCE_TRACE_LABEL } from '@/services/traces/testCaseFromTrace';

export interface EvalStubInput {
  /** Trace the case was derived from. */
  traceId: string;
  /** Test name as registered with `test(name, …)`. */
  name: string;
  /** The user's prompt extracted from the trace (may be empty — the stub then says so). */
  prompt: string;
  /** The agent's output in the trace, quoted in a comment for reference. */
  agentOutput?: string;
  /** `'ts'` → ESM `import`; `'js'` → CommonJS `require`. */
  language: 'ts' | 'js';
}

export const STUB_TODO_MESSAGE = 'TODO: state what a correct answer looks like';

/** Pick the module style from the output file's extension. */
export function stubLanguageForFile(file: string): 'ts' | 'js' {
  return /\.(ts|mts)$/i.test(file) ? 'ts' : 'js';
}

/** Build the file text of the stub. Pure. */
export function generateEvalStub(input: EvalStubInput): string {
  const importLine = input.language === 'ts'
    ? "import { test } from '@opensearch-project/agent-health';"
    : "const { test } = require('@opensearch-project/agent-health');";

  const promptLiteral = JSON.stringify(input.prompt ?? '');
  const promptNote = input.prompt
    ? ''
    : `  // No user input was recorded in trace ${input.traceId}: fill in the prompt.\n`;
  const outputComment = input.agentOutput
    ? `// Agent output in trace ${input.traceId} (reference only — NOT the expectation):\n${commentBlock(input.agentOutput)}\n`
    : `// The agent's output was not recorded in trace ${input.traceId}.\n`;

  return `/*
 * Test case created from trace ${input.traceId}.
 *
 * The expect.fail() below keeps this case FAILED until you replace it with the
 * assertions that describe a correct answer. Import with:
 *   npx @opensearch-project/agent-health benchmark -f <this file> -a <agent>
 */

${importLine}

${outputComment}test(${JSON.stringify(input.name)}, {
${promptNote}  prompt: ${promptLiteral},
  labels: [${JSON.stringify(SOURCE_TRACE_LABEL)}],
}, async ({ agent, expect }) => {
  const result = await agent.run();
  expect.fail(${JSON.stringify(STUB_TODO_MESSAGE)});
});
`;
}

function commentBlock(text: string): string {
  const lines = text.split(/\r?\n/).slice(0, 20);
  const truncated = text.split(/\r?\n/).length > 20;
  const body = lines.map(l => `//   ${l.replace(/\*\//g, '* /')}`).join('\n');
  return truncated ? `${body}\n//   …` : body;
}
