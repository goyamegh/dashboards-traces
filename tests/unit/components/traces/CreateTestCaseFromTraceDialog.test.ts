/**
 * @jest-environment jsdom
 */

/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * "Add as test case" dialog: prompt pre-filled from the trace and editable,
 * agent output read-only, expected outcome EMPTY and required (save blocked
 * until written, the agent's answer never copied in), the stored document
 * carries sourceTraceId / sourceSpanId / `source:trace`, and adding to an
 * existing benchmark goes through the version-bumping update path.
 */

import * as React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { CreateTestCaseFromTraceDialog } from '@/components/traces/CreateTestCaseFromTraceDialog';
import type { Span } from '@/types';

const TRACE = 'a54f35c518ca4fe4b86b07f10aeea457';
const spans: Span[] = [
  { traceId: TRACE, spanId: 'root', name: 'POST /invoke', status: 'OK', startTime: '2026-06-01T10:00:00.000Z', endTime: '2026-06-01T10:00:05.000Z', attributes: {}, events: [] },
  {
    traceId: TRACE, spanId: 'chat-1', parentSpanId: 'root', name: 'chat demo-model', status: 'OK',
    startTime: '2026-06-01T10:00:00.100Z', endTime: '2026-06-01T10:00:01.000Z', events: [],
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.system_instructions': 'You are a help-center assistant.',
      'gen_ai.input.messages': JSON.stringify([
        { role: 'system', parts: [{ type: 'text', content: 'You are a help-center assistant.' }] },
        { role: 'user', parts: [{ type: 'text', content: 'How long does a refund take?' }] },
      ]),
      'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: 'Refunds take 5 business days.' }] }]),
    },
  },
];

const requests: Array<{ method: string; url: string; body?: any }> = [];
const existingBenchmark = {
  id: 'bench-1', name: 'Help-center QA', currentVersion: 1, testCaseIds: ['tc-old'], runs: [],
  versions: [{ version: 1, createdAt: '2026-01-01T00:00:00Z', testCaseIds: ['tc-old'] }],
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  requests.length = 0;
  (global as any).fetch = jest.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, url: String(url), body });
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data, text: async () => JSON.stringify(data) });
    if (String(url).includes('/api/storage/benchmarks') && method === 'GET') {
      return json({ benchmarks: [existingBenchmark], total: 1, meta: {} });
    }
    if (String(url).endsWith('/api/storage/test-cases') && method === 'POST') {
      return json({ ...body, id: 'tc-new', version: 1, createdAt: 'now', updatedAt: 'now' }, 201);
    }
    if (String(url).includes('/api/storage/benchmarks/bench-1') && method === 'PUT') {
      return json({ ...existingBenchmark, testCaseIds: body.testCaseIds, currentVersion: 2 });
    }
    return json({ error: `unexpected ${method} ${url}` }, 500);
  });
});
afterEach(cleanup);

function open(props: Partial<React.ComponentProps<typeof CreateTestCaseFromTraceDialog>> = {}) {
  const onCreated = jest.fn();
  render(
    React.createElement(
      MemoryRouter,
      null,
      React.createElement(CreateTestCaseFromTraceDialog, {
        open: true, onOpenChange: () => {}, traceId: TRACE, spans, onCreated, ...props,
      }),
    ),
  );
  return { onCreated };
}

