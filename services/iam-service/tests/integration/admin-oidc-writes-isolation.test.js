import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'node:crypto';
import * as jose from 'jose';
import app from '../../src/server.js';
import prisma from '../../src/config/database.js';

/**
 * Step 2c.3: Write-side multi-organization integration tests (Real DB, two organizations)
 *
 * Verifies:
 * 1. Client admin of Org A gets 403/404 trying to:
 *    - PATCH/DELETE/rotate secret for a client of Org B
 *    - Assign or revoke a role for a user of Org B
 *    - Add or update a member of Org B
 *    - Update organization B
 *    - Create a role or API key for another tenant (forced to caller's tenant / rejected)
 * 2. Platform admin succeeds on each operation.
 * 3. Tests thoroughly clean up their rows in afterAll.
 */
describe('Step 2c.3: Write-Side Multi-Organization Admin Isolation Integration Tests', () => {
  const timestamp = Date.now();
  const TENANT_A_CODE = `WR_TENANT_A_${timestamp}`;
  const TENANT_B_CODE = `WR_TENANT_B_${timestamp}`;
  const ORG_A_SLUG = `wr-org-a-${timestamp}`;
  const ORG_B_SLUG = `wr-org-b-${timestamp}`;

  const issuer = 'http://localhost:3001';
  const audience = 'http://localhost:3001/admin-api';

  let privateKey;
  let prevJwksJson;

  let tenantA, tenantB;
  let orgA, orgB;
  let roleSystemAdmin, roleTenantAdmin, roleCustomB;
  let platformAdminUser, clientAdminUserA, userB, newSubjectForB;
  let clientA, clientB, platformClient;

  let platformAdminToken;
  let clientAdminAToken;

  const createdRoleIds = [];
  const createdApiKeyIds = [];

  async function generateToken({ sub, clientId, roles = [] }) {
    return new jose.SignJWT({
      sub,
      client_id: clientId,
      azp: clientId,
      scope: 'openid profile roles iam:admin',
      iam_admin: true,
      roles,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'admin-write-integ-key' })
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
    pubJwk.kid = 'admin-write-integ-key';
    pubJwk.use = 'sig';
    pubJwk.alg = 'RS256';

    prevJwksJson = process.env.OIDC_JWKS_JSON;
    process.env.OIDC_JWKS_JSON = JSON.stringify({ keys: [pubJwk] });

    // 2. Seed Tenants
    tenantA = await prisma.tenant.create({
      data: { code: TENANT_A_CODE, name: 'Write Test Tenant A', isActive: true },
    });
    tenantB = await prisma.tenant.create({
      data: { code: TENANT_B_CODE, name: 'Write Test Tenant B', isActive: true },
    });

    // 3. Seed Organizations
    orgA = await prisma.iamOrganization.create({
      data: {
        name: 'Write Test Org A',
        slug: ORG_A_SLUG,
        externalSystem: 'iacms',
        externalId: tenantA.id,
        isActive: true,
      },
    });
    orgB = await prisma.iamOrganization.create({
      data: {
        name: 'Write Test Org B',
        slug: ORG_B_SLUG,
        externalSystem: 'iacms',
        externalId: tenantB.id,
        isActive: true,
      },
    });

    // 4. Resolve System Roles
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

    roleCustomB = await prisma.role.create({
      data: {
        name: `Custom Role B ${timestamp}`,
        slug: `role-b-${timestamp}`,
        tenantId: tenantB.id,
        isSystemRole: false,
        isActive: true,
      },
    });
    createdRoleIds.push(roleCustomB.id);

    // 5. Seed Users
    const dummyHash = '$2a$10$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLM';
    platformAdminUser = await prisma.user.create({
      data: {
        email: `platform.admin.${timestamp}@integ.iacms.gov`,
        username: `platform.admin.${timestamp}`,
        passwordHash: dummyHash,
        firstName: 'Platform',
        lastName: 'Admin',
        tenantId: tenantA.id,
        isActive: true,
      },
    });

    clientAdminUserA = await prisma.user.create({
      data: {
        email: `client.admin.a.${timestamp}@integ.iacms.gov`,
        username: `client.admin.a.${timestamp}`,
        passwordHash: dummyHash,
        firstName: 'ClientAdmin',
        lastName: 'OrgA',
        tenantId: tenantA.id,
        isActive: true,
      },
    });

    userB = await prisma.user.create({
      data: {
        email: `user.b.${timestamp}@integ.iacms.gov`,
        username: `user.b.${timestamp}`,
        passwordHash: dummyHash,
        firstName: 'User',
        lastName: 'OrgB',
        tenantId: tenantB.id,
        isActive: true,
      },
    });

    newSubjectForB = await prisma.user.create({
      data: {
        email: `subject.b.${timestamp}@integ.iacms.gov`,
        username: `subject.b.${timestamp}`,
        passwordHash: dummyHash,
        firstName: 'Subject',
        lastName: 'OrgB',
        tenantId: tenantB.id,
        isActive: true,
      },
    });

    // 6. Seed Memberships
    await prisma.iamMembership.createMany({
      data: [
        { subjectId: clientAdminUserA.id, organizationId: orgA.id, status: 'active' },
        { subjectId: userB.id, organizationId: orgB.id, status: 'active' },
      ],
    });

    // 7. Seed OAuth Clients
    platformClient = await prisma.oAuthClient.create({
      data: {
        clientId: `client_platform_${timestamp}`,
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
        clientId: `client_org_a_${timestamp}`,
        name: 'Org A Console Client',
        tokenEndpointAuthMethod: 'client_secret_post',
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
        clientId: `client_org_b_${timestamp}`,
        name: 'Org B Console Client',
        tokenEndpointAuthMethod: 'client_secret_post',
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

    // 8. Seed UserApplicationRoles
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

    // 9. Generate OIDC Tokens
    platformAdminToken = await generateToken({
      sub: platformAdminUser.id,
      clientId: platformClient.clientId,
      roles: ['system-admin'],
    });

    clientAdminAToken = await generateToken({
      sub: clientAdminUserA.id,
      clientId: clientA.clientId,
      roles: ['tenant-admin'],
    });
  });

  afterAll(async () => {
    if (prevJwksJson !== undefined) {
      process.env.OIDC_JWKS_JSON = prevJwksJson;
    }

    try {
      if (createdApiKeyIds.length > 0) {
        await prisma.apiKey.deleteMany({ where: { id: { in: createdApiKeyIds } } });
      }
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
        where: { userId: { in: [platformAdminUser?.id, clientAdminUserA?.id, userB?.id, newSubjectForB?.id].filter(Boolean) } },
      });
      if (createdRoleIds.length > 0) {
        await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
      }
      await prisma.user.deleteMany({
        where: { id: { in: [platformAdminUser?.id, clientAdminUserA?.id, userB?.id, newSubjectForB?.id].filter(Boolean) } },
      });
      await prisma.iamOrganization.deleteMany({
        where: { id: { in: [orgA?.id, orgB?.id].filter(Boolean) } },
      });
      await prisma.tenant.deleteMany({
        where: { id: { in: [tenantA?.id, tenantB?.id].filter(Boolean) } },
      });
    } catch { /* ignore cleanup errors */ }
  });

  describe('1. OAuth Client Write Operations', () => {
    it('Client Admin A gets 404/403 trying to PATCH Client B; Platform Admin succeeds', async () => {
      // Client Admin of A tries to update Client B -> 404/403
      const patchResA = await request(app)
        .patch(`/oauth/clients/${clientB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({ name: 'Hacked Client B' });
      expect([403, 404]).toContain(patchResA.status);

      // Platform Admin succeeds
      const patchResPlatform = await request(app)
        .patch(`/oauth/clients/${clientB.id}`)
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({ name: 'Platform Updated Client B' });
      expect(patchResPlatform.status).toBe(200);
      expect(patchResPlatform.body.client.name).toBe('Platform Updated Client B');
    });

    it('Client Admin A gets 404/403 trying to rotate secret for Client B; Platform Admin succeeds', async () => {
      // Client Admin of A tries to rotate secret of Client B -> 404/403
      const rotateResA = await request(app)
        .post(`/oauth/clients/${clientB.id}/rotate-secret`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect([403, 404]).toContain(rotateResA.status);

      // Platform Admin succeeds
      const rotateResPlatform = await request(app)
        .post(`/oauth/clients/${clientB.id}/rotate-secret`)
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(rotateResPlatform.status).toBe(200);
      expect(rotateResPlatform.body.clientSecret).toBeDefined();
    });

    it('Client Admin A gets 404/403 trying to DELETE Client B; Platform Admin succeeds', async () => {
      // Create a temporary client in Org B for deletion test
      const tempClientB = await prisma.oAuthClient.create({
        data: {
          clientId: `temp_client_b_${Date.now()}`,
          name: 'Temp Client B',
          tokenEndpointAuthMethod: 'none',
          redirectUris: ['http://127.0.0.1:5173/auth/callback'],
          responseTypes: ['code'],
          grantTypes: ['authorization_code'],
          scope: 'openid profile roles',
          targetAudience: audience,
          iamOrganizationId: orgB.id,
          tenantId: tenantB.id,
          isActive: true,
        },
      });

      // Client Admin of A tries to delete -> 404/403
      const delResA = await request(app)
        .delete(`/oauth/clients/${tempClientB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`);
      expect([403, 404]).toContain(delResA.status);

      // Platform Admin succeeds
      const delResPlatform = await request(app)
        .delete(`/oauth/clients/${tempClientB.id}`)
        .set('Authorization', `Bearer ${platformAdminToken}`);
      expect(delResPlatform.status).toBe(200);

      // Verify deleted from DB
      const check = await prisma.oAuthClient.findUnique({ where: { id: tempClientB.id } });
      expect(check).toBeNull();
    });
  });

  describe('2. User Role Assignment & Revocation', () => {
    it('Client Admin A gets 403 trying to assign Tenant B role to User of A', async () => {
      // Client Admin of A tries to assign roleCustomB (belongs to Tenant B) to clientAdminUserA (belongs to Org A) -> 403
      const crossRoleRes = await request(app)
        .post('/user-roles/assign')
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({ userId: clientAdminUserA.id, roleId: roleCustomB.id });
      expect(crossRoleRes.status).toBe(403);
    });

    it('Client Admin A gets 403 trying to assign platform-only role to User of A', async () => {
      const platformRoleRes = await request(app)
        .post('/user-roles/assign')
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({ userId: clientAdminUserA.id, roleId: roleSystemAdmin.id });
      expect(platformRoleRes.status).toBe(403);
    });

    it('Client Admin A gets 403 trying to assign a role to user of B; Platform Admin succeeds', async () => {
      // Client Admin A tries to assign role to userB -> 403
      const assignResA = await request(app)
        .post('/user-roles/assign')
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({ userId: userB.id, roleId: roleCustomB.id });
      expect(assignResA.status).toBe(403);

      // Platform Admin succeeds -> 201
      const assignResPlatform = await request(app)
        .post('/user-roles/assign')
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({ userId: userB.id, roleId: roleCustomB.id });
      expect(assignResPlatform.status).toBe(201);
    });

    it('Client Admin A gets 403 trying to revoke a role from user of B; Platform Admin succeeds', async () => {
      // Client Admin A tries to revoke role from userB -> 403
      const revokeResA = await request(app)
        .post('/user-roles/revoke')
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({ userId: userB.id, roleId: roleCustomB.id });
      expect(revokeResA.status).toBe(403);

      // Platform Admin succeeds -> 200
      const revokeResPlatform = await request(app)
        .post('/user-roles/revoke')
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({ userId: userB.id, roleId: roleCustomB.id });
      expect(revokeResPlatform.status).toBe(200);
    });
  });

  describe('3. Organization Memberships Write Operations', () => {
    it('Client Admin A gets 403 trying to add a member to Org B; Platform Admin succeeds', async () => {
      // Client Admin A tries to add newSubjectForB to Org B -> 403
      const addResA = await request(app)
        .post(`/iam/organizations/${orgB.id}/memberships`)
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({ subjectId: newSubjectForB.id, status: 'active' });
      expect(addResA.status).toBe(403);

      // Platform Admin succeeds -> 200
      const addResPlatform = await request(app)
        .post(`/iam/organizations/${orgB.id}/memberships`)
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({ subjectId: newSubjectForB.id, status: 'active' });
      expect(addResPlatform.status).toBe(200);
    });

    it('Client Admin A gets 403 trying to update a member of Org B; Platform Admin succeeds', async () => {
      // Client Admin A tries to suspend membership of userB in Org B -> 403
      const updateResA = await request(app)
        .patch(`/iam/organizations/${orgB.id}/memberships/${userB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({ status: 'suspended' });
      expect(updateResA.status).toBe(403);

      // Platform Admin succeeds -> 200
      const updateResPlatform = await request(app)
        .patch(`/iam/organizations/${orgB.id}/memberships/${userB.id}`)
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({ status: 'suspended' });
      expect(updateResPlatform.status).toBe(200);
    });
  });

  describe('4. Organization Update Write Operations', () => {
    it('Client Admin A gets 403 trying to update Org B; Platform Admin succeeds', async () => {
      // Client Admin A tries to update Org B -> 403
      const updateResA = await request(app)
        .patch(`/iam/organizations/${orgB.id}`)
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({ name: 'Hacked Org B Name' });
      expect(updateResA.status).toBe(403);

      // Platform Admin succeeds -> 200
      const updateResPlatform = await request(app)
        .patch(`/iam/organizations/${orgB.id}`)
        .set('Authorization', `Bearer ${platformAdminToken}`)
        .send({ name: 'Platform Renamed Org B' });
      expect(updateResPlatform.status).toBe(200);
      expect(updateResPlatform.body.organization.name).toBe('Platform Renamed Org B');
    });
  });

  describe('5. Role and API Key Tenant Boundary Enforcement', () => {
    it('Client Admin A creating a role with another tenantId has tenant forced to caller tenant', async () => {
      const roleRes = await request(app)
        .post('/roles')
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({
          name: `Test Cross Role ${Date.now()}`,
          tenantId: tenantB.id, // Attempt to create in Tenant B
        });
      expect(roleRes.status).toBe(201);
      createdRoleIds.push(roleRes.body.role.id);
      // Forced to Tenant A, NOT Tenant B
      expect(roleRes.body.role.tenantId).toBe(tenantA.id);
      expect(roleRes.body.role.tenantId).not.toBe(tenantB.id);
    });

    it('Client Admin A creating an API key with another tenantId has tenant forced to caller tenant', async () => {
      const keyRes = await request(app)
        .post('/api-keys')
        .set('Authorization', `Bearer ${clientAdminAToken}`)
        .send({
          name: `Cross API Key ${Date.now()}`,
          tenantId: tenantB.id, // Attempt to create in Tenant B
          scopes: ['cases:read'],
        });
      expect(keyRes.status).toBe(201);
      createdApiKeyIds.push(keyRes.body.apiKey.id);
      // Forced to Tenant A, NOT Tenant B
      expect(keyRes.body.apiKey.tenantId).toBe(tenantA.id);
      expect(keyRes.body.apiKey.tenantId).not.toBe(tenantB.id);
    });
  });
});
