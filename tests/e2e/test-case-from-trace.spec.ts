/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * e2e: create a test case from a trace.
 *
 *   - Agent Traces → expand a trace → "Add as test case": the prompt is
 *     pre-filled from the trace (the last user turn; never the system
 *     instructions or the retrieved context), the agent's output is shown
 *     read-only, the expected outcome is EMPTY and save is blocked until it
 *     is written; saving stores the case (real storage) and adds it to a new
 *     benchmark.
 *   - Links both ways: the test case page shows "Created from trace <id>"
 *     → `/agent-traces?traceId=` opens exactly that trace, and the trace view
 *     shows "Test case exists: <name>" from the real reverse lookup.
 *   - A trace with no recorded user input opens with an empty prompt and the
 *     reason, and stays blocked.
 *   - Real-shaped list: 3 traces, two with IDENTICAL prompts — the link is by
 *     trace id, so the sibling trace does not claim the case.
 *
 * Traces are stubbed at the network boundary (`/api/traces`, the pattern the
 * other traces specs use — no live trace cluster); test cases and benchmarks
 * go to the real backend and are tracked for cleanup.
 */

import { test, expect } from './fixtures/test-fixtures';
import { uniqueTestName } from '../helpers/testDataTracker';

// Distinct first 8 chars: that is all the list row shows.
const T = {
  refund: 'e2ea1111000000000000000000000aa1',
  refundTwin: 'e2eb2222000000000000000000000aa2',
  noInput: 'e2ec3333000000000000000000000aa3',
};
const SYSTEM = 'You are a help-center assistant. Answer only from the knowledge base.';
const RETRIEVED = 'Doc 17: Refunds are processed within 5 business days.';
const PROMPT = 'How long does a refund take?';
const ANSWER = 'Refunds take 5 business days.';

const now = Date.now();
const iso = (offsetMs: number) => new Date(now - 10 * 60_000 + offsetMs).toISOString();

function helpCenterTrace(traceId: string, startOffset: number) {
  const root = `${traceId.slice(0, 15)}0`;
  return [
    {
      traceId, spanId: root, parentSpanId: '', name: 'POST /invoke', status: 'OK',
      startTime: iso(startOffset), endTime: iso(startOffset + 5000), duration: 5000,
      attributes: { 'service.name': 'help-center-agent', 'http.request.method': 'POST' }, events: [],
    },
    {
      traceId, spanId: `${traceId.slice(0, 15)}1`, parentSpanId: root, name: 'chat demo-model', status: 'OK',
      startTime: iso(startOffset + 100), endTime: iso(startOffset + 1000), duration: 900,
      attributes: {
        'service.name': 'help-center-agent', 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': 'demo-model',
        'gen_ai.system_instructions': SYSTEM,
        'gen_ai.input.messages': JSON.stringify([
          { role: 'system', parts: [{ type: 'text', content: SYSTEM }] },
          { role: 'user', parts: [{ type: 'text', content: 'Hi, I have a question about my order.' }] },
          { role: 'assistant', parts: [{ type: 'text', content: 'Sure — what would you like to know?' }] },
          { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'search_docs', arguments: { q: 'refund' } }] },
          { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c1', result: RETRIEVED }] },
          { role: 'user', parts: [{ type: 'text', content: PROMPT }] },
        ]),
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: ANSWER }] }]),
      },
      events: [],
    },
    {
      traceId, spanId: `${traceId.slice(0, 15)}2`, parentSpanId: root, name: 'execute_tool search_docs', status: 'OK',
      startTime: iso(startOffset + 1100), endTime: iso(startOffset + 1400), duration: 300,
      attributes: { 'service.name': 'help-center-agent', 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'search_docs', 'gen_ai.tool.call.result': RETRIEVED }, events: [],
    },
  ];
}
function noInputTrace(traceId: string, startOffset: number) {
  const root = `${traceId.slice(0, 15)}0`;
  return [
    { traceId, spanId: root, parentSpanId: '', name: 'POST /invoke', status: 'OK', startTime: iso(startOffset), endTime: iso(startOffset + 2000), duration: 2000, attributes: { 'service.name': 'help-center-agent' }, events: [] },
    {
      traceId, spanId: `${traceId.slice(0, 15)}1`, parentSpanId: root, name: 'chat demo-model', status: 'OK',
      startTime: iso(startOffset + 100), endTime: iso(startOffset + 600), duration: 500,
      attributes: { 'service.name': 'help-center-agent', 'gen_ai.operation.name': 'chat', 'gen_ai.system_instructions': SYSTEM, 'gen_ai.input.messages': JSON.stringify([{ role: 'system', parts: [{ type: 'text', content: SYSTEM }] }]) },
      events: [],
    },
  ];
}
const ALL_SPANS = [...helpCenterTrace(T.refund, 0), ...helpCenterTrace(T.refundTwin, 60_000), ...noInputTrace(T.noInput, 120_000)];

