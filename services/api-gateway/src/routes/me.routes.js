/**
 * GET /api/v1/me — who is calling, for the web client (replaces /session/status).
 *
 * Identity, roles and permissions come from the verified IAM access token (req.user). IACMS adds what it owns:
 * the directory row (name, email), the department in this agency, and the agency record (branding, config).
 * Changing the password, two-step verification and sessions happen on IAM's account pages.
 */
import { Router } from 'express';
import prisma from '../config/database.js';

export function createMeRouter({ issuer }) {
  const router = Router();

  router.get('/', async (req, res, next) => {
    try {
      const { id, tenantId, roles, permissions, scopes, isMachine, clientId, departmentId } = req.user;
      const [profile, agency] = await Promise.all([
        isMachine ? null : prisma.identityProjection.findUnique({
          where: { subjectId_tenantId: { subjectId: id, tenantId } },
          select: { email: true, username: true, firstName: true, lastName: true, phone: true, isActive: true },
        }),
        prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { id: true, name: true, code: true, description: true, config: true, isActive: true },
        }),
      ]);
      res.json({
        authenticated: true,
        user: {
          id,
          isMachine,
          clientId: isMachine ? clientId : undefined,
          tenantId,
          departmentId: departmentId ?? null,
          email: profile?.email ?? null,
          username: profile?.username ?? null,
          firstName: profile?.firstName ?? null,
          lastName: profile?.lastName ?? null,
          phone: profile?.phone ?? null,
          roles,
          permissions,
          scopes,
          tenant: agency,
        },
        permissions,
        // Where people manage their own sign-in (password, two-step verification, sessions).
        accountUrl: `${issuer}/account`,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
