import { describe, it, expect, vi } from 'vitest';
import { authenticateToken } from '../../../src/api/middleware/auth.middleware.js';
import { requireScope } from '../../../src/api/middleware/scope.middleware.js';

describe('route guards after server-level IAM authentication', () => {
  it('authenticateToken fails closed without a verified caller', () => {
    const next = vi.fn();
    authenticateToken({ headers: { 'x-user-id': 'spoofed', 'x-tenant-id': 't' } }, {}, next);
    expect(next.mock.calls[0][0].statusCode).toBe(401);
    const ok = vi.fn();
    authenticateToken({ user: { id: 'u', tenantId: 't' } }, {}, ok);
    expect(ok).toHaveBeenCalledWith();
  });

  it('requireScope needs the IAM permission; scopes and role names do not count', () => {
    const check = (user) => { const next = vi.fn(); requireScope('file.upload')({ user }, {}, next); return next.mock.calls[0][0]; };
    expect(check({ permissions: ['file:upload'] })).toBeUndefined();
    expect(check({ permissions: ['file:admin'] })).toBeUndefined();
    expect(check({ permissions: ['file:read'] })?.statusCode).toBe(403);
    expect(check({ permissions: [], scopes: ['files:upload', '*'] })?.statusCode).toBe(403);
    expect(check({ permissions: [], roles: ['system_admin', 'case_manager'] })?.statusCode).toBe(403);
  });
});
