import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import crypto from 'node:crypto';

vi.mock('../../src/config/database.js', () => ({ default: {} }));

import { createDirectorySync, codeFromSlug, projectionOf } from '../../src/iam/directorySync.js';
import { createIamWebhookRouter } from '../../src/iam/webhooks.routes.js';
import { createStaffRouter } from '../../src/iam/staff.routes.js';

const API = 'api-1';
const A = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const D = '33333333-3333-4333-8333-333333333333';

function fakeIam(routes) {
  return {
    request: vi.fn(async (method, path, body, opts) => {
      const key = `${method} ${path}`;
      const hit = Object.entries(routes).find(([k]) => key.startsWith(k));
      if (!hit) throw Object.assign(new Error('not found'), { status: 404, body: { error: { code: 'NOT_FOUND', message: 'not found' } } });
      return typeof hit[1] === 'function' ? hit[1](body, opts, path) : hit[1];
    }),
  };
}

describe('directory sync', () => {
  it('derives unique agency codes from IAM slugs', () => {
    const taken = new Set(['CHILD-SERVICES']);
    expect(codeFromSlug('child-services', taken)).toBe('CHILD-SERVICES-2');
    expect(codeFromSlug('police_hq', new Set())).toBe('POLICE-HQ');
    expect(codeFromSlug('', new Set())).toBe('AGENCY');
  });

  it('maps IAM members to directory rows', () => {
    expect(projectionOf({ userId: U, email: 'ana.b@agency.gov', name: 'Ana Maria Bekele', status: 'active', userStatus: 'active' }))
      .toMatchObject({ email: 'ana.b@agency.gov', username: 'ana.b', firstName: 'Ana', lastName: 'Maria Bekele', isActive: true, deletedAt: null });
    expect(projectionOf({ userId: U, email: 'x@y', givenName: 'G', familyName: 'F', status: 'suspended' })).toMatchObject({ firstName: 'G', lastName: 'F', isActive: false });
    expect(projectionOf({ userId: U, email: 'x@y', status: 'active', userStatus: 'disabled' }).isActive).toBe(false);
  });

  it('registers new agencies, renames known ones, follows pages and removes people who left', async () => {
    const iam = fakeIam({
      [`GET /apis/${API}/subscribers?limit=100&cursor=c2`]: { items: [{ id: 'org-new', name: 'New Agency', slug: 'new-agency' }], nextCursor: null },
      [`GET /apis/${API}/subscribers`]: { items: [{ id: A, name: 'Renamed', slug: 'a' }], nextCursor: 'c2' },
      [`GET /orgs/${A}/apis/${API}/members`]: { items: [{ userId: U, email: 'u@a.gov', name: 'U Ser', status: 'active' }, { userId: 'invitee', status: 'invited' }], nextCursor: null },
    });
    const db = {
      tenant: { findMany: vi.fn().mockResolvedValue([{ id: A, code: 'A' }]), update: vi.fn(), create: vi.fn() },
      identityProjection: { upsert: vi.fn(), updateMany: vi.fn().mockResolvedValue({ count: 3 }) },
    };
    const sync = createDirectorySync({ iam, apiId: API, db });
    expect(await sync.syncAgencies()).toEqual([A, 'org-new']);
    expect(db.tenant.update).toHaveBeenCalledWith({ where: { id: A }, data: { name: 'Renamed' } });
    expect(db.tenant.create).toHaveBeenCalledWith({ data: { id: 'org-new', name: 'New Agency', code: 'NEW-AGENCY', isActive: true } });

    expect(await sync.syncAgency(A)).toEqual({ members: 1, removed: 3 });
    const upsert = db.identityProjection.upsert.mock.calls[0][0];
    expect(upsert.where).toEqual({ subjectId_tenantId: { subjectId: U, tenantId: A } });
    expect(upsert.update).not.toHaveProperty('departmentId'); // departments are IACMS data
    expect(db.identityProjection.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: A, deletedAt: null, subjectId: { notIn: [U] } } }));
  });

  it('syncs one person, or marks them removed when IAM no longer lists them', async () => {
    const db = { identityProjection: { upsert: vi.fn(), updateMany: vi.fn() } };
    const sync = createDirectorySync({ iam: fakeIam({ [`GET /orgs/${A}/apis/${API}/members?userId=${U}`]: { items: [] } }), apiId: API, db });
    await sync.syncMember(A, U);
    expect(db.identityProjection.upsert).not.toHaveBeenCalled();
    expect(db.identityProjection.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { subjectId: U, tenantId: A, deletedAt: null } }));
  });
});

