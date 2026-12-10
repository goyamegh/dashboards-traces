/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/** Which shell renders, and which tab a page belongs to. */

import { resolveShell } from '@/lib/appShell';
import { APP_TABS, MORE_ITEMS, isTabRoot, tabForPath } from '@/components/AppShell';
import { parseDays } from '@/server/routes/overview';

jest.mock('@/components/ask/AskSurface', () => ({ AskSurface: () => null }));
jest.mock('@/components/ask/askState', () => ({ openAskPanel: jest.fn() }));
jest.mock('@/components/evals3/RetryJudgementJobs', () => ({ RetryJudgementToaster: () => null }));
jest.mock('@/components/DebugLatencyHud', () => ({ DebugLatencyHud: () => null, PageLatencyNavigationBoundary: () => null }));
jest.mock('@/components/Layout', () => ({ SidebarCollapseContext: { Provider: () => null } }));
jest.mock('@/components/ui/sidebar', () => ({ SidebarProvider: () => null }));
jest.mock('@/server/adapters/index', () => ({ getStorageModule: jest.fn() }));
jest.mock('@/server/services/overview/overviewService', () => ({ getResultsSummary: jest.fn(), getProductionSummary: jest.fn() }));

describe('resolveShell', () => {
  it('the person\'s choice wins over the server default; with no choice the server decides; the side menu is the default', () => {
    expect(resolveShell('app', false)).toBe('app');
    expect(resolveShell('side', true)).toBe('side');
    expect(resolveShell(null, true)).toBe('app');
    expect(resolveShell(null, false)).toBe('side');
  });
});

describe('tabForPath', () => {
  it('runs, reports and comparisons are Results wherever they are mounted; benchmarks and test cases are Tests', () => {
    const cases: Array<[string, string | null]> = [
      ['/', 'home'],
      ['/agent-traces', 'traces'],
      ['/evaluations/runs', 'results'],
      ['/evaluations/runs/eval-run-1/inspect', 'results'],
      ['/evaluations/benchmarks/b1/runs/r1/inspect', 'results'],
      ['/evaluations/benchmarks/b1/runs', 'results'],
      ['/compare/b1', 'results'],
      ['/compare', 'results'],
      ['/runs/report-1', 'results'],
      ['/evaluations/benchmarks', 'tests'],
      ['/evaluations/benchmarks/b1', 'tests'],
      ['/evaluations/benchmarks/b1/cases/c1', 'tests'],
      ['/evaluations/test-cases/tc-1', 'tests'],
      ['/evaluators', 'tests'],
      ['/settings', null],
      ['/skills', null],
    ];
    for (const [path, tab] of cases) expect([path, tabForPath(path)]).toEqual([path, tab]);
  });

  it('a back arrow shows everywhere except on a tab\'s own first screen', () => {
    expect(APP_TABS.filter((t) => t.to).map((t) => t.to).every(isTabRoot)).toBe(true);
    expect(isTabRoot('/compare/b1')).toBe(false);
    expect(isTabRoot('/evaluations/benchmarks/b1')).toBe(false);
  });

  it('the tabs and the More menu keep the side menu\'s test ids', () => {
    expect(APP_TABS.map((t) => t.testId)).toEqual(['nav-overview', 'nav-agent-traces', 'nav-assistant', 'nav-evals3-benchmarks', 'nav-evals3-runs']);
    expect(MORE_ITEMS.map((m) => m.testId)).toEqual(['nav-evals3-test-cases', 'nav-evaluators', 'nav-skills', 'nav-coding-agents', 'nav-settings']);
  });
});

describe('parseDays', () => {
  it('accepts whole days from 1 to 90, anything else falls back', () => {
    expect(parseDays('30', 7)).toBe(30);
    expect(parseDays('1', 7)).toBe(1);
    expect(parseDays('91', 7)).toBe(7);
    expect(parseDays('0', 7)).toBe(7);
    expect(parseDays('2.5', 7)).toBe(7);
    expect(parseDays('abc', 7)).toBe(7);
    expect(parseDays(undefined, 30)).toBe(30);
    expect(parseDays(['5'], 30)).toBe(30);
  });
});
