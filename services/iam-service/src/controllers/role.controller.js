import prisma from '../config/database.js';
import { NotFoundError, ValidationError, ForbiddenError } from '#iam/iamErrors.js';
import { roleSlug, RESERVED_ADMIN_SLUGS, isReservedAdminRole } from '../utils/role-slug.js';
import { isPlatformAdminRequest, hasValidInternalToken } from '../utils/internalToken.js';

async function getRoleCallerContext(req) {
  if (req.iamAdminScope) {
    if (req.iamAdminScope.type === 'platform') {
      return { isPlatformAdmin: true, tenantIds: null, tenantId: null };
    }
    const orgIds = Array.isArray(req.iamAdminScope.organizationIds) ? req.iamAdminScope.organizationIds : [];
    let tenantIds = [];
    if (orgIds.length > 0) {
      const orgs = await prisma.iamOrganization.findMany({
        where: { id: { in: orgIds } },
        select: { externalId: true },
      });
      tenantIds = orgs.map((o) => o.externalId).filter(Boolean);
    }
    if (req.iamAdminScope.tenantId && !tenantIds.includes(req.iamAdminScope.tenantId)) {
      tenantIds.push(req.iamAdminScope.tenantId);
    }
    return { isPlatformAdmin: false, tenantIds, tenantId: tenantIds[0] || null };
  }
  const isPlatformAdmin = isPlatformAdminRequest(req);
  const rawTenantId = req.user?.tenantId || (hasValidInternalToken(req) ? req.headers['x-tenant-id'] : null);
  return { isPlatformAdmin, tenantIds: rawTenantId ? [rawTenantId] : [], tenantId: rawTenantId };
}

export async function getRoles(req, res, next) {
  try {
    const { isPlatformAdmin, tenantIds } = await getRoleCallerContext(req);
    
    let where = {};
    if (isPlatformAdmin) {
      const { tenantId } = req.query;
      if (tenantId && String(tenantId).length > 0) {
        where = { OR: [{ tenantId: null }, { tenantId: String(tenantId) }] };
      }
    } else {
      // Non-platform admin: getRoles must NEVER list other tenants' roles to a tenant admin.
      // Ignore query tenantId and strictly scope to caller's tenant + global non-platform roles.
      const tenantClause = tenantIds?.length === 1 ? { tenantId: tenantIds[0] } : { tenantId: { in: tenantIds } };
      where = { 
        OR: tenantIds?.length ? [{ tenantId: null }, tenantClause] : [{ tenantId: null }],
        rolePermissions: {
          none: {
            permission: {
              resource: 'platform',
            },
          },
        },
      };
    }
    const roles = await prisma.role.findMany({
      where,
      include: {
        rolePermissions: {
          include: { permission: true },
        },
      },
    });
    res.json({ roles });
  } catch (error) {
    next(error);
  }
}

export async function getRole(req, res, next) {
  try {
    const role = await prisma.role.findUnique({
      where: { id: req.params.id },
      include: {
        rolePermissions: {
          include: { permission: true },
        },
      },
    });
    if (!role) throw new NotFoundError('Role');

    const { isPlatformAdmin, tenantIds } = await getRoleCallerContext(req);

    if (!isPlatformAdmin && role.tenantId && (!tenantIds || !tenantIds.includes(role.tenantId))) {
      throw new NotFoundError('Role');
    }

    res.json({ role });
  } catch (error) {
    next(error);
  }
}

export async function createRole(req, res, next) {
  try {
    const { name, slug: requestedSlug, description, tenantId, isSystemRole, permissionIds } = req.body;
    if (!name || typeof name !== 'string') {
      throw new ValidationError('Role name is required');
    }

    const { isPlatformAdmin, tenantId: callerTenantId } = await getRoleCallerContext(req);
    
    const slug = requestedSlug === undefined ? roleSlug(name) : String(requestedSlug).trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      throw new ValidationError('slug must be lowercase letters, numbers, and single hyphens');
    }
    if ((RESERVED_ADMIN_SLUGS.has(slug) || isReservedAdminRole({ name, slug })) && !isPlatformAdmin) {
      throw new ForbiddenError('Reserved administrator role slugs cannot be created');
    }
    if (await prisma.role.findUnique({ where: { slug }, select: { id: true } })) {
      throw new ValidationError('A role with this slug already exists');
    }

    if (!isPlatformAdmin && (!callerTenantId || tenantId === null)) {
      throw new ForbiddenError('Tenant context is required to create a role; no role may be created with tenantId null by a non-platform admin');
    }

    const roleData = {
      name,
      slug,
      description: description || null,
      tenantId: isPlatformAdmin ? (tenantId || null) : callerTenantId,
      isSystemRole: isPlatformAdmin ? Boolean(isSystemRole) : false,
    };

    if (!isPlatformAdmin && !roleData.tenantId) {
      throw new ForbiddenError('Tenant context is required to create a role; no role may be created with tenantId null by a non-platform admin');
    }

    if (Array.isArray(permissionIds) && permissionIds.length > 0) {
      if (!isPlatformAdmin) {
        // Ensure regular users cannot grant platform permissions
        const perms = await prisma.permission.findMany({ where: { id: { in: permissionIds } } });
        if (perms.some((p) => p.resource === 'platform' || RESERVED_ADMIN_SLUGS.has(p.slug))) {
          throw new ForbiddenError('Only platform administrators can create roles with platform permissions');
        }
      }

      roleData.rolePermissions = {
        create: permissionIds.map((permissionId) => ({ permissionId })),
      };
    }

    const role = await prisma.role.create({
      data: roleData,
      include: {
        rolePermissions: {
          include: { permission: true },
        },
      },
    });
    res.status(201).json({ role });
  } catch (error) {
    next(error);
  }
}

