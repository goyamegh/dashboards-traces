/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * "Add as test case" — turn a trace into a stored test case.
 *
 * The prompt is pre-filled from the trace (see
 * services/traces/testCaseFromTrace.ts) and editable; the agent's output is
 * shown read-only for reference; the expected outcome starts EMPTY and is
 * required — the form never copies the agent's own answer into it, because a
 * test that expects whatever the agent said would pass without checking
 * anything. The case is stored with `sourceTraceId` + the label
 * `source:trace`, and optionally added to an existing or new benchmark
 * (adding bumps the benchmark version through the normal update path).
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, Plus } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { asyncBenchmarkStorage } from '@/services/storage/asyncBenchmarkStorage';
import {
  defaultTestCaseNameForTrace,
  extractTestCaseSeedFromTrace,
} from '@/services/traces/testCaseFromTrace';
import type { TestCaseDraft } from '@/services/testAuthoring/draft';
import { saveDraft } from '@/services/testAuthoring/saveDraft';
import type { Benchmark, Span, TestCase } from '@/types';

const NEW_BENCHMARK = '__new__';
const NO_BENCHMARK = '__none__';

export interface CreateTestCaseFromTraceDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  traceId: string;
  spans: Span[];
  serviceName?: string;
  /** Called as soon as the test case is stored (before any benchmark step). */
  onCreated?: (testCase: TestCase) => void;
  /**
   * A draft from the chat ("Edit details"): the form opens with its name,
   * prompt, expected outcomes (one per line) and benchmark filled in, and
   * keeps its checks when saving.
   */
  initialDraft?: TestCaseDraft;
}

