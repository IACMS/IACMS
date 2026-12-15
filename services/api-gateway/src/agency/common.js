/**
 * Helpers for the agency module (IACMS-owned agency data: record, branding, departments, platform content).
 * Moved from the v1 identity service; authorization now comes from the IAM token (req.user).
 */
import { hasPermission } from '../../../../shared/iam/auth.js';
import { AppError, NotFoundError, ValidationError, ForbiddenError } from '../../../../shared/common/errors.js';

export { NotFoundError, ValidationError, ForbiddenError };

/** The tenants row that stores platform-wide content (settings, global flags, announcements, tickets). */
export const PLATFORM_TENANT_CODE = process.env.IACMS_PLATFORM_TENANT_CODE || 'ADMIN';

export const isPlatformOperator = (user) => hasPermission(user?.permissions, 'platform:manage_tenants');

export function requirePlatform(req) {
  if (!isPlatformOperator(req.user)) throw new ForbiddenError('Only IACMS platform operators may do this');
}

/** The caller's own agency, or any agency for platform operators; otherwise "not found" (no existence leak). */
export function assertAgencyAccess(req, tenantId) {
  if (tenantId !== req.user.tenantId && !isPlatformOperator(req.user)) throw new NotFoundError('Tenant');
}

export function requirePermission(req, permission) {
  if (!hasPermission(req.user?.permissions, permission) && !isPlatformOperator(req.user)) {
    throw new ForbiddenError(`You don't have permission to perform this action. Required: ${permission}`);
  }
}

export const configOf = (row) => (row?.config && typeof row.config === 'object' && !Array.isArray(row.config) ? row.config : {});

export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

/** Audit event through the gateway outbox (published to audit.log, stored by audit-service). */
export async function recordAudit(db, req, { tenantId, entityType, entityId, action, oldValues = null, newValues = null, metadata = {} }) {
  await db.auditOutbox.create({
    data: {
      tenantId,
      payload: {
        tenantId,
        entityType,
        entityId,
        action,
        userId: req.user?.isMachine ? null : req.user?.id ?? null,
        oldValues,
        newValues,
        metadata: { ...metadata, actor: req.user?.id ?? null, actorIsMachine: Boolean(req.user?.isMachine) },
        ipAddress: req.ip ?? null,
        userAgent: req.headers?.['user-agent'] ?? null,
      },
    },
  });
}

/** Error handler for the agency routers: AppError → its status and code, the usual envelope. */
export function agencyErrors(err, _req, res, next) {
  if (!(err instanceof AppError)) return next(err);
  return res.status(err.statusCode).json({ error: { code: err.code, message: err.message } });
}
