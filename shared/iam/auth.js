/**
 * IAM v2 authentication for IACMS services.
 *
 * Every IACMS service trusts exactly one thing: an IAM access token for the IACMS API (`typ: at+jwt`, `aud` = the
 * IACMS API identifier, signed with a key from IAM's JWKS). Identity headers sent by callers are never trusted: they
 * are removed before the request reaches a handler. See docs/IAM_V2_INTEGRATION_PLAN.md.
 *
 *   const iamAuth = createIamAuth(loadIamConfig());
 *   app.use(iamAuth.authenticate());                                   // 401 without a valid token
 *   router.post('/cases', iamAuth.requirePermission('cases:create'), handler);
 *
 * `req.user` (also `req.auth`):
 *   { id, tenantId, roles, permissions, scopes, clientId, isMachine, apiKeyId, token, claims }
 * `id` is the IAM subject (`sub`), `tenantId` the agency (`org_id`). For machine tokens `id` equals `clientId`.
 */
import { createVerifier, createIamClient, createPermissionLookup } from './sdk.js';

/** Headers that carried identity in IACMS v1. A caller must never be able to set them. */
const IDENTITY_HEADER = /^x-(user-|tenant-|department-id$|api-key-|internal-service-token$|must-change-password$)/i;

export function stripIdentityHeaders(req) {
  for (const name of Object.keys(req.headers)) {
    if (IDENTITY_HEADER.test(name)) delete req.headers[name];
  }
}

/** `*`, `admin:*` and `resource:*` grant broadly; otherwise exact match. Kept from the v1 gateway rules. */
export function hasPermission(granted, needed) {
  if (!Array.isArray(granted) || !needed) return false;
  if (granted.includes('*') || granted.includes('admin:*') || granted.includes(needed)) return true;
  const resource = needed.split(':')[0];
  return granted.includes(`${resource}:*`);
}

export function hasAnyPermission(granted, needed) {
  return (Array.isArray(needed) ? needed : [needed]).some((p) => hasPermission(granted, p));
}

export function bearerToken(req) {
  const [scheme, token] = String(req.headers?.authorization ?? '').split(' ');
  return /^bearer$/i.test(scheme) && token ? token : null;
}

function errorBody(code, message) {
  return { error: { code, message } };
}

/**
 * @param {object} config  from loadIamConfig(): issuer, audience, clientId, clientSecret, apiId
 * @param {object} [deps]  verifyToken / lookup overrides (tests)
 */
export function createIamAuth(config, deps = {}) {
  const verifyToken = deps.verifyToken ?? createVerifier({ issuer: config.issuer, audience: config.audience });
  const iam = deps.iam ?? (config.clientId && config.clientSecret
    ? createIamClient({ issuer: config.issuer, clientId: config.clientId, clientSecret: config.clientSecret, scopes: ['iam:authz:read'] })
    : null);
  const lookup = deps.lookup ?? (iam && config.apiId ? createPermissionLookup(iam, { apiId: config.apiId }) : null);

  /** Verifies a raw access token and returns the actor. Throws with `.status` 401 (invalid) or 503 (lookup failed). */
  async function actorFromToken(token) {
    let claims;
    try {
      claims = await verifyToken(token);
    } catch (err) {
      throw Object.assign(new Error('Invalid or expired access token'), { status: 401, cause: err });
    }
    let roles = Array.isArray(claims.roles) ? claims.roles : [];
    let permissions = Array.isArray(claims.permissions) ? claims.permissions : [];
    if (claims.permissions_ref) {
      if (!lookup) throw Object.assign(new Error('Permission lookup is not configured (IAM client)'), { status: 503 });
      try {
        ({ roles, permissions } = await lookup(claims.sub, claims.org_id));
      } catch (err) {
        throw Object.assign(new Error('Permissions are unavailable'), { status: 503, cause: err });
      }
    }
    const clientId = claims.client_id ?? null;
    return {
      id: claims.sub,
      tenantId: claims.org_id ?? null,
      roles,
      permissions,
      scopes: typeof claims.scope === 'string' && claims.scope ? claims.scope.split(' ') : [],
      clientId,
      isMachine: Boolean(clientId) && claims.sub === clientId,
      apiKeyId: claims.api_key_id ?? null,
      token,
      claims,
    };
  }

  /**
   * Express middleware. Always strips identity headers. With a valid token sets `req.user`; without one answers 401,
   * unless `optional` (then `req.user` stays undefined). Tokens without an agency (`org_id`) are refused unless
   * `allowNoTenant`.
   */
  function authenticate({ optional = false, allowNoTenant = false } = {}) {
    return async function iamAuthenticate(req, res, next) {
      stripIdentityHeaders(req);
      const token = bearerToken(req);
      if (!token) {
        if (optional) return next();
        return res.status(401).set('WWW-Authenticate', 'Bearer').json(errorBody('UNAUTHORIZED', 'Authentication required: send an IAM access token as a Bearer token.'));
      }
      try {
        const actor = await actorFromToken(token);
        if (!actor.tenantId && !allowNoTenant) {
          return res.status(403).json(errorBody('NO_AGENCY', 'The token names no agency (org_id). Sign in again and choose an agency.'));
        }
        req.user = actor;
        req.auth = actor;
        return next();
      } catch (err) {
        if (err.status === 401) {
          return res.status(401).set('WWW-Authenticate', 'Bearer error="invalid_token"').json(errorBody('INVALID_TOKEN', err.message));
        }
        if (err.status === 503) return res.status(503).json(errorBody('POLICY_UNAVAILABLE', err.message));
        return next(err);
      }
    };
  }

  /** Requires one of the permissions (a string or an array meaning "any of"). Use after authenticate(). */
  function requirePermission(needed) {
    return function iamRequirePermission(req, res, next) {
      if (!req.user) return res.status(401).json(errorBody('UNAUTHORIZED', 'Authentication required'));
      if (!hasAnyPermission(req.user.permissions, needed)) {
        return res.status(403).json({ ...errorBody('FORBIDDEN', 'You do not have the permission this action needs'), required: needed });
      }
      return next();
    };
  }

  /** Requires one of the scopes (machine/partner callers). Use after authenticate(). */
  function requireScope(needed) {
    const list = Array.isArray(needed) ? needed : [needed];
    return function iamRequireScope(req, res, next) {
      if (!req.user) return res.status(401).json(errorBody('UNAUTHORIZED', 'Authentication required'));
      if (!list.some((s) => req.user.scopes.includes(s))) {
        return res.status(403).json({ ...errorBody('INSUFFICIENT_SCOPE', 'The token lacks the scope this action needs'), required: list });
      }
      return next();
    };
  }

  return { authenticate, requirePermission, requireScope, actorFromToken };
}
