import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { UnauthorizedError, ForbiddenError } from '#iam/iamErrors.js';
import prisma from '../config/database.js';
import { getRedisClient } from '../config/redis.config.js';
import { resolveGatewayIdentity } from '#iam/iamGatewayIdentity.js';
import { loadJwks } from '../oauth/jwks.js';

let cachedJwksJson = null;
let localJwks = null;
function getLocalJwks() {
  const current = process.env.OIDC_JWKS_JSON;
  if (!localJwks || cachedJwksJson !== current) {
    cachedJwksJson = current;
    localJwks = createLocalJWKSet(loadJwks());
  }
  return localJwks;
}

function timingSafeSecretMatch(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && crypto.timingSafeEqual(actualBytes, expectedBytes);
}

export function canAccessOrg(scope, orgId) {
  if (!scope || !orgId) return false;
  if (scope.type === 'platform') return true;
  if (scope.type === 'organization' && Array.isArray(scope.organizationIds)) {
    return scope.organizationIds.includes(orgId);
  }
  return false;
}

async function authorizeGatewayAdmin(req) {
  const identity = await resolveGatewayIdentity(prisma, req);
  if (!identity) throw new UnauthorizedError('A valid gateway identity is required');

  const permissions = identity.permissions || [];
  const directAdminPermission = permissions.some((permission) =>
    ['platform:manage_tenants', 'iam:admin', '*', 'admin:*'].includes(permission),
  );
  const roleValues = identity.roles || [];
  let hasAdminRole = roleValues.some((role) => ['system_admin', 'system-admin', 'iam-admin'].includes(role));
  const roleIds = roleValues.filter((role) => /^[0-9a-f-]{36}$/i.test(role));
  if (!hasAdminRole && roleIds.length) {
    const roles = await prisma.role.findMany({
      where: { id: { in: roleIds }, isActive: true },
      select: { name: true, slug: true },
    });
    hasAdminRole = roles.some((role) =>
      ['system_admin', 'system-admin', 'iam-admin'].includes(role.slug) || role.name === 'system_admin',
    );
  }
  if (!directAdminPermission && !hasAdminRole) throw new ForbiddenError('IAM administrator access is required');
  const isPlatform = hasAdminRole || permissions.includes('iam:admin') || permissions.includes('*');
  req.iamAdminScope = isPlatform
    ? { type: 'platform', organizationId: null, tenantId: identity.tenantId || null }
    : { type: 'organization', organizationId: null, tenantId: identity.tenantId || null };
  req.user = identity;
  req.iamAdminAuthorized = true;
  req.iamAdminAuthType = 'gateway';
}

async function authorizeOidcAdmin(req) {
  const authorization = req.headers.authorization || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new UnauthorizedError('An IAM administrator access token is required');

  const issuer = process.env.OIDC_ISSUER || 'http://localhost:3001';
  const audience = process.env.IAM_ADMIN_AUDIENCE || `${issuer.replace(/\/$/, '')}/admin-api`;
  let payload;
  try {
    ({ payload } = await jwtVerify(match[1], getLocalJwks(), {
      issuer,
      audience,
      algorithms: ['RS256'],
    }));
  } catch {
    throw new UnauthorizedError('Invalid IAM administrator access token');
  }

  const scopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : [];
  if (!payload.sub || !scopes.includes('iam:admin') || payload.iam_admin !== true) {
    throw new ForbiddenError('The access token is not authorized for IAM administration');
  }

  const clientId = payload.client_id || payload.azp;
  if (!clientId) throw new UnauthorizedError('The access token is missing its OAuth client identity');
  const client = await prisma.oAuthClient.findFirst({
    where: { clientId, isActive: true, targetAudience: audience },
    select: { id: true, iamOrganizationId: true, tenantId: true },
  });
  if (!client) throw new ForbiddenError('The OAuth client is not registered for IAM administration');

  const user = await prisma.user.findFirst({
    where: { id: payload.sub, isActive: true },
    select: { id: true, tenantId: true, tenant: { select: { id: true, code: true, isActive: true } } },
  });
  if (!user) throw new ForbiddenError('An active IAM administrator account is required');

  const assignments = await prisma.userApplicationRole.findMany({
    where: {
      userId: payload.sub,
      oauthClientId: client.id,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      role: { isActive: true },
    },
    include: { role: { select: { slug: true, name: true } } },
  });

  const appRoleSlugs = assignments.map((a) => a.role?.slug).filter(Boolean);
  const isPlatformAdmin = appRoleSlugs.some((slug) =>
    ['system-admin', 'iam-admin'].includes(slug),
  );
  const isClientAdmin = appRoleSlugs.some((slug) =>
    ['tenant-admin'].includes(slug),
  );

  if (!isPlatformAdmin && !isClientAdmin) {
    throw new ForbiddenError('An active IAM administrator role assignment is required');
  }

  let adminScope;
  if (isPlatformAdmin) {
    adminScope = {
      type: 'platform',
      organizationIds: null,
      tenantId: null,
    };
  } else {
    // Client admin (tenant-admin): derive organization scope
    const memberships = await prisma.iamMembership.findMany({
      where: {
        subjectId: payload.sub,
        status: 'active',
        organization: { is: { isActive: true } },
      },
      select: {
        organizationId: true,
        organization: { select: { id: true, externalId: true, externalSystem: true } },
      },
    });

    const orgIds = memberships.map((m) => m.organizationId);
    let linkedTenantId = null;

    if (user.tenantId) {
      linkedTenantId = user.tenantId;
      const linkedOrg = await prisma.iamOrganization.findFirst({
        where: {
          externalId: user.tenantId,
          isActive: true,
        },
        select: { id: true },
      });
      if (linkedOrg?.id && !orgIds.includes(linkedOrg.id)) {
        orgIds.push(linkedOrg.id);
      }
    }

    if (client.iamOrganizationId && !orgIds.includes(client.iamOrganizationId)) {
      throw new ForbiddenError('An active IAM administrator organization membership is required for this client');
    }

    if (!orgIds.length) {
      throw new ForbiddenError('Client administrator must be associated with at least one active organization');
    }

    adminScope = {
      type: 'organization',
      organizationIds: orgIds,
      tenantId: memberships[0]?.organization?.externalId || linkedTenantId || null,
    };
  }

  req.user = {
    id: user.id,
    tenantId: adminScope.tenantId,
    roles: Array.isArray(payload.roles) ? payload.roles : [],
    permissions: ['iam:admin'],
  };
  req.iamAdminScope = adminScope;
  req.iamAdminAuthorized = true;
  req.iamAdminAuthType = 'oidc';
}