async function stubTraces(page: import('@playwright/test').Page) {
  await page.route('**/api/traces/health**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'ok', backend: 'opensearch' }) }));
  await page.route('**/api/traces', async route => {
    const body = route.request().postDataJSON?.() ?? {};
    const spans = body.traceId ? ALL_SPANS.filter(s => s.traceId === body.traceId) : ALL_SPANS;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ spans, total: spans.length, hasMore: false, nextCursor: null, backend: 'opensearch' }) });
  });
}

/** Click the list row of a trace (its first 8 hex chars are what the row shows). */
async function expandTrace(page: import('@playwright/test').Page, traceId: string) {
  const row = page.locator('tr', { hasText: `${traceId.slice(0, 8)}…` }).first();
  await expect(row).toBeVisible();
  await row.locator('td').first().click();
  await expect(page.getByTestId('add-as-test-case')).toBeVisible();
}

/** "Add as test case" opens the chat; the form is one tap away ("Form"). */
async function openForm(page: import('@playwright/test').Page) {
  await page.getByTestId('add-as-test-case').click();
  await page.getByTestId('test-chat-open-form').click();
  await expect(page.getByTestId('from-trace-dialog')).toBeVisible();
}

test.describe('Create a test case from a trace', () => {
  test.beforeEach(async ({ page }) => {
    await stubTraces(page);
  });

  test('form pre-fill, blocked save, store with provenance, links both ways', async ({ page, testData }) => {
    await page.goto('/agent-traces');
    await expandTrace(page, T.refund);

    // Nothing links to this trace yet.
    await expect(page.getByTestId('trace-linked-test-cases')).toHaveCount(0);
    await openForm(page);
    const dialog = page.getByTestId('from-trace-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('from-trace-trace-id')).toHaveText(T.refund);

    // Pre-filled from the last user turn — not the earlier turn, the system prompt or the retrieved doc.
    const prompt = dialog.getByTestId('from-trace-prompt');
    await expect(prompt).toHaveValue(PROMPT);
    await expect(dialog.getByTestId('from-trace-agent-output')).toHaveText(ANSWER);
    const expected = dialog.getByTestId('from-trace-expected');
    await expect(expected).toHaveValue('');
    const save = dialog.getByTestId('from-trace-save');
    await expect(save).toBeDisabled();

    // Blocked until the expectation is written; the agent's answer is not offered as one.
    await expected.fill('   ');
    await expect(save).toBeDisabled();
    const caseName = uniqueTestName('from-trace-refund');
    await dialog.getByTestId('from-trace-name').fill(caseName);
    await expected.fill('States the refund window is 5 business days');
    await expect(save).toBeEnabled();

    const benchName = uniqueTestName('from-trace-bench');
    await dialog.getByTestId('from-trace-benchmark').selectOption('__new__');
    await expect(save).toBeDisabled(); // a new benchmark needs a name
    await dialog.getByTestId('from-trace-new-benchmark-name').fill(benchName);
    await expect(save).toBeEnabled();

    const [createRes] = await Promise.all([
      page.waitForResponse(r => r.url().includes('/api/storage/test-cases') && r.request().method() === 'POST'),
      save.click(),
    ]);
    const created = await createRes.json();
    testData.testCase(created.id);
    expect(created).toMatchObject({ name: caseName, initialPrompt: PROMPT, labels: ['source:trace'], sourceTraceId: T.refund, sourceSpanId: `${T.refund.slice(0, 15)}1`, expectedOutcomes: ['States the refund window is 5 business days'] });

    const confirmation = dialog.getByTestId('from-trace-created');
    await expect(confirmation).toContainText(`Saved ${caseName}`);
    await expect(confirmation).toContainText(benchName);
    await expect(confirmation).toContainText('now v1');
    const benchHref = await confirmation.locator(`a[href*="/evaluations/benchmarks/"]`).getAttribute('href');
    testData.benchmark(decodeURIComponent(benchHref!.split('/evaluations/benchmarks/')[1]));

    // The trace view now says a test case exists for it.
    await dialog.getByTestId('from-trace-done').click();
    await expect(page.getByTestId('trace-linked-test-cases')).toContainText('Test case exists:');
    await expect(page.getByTestId('trace-linked-test-cases')).toContainText(caseName);

    // Trace → test case.
    await page.getByTestId('trace-linked-test-cases').getByRole('link', { name: caseName }).click();
    await expect(page).toHaveURL(new RegExp(`/evaluations/test-cases/${created.id}$`));
    await expect(page.getByRole('heading', { name: caseName })).toBeVisible();
    const back = page.getByTestId('created-from-trace-link');
    await expect(back).toContainText('Created from trace');
    await expect(back).toContainText(T.refund.slice(0, 16));
    await expect(back).toHaveAttribute('href', `/agent-traces?traceId=${T.refund}`);

    // Test case → trace: the deep link opens exactly that trace, expanded, with the (real) reverse lookup.
    await back.click();
    await expect(page).toHaveURL(new RegExp(`/agent-traces\\?traceId=${T.refund}$`));
    await expect(page.getByTestId('pinned-trace-banner')).toContainText(`Showing trace ${T.refund}`);
    await expect(page.getByTestId('add-as-test-case')).toBeVisible();
    await expect(page.getByTestId('trace-linked-test-cases')).toContainText(caseName);
    await expect(page.locator('tr', { hasText: `${T.refundTwin.slice(0, 8)}…` })).toHaveCount(0);

    // Back to the full list.
    await page.getByRole('button', { name: 'Back to all traces' }).click();
    await expect(page).toHaveURL(/\/agent-traces$/);
    await expect(page.locator('tr', { hasText: `${T.refundTwin.slice(0, 8)}…` }).first()).toBeVisible();
  });

  test('a trace with no recorded user input opens with an empty prompt and says why', async ({ page }) => {
    await page.goto('/agent-traces');
    await expandTrace(page, T.noInput);
    await openForm(page);
    const dialog = page.getByTestId('from-trace-dialog');
    await expect(dialog.getByTestId('from-trace-prompt')).toHaveValue('');
    await expect(dialog.getByTestId('from-trace-prompt-reason')).toContainText('no user input recorded in this trace');
    await expect(dialog.getByTestId('from-trace-agent-output')).toHaveText('Not recorded in this trace.');
    await dialog.getByTestId('from-trace-expected').fill('Something');
    await expect(dialog.getByTestId('from-trace-save')).toBeDisabled(); // no prompt either
    await dialog.getByTestId('from-trace-prompt').fill('Typed by hand');
    await expect(dialog.getByTestId('from-trace-save')).toBeEnabled();
  });

  test('identical prompts in two traces: the case belongs to the trace it was created from', async ({ page, testData }) => {
    await page.goto('/agent-traces');
    await expandTrace(page, T.refundTwin);
    await openForm(page);
    const dialog = page.getByTestId('from-trace-dialog');
    await expect(dialog.getByTestId('from-trace-prompt')).toHaveValue(PROMPT); // same prompt as the sibling trace
    const caseName = uniqueTestName('from-trace-twin');
    await dialog.getByTestId('from-trace-name').fill(caseName);
    await dialog.getByTestId('from-trace-expected').fill('Gives the refund window');
    const [createRes] = await Promise.all([
      page.waitForResponse(r => r.url().includes('/api/storage/test-cases') && r.request().method() === 'POST'),
      dialog.getByTestId('from-trace-save').click(),
    ]);
    const created = await createRes.json();
    testData.testCase(created.id);
    expect(created.sourceTraceId).toBe(T.refundTwin);
    await dialog.getByTestId('from-trace-done').click();
    await expect(page.getByTestId('trace-linked-test-cases')).toContainText(caseName);

    // The sibling trace with the identical prompt is NOT linked to this case
    // (the chip may be absent, or — when another test linked its own case to
    // that trace concurrently — present without this case's name).
    await page.goto(`/agent-traces?traceId=${T.refund}`);
    await expect(page.getByTestId('add-as-test-case')).toBeVisible();
    await expect(page.getByTestId('pinned-trace-banner')).toBeVisible();
    await expect(page.getByTestId('trace-linked-test-cases').filter({ hasText: caseName })).toHaveCount(0);
  });
});
