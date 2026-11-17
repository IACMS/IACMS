import { describe, it, expect, beforeEach, vi } from 'vitest';

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    role: { findMany: vi.fn(), findUnique: vi.fn() },
    apiKey: { findMany: vi.fn(), findUnique: vi.fn() },
    tenant: { findMany: vi.fn(), findUnique: vi.fn() },
    iamOrganization: { findMany: vi.fn(), findUnique: vi.fn() },
    iamMembership: { findFirst: vi.fn() },
    user: { findUnique: vi.fn() },
    userRole: { findMany: vi.fn() },
  },
}));

vi.mock('../../src/config/database.js', () => ({ default: mockPrisma }));

import { getRoles, createRole } from '../../src/controllers/role.controller.js';
import { listApiKeys } from '../../src/controllers/api-keys.controller.js';
import { listTenants, getTenant } from '../../src/controllers/tenant.controller.js';
import { getUserRoles } from '../../src/controllers/user-role.controller.js';
import { ForbiddenError } from '../../src/iamErrors.js';

describe('Step 2c.2: Native organization scoping (no externalId, no legacy tenantId)', () => {
  const nativeOrgId = '11111111-2222-4333-8444-555555555555';
  let req;
  let res;
  let next;

  beforeEach(() => {
    vi.clearAllMocks();
    req = {
      iamAdminAuthorized: true,
      iamAdminScope: {
        type: 'organization',
        organizationIds: [nativeOrgId],
        tenantId: null, // Native org: no externalId / no tenantId
      },
      user: { id: 'admin-user-id' },
      query: {},
      params: {},
      body: {},
      headers: {},
    };
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    next = vi.fn();

    // Native org in DB has no externalId
    mockPrisma.iamOrganization.findMany.mockResolvedValue([
      { id: nativeOrgId, externalId: null },
    ]);
  });

  it('1. GET /roles returns scoped global roles (never 500)', async () => {
    mockPrisma.role.findMany.mockResolvedValueOnce([
      { id: 'r1', name: 'Standard User', tenantId: null },
    ]);

    await getRoles(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      roles: expect.any(Array),
    }));
  });

  it('2. GET /api-keys returns empty array for native org (never 500 or error)', async () => {
    await listApiKeys(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ apiKeys: [] });
  });

  it('3. GET /tenants returns empty array for native org (never 500)', async () => {
    mockPrisma.tenant.findMany.mockResolvedValueOnce([]);

    await listTenants(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ tenants: [] });
  });

  it('4. GET /user-roles/:userId returns user roles when target user is in native org (never 500)', async () => {
    req.params.userId = 'target-user-1';
    // User is an active member of the native organization
    mockPrisma.iamMembership.findFirst.mockResolvedValueOnce({
      id: 'membership-1',
      subjectId: 'target-user-1',
      organizationId: nativeOrgId,
      status: 'active',
    });
    mockPrisma.userRole.findMany.mockResolvedValueOnce([
      { id: 'ur1', userId: 'target-user-1', role: { id: 'r1', name: 'Member', rolePermissions: [] } },
    ]);

    await getUserRoles(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      userRoles: expect.any(Array),
    }));
  });

  it('5. POST /roles rejects client admins of organizations without legacy tenant with 403', async () => {
    req.body = { name: 'Attempted Native Role', permissionIds: [] };

    await createRole(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.any(ForbiddenError));
    const err = next.mock.calls[0][0];
    expect(err.statusCode).toBe(403);
    expect(err.message).toMatch(/tenant context is required.*no role may be created with tenantid null/i);
  });
});
