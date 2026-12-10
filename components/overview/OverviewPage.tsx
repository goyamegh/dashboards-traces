/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Overview — the one way in.
 *
 *   brief        three sentences built from the data (no model)
 *   four doors   Traces · Findings · Benchmarks · Results
 *   Needs you    one ranked list across results and production
 *   Compare      ready-made "previous run → latest run" pairs, one tap to the
 *                comparison page, and the latest reports
 *   Results / Production / Benchmarks in full
 *
 * Two small, read-only summaries feed it (`/api/overview/results`,
 * `/api/overview/production`); each loads, fails and shows "not connected"
 * on its own. Nothing here calls a model — only a typed question does.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, GitCompare, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { openAskPanel } from '@/components/ask/askState';
import { buildFindings, overviewLinks, type Finding, type FindingGroup } from '@/services/overview/findings';
import type { ResultsSummary } from '@/services/overview/resultsSummary';
import type { ProductionSummary } from '@/services/overview/productionSummary';

type Load<T> = { state: 'loading' } | { state: 'ready'; data: T } | { state: 'error'; error: string };

function useSummary<T>(url: string): Load<T> {
  const [load, setLoad] = useState<Load<T>>({ state: 'loading' });
  useEffect(() => {
    let cancelled = false;
    setLoad({ state: 'loading' });
    fetch(url)
      .then(async (r) => {
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body?.error || `HTTP ${r.status}`);
        return body as T;
      })
      .then((data) => { if (!cancelled) setLoad({ state: 'ready', data }); })
      .catch((e) => { if (!cancelled) setLoad({ state: 'error', error: e?.message ?? String(e) }); });
    return () => { cancelled = true; };
  }, [url]);
  return load;
}

const fmt = (n: number | null | undefined) => (n === null || n === undefined ? '—' : n.toLocaleString('en-US'));
export function formatDuration(ms: number | null): string {
  if (ms === null) return 'not captured';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}
const shortDay = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const passTone = (p: number) => (p >= 80 ? 'bg-emerald-500' : p >= 50 ? 'bg-amber-500' : 'bg-red-500');

const TONE: Record<Finding['tone'], string> = {
  results: 'bg-blue-500/15 text-blue-300',
  error: 'bg-red-500/15 text-red-300',
  production: 'bg-orange-500/15 text-orange-300',
  setup: 'bg-muted text-muted-foreground',
};

const Card: React.FC<React.HTMLAttributes<HTMLDivElement>> = ({ className, ...p }) => <div className={cn('rounded-xl border bg-card/60 p-3', className)} {...p} />;
const H3: React.FC<{ children: React.ReactNode; note?: React.ReactNode }> = ({ children, note }) => (
  <div className="mb-1.5 flex items-baseline gap-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
    <span>{children}</span>{note ? <span className="ml-auto font-normal normal-case tracking-normal">{note}</span> : null}
  </div>
);
const Tile: React.FC<{ value: React.ReactNode; label: string; tone?: string }> = ({ value, label, tone }) => (
  <Card className="p-2.5"><div className={cn('text-lg font-bold leading-tight', tone)}>{value}</div><div className="text-[11.5px] text-muted-foreground">{label}</div></Card>
);
const PassBar: React.FC<{ pass: number | null }> = ({ pass }) => pass === null
  ? <span className="rounded-full border border-amber-500/40 px-2 text-[11px] text-amber-400">not judged</span>
  : <span className="inline-flex items-center gap-1.5"><span className="tabular-nums">{pass}%</span><span className="h-1.5 w-14 overflow-hidden rounded bg-muted"><span className={cn('block h-full rounded', passTone(pass))} style={{ width: `${pass}%` }} /></span></span>;