describe('IAM webhook receiver', () => {
  const secret = 'whsec_test';
  const sign = (body, s = secret, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', s).update(`${t}.${body}`).digest('hex')}`;
  function setup() {
    const sync = { syncAgencies: vi.fn(), syncAgency: vi.fn(), syncMember: vi.fn(), removeMember: vi.fn() };
    const db = { identityProjection: { updateMany: vi.fn(), findMany: vi.fn().mockResolvedValue([{ tenantId: A }]) } };
    const onRoleDeleted = vi.fn();
    const router = createIamWebhookRouter({ secrets: ['old', secret], sync, db, onRoleDeleted });
    return { app: express().use('/hook', router), router, sync, db, onRoleDeleted };
  }
  const post = (app, event, sig) => {
    const body = JSON.stringify(event);
    return request(app).post('/hook').set('content-type', 'application/json').set('iam-signature', sig ?? sign(body)).send(body);
  };

  it('refuses unsigned or wrongly signed events', async () => {
    const { app, sync } = setup();
    const event = { id: 'e1', type: 'membership.created', organizationId: A, data: { userId: U } };
    expect((await post(app, event, 'nope')).status).toBe(401);
    expect((await post(app, event, sign(JSON.stringify(event), 'wrong'))).status).toBe(401);
    expect((await post(app, event, sign(JSON.stringify(event), secret, Math.floor(Date.now() / 1000) - 3600))).status).toBe(401);
    expect(sync.syncMember).not.toHaveBeenCalled();
  });

  it('applies events once, in order, and ignores unknown types', async () => {
    const { app, router, sync, db, onRoleDeleted } = setup();
    expect((await post(app, { id: 'e1', type: 'membership.created', organizationId: A, data: { userId: U } })).status).toBe(202);
    expect((await post(app, { id: 'e1', type: 'membership.created', organizationId: A, data: { userId: U } })).body.status).toBe('duplicate');
    await post(app, { id: 'e2', type: 'membership.removed', organizationId: A, data: { userId: U } });
    await post(app, { id: 'e3', type: 'api_subscription.approved', organizationId: A, data: {} });
    await post(app, { id: 'e4', type: 'user.deleted', organizationId: null, data: { id: U, organizationIds: [A] } });
    await post(app, { id: 'e5', type: 'user.updated', organizationId: null, data: { id: U, changed: ['name'] } });
    await post(app, { id: 'e6', type: 'role.deleted', organizationId: A, data: { id: 'r1', key: 'clerk' } });
    expect((await post(app, { id: 'e7', type: 'client.created', organizationId: A, data: {} })).body.status).toBe('ignored');
    await router.drain();
    expect(sync.syncMember).toHaveBeenNthCalledWith(1, A, U);
    expect(sync.removeMember).toHaveBeenCalledWith(A, U);
    expect(sync.syncAgencies).toHaveBeenCalled();
    expect(sync.syncAgency).toHaveBeenCalledWith(A);
    expect(db.identityProjection.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { subjectId: U, deletedAt: null } }));
    expect(sync.syncMember).toHaveBeenCalledTimes(2); // created + user.updated resync
    expect(onRoleDeleted).toHaveBeenCalledWith({ organizationId: A, roleId: 'r1', key: 'clerk' });
  });
});