describe('CreateTestCaseFromTraceDialog', () => {
  it('pre-fills the prompt, shows the agent output read-only, leaves the expectation empty and blocks save', async () => {
    open();
    await waitFor(() => expect(screen.getByText(/Help-center QA/)).toBeTruthy());
    const prompt = screen.getByTestId('from-trace-prompt') as HTMLTextAreaElement;
    expect(prompt.value).toBe('How long does a refund take?');
    expect(screen.getByTestId('from-trace-agent-output').textContent).toBe('Refunds take 5 business days.');
    const expected = screen.getByTestId('from-trace-expected') as HTMLTextAreaElement;
    expect(expected.value).toBe('');
    expect(expected.required).toBe(true);
    expect((screen.getByTestId('from-trace-save') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('from-trace-prompt-reason')).toBeNull();
  });

  it('a trace with no user input opens with an empty prompt and says why', async () => {
    open({ spans: [spans[0]] });
    await waitFor(() => expect(screen.getByText(/Help-center QA/)).toBeTruthy());
    expect((screen.getByTestId('from-trace-prompt') as HTMLTextAreaElement).value).toBe('');
    expect(screen.getByTestId('from-trace-prompt-reason').textContent).toContain('no user input recorded in this trace');
    expect((screen.getByTestId('from-trace-save') as HTMLButtonElement).disabled).toBe(true);
  });

  it('saves with sourceTraceId / sourceSpanId / source:trace once the expectation is written, and bumps the chosen benchmark', async () => {
    const { onCreated } = open();
    await waitFor(() => expect(screen.getByText(/Help-center QA/)).toBeTruthy());
    fireEvent.change(screen.getByTestId('from-trace-expected'), { target: { value: 'States the refund window is 5 business days' } });
    fireEvent.change(screen.getByTestId('from-trace-benchmark'), { target: { value: 'bench-1' } });
    const save = screen.getByTestId('from-trace-save') as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);

    await waitFor(() => expect(screen.getByTestId('from-trace-created')).toBeTruthy());
    const create = requests.find(r => r.method === 'POST' && r.url.endsWith('/api/storage/test-cases'))!;
    expect(create.body).toMatchObject({
      name: 'from trace a54f35c5',
      initialPrompt: 'How long does a refund take?',
      expectedOutcomes: ['States the refund window is 5 business days'],
      labels: ['source:trace'],
      sourceTraceId: TRACE,
      sourceSpanId: 'chat-1',
    });
    // The agent's own answer is never the expectation.
    expect(JSON.stringify(create.body.expectedOutcomes)).not.toContain('Refunds take 5 business days');

    const bump = requests.find(r => r.method === 'PUT' && r.url.includes('/benchmarks/bench-1'))!;
    expect(bump.body.testCaseIds).toEqual(['tc-old', 'tc-new']);
    expect(screen.getByTestId('from-trace-created').textContent).toContain('now v2');
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'tc-new' }));
  });

  it('an edited prompt is stored as typed and drops the span pointer', async () => {
    open();
    fireEvent.change(screen.getByTestId('from-trace-prompt'), { target: { value: 'How long does a refund take in the EU?' } });
    fireEvent.change(screen.getByTestId('from-trace-expected'), { target: { value: 'Mentions 14 days' } });
    fireEvent.click(screen.getByTestId('from-trace-save'));
    await waitFor(() => expect(screen.getByTestId('from-trace-created')).toBeTruthy());
    const create = requests.find(r => r.method === 'POST' && r.url.endsWith('/api/storage/test-cases'))!;
    expect(create.body.initialPrompt).toBe('How long does a refund take in the EU?');
    expect(create.body.sourceTraceId).toBe(TRACE);
    expect(create.body.sourceSpanId).toBeUndefined();
    expect(requests.some(r => r.method === 'PUT')).toBe(false);
  });

  it('when the benchmark step fails AFTER the case is saved, the saved case stays and save cannot run again (no twin)', async () => {
    const { onCreated } = open();
    await waitFor(() => expect(screen.getByText(/Help-center QA/)).toBeTruthy());
    fireEvent.change(screen.getByTestId('from-trace-expected'), { target: { value: 'ok' } });
    fireEvent.change(screen.getByTestId('from-trace-benchmark'), { target: { value: 'bench-1' } });
    const original = (global as any).fetch;
    (global as any).fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/benchmarks/bench-1') && init?.method === 'PUT') {
        return { ok: false, status: 500, json: async () => ({ error: 'storage down' }), text: async () => 'storage down' };
      }
      return original(url, init);
    });
    fireEvent.click(screen.getByTestId('from-trace-save'));
    await waitFor(() => expect(screen.getByTestId('from-trace-error')).toBeTruthy());
    expect(screen.getByTestId('from-trace-created')).toBeTruthy();
    expect(screen.getByTestId('from-trace-error').textContent).toMatch(/Test case saved, but/);
    expect(screen.queryByTestId('from-trace-save')).toBeNull();
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(requests.filter(r => r.method === 'POST' && r.url.endsWith('/api/storage/test-cases'))).toHaveLength(1);
  });

  it('a new benchmark requires a name and is created with the case as v1', async () => {
    open();
    fireEvent.change(screen.getByTestId('from-trace-expected'), { target: { value: 'ok' } });
    fireEvent.change(screen.getByTestId('from-trace-benchmark'), { target: { value: '__new__' } });
    expect((screen.getByTestId('from-trace-save') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId('from-trace-new-benchmark-name'), { target: { value: 'Real traffic' } });
    (global as any).fetch.mockImplementationOnce(async (url: string, init?: RequestInit) => {
      requests.push({ method: init?.method || 'GET', url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return { ok: true, status: 201, json: async () => ({ ...JSON.parse(String(init!.body)), id: 'tc-new' }), text: async () => '' };
    });
    (global as any).fetch.mockImplementationOnce(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body));
      requests.push({ method: init?.method || 'GET', url: String(url), body });
      return { ok: true, status: 201, json: async () => ({ ...body, id: 'bench-new' }), text: async () => '' };
    });
    fireEvent.click(screen.getByTestId('from-trace-save'));
    await waitFor(() => expect(screen.getByTestId('from-trace-created')).toBeTruthy());
    const createBench = requests.find(r => r.method === 'POST' && r.url.endsWith('/api/storage/benchmarks'))!;
    expect(createBench.body).toMatchObject({ name: 'Real traffic', testCaseIds: ['tc-new'], currentVersion: 1 });
  });
});
