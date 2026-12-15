import { UnauthorizedError } from '../../../../../shared/common/errors.js';

/**
 * The server verifies the IAM access token for every request (shared/iam iamServiceAuth in src/server.js) and sets
 * req.user. Routes keep this guard so a mounting mistake fails closed.
 */
export function authenticateToken(req, _res, next) {
  if (!req.user?.id || !req.user?.tenantId) return next(new UnauthorizedError('Authentication required'));
  return next();
}
