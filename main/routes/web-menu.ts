import crypto from 'crypto';
import { Router, Request, Response } from 'express';
import {
  createBackupUnlocked,
  getDatabase,
  getSettingValue,
  now,
  upsertSettings,
  withDatabaseMaintenanceLock,
} from '../db';
import { requirePermission } from '../services/authorization';
import { asyncHandler } from '../middleware/async-handler';
import { getHttpRequestSignal } from '../shutdown';
import { isLocalBackupEnabled, retainBackupLocally } from '../services/local-backup';
import {
  WebMenu,
  WebMenuDecisions,
  WebMenuError,
  applyWebMenuSync,
  fetchWebMenu,
  planWebMenuSync,
} from '../services/web-menu-sync';

const router = Router();
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const previews = new Map<string, { menu: WebMenu; expiresAt: number }>();

function takePreview(token: unknown): WebMenu | null {
  const now = Date.now();
  for (const [key, entry] of previews) if (entry.expiresAt < now) previews.delete(key);
  if (typeof token !== 'string') return null;
  const entry = previews.get(token);
  previews.delete(token);
  return entry?.menu ?? null;
}

function parseDecisions(value: unknown): WebMenuDecisions | null {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const decisions: WebMenuDecisions = {};
  for (const [webId, decision] of Object.entries(value as Record<string, unknown>)) {
    const entry = decision as { action?: unknown; productId?: unknown } | null;
    if (entry?.action === 'create') decisions[webId] = { action: 'create' };
    else if (entry?.action === 'link' && typeof entry.productId === 'string')
      decisions[webId] = { action: 'link', productId: entry.productId };
    else return null;
  }
  return decisions;
}

function readLastResult(): unknown {
  const raw = getSettingValue('web_menu_last_sync_result');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sendWebMenuError(res: Response, error: WebMenuError) {
  const status =
    error.code === 'decision_required'
      ? 409
      : error.code === 'invalid'
        ? 422
        : error.code === 'offline_mode'
          ? 503
          : 502;
  res.status(status).json({ error: error.message, code: error.code });
}

router.get('/status', requirePermission('catalog.manage'), (_req: Request, res: Response) => {
  res.json({
    lastSyncAt: getSettingValue('web_menu_last_sync_at'),
    lastResult: readLastResult(),
  });
});

router.post(
  '/preview',
  requirePermission('catalog.manage'),
  asyncHandler(async (_req: Request, res: Response) => {
    try {
      const menu = await fetchWebMenu();
      const plan = planWebMenuSync(getDatabase(), menu);
      const token = crypto.randomUUID();
      previews.set(token, { menu, expiresAt: Date.now() + PREVIEW_TTL_MS });
      res.json({ token, plan });
    } catch (error: unknown) {
      if (error instanceof WebMenuError) return sendWebMenuError(res, error);
      res.locals.postHogError = error;
      console.error('[Web menu] preview error:', error);
      res.status(500).json({ error: 'Web menu preview failed' });
    }
  }),
);

router.post(
  '/apply',
  requirePermission('catalog.manage'),
  asyncHandler(async (req: Request, res: Response) => {
    const decisions = parseDecisions(req.body?.decisions);
    if (!decisions) return res.status(400).json({ error: 'Invalid decisions' });
    const menu = takePreview(req.body?.token);
    if (!menu) {
      return res
        .status(409)
        .json({ error: 'Review the web menu again before applying', code: 'preview_expired' });
    }
    try {
      const { backupPath, result } = await withDatabaseMaintenanceLock(async (signal) => {
        const { path } = await createBackupUnlocked(undefined, signal);
        return { backupPath: path, result: applyWebMenuSync(getDatabase(), menu, decisions) };
      }, getHttpRequestSignal(req));
      upsertSettings({
        web_menu_last_sync_at: now(),
        web_menu_last_sync_result: JSON.stringify({ ...result, generatedAt: menu.generado }),
      });
      const localBackupFailed = isLocalBackupEnabled() && retainBackupLocally(backupPath) === null;
      res.json({ success: true, result, backupPath, localBackupFailed });
    } catch (error: unknown) {
      if (error instanceof WebMenuError) return sendWebMenuError(res, error);
      res.locals.postHogError = error;
      console.error('[Web menu] apply error:', error);
      res.status(500).json({ error: 'Web menu update failed' });
    }
  }),
);

export const webMenuRoutes = router;
