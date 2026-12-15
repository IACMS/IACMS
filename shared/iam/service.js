/**
 * IAM authentication for an IACMS service (case-engine, audit, file, chat, notification, integration).
 *
 *   app.use(iamServiceAuth({ prisma }));
 *
 * For every request except the skipped paths:
 *   1. removes every identity header the caller sent (x-user-*, x-tenant-*, x-department-id, x-api-key-*,
 *      x-internal-service-token, x-must-change-password);
 *   2. verifies the IAM access token for the IACMS API (401 without a valid one);
 *   3. looks the caller's department up in the IACMS directory (when the service has a database);
 *   4. sets `req.user` and writes the request's identity headers FROM THE VERIFIED TOKEN, so existing controllers
 *      keep reading `x-tenant-id`, `x-user-id`, `x-department-id`, `x-user-roles` (role keys) and
 *      `x-user-permissions`. Those headers are never taken from the network.
 *
 * Callers are people (the gateway forwards their token) or IACMS workers and services with the backend machine
 * client's token (`req.user.isMachine`).
 */
import { loadIamConfig } from './config.js';
import { createIamAuth, stripIdentityHeaders } from './auth.js';
import { createIamClient } from './sdk.js';
import { createDepartmentLookup } from './directory.js';

export function identityHeadersFrom(user) {
  const h = {
    'x-user-id': user.id,
    'x-tenant-id': user.tenantId ?? '',
    'x-user-roles': (user.roles ?? []).join(','),
    'x-user-permissions': (user.permissions ?? []).join(','),
    'x-user-scopes': (user.scopes ?? []).join(' '),
  };
  if (user.departmentId) h['x-department-id'] = user.departmentId;
  if (user.apiKeyId) h['x-api-key-id'] = user.apiKeyId;
  return h;
}

export function iamServiceAuth({ prisma = null, skipPaths = ['/health', '/api-docs'], allowNoTenant = false, env = process.env, deps = {} } = {}) {
  const config = loadIamConfig(env);
  const iam = deps.iam ?? (config.clientId && config.clientSecret
    ? createIamClient({ issuer: config.issuer, clientId: config.clientId, clientSecret: config.clientSecret, scopes: ['iam:authz:read'] })
    : null);
  const { authenticate } = createIamAuth(config, { iam, ...deps });
  const verify = authenticate({ allowNoTenant });
  const departmentOf = deps.departmentOf ?? (prisma ? createDepartmentLookup(prisma) : null);
  const skipped = (path) => skipPaths.some((p) => path === p || path.startsWith(`${p}/`));

  return function iamService(req, res, next) {
    if (skipped(req.path)) {
      stripIdentityHeaders(req);
      return next();
    }
    return verify(req, res, async (err) => {
      if (err) return next(err);
      try {
        if (departmentOf && !req.user.isMachine) req.user.departmentId = await departmentOf(req.user.id, req.user.tenantId);
        Object.assign(req.headers, identityHeadersFrom(req.user));
        return next();
      } catch (e) {
        return next(e);
      }
    });
  };
}
