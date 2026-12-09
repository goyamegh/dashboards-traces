/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * State of one "write a test by chatting about a trace" conversation.
 *
 *   open      → the deterministic opening from the trace brief. NO model call.
 *               In the background `/api/ask/prepare` builds the server-side
 *               brief + session (still no model call) and tells us whether a
 *               model is available — before the person replies.
 *   reply     → the person's tap / text goes to the assistant thread
 *               (`intent: 'test-from-trace'`), or — when no model is
 *               available — to the same interview run locally (`guidedTurn`).
 *   draft     → the assistant's draft is validated against the brief; saving
 *               is the caller's explicit action.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { prepareAsk, streamAsk, type AskPageContext } from '@/services/client/askApi';
import { buildTraceBrief, type TraceBrief } from '@/services/testAuthoring/traceBrief';
import {
  guidedTurn, initialGuidedState, openingTurn, parseInterviewTurn, visibleText, VERDICT_OPTIONS,
  type BenchmarkOption, type GuidedState, type InterviewTurn,
} from '@/services/testAuthoring/interview';
import type { TestCaseDraft } from '@/services/testAuthoring/draft';
import type { Span } from '@/types';

export interface ChatMessage {
  id: string;
  role: 'assistant' | 'user';
  text: string;
  options?: string[];
  draft?: TestCaseDraft;
  streaming?: boolean;
  error?: string;
}

/** `checking` until prepare answers; `model` = replies go to the assistant; `guided` = same questions, no model. */
export type ChatMode = 'checking' | 'model' | 'guided';

export interface UseTestChat {
  brief: TraceBrief;
  messages: ChatMessage[];
  mode: ChatMode;
  /** Provider/model id once known (model mode). */
  model?: string;
  /** Why the conversation is guided (no model). */
  guidedReason?: string;
  busy: boolean;
  /** The person said the agent's answer was right (taps "Yes, correct", or confirms on the draft card). */
  answerConfirmedCorrect: boolean;
  confirmAnswerCorrect(): void;
  /** Benchmarks the person can save into (the server's list in model mode). */
  benchmarks: BenchmarkOption[];
  reply(text: string): void;
  /** Drop the model and carry on with the guided questions from the start (after a model failure). */
  continueGuided(): void;
  stop(): void;
  /** Replace the draft shown on the last draft message (after "Edit details"). */
  setDraft(draft: TestCaseDraft): void;
}

let seq = 0;
const mid = () => `m-${Date.now().toString(36)}-${++seq}`;

