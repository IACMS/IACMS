import { describe, it, expect, vi, beforeEach } from 'vitest';

process.env.INTERNAL_SERVICE_TOKEN = 'test-internal-token-secret-value';

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    role: { findMany: vi.fn() },
    tenant: { findUnique: vi.fn() },
  },
}));

vi.mock('../../src/config/database.js', () => ({ default: mockPrisma }));

import { resolvePlatformActor } from '../../src/utils/platformAuth.js';
import { ValidationError, ForbiddenError } from '../../src/iamErrors.js';

describe('Item D: platformAuth.js security and header trusting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('1. prefers req.user over headers when req.user is present', async () => {
    mockPrisma.role.findMany.mockResolvedValue([{ name: 'system_admin', slug: 'system-admin' }]);

    const req = {
      headers: {
        'x-user-id': 'header-forged-id',
        'x-tenant-id': 'header-forged-tenant',
        'x-user-roles': 'role-sysadmin-id',
        'x-internal-service-token': process.env.INTERNAL_SERVICE_TOKEN,
      },
      user: {
        id: 'user-real-id',
        tenantId: 'tenant-real-id',
        roles: ['role-sysadmin-id'],
      },
    };

    const actor = await resolvePlatformActor(req);
    expect(actor.actorUserId).toBe('user-real-id');
    expect(actor.actorTenantId).toBe('tenant-real-id');
  });

  it('2. ignores headers without valid internal token (throws ValidationError when req.user missing)', async () => {
    const req = {
      headers: {
        'x-user-id': 'forged-user-id',
        'x-tenant-id': 'forged-tenant-id',
        'x-user-roles': 'system_admin',
        // No x-internal-token
      },
      user: null,
    };

    await expect(resolvePlatformActor(req)).rejects.toThrow(ValidationError);
  });

  it('3. ignores forged x-user-roles header without valid internal token (throws ForbiddenError for normal user)', async () => {
    mockPrisma.role.findMany.mockResolvedValue([{ name: 'standard_user', slug: 'standard-user' }]);

    const req = {
      headers: {
        'x-user-roles': 'forged-system-admin-role-id',
        // No x-internal-token
      },
      user: {
        id: 'normal-user-id',
        tenantId: 'tenant-normal-id',
        roles: ['normal-user-role-id'],
      },
    };

    await expect(resolvePlatformActor(req)).rejects.toThrow(ForbiddenError);
    // Role query should only include user's real roles from JWT, not forged header
    if (mockPrisma.role.findMany.mock.calls.length > 0) {
      const queriedRoleIds = mockPrisma.role.findMany.mock.calls[0][0].where.id.in;
      expect(queriedRoleIds).not.toContain('forged-system-admin-role-id');
      expect(queriedRoleIds).toContain('normal-user-role-id');
    }
  });

  it('4. honors headers when valid internal token is provided', async () => {
    mockPrisma.role.findMany.mockResolvedValue([{ name: 'system_admin', slug: 'system-admin' }]);

    const req = {
      headers: {
        'x-user-id': 'gateway-forwarded-user-id',
        'x-tenant-id': 'gateway-forwarded-tenant-id',
        'x-user-roles': 'role-sysadmin-id',
        'x-internal-service-token': process.env.INTERNAL_SERVICE_TOKEN,
      },
      user: null,
    };

    const actor = await resolvePlatformActor(req);
    expect(actor.actorUserId).toBe('gateway-forwarded-user-id');
    expect(actor.actorTenantId).toBe('gateway-forwarded-tenant-id');
  });
});
