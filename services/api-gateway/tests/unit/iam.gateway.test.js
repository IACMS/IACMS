import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../src/config/database.js', () => ({
  default: {
    identityProjection: { findUnique: vi.fn() },
    tenant: { findUnique: vi.fn() },
  },
}));

import prisma from '../../src/config/database.js';
import { createRoutePermissionMiddleware, getRequiredPermission } from '../../src/middleware/routePermissions.js';
import { createMeRouter } from '../../src/routes/me.routes.js';

function appWith(user, ...handlers) {
  const app = express();
  app.use((req, _res, next) => { req.user = user; next(); });
  app.use('/api/v1', ...handlers);
  app.use((req, res) => res.status(200).json({ reached: req.path }));
  return app;
}

const person = (permissions) => ({ id: 'u1', tenantId: 't1', roles: ['case_manager'], permissions, scopes: [], isMachine: false, clientId: 'web', departmentId: 'd1' });

describe('route permissions (token permissions)', () => {
  it('knows the permission of mapped routes', () => {
    expect(getRequiredPermission('POST', '/webhooks')).toBe('webhooks:manage');
    expect(getRequiredPermission('GET', '/nope/unmapped')).toBeNull();
  });

  it('lets a caller through with the permission and refuses without it', async () => {
    const route = Object.entries((await import('../../src/middleware/routePermissions.js')).ROUTE_PERMISSIONS)
      .find(([k, v]) => k.startsWith('GET:') && typeof v === 'string' && !k.includes(':', 4));
    const [key, permission] = route;
    const path = key.slice(4);
    expect((await request(appWith(person([permission]), createRoutePermissionMiddleware())).get(`/api/v1${path}`)).status).toBe(200);
    const denied = await request(appWith(person(['audit:read']), createRoutePermissionMiddleware())).get(`/api/v1${path}`);
    if (permission !== 'audit:read') {
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('leaves unmapped routes to the service behind them', async () => {
    expect((await request(appWith(person([]), createRoutePermissionMiddleware())).get('/api/v1/notifications/mine')).status).toBe(200);
  });
});

describe('GET /api/v1/me', () => {
  beforeEach(() => vi.clearAllMocks());

  it('combines the token with the directory and the agency', async () => {
    prisma.identityProjection.findUnique.mockResolvedValue({ email: 'a@agency.gov', username: 'a', firstName: 'Ana', lastName: 'B', phone: null, isActive: true });
    prisma.tenant.findUnique.mockResolvedValue({ id: 't1', name: 'Agency', code: 'AG', description: null, config: {}, isActive: true });
    const res = await request(appWith(person(['cases:read']), express.Router().use('/me', createMeRouter({ issuer: 'http://iam' })))).get('/api/v1/me');
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: 'u1', tenantId: 't1', departmentId: 'd1', email: 'a@agency.gov', firstName: 'Ana', roles: ['case_manager'], permissions: ['cases:read'], tenant: { code: 'AG' } });
    expect(res.body.permissions).toEqual(['cases:read']);
    expect(res.body.accountUrl).toBe('http://iam/account');
    expect(prisma.identityProjection.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { subjectId_tenantId: { subjectId: 'u1', tenantId: 't1' } } }));
  });

  it('works for someone not in the directory yet', async () => {
    prisma.identityProjection.findUnique.mockResolvedValue(null);
    prisma.tenant.findUnique.mockResolvedValue(null);
    const res = await request(appWith(person([]), express.Router().use('/me', createMeRouter({ issuer: 'http://iam' })))).get('/api/v1/me');
    expect(res.body.user).toMatchObject({ id: 'u1', email: null, tenant: null });
  });
});
