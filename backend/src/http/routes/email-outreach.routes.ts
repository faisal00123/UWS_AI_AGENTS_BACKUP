/**
 * Routes: one-click email outreach to discovered leads.
 *
 *   GET  /api/email-outreach/status   ready/sent/failed counts + template preview
 *   POST /api/email-outreach/test     send template to one test address, marks nobody
 *   POST /api/email-outreach/send-new send to not_sent email leads, mark sent
 */
import { Router } from "express";
import { z } from "zod";
import { asyncRoute, type AppDeps } from "../types.ts";
import { requireAuth, requireCsrf } from "../middleware/session.ts";
import {
  getEmailOutreachStatus,
  sendEmailsToNewLeads,
  sendTestEmail,
} from "../../domain/email-outreach/service.ts";

const testBody = z.object({ to: z.string().trim().email().max(200) });
const sendBody = z.object({
  limit: z.number().int().min(1).max(20).optional(),
});

export function emailOutreachRoutes(_deps: AppDeps): Router {
  const router = Router();

  router.get(
    "/status",
    requireAuth,
    asyncRoute(async (req, res) => {
      res.json({
        emailOutreach: await getEmailOutreachStatus(req.ctx.deps.db),
      });
    }),
  );

  router.post(
    "/test",
    requireAuth,
    requireCsrf,
    asyncRoute(async (req, res) => {
      const body = testBody.parse(req.body ?? {});
      const adapters = req.ctx.deps.adapters;
      if (!adapters) {
        res.status(503).json({
          error: {
            code: "provider_unavailable",
            message: "Adapter registry is not available in this context",
          },
        });
        return;
      }
      const result = await sendTestEmail(
        req.ctx.deps.db,
        req.ctx.deps.config,
        adapters,
        body,
        {
          userId: req.ctx.user!.id,
          label: req.ctx.user!.role,
          displayName: req.ctx.user!.displayName,
          ipHash: req.ctx.ipHash,
        },
      );
      res.json({ result });
    }),
  );

  router.post(
    "/send-new",
    requireAuth,
    requireCsrf,
    asyncRoute(async (req, res) => {
      const body = sendBody.parse(req.body ?? {});
      const adapters = req.ctx.deps.adapters;
      if (!adapters) {
        res.status(503).json({
          error: {
            code: "provider_unavailable",
            message: "Adapter registry is not available in this context",
          },
        });
        return;
      }
      const result = await sendEmailsToNewLeads(
        req.ctx.deps.db,
        req.ctx.deps.config,
        adapters,
        body,
        {
          userId: req.ctx.user!.id,
          label: req.ctx.user!.role,
          displayName: req.ctx.user!.displayName,
          ipHash: req.ctx.ipHash,
        },
      );
      res.json({ result });
    }),
  );

  return router;
}
