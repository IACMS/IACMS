import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { generateKeyPair, SignJWT, exportJWK } from 'jose';

const SECRET = 'test-secret-at-least-32-chars-long-123456';
const ISSUER = 'http://localhost:3001';
const ADMIN_AUDIENCE = `${ISSUER}/admin-api`;
const ADMIN_ROLE_ID = '11111111-1111-4111-8111-111111111111';
const CASE_ROLE_ID = '22222222-2222-4222-8222-222222222222';
process.env.JWT_SECRET = SECRET;

vi.mock('../../src/config/redis.config.js', () => ({
  getRedisClient: vi.fn(() => null),
  closeRedisClient: vi.fn(),
}));
vi.mock('../../src/config/database.js', () => ({
  default: { user: { findFirst: vi.fn() }, role: { findMany: vi.fn() } },
}));

import prisma from '../../src/config/database.js';
import { authenticateToken, authenticateTokenOptional } from '../../src/middleware/auth.middleware.js';
import { resolvePlatformActor } from '../../src/utils/platformAuth.js';

const past = new Date(Date.now() - 60_000);
const future = new Date(Date.now() + 60_000);
const adminGrant = (grant = {}, role = {}) => ({
  expiresAt: null,
  ...grant,
  role: { id: ADMIN_ROLE_ID, name: 'System Admin', slug: 'system-admin', isActive: true, ...role },
});
const caseGrant = {
  expiresAt: null,
  role: { id: CASE_ROLE_ID, name: 'case_worker', slug: 'case-worker', isActive: true },
};

describe('authenticateToken admin authority', () => {
  let privateKey;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k', use: 'sig', alg: 'RS256' };
    process.env.OIDC_JWKS_JSON = JSON.stringify({ keys: [jwk] });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OIDC_ISSUER = ISSUER;
    delete process.env.IAM_ADMIN_AUDIENCE;
    delete process.env.INTERNAL_SERVICE_TOKEN;
    // Mirrors the id lookup in resolvePlatformActor, which ignores grant expiry.
    prisma.role.findMany.mockImplementation(async ({ where }) =>
      where.id.in.includes(ADMIN_ROLE_ID) ? [{ name: 'System Admin', slug: 'system-admin' }] : [],
    );
  });

  const sessionToken = (roles) =>
    jwt.sign({ id: 'u1', tenantId: 't1', roles, type: 'access' }, SECRET, { expiresIn: '1h' });

  const oidcToken = (claims, audience) =>
    new SignJWT({ tenant_id: 't1', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k' })
      .setSubject('u1').setIssuer(ISSUER).setAudience(audience).setExpirationTime('1h')
      .sign(privateKey);

  async function run(token, userRoles, middleware = authenticateToken) {
    prisma.user.findFirst.mockResolvedValue({ id: 'u1', tenantId: 't1', mustChangePassword: false, userRoles });
    const req = { headers: { authorization: `Bearer ${token}` }, query: {} };
    const next = vi.fn();
    await middleware(req, {}, next);
    expect(next).toHaveBeenCalledWith();
    return req;
  }

  async function expectNotPlatform(req) {
    expect(req.iamAdminScope?.type).not.toBe('platform');
    await expect(resolvePlatformActor(req)).rejects.toThrow('Only platform administrators');
  }

  describe('role grants (session tokens)', () => {
    it.each([
      ['expired grant', adminGrant({ expiresAt: past })],
      ['disabled role', adminGrant({}, { isActive: false })],
    ])('%s gives no platform authority, by id or slug', async (_name, grant) => {
      await expectNotPlatform(await run(sessionToken([ADMIN_ROLE_ID]), [grant]));
      await expectNotPlatform(await run(sessionToken(['system-admin']), [grant]));
    });

    it('a grant removed after the token was issued gives no platform authority', async () => {
      await expectNotPlatform(await run(sessionToken([ADMIN_ROLE_ID, 'system-admin']), []));
    });

    it('an expired tenant-admin grant gives no organization scope', async () => {
      const req = await run(sessionToken(['tenant-admin']), [
        adminGrant({ expiresAt: past }, { slug: 'tenant-admin', name: 'Tenant Admin' }),
      ]);
      expect(req.iamAdminScope).toBeUndefined();
    });

    it.each([[null], [future]])('an active grant (expiresAt %s) gives platform scope', async (expiresAt) => {
      const req = await run(sessionToken([ADMIN_ROLE_ID]), [adminGrant({ expiresAt })]);
      expect(req.iamAdminScope?.type).toBe('platform');
      await expect(resolvePlatformActor(req)).resolves.toMatchObject({ actorUserId: 'u1' });
    });

    it('keeps ordinary active roles', async () => {
      const req = await run(sessionToken([CASE_ROLE_ID]), [caseGrant]);
      expect(req.user.roles).toEqual([CASE_ROLE_ID, 'case-worker']);
    });
  });

  describe('OIDC audience', () => {
    const adminClaims = { roles: ['system-admin'], iam_admin: true, scope: 'openid roles iam:admin' };

    it("another app's token still authenticates but carries no admin authority", async () => {
      const req = await run(await oidcToken(adminClaims, 'https://other-app.example/api'), []);
      expect(req.user.id).toBe('u1');
      expect(req.user.iam_admin).toBe(false);
      await expectNotPlatform(req);
    });

    it("a real platform admin's token for another app carries no admin authority", async () => {
      const token = await oidcToken({ ...adminClaims, roles: [ADMIN_ROLE_ID, 'case-worker'] }, 'https://other-app.example/api');
      const req = await run(token, [adminGrant(), caseGrant]);
      expect(req.user.roles).toContain('case-worker');
      await expectNotPlatform(req);
    });

    it('an admin-audience token with iam_admin gives platform scope', async () => {
      const req = await run(await oidcToken(adminClaims, ['https://x.example', ADMIN_AUDIENCE]), []);
      expect(req.iamAdminScope?.type).toBe('platform');
    });

    it('an admin-audience token without the iam:admin scope does not elevate from claims', async () => {
      await expectNotPlatform(await run(await oidcToken({ ...adminClaims, scope: 'openid roles' }, ADMIN_AUDIENCE), []));
    });

    it('honours IAM_ADMIN_AUDIENCE', async () => {
      process.env.IAM_ADMIN_AUDIENCE = 'https://iam.example/admin';
      expect((await run(await oidcToken(adminClaims, 'https://iam.example/admin'), [])).iamAdminScope?.type).toBe('platform');
      await expectNotPlatform(await run(await oidcToken(adminClaims, ADMIN_AUDIENCE), []));
    });

    it('authenticateTokenOptional also drops admin claims for another audience', async () => {
      const req = await run(await oidcToken(adminClaims, 'https://other-app.example/api'), [], authenticateTokenOptional);
      expect(req.user.iam_admin).toBe(false);
      expect(req.user.roles).not.toContain('system-admin');
    });
  });
});
