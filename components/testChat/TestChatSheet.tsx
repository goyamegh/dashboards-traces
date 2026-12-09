/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * "New test" — write a test case by chatting about a trace.
 *
 * Phone-first: a full-screen sheet below 640px, a 420px card above. The
 * opening message is built from the trace brief (no model call); the person
 * answers at most three short questions by tapping an option or typing; the
 * conversation ends in a draft card. Nothing is stored until Save is pressed.
 * "Edit details" opens the form with the draft filled in.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ArrowUp, Check, ChevronDown, Loader2, Square, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { asyncBenchmarkStorage } from '@/services/storage/asyncBenchmarkStorage';
import { describeCheck, validateDraft, type TestCaseDraft } from '@/services/testAuthoring/draft';
import { saveDraft, type SaveDraftResult } from '@/services/testAuthoring/saveDraft';
import { formatMs } from '@/services/testAuthoring/traceBrief';
import { INTERVIEW_RULES, type BenchmarkOption } from '@/services/testAuthoring/interview';
import type { Span, TestCase } from '@/types';
import { AskMarkdown } from '@/components/ask/AskShared';
import { useTestChat, type ChatMessage } from './useTestChat';

export interface TestChatSheetProps {
  traceId: string;
  spans: Span[];
  serviceName?: string;
  onClose: () => void;
  /** Open the form, optionally pre-filled with the current draft. */
  onEditDetails: (draft?: TestCaseDraft) => void;
  onCreated?: (testCase: TestCase) => void;
}

export const TestChatSheet: React.FC<TestChatSheetProps> = (props) => {
  // Benchmarks are needed for the no-model interview's last question; loaded once per open.
  const [benchmarks, setBenchmarks] = useState<BenchmarkOption[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    asyncBenchmarkStorage.getAll({ includeSample: false })
      .then((list) => { if (!cancelled) setBenchmarks(list.filter((b) => !b.id.startsWith('demo-')).map((b) => ({ id: b.id, name: b.name, testCaseCount: b.testCaseIds?.length ?? 0 }))); })
      .catch(() => { if (!cancelled) setBenchmarks([]); });
    return () => { cancelled = true; };
  }, []);
  return <TestChatBody {...props} benchmarks={benchmarks ?? EMPTY} />;
};
const EMPTY: BenchmarkOption[] = [];