export function useTestChat(input: { traceId: string; spans: Span[]; serviceName?: string; benchmarks: BenchmarkOption[] }): UseTestChat {
  const { traceId, spans, serviceName } = input;
  // Until the server answers, the page's own spans give an instant opening. Once
  // prepare returns, the SERVER's brief is the one the conversation is about.
  const localBrief = useMemo(() => buildTraceBrief(spans, { traceId, serviceName }), [spans, traceId, serviceName]);
  const [serverInterview, setServerInterview] = useState<{ brief: TraceBrief; benchmarks: BenchmarkOption[] } | null>(null);
  const brief = serverInterview?.brief ?? localBrief;
  const benchmarks = serverInterview?.benchmarks ?? input.benchmarks;
  const page = useMemo<AskPageContext>(() => ({
    route: `/agent-traces?traceId=${encodeURIComponent(traceId)}`,
    params: { traceId },
    title: `New test from trace ${traceId.slice(0, 8)}`,
    intent: 'test-from-trace',
  }), [traceId]);

  const shownOpening = useRef('');
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    const o = openingTurn(localBrief);
    shownOpening.current = o.say;
    return [{ id: mid(), role: 'assistant', text: o.say, options: o.options }];
  });
  /** Synchronous: the person has sent at least one reply. */
  const replied = useRef(false);
  const [mode, setMode] = useState<ChatMode>('checking');
  const [model, setModel] = useState<string | undefined>();
  const [guidedReason, setGuidedReason] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [answerConfirmedCorrect, setConfirmed] = useState(false);

  const sessionId = useRef<string | undefined>(undefined);
  const preparing = useRef<Promise<void> | null>(null);
  const guided = useRef<GuidedState>(initialGuidedState(brief));
  const modelTurns = useRef(0);
  const aborter = useRef<AbortController | null>(null);
  /** Synchronous: two taps in one frame must not send two replies. */
  const sending = useRef(false);
  /** Set when the server's opening replaced the one on screen while a reply was on its way. */
  const openingReplaced = useRef(false);
  const modeRef = useRef<ChatMode>('checking');
  const setModeBoth = (m: ChatMode) => { modeRef.current = m; setMode(m); };

  // Prepare on open: the server reads the trace and creates the thread. No model call.
  useEffect(() => {
    let cancelled = false;
    preparing.current = prepareAsk({ pageContext: page })
      .then((p) => {
        if (cancelled) return;
        sessionId.current = p.sessionId;
        setModel(p.model);
        if (p.interview) {
          setServerInterview({ brief: p.interview.brief, benchmarks: p.interview.benchmarks });
          // The model is told it opened with the SERVER's text. If the page showed
          // something else (different spans loaded), show the server's — and if the
          // person already answered the old one, take that answer back.
          const opening = p.interview.opening;
          if (opening.say !== shownOpening.current) {
            shownOpening.current = opening.say;
            if (replied.current) { openingReplaced.current = true; replied.current = false; }
            setMessages([{ id: mid(), role: 'assistant', text: opening.say, options: opening.options }]);
          }
        }
        setModeBoth('model');
      })
      .catch((e: any) => {
        if (cancelled) return;
        setGuidedReason(e?.message ?? String(e));
        setModeBoth('guided');
      })
      .finally(() => { preparing.current = null; });
    return () => { cancelled = true; aborter.current?.abort(); };
    // One conversation per mounted trace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);

  const patch = useCallback((id: string, fn: (m: ChatMessage) => ChatMessage) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? fn(m) : m)));
  }, []);

  const pushTurn = useCallback((turn: InterviewTurn) => {
    setMessages((prev) => [...prev, { id: mid(), role: 'assistant', text: turn.say, options: turn.options, draft: turn.draft }]);
  }, []);

  const guidedReply = useCallback((text: string) => {
    const next = guidedTurn(brief, guided.current, text, benchmarks);
    guided.current = next.state;
    if (next.state.answerConfirmedCorrect) setConfirmed(true);
    pushTurn(next.turn);
  }, [brief, benchmarks, pushTurn]);

  const reply = useCallback((textIn: string) => {
    const text = textIn.trim();
    if (!text || sending.current) return;
    sending.current = true;
    replied.current = true;
    setMessages((prev) => [...prev.map((m) => ({ ...m, options: undefined })), { id: mid(), role: 'user', text }]);

    (async () => {
      setBusy(true);
      try {
        if (preparing.current) await preparing.current;
        // The opening changed under the person's finger: their answer was to the old text. Ask again.
        if (openingReplaced.current) { openingReplaced.current = false; return; }
        if (text === VERDICT_OPTIONS.yes) setConfirmed(true);
        if (modeRef.current !== 'model') { guidedReply(text); return; }

        const id = mid();
        setMessages((prev) => [...prev, { id, role: 'assistant', text: '', streaming: true }]);
        const controller = new AbortController();
        aborter.current = controller;
        let raw = '';
        try {
          const done = await streamAsk(
            { question: text, pageContext: page, sessionId: sessionId.current },
            {
              onMeta: (meta) => { sessionId.current = meta.sessionId; setModel(meta.agent.model); },
              onDelta: (d) => { raw += d; patch(id, (m) => ({ ...m, text: visibleText(raw) })); },
            },
            controller.signal,
          );
          const turn = parseInterviewTurn(done.answer || raw, brief);
          modelTurns.current += 1;
          patch(id, (m) => ({ ...m, text: turn.say, options: turn.options, draft: turn.draft, streaming: false }));
        } catch (e: any) {
          const message = controller.signal.aborted ? 'Stopped' : e?.message ?? String(e);
          if (modelTurns.current === 0 && !controller.signal.aborted) {
            // The model never answered: carry on with the same questions locally.
            setMessages((prev) => prev.filter((m) => m.id !== id));
            setGuidedReason(message);
            setModeBoth('guided');
            guidedReply(text);
          } else {
            patch(id, (m) => ({ ...m, streaming: false, error: message }));
          }
        } finally {
          if (aborter.current === controller) aborter.current = null;
        }
      } finally {
        sending.current = false;
        setBusy(false);
      }
    })();
  }, [brief, page, patch, guidedReply]);

  const confirmAnswerCorrect = useCallback(() => setConfirmed(true), []);

  const continueGuided = useCallback(() => {
    if (sending.current) return;
    guided.current = initialGuidedState(brief);
    setConfirmed(false);
    setGuidedReason('The model stopped answering.');
    setModeBoth('guided');
    const o = openingTurn(brief);
    setMessages((prev) => [...prev.map((m) => ({ ...m, options: undefined, draft: undefined, error: undefined })), { id: mid(), role: 'assistant', text: `Carrying on without the model — from the start, so nothing is assumed.\n\n${o.say}`, options: o.options }]);
  }, [brief]);

  const stop = useCallback(() => aborter.current?.abort(), []);

  const setDraft = useCallback((draft: TestCaseDraft) => {
    setMessages((prev) => {
      const i = [...prev].reverse().findIndex((m) => m.draft);
      if (i < 0) return prev;
      const idx = prev.length - 1 - i;
      return prev.map((m, j) => (j === idx ? { ...m, draft } : m));
    });
  }, []);

  return { brief, benchmarks, messages, mode, model, guidedReason, busy, answerConfirmedCorrect, confirmAnswerCorrect, reply, continueGuided, stop, setDraft };
}
