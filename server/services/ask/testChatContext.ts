/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * First-turn context of a test-authoring thread (`intent: 'test-from-trace'`):
 * the trace brief, the benchmarks the test could go into, and the
 * deterministic opening the person already saw. Everything the model knows
 * about the trace comes from here — the SAME brief the CLI and the
 * coding-agent skill print (services/testAuthoring/traceBrief.ts).
 *
 * The spans are read through this server's own `POST /api/traces` (a read),
 * so every trace backend (OpenSearch, CloudWatch, file, composite) and the
 * bundled sample traces behave exactly as they do in the trace view.
 */

import type { IStorageModule } from '@/server/adapters/types';
import type { Span } from '@/types';
import { buildTraceBrief, renderTraceBrief, type TraceBrief } from '@/services/testAuthoring/traceBrief';
import { buildInterviewKickoff, openingTurn, type BenchmarkOption, type InterviewTurn } from '@/services/testAuthoring/interview';
import type { AskRefs } from './askContext';

/** Spans fetched for one brief. A brief lists at most a dozen calls; this bounds the read, not the brief. */
export const TEST_CHAT_SPAN_LIMIT = 2000;
/** Benchmarks offered as save targets. */
export const TEST_CHAT_BENCHMARK_LIMIT = 8;

export interface TestChatSnapshot {
  markdown: string;
  refs: AskRefs;
  loaded: string[];
  kickoff: (reply: string) => string;
  /**
   * The canonical brief and opening of this thread. The UI shows THIS opening
   * and validates the draft against THIS brief, so the person and the model
   * are always talking about the same reading of the trace.
   */
  interview: { brief: TraceBrief; opening: InterviewTurn; benchmarks: BenchmarkOption[]; truncated: boolean };
}

export async function fetchTraceSpans(serverUrl: string, traceId: string, timeoutMs: number): Promise<Span[]> {
  const res = await fetch(`${serverUrl}/api/traces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ traceId, size: TEST_CHAT_SPAN_LIMIT }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Could not read trace ${traceId}: HTTP ${res.status}`);
  const data: any = await res.json();
  return (Array.isArray(data?.spans) ? data.spans : []).filter((s: Span) => s?.traceId === traceId);
}

export async function listBenchmarkOptions(storage: IStorageModule): Promise<BenchmarkOption[]> {
  try {
    const { items } = await storage.benchmarks.getAll({ size: 50 } as any);
    return items
      .filter((b) => b && !String(b.id).startsWith('demo-'))
      .sort((a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')))
      .slice(0, TEST_CHAT_BENCHMARK_LIMIT)
      .map((b) => ({ id: b.id, name: b.name, testCaseCount: b.testCaseIds?.length ?? 0 }));
  } catch {
    return []; // the interview then offers "new benchmark" / "no benchmark" only
  }
}

/**
 * Build the snapshot of a test-authoring thread. Throws when the trace cannot
 * be read or has no spans — an interview about nothing must not reach a model.
 */
export async function buildTestChatSnapshot(storage: IStorageModule, refs: AskRefs, serverUrl: string, timeoutMs: number): Promise<TestChatSnapshot> {
  const traceId = refs.traceId;
  if (!traceId) throw new Error('A test-from-trace thread needs a traceId.');
  const [spans, benchmarks] = await Promise.all([fetchTraceSpans(serverUrl, traceId, timeoutMs), listBenchmarkOptions(storage)]);
  if (spans.length === 0) throw new Error(`Trace ${traceId} has no spans in the trace store.`);
  const brief = buildTraceBrief(spans, { traceId });
  // Never present a capped read as the whole trace.
  const truncated = spans.length >= TEST_CHAT_SPAN_LIMIT;
  const briefText = renderTraceBrief(brief) + (truncated ? `\n\nOnly the first ${TEST_CHAT_SPAN_LIMIT} spans of this trace were read: later calls, errors and the final answer may be missing.` : '');
  const opening = openingTurn(brief);
  return {
    markdown: briefText,
    refs,
    loaded: [`trace ${traceId} (${brief.spanCount}${truncated ? '+' : ''} spans)`],
    kickoff: (reply: string) => buildInterviewKickoff({ briefText, opening, benchmarks, reply }),
    interview: { brief, opening, benchmarks, truncated },
  };
}
