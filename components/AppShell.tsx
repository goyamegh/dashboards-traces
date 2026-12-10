/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * App shell — navigation without a side menu.
 *
 *   phone     a top bar (back · brand · more) and five tabs at the bottom:
 *             Home · Traces · Ask · Tests · Results
 *   computer  the same five across the top bar
 *
 * Everything that is not one of the five (test cases, evaluators, skills, AI
 * dev tools, settings, and the way back to the side menu) lives under "More".
 * Page addresses are unchanged; the nav items keep the test ids the side menu
 * uses, so anything that finds its way by those ids still does.
 */

import React, { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Activity, BarChart3, ChevronLeft, FlaskConical, LayoutDashboard, MoreHorizontal, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useServerStatus } from '@/hooks/useServerStatus';
import { setShellChoice } from '@/lib/appShell';
import { AskSurface } from '@/components/ask/AskSurface';
import { openAskPanel } from '@/components/ask/askState';
import { RetryJudgementToaster } from '@/components/evals3/RetryJudgementJobs';
import { DebugLatencyHud, PageLatencyNavigationBoundary } from '@/components/DebugLatencyHud';
import { SidebarProvider } from '@/components/ui/sidebar';
import { SidebarCollapseContext } from '@/components/Layout';

type TabId = 'home' | 'traces' | 'ask' | 'tests' | 'results';

interface Tab {
  id: TabId;
  label: string;
  to?: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  testId: string;
}

export const APP_TABS: Tab[] = [
  { id: 'home', label: 'Home', to: '/', icon: LayoutDashboard, testId: 'nav-overview' },
  { id: 'traces', label: 'Traces', to: '/agent-traces', icon: Activity, testId: 'nav-agent-traces' },
  { id: 'ask', label: 'Ask', icon: Sparkles, testId: 'nav-assistant' },
  { id: 'tests', label: 'Tests', to: '/evaluations/benchmarks', icon: FlaskConical, testId: 'nav-evals3-benchmarks' },
  { id: 'results', label: 'Results', to: '/evaluations/runs', icon: BarChart3, testId: 'nav-evals3-runs' },
];

export const MORE_ITEMS = [
  { to: '/evaluations/test-cases', label: 'Test cases', testId: 'nav-evals3-test-cases' },
  { to: '/evaluators', label: 'Evaluators', testId: 'nav-evaluators' },
  { to: '/skills', label: 'Skills', testId: 'nav-skills' },
  { to: '/coding-agents', label: 'AI dev tools', testId: 'nav-coding-agents', feature: 'codingAgentAnalytics' as const },
  { to: '/settings', label: 'Settings', testId: 'nav-settings' },
];

/** Which tab a path belongs to. Runs, reports and comparisons are Results wherever they are mounted. */
export function tabForPath(pathname: string): TabId | null {
  if (pathname === '/') return 'home';
  if (pathname.startsWith('/agent-traces')) return 'traces';
  if (/^\/compare(\/|$)/.test(pathname) || /\/runs(\/|$)/.test(pathname)) return 'results';
  if (/^\/(evaluations\/(benchmarks|test-cases)|benchmarks|test-cases|evaluators)(\/|$)/.test(pathname)) return 'tests';
  return null;
}

/** True on a tab's own first screen — where a back arrow would have nowhere to go. */
export function isTabRoot(pathname: string): boolean {
  return APP_TABS.some((t) => t.to === pathname);
}

const NO_SIDE_MENU = { isCollapsed: true, setIsCollapsed: () => {} };

