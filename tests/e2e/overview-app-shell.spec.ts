/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * e2e: the app shell (tabs, no side menu) and the new Overview.
 *
 * The shell is opt-in (`?shell=app`, remembered per browser); the default
 * stays the side menu. The Overview's two summaries are produced by the REAL
 * summarizers from real-shaped fixtures (several agents — two with the same
 * display name — a noisy regression, stuck and unjudged runs; a trace sample
 * with one question asked four times, a failed call and a missing answer) and
 * served at the network boundary, so slow and failed loads can be held.
 * One test goes through the real endpoints on the file trace store.
 */

import { test, expect } from './fixtures/test-fixtures';
import type { Page, Route } from '@playwright/test';
import { summarizeResults, type RunLite } from '../../services/overview/resultsSummary';
import { summarizeProduction } from '../../services/overview/productionSummary';
import { helpCenterTrace, HELP_CENTER } from '../fixtures/testAuthoring/helpCenterTrace';
import { spansToOtlp } from '../fixtures/testAuthoring/otlp';

const NOW = Date.now();
const at = (daysAgo: number, hour = 9) => new Date(NOW - daysAgo * 86_400_000 - (12 - hour) * 3_600_000).toISOString();
let seq = 0;
const run = (agentKey: string, benchmarkId: string, createdAt: string, passed: number, failed: number, extra: Partial<RunLite> = {}): RunLite =>
  ({ id: `eval-run-${++seq}`, agentKey, benchmarkId, status: 'completed', createdAt, stats: { total: passed + failed, passed, failed, errored: 0, notRun: 0 }, ...extra });

const RESULTS = summarizeResults([
  run('agent-a', 'bench-1', at(6), 19, 1), run('agent-a', 'bench-1', at(2), 9, 11, { stats: { total: 23, passed: 9, failed: 11, errored: 2, notRun: 1 } }),
  run('agent-b', 'bench-1', at(1, 1), 17, 3), run('agent-b', 'bench-1', at(1, 2), 14, 6), run('agent-b', 'bench-1', at(1, 3), 17, 3), run('agent-b', 'bench-1', at(1, 4), 14, 6),
  run('agent-c', 'bench-2', at(8), 2, 8), run('agent-c', 'bench-2', at(3), 7, 3),
  run('agent-c', 'bench-2', at(9), 0, 0, { status: 'running' }),
], { now: NOW, days: 30, agentNames: { 'agent-a': 'Help Bot', 'agent-b': 'Demo Agent', 'agent-c': 'Demo Agent' }, benchmarkNames: { 'bench-1': 'Help-center QA', 'bench-2': 'Refund FAQs' }, benchmarkCases: { 'bench-1': 20, 'bench-2': 10 }, testCases: 30 });

const tid = (n: number) => `0e2e${n.toString(16).padStart(4, '0')}000000000000000000000000`;
const SAMPLE = [
  ...helpCenterTrace({ traceId: tid(1), startMs: NOW - 3_600_000 }),
  ...helpCenterTrace({ traceId: tid(2), startMs: NOW - 7_200_000, withErroredCall: true }),
  ...helpCenterTrace({ traceId: tid(3), startMs: NOW - 9_000_000, noAnswer: true }),
  ...helpCenterTrace({ traceId: tid(4), startMs: NOW - 90_000_000 }),
  ...helpCenterTrace({ traceId: tid(5), startMs: NOW - 95_000_000, extraCalls: 24, withErroredCall: true }),
];
const PRODUCTION = summarizeProduction(SAMPLE, [], { days: 7, now: NOW, truncated: true });

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function stubOverview(page: Page, opts: { production?: 'ok' | 'fail' | 'hold' } = {}) {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/api/overview/results**', (route) => json(route, RESULTS));
  await page.route('**/api/overview/production**', async (route) => {
    if (opts.production === 'fail') return json(route, { error: 'Could not read traces: HTTP 502' }, 500);
    if (opts.production === 'hold') await held;
    return json(route, PRODUCTION);
  });
  return { release };
}

