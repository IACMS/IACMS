/**
 * Refuses requests of agencies that the IACMS operator suspended (tenants.is_active = false). IAM still signs their
 * people in; IACMS just stops serving that agency. Platform operators are not affected. An agency without an IACMS
 * record yet is served (IAM's subscription approval is the onboarding gate); its record is created by the IAM
 * webhook receiver.
 */
import prisma from '../config/database.js';
import { isPlatformOperator } from './common.js';

export function createAgencyStatusGuard({ db = prisma, ttlMs = 30_000 } = {}) {
  const cache = new Map();

  async function isSuspended(tenantId) {
    const hit = cache.get(tenantId);
    if (hit && hit.until > Date.now()) return hit.value;
    const row = await db.tenant.findUnique({ where: { id: tenantId }, select: { isActive: true } });
    const value = row ? row.isActive === false : false;
    cache.set(tenantId, { value, until: Date.now() + ttlMs });
    if (cache.size > 5_000) cache.delete(cache.keys().next().value);
    return value;
  }

  async function guard(req, res, next) {
    try {
      if (!req.user?.tenantId || isPlatformOperator(req.user)) return next();
      if (await isSuspended(req.user.tenantId)) {
        return res.status(403).json({ error: { code: 'AGENCY_SUSPENDED', message: 'Your agency is suspended in IACMS. Contact the IACMS operator.' } });
      }
      return next();
    } catch (err) {
      return next(err);
    }
  }

  guard.forget = (tenantId) => cache.delete(tenantId);
  return guard;
}
