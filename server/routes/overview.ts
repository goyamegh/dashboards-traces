/*
 * Copyright OpenSearch Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Overview routes — the two read-only summaries behind the Overview page.
 *
 *   GET /api/overview/results?days=30     ResultsSummary   (evaluation runs)
 *   GET /api/overview/production?days=7   ProductionSummary (a sample of traces)
 *
 * No model is called. `days` is clamped to 1–90.
 */

import { Router, Request, Response } from 'express';
import { getStorageModule } from '@/server/adapters/index';
import { getProductionSummary, getResultsSummary } from '@/server/services/overview/overviewService';

const router = Router();

export function parseDays(raw: unknown, fallback: number): number {
  const n = typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 && n <= 90 ? n : fallback;
}

router.get('/api/overview/results', async (req: Request, res: Response) => {
  try {
    res.json(await getResultsSummary(getStorageModule(), parseDays(req.query.days, 30)));
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
});

router.get('/api/overview/production', async (req: Request, res: Response) => {
  try {
    res.json(await getProductionSummary(getStorageModule(), parseDays(req.query.days, 7)));
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
});

export default router;
