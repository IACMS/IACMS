import prisma from '../config/database.js';
import {
  ValidationError,
  NotFoundError,
  ForbiddenError,
} from '#iam/iamErrors.js';
import { loadUserRoleIdsForUser } from '#iam/iamUserRoles.js';
import { isReservedAdminRole } from '../utils/role-slug.js';
import { hasValidInternalToken } from '../utils/internalToken.js';

function parseRoleIdsHeader(req) {
  if (!hasValidInternalToken(req)) return [];
  const raw = req.headers['x-user-roles'];
  if (!raw || typeof raw !== 'string') return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

async function assertMayManageRoles(actorRoleIds, tenantIdHeader, targetUserId, targetRole, req = null) {
  let actorIsSystem = false;
  let actorIsTenantAdmin = false;
  let callerTenantId = tenantIdHeader;

  if (req?.iamAdminScope) {
    if (req.iamAdminScope.type === 'platform') {
      actorIsSystem = true;
    } else {
      actorIsTenantAdmin = true;
      callerTenantId = req.iamAdminScope.tenantId;
    }
  } else {
    const actorRoles = await prisma.role.findMany({
      where: { id: { in: actorRoleIds }, isActive: true },
    });
    actorIsSystem = actorRoles.some((r) => isReservedAdminRole(r));
    actorIsTenantAdmin = actorRoles.some((r) => r.name === 'tenant_admin' || r.slug === 'tenant-admin');
  }

  if (!actorIsSystem && !actorIsTenantAdmin) {
    throw new ForbiddenError('Only tenant administrators or system administrators may manage roles');
  }

  const targetUser = await prisma.user.findUnique({ where: { id: targetUserId } });
  if (!targetUser) throw new NotFoundError('User');

  if (!actorIsSystem) {
    let inScope = false;
    const orgIds = Array.isArray(req?.iamAdminScope?.organizationIds) ? req.iamAdminScope.organizationIds : [];
    if (orgIds.length > 0) {
      const membership = await prisma.iamMembership.findFirst({
        where: {
          subjectId: targetUserId,
          organizationId: { in: orgIds },
          status: 'active',
        },
      });
      if (membership) inScope = true;
    }
    if (!inScope && callerTenantId && targetUser.tenantId === callerTenantId) {
      inScope = true;
    }
    if (!inScope) {
      throw new ForbiddenError('Cannot manage roles for users outside your organization');
    }

    // Reject platform-only roles for non-platform admins
    if (isReservedAdminRole(targetRole) || targetRole.isSystemRole || targetRole.name === 'system_admin' || targetRole.slug === 'system-admin' || targetRole.slug === 'iam-admin') {
      throw new ForbiddenError('Only system administrators may assign or revoke reserved administrator roles');
    }

    const platformPerm = await prisma.rolePermission.findFirst({
      where: {
        roleId: targetRole.id,
        permission: { resource: 'platform' },
      },
    });
    if (platformPerm) {
      throw new ForbiddenError('Only system administrators may assign or revoke roles with platform permissions');
    }

    // Role tenant boundary check: reject a role that belongs to another tenant
    let allowedTenantIds = [];
    if (orgIds.length > 0) {
      const orgs = await prisma.iamOrganization.findMany({
        where: { id: { in: orgIds } },
        select: { externalId: true },
      });
      allowedTenantIds = orgs.map((o) => o.externalId).filter(Boolean);
    }
    if (callerTenantId && !allowedTenantIds.includes(callerTenantId)) {
      allowedTenantIds.push(callerTenantId);
    }

    if (targetRole.tenantId !== null && (!allowedTenantIds.length || !allowedTenantIds.includes(targetRole.tenantId))) {
      throw new ForbiddenError('Cannot assign or revoke a role belonging to another tenant');
    }
  }
}

async function actorRoleIdsFromRequest(req) {
  let ids = parseRoleIdsHeader(req);
  const actorUserId = req.user?.id || (hasValidInternalToken(req) ? req.headers['x-user-id'] : null);
  if ((!ids || !ids.length) && actorUserId) {
    ids = await loadUserRoleIdsForUser(prisma, actorUserId);
  }
  return ids;
}

export async function assignRole(req, res, next) {
  try {
    const tenantId = req.iamAdminScope?.tenantId || req.user?.tenantId || (hasValidInternalToken(req) ? req.headers['x-tenant-id'] : null);
    const actorRoleIds = await actorRoleIdsFromRequest(req);
    const { userId, roleId, assignedBy, expiresAt } = req.body;

    if (!userId || !roleId) {
      throw new ValidationError('userId and roleId are required');
    }

    const role = await prisma.role.findUnique({ where: { id: roleId } });
    if (!role) throw new NotFoundError('Role');

    await assertMayManageRoles(actorRoleIds, tenantId, userId, role, req);

    const userRole = await prisma.userRole.create({
      data: {
        userId,
        roleId,
        assignedBy: assignedBy || req.user?.id || (hasValidInternalToken(req) ? req.headers['x-user-id'] : null) || 'admin',
        expiresAt,
      },
      include: { role: true },
    });
    res.status(201).json({ userRole });
  } catch (error) {
    next(error);
  }
}

export async function revokeRole(req, res, next) {
  try {
    const tenantId = req.iamAdminScope?.tenantId || req.user?.tenantId || (hasValidInternalToken(req) ? req.headers['x-tenant-id'] : null);
    const actorRoleIds = await actorRoleIdsFromRequest(req);
    const { userId, roleId } = req.body;

    if (!userId || !roleId) {
      throw new ValidationError('userId and roleId are required');
    }

    const role = await prisma.role.findUnique({ where: { id: roleId } });
    if (!role) throw new NotFoundError('Role');

    await assertMayManageRoles(actorRoleIds, tenantId, userId, role, req);

    await prisma.userRole.deleteMany({
      where: { userId, roleId },
    });
    res.json({ message: 'Role revoked' });
  } catch (error) {
    next(error);
  }
}

export async function getUserRoles(req, res, next) {
  try {
    const tenantId = req.iamAdminScope?.tenantId || req.user?.tenantId || (hasValidInternalToken(req) ? req.headers['x-tenant-id'] : null);
    const targetUserId = req.params.userId;
    const actorUserId = req.user?.id || (hasValidInternalToken(req) ? req.headers['x-user-id'] : null);
    let actorIsSystem = false;
    let actorIsTenantAdmin = false;

    if (req.iamAdminScope) {
      if (req.iamAdminScope.type === 'platform') {
        actorIsSystem = true;
      } else {
        actorIsTenantAdmin = true;
      }
    } else {
      const actorRoleIds = await actorRoleIdsFromRequest(req);
      const actorRoles = (await prisma.role.findMany({
        where: { id: { in: actorRoleIds }, isActive: true },
      })) || [];
      actorIsSystem = actorRoles.some((r) => r.name === 'system_admin');
      actorIsTenantAdmin = actorRoles.some((r) => r.name === 'tenant_admin');
    }

    if (!actorIsSystem && !actorIsTenantAdmin && actorUserId !== targetUserId) {
      throw new ForbiddenError('Only administrators may view user roles');
    }

    let where;
    if (req.iamAdminScope) {
      if (!actorIsSystem && actorUserId !== targetUserId) {
        let inScope = false;
        const orgIds = Array.isArray(req.iamAdminScope.organizationIds) ? req.iamAdminScope.organizationIds : [];
        if (orgIds.length > 0) {
          const membership = await prisma.iamMembership.findFirst({
            where: {
              subjectId: targetUserId,
              organizationId: { in: orgIds },
              status: 'active',
            },
          });
          if (membership) inScope = true;
        }
        if (!inScope && req.iamAdminScope.tenantId) {
          const targetUser = await prisma.user.findUnique({ where: { id: targetUserId }, select: { tenantId: true } });
          if (targetUser && targetUser.tenantId === req.iamAdminScope.tenantId) inScope = true;
        }
        if (!inScope) {
          throw new ForbiddenError('Cannot view roles for users outside your organization');
        }
      }
      where = { userId: targetUserId };
    } else {
      where = {
        userId: targetUserId,
        ...(actorIsSystem ? {} : { user: { tenantId } }),
      };
    }

    const userRoles = await prisma.userRole.findMany({
      where,
      include: {
        role: {
          include: {
            rolePermissions: {
              include: { permission: true },
            },
          },
        },
      },
    });
    res.json({ userRoles: userRoles || [] });
  } catch (error) {
    next(error);
  }
}

export async function checkPermission(req, res, next) {
  try {
    const { userId, resource, action, permission } = req.body;
    let resName = resource;
    let actName = action;

    if (!resName && !actName && permission && typeof permission === 'string') {
      const parts = permission.split(':');
      resName = parts[0];
      actName = parts[1];
    }

    if (!userId || !resName || !actName) {
      throw new ValidationError('userId, resource, and action (or permission) are required');
    }

    const userRoles = await prisma.userRole.findMany({
      where: {
        userId,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      include: {
        role: {
          include: {
            rolePermissions: {
              include: { permission: true },
            },
          },
        },
      },
    });

    const hasPermission = userRoles.some((userRole) => {
      if (!userRole.role?.isActive) return false;
      return userRole.role.rolePermissions.some(
        (rp) =>
          rp.permission &&
          rp.permission.resource === resName &&
          rp.permission.action === actName
      );
    });

    res.json({ hasPermission, userId, permission: `${resName}:${actName}` });
  } catch (error) {
    next(error);
  }
}
