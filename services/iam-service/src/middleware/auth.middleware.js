import jwt from 'jsonwebtoken';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { UnauthorizedError, ForbiddenError } from '#iam/iamErrors.js';
import { getRedisClient } from '../config/redis.config.js';
import prisma from '../config/database.js';
import { resolveGatewayIdentity } from '#iam/iamGatewayIdentity.js';
import { loadJwks } from '../oauth/jwks.js';
import { RESERVED_ADMIN_SLUGS, isReservedAdminRole } from '../utils/role-slug.js';

if (!process.env.JWT_SECRET) {
  throw new Error('[iam-auth-middleware] JWT_SECRET environment variable is required. Generate with: openssl rand -base64 64');
}
const JWT_SECRET = process.env.JWT_SECRET;
function getJwtSecret() {
  return process.env.JWT_SECRET || JWT_SECRET;
}

let cachedJwksJson = null;
let localJwks = null;
function getLocalJwks() {
  const current = process.env.OIDC_JWKS_JSON;
  if (!localJwks || cachedJwksJson !== current) {
    cachedJwksJson = current;
    try {
      localJwks = createLocalJWKSet(loadJwks());
    } catch {
      localJwks = null;
    }
  }
  return localJwks;
}

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ADMIN_SCOPE_SLUGS = new Set([...RESERVED_ADMIN_SLUGS, 'tenant_admin', 'tenant-admin']);

function adminAudience() {
  const issuer = process.env.OIDC_ISSUER || 'http://localhost:3001';
  return process.env.IAM_ADMIN_AUDIENCE || `${issuer.replace(/\/$/, '')}/admin-api`;
}

/**
 * Verify an RS256 OIDC access token. Any audience authenticates the subject, but
 * admin claims only count when the token was issued for the IAM admin API.
 * Returns null when no signing keys are available; throws on an invalid token.
 */
async function verifyOidcAccessToken(token) {
  const jwks = getLocalJwks();
  if (!jwks) return null;
  const { payload } = await jwtVerify(token, jwks, {
    issuer: process.env.OIDC_ISSUER || 'http://localhost:3001',
    algorithms: ['RS256'],
  });
  if (!payload?.sub) return null;

  const forAdminApi = [].concat(payload.aud ?? []).includes(adminAudience());
  const scope = typeof payload.scope === 'string' ? payload.scope : '';
  const isAdmin = forAdminApi && payload.iam_admin === true && scope.split(/\s+/).includes('iam:admin');
  const roles = Array.isArray(payload.roles) ? payload.roles.map(String) : [];
  return {
    forAdminApi,
    decoded: {
      id: payload.sub,
      tenantId: payload.tenant_id || payload.organization_id || null,
      roles: isAdmin ? roles : roles.filter((role) => !RESERVED_ADMIN_SLUGS.has(role)),
      scope,
      iam_admin: isAdmin,
      email: payload.email || null,
    },
  };
}

/** When false, only JWT Bearer is accepted (stricter — use if auth-service is reachable without the gateway). */
function trustGatewayForwardedHeaders() {
  const v = process.env.TRUST_GATEWAY_IDENTITY_HEADERS;
  return v !== 'false' && v !== '0';
}

/**
 * Browser clients authenticate at the gateway with a session cookie. The gateway sets
 * x-user-id / x-tenant-id on proxied requests but does not always attach Authorization.
 */
async function attachUserFromGatewayForwardedIdentity(req, res, next) {
  const user = await resolveGatewayIdentity(prisma, req);
  if (!user) {
    next(new UnauthorizedError('Invalid forwarded identity'));
    return true;
  }

  req.user = user;
  next();
  return true;
}

/**
 * Authenticate JWT Bearer (HS256 session token OR RS256 OIDC token),
 * or — when forwarded by the API gateway — `x-user-id` + `x-tenant-id`.
 * JWT path also checks the Redis blacklist for logout/revocation.
 */
