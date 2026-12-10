/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Overview data — the two summaries the Overview page is built from, computed
 * on the server so a phone receives a few kilobytes instead of every run and
 * every span:
 *
 *   results     evaluation runs of the window (storage) → ResultsSummary
 *   production  a sample of recent traces (this server's own POST /api/traces,
 *               so OpenSearch / CloudWatch / file / composite behave as in the
 *               trace view) + test-case prompts → ProductionSummary
 *
 * Read-only and deterministic: no model is called. Each summary is cached for
 * a short time and computed once for concurrent requests.
 */

import { loadConfigSync } from '@/lib/config/index';
import { readEnv } from '@/lib/envCompat';
import type { IStorageModule } from '@/server/adapters/types';
import type { Span } from '@/types';
import { summarizeResults, type ResultsSummary, type RunLite } from '@/services/overview/resultsSummary';
import { summarizeProduction, type ProductionSummary, type TestCasePrompt } from '@/services/overview/productionSummary';

export const OVERVIEW_CACHE_MS = 60_000;
/** The trace sample and the test-case prompts are slow to read and change slowly. */
export const OVERVIEW_SLOW_CACHE_MS = 5 * 60_000;
/** Runs read for the results summary (newest first). */
export const OVERVIEW_RUN_LIMIT = 2000;
/** Spans read per page / pages read for the production sample. */
export const OVERVIEW_SPAN_PAGE = 2000;
export const OVERVIEW_SPAN_PAGES = 3;
/** Wall-clock budget for the trace read; what was read by then is the sample. */
export const OVERVIEW_TRACE_BUDGET_MS = 25_000;

interface CacheEntry<T> { at: number; value?: T; pending?: Promise<T> }
const cache = new Map<string, CacheEntry<unknown>>();

async function cached<T>(key: string, compute: () => Promise<T>, ttlMs = OVERVIEW_CACHE_MS, now = Date.now()): Promise<T> {
  const hit = cache.get(key) as CacheEntry<T> | undefined;
  if (hit?.value !== undefined && now - hit.at < ttlMs) return hit.value;
  if (hit?.pending) return hit.pending;
  const pending = compute()
    .then((value) => { cache.set(key, { at: Date.now(), value }); return value; })
    .catch((err) => { cache.delete(key); throw err; });
  cache.set(key, { at: now, value: hit?.value, pending });
  return pending;
}

/** Test hook. @internal */
export function resetOverviewCache(): void { cache.clear(); }

function serverUrl(): string {
  return process.env.AH_JUDGE_SERVER_URL || `http://localhost:${readEnv('AH_PORT', 'AGENT_HEALTH_PORT') || '4001'}`;
}

export async function getResultsSummary(storage: IStorageModule, days: number): Promise<ResultsSummary> {
  return cached(`results:${days}`, async () => {
    const [runs, benchmarks, testCases] = await Promise.all([
      storage.evaluationRuns.list({ size: OVERVIEW_RUN_LIMIT, sort: 'createdAt', order: 'desc' }),
      storage.benchmarks.getAll({ size: 1000 }).catch(() => ({ items: [], total: 0 })),
      getTestCasePrompts(storage).then((list) => list.length).catch(() => 0),
    ]);
    const lite: RunLite[] = runs.items.map((r: any) => ({
      id: r.id, name: r.name, agentKey: r.agentKey, benchmarkId: r.benchmarkId, status: r.status, createdAt: r.createdAt,
      heartbeatAt: r.lease?.heartbeatAt, stats: r.stats,
    }));
    let agentNames: Record<string, string> = {};
    try { agentNames = Object.fromEntries((loadConfigSync().agents ?? []).map((a: any) => [a.key, a.name || a.key])); } catch { /* keys are shown instead */ }
    const real = benchmarks.items.filter((b) => !String(b.id).startsWith('demo-'));
    const benchmarkNames = Object.fromEntries(real.map((b) => [b.id, b.name]));
    const benchmarkCases = Object.fromEntries(real.map((b) => [b.id, b.testCaseIds?.length ?? 0]));
    return summarizeResults(lite, { now: Date.now(), days, agentNames, benchmarkNames, benchmarkCases, testCases });
  });
}

async function readTestCasePrompts(storage: IStorageModule): Promise<TestCasePrompt[]> {
  // One summary read (heavy fields excluded in the query). Not paged: the adapter
  // returns the latest version per id, so a page of N documents can hold fewer
  // than N cases and "a short page" would end the loop early.
  const { items } = await storage.testCases.getAll({ projection: 'summary' });
  return items.map((tc: any) => ({ prompt: tc.initialPrompt ?? '', sourceTraceId: tc.sourceTraceId }));
}

/** Every test case's prompt (and source trace), read once and shared by both summaries. */
function getTestCasePrompts(storage: IStorageModule): Promise<TestCasePrompt[]> {
  return cached('test-case-prompts', () => readTestCasePrompts(storage), OVERVIEW_SLOW_CACHE_MS);
}

async function readTraceSample(days: number, now: number): Promise<{ spans: Span[]; truncated: boolean }> {
  const spans: Span[] = [];
  const deadline = now + OVERVIEW_TRACE_BUDGET_MS;
  let cursor: string | undefined;
  let truncated = false;
  for (let page = 0; page < OVERVIEW_SPAN_PAGES; page++) {
    const left = deadline - Date.now();
    if (left <= 0) { truncated = true; break; }
    const res = await fetch(`${serverUrl()}/api/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startTime: now - days * 86_400_000, endTime: now, size: OVERVIEW_SPAN_PAGE, ...(cursor ? { cursor } : {}) }),
      signal: AbortSignal.timeout(left),
    });
    if (!res.ok) throw new Error(`Could not read traces: HTTP ${res.status}`);
    const data: any = await res.json();
    for (const s of Array.isArray(data?.spans) ? data.spans : []) spans.push(s);
    if (data?.warning && /partial|limit/i.test(String(data.warning))) truncated = true;
    if (!data?.hasMore || !data?.nextCursor) break;
    cursor = data.nextCursor;
    if (page === OVERVIEW_SPAN_PAGES - 1) truncated = true;
  }
  return { spans, truncated };
}

export async function getProductionSummary(storage: IStorageModule, days: number): Promise<ProductionSummary> {
  return cached(`production:${days}`, async () => {
    const now = Date.now();
    const [sample, testCases] = await Promise.all([
      readTraceSample(days, now),
      getTestCasePrompts(storage).catch(() => [] as TestCasePrompt[]),
    ]);
    return summarizeProduction(sample.spans, testCases, { days, now, truncated: sample.truncated });
  }, OVERVIEW_SLOW_CACHE_MS);
}
