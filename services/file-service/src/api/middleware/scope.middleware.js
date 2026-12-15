import { ForbiddenError } from '../../../../../shared/common/errors.js';

/**
 * File actions → the IAM permissions that allow them (`resource:action`, from the caller's verified token).
 * `file:admin` allows everything. Token scopes and role names are not considered: scopes say what an app may do,
 * permissions say what the person (or machine) may do.
 */
const SCOPE_PERMISSIONS = {
  'file.upload': ['file:upload', 'file:admin'],
  'file.read': ['file:read', 'file:admin'],
  'file.delete': ['file:delete', 'file:admin'],
  'file.admin': ['file:admin'],
};

function hasPermission(granted, required) {
  if (!Array.isArray(granted) || granted.length === 0) return false;
  if (granted.includes('*') || granted.includes('admin:*') || granted.includes(required)) return true;
  const [resource] = required.split(':');
  return Boolean(resource) && granted.includes(`${resource}:*`);
}

/** requireScope(action) — the caller's IAM permissions must allow the file action. */
export function requireScope(scope) {
  const requiredPerms = SCOPE_PERMISSIONS[scope] ?? [];
  return function scopeMiddleware(req, res, next) {
    if (!req.user) return next(new ForbiddenError('No authenticated user on request'));
    const permissions = Array.isArray(req.user.permissions) ? req.user.permissions : [];
    if (requiredPerms.some((p) => hasPermission(permissions, p))) return next();
    return next(new ForbiddenError(`Insufficient permissions. Required: one of ${requiredPerms.join(', ') || 'n/a'}.`));
  };
}