export const CreateTestCaseFromTraceDialog: React.FC<CreateTestCaseFromTraceDialogProps> = ({
  open,
  onOpenChange,
  traceId,
  spans,
  serviceName,
  onCreated,
  initialDraft,
}) => {
  const seed = useMemo(() => extractTestCaseSeedFromTrace(spans, serviceName), [spans, serviceName]);

  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [expected, setExpected] = useState('');
  const [benchmarkChoice, setBenchmarkChoice] = useState<string>(NO_BENCHMARK);
  const [newBenchmarkName, setNewBenchmarkName] = useState('');
  const [benchmarks, setBenchmarks] = useState<Benchmark[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ testCase: TestCase; benchmark?: Benchmark } | null>(null);

  // Reset the form every time the dialog opens for a trace.
  useEffect(() => {
    if (!open) return;
    setName(initialDraft?.name || defaultTestCaseNameForTrace(traceId));
    setPrompt(initialDraft?.prompt || seed.prompt);
    setExpected(initialDraft ? initialDraft.expectedOutcomes.join('\n') : '');
    setBenchmarkChoice(initialDraft?.benchmark ? (initialDraft.benchmark.isNew || !initialDraft.benchmark.id ? NEW_BENCHMARK : initialDraft.benchmark.id) : NO_BENCHMARK);
    setNewBenchmarkName(initialDraft?.benchmark?.isNew ? initialDraft.benchmark.name : '');
    setError(null);
    setCreated(null);
    setSaving(false);
    asyncBenchmarkStorage.getAll({ includeSample: false })
      .then(list => setBenchmarks(list.filter(b => !b.id.startsWith('demo-'))))
      .catch(() => setBenchmarks([]));
  }, [open, traceId, seed.prompt, initialDraft]);

  const needsNewName = benchmarkChoice === NEW_BENCHMARK;
  const canSave =
    !saving &&
    !created &&
    name.trim().length > 0 &&
    prompt.trim().length > 0 &&
    expected.trim().length > 0 &&
    (!needsNewName || newBenchmarkName.trim().length > 0);

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const samePrompt = prompt.trim() === seed.prompt.trim();
      const existing = benchmarks.find(b => b.id === benchmarkChoice);
      const result = await saveDraft({
        name: name.trim(),
        prompt: prompt.trim(),
        // From the chat: one outcome per line. Typed here: the text as written.
        expectedOutcomes: initialDraft ? expected.split('\n').map(l => l.trim()).filter(Boolean) : [expected.trim()],
        checks: initialDraft?.checks ?? [],
        benchmark: benchmarkChoice === NEW_BENCHMARK
          ? { name: newBenchmarkName.trim(), isNew: true }
          : existing ? { id: existing.id, name: existing.name } : null,
        sourceTraceId: traceId,
        ...(seed.sourceSpanId && samePrompt ? { sourceSpanId: seed.sourceSpanId } : {}),
      }, {
        existingBenchmark: existing,
        onStored: testCase => {
          // The case is stored from here on: whatever happens to the benchmark
          // step, the dialog shows the saved case (a retry must never create a twin).
          setCreated({ testCase });
          onCreated?.(testCase);
        },
      });
      if (result.benchmarkError) {
        setError(`Test case saved, but ${result.benchmarkError}. Add it from the benchmark page.`);
        return;
      }
      if (result.benchmark) setCreated({ testCase: result.testCase, benchmark: result.benchmark });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to save the test case');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto" data-testid="from-trace-dialog">
        <DialogHeader>
          <DialogTitle>Add as test case</DialogTitle>
          <DialogDescription>
            From trace <code className="text-[11px]" data-testid="from-trace-trace-id">{traceId}</code>.
            The prompt comes from the trace; the expected outcome is yours to write.
          </DialogDescription>
        </DialogHeader>

        {created ? (
          <div className="space-y-3 text-sm" data-testid="from-trace-created">
            <p>
              Saved{' '}
              <Link
                to={`/evaluations/test-cases/${encodeURIComponent(created.testCase.id)}`}
                className="text-opensearch-blue hover:underline font-medium"
                data-testid="from-trace-created-link"
              >
                {created.testCase.name}
              </Link>
              {created.benchmark && (
                <>
                  {' '}and added it to benchmark{' '}
                  <Link
                    to={`/evaluations/benchmarks/${encodeURIComponent(created.benchmark.id)}`}
                    className="text-opensearch-blue hover:underline font-medium"
                  >
                    {created.benchmark.name}
                  </Link>
                  {' '}(now v{created.benchmark.currentVersion})
                </>
              )}
              .
            </p>
            {error && (
              <p className="text-xs text-red-500" role="alert" data-testid="from-trace-error">{error}</p>
            )}
            <DialogFooter>
              <Button size="sm" onClick={() => onOpenChange(false)} data-testid="from-trace-done">Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4 text-sm">
            <div className="space-y-1.5">
              <Label htmlFor="from-trace-name">Name</Label>
              <Input
                id="from-trace-name"
                value={name}
                onChange={e => setName(e.target.value)}
                className="h-8 text-xs"
                data-testid="from-trace-name"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="from-trace-prompt">Prompt</Label>
              <Textarea
                id="from-trace-prompt"
                value={prompt}
                onChange={e => setPrompt(e.target.value)}
                rows={4}
                className="text-xs font-mono"
                placeholder="The user's request to replay against the agent"
                data-testid="from-trace-prompt"
              />
              {seed.prompt ? (
                <p className="text-[11px] text-muted-foreground">
                  Pre-filled from the trace{seed.sourceSpanId ? <> (span <code>{seed.sourceSpanId}</code>)</> : null}. Edit if needed.
                </p>
              ) : (
                <p className="text-[11px] text-amber-600 dark:text-amber-400" data-testid="from-trace-prompt-reason">
                  Prompt not pre-filled: {seed.reason}. Type the user's request yourself.
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label>Agent output in this trace <span className="text-muted-foreground font-normal">(read-only, for reference)</span></Label>
              <pre
                className="max-h-40 overflow-auto rounded border bg-muted/40 p-2 text-[11px] whitespace-pre-wrap break-words text-muted-foreground"
                data-testid="from-trace-agent-output"
              >
                {seed.agentOutput || 'Not recorded in this trace.'}
              </pre>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="from-trace-expected">
                Expected outcome <span className="text-red-500">*</span>
              </Label>
              <Textarea
                id="from-trace-expected"
                value={expected}
                onChange={e => setExpected(e.target.value)}
                rows={3}
                className="text-xs"
                placeholder="What does a correct answer look like? e.g. names the three affected regions and recommends rolling back"
                data-testid="from-trace-expected"
                required
              />
              <p className="text-[11px] text-muted-foreground">
                Left empty on purpose — the agent's own answer is never the expectation.
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="from-trace-benchmark">Add to benchmark</Label>
              <select
                id="from-trace-benchmark"
                value={benchmarkChoice}
                onChange={e => setBenchmarkChoice(e.target.value)}
                className="w-full h-8 text-xs px-2 bg-background border border-border rounded"
                data-testid="from-trace-benchmark"
              >
                <option value={NO_BENCHMARK}>None — just save the test case</option>
                <option value={NEW_BENCHMARK}>New benchmark…</option>
                {benchmarks.length > 0 && <option disabled>──────────</option>}
                {benchmarks.map(b => (
                  <option key={b.id} value={b.id}>{b.name} (v{b.currentVersion ?? 1}, {b.testCaseIds?.length ?? 0} cases)</option>
                ))}
              </select>
              {needsNewName && (
                <Input
                  value={newBenchmarkName}
                  onChange={e => setNewBenchmarkName(e.target.value)}
                  placeholder="New benchmark name"
                  className="h-8 text-xs"
                  data-testid="from-trace-new-benchmark-name"
                />
              )}
            </div>

            {error && (
              <p className="text-xs text-red-500" role="alert" data-testid="from-trace-error">{error}</p>
            )}

            <DialogFooter className="gap-2">
              <Button variant="outline" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>
                Cancel
              </Button>
              <Button
                size="sm"
                onClick={handleSave}
                disabled={!canSave}
                title={!expected.trim() ? 'Write the expected outcome first' : undefined}
                data-testid="from-trace-save"
              >
                {saving ? <Loader2 size={12} className="mr-1 animate-spin" /> : <Plus size={12} className="mr-1" />}
                Save test case
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default CreateTestCaseFromTraceDialog;
