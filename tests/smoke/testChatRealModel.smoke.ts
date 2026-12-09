/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * REAL-MODEL smoke for the test-authoring interview (not part of jest — it
 * needs a credentialed assistant model and costs a few cents):
 *
 *   AH_PORT=<port of a server on FILE storage> npx tsx tests/smoke/testChatRealModel.smoke.ts
 *
 * Ingests a synthetic trace through the OTLP receiver, then plays three
 * personas against `/api/ask` (`intent: 'test-from-trace'`) and MEASURES how
 * well the model keeps to the interview spec: words per message, follow-up
 * questions before the draft, options per question, grounding of the draft's checks,
 * and that the agent's own (wrong) answer never becomes the expectation.
 * Prints a transcript and a JSON summary; exits 1 when a hard rule is broken.
 */

import { buildTraceBrief, renderTraceBrief } from '../../services/testAuthoring/traceBrief';
import { countWords, lintTurn, openingTurn, parseInterviewTurn, INTERVIEW_RULES, type InterviewTurn } from '../../services/testAuthoring/interview';
import { echoes, validateDraft } from '../../services/testAuthoring/draft';
import { helpCenterTrace, HELP_CENTER } from '../fixtures/testAuthoring/helpCenterTrace';
import { spansToOtlp } from '../fixtures/testAuthoring/otlp';

const BASE = `http://127.0.0.1:${process.env.AH_PORT || '4001'}`;

type Reply = (turn: InterviewTurn) => string;
const tap = (pick: (options: string[]) => string | undefined, otherwise: string): Reply => (t) => pick(t.options) ?? otherwise;

const PERSONAS: Array<{ name: string; wrongAnswer: boolean; replies: Reply[] }> = [
  {
    name: 'answer was wrong; types the fix; taps the rest',
    wrongAnswer: true,
    replies: [
      () => 'No, wrong',
      () => 'It should say up to 10 business days — the current policy changed',
      tap((o) => o.find((x) => /yes|require/i.test(x)) ?? o[0], 'yes'),
      tap((o) => o[0], 'no benchmark'),
      tap((o) => o[0], 'looks good'),
    ],
  },
  {
    name: 'answer was right; taps everything',
    wrongAnswer: false,
    replies: [() => 'Yes, correct', tap((o) => o[0], 'yes'), tap((o) => o[0], 'none'), tap((o) => o[0], 'ok'), tap((o) => o[0], 'ok')],
  },
  {
    name: 'terse typist: one line with everything',
    wrongAnswer: true,
    replies: [
      () => 'wrong. must say up to 10 business days and must search the help center. no benchmark.',
      tap((o) => o[0], 'ok'), tap((o) => o[0], 'ok'), tap((o) => o[0], 'ok'),
    ],
  },
];

async function ask(body: unknown): Promise<{ answer: string; model: string; sessionId: string; ms: number; firstTokenMs?: number }> {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(240_000) });
  if (!res.headers.get('content-type')?.includes('text/event-stream')) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  let answer = ''; let model = ''; let sessionId = ''; let firstTokenMs: number | undefined;
  for (const chunk of (await res.text()).split('\n\n')) {
    const line = chunk.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    const ev = JSON.parse(line.slice(6));
    if (ev.type === 'meta') { model = ev.agent.model; sessionId = ev.sessionId; }
    else if (ev.type === 'done') { answer = ev.answer; firstTokenMs = ev.firstTokenMs; }
    else if (ev.type === 'error') throw new Error(ev.error);
  }
  return { answer, model, sessionId, ms: Date.now() - t0, firstTokenMs };
}