async function authorizeBearerAdmin(req) {
  const authorization = req.headers.authorization || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new UnauthorizedError('An IAM administrator access token is required');

  const token = match[1];

  // 1. Try RS256 OIDC Token
  let oidcFailed = false;
  try {
    await authorizeOidcAdmin(req);
    return;
  } catch (err) {
    if (err instanceof ForbiddenError) throw err;
    oidcFailed = true;
  }

  // 2. Try direct HMAC JWT_SECRET session token (platform administrator)
  if (oidcFailed && process.env.JWT_SECRET) {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded && decoded.id) {
        if (decoded.type === 'refresh' || (!decoded.roles && !decoded.tenantId)) {
          throw new UnauthorizedError('Invalid IAM administrator access token');
        }

        if (decoded.jti) {
          try {
            const redis = getRedisClient();
            if (redis) {
              const isBlacklisted = await redis.get(`auth:blacklist:${decoded.jti}`);
              if (isBlacklisted) {
                throw new UnauthorizedError('Token has been revoked');
              }
            }
          } catch (err) {
            if (err instanceof UnauthorizedError) throw err;
          }
        }

        const user = await prisma.user.findFirst({
          where: { id: decoded.id, isActive: true },
          include: {
            tenant: { select: { id: true, code: true, isActive: true } },
            userRoles: {
              where: {
                role: { isActive: true },
                OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
              },
              include: { role: { select: { id: true, name: true, slug: true, isActive: true } } },
            },
          },
        });

        if (!user || !user.tenant?.isActive) {
          throw new UnauthorizedError('Inactive user or organization');
        }

        if (decoded.mustChangePassword || user.mustChangePassword) {
          throw new ForbiddenError('Password change required');
        }

        const now = new Date();
        const activeAdminRoles = (user.userRoles || []).filter((ur) => {
          const role = ur.role;
          if (!role || role.isActive === false) return false;
          if (ur.expiresAt && new Date(ur.expiresAt) <= now) return false;
          const slug = role.slug || role.name;
          return ['system_admin', 'system-admin', 'iam-admin', 'tenant_admin', 'tenant-admin'].includes(slug);
        });

        if (activeAdminRoles.length === 0) {
          throw new ForbiddenError('IAM administrator access is required');
        }

        const roleSlugs = activeAdminRoles.map((ur) => ur.role?.slug).filter(Boolean);
        const isPlatform = roleSlugs.some((slug) =>
          ['system-admin', 'iam-admin'].includes(slug),
        );
        let orgIds = null;
        if (!isPlatform) {
          const memberships = await prisma.iamMembership.findMany({
            where: {
              subjectId: user.id,
              status: 'active',
              organization: { is: { isActive: true } },
            },
            select: { organizationId: true },
          });
          orgIds = memberships.map((m) => m.organizationId);
          if (user.tenantId) {
            const linkedOrg = await prisma.iamOrganization.findFirst({
              where: { externalId: user.tenantId, isActive: true },
              select: { id: true },
            });
            if (linkedOrg?.id && !orgIds.includes(linkedOrg.id)) {
              orgIds.push(linkedOrg.id);
            }
          }
        }
        req.iamAdminScope = isPlatform
          ? { type: 'platform', organizationIds: null, tenantId: null }
          : { type: 'organization', organizationIds: orgIds || [], tenantId: user.tenantId };
        req.user = {
          id: user.id,
          tenantId: user.tenantId,
          email: user.email,
          roles: roleSlugs,
          permissions: ['iam:admin'],
        };
        req.iamAdminAuthorized = true;
        req.iamAdminAuthType = 'session';
        return;
      }
    } catch (jwtErr) {
      if (jwtErr instanceof ForbiddenError || jwtErr instanceof UnauthorizedError) throw jwtErr;
    }
  }

  throw new UnauthorizedError('Invalid IAM administrator access token');
}

/**
 * Admin APIs accept either the existing trusted IACMS gateway call, a
 * direct platform admin session JWT, or an OIDC access token.
 */
export async function authenticateAdminRequest(req, res, next) {
  try {
    const expected = process.env.INTERNAL_SERVICE_TOKEN;
    const hasGatewayToken = timingSafeSecretMatch(req.headers['x-internal-service-token'], expected);
    const hasGatewayHeaders = Boolean(req.headers['x-user-id'] && req.headers['x-tenant-id']);

    if (hasGatewayToken && hasGatewayHeaders) {
      await authorizeGatewayAdmin(req);
    } else {
      await authorizeBearerAdmin(req);
    }
    return next();
  } catch (error) {
    return next(error);
  }
}
