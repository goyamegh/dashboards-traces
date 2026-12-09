/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

jest.mock('@/lib/config/index.js', () => ({
  __esModule: true,
  loadConfig: jest.fn(),
  DEFAULT_SERVER_CONFIG: { port: 4001, reuseExistingServer: true, startTimeout: 30000 },
}));
jest.mock('@/cli/utils/serverLifecycle.js', () => ({ __esModule: true, ensureServer: jest.fn(), createServerCleanup: jest.fn() }));
jest.mock('@/cli/utils/apiClient.js', () => ({ __esModule: true, ApiClient: jest.fn() }));
jest.mock('chalk', () => {
  const identity = (value: string) => value;
  const chalk = { cyan: identity, green: identity, yellow: identity, red: identity, gray: identity, bold: identity };
  return { __esModule: true, default: chalk, ...chalk };
});

import { createTestCaseCommand, validateFromTraceOptions } from '@/cli/commands/testCase';

describe('test-case from-trace — option validation', () => {
  it('a stored case needs --expect', () => {
    expect(validateFromTraceOptions({})).toMatch(/--expect/);
    expect(validateFromTraceOptions({ expect: '   ' })).toMatch(/--expect/);
    expect(validateFromTraceOptions({ expect: 'names the three regions' })).toBeNull();
    expect(validateFromTraceOptions({ expect: 'x', benchmark: 'Help-center QA' })).toBeNull();
  });

  it('--emit is exclusive with storing (no --expect / --benchmark) and must be an eval file', () => {
    expect(validateFromTraceOptions({ emit: 'case.eval.ts' })).toBeNull();
    expect(validateFromTraceOptions({ emit: 'case.eval.js' })).toBeNull();
    expect(validateFromTraceOptions({ emit: 'case.eval.ts', expect: 'x' })).toMatch(/cannot be combined/);
    expect(validateFromTraceOptions({ emit: 'case.eval.ts', benchmark: 'b' })).toMatch(/cannot be combined/);
    expect(validateFromTraceOptions({ emit: 'case.ts' })).toMatch(/\*\.eval\.ts/);
  });

  it('registers `test-case from-trace <traceId>` with the documented flags', () => {
    const cmd = createTestCaseCommand();
    expect(cmd.name()).toBe('test-case');
    const sub = cmd.commands.find(c => c.name() === 'from-trace');
    expect(sub).toBeDefined();
    const flags = sub!.options.map(o => o.long);
    expect(flags).toEqual(expect.arrayContaining(['--expect', '--benchmark', '--name', '--emit', '--force']));
    expect(sub!.registeredArguments.map(a => a.name())).toEqual(['traceId']);
  });
});