const Bars: React.FC<{ days: Array<{ day: string; value: number; over?: number }>; color: string; overColor?: string; label: string }> = ({ days, color, overColor, label }) => {
  const max = Math.max(1, ...days.map((d) => d.value));
  return (
    <div>
      <div className="flex h-16 items-end gap-[2px]" role="img" aria-label={label}>
        {days.map((d) => (
          <div key={d.day} className="relative flex-1" style={{ height: '100%' }} title={`${shortDay(d.day)}: ${d.value}${d.over ? ` (${d.over} with a failed call)` : ''}`}>
            <div className="absolute bottom-0 w-full rounded-sm" style={{ height: d.value ? `${Math.max(3, (d.value / max) * 100)}%` : 0, background: color }} />
            {d.over ? <div className="absolute bottom-0 w-full rounded-sm" style={{ height: `${Math.max(3, (d.over / max) * 100)}%`, background: overColor }} /> : null}
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[10.5px] text-muted-foreground"><span>{days.length ? shortDay(days[0].day) : ''}</span><span>{days.length ? shortDay(days[days.length - 1].day) : ''}</span></div>
    </div>
  );
};

const Spark: React.FC<{ values: number[] }> = ({ values }) => {
  if (values.length < 2) return <span className="text-[11.5px] text-muted-foreground">1 run</span>;
  const w = 64, h = 18, min = Math.min(...values), range = Math.max(...values) - min || 1;
  const pts = values.map((v, i) => `${((i * w) / (values.length - 1)).toFixed(1)},${(h - 2 - ((v - min) / range) * (h - 4)).toFixed(1)}`).join(' ');
  return <svg width={w} height={h} aria-hidden="true"><polyline points={pts} fill="none" strokeWidth="1.6" stroke={values[values.length - 1] >= values[0] ? '#4ade80' : '#f87171'} /></svg>;
};

const Section: React.FC<{ id: string; title: string; lead?: React.ReactNode; link?: { to: string; label: string }; children: React.ReactNode }> = ({ id, title, lead, link, children }) => (
  <section id={id} className="mt-6 scroll-mt-4" data-testid={`overview-${id}`}>
    <div className="flex items-baseline gap-3">
      <h2 className="text-base font-semibold">{title}</h2>
      {link ? <Link to={link.to} className="ml-auto text-xs text-opensearch-blue hover:underline">{link.label} →</Link> : null}
    </div>
    {lead ? <p className="mb-2 text-xs text-muted-foreground">{lead}</p> : <div className="mb-2" />}
    {children}
  </section>
);

const SectionState: React.FC<{ load: Load<unknown>; what: string }> = ({ load, what }) => {
  if (load.state === 'loading') return <Card className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="overview-loading"><Loader2 size={14} className="animate-spin" /> Reading {what}…</Card>;
  if (load.state === 'error') return <Card className="border-dashed text-sm text-muted-foreground" data-testid="overview-error"><b className="text-foreground">Could not read {what}.</b> {load.error}</Card>;
  return null;
};

export const OverviewPage: React.FC = () => {
  const navigate = useNavigate();
  const resultsLoad = useSummary<ResultsSummary>('/api/overview/results?days=30');
  const productionLoad = useSummary<ProductionSummary>('/api/overview/production?days=7');
  const results = resultsLoad.state === 'ready' ? resultsLoad.data : null;
  const production = productionLoad.state === 'ready' && productionLoad.data.sample.traces > 0 ? productionLoad.data : null;
  const findings = useMemo(() => buildFindings(results, production), [results, production]);
  const [filter, setFilter] = useState<'all' | FindingGroup>('all');
  const [showAll, setShowAll] = useState(false);

  const shown = findings.filter((f) => filter === 'all' || f.group === filter);
  const visible = showAll || filter !== 'all' ? shown : shown.slice(0, 5);
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const pick = (g: FindingGroup) => { setFilter(g); jump('needs'); };
  const act = (a: Finding['actions'][number]) => (a.kind === 'ask' ? openAskPanel({ question: a.to }) : navigate(a.to));

  const nothingYet = resultsLoad.state === 'ready' && results!.runs === 0 && productionLoad.state !== 'loading' && !production;

  return (
    <div className="mx-auto w-full max-w-5xl px-3 pb-10 pt-4 sm:px-6" data-testid="overview-page">
      <h1 className="text-xl font-semibold">Overview</h1>
      <p className="mb-3 text-xs text-muted-foreground">Everything starts here: what production is doing, what needs you, your benchmarks and their results.</p>

      {nothingYet ? (
        <div className="grid gap-3 sm:grid-cols-3" data-testid="overview-first-run">
          {[
            ['1', 'See what your agent does', 'Point its OpenTelemetry exporter here, or connect OpenSearch / CloudWatch.', 'Connect traces', '/settings'],
            ['2', 'Say what “right” looks like', 'Open a trace and answer three questions, or import test cases you already have.', 'Open traces', '/agent-traces'],
            ['3', 'Run it', 'Run a benchmark against your agent. Results, regressions and trends show up here.', 'Run a benchmark', '/evaluations/runs/new'],
          ].map(([n, title, text, label, to]) => (
            <Card key={n}>
              <span className="mb-1.5 inline-flex h-6 w-6 items-center justify-center rounded-full bg-primary text-xs font-bold text-primary-foreground">{n}</span>
              <div className="font-semibold">{title}</div>
              <p className="mb-2 mt-0.5 text-xs text-muted-foreground">{text}</p>
              <Link to={to} className="inline-flex min-h-[36px] items-center rounded-lg bg-emerald-600 px-3 text-sm font-medium text-white hover:bg-emerald-700">{label}</Link>
            </Card>
          ))}
        </div>
      ) : (
        <>
          {/* Brief */}
          <div className="rounded-2xl border border-blue-500/30 bg-blue-500/5 p-3.5" data-testid="overview-brief">
            <p className="text-[15px] leading-relaxed">
              {results ? (
                <>
                  <b>Last {results.window.days} days.</b> {fmt(results.runs)} runs, {results.agents} agents:{' '}
                  {results.passRate === null ? 'no case was judged.' : <><b>{results.passRate}%</b> of judged cases passed.</>}{' '}
                  <b>{results.regressions.length} regressed</b>, {results.improvements.length} improved.{' '}
                </>
              ) : resultsLoad.state === 'loading' ? 'Reading the runs… ' : 'The runs could not be read. '}
              {production ? (
                <>In production ({fmt(production.sample.traces)} traces sampled): {production.errors.tracesPct}% had a failed call{production.questions.top[0] && !production.questions.top[0].similarTest ? ', and the most common question has no similar test' : ''}.</>
              ) : productionLoad.state === 'loading' ? 'Reading production traces…' : 'No traces from production.'}
            </p>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {([['What regressed?', 'results'], ['What should I test?', 'production'], ['What is stuck?', 'setup']] as const)
                .filter(([, g]) => findings.some((f) => f.group === g))
                .map(([label, g]) => (
                  <button key={label} type="button" onClick={() => pick(g)} className="min-h-[36px] rounded-full border border-blue-500/60 bg-blue-500/10 px-3 text-[13.5px] text-blue-200 hover:bg-blue-500/20" data-testid="overview-chip">{label}</button>
                ))}
              <button type="button" onClick={() => jump('compare')} className="min-h-[36px] rounded-full border border-blue-500/60 bg-blue-500/10 px-3 text-[13.5px] text-blue-200 hover:bg-blue-500/20" data-testid="overview-chip">Compare runs</button>
            </div>
          </div>

          {/* Doors */}
          <div className="mt-3 grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2.5 lg:grid-cols-4" data-testid="overview-doors">
            {[
              { id: 'production', n: production ? fmt(production.sample.traces) : '—', l: 'Traces', s: production ? `${production.errors.tracesPct}% had a failed call` : productionLoad.state === 'loading' ? 'reading…' : 'none read' },
              { id: 'needs', n: String(findings.length), l: 'Findings', s: `${findings.filter((f) => f.tone === 'results' || f.tone === 'error').length} need a decision` },
              { id: 'benchmarks', n: results ? fmt(results.benchmarks.total) : '—', l: 'Benchmarks', s: results ? `${fmt(results.benchmarks.testCases)} test cases` : '' },
              { id: 'results', n: results ? fmt(results.runs) : '—', l: 'Results', s: results ? `${results.regressions.length} regressed · ${results.improvements.length} improved` : '' },
            ].map((d) => (
              <button key={d.id} type="button" onClick={() => jump(d.id)} className="rounded-xl border bg-card/60 p-3 text-left hover:border-opensearch-blue" data-testid={`overview-door-${d.id}`}>
                <div className="text-xl font-bold leading-tight">{d.n}</div>
                <div className="text-[13px]">{d.l}</div>
                <div className="truncate text-[11.5px] text-muted-foreground">{d.s}</div>
              </button>
            ))}
          </div>

          {/* Needs you */}
          <Section id="needs" title={`Needs you · ${findings.length}`} lead="One list for everything that wants a decision. Order: regressions, calls failing in production, common questions with no similar test, most failing cases, stuck runs, unjudged work, data not captured, slow runs.">
            <div className="mb-2 flex flex-wrap gap-1.5">
              {(['all', 'results', 'production', 'setup'] as const).map((g) => {
                const n = g === 'all' ? findings.length : findings.filter((f) => f.group === g).length;
                if (!n) return null;
                return <button key={g} type="button" onClick={() => setFilter(g)} className={cn('rounded-full border px-3 py-1 text-xs capitalize', filter === g ? 'border-foreground bg-foreground text-background' : 'text-muted-foreground hover:bg-accent')} data-testid={`overview-filter-${g}`}>{g} · {n}</button>;
              })}
            </div>
            {findings.length === 0 ? (
              <Card className="text-sm text-muted-foreground" data-testid="overview-needs-empty">{resultsLoad.state === 'loading' || productionLoad.state === 'loading' ? 'Reading…' : 'Nothing needs you right now.'}</Card>
            ) : (
              <div className="flex flex-col gap-2">
                {visible.map((f) => (
                  <Card key={f.id} data-testid="overview-finding" data-finding={f.id.split(':')[0]}>
                    <div className="flex items-start gap-2.5">
                      <span className="pt-0.5 text-sm font-bold text-muted-foreground">{findings.indexOf(f) + 1}</span>
                      <div className="min-w-0 flex-1">
                        <span className={cn('mb-1 inline-block rounded px-1.5 py-0.5 text-[10.5px] uppercase tracking-wide', TONE[f.tone])}>{f.kind}</span>
                        <div className="break-words text-[14.5px] font-semibold">{f.title}</div>
                        <div className="text-xs text-muted-foreground">{f.why}</div>
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {f.actions.map((a, i) => (
                            <button key={a.label} type="button" onClick={() => act(a)} className={cn('min-h-[36px] rounded-lg px-3 text-[13px]', i === 0 ? 'bg-emerald-600 font-medium text-white hover:bg-emerald-700' : 'border hover:bg-accent')} data-testid="overview-finding-action">{a.label}</button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </Card>
                ))}
                {visible.length < shown.length ? <button type="button" onClick={() => setShowAll(true)} className="self-start rounded-full border border-dashed px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent" data-testid="overview-show-all">Show {shown.length - visible.length} more</button> : null}
              </div>
            )}
          </Section>

          {/* Compare */}
          <Section id="compare" title="Compare and reports" lead="The latest run of each agent on each benchmark, against the run before it. One tap opens the comparison; the report is the latest run on its own." link={{ to: '/evaluations/runs', label: 'All runs' }}>
            <SectionState load={resultsLoad} what="the runs" />
            {results ? (
              results.comparePairs.length === 0 ? <Card className="text-sm text-muted-foreground">No agent has two judged runs on the same benchmark yet.</Card> : (
                <div className="grid gap-2 lg:grid-cols-2">
                  {results.comparePairs.map((p) => (
                    <Card key={p.runIds.join()} className="flex items-center gap-3" data-testid="overview-compare-pair">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold" title={p.agentName}>{p.agentName}</div>
                        <div className="truncate text-xs text-muted-foreground" title={p.benchmarkName}>{p.benchmarkName} · {when(p.when)}</div>
                        <div className="mt-0.5 text-[13px] tabular-nums">{p.from}% → <b className={p.to < p.from ? 'text-red-400' : p.to > p.from ? 'text-emerald-400' : ''}>{p.to}%</b></div>
                      </div>
                      <div className="flex shrink-0 flex-col gap-1.5">
                        <Link to={overviewLinks.compare(p.benchmarkId, p.runIds)} className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-primary px-3 text-[13px] font-medium text-primary-foreground" data-testid="overview-compare-link"><GitCompare size={14} /> Compare</Link>
                        <Link to={overviewLinks.report(p.benchmarkId, p.runIds[1])} className="inline-flex min-h-[36px] items-center justify-center rounded-lg border px-3 text-[13px] hover:bg-accent" data-testid="overview-report-link">Report</Link>
                      </div>
                    </Card>
                  ))}
                </div>
              )
            ) : null}
          </Section>

          {/* Results */}
          <Section id="results" title="Results" lead="A regression is a drop of 5 points or more against the previous run of the same agent on the same benchmark. Errored and not-run cases are not failures." link={{ to: '/evaluations/runs', label: 'All runs' }}>
            <SectionState load={resultsLoad} what="the runs" />
            {results ? (
              <>
                <div className="mb-2.5 grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2.5 lg:grid-cols-4">
                  <Tile value={fmt(results.runs)} label={`runs · ${results.agents} agents`} />
                  <Tile value={results.passRate === null ? '—' : `${results.passRate}%`} tone="text-emerald-400" label={`of ${fmt(results.cases.judged)} judged cases passed`} />
                  <Tile value={fmt(results.cases.errored)} tone="text-amber-400" label={`errored · ${fmt(results.cases.notRun)} not run`} />
                  <Tile value={<><span className="text-red-400">{results.regressions.length} ↓</span> <span className="text-emerald-400">{results.improvements.length} ↑</span></>} label="regressed · improved" />
                </div>
                <Card><H3>Runs per day</H3><Bars label="Runs per day" color="#22c55e" days={results.runsPerDay.map((d) => ({ day: d.day, value: d.runs }))} /></Card>
                <div className="mt-2.5 grid gap-2.5 lg:grid-cols-2">
                  <Card>
                    <H3 note="by failing cases">Agents needing improvement</H3>
                    {results.agentsByFailing.slice(0, 6).map((a) => (
                      <Link key={a.agentKey} to={overviewLinks.report(a.lastBenchmarkId, a.lastRunId)} className="flex items-center gap-2 border-t py-2 text-[13px] first-of-type:border-t-0 hover:bg-accent/40" data-testid="overview-agent-row">
                        <span className="min-w-0 flex-1"><span className="block truncate font-medium" title={a.agentName}>{a.agentName}</span><span className="block text-[11.5px] text-muted-foreground">{a.failed} of {a.total} failing{a.errored ? ` · ${a.errored} errored` : ''} · {shortDay(a.lastRunAt)}</span></span>
                        <span className="hidden sm:block"><Spark values={a.trend} /></span>
                        <PassBar pass={a.pass} />
                      </Link>
                    ))}
                  </Card>
                  <Card>
                    <H3>Changed against the previous run</H3>
                    {[...results.regressions, ...results.improvements].length === 0 ? <p className="text-sm text-muted-foreground">No pass rate moved by 5 points or more.</p> : null}
                    {[...results.regressions.map((r) => ({ r, down: true })), ...results.improvements.slice(0, 5).map((r) => ({ r, down: false }))].map(({ r, down }) => (
                      <Link key={r.runId} to={overviewLinks.compare(r.benchmarkId, [r.prevRunId, r.runId])} className="flex items-center gap-2 border-t py-2 text-[13px] first-of-type:border-t-0 hover:bg-accent/40" data-testid="overview-change-row">
                        <span className={down ? 'text-red-400' : 'text-emerald-400'}>{down ? '↓' : '↑'}</span>
                        <span className="min-w-0 flex-1"><span className="block truncate font-medium" title={r.agentName}>{r.agentName}</span><span className="block truncate text-[11.5px] text-muted-foreground" title={r.benchmarkName}>{r.benchmarkName} · {r.cases} cases</span></span>
                        <span className="whitespace-nowrap tabular-nums">{r.from}% → <b className={down ? 'text-red-400' : 'text-emerald-400'}>{r.to}%</b></span>
                      </Link>
                    ))}
                    {results.improvements.length > 5 ? <p className="border-t pt-2 text-xs text-muted-foreground">+ {results.improvements.length - 5} more improved</p> : null}
                  </Card>
                </div>
                <Card className="mt-2.5">
                  <H3 note={results.stuck.count ? `${results.stuck.count} stuck` : undefined}>Latest runs</H3>
                  {results.latest.slice(0, 6).map((r) => (
                    <Link key={r.runId} to={overviewLinks.report(r.benchmarkId, r.runId)} className="flex items-center gap-2 border-t py-2 text-[13px] first-of-type:border-t-0 hover:bg-accent/40" data-testid="overview-latest-row">
                      <span className="min-w-0 flex-1"><span className="block truncate font-medium" title={r.agentName}>{r.agentName}</span><span className="block truncate text-[11.5px] text-muted-foreground">{r.benchmarkName} · {when(r.createdAt)}{r.status !== 'completed' ? ` · ${r.status}` : ''}</span></span>
                      <span className="hidden text-[11.5px] text-muted-foreground sm:block">{r.failed === null ? '' : `${r.failed} of ${fmt(r.total)} failed`}</span>
                      <PassBar pass={r.pass} />
                    </Link>
                  ))}
                </Card>
              </>
            ) : null}
          </Section>

          {/* Production */}
          <Section id="production" title="Production" link={{ to: '/agent-traces', label: 'Open traces' }}
            lead={production ? `What the agents did for real users: ${fmt(production.sample.traces)} traces sampled${production.sample.from ? `, ${shortDay(production.sample.from)} → ${shortDay(production.sample.to!)}` : ''}${production.sample.truncated ? ' — the newest part of the window; the trace store capped the read' : ''}.` : undefined}>
            <SectionState load={productionLoad} what="production traces" />
            {productionLoad.state === 'ready' && !production ? (
              <Card className="border-dashed text-sm text-muted-foreground" data-testid="overview-no-traces"><b className="block text-foreground">No traces in the last 7 days</b>Connect OpenSearch or CloudWatch, or point your agent’s OpenTelemetry exporter at this server. This section then shows what users ask, which calls fail and how long runs take.</Card>
            ) : null}
            {production ? (
              <>
                <div className="mb-2.5 grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2.5 lg:grid-cols-4">
                  <Tile value={fmt(production.sample.traces)} label={`traces sampled · ${production.agents} agent${production.agents === 1 ? '' : 's'}`} />
                  <Tile value={`${production.errors.tracesPct}%`} tone="text-red-400" label={`had a failed call (${fmt(production.errors.calls)} calls)`} />
                  <Tile value={formatDuration(production.duration.p50Ms)} label="median duration" />
                  <Tile value={fmt(production.callsPerTrace.p50)} label="tool calls per trace, median" />
                </div>
                <Card><H3 note={<><span className="text-blue-400">■</span> traces <span className="text-red-400">■</span> with a failed call</>}>Traces per day</H3><Bars label="Traces per day" color="#3b82f6" overColor="#ef4444" days={production.tracesPerDay.map((d) => ({ day: d.day, value: d.traces, over: d.withError }))} /></Card>
                <div className="mt-2.5 grid gap-2.5 lg:grid-cols-2">
                  <Card>
                    <H3 note={`${production.questions.groups} groups · by wording`}>What people ask</H3>
                    {production.questions.top.length === 0 ? <p className="text-sm text-muted-foreground">No question was captured in the sampled traces.</p> : null}
                    {production.questions.top.map((q) => (
                      <Link key={q.exampleTraceId} to={overviewLinks.trace(q.exampleTraceId)} className="flex items-center gap-2 border-t py-2 text-[13px] first-of-type:border-t-0 hover:bg-accent/40" data-testid="overview-question-row">
                        <span className="min-w-0 flex-1"><span className="line-clamp-2 break-words">{q.question}</span><span className="text-[11.5px] text-muted-foreground">{q.traces} trace{q.traces === 1 ? '' : 's'} · {q.sharePct}%</span></span>
                        <span className={cn('whitespace-nowrap rounded-full border px-2 text-[11px]', q.similarTest ? 'border-emerald-600/50 text-emerald-400' : 'border-orange-600/50 text-orange-300')}>{q.similarTest ? 'similar test' : 'no similar test'}</span>
                      </Link>
                    ))}
                  </Card>
                  <Card>
                    <H3>Calls</H3>
                    <table className="w-full !min-w-0 text-[13px]">
                      <thead><tr className="text-left text-[11.5px] text-muted-foreground"><th className="py-1 font-medium">call</th><th className="text-right font-medium">traces</th><th className="text-right font-medium">calls</th><th className="text-right font-medium">failed</th><th className="hidden text-right font-medium sm:table-cell">p95</th></tr></thead>
                      <tbody>
                        {production.tools.map((t) => (
                          <tr key={t.tool} className="border-t" data-testid="overview-tool-row">
                            <td className="max-w-[9rem] truncate py-1.5 font-mono text-[12.5px]" title={t.tool}>{t.tool}</td>
                            <td className="text-right tabular-nums">{t.tracesPct}%</td>
                            <td className="text-right tabular-nums">{fmt(t.calls)}</td>
                            <td className={cn('text-right tabular-nums', t.errorPct >= 2 && 'text-red-400')}>{t.errorPct}%</td>
                            <td className="hidden text-right tabular-nums sm:table-cell">{formatDuration(t.p95Ms)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </Card>
                </div>
                <p className="mt-2 text-xs text-muted-foreground"><span className="text-amber-400">Not captured:</span> the answer in {production.notCaptured.answer} traces, token usage in {production.notCaptured.tokens}, the question in {production.notCaptured.question}. Left out of the figures that need them.</p>
              </>
            ) : null}
          </Section>

          {/* Benchmarks */}
          <Section id="benchmarks" title="Benchmarks" lead="What you test against, and how close it is to what production asks." link={{ to: '/evaluations/benchmarks', label: 'All benchmarks' }}>
            <SectionState load={resultsLoad} what="the benchmarks" />
            {results ? (
              <>
                <div className="mb-2.5 grid grid-cols-[repeat(2,minmax(0,1fr))] gap-2.5 lg:grid-cols-4">
                  <Tile value={fmt(results.benchmarks.total)} label={`benchmarks · ${results.benchmarks.ranInWindow} run in ${results.window.days} days`} />
                  <Tile value={fmt(results.benchmarks.testCases)} label="test cases" />
                  <Tile value={production ? `${production.questions.withSimilarTest} of ${production.questions.withQuestion}` : '—'} tone={production ? 'text-amber-400' : undefined} label="sampled production questions with a similar test" />
                  <Tile value={<Link to="/evaluations/runs/new" className="inline-flex items-center gap-1 text-base text-opensearch-blue">Run a benchmark <ArrowRight size={15} /></Link>} label="against any agent" />
                </div>
                <Card>
                  <H3>Most run in the last {results.window.days} days</H3>
                  {results.benchmarks.top.map((b) => (
                    <Link key={b.benchmarkId} to={overviewLinks.benchmark(b.benchmarkId)} className="flex items-center gap-2 border-t py-2 text-[13px] first-of-type:border-t-0 hover:bg-accent/40" data-testid="overview-benchmark-row">
                      <span className="min-w-0 flex-1"><span className="block truncate font-medium" title={b.benchmarkName}>{b.benchmarkName}</span><span className="block text-[11.5px] text-muted-foreground">{b.cases === null ? 'cases unknown' : `${b.cases} cases`} · {b.runs} runs · {b.agents} agent{b.agents === 1 ? '' : 's'}{b.bestPass !== null ? ` · best ${b.bestPass}%` : ''}</span></span>
                      <PassBar pass={b.lastPass} />
                    </Link>
                  ))}
                </Card>
              </>
            ) : null}
          </Section>

          <p className="mt-6 text-[11px] text-muted-foreground">Nothing on this page calls a model. The numbers are read from your runs and from a sample of your traces; a typed question to the assistant is the only thing that does.</p>
        </>
      )}
    </div>
  );
};

export default OverviewPage;
