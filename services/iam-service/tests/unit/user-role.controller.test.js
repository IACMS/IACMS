import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config/database.js', () => {
  return {
    default: {
      role: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
      },
      user: {
        findUnique: vi.fn(),
      },
      userRole: {
        create: vi.fn(),
        deleteMany: vi.fn(),
        findMany: vi.fn(),
      },
      rolePermission: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      iamOrganization: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      iamMembership: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    },
  };
});

vi.mock('../../src/iamUserRoles.js', () => ({
  loadUserRoleIdsForUser: vi.fn().mockResolvedValue([]),
}));

import prisma from '../../src/config/database.js';
import { assignRole, revokeRole, getUserRoles, checkPermission } from '../../src/controllers/user-role.controller.js';
import { ValidationError, NotFoundError, ForbiddenError } from '../../src/iamErrors.js';

describe('User Role Controller', () => {
  let req, res, next;

  beforeEach(() => {
    vi.clearAllMocks();
    req = {
      user: {
        id: 'u-1',
        tenantId: 't-1',
        roles: ['role-admin'],
      },
      headers: {
        'x-internal-service-token': 'iacms-internal-service-token-dev',
        'x-tenant-id': 't-1',
        'x-user-id': 'u-1',
        'x-user-roles': 'role-admin',
      },
      body: {},
      params: {},
    };
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    next = vi.fn();
  });

  describe('assignRole', () => {
    it('assigns a role successfully', async () => {
      req.body = { userId: 'u-2', roleId: 'role-1' };
      prisma.role.findMany.mockResolvedValue([{ id: 'role-admin', name: 'tenant_admin' }]);
      prisma.role.findUnique.mockResolvedValue({ id: 'role-1', name: 'user', tenantId: 't-1' });
      prisma.user.findUnique.mockResolvedValue({ id: 'u-2', tenantId: 't-1' });
      prisma.userRole.create.mockResolvedValue({ userId: 'u-2', roleId: 'role-1' });

      await assignRole(req, res, next);

      expect(prisma.userRole.create).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith({ userRole: expect.any(Object) });
    });

    it('throws ValidationError if missing parameters', async () => {
      await assignRole(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.any(ValidationError));
    });

    it('throws ForbiddenError if actor is not an admin', async () => {
      req.body = { userId: 'u-2', roleId: 'role-1' };
      prisma.role.findMany.mockResolvedValue([{ id: 'role-normal', name: 'user' }]);
      prisma.role.findUnique.mockResolvedValue({ id: 'role-1', name: 'user', tenantId: 't-1' });

      await assignRole(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError));
    });
  });

  describe('revokeRole', () => {
    it('revokes a role successfully', async () => {
      req.body = { userId: 'u-2', roleId: 'role-1' };
      prisma.role.findMany.mockResolvedValue([{ id: 'role-admin', name: 'tenant_admin' }]);
      prisma.role.findUnique.mockResolvedValue({ id: 'role-1', name: 'user', tenantId: 't-1' });
      prisma.user.findUnique.mockResolvedValue({ id: 'u-2', tenantId: 't-1' });

      await revokeRole(req, res, next);

      expect(prisma.userRole.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u-2', roleId: 'role-1' } });
      expect(res.json).toHaveBeenCalledWith({ message: 'Role revoked' });
    });
  });

  describe('getUserRoles', () => {
    it('allows tenant_admin to view user roles within their tenant', async () => {
      req.params.userId = 'u-target';
      prisma.role.findMany.mockResolvedValue([{ id: 'role-admin', name: 'tenant_admin' }]);
      prisma.userRole.findMany.mockResolvedValue([{ id: 'ur-1', userId: 'u-target', role: { id: 'r-1', name: 'analyst' } }]);

      await getUserRoles(req, res, next);

      expect(prisma.userRole.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { userId: 'u-target', user: { tenantId: 't-1' } },
      }));
      expect(res.json).toHaveBeenCalledWith({ userRoles: expect.any(Array) });
    });

    it('denies non-admin viewing another user roles', async () => {
      req.params.userId = 'u-other';
      req.headers['x-user-id'] = 'u-regular';
      prisma.role.findMany.mockResolvedValue([{ id: 'role-regular', name: 'case_worker' }]);

      await getUserRoles(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError));
    });
  });

  describe('checkPermission', () => {
    it('checks permissions accurately and returns hasPermission', async () => {
      req.body = { userId: 'u-2', resource: 'cases', action: 'read' };
      prisma.userRole.findMany.mockResolvedValue([
        {
          role: {
            isActive: true,
            rolePermissions: [
              { permission: { resource: 'cases', action: 'read' } },
            ],
          },
        },
      ]);

      await checkPermission(req, res, next);

      expect(res.json).toHaveBeenCalledWith({
        hasPermission: true,
        userId: 'u-2',
        permission: 'cases:read',
      });
    });

    it('returns hasPermission false if role does not grant permission', async () => {
      req.body = { userId: 'u-2', resource: 'cases', action: 'delete' };
      prisma.userRole.findMany.mockResolvedValue([
        {
          role: {
            isActive: true,
            rolePermissions: [
              { permission: { resource: 'cases', action: 'read' } },
            ],
          },
        },
      ]);

      await checkPermission(req, res, next);

      expect(res.json).toHaveBeenCalledWith({
        hasPermission: false,
        userId: 'u-2',
        permission: 'cases:delete',
      });
    });

    it('rejects forged x-user-roles header when internal token is missing and user is unprivileged', async () => {
      req.user = { id: 'u-unprivileged', tenantId: 't-1' };
      req.headers = {
        'x-user-roles': 'system_admin',
        'x-user-id': 'u-unprivileged',
        'x-tenant-id': 't-1',
      };
      req.body = { userId: 'u-target', roleId: 'role-1' };
      prisma.role.findMany.mockResolvedValue([]);

      await assignRole(req, res, next);

      expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError));
      expect(prisma.userRole.create).not.toHaveBeenCalled();
    });
  });
});