test.describe('App shell + Overview', () => {
  test('the default is still the side menu and the old dashboard', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByTestId('sidebar')).toBeVisible();
    await expect(page.getByTestId('app-shell')).toHaveCount(0);
    await expect(page.getByTestId('overview-page')).toHaveCount(0);
  });

  test.describe('phone', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

    test('tabs at the bottom; results show while production is still being read; a regression opens the comparison of its two runs', async ({ page }) => {
      const stub = await stubOverview(page, { production: 'hold' });
      await page.goto('/?shell=app');

      // The shell: five tabs at the bottom, none across the top, no side menu.
      await expect(page.getByTestId('app-shell-tabbar')).toBeVisible();
      await expect(page.getByTestId('app-shell-tabbar').locator('a')).toHaveText(['Home', 'Traces', 'Ask', 'Tests', 'Results']);
      await expect(page.getByTestId('tab-home')).toHaveAttribute('aria-current', 'page');
      await expect(page.getByTestId('nav-overview')).toBeHidden(); // the top-bar copy of the tabs is for wide screens
      await expect(page.getByTestId('app-shell-back')).toHaveCount(0); // nowhere to go back to from a tab's first screen

      // Results are here; production is still being read — and says so.
      await expect(page.getByTestId('overview-brief')).toContainText('Last 30 days. 9 runs, 3 agents:');
      await expect(page.getByTestId('overview-brief')).toContainText('2 regressed, 1 improved.');
      await expect(page.getByTestId('overview-brief')).toContainText('Reading production traces…');
      await expect(page.getByTestId('overview-production').getByTestId('overview-loading')).toBeVisible();
      await expect(page.getByTestId('overview-finding')).toHaveCount(5);
      await expect(page.getByTestId('overview-door-production')).toContainText('—');

      // Two doors per row, nothing wider than the phone.
      const doors = await page.getByTestId('overview-doors').locator('button').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)));
      expect(doors[0]).toBe(doors[1]);
      expect(doors[2]).toBeGreaterThan(doors[0]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

      stub.release();
      await expect(page.getByTestId('overview-brief')).toContainText('In production (5 traces sampled): 40% had a failed call');
      await expect(page.getByTestId('overview-door-production')).toContainText('5');
      // One ranked list: regressions first, then the failing call and the untested question from production.
      await expect(page.getByTestId('overview-finding').first()).toContainText('Help Bot dropped 95% → 45% on Help-center QA');
      await expect(page.locator('[data-finding="regression"]').nth(1)).toContainText('Its 4 runs that day ranged 70–85%, so part of this may be run-to-run noise.');
      await expect(page.locator('[data-finding="tool"]')).toContainText(`${HELP_CENTER.tool} fails in 2 of 31 calls (6.5%)`);
      await expect(page.locator('[data-finding="question"]')).toContainText(`“${HELP_CENTER.question}” — asked in 5 traces (100%)`);
      // Identical display names stay two agents.
      await expect(page.getByTestId('overview-agent-row').filter({ hasText: 'Demo Agent' })).toHaveCount(2);

      // The regression → the comparison of exactly those two runs, under the Results tab.
      await page.getByTestId('overview-finding').first().getByRole('button', { name: 'Compare the two runs' }).click();
      await expect(page).toHaveURL(/\/compare\/bench-1\?runs=eval-run-1,eval-run-2$/);
      await expect(page.getByTestId('tab-results')).toHaveAttribute('aria-current', 'page');
    });

    test('Back steps back like an app: Overview → More → Settings → Back lands on Overview', async ({ page }) => {
      await stubOverview(page);
      await page.goto('/?shell=app');
      await expect(page.getByTestId('overview-page')).toBeVisible();
      await page.getByTestId('app-shell-more').click();
      await page.getByTestId('nav-settings').click();
      await expect(page).toHaveURL(/\/settings$/);
      await page.getByTestId('app-shell-back').click();
      await expect(page.getByTestId('overview-page')).toBeVisible();
      await expect(page.getByTestId('app-shell-back')).toHaveCount(0);
    });

    test('“Write this test” opens the trace chat link; the compare shortcuts list [previous, latest] pairs; a tab switches area', async ({ page }) => {
      await stubOverview(page);
      await page.goto('/?shell=app');
      await expect(page.getByTestId('overview-compare-pair')).toHaveCount(3);
      await expect(page.getByTestId('overview-compare-link').first()).toHaveAttribute('href', '/compare/bench-1?runs=eval-run-5,eval-run-6');
      await expect(page.getByTestId('overview-report-link').first()).toHaveAttribute('href', '/evaluations/benchmarks/bench-1/runs/eval-run-6/inspect');

      await page.locator('[data-finding="tool"]').getByRole('button', { name: 'Write this test →' }).click();
      await expect(page).toHaveURL(new RegExp(`/agent-traces\\?traceId=${tid(2)}&newTest=1$`));
      await expect(page.getByTestId('tab-traces')).toHaveAttribute('aria-current', 'page');

      await page.getByTestId('tab-tests').click();
      await expect(page).toHaveURL(/\/evaluations\/benchmarks$/);
      await expect(page.getByTestId('tab-tests')).toHaveAttribute('aria-current', 'page');
    });

    test('production cannot be read: the page says so and everything from the runs still works', async ({ page }) => {
      await stubOverview(page, { production: 'fail' });
      await page.goto('/?shell=app');
      await expect(page.getByTestId('overview-production').getByTestId('overview-error')).toContainText('Could not read production traces. Could not read traces: HTTP 502');
      await expect(page.getByTestId('overview-brief')).toContainText('No traces from production.');
      await expect(page.getByTestId('overview-finding')).toHaveCount(5);
      await expect(page.locator('[data-finding="tool"]')).toHaveCount(0);
      await expect(page.locator('[data-finding="unjudged"]')).toContainText('2 cases errored and 1 did not run');
      await expect(page.locator('[data-finding="stuck"]')).toContainText('1 run has shown “running” for more than 2 days');
    });
  });

  test('computer: the five tabs sit in the top bar; More holds the rest and the way back to the side menu', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await stubOverview(page);
    await page.goto('/?shell=app');
    await expect(page.getByTestId('app-shell-tabbar')).toBeHidden();
    await expect(page.getByTestId('nav-overview')).toBeVisible();
    await expect(page.getByTestId('nav-evals3-runs')).toBeVisible();
    await expect(page.getByTestId('overview-doors').locator('button')).toHaveCount(4);

    await page.getByTestId('nav-evals3-runs').click();
    await expect(page).toHaveURL(/\/evaluations\/runs$/);
    await expect(page.getByTestId('nav-evals3-runs')).toHaveAttribute('aria-current', 'page');

    await page.getByTestId('app-shell-more').click();
    await expect(page.getByTestId('app-shell-more-menu').locator('a')).toContainText(['Test cases', 'Evaluators', 'Skills', 'Settings']);
    await page.getByTestId('nav-settings').click();
    await expect(page).toHaveURL(/\/settings$/);

    // The choice is remembered across a plain reload…
    await page.goto('/');
    await expect(page.getByTestId('app-shell')).toBeVisible();
    // …and the side menu is one tap away.
    await page.getByTestId('app-shell-more').click();
    await page.getByTestId('app-shell-use-side-menu').click();
    await expect(page.getByTestId('app-shell')).toHaveCount(0);
    await expect(page.getByTestId('sidebar')).toBeVisible();
  });

  test('real endpoints on the file trace store: traces ingested over OTLP come back as a production summary; results summary is well-formed', async ({ request }) => {
    const storage = await (await request.get('/api/storage/health')).json();
    test.skip(storage.backend !== 'file', `SKIPPED — needs the file trace store to ingest synthetic traces (storage backend: ${storage.backend}).`);
    const stamp = Date.now().toString(16).slice(-8);
    for (let i = 0; i < 3; i++) {
      const traceId = `0e2f${stamp}${i}`.padEnd(32, '0');
      const res = await request.post('/v1/traces', { data: spansToOtlp(helpCenterTrace({ traceId, startMs: Date.now() - 600_000 - i * 60_000, withErroredCall: i === 0 })) });
      expect(res.ok()).toBe(true);
    }
    // `days=2` is a cache key nothing else uses, so this read is computed after the ingest.
    const production = await (await request.get('/api/overview/production?days=2')).json();
    expect(production.sample.traces).toBeGreaterThanOrEqual(3);
    expect(production.tracesPerDay).toHaveLength(2);
    const group = production.questions.top.find((q: any) => q.question === HELP_CENTER.question);
    expect(group?.traces).toBeGreaterThanOrEqual(3);
    expect(production.tools.find((t: any) => t.tool === HELP_CENTER.tool)?.errors).toBeGreaterThanOrEqual(1);

    const results = await (await request.get('/api/overview/results?days=30')).json();
    expect(results.window.days).toBe(30);
    expect(results.runsPerDay).toHaveLength(30);
    expect(typeof results.runs).toBe('number');
    expect(results.passRate === null || typeof results.passRate === 'number').toBe(true);
  });
});