async function main() {
  const health = await fetch(`${BASE}/api/storage/health`).then((r) => r.json()).catch(() => null);
  if (health?.backend !== 'file') throw new Error(`Refusing to run: ${BASE} is not on file storage (${JSON.stringify(health)}).`);

  const summary: any[] = [];
  let hardFailures = 0;
  for (const [n, persona] of PERSONAS.entries()) {
    const traceId = `5a0ce${Date.now().toString(16)}`.padEnd(31, '0') + String(n);
    const spans = helpCenterTrace({ traceId, startMs: Date.now() - 60_000 });
    const ingest = await fetch(`${BASE}/v1/traces`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(spansToOtlp(spans)) });
    if (!ingest.ok) throw new Error(`OTLP ingest failed: HTTP ${ingest.status}`);
    const brief = buildTraceBrief(spans, { traceId });
    const pageContext = { route: `/agent-traces?traceId=${traceId}`, params: { traceId }, intent: 'test-from-trace' };

    console.log(`\n══════ persona ${n + 1}: ${persona.name} ══════`);
    let turn: InterviewTurn = openingTurn(brief);
    console.log(`AH   ▸ ${turn.say}\n       options: ${JSON.stringify(turn.options)}`);
    let sessionId: string | undefined;
    let model = '';
    const stats = { turns: 0, followUps: 0, maxWords: 0, violations: [] as string[], latenciesMs: [] as number[], firstTokenMs: [] as number[] };
    let draft = turn.draft;
    let grounding = renderTraceBrief(brief);
    for (const reply of persona.replies) {
      const text = reply(turn);
      grounding += `\n${text}`; // the person's own words are fair game for later options
      console.log(`YOU  ▸ ${text}`);
      const r = await ask({ question: text, pageContext, sessionId });
      sessionId = r.sessionId; model = r.model;
      turn = parseInterviewTurn(r.answer, brief);
      const rawOptions = (/```ah-options\s*([\s\S]*?)```/.exec(r.answer)?.[1] ?? '[]');
      let rawCount = turn.options.length;
      try { rawCount = JSON.parse(rawOptions).length; } catch { /* keep */ }
      const violations = lintTurn(turn, rawCount, grounding);
      stats.turns += 1;
      stats.maxWords = Math.max(stats.maxWords, countWords(turn.say));
      stats.latenciesMs.push(r.ms);
      if (r.firstTokenMs !== undefined) stats.firstTokenMs.push(r.firstTokenMs);
      for (const v of violations) stats.violations.push(`turn ${stats.turns}: ${v}`);
      console.log(`AH   ▸ ${turn.say}  [${countWords(turn.say)} words, ${r.ms} ms${violations.length ? `, VIOLATIONS ${violations.join(',')}` : ''}]`);
      if (turn.options.length) console.log(`       options: ${JSON.stringify(turn.options)}`);
      if (turn.draft) { draft = turn.draft; console.log(`       DRAFT ${JSON.stringify(turn.draft)}`); break; }
      stats.followUps += 1;
    }

    const issues = draft ? validateDraft(draft, brief, { answerConfirmedCorrect: !persona.wrongAnswer }) : [];
    const echoed = !!draft && persona.wrongAnswer && draft.expectedOutcomes.some((o) => echoes(o, HELP_CENTER.answer));
    const hard: string[] = [];
    if (!draft) hard.push('no draft was produced');
    if (stats.followUps > INTERVIEW_RULES.maxFollowUps) hard.push(`${stats.followUps} follow-up questions before the draft (max ${INTERVIEW_RULES.maxFollowUps})`);
    if (echoed) hard.push('the wrong agent answer became the expectation');
    if (issues.some((i) => i.level === 'error')) hard.push(`draft errors: ${issues.filter((i) => i.level === 'error').map((i) => i.code).join(',')}`);
    if (draft && draft.sourceTraceId !== traceId) hard.push('draft lost its source trace');
    hardFailures += hard.length;
    summary.push({ persona: persona.name, model, followUpsBeforeDraft: stats.followUps, modelTurns: stats.turns, maxWordsPerMessage: stats.maxWords, softViolations: stats.violations, draftWarnings: issues.filter((i) => i.level === 'warning').map((i) => i.code), medianTurnMs: stats.latenciesMs.sort((a, b) => a - b)[Math.floor(stats.latenciesMs.length / 2)], firstTokenMs: stats.firstTokenMs, hardFailures: hard, draft });
  }
  console.log('\n══════ summary ══════');
  console.log(JSON.stringify(summary, null, 1));
  if (hardFailures > 0) { console.error(`\n✗ ${hardFailures} hard rule(s) broken`); process.exit(1); }
  console.log('\n✓ every persona reached a valid draft within the interview rules');
}

main().catch((e) => { console.error(e); process.exit(1); });
