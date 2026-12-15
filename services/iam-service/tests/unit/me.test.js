import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-minimum-32-chars-long-security';
process.env.INTERNAL_SERVICE_TOKEN = 'test-internal-token-secret-value';

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    user: { findFirst: vi.fn() },
    role: { findMany: vi.fn() },
    iamMembership: { findMany: vi.fn() },
    iamOrganization: { findMany: vi.fn() },
  },
}));

vi.mock('../../src/config/database.js', () => ({ default: mockPrisma }));
vi.mock('../../src/identityEvents.js', () => ({
  startIdentityEventPublisher: vi.fn().mockReturnValue(vi.fn()),
  enqueueIdentitySnapshot: vi.fn().mockResolvedValue(),
}));

import app from '../../src/server.js';

describe('GET /iam/me (admin context endpoint)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('1. returns 401 when called with no token', async () => {
    const res = await request(app).get('/iam/me');
    expect(res.status).toBe(401);
  });

  it('2. returns 401 when called with forged headers and no token', async () => {
    const res = await request(app)
      .get('/iam/me')
      .set('x-user-id', 'attacker')
      .set('x-user-roles', 'system_admin');
    expect(res.status).toBe(401);
  });

  it('3. returns platform scope and full actions for platform admin', async () => {
    const token = jwt.sign(
      { id: 'platform-admin-id', roles: ['role-platform-admin'], tenantId: 't-admin', type: 'access' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' },
    );

    mockPrisma.user.findFirst.mockResolvedValue({
      id: 'platform-admin-id',
      email: 'platform.admin@example.gov',
      username: 'platform.admin',
      firstName: 'Platform',
      lastName: 'Admin',
      isActive: true,
      mustChangePassword: false,
      tenant: { id: 't-admin', code: 'ADMIN', isActive: true },
      userRoles: [
        {
          role: { id: 'role-platform-admin', name: 'system_admin', slug: 'system-admin', isActive: true },
        },
      ],
    });

    const res = await request(app)
      .get('/iam/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('platform.admin@example.gov');
    expect(res.body.scope.type).toBe('platform');
    expect(res.body.allowedActions).toContain('*');
    expect(res.body.allowedActions).toContain('manage:all');
  });

  it('4. returns organization scope and scoped actions for client admin', async () => {
    const token = jwt.sign(
      { id: 'client-admin-id', roles: ['role-tenant-admin'], tenantId: 't-dcs', type: 'access' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' },
    );

    mockPrisma.user.findFirst.mockResolvedValue({
      id: 'client-admin-id',
      email: 'client.admin@example.gov',
      username: 'client.admin',
      firstName: 'Client',
      lastName: 'Admin',
      isActive: true,
      mustChangePassword: false,
      tenant: { id: 't-dcs', code: 'DCS-01', isActive: true },
      userRoles: [
        {
          role: { id: 'role-tenant-admin', name: 'tenant_admin', slug: 'tenant-admin', isActive: true },
        },
      ],
    });

    mockPrisma.iamMembership.findMany.mockResolvedValue([
      { organizationId: 'org-dcs-uuid' },
    ]);
    mockPrisma.iamOrganization.findMany.mockResolvedValue([
      { id: 'org-dcs-uuid' },
    ]);

    const res = await request(app)
      .get('/iam/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('client.admin@example.gov');
    expect(res.body.scope.type).toBe('organization');
    expect(res.body.scope.organizationIds).toContain('org-dcs-uuid');
    expect(res.body.allowedActions).toContain('manage:clients');
    expect(res.body.allowedActions).toContain('read:providers');
    expect(res.body.allowedActions).not.toContain('*');
  });
});
