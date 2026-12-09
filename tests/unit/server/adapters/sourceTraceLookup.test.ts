/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Reverse lookup "test cases created from trace X" on BOTH storage adapters:
 * `testCases.search({ sourceTraceId })`. The file adapter filters the real
 * documents it wrote; the OpenSearch adapter must issue an exact term query
 * (not a scan of every test case) and keep only the latest version per id.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

jest.mock('@/server/middleware/dataSourceConfig', () => ({
  STORAGE_INDEXES: { testCases: 'evals_test_cases', benchmarks: 'evals_experiments', runs: 'evals_runs', analytics: 'evals_analytics' },
}));
jest.mock('@/server/services/migrationLock', () => ({
  assertNotMigrating: jest.fn(),
  MigrationInProgressError: class MigrationInProgressError extends Error {},
}));

import { FileStorageModule } from '@/server/adapters/file/StorageModule';
import { OpenSearchStorageModule } from '@/server/adapters/opensearch/StorageModule';
import { INDEX_MAPPINGS } from '@/server/constants/indexMappings';

const TRACE_A = 'a54f35c518ca4fe4b86b07f10aeea457';
const TRACE_B = 'b7ad6b7169203331b7ad6b7169203331';

describe('file adapter — search({ sourceTraceId })', () => {
  let tmpDir: string;
  let storage: FileStorageModule;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-source-trace-'));
    storage = new FileStorageModule(tmpDir);
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('returns exactly the cases created from that trace, latest version each, and persists sourceTraceId/sourceSpanId', async () => {
    const a1 = await storage.testCases.create({ name: 'from trace a54f35c5', initialPrompt: 'q', labels: ['source:trace'], sourceTraceId: TRACE_A, sourceSpanId: '3000000000000001' });
    const a2 = await storage.testCases.create({ name: 'from trace a54f35c5 (2)', initialPrompt: 'q', labels: ['source:trace'], sourceTraceId: TRACE_A });
    await storage.testCases.create({ name: 'from trace b7ad6b71', initialPrompt: 'q', labels: ['source:trace'], sourceTraceId: TRACE_B });
    await storage.testCases.create({ name: 'hand-written', initialPrompt: 'q', labels: [] });
    // A new version keeps the provenance (update merges over the current doc).
    await storage.testCases.update(a1.id, { expectedOutcomes: ['names the regions'] });

    const { items, total } = await storage.testCases.search({ sourceTraceId: TRACE_A });
    expect(total).toBe(2);
    expect(items.map(tc => tc.id).sort()).toEqual([a1.id, a2.id].sort());
    const v2 = items.find(tc => tc.id === a1.id)!;
    expect(v2.currentVersion).toBe(2);
    expect(v2.sourceTraceId).toBe(TRACE_A);
    expect(v2.sourceSpanId).toBe('3000000000000001');

    expect((await storage.testCases.search({ sourceTraceId: 'ffff' })).items).toEqual([]);
    // Unfiltered search is unaffected.
    expect((await storage.testCases.search({})).total).toBe(4);
  });
});

describe('OpenSearch adapter — search({ sourceTraceId })', () => {
  function client() {
    return {
      search: jest.fn(), get: jest.fn(), index: jest.fn(), delete: jest.fn(), deleteByQuery: jest.fn(), update: jest.fn(),
      cluster: { health: jest.fn() }, cat: { indices: jest.fn() },
    };
  }
  const hits = (docs: any[]) => ({ body: { hits: { total: { value: docs.length, relation: 'eq' }, hits: docs.map(d => ({ _source: d })) } } });

  it('issues one exact term query on sourceTraceId (plus the .keyword sub-field) and dedups to the latest version', async () => {
    const c = client();
    c.search.mockResolvedValue(hits([
      { id: 'tc-1', name: 'v1', version: 1, sourceTraceId: TRACE_A, createdAt: '2026-06-01T00:00:00Z' },
      { id: 'tc-1', name: 'v2', version: 2, sourceTraceId: TRACE_A, createdAt: '2026-06-02T00:00:00Z' },
      { id: 'tc-2', name: 'other', version: 1, sourceTraceId: TRACE_A, createdAt: '2026-06-01T00:00:00Z' },
    ]));
    const mod = new OpenSearchStorageModule(c as any, { get: jest.fn(), put: jest.fn(), list: jest.fn() } as any);

    const { items, total } = await mod.testCases.search({ sourceTraceId: TRACE_A });

    expect(c.search).toHaveBeenCalledTimes(1);
    const body = (c.search.mock.calls[0][0] as any).body;
    expect(body.query).toEqual({
      bool: {
        should: [{ term: { sourceTraceId: TRACE_A } }, { term: { 'sourceTraceId.keyword': TRACE_A } }],
        minimum_should_match: 1,
      },
    });
    expect(body.query.match_all).toBeUndefined();
    expect(total).toBe(2);
    expect(items.map(i => `${i.id}:${i.name}`).sort()).toEqual(['tc-1:v2', 'tc-2:other']);
  });

  it('an index that does not exist yet is an empty result, not an error', async () => {
    const c = client();
    const err: any = new Error('index_not_found_exception');
    err.meta = { statusCode: 404, body: { error: { type: 'index_not_found_exception' } } };
    c.search.mockRejectedValue(err);
    const mod = new OpenSearchStorageModule(c as any, { get: jest.fn(), put: jest.fn(), list: jest.fn() } as any);
    expect(await mod.testCases.search({ sourceTraceId: TRACE_A })).toEqual({ items: [], total: 0 });
  });

  it('the test-cases index maps sourceTraceId / sourceSpanId as keyword', () => {
    const props = INDEX_MAPPINGS['evals_test_cases'].mappings.properties;
    expect(props.sourceTraceId).toEqual({ type: 'keyword' });
    expect(props.sourceSpanId).toEqual({ type: 'keyword' });
  });
});
