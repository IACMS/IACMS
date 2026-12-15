/**
 * Agency scope of the caller (verified IAM token, see shared/iam/service.js). Integrations and webhooks belong to
 * the caller's agency; platform operators (platform:manage_tenants) may list any agency's with ?tenantId=.
 */
import { NotFoundError } from '../../../../shared/common/errors.js';

export const isPlatformOperator = (req) => String(req.headers['x-user-permissions'] ?? '').split(',').includes('platform:manage_tenants');

export function listScope(req) {
  if (isPlatformOperator(req)) return req.query.tenantId ? { tenantId: String(req.query.tenantId) } : {};
  return { tenantId: req.user.tenantId };
}

/** Loads a record of the caller's agency (any agency for platform operators), or 404. */
export async function findScoped(model, req, what, extra = {}) {
  const where = { id: req.params.id, ...(isPlatformOperator(req) ? {} : { tenantId: req.user.tenantId }) };
  const row = await model.findFirst({ where, ...extra });
  if (!row) throw new NotFoundError(what);
  return row;
}

/** Body fields a caller may never set: ownership comes from the token. */
export function withoutOwnership(body = {}) {
  const { tenantId, createdBy, id, tenant, creator, ...rest } = body;
  return rest;
}
