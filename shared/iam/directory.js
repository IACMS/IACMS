/**
 * IACMS-owned data about a person in an agency: the directory row in `identity_projection` (name, email, active)
 * and their department. IAM does not know departments; IACMS keeps them per (user, agency).
 */
export function createDepartmentLookup(prisma, { ttlMs = 60_000, maxEntries = 10_000 } = {}) {
  const cache = new Map();
  return async function departmentOf(userId, tenantId) {
    if (!userId || !tenantId) return null;
    const key = `${userId}:${tenantId}`;
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    const row = await prisma.identityProjection.findUnique({
      where: { subjectId_tenantId: { subjectId: String(userId), tenantId: String(tenantId) } },
      select: { departmentId: true, isActive: true, deletedAt: true },
    });
    const value = row && row.isActive && !row.deletedAt ? row.departmentId ?? null : null;
    cache.set(key, { value, until: Date.now() + ttlMs });
    if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    return value;
  };
}

/** Express middleware: sets `req.user.departmentId` from the directory (after authenticate()). */
export function attachDepartment(departmentOf) {
  return async function iamAttachDepartment(req, _res, next) {
    try {
      if (req.user && !req.user.isMachine) req.user.departmentId = await departmentOf(req.user.id, req.user.tenantId);
      next();
    } catch (err) {
      next(err);
    }
  };
}