const TestChatBody: React.FC<TestChatSheetProps & { benchmarks: BenchmarkOption[] }> = ({ traceId, spans, serviceName, benchmarks, onClose, onEditDetails, onCreated }) => {
  const chat = useTestChat({ traceId, spans, serviceName, benchmarks });
  const { brief, messages, mode, model, busy } = chat;
  const [showTrace, setShowTrace] = useState(false);
  const [value, setValue] = useState('');
  const [saved, setSaved] = useState<SaveDraftResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** Synchronous: a double tap on Save must store one test case. */
  const savingRef = useRef(false);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, saved]);

  // The page behind must not scroll (or show its scrollbars) under the sheet.
  useEffect(() => {
    const { overflow } = document.documentElement.style;
    document.documentElement.style.overflow = 'hidden';
    return () => { document.documentElement.style.overflow = overflow; };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const lastIndex = messages.length - 1;
  const lastDraftIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].draft) return i;
    return -1;
  }, [messages]);

  const send = (text: string) => {
    if (!text.trim() || busy || saved) return;
    chat.reply(text);
    setValue('');
  };

  const save = async (draft: TestCaseDraft) => {
    if (savingRef.current || saved) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await saveDraft(draft, { onStored: onCreated });
      setSaved(result);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Failed to save the test case');
      savingRef.current = false; // nothing was stored: Save may be pressed again
    } finally {
      setSaving(false);
    }
  };

  // The model may ask at most three follow-ups. A fourth question gets one thing to tap: "Draft it now".
  const followUps = messages.filter((m, i) => i > 0 && m.role === 'assistant' && !m.draft && !m.error && !m.streaming).length;
  const overBudget = mode === 'model' && lastDraftIndex < 0 && followUps > INTERVIEW_RULES.maxFollowUps;
  const DRAFT_NOW = 'Draft it now';

  const footer = mode === 'model'
    ? `When you reply, your words and a summary of this trace go to ${shortModel(model)}. Nothing is saved until you press Save.`
    : mode === 'guided'
      ? 'Guided questions — no model is used. Nothing is saved until you press Save.'
      : 'Nothing is sent to a model until you reply.';

  // A portal: the trace row lives inside a table with its own stacking /
  // overflow context, which would clip a fixed sheet and let sticky headers
  // bleed through it.
  return createPortal(
    <div className="fixed inset-x-0 top-0 z-[100] flex h-[100dvh] bg-black/60 sm:items-center sm:justify-center" data-ask-ui data-sheet="full" data-testid="test-chat" role="dialog" aria-modal="true" aria-label="New test from trace">
      <div className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground shadow-2xl sm:h-[min(740px,92vh)] sm:w-[420px] sm:rounded-2xl sm:border">
        <header className="flex items-center gap-2 border-b px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold leading-tight">New test</div>
            <div className="truncate text-[11.5px] text-muted-foreground" data-testid="test-chat-trace-id">from trace {traceId.slice(0, 8)}…</div>
          </div>
          <button type="button" onClick={() => setShowTrace((v) => !v)} aria-expanded={showTrace} className="inline-flex h-8 items-center gap-1 rounded-full border px-3 text-xs hover:bg-accent" data-testid="test-chat-trace-toggle">
            Trace <ChevronDown size={12} className={cn('transition-transform', showTrace && 'rotate-180')} />
          </button>
          <button type="button" onClick={() => onEditDetails(lastDraftIndex >= 0 ? messages[lastDraftIndex].draft : undefined)} className="inline-flex h-8 items-center rounded-full border px-3 text-xs hover:bg-accent" data-testid="test-chat-open-form" title="Fill in a form instead">
            Form
          </button>
          <button type="button" onClick={onClose} aria-label="Close" className="inline-flex h-8 w-8 items-center justify-center rounded-full hover:bg-accent" data-testid="test-chat-close">
            <X size={16} />
          </button>
        </header>

        {showTrace ? (
          <dl className="mx-3 mt-2 grid grid-cols-[72px_1fr] gap-x-2 gap-y-1 rounded-lg border bg-muted/40 p-2.5 text-[12.5px]" data-testid="test-chat-trace-peek">
            <dt className="text-muted-foreground">Asked</dt><dd className="line-clamp-3 break-words">{brief.question ?? 'not captured'}</dd>
            <dt className="text-muted-foreground">Calls</dt>
            <dd className="break-words">
              {brief.llmCalls} LLM · {brief.callsTotal === 0 ? 'no tool call recorded' : brief.tools.map((t) => `${t.name}${t.calls > 1 ? ` ×${t.calls}` : ''}`).join(', ')}
              {brief.errors.length ? <span className="text-red-500"> · {brief.errors.length} errored</span> : null}
            </dd>
            <dt className="text-muted-foreground">Answered</dt><dd className="line-clamp-3 break-words">{brief.answer ?? 'not captured'}</dd>
            <dt className="text-muted-foreground">Took</dt>
            <dd>{formatMs(brief.durationMs)} · {brief.tokens.input === null && brief.tokens.output === null ? 'tokens not captured' : `${(brief.tokens.input ?? 0) + (brief.tokens.output ?? 0)} tokens`}</dd>
          </dl>
        ) : null}

        <div ref={logRef} className="flex flex-1 flex-col gap-2 overflow-y-auto px-3 py-3" data-testid="test-chat-log">
          {messages.map((m, i) => (
            <React.Fragment key={m.id}>
              <Bubble message={m} />
              {m.role === 'assistant' && !m.streaming && !m.error && (m.options?.length || overBudget) && i === lastIndex && !saved && !m.draft ? (
                <div className="flex flex-wrap gap-1.5 self-start" data-testid="test-chat-options">
                  {(overBudget ? [DRAFT_NOW] : m.options ?? []).map((o) => (
                    <button key={o} type="button" disabled={busy} onClick={() => send(o)} className="min-h-[36px] rounded-full border border-primary/60 bg-primary/10 px-3 py-1.5 text-left text-[13.5px] text-foreground hover:bg-primary/20 disabled:opacity-50" data-testid="test-chat-option">
                      {o}
                    </button>
                  ))}
                </div>
              ) : null}
              {m.draft && i === lastDraftIndex ? (
                <DraftCard
                  draft={m.draft}
                  issues={validateDraft(m.draft, brief, { answerConfirmedCorrect: chat.answerConfirmedCorrect, knownBenchmarkIds: chat.benchmarks.map((b) => b.id) })}
                  onConfirmAnswer={chat.confirmAnswerCorrect}
                  saving={saving}
                  saved={saved}
                  error={saveError}
                  onSave={() => save(m.draft!)}
                  onEdit={() => onEditDetails(m.draft)}
                  onDone={onClose}
                />
              ) : null}
              {m.error && i === lastIndex ? (
                <div className="flex flex-wrap gap-1.5 self-start">
                  <button type="button" className="min-h-[36px] rounded-full border px-3 text-[13.5px] hover:bg-accent" onClick={() => { const last = [...messages].reverse().find((x) => x.role === 'user'); if (last) chat.reply(last.text); }} data-testid="test-chat-retry">
                    Try again
                  </button>
                  <button type="button" className="min-h-[36px] rounded-full border px-3 text-[13.5px] hover:bg-accent" onClick={chat.continueGuided} data-testid="test-chat-continue-guided">
                    Continue without the model
                  </button>
                </div>
              ) : null}
            </React.Fragment>
          ))}
        </div>

        <form className="flex items-center gap-2 border-t px-3 py-2.5" onSubmit={(e) => { e.preventDefault(); send(value); }}>
          <input
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={saved ? 'Saved' : lastDraftIndex >= 0 ? 'Tell me what to change…' : 'Type a reply…'}
            disabled={!!saved}
            autoComplete="off"
            enterKeyHint="send"
            // 16px: iOS Safari zooms the page when a focused input is smaller.
            className="h-10 min-w-0 flex-1 rounded-full border bg-background px-4 text-[16px] outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
            data-testid="test-chat-input"
          />
          {busy ? (
            <button type="button" onClick={chat.stop} aria-label="Stop" className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full border hover:bg-accent" data-testid="test-chat-stop"><Square size={14} /></button>
          ) : (
            <button type="submit" disabled={!value.trim() || !!saved} aria-label="Send" className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-40" data-testid="test-chat-send"><ArrowUp size={16} /></button>
          )}
        </form>
        <div className="px-3 pb-2 text-center text-[10.5px] leading-snug text-muted-foreground" data-testid="test-chat-footer" data-mode={mode}>{footer}</div>
      </div>
    </div>,
    document.body,
  );
};

