/**
 * Routes: telephony test calls (the go-live dial) and their number allowlist.
 *
 * Owner-only end to end: a test call is a real dial in live mode, so it takes
 * a fresh password re-authentication (like switching to live) on top of CSRF,
 * and it may only reach a number the owner has put on the allowlist. The
 * dial itself is delegated to `placeTestCall()` -> `placeCall()`, so it walks
 * the same guard, ledger, daily cap and consent checks as any other call —
 * there is no shortcut through this file.
 *
 * In simulation mode the "test call" rehearses and dials nothing, exactly
 * like every other call.
 */
import { Router } from 'express';
import { z } from 'zod';
import { asyncRoute } from '../types.ts';
import { requireAuth, requireCsrf, requireReauth, requireRole } from '../middleware/session.ts';
import { adaptersFromDeps } from './outreach.routes.ts';
import {
  addTestCallNumber,
  listTestCallAllowlist,
  placeTestCall,
  removeTestCallNumber,
} from '../../domain/outreach/testcall.ts';
import { recordAudit } from '../../domain/audit/service.ts';

const idParam = z.string().min(1);

const allowSchema = z.object({
  phoneE164: z.string().min(4).max(30),
  label: z.string().max(120).nullish(),
});

const testCallSchema = z.object({
  businessId: z.string().min(1),
  idempotencyKey: z.string().min(8).max(120).nullish(),
});

export function telephonyRoutes(): Router {
  const router = Router();
  router.use(requireAuth);

  // ------------------------------------------------------- allowlist ----
  router.get(
    '/test-call/allowlist',
    requireRole('owner'),
    asyncRoute(async (req, res) => {
      res.json({ items: await listTestCallAllowlist(req.ctx.deps.db) });
    }),
  );

  // Adding a number widens what a future test dial may reach, so it needs the
  // same fresh re-authentication as enabling live mode.
  router.post(
    '/test-call/allowlist',
    requireRole('owner'),
    requireCsrf,
    requireReauth,
    asyncRoute(async (req, res) => {
      const body = allowSchema.parse(req.body ?? {});
      const entry = await addTestCallNumber(req.ctx.deps.db, {
        phoneE164: body.phoneE164,
        label: body.label ?? null,
        createdBy: req.ctx.user!.id,
      });
      await recordAudit(req.ctx.deps.db, {
        actorUserId: req.ctx.user!.id,
        actorLabel: req.ctx.user!.role,
        action: 'telephony.test_call_allowlist_add',
        entityType: 'test_call_allowlist',
        entityId: entry.id,
        summary: `Allowlisted ${entry.phoneE164} for test calls`,
        details: { phoneE164: entry.phoneE164, label: entry.label },
      });
      res.status(201).json(entry);
    }),
  );

  // Removing a number can only narrow the allowlist, so it needs CSRF + owner
  // but not a fresh password.
  router.delete(
    '/test-call/allowlist/:id',
    requireRole('owner'),
    requireCsrf,
    asyncRoute(async (req, res) => {
      const id = idParam.parse(req.params.id);
      await removeTestCallNumber(req.ctx.deps.db, id);
      await recordAudit(req.ctx.deps.db, {
        actorUserId: req.ctx.user!.id,
        actorLabel: req.ctx.user!.role,
        action: 'telephony.test_call_allowlist_remove',
        entityType: 'test_call_allowlist',
        entityId: id,
        summary: 'Removed a number from the test-call allowlist',
        details: { id },
      });
      res.status(204).end();
    }),
  );

  // ------------------------------------------------------- test dial ----
  // 201 when a (possibly simulated) call ran, 200 with decision 'blocked'
  // when a safeguard refused it — the same contract as POST /api/leads/:id/call.
  router.post(
    '/test-call',
    requireRole('owner'),
    requireCsrf,
    requireReauth,
    asyncRoute(async (req, res) => {
      const body = testCallSchema.parse(req.body ?? {});
      const result = await placeTestCall(req.ctx.deps.db, req.ctx.deps.config, {
        businessId: body.businessId,
        idempotencyKey: body.idempotencyKey ?? null,
        actor: { userId: req.ctx.user!.id, label: req.ctx.user!.role },
        adapters: adaptersFromDeps(req.ctx.deps),
      });

      if (result.decision === 'allowed') {
        await recordAudit(req.ctx.deps.db, {
          actorUserId: req.ctx.user!.id,
          actorLabel: req.ctx.user!.role,
          action: result.attempt.mode === 'simulation' ? 'outreach.test_call_rehearsed' : 'outreach.test_call_placed',
          entityType: 'business',
          entityId: body.businessId,
          summary:
            result.attempt.mode === 'simulation'
              ? `Test call rehearsed (${result.call.scenario}) — no real contact`
              : `Test call placed via ${result.call.provider}`,
          details: {
            attemptId: result.attempt.id,
            callId: result.call.callId,
            outcome: result.call.outcome,
            conversationId: result.call.conversationId,
          },
        });
        res.status(201).json(result);
        return;
      }
      res.json(result);
    }),
  );

  return router;
}
