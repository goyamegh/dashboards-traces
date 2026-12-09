/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `expect.fail(message)` records a failing code-assertion on the active
 * matcher session and still throws chai's AssertionError. Before, chai's
 * static `fail` bypassed `Assertion.prototype.assert`, so nothing was
 * recorded and the matcher panel showed only the generic "body did not
 * complete" marker for a deliberate `expect.fail('TODO …')`.
 */

import { startSession, endSession } from '@/lib/matchers/session';
import { expect as ahExpect } from '@/lib/matchers/expect';
import { classifyCaseOutcome } from '@/services/evaluation/classifyCaseOutcome';

describe('expect.fail records a failing check', () => {
  afterEach(() => endSession());

  it('records { pass: false, method: code-assertion, description: message } and throws', () => {
    startSession();
    let thrown: any;
    try {
      ahExpect.fail('TODO: state what a correct answer looks like');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeDefined();
    expect(thrown.name).toBe('AssertionError');
    expect(thrown.message).toBe('TODO: state what a correct answer looks like');
    const out = endSession();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      pass: false,
      method: 'code-assertion',
      description: 'TODO: state what a correct answer looks like',
      errorMessage: 'TODO: state what a correct answer looks like',
    });
  });

  it('expect.fail(actual, expected, message) keeps both operands', () => {
    startSession();
    expect(() => ahExpect.fail(1, 2, 'one is not two')).toThrow('one is not two');
    const [rec] = endSession();
    expect(rec).toMatchObject({ pass: false, actual: 1, expected: 2, description: 'one is not two' });
  });

  it('a bare expect.fail() is recorded as "expect.fail()"', () => {
    startSession();
    expect(() => ahExpect.fail()).toThrow();
    expect(endSession()[0].description).toBe('expect.fail()');
  });

  it('the emitted stub shape — agent.run() resolved, then expect.fail — classifies as FAILED, not an agent/judge error', () => {
    startSession();
    let evalError: unknown;
    try { ahExpect.fail('TODO: state what a correct answer looks like'); } catch (e) { evalError = e; }
    const matcherResults = endSession();
    const outcome = classifyCaseOutcome({ matcherResults, evalError, agentResultCaptured: true });
    expect(outcome.kind).toBe('failed');
    expect(outcome.erroredMatchers).toEqual([]);
  });

  it('is a no-op recorder outside a session (still throws)', () => {
    expect(() => ahExpect.fail('x')).toThrow('x');
    expect(endSession()).toEqual([]);
  });
});
