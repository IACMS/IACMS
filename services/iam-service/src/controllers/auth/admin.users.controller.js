import prisma from '../../config/database.js';
import {
  ValidationError,
  NotFoundError,
  ConflictError,
  ForbiddenError,
} from '#iam/iamErrors.js';
import Logger from '#iam/iamLogger.js';
import { TOPICS } from '#iam/iamEventBus.js';
import { validateUpdateUserRequest } from '../../utils/validators.js';
import { getEventBus } from '../../utils/auth.helpers.js';
import { allGlobalTenantAdminRoleIds } from '../../utils/globalTenantAdminRole.js';
import { withAuditClient } from '../../utils/audit.helpers.js';
import { enqueueIdentitySnapshot } from '../../identityEvents.js';
import { isReservedAdminRole } from '../../utils/role-slug.js';
import { hasValidInternalToken } from '../../utils/internalToken.js';

const logger = new Logger('auth-service');

/** Must match seeded platform tenant (`tenants.code`). All `system_admin` accounts belong in this tenant. */
const PLATFORM_TENANT_CODE = 'ADMIN';

export async function resolveUserScopeWhere(req) {
  if (req.iamAdminScope) {
    if (req.iamAdminScope.type === 'platform') {
      const { tenantId } = req.query || {};
      return tenantId ? { tenantId: String(tenantId) } : {};
    }
    const orgIds = Array.isArray(req.iamAdminScope.organizationIds) ? req.iamAdminScope.organizationIds : [];
    const conditions = [];
    if (orgIds.length > 0) {
      conditions.push({
        organizationMemberships: {
          some: {
            organizationId: { in: orgIds },
            status: 'active',
          },
        },
      });
      const orgs = await prisma.iamOrganization.findMany({
        where: { id: { in: orgIds } },
        select: { externalId: true },
      });
      const extTenantIds = orgs.map((o) => o.externalId).filter(Boolean);
      if (req.iamAdminScope.tenantId && !extTenantIds.includes(req.iamAdminScope.tenantId)) {
        extTenantIds.push(req.iamAdminScope.tenantId);
      }
      if (extTenantIds.length > 0) {
        conditions.push({ tenantId: { in: extTenantIds } });
      }
    } else if (req.iamAdminScope.tenantId) {
      conditions.push({ tenantId: req.iamAdminScope.tenantId });
    }
    return conditions.length > 1 ? { OR: conditions } : (conditions[0] || { id: '00000000-0000-0000-0000-000000000000' });
  }

  const tenantId = req.user?.tenantId || (hasValidInternalToken(req) ? req.headers['x-tenant-id'] : null);
  return tenantId ? { tenantId } : {};
}

/**
 * GET /auth/users
 * List all users in the admin's organization scope.
 */
