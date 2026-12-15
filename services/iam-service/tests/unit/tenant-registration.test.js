import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-jwt-secret-minimum-32-chars-long-security';
process.env.INTERNAL_SERVICE_TOKEN = 'test-internal-token-secret-value';

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    tenant: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
    },
    user: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    role: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
    userRole: {
      create: vi.fn(),
    },
    iamOrganization: {
      create: vi.fn(),
      findFirst: vi.fn(),
      upsert: vi.fn().mockResolvedValue({ id: 'org-1' }),
    },
    iamMembership: {
      create: vi.fn(),
      upsert: vi.fn().mockResolvedValue({ id: 'mem-1' }),
    },
    $transaction: vi.fn(async (cb) => cb(mockPrisma)),
  },
}));

vi.mock('../../src/config/database.js', () => ({ default: mockPrisma }));
vi.mock('../../src/identityEvents.js', () => ({
  startIdentityEventPublisher: vi.fn().mockReturnValue(vi.fn()),
  enqueueIdentitySnapshot: vi.fn().mockResolvedValue(),
}));

import app from '../../src/server.js';
import { _resetRateLimits } from '../../src/middleware/rateLimit.middleware.js';

describe('Item C: /tenants/register and /tenants/self-register security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    if (typeof _resetRateLimits === 'function') {
      _resetRateLimits();
    }
  });

  describe('POST /tenants/register', () => {
    it('(1) returns 401 when called with no token', async () => {
      const res = await request(app)
        .post('/tenants/register')
        .send({
          tenantName: 'Test Org',
          tenantCode: 'test-org',
          email: 'admin@test.example',
          firstName: 'Admin',
          lastName: 'User',
        });

      expect([401, 403]).toContain(res.status);
    });

    it('(2) returns 403 when called with normal user token (non-platform admin)', async () => {
      const normalUserToken = jwt.sign(
        { id: 'normal-user-1', roles: ['user'], type: 'access' },
        process.env.JWT_SECRET,
        { expiresIn: '1h' },
      );

      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'normal-user-1',
        isActive: true,
        mustChangePassword: false,
        tenant: { id: 't-1', code: 'T1', isActive: true },
        userRoles: [{ role: { id: 'r-user', name: 'user', slug: 'user', isActive: true } }],
      });
      mockPrisma.role.findMany.mockResolvedValue([{ name: 'user' }]);

      const res = await request(app)
        .post('/tenants/register')
        .set('Authorization', `Bearer ${normalUserToken}`)
        .send({
          tenantName: 'Test Org',
          tenantCode: 'test-org',
          email: 'admin@test.example',
          firstName: 'Admin',
          lastName: 'User',
        });

      expect(res.status).toBe(403);
    });

    it('(3) returns 401 or 403 when called with forged headers and no token', async () => {
      const res = await request(app)
        .post('/tenants/register')
        .set('x-user-id', 'attacker-admin')
        .set('x-user-roles', 'system_admin')
        .set('x-tenant-id', 'ADMIN')
        .send({
          tenantName: 'Forged Org',
          tenantCode: 'forged-org',
          email: 'forged@test.example',
          firstName: 'Forged',
          lastName: 'Admin',
        });

      expect([401, 403]).toContain(res.status);
    });

    it('(4) returns 403 when called with normal user token and forged platform admin headers', async () => {
      const normalUserToken = jwt.sign(
        { id: 'normal-user-2', roles: ['user'], type: 'access' },
        process.env.JWT_SECRET,
        { expiresIn: '1h' },
      );

      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'normal-user-2',
        isActive: true,
        mustChangePassword: false,
        tenant: { id: 't-2', code: 'T2', isActive: true },
        userRoles: [{ role: { id: 'r-user', name: 'user', slug: 'user', isActive: true } }],
      });
      mockPrisma.role.findMany.mockResolvedValue([{ name: 'user' }]);

      const res = await request(app)
        .post('/tenants/register')
        .set('Authorization', `Bearer ${normalUserToken}`)
        .set('x-user-id', 'attacker-admin')
        .set('x-user-roles', 'system_admin')
        .send({
          tenantName: 'Forged Org',
          tenantCode: 'forged-org',
          email: 'forged@test.example',
          firstName: 'Forged',
          lastName: 'Admin',
        });

      expect(res.status).toBe(403);
    });
  });

  describe('POST /tenants/self-register rate limiting', () => {
    it('enforces rate limiting on /tenants/self-register (returns 429 when threshold exceeded)', async () => {
      mockPrisma.tenant.findUnique.mockResolvedValue(null);
      mockPrisma.role.findFirst.mockResolvedValue({
        id: 'role-tenant-admin',
        name: 'tenant_admin',
        slug: 'tenant-admin',
        _count: { rolePermissions: 5 },
      });
      mockPrisma.tenant.create.mockResolvedValue({
        id: 'tenant-123',
        name: 'Self Org',
        code: 'self-org',
        isActive: false,
      });
      mockPrisma.user.create.mockResolvedValue({
        id: 'user-123',
        email: 'self@org.example',
        isActive: false,
        isEmailVerified: false,
      });

      const payload = {
        tenantName: 'Self Registered Org',
        tenantCode: 'self-reg-org',
        email: 'admin@selfreg.example',
        firstName: 'Self',
        lastName: 'Admin',
      };

      // Hit self-register repeatedly up to limit (5)
      for (let i = 0; i < 5; i++) {
        await request(app).post('/tenants/self-register').send(payload);
      }

      // The 6th attempt should be blocked by rate limiting with 429
      const blockedRes = await request(app).post('/tenants/self-register').send(payload);
      expect(blockedRes.status).toBe(429);
      expect(blockedRes.body.error).toBe('TOO_MANY_REQUESTS');
    });

    it('creates inactive tenant (pending approval) and inactive user', async () => {
      mockPrisma.tenant.findUnique.mockResolvedValue(null);
      mockPrisma.role.findFirst.mockResolvedValue({
        id: 'role-tenant-admin',
        name: 'tenant_admin',
        slug: 'tenant-admin',
        _count: { rolePermissions: 5 },
      });
      mockPrisma.tenant.create.mockImplementation(({ data }) => Promise.resolve({ id: 'tenant-new', ...data }));
      mockPrisma.user.create.mockImplementation(({ data }) => Promise.resolve({ id: 'user-new', ...data }));

      const res = await request(app)
        .post('/tenants/self-register')
        .set('x-forwarded-for', '10.0.0.1')
        .send({
          tenantName: 'Pending Agency',
          tenantCode: 'pending-agency',
          email: 'admin@pending.example',
          firstName: 'Pending',
          lastName: 'Admin',
        });

      expect(res.status).toBe(201);
      expect(res.body.tenant.name).toBe('Pending Agency');

      // Verify created tenant properties
      const createdTenantCall = mockPrisma.tenant.create.mock.calls[0][0];
      expect(createdTenantCall.data.isActive).toBe(false);
      expect(createdTenantCall.data.config).toEqual({ registrationStatus: 'PENDING_APPROVAL' });

      // Verify created user properties
      const createdUserCall = mockPrisma.user.create.mock.calls[0][0];
      expect(createdUserCall.data.isActive).toBe(false);
      expect(createdUserCall.data.isEmailVerified).toBe(false);
    });
  });
});
