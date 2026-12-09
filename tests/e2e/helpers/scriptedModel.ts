/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A SCRIPTED model for e2e: the server under test keeps the real assistant
 * runtime (real pi SDK, real AWS SDK) but its Bedrock provider points at a
 * local scripted Bedrock (tests/fixtures/ask/fakeBedrock.ts) that a spec
 * starts on a fixed port. No production code knows about this — it is pi's
 * own `models.json` base-URL override plus throwaway static keys.
 *
 *   playwright.config.ts  → `scriptedModelServerEnv()` into the server's env
 *   a spec                → `startFakeBedrock(SCRIPTED_MODEL_PORT)` + `.script(...)`
 *
 * A server that was started some other way simply never reaches the scripted
 * Bedrock; specs assert that it did, so that can never pass silently.
 */

import { mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

export const SCRIPTED_MODEL_PORT = Number(process.env.AH_SCRIPTED_MODEL_PORT || 4391);
export const SCRIPTED_PI_DIR = join(tmpdir(), `ah-e2e-scripted-pi-${SCRIPTED_MODEL_PORT}`);

/** Write the pi agent dir the server reads its model registry overrides from. Idempotent. */
export function writeScriptedPiDir(): string {
  mkdirSync(SCRIPTED_PI_DIR, { recursive: true });
  writeFileSync(join(SCRIPTED_PI_DIR, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
  writeFileSync(join(SCRIPTED_PI_DIR, 'models.json'), JSON.stringify({ providers: { 'amazon-bedrock': { baseUrl: `http://127.0.0.1:${SCRIPTED_MODEL_PORT}` } } }));
  return SCRIPTED_PI_DIR;
}

/** Env for a server whose assistant talks to the scripted Bedrock. The keys sign requests nobody verifies. */
export function scriptedModelServerEnv(): Record<string, string> {
  return {
    PI_CODING_AGENT_DIR: writeScriptedPiDir(),
    AWS_BEDROCK_FORCE_HTTP1: '1',
    AWS_ACCESS_KEY_ID: 'AKIAE2ESCRIPTEDMODEL',
    AWS_SECRET_ACCESS_KEY: 'scripted-model-not-a-secret',
    AWS_SESSION_TOKEN: '',
    AWS_PROFILE: '',
    AWS_REGION: process.env.AWS_REGION || 'us-east-1',
  };
}