export async function updateRole(req, res, next) {
  try {
    const roleId = req.params.id;
    const { name, slug: requestedSlug, description, permissionIds } = req.body;

    const existingRole = await prisma.role.findUnique({ 
      where: { id: roleId },
      include: { rolePermissions: { include: { permission: true } } } 
    });
    if (!existingRole) throw new NotFoundError('Role');

    const { isPlatformAdmin, tenantIds } = await getRoleCallerContext(req);

    if (!isPlatformAdmin && existingRole.tenantId && (!tenantIds || !tenantIds.includes(existingRole.tenantId))) {
      throw new NotFoundError('Role');
    }

    const slug = requestedSlug === undefined ? undefined : String(requestedSlug).trim();
    if (existingRole && isReservedAdminRole(existingRole) && !isPlatformAdmin) {
      throw new ForbiddenError('Reserved administrator role slugs cannot be updated');
    }

    if (slug !== undefined) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        throw new ValidationError('slug must be lowercase letters, numbers, and single hyphens');
      }
      if ((RESERVED_ADMIN_SLUGS.has(slug) || isReservedAdminRole({ name, slug })) && !isPlatformAdmin) {
        throw new ForbiddenError('Reserved administrator role slugs cannot be updated');
      }
      const duplicate = await prisma.role.findUnique({ where: { slug }, select: { id: true } });
      if (duplicate && duplicate.id !== roleId) throw new ValidationError('A role with this slug already exists');
    }

    const hasPlatformPerms = existingRole.rolePermissions.some((rp) => rp.permission.resource === 'platform');
    
    if (hasPlatformPerms && !isPlatformAdmin) {
      throw new Error('Only platform administrators can edit platform admin roles.');
    }

    if (Array.isArray(permissionIds)) {
      if (!isPlatformAdmin) {
        const perms = await prisma.permission.findMany({ where: { id: { in: permissionIds } } });
        if (perms.some((p) => p.resource === 'platform')) {
          throw new Error('Only platform administrators can assign platform permissions.');
        }
      }

      const txOps = [
        prisma.rolePermission.deleteMany({
          where: { roleId },
        }),
      ];

      if (permissionIds.length > 0) {
        txOps.push(
          prisma.rolePermission.createMany({
            data: permissionIds.map((permissionId) => ({
              roleId,
              permissionId,
            })),
          }),
        );
      }

      await prisma.$transaction(txOps);
    }

    const role = await prisma.role.update({
      where: { id: roleId },
      data: {
        ...(name ? { name } : {}),
        ...(slug !== undefined ? { slug } : {}),
        ...(description !== undefined ? { description } : {}),
      },
      include: {
        rolePermissions: {
          include: { permission: true },
        },
      },
    });

    res.json({ role });
  } catch (error) {
    next(error);
  }
}

export async function deleteRole(req, res, next) {
  try {
    const existingRole = await prisma.role.findUnique({ 
      where: { id: req.params.id },
      include: { rolePermissions: { include: { permission: true } } } 
    });
    if (!existingRole) throw new NotFoundError('Role');

    const { isPlatformAdmin, tenantIds } = await getRoleCallerContext(req);

    if (!isPlatformAdmin && existingRole.tenantId && (!tenantIds || !tenantIds.includes(existingRole.tenantId))) {
      throw new NotFoundError('Role');
    }

    const hasPlatformPerms = existingRole.rolePermissions.some((rp) => rp.permission.resource === 'platform');

    if (hasPlatformPerms && !isPlatformAdmin) {
      throw new Error('Only platform administrators can delete platform admin roles.');
    }

    await prisma.role.delete({ where: { id: req.params.id } });
    res.json({ message: 'Role deleted' });
  } catch (error) {
    next(error);
  }
}
