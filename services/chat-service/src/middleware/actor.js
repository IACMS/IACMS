import { UnauthorizedError } from '../../../../shared/common/errors.js';

/**
 * The caller of a chat request. The server verifies the IAM access token for every request (shared/iam
 * iamServiceAuth in src/server.js) and writes the identity headers from it; nothing here is taken from the network.
 */
export function actorFromHeaders(req) {
  if (!req.user?.id || !req.user?.tenantId) throw new UnauthorizedError('Authentication required');
  return {
    tenantId: String(req.user.tenantId),
    userId: String(req.user.id),
    departmentId: req.user.departmentId ?? null,
  };
}

/** Express middleware: req.actor = { tenantId, userId, departmentId } of the verified caller. */
export function attachActor(req, _res, next) {
  try {
    req.actor = actorFromHeaders(req);
    return next();
  } catch (err) {
    return next(err);
  }
}