describe('staff and roles routes', () => {
  const admin = { id: 'admin-1', tenantId: A, token: 'user.jwt', isMachine: false, permissions: ['users:read', 'users:update', 'users:create', 'roles:read', 'roles:create', 'roles:assign'] };
  function setup(user = admin, routes = {}) {
    const iam = fakeIam(routes);
    const db = {
      identityProjection: {
        findMany: vi.fn().mockResolvedValue([{ subjectId: U, email: 'u@a.gov', username: 'u', firstName: 'U', lastName: 'Ser', phone: null, departmentId: null, isActive: true, deletedAt: null }]),
        findUnique: vi.fn().mockResolvedValue({ subjectId: U, email: 'u@a.gov', departmentId: null, isActive: true, deletedAt: null }),
        update: vi.fn().mockResolvedValue({ subjectId: U, departmentId: D, isActive: true, deletedAt: null }),
      },
      department: { findFirst: vi.fn() },
      auditOutbox: { create: vi.fn() },
    };
    db.$transaction = vi.fn((fn) => fn(db));
    const app = express().use((req, _res, next) => { req.user = user; next(); }).use('/api/v1', createStaffRouter({ iam, apiId: API, db }));
    return { app, iam, db };
  }

  it('lists the agency directory from IACMS data, scoped to the caller\'s agency', async () => {
    const { app, db } = setup();
    const res = await request(app).get('/api/v1/staff?q=ser');
    expect(res.body.users).toEqual([expect.objectContaining({ id: U, email: 'u@a.gov', isActive: true })]);
    expect(db.identityProjection.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: A, isActive: true, deletedAt: null });
  });

  it('refuses callers without the permission, and machines', async () => {
    expect((await request(setup({ ...admin, permissions: ['cases:read'] }).app).get('/api/v1/staff')).status).toBe(403);
    expect((await request(setup({ ...admin, isMachine: true }).app).get('/api/v1/staff')).status).toBe(403);
  });

  it('changes departments locally, only to an active department of the agency', async () => {
    const { app, db } = setup();
    db.department.findFirst.mockResolvedValueOnce(null);
    expect((await request(app).patch(`/api/v1/staff/${U}/department`).send({ departmentId: D })).status).toBe(400);
    db.department.findFirst.mockResolvedValueOnce({ id: D });
    const ok = await request(app).patch(`/api/v1/staff/${U}/department`).send({ departmentId: D });
    expect(ok.status).toBe(200);
    expect(db.department.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: D, tenantId: A, isActive: true } }));
    expect(db.auditOutbox.create.mock.calls[0][0].data.payload).toMatchObject({ action: 'user.department_changed', newValues: { departmentId: D } });
  });

  it('sends changes to IAM as the signed-in admin, and passes IAM\'s refusals on', async () => {
    const { app, iam } = setup(admin, {
      [`POST /orgs/${A}/apis/${API}/invitations`]: (body) => ({ id: 'inv', email: body.email }),
      [`POST /orgs/${A}/apis/${API}/roles`]: () => { throw Object.assign(new Error('x'), { status: 403, body: { error: { code: 'FORBIDDEN', message: 'Only owners and admins' } } }); },
      [`GET /orgs/${A}/apis/${API}/roles`]: { items: [{ id: 'r1', key: 'clerk' }] },
    });
    const invited = await request(app).post('/api/v1/staff/invitations').send({ email: 'n@a.gov' });
    expect(invited.status).toBe(201);
    expect(iam.request.mock.calls[0][3]).toEqual({ headers: { 'IAM-Actor-Token': 'user.jwt' } });
    const refused = await request(app).post('/api/v1/roles').send({ key: 'x', name: 'X' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toEqual({ code: 'FORBIDDEN', message: 'Only owners and admins' });
    const listed = await request(app).get('/api/v1/roles');
    expect(listed.body.items[0].key).toBe('clerk');
    expect(iam.request.mock.calls.at(-1)[3]).toEqual({ headers: {} }); // reading roles needs no admin token
  });

  it('reports IAM being down as 503', async () => {
    const iam = { request: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) };
    const app = express().use((req, _res, next) => { req.user = admin; next(); }).use('/api/v1', createStaffRouter({ iam, apiId: API, db: {} }));
    const res = await request(app).get('/api/v1/roles');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('IAM_UNAVAILABLE');
  });
});
