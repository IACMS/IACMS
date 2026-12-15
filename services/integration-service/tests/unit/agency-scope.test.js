/**
 * Integrations and webhooks belong to the caller's agency (verified IAM token): lists, reads, changes and deletes
 * of another agency's records are "not found"; ownership is never taken from the request body.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';

const db = vi.hoisted(() => {
  const model = () => ({ findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() });
  return { integration: model(), webhook: model() };
});
vi.mock('../../src/config/database.js', () => ({ default: db }));
vi.mock('../../../../shared/utils/eventBus.js', () => ({ default: class { publish = vi.fn().mockResolvedValue(); } }));
vi.mock('../../src/utils/integrationCrypto.js', () => ({ encryptSecrets: () => ({ apiKeyEnc: 'enc' }), decryptSecrets: () => ({}) }));

import integrationRoutes from '../../src/routes/integration.routes.js';
import webhookRoutes from '../../src/routes/webhook.routes.js';
import { errorHandler } from '../../../../shared/middleware/errorHandler.js';

const A = 'agency-a';
function app(user = { id: 'u1', tenantId: A, isMachine: false }, permissions = 'webhooks:manage') {
  return express()
    .use(express.json())
    .use((req, _res, next) => { req.user = user; req.headers['x-user-permissions'] = permissions; next(); })
    .use('/integrations', integrationRoutes)
    .use('/webhooks', webhookRoutes)
    .use(errorHandler);
}

describe.each([['integrations', 'integration'], ['webhooks', 'webhook']])('/%s', (path, model) => {
  beforeEach(() => vi.clearAllMocks());

  it('lists the caller\'s agency only, ignoring ?tenantId', async () => {
    db[model].findMany.mockResolvedValue([]);
    await request(app()).get(`/${path}?tenantId=other`);
    expect(db[model].findMany.mock.calls[0][0].where).toMatchObject({ tenantId: A });
  });

  it('lets platform operators list another agency', async () => {
    db[model].findMany.mockResolvedValue([]);
    await request(app(undefined, 'platform:manage_tenants')).get(`/${path}?tenantId=other`);
    expect(db[model].findMany.mock.calls[0][0].where).toMatchObject({ tenantId: 'other' });
  });

  it('treats another agency\'s record as not found, for every operation', async () => {
    db[model].findFirst.mockResolvedValue(null);
    const a = app();
    for (const r of [a => request(a).get(`/${path}/x1`), a => request(a).put(`/${path}/x1`).send({ name: 'n' }), a => request(a).delete(`/${path}/x1`)]) {
      expect((await r(a)).status).toBe(404);
    }
    expect(db[model].findFirst.mock.calls[0][0].where).toEqual({ id: 'x1', tenantId: A });
    expect(db[model].update).not.toHaveBeenCalled();
    expect(db[model].delete).not.toHaveBeenCalled();
  });

  it('takes the agency and creator from the token, never from the body', async () => {
    db[model].create.mockResolvedValue({ id: 'n1', tenantId: A });
    await request(app()).post(`/${path}`).send({ name: 'X', url: 'https://x.example', tenantId: 'other', createdBy: 'someone' });
    expect(db[model].create.mock.calls[0][0].data).toMatchObject({ tenantId: A, createdBy: 'u1' });
    db[model].findFirst.mockResolvedValue({ id: 'n1' });
    db[model].update.mockResolvedValue({ id: 'n1' });
    await request(app()).put(`/${path}/n1`).send({ name: 'Y', tenantId: 'other', createdBy: 'x' });
    expect(db[model].update.mock.calls[0][0].data).not.toHaveProperty('tenantId');
    expect(db[model].update.mock.calls[0][0].data).not.toHaveProperty('createdBy');
  });

  it('records no person as creator for machine callers', async () => {
    db[model].create.mockResolvedValue({ id: 'n2', tenantId: A });
    await request(app({ id: 'c_svc', tenantId: A, isMachine: true })).post(`/${path}`).send({ name: 'X', url: 'https://y.example' });
    expect(db[model].create.mock.calls[0][0].data.createdBy).toBeNull();
  });
});