export async function listUsers(req, res, next) {
  try {
    const scopeWhere = await resolveUserScopeWhere(req);
    const page = Math.max(1, parseInt(req.query?.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query?.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const [total, users] = await Promise.all([
      prisma.user.count({ where: scopeWhere }),
      prisma.user.findMany({
        where: scopeWhere,
        take: limit,
        skip,
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          isActive: true,
          lastLogin: true,
          createdAt: true,
          userRoles: {
            select: { role: { select: { id: true, name: true } } },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    const formatted = users.map(u => ({
      id: u.id,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      isActive: u.isActive,
      lastLogin: u.lastLogin,
      createdAt: u.createdAt,
      role: u.userRoles?.[0]?.role ?? null,
    }));

    res.json({
      users: formatted,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /auth/users/:id
 * Get a single user (must belong to the admin's tenant, or any if platform admin).
 */
export async function getUser(req, res, next) {
  try {
    const scopeWhere = await resolveUserScopeWhere(req);
    const { id } = req.params;

    const user = await prisma.user.findFirst({
      where: { id, ...scopeWhere },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        isActive: true,
        isEmailVerified: true,
        mustChangePassword: true,
        lastLogin: true,
        createdAt: true,
        userRoles: {
          select: { role: { select: { id: true, name: true } } },
        },
        tenant: { select: { id: true, name: true, code: true } },
      },
    });

    if (!user) throw new NotFoundError('User not found');

    res.json({
      user: { ...user, role: user.userRoles?.[0]?.role ?? null, userRoles: undefined },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /auth/users/:id
 * Update profile fields (firstName, lastName, email, phone) — at least one required.
 */
export async function updateUser(req, res, next) {
  try {
    const scopeWhere = await resolveUserScopeWhere(req);
    const { id } = req.params;

    const fields = validateUpdateUserRequest(req.body);

    const existing = await prisma.user.findFirst({
      where: { id, ...scopeWhere },
      select: { id: true, tenantId: true, firstName: true, lastName: true, email: true, phone: true, isActive: true },
    });
    if (!existing) throw new NotFoundError('User not found');

    const effectiveTenantId = existing.tenantId || req.user?.tenantId || null;
    if (fields.email && fields.email !== existing.email) {
      const conflict = await prisma.user.findFirst({
        where: { ...(effectiveTenantId ? { tenantId: effectiveTenantId } : {}), email: fields.email, id: { not: id } },
      });
      if (conflict) throw new ConflictError('Email is already in use within this tenant');
    }

    const updated = await prisma.user.update({
      where: { id },
      data: fields,
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        phone: true,
        isActive: true,
      },
    });

    const keys = Object.keys(fields);
    const oldValues = {};
    const newValues = {};
    for (const k of keys) {
      oldValues[k] = existing[k];
      newValues[k] = updated[k];
    }

    const bus = getEventBus();
    await enqueueIdentitySnapshot(updated.id);
    if (bus) {
      bus.publish(TOPICS.USER_UPDATED, { userId: id, tenantId: effectiveTenantId, action: 'updated', fields: keys })
        .catch(err => logger.warn('Failed to publish user.updated event', { error: err.message }));
      bus
        .publish(
          TOPICS.AUDIT_LOG,
          withAuditClient(
            {
              tenantId: effectiveTenantId,
              entityType: 'user',
              entityId: id,
              action: 'user_updated_by_admin',
              userId: req.user.id,
              oldValues,
              newValues,
              metadata: {},
            },
            req,
          ),
        )
        .catch(() => {});
    }

    logger.info('User updated by admin', { targetUserId: id, adminId: req.user.id });
    res.json({ user: updated });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /auth/users/:id/role
 * Replace a user's role. Role must belong to the same tenant or be a system role.
 */
export async function assignRole(req, res, next) {
  try {
    const scopeWhere = await resolveUserScopeWhere(req);
    const { id } = req.params;
    const { roleId } = req.body || {};

    if (!roleId) throw new ValidationError('roleId is required');

    const user = await prisma.user.findFirst({ where: { id, ...scopeWhere } });
    if (!user) throw new NotFoundError('User not found');

    const role = await prisma.role.findFirst({
      where: { id: roleId, OR: [{ tenantId: user.tenantId }, { tenantId: null }] },
    });
    if (!role) throw new NotFoundError('Role not found or not accessible in this tenant');

    if (isReservedAdminRole(role)) {
      // Multiple system_admin users are allowed; each must live in the platform (ADMIN) tenant.
      // Only an existing system_admin may grant this role (no self-serve promotion from org admins).
      const callerRoleIds = Array.isArray(req.user.roles) ? req.user.roles : [];
      const callerRoles = await prisma.role.findMany({ where: { id: { in: callerRoleIds } } });
      const callerIsAdmin = req.iamAdminScope
        ? req.iamAdminScope.type === 'platform'
        : callerRoles.some((r) => isReservedAdminRole(r));
      if (!callerIsAdmin) {
        throw new ForbiddenError('Only system administrators may assign reserved administrator roles');
      }
      const targetTenant = await prisma.tenant.findUnique({
        where: { id: user.tenantId },
        select: { code: true },
      });
      if (!targetTenant || targetTenant.code !== PLATFORM_TENANT_CODE) {
        throw new ForbiddenError(
          `system_admin may only be assigned to users in the platform tenant (code ${PLATFORM_TENANT_CODE})`,
        );
      }
    }

    const priorRole = await prisma.userRole.findFirst({ where: { userId: id } });

    await prisma.$transaction([
      prisma.userRole.deleteMany({ where: { userId: id } }),
      prisma.userRole.create({ data: { userId: id, roleId } }),
    ]);

    const effectiveTenantId = user.tenantId || req.user?.tenantId || null;
    const bus = getEventBus();
    if (bus) {
      bus.publish(TOPICS.USER_UPDATED, { userId: id, tenantId: effectiveTenantId, action: 'role_assigned', roleId })
        .catch(err => logger.warn('Failed to publish user.updated event', { error: err.message }));
    }

    if (bus) {
      bus
        .publish(
          TOPICS.AUDIT_LOG,
          withAuditClient(
            {
              tenantId: effectiveTenantId,
              entityType: 'user',
              entityId: id,
              action: 'role_assigned',
              userId: req.user.id,
              oldValues: { roleId: priorRole?.roleId ?? null },
              newValues: { roleId },
              metadata: {},
            },
            req,
          ),
        )
        .catch(() => {});
    }

    logger.info('Role assigned by admin', { targetUserId: id, roleId, adminId: req.user.id });
    res.json({ message: 'Role assigned successfully.' });
  } catch (error) {
    next(error);
  }
}

/**
 * Shared helper: count active admins in a tenant (excluding a specific user if needed).
 * Used to prevent lockout by deactivating/deleting the last admin.
 */
async function countActiveTenantAdmins(tenantId) {
  const roleIds = await allGlobalTenantAdminRoleIds(prisma);
  if (!roleIds.length) return Infinity;

  const tenantAdminUserRoles = await prisma.userRole.findMany({
    where: { roleId: { in: roleIds } },
    select: { userId: true },
  });
  const ids = [...new Set(tenantAdminUserRoles.map((r) => r.userId))];
  if (!ids.length) return 0;

  return prisma.user.count({ where: { id: { in: ids }, tenantId, isActive: true } });
}

async function isLastTenantAdmin(userId, tenantId) {
  const roleIds = await allGlobalTenantAdminRoleIds(prisma);
  if (!roleIds.length) return false;

  const userRoleRecord = await prisma.userRole.findFirst({
    where: { userId, roleId: { in: roleIds } },
  });
  if (!userRoleRecord) return false;

  const count = await countActiveTenantAdmins(tenantId);
  return count <= 1;
}

/**
 * PATCH /auth/users/:id/deactivate
 * Deactivate a user. Admin cannot deactivate themselves or the last active admin.
 */
export async function deactivateUser(req, res, next) {
  try {
    const scopeWhere = await resolveUserScopeWhere(req);
    const adminId = req.user?.id;
    const { id } = req.params;

    if (id === adminId) throw new ValidationError('You cannot deactivate your own account');

    const user = await prisma.user.findFirst({ where: { id, ...scopeWhere } });
    if (!user) throw new NotFoundError('User not found');

    const effectiveTenantId = user.tenantId || req.user?.tenantId || null;
    if (effectiveTenantId && (await isLastTenantAdmin(id, effectiveTenantId))) {
      throw new ValidationError('Cannot deactivate the last active tenant administrator of this tenant');
    }

    await prisma.user.update({ where: { id }, data: { isActive: false } });
    await enqueueIdentitySnapshot(id);

    const bus = getEventBus();
    if (bus) {
      bus.publish(TOPICS.USER_UPDATED, { userId: id, tenantId: effectiveTenantId, action: 'deactivated' })
        .catch(err => logger.warn('Failed to publish user.updated event', { error: err.message }));
    }

    if (bus) {
      bus
        .publish(
          TOPICS.AUDIT_LOG,
          withAuditClient(
            {
              tenantId: effectiveTenantId,
              entityType: 'user',
              entityId: id,
              action: 'user_deactivated',
              userId: adminId,
              oldValues: { isActive: true },
              newValues: { isActive: false },
              metadata: {},
            },
            req,
          ),
        )
        .catch(() => {});
    }

    logger.info('User deactivated by admin', { targetUserId: id, adminId });
    res.json({ message: 'User deactivated.' });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /auth/users/:id/reactivate
 * Reactivate a previously deactivated user.
 */
export async function reactivateUser(req, res, next) {
  try {
    const scopeWhere = await resolveUserScopeWhere(req);
    const { id } = req.params;

    const user = await prisma.user.findFirst({ where: { id, ...scopeWhere } });
    if (!user) throw new NotFoundError('User not found');

    const effectiveTenantId = user.tenantId || req.user?.tenantId || null;

    await prisma.user.update({ where: { id }, data: { isActive: true } });
    await enqueueIdentitySnapshot(id);

    const bus = getEventBus();
    if (bus) {
      bus.publish(TOPICS.USER_UPDATED, { userId: id, tenantId: effectiveTenantId, action: 'reactivated' })
        .catch(err => logger.warn('Failed to publish user.updated event', { error: err.message }));
    }

    if (bus) {
      bus
        .publish(
          TOPICS.AUDIT_LOG,
          withAuditClient(
            {
              tenantId: effectiveTenantId,
              entityType: 'user',
              entityId: id,
              action: 'user_reactivated',
              userId: req.user.id,
              oldValues: { isActive: false },
              newValues: { isActive: true },
              metadata: {},
            },
            req,
          ),
        )
        .catch(() => {});
    }

    logger.info('User reactivated by admin', { targetUserId: id, adminId: req.user.id });
    res.json({ message: 'User reactivated.' });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /auth/users/:id
 * Soft-delete: anonymize all PII and mark inactive. Admin cannot delete themselves
 * or the last active admin of the tenant.
 */
export async function deleteUser(req, res, next) {
  try {
    const scopeWhere = await resolveUserScopeWhere(req);
    const adminId = req.user?.id;
    const { id } = req.params;

    if (id === adminId) throw new ValidationError('You cannot delete your own account');

    const user = await prisma.user.findFirst({ where: { id, ...scopeWhere } });
    if (!user) throw new NotFoundError('User not found');

    const effectiveTenantId = user.tenantId || req.user?.tenantId || null;
    if (effectiveTenantId && (await isLastTenantAdmin(id, effectiveTenantId))) {
      throw new ValidationError('Cannot delete the last active tenant administrator of this tenant');
    }

    await prisma.user.update({
      where: { id },
      data: {
        email: `deleted-${id}@deleted.invalid`,
        username: `deleted-${id}`,
        firstName: 'Deleted',
        lastName: 'User',
        phone: null,
        nationalId: null,
        isActive: false,
      },
    });
    await enqueueIdentitySnapshot(id, 'deleted');

    const bus = getEventBus();
    if (bus) {
      bus.publish(TOPICS.USER_UPDATED, { userId: id, tenantId: effectiveTenantId, action: 'deleted' })
        .catch(err => logger.warn('Failed to publish user.updated event', { error: err.message }));
    }

    if (bus) {
      bus
        .publish(
          TOPICS.AUDIT_LOG,
          withAuditClient(
            {
              tenantId: effectiveTenantId,
              entityType: 'user',
              entityId: id,
              action: 'user_deleted',
              userId: adminId,
              oldValues: {
                emailDomain: user.email?.includes('@') ? user.email.split('@')[1] : null,
                isActive: user.isActive,
              },
              newValues: { anonymized: true, isActive: false },
              metadata: {},
            },
            req,
          ),
        )
        .catch(() => {});
    }

    logger.info('User soft-deleted by admin', { targetUserId: id, adminId });
    res.json({ message: 'User deleted.' });
  } catch (error) {
    next(error);
  }
}