function shortModel(model?: string): string {
  return model ? model.replace(/^amazon-bedrock\//, '') : 'the assistant model';
}

const Bubble: React.FC<{ message: ChatMessage }> = ({ message: m }) => {
  if (m.role === 'user') {
    return <div className="max-w-[88%] self-end whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-[14px] text-primary-foreground" data-testid="test-chat-user">{m.text}</div>;
  }
  if (!m.text && !m.streaming && !m.error) return null;
  return (
    <div className="max-w-[92%] self-start rounded-2xl rounded-bl-sm border bg-muted/50 px-3 py-2 text-[14px]" data-testid="test-chat-assistant" data-streaming={m.streaming || undefined}>
      {m.text ? <AskMarkdown className="prose-p:my-1.5 text-[14px]">{m.text}</AskMarkdown> : null}
      {m.streaming && !m.text ? <span className="inline-flex items-center gap-2 text-xs text-muted-foreground"><Loader2 size={12} className="animate-spin" /> Thinking…</span> : null}
      {m.error ? <div className="mt-1 text-xs text-red-500" role="alert" data-testid="test-chat-error">{m.error}</div> : null}
    </div>
  );
};

const Row: React.FC<{ label: string; children: React.ReactNode; testId?: string }> = ({ label, children, testId }) => (
  <>
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="min-w-0 break-words" data-testid={testId}>{children}</dd>
  </>
);

const DraftCard: React.FC<{
  draft: TestCaseDraft;
  issues: ReturnType<typeof validateDraft>;
  saving: boolean;
  saved: SaveDraftResult | null;
  error: string | null;
  onSave: () => void;
  onEdit: () => void;
  onDone: () => void;
  onConfirmAnswer: () => void;
}> = ({ draft, issues, saving, saved, error, onSave, onEdit, onDone, onConfirmAnswer }) => {
  const errors = issues.filter((i) => i.level === 'error');
  const echo = errors.some((e) => e.code === 'echoes_agent_answer');
  const warnings = issues.filter((i) => i.level === 'warning');
  return (
    <div className="self-stretch rounded-xl border border-emerald-600/50 bg-emerald-500/5 p-3 text-[13.5px]" data-testid="test-chat-draft">
      <div className="mb-1.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400">{saved ? 'Test case saved' : 'Test case draft'}</div>
      <dl className="grid grid-cols-[78px_1fr] gap-x-2 gap-y-1">
        <Row label="Name" testId="test-chat-draft-name">{draft.name}</Row>
        <Row label="Prompt" testId="test-chat-draft-prompt"><span className="line-clamp-3">{draft.prompt || '—'}</span></Row>
        <Row label="Expected" testId="test-chat-draft-expected">
          {draft.expectedOutcomes.length ? draft.expectedOutcomes.map((o, i) => <div key={i}>{o}</div>) : '—'}
        </Row>
        <Row label="Checks" testId="test-chat-draft-checks">
          {draft.checks.length
            ? draft.checks.map((c, i) => <div key={i}>✓ {describeCheck(c)}{c.kind === 'max_latency_ms' ? <span className="text-muted-foreground"> (SDK file only)</span> : null}</div>)
            : 'Judge only'}
          {draft.checks.some((c) => c.kind !== 'max_latency_ms') ? <div className="text-[11.5px] text-muted-foreground" data-testid="test-chat-draft-checks-note">Read by the judge in a stored case; asserted in the SDK file.</div> : null}
        </Row>
        <Row label="Benchmark" testId="test-chat-draft-benchmark">{draft.benchmark ? `${draft.benchmark.name}${draft.benchmark.isNew ? ' (new)' : ''}` : 'None'}</Row>
        <Row label="Source">trace {draft.sourceTraceId.slice(0, 8)}…</Row>
      </dl>
      {warnings.map((w) => (
        <p key={w.code + w.message} className="mt-2 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-300" data-testid="test-chat-draft-warning">{w.message}</p>
      ))}
      {errors.map((e) => (
        <p key={e.code} className="mt-2 text-xs text-red-500" data-testid="test-chat-draft-blocker">{e.message}</p>
      ))}
      {echo && !saved ? (
        <button type="button" onClick={onConfirmAnswer} className="mt-1.5 min-h-[36px] rounded-lg border border-amber-500/60 px-3 text-[13px] hover:bg-amber-500/10" data-testid="test-chat-confirm-answer">
          The agent's answer was correct — keep it
        </button>
      ) : null}
      {error ? <p className="mt-2 text-xs text-red-500" role="alert" data-testid="test-chat-save-error">{error}</p> : null}
      {saved ? (
        <div className="mt-2.5 space-y-2" data-testid="test-chat-saved">
          <p>
            <Check size={13} className="mr-1 inline text-emerald-500" />
            Saved{' '}
            <Link to={`/evaluations/test-cases/${encodeURIComponent(saved.testCase.id)}`} className="font-medium text-opensearch-blue hover:underline" data-testid="test-chat-saved-link">{saved.testCase.name}</Link>
            {saved.benchmark ? <> in <Link to={`/evaluations/benchmarks/${encodeURIComponent(saved.benchmark.id)}`} className="font-medium text-opensearch-blue hover:underline">{saved.benchmark.name}</Link></> : null}
            , linked to this trace.
          </p>
          {saved.benchmarkError ? <p className="text-xs text-red-500" role="alert">Saved, but {saved.benchmarkError}. Add it from the benchmark page.</p> : null}
          <button type="button" onClick={onDone} className="min-h-[36px] rounded-lg border px-3 text-[13.5px] hover:bg-accent" data-testid="test-chat-done">Done</button>
        </div>
      ) : (
        <div className="mt-2.5 flex flex-wrap gap-2">
          <button type="button" onClick={onSave} disabled={saving || errors.length > 0} className="inline-flex min-h-[36px] items-center rounded-lg bg-emerald-600 px-4 text-[13.5px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50" data-testid="test-chat-save">
            {saving ? <Loader2 size={13} className="mr-1.5 animate-spin" /> : null}Save
          </button>
          <button type="button" onClick={onEdit} disabled={saving} className="min-h-[36px] rounded-lg border px-3 text-[13.5px] hover:bg-accent" data-testid="test-chat-edit">Edit details</button>
        </div>
      )}
    </div>
  );
};

export default TestChatSheet;
