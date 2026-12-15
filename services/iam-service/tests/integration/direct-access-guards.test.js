import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';

// Configure environment
process.env.NODE_ENV = 'test';
process.env.INTERNAL_SERVICE_TOKEN = 'test-internal-token-for-direct-access-guard';
process.env.JWT_SECRET = 'test-jwt-secret-minimum-32-chars-long-security';

// Mock database to avoid needing active postgres for routing guard assertions
vi.mock('../../src/config/database.js', () => ({
  default: {
    user: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    role: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    permission: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
    tenant: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn().mockResolvedValue(null) },
    apiKey: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

vi.mock('../../src/identityEvents.js', () => ({
  startIdentityEventPublisher: vi.fn().mockReturnValue(vi.fn()),
  enqueueIdentitySnapshot: vi.fn(),
}));

import app from '../../src/server.js';

describe('Item 4: Supertest tests against full IAM app with no gateway', () => {
  const targetEndpoints = [
    '/roles',
    '/permissions',
    '/auth/users',
    '/api-keys',
    '/tenants',
  ];

  for (const endpoint of targetEndpoints) {
    describe(`Endpoint: GET ${endpoint}`, () => {
      it('(a) returns 401 or 403 when called with no headers', async () => {
        const res = await request(app).get(endpoint);
        expect([401, 403]).toContain(res.status);
      });

      it('(b) returns 401 or 403 when called with forged x-user-* headers', async () => {
        const res = await request(app)
          .get(endpoint)
          .set('x-user-id', 'attacker-user-id')
          .set('x-user-roles', 'system_admin')
          .set('x-tenant-id', 'ADMIN')
          .set('x-user-permissions', 'platform:manage_tenants,iam:admin');

        expect([401, 403]).toContain(res.status);
      });

      it('(c) returns 401 or 403 when called with "Bearer x"', async () => {
        const res = await request(app)
          .get(endpoint)
          .set('Authorization', 'Bearer invalid-junk-token');

        expect([401, 403]).toContain(res.status);
      });
    });
  }

  describe('Step 2c.4: Probing every protected route in /roles, /user-roles, /api-keys, /auth/users, /tenants without a token', () => {
    const protectedRoutes = [
      // /roles
      { method: 'get', path: '/roles' },
      { method: 'get', path: '/roles/00000000-0000-0000-0000-000000000001' },
      { method: 'post', path: '/roles' },
      { method: 'put', path: '/roles/00000000-0000-0000-0000-000000000001' },
      { method: 'delete', path: '/roles/00000000-0000-0000-0000-000000000001' },

      // /user-roles
      { method: 'post', path: '/user-roles/assign' },
      { method: 'post', path: '/user-roles/revoke' },
      { method: 'get', path: '/user-roles/user/00000000-0000-0000-0000-000000000001' },
      { method: 'post', path: '/user-roles/check' },

      // /api-keys
      { method: 'post', path: '/api-keys/validate' },
      { method: 'post', path: '/api-keys/internal/resolve-owner' },
      { method: 'get', path: '/api-keys/scopes' },
      { method: 'get', path: '/api-keys' },
      { method: 'post', path: '/api-keys' },
      { method: 'get', path: '/api-keys/00000000-0000-0000-0000-000000000001' },
      { method: 'post', path: '/api-keys/00000000-0000-0000-0000-000000000001/rotate' },
      { method: 'post', path: '/api-keys/00000000-0000-0000-0000-000000000001/revoke' },
      { method: 'delete', path: '/api-keys/00000000-0000-0000-0000-000000000001' },

      // /auth/users
      { method: 'post', path: '/auth/users/create' },
      { method: 'get', path: '/auth/users' },
      { method: 'get', path: '/auth/users/00000000-0000-0000-0000-000000000001' },
      { method: 'patch', path: '/auth/users/00000000-0000-0000-0000-000000000001' },
      { method: 'patch', path: '/auth/users/00000000-0000-0000-0000-000000000001/role' },
      { method: 'patch', path: '/auth/users/00000000-0000-0000-0000-000000000001/deactivate' },
      { method: 'patch', path: '/auth/users/00000000-0000-0000-0000-000000000001/reactivate' },
      { method: 'delete', path: '/auth/users/00000000-0000-0000-0000-000000000001' },

      // /tenants
      { method: 'get', path: '/tenants' },
      { method: 'get', path: '/tenants/00000000-0000-0000-0000-000000000001' },
      { method: 'post', path: '/tenants/register' },
      { method: 'patch', path: '/tenants/00000000-0000-0000-0000-000000000001/config' },
      { method: 'post', path: '/tenants/00000000-0000-0000-0000-000000000001/logo' },
    ];

    for (const { method, path } of protectedRoutes) {
      it(`blocks ${method.toUpperCase()} ${path} without token (returns 401 or 403)`, async () => {
        const res = await request(app)[method](path);
        expect([401, 403]).toContain(res.status);
      });
    }
  });
});
