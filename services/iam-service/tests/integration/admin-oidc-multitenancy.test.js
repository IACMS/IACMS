import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import * as jose from 'jose';
import crypto from 'crypto';
import prisma from '../../src/config/database.js';
import app from '../../src/server.js';

describe('End-to-End Multi-Organization OIDC Admin Isolation Integration Tests', () => {
  let privateKey;
  let prevJwksJson;
  const issuer = process.env.OIDC_ISSUER || 'http://localhost:3001';
  const audience = process.env.IAM_ADMIN_AUDIENCE || `${issuer.replace(/\/$/, '')}/admin-api`;

  // Test entities IDs
  const TENANT_A_CODE = `TEST_TENANT_A_${Date.now()}`;
  const TENANT_B_CODE = `TEST_TENANT_B_${Date.now()}`;
  let tenantA, tenantB;
  let orgA, orgB;
  let roleSystemAdmin, roleTenantAdmin, roleUser;
  let customRoleA, customRoleB;
  let platformAdminUser, clientAdminUserA, normalUser, userB;
  let clientA, clientB, platformClient;
  let apiKeyA, apiKeyB;

  let platformAdminToken;
  let clientAdminAToken;
  let normalUserToken;

  async function generateToken({ sub, clientId, roles = [], scope = 'openid profile roles iam:admin', isIamAdmin = true }) {
    return new jose.SignJWT({
      sub,
      client_id: clientId,
      azp: clientId,
      scope,
      iam_admin: isIamAdmin,
      roles,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'admin-integ-key' })
      .setIssuedAt()
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  beforeAll(async () => {
    // 1. Setup RS256 Keypair and configure OIDC_JWKS_JSON
    const { publicKey, privateKey: privKey } = await jose.generateKeyPair('RS256', { extractable: true });
    privateKey = privKey;
    const pubJwk = await jose.exportJWK(publicKey);
    pubJwk.kid = 'admin-integ-key';
    pubJwk.use = 'sig';
    pubJwk.alg = 'RS256';

    prevJwksJson = process.env.OIDC_JWKS_JSON;
    process.env.OIDC_JWKS_JSON = JSON.stringify({ keys: [pubJwk] });

    // 2. Seed Tenants
    tenantA = await prisma.tenant.create({
      data: {
        code: TENANT_A_CODE,
        name: 'Integration Test Tenant A',
        isActive: true,
      },
    });

    tenantB = await prisma.tenant.create({
      data: {
        code: TENANT_B_CODE,
        name: 'Integration Test Tenant B',
        isActive: true,
      },
    });

    // 3. Seed Organizations
    const timestamp = Date.now();
    orgA = await prisma.iamOrganization.create({
      data: {
        slug: `org-a-${timestamp}`,
        name: 'Integration Organization A',
        externalSystem: 'iacms_tenant',
        externalId: tenantA.id,
        isActive: true,
      },
    });

    orgB = await prisma.iamOrganization.create({
      data: {
        slug: `org-b-${timestamp}`,
        name: 'Integration Organization B',
        externalSystem: 'iacms_tenant',
        externalId: tenantB.id,
        isActive: true,
      },
    });

    // 4. Resolve standard admin roles
    roleSystemAdmin = await prisma.role.findFirst({
      where: { OR: [{ slug: 'system-admin' }, { name: 'system_admin' }] },
    });
    if (!roleSystemAdmin) {
      roleSystemAdmin = await prisma.role.create({
        data: { name: 'system_admin', slug: 'system-admin', isSystemRole: true, isActive: true },
      });
    }

    roleTenantAdmin = await prisma.role.findFirst({
      where: { OR: [{ slug: 'tenant-admin' }, { name: 'tenant_admin' }] },
    });
    if (!roleTenantAdmin) {
      roleTenantAdmin = await prisma.role.create({
        data: { name: 'tenant_admin', slug: 'tenant-admin', isSystemRole: true, isActive: true },
      });
    }

    roleUser = await prisma.role.findFirst({
      where: { name: 'user' },
    });
    if (!roleUser) {
      roleUser = await prisma.role.create({
        data: { name: 'user', slug: 'user-role', isSystemRole: true, isActive: true },
      });
    }

    // Custom roles in Tenants A and B
    customRoleA = await prisma.role.create({
      data: {
        name: `Custom Role A ${Date.now()}`,
        slug: `role-a-${Date.now()}`,
        tenantId: tenantA.id,
        isSystemRole: false,
        isActive: true,
      },
    });

    customRoleB = await prisma.role.create({
      data: {
        name: `Custom Role B ${Date.now()}`,
        slug: `role-b-${Date.now()}`,
        tenantId: tenantB.id,
        isSystemRole: false,
        isActive: true,
      },
    });

    // 5. Seed Users
    const dummyHash = '$2a$10$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLM';
    platformAdminUser = await prisma.user.create({
      data: {
        email: `platform.admin.${Date.now()}@integ.iacms.gov`,
        username: `platform.admin.${Date.now()}`,
        passwordHash: dummyHash,
        firstName: 'Platform',
        lastName: 'Admin',
        tenantId: tenantA.id,
        isActive: true,
      },
    });

    clientAdminUserA = await prisma.user.create({
      data: {
        email: `client.admin.a.${Date.now()}@integ.iacms.gov`,
        username: `client.admin.a.${Date.now()}`,
        passwordHash: dummyHash,
        firstName: 'ClientAdmin',
        lastName: 'OrgA',
        tenantId: tenantA.id,
        isActive: true,
      },
    });

    normalUser = await prisma.user.create({
      data: {
        email: `normal.user.${Date.now()}@integ.iacms.gov`,
        username: `normal.user.${Date.now()}`,
        passwordHash: dummyHash,
        firstName: 'Normal',
        lastName: 'User',
        tenantId: tenantA.id,
        isActive: true,
      },
    });

    userB = await prisma.user.create({
      data: {
        email: `user.b.${Date.now()}@integ.iacms.gov`,
        username: `user.b.${Date.now()}`,
        passwordHash: dummyHash,
        firstName: 'User',
        lastName: 'OrgB',
        tenantId: tenantB.id,
        isActive: true,
      },
    });

    // Assign domain roles
    await prisma.userRole.createMany({
      data: [
        { userId: platformAdminUser.id, roleId: roleSystemAdmin.id },
        { userId: clientAdminUserA.id, roleId: roleTenantAdmin.id },
        { userId: normalUser.id, roleId: roleUser.id },
        { userId: userB.id, roleId: roleUser.id },
      ],
    });

    // 6. Seed Memberships
    await prisma.iamMembership.createMany({
      data: [
        { subjectId: clientAdminUserA.id, organizationId: orgA.id, status: 'active' },
        { subjectId: normalUser.id, organizationId: orgA.id, status: 'active' },
        { subjectId: userB.id, organizationId: orgB.id, status: 'active' },
      ],
    });

    // 7. Seed OAuth Clients
    platformClient = await prisma.oAuthClient.create({
      data: {
        clientId: `client_platform_${Date.now()}`,
        name: 'Platform Console Client',
        tokenEndpointAuthMethod: 'none',
        redirectUris: ['http://127.0.0.1:5173/auth/callback'],
        responseTypes: ['code'],
        grantTypes: ['authorization_code'],
        scope: 'openid profile roles iam:admin',
        targetAudience: audience,
        isActive: true,
      },
    });

    clientA = await prisma.oAuthClient.create({
      data: {
        clientId: `client_org_a_${Date.now()}`,
        name: 'Org A Console Client',
        tokenEndpointAuthMethod: 'none',
        redirectUris: ['http://127.0.0.1:5173/auth/callback'],
        responseTypes: ['code'],
        grantTypes: ['authorization_code'],
        scope: 'openid profile roles iam:admin',
        targetAudience: audience,
        iamOrganizationId: orgA.id,
        tenantId: tenantA.id,
        isActive: true,
      },
    });

    clientB = await prisma.oAuthClient.create({
      data: {
        clientId: `client_org_b_${Date.now()}`,
        name: 'Org B Console Client',
        tokenEndpointAuthMethod: 'none',
        redirectUris: ['http://127.0.0.1:5173/auth/callback'],
        responseTypes: ['code'],
        grantTypes: ['authorization_code'],
        scope: 'openid profile roles iam:admin',
        targetAudience: audience,
        iamOrganizationId: orgB.id,
        tenantId: tenantB.id,
        isActive: true,
      },
    });

    // 8. Seed UserApplicationRoles for console client
    await prisma.userApplicationRole.createMany({
      data: [
        {
          userId: platformAdminUser.id,
          oauthClientId: platformClient.id,
          roleId: roleSystemAdmin.id,
          assignedBy: platformAdminUser.id,
        },
        {
          userId: clientAdminUserA.id,
          oauthClientId: clientA.id,
          roleId: roleTenantAdmin.id,
          assignedBy: platformAdminUser.id,
        },
      ],
    });

    // 9. Seed API keys
    const hashA = crypto.createHash('sha256').update(`key_a_${Date.now()}`).digest('hex');
    apiKeyA = await prisma.apiKey.create({
      data: {
        name: 'API Key Org A',
        tenantId: tenantA.id,
        keyPrefix: 'iacms_live_test_a1',
        keyHash: hashA,
        scopes: ['cases:read'],
        createdBy: clientAdminUserA.id,
        isActive: true,
      },
    });

    const hashB = crypto.createHash('sha256').update(`key_b_${Date.now()}`).digest('hex');
    apiKeyB = await prisma.apiKey.create({
      data: {
        name: 'API Key Org B',
        tenantId: tenantB.id,
        keyPrefix: 'iacms_live_test_b1',
        keyHash: hashB,
        scopes: ['cases:read'],
        createdBy: userB.id,
        isActive: true,
      },
    });

    // 10. Generate OIDC Access Tokens
    platformAdminToken = await generateToken({
      sub: platformAdminUser.id,
      clientId: platformClient.clientId,
      roles: ['system-admin'],
      isIamAdmin: true,
    });

    clientAdminAToken = await generateToken({
      sub: clientAdminUserA.id,
      clientId: clientA.clientId,
      roles: ['tenant-admin'],
      isIamAdmin: true,
    });

    normalUserToken = await generateToken({
      sub: normalUser.id,
      clientId: clientA.clientId,
      roles: ['user'],
      scope: 'openid profile roles',
      isIamAdmin: false,
    });
  });

  afterAll(async () => {
    if (prevJwksJson !== undefined) {
      process.env.OIDC_JWKS_JSON = prevJwksJson;
    }

    try {
      await prisma.apiKey.deleteMany({ where: { id: { in: [apiKeyA?.id, apiKeyB?.id].filter(Boolean) } } });
      await prisma.userApplicationRole.deleteMany({
        where: { userId: { in: [platformAdminUser?.id, clientAdminUserA?.id].filter(Boolean) } },
      });
      await prisma.oAuthClient.deleteMany({
        where: { id: { in: [platformClient?.id, clientA?.id, clientB?.id].filter(Boolean) } },
      });
      await prisma.iamMembership.deleteMany({
        where: { organizationId: { in: [orgA?.id, orgB?.id].filter(Boolean) } },
      });
      await prisma.userRole.deleteMany({
        where: { userId: { in: [platformAdminUser?.id, clientAdminUserA?.id, normalUser?.id, userB?.id].filter(Boolean) } },
      });
      await prisma.role.deleteMany({
        where: { id: { in: [customRoleA?.id, customRoleB?.id].filter(Boolean) } },
      });
      await prisma.user.deleteMany({
        where: { id: { in: [platformAdminUser?.id, clientAdminUserA?.id, normalUser?.id, userB?.id].filter(Boolean) } },
      });
      await prisma.iamOrganization.deleteMany({
        where: { id: { in: [orgA?.id, orgB?.id].filter(Boolean) } },
      });
      await prisma.tenant.deleteMany({
        where: { id: { in: [tenantA?.id, tenantB?.id].filter(Boolean) } },
      });
    } catch { /* ignore cleanup errors */ }
  });

  describe('1. OAuth Clients Isolation', () => {
    it('Client Admin A gets 403 or empty result for Org B client, Platform Admin sees both', async () => {
      // Client Admin of A requests Org B client -> 403 or 404
      const resAForB = await request(app)
        .get(`/oauth/clients/${clientB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect([403, 404]).toContain(resAForB.status);

      // Client Admin of A lists clients -> sees Org A client, NOT Org B client
      const resAList = await request(app)
        .get('/oauth/clients')
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect(resAList.status).toBe(200);
      const clientIdsA = resAList.body.clients.map((c) => c.id);
      expect(clientIdsA).toContain(clientA.id);
      expect(clientIdsA).not.toContain(clientB.id);

      // Platform Admin lists clients -> sees both Org A and Org B clients
      const resPlatformList = await request(app)
        .get('/oauth/clients')
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(resPlatformList.status).toBe(200);
      const platformClientIds = resPlatformList.body.clients.map((c) => c.id);
      expect(platformClientIds).toContain(clientA.id);
      expect(platformClientIds).toContain(clientB.id);
    });
  });

  describe('2. Identities Isolation', () => {
    it('Client Admin A gets 403 for Org B identity, Platform Admin sees both', async () => {
      // Client Admin of A requests Org B user identity -> 403 or 404
      const resAForB = await request(app)
        .get(`/iam/identities/${userB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect([403, 404]).toContain(resAForB.status);

      // Client Admin of A lists identities -> includes user from Org A, excludes user from Org B
      const resAList = await request(app)
        .get('/iam/identities')
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect(resAList.status).toBe(200);
      const idListA = resAList.body.identities.map((i) => i.id);
      expect(idListA).toContain(normalUser.id);
      expect(idListA).not.toContain(userB.id);

      // Platform Admin sees both
      const resPlatformList = await request(app)
        .get('/iam/identities')
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(resPlatformList.status).toBe(200);
      const platformIds = resPlatformList.body.identities.map((i) => i.id);
      expect(platformIds).toContain(normalUser.id);
      expect(platformIds).toContain(userB.id);
    });
  });

  describe('3. Roles Isolation', () => {
    it('Client Admin A gets 404 for Org B role, Platform Admin sees both', async () => {
      // Client Admin of A requests Org B role -> 404
      const resAForB = await request(app)
        .get(`/roles/${customRoleB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect([403, 404]).toContain(resAForB.status);

      // Client Admin of A lists roles -> includes Role A, excludes Role B
      const resAList = await request(app)
        .get('/roles')
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect(resAList.status).toBe(200);
      const roleIdsA = resAList.body.roles.map((r) => r.id);
      expect(roleIdsA).toContain(customRoleA.id);
      expect(roleIdsA).not.toContain(customRoleB.id);

      // Platform Admin sees both
      const resPlatformList = await request(app)
        .get('/roles')
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(resPlatformList.status).toBe(200);
      const platformRoleIds = resPlatformList.body.roles.map((r) => r.id);
      expect(platformRoleIds).toContain(customRoleA.id);
      expect(platformRoleIds).toContain(customRoleB.id);
    });
  });

  describe('4. API Keys Isolation', () => {
    it('Client Admin A gets 404 for Org B API key, Platform Admin sees both', async () => {
      // Client Admin of A requests Org B key -> 404
      const resAForB = await request(app)
        .get(`/api-keys/${apiKeyB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect([403, 404]).toContain(resAForB.status);

      // Client Admin of A lists API keys -> includes Key A, excludes Key B
      const resAList = await request(app)
        .get('/api-keys')
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect(resAList.status).toBe(200);
      const keyIdsA = resAList.body.apiKeys.map((k) => k.id);
      expect(keyIdsA).toContain(apiKeyA.id);
      expect(keyIdsA).not.toContain(apiKeyB.id);

      // Platform Admin sees both
      const resPlatformList = await request(app)
        .get('/api-keys')
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(resPlatformList.status).toBe(200);
      const platformKeyIds = resPlatformList.body.apiKeys.map((k) => k.id);
      expect(platformKeyIds).toContain(apiKeyA.id);
      expect(platformKeyIds).toContain(apiKeyB.id);
    });
  });

  describe('5. Organization Memberships Isolation', () => {
    it('Client Admin A gets 403 for Org B members, Platform Admin can view Org B members', async () => {
      // Client Admin of A queries Org B members -> 403
      const resAForB = await request(app)
        .get(`/iam/organizations/${orgB.id}/memberships`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect(resAForB.status).toBe(403);

      // Client Admin of A queries Org A members -> 200
      const resAForA = await request(app)
        .get(`/iam/organizations/${orgA.id}/memberships`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect(resAForA.status).toBe(200);
      const memberSubjectIds = resAForA.body.memberships.map((m) => m.subjectId);
      expect(memberSubjectIds).toContain(clientAdminUserA.id);

      // Platform Admin queries Org B members -> 200
      const resPlatformForB = await request(app)
        .get(`/iam/organizations/${orgB.id}/memberships`)
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(resPlatformForB.status).toBe(200);
    });
  });

  describe('6. Users Isolation', () => {
    it('Client Admin A gets 404 for Org B user, Platform Admin sees both', async () => {
      // Client Admin of A gets Org B user -> 404
      const resAForB = await request(app)
        .get(`/auth/users/${userB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect([403, 404]).toContain(resAForB.status);

      // Client Admin of A lists users -> includes Org A user, excludes Org B user
      const resAList = await request(app)
        .get('/auth/users')
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect(resAList.status).toBe(200);
      const userIdsA = resAList.body.users.map((u) => u.id);
      expect(userIdsA).toContain(normalUser.id);
      expect(userIdsA).not.toContain(userB.id);

      // Platform Admin sees both
      const resPlatformList = await request(app)
        .get('/auth/users')
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(resPlatformList.status).toBe(200);
      const platformUserIds = resPlatformList.body.users.map((u) => u.id);
      expect(platformUserIds).toContain(normalUser.id);
      expect(platformUserIds).toContain(userB.id);
    });
  });

  describe('7. Bearer-only Request (No Internal Token) on /roles and /api-keys', () => {
    it('succeeds for an admin and fails for a normal user', async () => {
      // 1. GET /roles with Bearer-only (no internal token)
      // Admin request -> 200
      const rolesAdminRes = await request(app)
        .get('/roles')
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(rolesAdminRes.status).toBe(200);

      // Normal user request -> 401 or 403
      const rolesUserRes = await request(app)
        .get('/roles')
        .set('Authorization', `Bearer ${normalUserToken}`);
      expect([401, 403]).toContain(rolesUserRes.status);

      // 2. GET /api-keys with Bearer-only (no internal token)
      // Admin request -> 200
      const apiKeysAdminRes = await request(app)
        .get('/api-keys')
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(apiKeysAdminRes.status).toBe(200);

      // Normal user request -> 401 or 403
      const apiKeysUserRes = await request(app)
        .get('/api-keys')
        .set('Authorization', `Bearer ${normalUserToken}`);
      expect([401, 403]).toContain(apiKeysUserRes.status);
    });
  });
});
