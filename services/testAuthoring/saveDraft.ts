/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Save a confirmed draft (browser side): store the test case with its trace
 * provenance, then add it to the chosen benchmark. Shared by the chat's draft
 * card and the "Add as test case" form, so both write exactly the same case.
 *
 * Only ever called from an explicit Save press — never by the assistant.
 */

import { asyncTestCaseStorage } from '@/services/storage/asyncTestCaseStorage';
import { asyncBenchmarkStorage } from '@/services/storage/asyncBenchmarkStorage';
import type { Benchmark, TestCase } from '@/types';
import { draftToTestCaseInput, type TestCaseDraft } from './draft';

export interface SaveDraftResult {
  testCase: TestCase;
  benchmark?: Benchmark;
  /** Set when the case was stored but the benchmark step failed (the case is NOT rolled back; a retry must not create a twin). */
  benchmarkError?: string;
}

export async function saveDraft(draft: TestCaseDraft, onStored?: (testCase: TestCase) => void): Promise<SaveDraftResult> {
  const testCase = await asyncTestCaseStorage.create(draftToTestCaseInput(draft));
  onStored?.(testCase);
  const target = draft.benchmark;
  if (!target) return { testCase };
  try {
    if (target.isNew || !target.id) {
      const benchmark = await asyncBenchmarkStorage.create({
        name: target.name.trim(),
        description: 'Created from a trace',
        currentVersion: 1,
        versions: [{ version: 1, createdAt: new Date().toISOString(), testCaseIds: [testCase.id] }],
        testCaseIds: [testCase.id],
        runs: [],
      });
      return { testCase, benchmark };
    }
    const existing = await asyncBenchmarkStorage.getById(target.id);
    if (!existing) throw new Error(`benchmark "${target.name}" no longer exists`);
    const ids = Array.from(new Set([...(existing.testCaseIds || []), testCase.id]));
    const updated = await asyncBenchmarkStorage.updateTestCases(existing.id, ids);
    if (!updated) throw new Error(`adding it to "${existing.name}" failed`);
    return { testCase, benchmark: updated };
  } catch (e) {
    return { testCase, benchmarkError: e instanceof Error ? e.message : 'adding it to the benchmark failed' };
  }
}
