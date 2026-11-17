import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  ALL_SKIP_PATHS,
  PUBLIC_SKIP_PATHS,
  ADMIN_SKIP_PATHS,
  MOUNTED_ROUTE_PREFIXES,
} from '../../src/server.js';

describe('Item 1: Server and router authentication hardening', () => {
  const serverPath = path.resolve(process.cwd(), 'src/server.js');
  const roleRoutesPath = path.resolve(process.cwd(), 'src/routes/role.routes.js');
  const permRoutesPath = path.resolve(process.cwd(), 'src/routes/permission.routes.js');
  const userRoleRoutesPath = path.resolve(process.cwd(), 'src/routes/user-role.routes.js');
  const tenantRoutesPath = path.resolve(process.cwd(), 'src/routes/tenant.routes.js');

  it('removes allowOAuthBearer: true from server.js internal request guard', () => {
    const serverContent = fs.readFileSync(serverPath, 'utf8');
    expect(serverContent).not.toMatch(/allowOAuthBearer:\s*true/);
  });

  it('exports skip paths and mounts authenticateAdminRequest on admin routes without blanket /auth or /permissions', () => {
    // Blanket /auth and /permissions must NOT be present in ALL_SKIP_PATHS
    expect(ALL_SKIP_PATHS).not.toContain('/auth');
    expect(ALL_SKIP_PATHS).not.toContain('/permissions');

    // Specific public auth routes must be present
    expect(PUBLIC_SKIP_PATHS).toContain('/auth/login');
    expect(PUBLIC_SKIP_PATHS).toContain('/auth/refresh');
    expect(PUBLIC_SKIP_PATHS).toContain('/auth/forgot-password');
    expect(PUBLIC_SKIP_PATHS).toContain('/auth/reset-password');
    expect(PUBLIC_SKIP_PATHS).toContain('/auth/social');

    // Admin routes must be present in skipPaths for console direct OIDC access
    expect(ADMIN_SKIP_PATHS).toContain('/roles');
    expect(ADMIN_SKIP_PATHS).toContain('/user-roles');
    expect(ADMIN_SKIP_PATHS).toContain('/api-keys');
    expect(ADMIN_SKIP_PATHS).toContain('/auth/users');
    expect(ADMIN_SKIP_PATHS).toContain('/tenants');

    // Mounted route prefixes must include all core routers
    const prefixes = MOUNTED_ROUTE_PREFIXES.map((m) => m.prefix);
    expect(prefixes).toContain('/roles');
    expect(prefixes).toContain('/user-roles');
    expect(prefixes).toContain('/api-keys');
    expect(prefixes).toContain('/tenants');
    expect(prefixes).toContain('/auth');
  });

  it('requires authentication on role, permission, user-role, and tenant routes', () => {
    const roleContent = fs.readFileSync(roleRoutesPath, 'utf8');
    expect(roleContent).toMatch(/authenticateAdminRequest/);

    const permContent = fs.readFileSync(permRoutesPath, 'utf8');
    expect(permContent).toMatch(/authenticateToken|authenticateAdminRequest/);

    const userRoleContent = fs.readFileSync(userRoleRoutesPath, 'utf8');
    expect(userRoleContent).toMatch(/authenticateAdminRequest/);

    const tenantContent = fs.readFileSync(tenantRoutesPath, 'utf8');
    expect(tenantContent).toMatch(/router\.get\(\s*['"]\/['"],\s*authenticateAdminRequest/);
  });
});