export const AppShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const { features } = useServerStatus();
  const active = tabForPath(location.pathname);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLElement>(null);

  useEffect(() => setMoreOpen(false), [location.pathname]);
  // A new page starts at its top, as in an app.
  useEffect(() => { scrollRef.current?.scrollTo({ top: 0 }); }, [location.pathname]);
  useEffect(() => {
    if (!moreOpen) return;
    const close = (e: MouseEvent) => { if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMoreOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [moreOpen]);

  const more = MORE_ITEMS.filter((m) => !m.feature || features[m.feature]);
  const tabClick = (t: Tab) => (e: React.MouseEvent) => {
    if (t.id === 'ask') { e.preventDefault(); openAskPanel(); }
  };

  // Pages written for the side menu ask whether it is collapsed and may try to
  // close it; in this shell there is none, so both contexts say "collapsed".
  return (
    <SidebarCollapseContext.Provider value={NO_SIDE_MENU}>
      <SidebarProvider className="h-[100dvh] min-h-0 overflow-hidden">
      <div className="flex h-[100dvh] w-full flex-col bg-background text-foreground" data-testid="app-shell">
        <header className="z-40 flex h-12 shrink-0 items-center gap-2 border-b bg-background/95 px-2 backdrop-blur sm:px-4" data-testid="sidebar">
          {!isTabRoot(location.pathname) ? (
            <button type="button" onClick={() => navigate(-1)} aria-label="Back" className="inline-flex h-10 w-10 items-center justify-center rounded-full hover:bg-accent lg:hidden" data-testid="app-shell-back">
              <ChevronLeft size={20} />
            </button>
          ) : null}
          <Link to="/" className="px-1 text-sm font-semibold tracking-tight">AgentHealth</Link>
          <nav className="ml-4 hidden items-center gap-1 lg:flex" aria-label="Main">
            {APP_TABS.map((t) => (
              <Link
                key={t.id}
                to={t.to ?? location.pathname + location.search}
                onClick={tabClick(t)}
                aria-current={active === t.id ? 'page' : undefined}
                className={cn('inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground', active === t.id && 'bg-accent text-foreground')}
                data-testid={t.testId}
              >
                <t.icon size={15} />{t.label}
              </Link>
            ))}
          </nav>
          <div className="flex-1" />
          <div className="relative" ref={moreRef}>
            <button type="button" onClick={() => setMoreOpen((o) => !o)} aria-haspopup="menu" aria-expanded={moreOpen} aria-label="More" className="inline-flex h-10 w-10 items-center justify-center rounded-full hover:bg-accent" data-testid="app-shell-more">
              <MoreHorizontal size={20} />
            </button>
            {moreOpen ? (
              <div role="menu" className="absolute right-0 top-11 z-50 w-56 overflow-hidden rounded-xl border bg-popover py-1 shadow-xl" data-testid="app-shell-more-menu">
                {more.map((m) => (
                  <Link key={m.to} to={m.to} role="menuitem" className={cn('flex min-h-[44px] items-center px-4 text-sm hover:bg-accent', location.pathname.startsWith(m.to) && 'font-semibold')} data-testid={m.testId}>
                    {m.label}
                  </Link>
                ))}
                <button type="button" role="menuitem" className="flex min-h-[44px] w-full items-center border-t px-4 text-left text-sm text-muted-foreground hover:bg-accent" onClick={() => { setShellChoice('side'); window.location.reload(); }} data-testid="app-shell-use-side-menu">
                  Use the side menu
                </button>
              </div>
            ) : null}
          </div>
        </header>

        <main ref={scrollRef} className="dashboard-gradient-bg mobile-responsive-content flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="app-shell-content">
          {/* Must stay BEFORE {children}: see PageLatencyNavigationBoundary. */}
          <PageLatencyNavigationBoundary />
          <AskSurface>
            {children}
            <RetryJudgementToaster />
          </AskSurface>
        </main>

        <nav className="z-40 flex shrink-0 items-stretch justify-around border-t bg-background pb-[env(safe-area-inset-bottom)] lg:hidden" aria-label="Main" data-testid="app-shell-tabbar">
          {APP_TABS.map((t) => (
            <Link
              key={t.id}
              to={t.to ?? location.pathname + location.search}
              onClick={tabClick(t)}
              aria-current={active === t.id ? 'page' : undefined}
              className={cn('flex min-h-[52px] flex-1 flex-col items-center justify-center gap-0.5 text-[10.5px] text-muted-foreground', active === t.id && 'text-opensearch-blue')}
              data-testid={`tab-${t.id}`}
            >
              {t.id === 'ask'
                ? <span className="-mt-4 inline-flex h-11 w-11 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg"><t.icon size={19} /></span>
                : <t.icon size={20} />}
              {t.label}
            </Link>
          ))}
        </nav>
      </div>
      </SidebarProvider>
      {/* position: fixed -- lives outside the content tree on purpose. */}
      <DebugLatencyHud />
    </SidebarCollapseContext.Provider>
  );
};

export default AppShell;