export async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  if (!token) {
    if (!trustGatewayForwardedHeaders()) {
      return next(new UnauthorizedError('Token required'));
    }
    try {
      const ok = await attachUserFromGatewayForwardedIdentity(req, res, next);
      if (ok) return;
    } catch (err) {
      return next(err);
    }
    return next(new UnauthorizedError('Token required'));
  }

  let decoded = null;
  let isOidc = false;
  // An OIDC token issued for another application must not exercise IAM admin authority.
  let canHoldAdminScope = true;

  try {
    decoded = jwt.verify(token, getJwtSecret());
    if (decoded.type === 'refresh' || (decoded.type && decoded.type !== 'access')) {
      return next(new UnauthorizedError('Invalid token type'));
    }
  } catch (hmacErr) {
    // If HMAC verification fails, check if this is an RS256 OIDC Access Token
    try {
      const oidc = await verifyOidcAccessToken(token);
      if (oidc) {
        decoded = oidc.decoded;
        canHoldAdminScope = oidc.forAdminApi;
        isOidc = true;
      }
    } catch (oidcErr) {
      return next(new UnauthorizedError('Invalid or expired token'));
    }
  }

  if (!decoded) {
    return next(new UnauthorizedError('Invalid or expired token'));
  }

  // Check blacklist (non-fatal if Redis is down — fail open)
  if (decoded.jti) {
    try {
      const redis = getRedisClient();
      if (redis) {
        const isBlacklisted = await redis.get(`auth:blacklist:${decoded.jti}`);
        if (isBlacklisted) {
          return next(new UnauthorizedError('Token has been revoked. Please log in again.'));
        }
      }
    } catch {
      // Redis unavailable — allow request through (fail open)
    }
  }

  /**
   * Gateway reconciles mustChangePassword with the DB; JWT may stay stale until refresh.
   * Downstream middleware (requirePasswordChange) must see the DB value, same as forwarded identity.
   */
  const pwdRow = await prisma.user.findFirst({
    where: { id: String(decoded.id), isActive: true },
    select: {
      id: true,
      tenantId: true,
      mustChangePassword: true,
      userRoles: {
        select: {
          expiresAt: true,
          role: { select: { id: true, name: true, slug: true, isActive: true } },
        },
      },
    },
  });
  if (!pwdRow) {
    return next(new UnauthorizedError('Invalid or expired token'));
  }

  // Session-token roles are a snapshot taken at login, so admin roles and role ids
  // only count while the matching grant is still active in the database.
  const now = new Date();
  const grantedRoles = (pwdRow.userRoles || [])
    .filter((ur) => ur.role && ur.role.isActive !== false && !(ur.expiresAt && new Date(ur.expiresAt) <= now))
    .map((ur) => ur.role)
    .filter((role) => canHoldAdminScope || !isReservedAdminRole(role));
  const grantedIds = new Set(grantedRoles.map((role) => role.id).filter(Boolean));
  const grantedSlugs = grantedRoles.map((role) => role.slug || role.name).filter(Boolean);
  const tokenRoles = (decoded.roles || []).map(String).filter((role) => {
    if (UUID_PATTERN.test(role)) return grantedIds.has(role);
    // OIDC claims were already filtered by verifyOidcAccessToken.
    return isOidc || !ADMIN_SCOPE_SLUGS.has(role);
  });
  const allRoles = [...new Set([...tokenRoles, ...grantedSlugs])];
  const isPlatformAdmin =
    canHoldAdminScope &&
    ((isOidc && decoded.iam_admin === true) || allRoles.some((r) => RESERVED_ADMIN_SLUGS.has(r)));
  const isOrgAdmin = canHoldAdminScope && allRoles.some((r) => ['tenant_admin', 'tenant-admin'].includes(r));

  if (isPlatformAdmin) {
    req.iamAdminScope = { type: 'platform', organizationId: null, tenantId: decoded.tenantId || pwdRow.tenantId };
  } else if (isOrgAdmin) {
    req.iamAdminScope = { type: 'organization', organizationId: null, tenantId: decoded.tenantId || pwdRow.tenantId };
  }

  req.user = {
    ...decoded,
    tenantId: decoded.tenantId || pwdRow.tenantId,
    roles: allRoles,
    mustChangePassword: pwdRow.mustChangePassword ?? false,
  };
  next();
}

/**
 * If `Authorization: Bearer` is present, verify and attach `req.user` (JWT payload).
 * If absent, continues (gateway may forward `x-user-id` / `x-user-roles` instead).
 */
export async function authenticateTokenOptional(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return next();
  }

  let decoded = null;
  try {
    decoded = jwt.verify(token, getJwtSecret());
    if (decoded.type === 'refresh' || (decoded.type && decoded.type !== 'access')) {
      return next(new UnauthorizedError('Invalid token type'));
    }
  } catch (hmacErr) {
    try {
      const oidc = await verifyOidcAccessToken(token);
      if (oidc) decoded = oidc.decoded;
    } catch {
      return next(new UnauthorizedError('Invalid or expired token'));
    }
  }

  if (!decoded) {
    return next(new UnauthorizedError('Invalid or expired token'));
  }

  if (decoded.jti) {
    try {
      const redis = getRedisClient();
      if (redis) {
        const isBlacklisted = await redis.get(`auth:blacklist:${decoded.jti}`);
        if (isBlacklisted) {
          return next(new UnauthorizedError('Token has been revoked. Please log in again.'));
        }
      }
    } catch {
      /* no-op */
    }
  }

  req.user = decoded;
  next();
}

/**
 * Block access for users who must change their password first.
 * Apply after authenticateToken on all protected routes except POST /change-password.
 */
export function requirePasswordChange(req, res, next) {
  if (req.user?.mustChangePassword) {
    return res.status(403).json({
      error: 'PASSWORD_CHANGE_REQUIRED',
      message: 'You must change your password before continuing.',
    });
  }
  next();
}

