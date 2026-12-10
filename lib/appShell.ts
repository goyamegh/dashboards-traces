/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Which shell the app renders: the side menu (default) or the app shell —
 * tabs at the bottom on a phone / across the top on a computer, with the new
 * Overview as home.
 *
 * Decided, in order, by:
 *   1. the person's own choice: `?shell=app` / `?shell=side` in the address
 *      (remembered in this browser), or the switch in the "More" menu;
 *   2. the server: `features.appShell` on /health (AH_APP_SHELL=1), remembered
 *      so the next load starts in the right shell without a flash.
 */

import { useEffect, useState } from 'react';

export type ShellChoice = 'app' | 'side';
const CHOICE_KEY = 'ah.shell';
const SERVER_KEY = 'ah.shell.server';

function read(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string | null): void {
  try { if (value === null) window.localStorage.removeItem(key); else window.localStorage.setItem(key, value); } catch { /* private mode */ }
}

/** The person's explicit choice, if any. A `?shell=` in the address sets (or, with `auto`, clears) it. */
export function readShellChoice(search: string = typeof window === 'undefined' ? '' : window.location.search): ShellChoice | null {
  const q = new URLSearchParams(search).get('shell');
  if (q === 'app' || q === 'side') write(CHOICE_KEY, q);
  else if (q === 'auto') write(CHOICE_KEY, null);
  const stored = read(CHOICE_KEY);
  return stored === 'app' || stored === 'side' ? stored : null;
}

export function setShellChoice(choice: ShellChoice | null): void {
  write(CHOICE_KEY, choice);
}

/** Pure: the shell to render for a choice and a server default. */
export function resolveShell(choice: ShellChoice | null, serverDefault: boolean): ShellChoice {
  return choice ?? (serverDefault ? 'app' : 'side');
}

/** True when the app shell should render. Learns the server default from /health once and remembers it. */
export function useAppShell(): boolean {
  const [shell, setShell] = useState<ShellChoice>(() => resolveShell(readShellChoice(), read(SERVER_KEY) === '1'));
  useEffect(() => {
    let cancelled = false;
    fetch('/health')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        const serverDefault = data.features?.appShell === true;
        write(SERVER_KEY, serverDefault ? '1' : '0');
        setShell(resolveShell(readShellChoice(), serverDefault));
      })
      .catch(() => { /* offline: keep what we have */ });
    return () => { cancelled = true; };
  }, []);
  return shell === 'app';
}
