/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `agent-health test-case from-trace <traceId>` — turn a trace into a test case.
 *
 *   test-case from-trace <traceId> --expect "<outcome>" [--benchmark <name>] [--name <name>]
 *       Stores the case (prompt from the trace, `source:trace` label,
 *       `sourceTraceId`) and optionally adds it to an existing or new
 *       benchmark (adding bumps the benchmark version). `--expect` is required:
 *       a stored case needs an expected outcome, and the agent's own answer is
 *       never used as one.
 *
 *   test-case from-trace <traceId> --emit <file.eval.ts|js>
 *       Writes an SDK stub INSTEAD of storing anything. The emitted file is the
 *       source of truth (import it with `benchmark -f`), so `--emit` is
 *       exclusive with `--expect` / `--benchmark` — two copies cannot drift.
 *
 * The trace is read through the server's traces API (`POST /api/traces`), so
 * whatever observability source the server is configured with (OpenSearch,
 * CloudWatch, the local file store) is the one searched.
 *
 * Architecture: CLI -> Server HTTP API
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { existsSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { loadConfig } from '@/lib/config/index.js';
import { ensureServer, createServerCleanup } from '@/cli/utils/serverLifecycle.js';
import { ApiClient } from '@/cli/utils/apiClient.js';
import { generateEvalStub, stubLanguageForFile } from '@/cli/utils/evalStub.js';
import {
  defaultTestCaseNameForTrace,
  extractTestCaseSeedFromTrace,
  SOURCE_TRACE_LABEL,
} from '@/services/traces/testCaseFromTrace.js';
import type { Span } from '@/types/index.js';

interface FromTraceOptions {
  expect?: string;
  benchmark?: string;
  name?: string;
  emit?: string;
  force?: boolean;
}

/** Argument validation that needs no server. Exported for unit tests. */
export function validateFromTraceOptions(opts: FromTraceOptions): string | null {
  if (opts.emit) {
    if (opts.expect !== undefined || opts.benchmark !== undefined) {
      return '--emit writes an SDK stub instead of storing a case; it cannot be combined with --expect or --benchmark (import the file with `benchmark -f` instead).';
    }
    if (!/\.eval\.(ts|js|mjs|mts)$/i.test(opts.emit)) {
      return `--emit expects a *.eval.ts or *.eval.js path, got "${opts.emit}".`;
    }
    return null;
  }
  if (opts.expect === undefined || !opts.expect.trim()) {
    return 'A stored test case needs an expected outcome: pass --expect "<what a correct answer looks like>" (or --emit <file.eval.ts> to write an SDK stub instead).';
  }
  return null;
}

export function createTestCaseCommand(): Command {
  const command = new Command('test-case')
    .description('Create and inspect test cases');

  command
    .command('from-trace <traceId>')
    .description('Create a test case from a trace: the prompt comes from the trace, the expected outcome from you')
    .option('--expect <outcome>', 'Expected outcome of a correct answer (required unless --emit)')
    .option('-b, --benchmark <name>', 'Add the case to this benchmark (created when it does not exist)')
    .option('--name <name>', 'Test case name (default: "from trace <first 8 chars of the trace id>")')
    .option('--emit <file.eval.ts>', 'Write an SDK stub to this file instead of storing a case')
    .option('--force', 'Overwrite the --emit file if it exists')
    .action(async (traceId: string, options: FromTraceOptions) => {
      const validationError = validateFromTraceOptions(options);
      if (validationError) {
        console.error(chalk.red(`\n  Error: ${validationError}\n`));
        process.exit(1);
      }
      if (options.emit) {
        const target = resolve(options.emit);
        if (existsSync(target) && !options.force) {
          console.error(chalk.red(`\n  Error: ${target} exists. Pass --force to overwrite.\n`));
          process.exit(1);
        }
      }

      const config = await loadConfig();
      const serverResult = await ensureServer(config.server);
      const cleanup = createServerCleanup(serverResult, config.server.reuseExistingServer === false);

      // Failures inside the try set `process.exitCode` and return (never
      // `process.exit`), so `finally` still stops a server this command started.
      try {
        const client = new ApiClient(serverResult.baseUrl);
        const traces = await client.fetchTraces({ traceId, size: 1000 });
        const spans = (traces.spans || []) as Span[];
        if (spans.length === 0) {
          console.error(chalk.red(`\n  Error: No spans found for trace ${traceId}.`));
          console.log(chalk.gray('  Check the trace id and the observability source configured for this server.\n'));
          process.exitCode = 1;
          return;
        }
        const serviceName = spans.find(s => s.attributes?.['service.name'])?.attributes?.['service.name'] as string | undefined;
        const seed = extractTestCaseSeedFromTrace(spans, serviceName);
        const name = options.name?.trim() || defaultTestCaseNameForTrace(traceId);

        if (options.emit) {
          const target = resolve(options.emit);
          writeFileSync(target, generateEvalStub({
            traceId,
            name,
            prompt: seed.prompt,
            agentOutput: seed.agentOutput,
            language: stubLanguageForFile(target),
          }), 'utf-8');
          console.log(chalk.green(`\n  Wrote SDK stub ${chalk.bold(target)}`));
          if (!seed.prompt) {
            console.log(chalk.yellow(`  Prompt left empty: ${seed.reason}.`));
          } else {
            console.log(chalk.gray(`  Prompt: ${truncate(seed.prompt, 100)}`));
          }
          console.log(chalk.gray('  The stub fails until you replace expect.fail() with real assertions.'));
          console.log(chalk.gray(`  Run it: agent-health benchmark -f ${options.emit} -a <agent>\n`));
          return;
        }

        if (!seed.prompt) {
          console.error(chalk.red(`\n  Error: ${capitalize(seed.reason || 'no user input recorded in this trace')} — nothing to use as the prompt.`));
          console.log(chalk.gray('  Use --emit <file.eval.ts> to write a stub and fill in the prompt by hand.\n'));
          process.exitCode = 1;
          return;
        }

        const testCase = await client.createTestCase({
          name,
          description: `Created from trace ${traceId}`,
          labels: [SOURCE_TRACE_LABEL],
          initialPrompt: seed.prompt,
          context: [],
          expectedOutcomes: [options.expect!.trim()],
          // Same promotion shape the UI client writes (`tags` is what readers derive `isPromoted` from).
          isPromoted: true,
          tags: ['promoted'],
          sourceTraceId: traceId,
          ...(seed.sourceSpanId ? { sourceSpanId: seed.sourceSpanId } : {}),
        });
        console.log(chalk.green(`\n  Created test case ${chalk.bold(testCase.name)} (${testCase.id})`));
        console.log(chalk.gray(`  Prompt: ${truncate(seed.prompt, 100)}`));
        console.log(chalk.gray(`  Expected: ${truncate(options.expect!.trim(), 100)}`));

        if (options.benchmark) {
          try {
            const existing = await client.findBenchmark(options.benchmark);
            if (existing) {
              const merged = Array.from(new Set([...(existing.testCaseIds || []), testCase.id]));
              const updated = await client.updateBenchmark(existing.id, { testCaseIds: merged });
              console.log(chalk.gray(`  Added to benchmark ${existing.name} (${existing.id}) → v${updated.currentVersion}`));
            } else {
              const created = await client.createBenchmark({
                name: options.benchmark,
                description: 'Created from a trace',
                testCaseIds: [testCase.id],
              });
              console.log(chalk.gray(`  Created benchmark ${created.name} (${created.id})`));
            }
          } catch (error: any) {
            // The case IS stored — say so, so a retry adds it to the benchmark instead of creating a twin.
            console.error(chalk.red(`\n  Error: test case ${testCase.id} was saved, but adding it to benchmark "${options.benchmark}" failed: ${error.message}`));
            console.log(chalk.gray('  Add it from the benchmark page, or re-run without --benchmark to avoid a duplicate case.\n'));
            process.exitCode = 1;
            return;
          }
        }
        console.log(chalk.gray(`  Open: ${serverResult.baseUrl}/evaluations/test-cases/${encodeURIComponent(testCase.id)}\n`));
      } catch (error: any) {
        console.error(chalk.red(`\n  Error: ${error.message}\n`));
        process.exitCode = 1;
      } finally {
        cleanup();
      }
    });

  return command;
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}
