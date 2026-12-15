import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createIamAuth, hasPermission, stripIdentityHeaders } from '../iam/auth.js';
import { loadIamConfig } from '../iam/config.js';
import { createServiceTokenSource } from '../iam/serviceToken.js';
import { createDepartmentLookup } from '../iam/directory.js';

const AUDIENCE = 'https://api.iacms.test';
let server;
let issuer;
let privateKey;
let otherKey;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  ({ privateKey: otherKey } = await generateKeyPair('RS256'));
  const pub = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/.well-known/openid-configuration') {
      return res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks`, token_endpoint: `${issuer}/token` }));
    }
    if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [pub] }));
    res.statusCode = 404;
    return res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((r) => server.close(r)));

function sign(claims = {}, { typ = 'at+jwt', aud = AUDIENCE, exp = '5m', key = privateKey, iss = issuer } = {}) {
  return new SignJWT({ scope: 'cases:read', roles: ['case_manager'], permissions: ['cases:read', 'cases:update'], org_id: 'org-1', client_id: 'web', ...claims })
    .setProtectedHeader({ alg: 'RS256', typ, kid: 'k1' })
    .setIssuer(iss)
    .setAudience(aud)
    .setSubject(claims.sub ?? 'user-1')
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(key);
}

function mockRes() {
  const res = { statusCode: 200, body: undefined, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.set = (k, v) => { res.headers[k.toLowerCase()] = v; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

async function run(mw, headers = {}) {
  const req = { path: '/x', headers: { ...headers } };
  const res = mockRes();
  const next = vi.fn();
  await mw(req, res, next);
  return { req, res, next };
}

const auth = () => createIamAuth({ issuer, audience: AUDIENCE });
const bearer = (t) => ({ authorization: `Bearer ${t}` });

describe('shared/iam authenticate', () => {
  it('accepts an IAM access token for the IACMS API and maps the claims', async () => {
    const { req, next } = await run(auth().authenticate(), bearer(await sign()));
    expect(next).toHaveBeenCalledWith();
    expect(req.user).toMatchObject({ id: 'user-1', tenantId: 'org-1', roles: ['case_manager'], permissions: ['cases:read', 'cases:update'], scopes: ['cases:read'], clientId: 'web', isMachine: false });
    expect(req.auth).toBe(req.user);
  });

  it.each([
    ['another audience', { aud: 'https://other.example' }],
    ['an ID token (typ JWT)', { typ: 'JWT' }],
    ['an expired token', { exp: Math.floor(Date.now() / 1000) - 60 }],
    ['another issuer', { iss: 'https://evil.example' }],
  ])('refuses %s with 401', async (_name, opts) => {
    const { res, next } = await run(auth().authenticate(), bearer(await sign({}, opts)));
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('refuses a token signed with an unknown key', async () => {
    const { res } = await run(auth().authenticate(), bearer(await sign({}, { key: otherKey })));
    expect(res.statusCode).toBe(401);
  });

  it('answers 401 without a token, or continues anonymously when optional', async () => {
    expect((await run(auth().authenticate())).res.statusCode).toBe(401);
    const optional = await run(auth().authenticate({ optional: true }));
    expect(optional.next).toHaveBeenCalledWith();
    expect(optional.req.user).toBeUndefined();
  });

  it('removes caller-supplied identity headers, with or without a token', async () => {
    const spoof = { 'x-user-id': 'admin', 'x-tenant-id': 'other', 'x-user-permissions': '*', 'x-department-id': 'd', 'x-internal-service-token': 't', 'x-api-key-id': 'k', 'x-request-id': 'keep' };
    const anon = await run(auth().authenticate({ optional: true }), spoof);
    expect(Object.keys(anon.req.headers)).toEqual(['x-request-id']);
    const signed = await run(auth().authenticate(), { ...spoof, ...bearer(await sign()) });
    expect(signed.req.headers['x-user-id']).toBeUndefined();
    expect(signed.req.user.id).toBe('user-1');
  });

  it('refuses a token without an agency unless allowed', async () => {
    const token = await sign({ org_id: undefined });
    expect((await run(auth().authenticate(), bearer(token))).res.body.error.code).toBe('NO_AGENCY');
    expect((await run(auth().authenticate({ allowNoTenant: true }), bearer(token))).req.user.tenantId).toBeNull();
  });

  it('marks machine tokens (sub = client_id)', async () => {
    const { req } = await run(auth().authenticate(), bearer(await sign({ sub: 'svc', client_id: 'svc', roles: [], permissions: ['cases:read'] })));
    expect(req.user).toMatchObject({ id: 'svc', clientId: 'svc', isMachine: true });
  });

  it('resolves permissions_ref through IAM, and answers 503 when that fails', async () => {
    const token = await sign({ permissions: undefined, roles: undefined, permissions_ref: true });
    const lookup = vi.fn().mockResolvedValue({ roles: ['admin'], permissions: ['cases:delete'] });
    const ok = await run(createIamAuth({ issuer, audience: AUDIENCE }, { lookup }).authenticate(), bearer(token));
    expect(lookup).toHaveBeenCalledWith('user-1', 'org-1');
    expect(ok.req.user.permissions).toEqual(['cases:delete']);
    const failing = await run(createIamAuth({ issuer, audience: AUDIENCE }, { lookup: vi.fn().mockRejectedValue(new Error('down')) }).authenticate(), bearer(token));
    expect(failing.res.statusCode).toBe(503);
    const unconfigured = await run(auth().authenticate(), bearer(token));
    expect(unconfigured.res.statusCode).toBe(503);
  });
});

describe('shared/iam requirePermission / requireScope', () => {
  const user = (permissions, scopes = []) => ({ headers: {}, user: { permissions, scopes } });
  it('allows any of the listed permissions and refuses otherwise', () => {
    const { requirePermission } = auth();
    for (const [perms, needed, allowed] of [[['cases:read'], 'cases:read', true], [['cases:read'], ['cases:update', 'cases:read'], true], [['cases:*'], 'cases:close', true], [['audit:read'], 'cases:read', false]]) {
      const res = mockRes();
      const next = vi.fn();
      requirePermission(needed)(user(perms), res, next);
      expect(next.mock.calls.length === 1).toBe(allowed);
      if (!allowed) expect(res.statusCode).toBe(403);
    }
  });
  it('checks scopes', () => {
    const res = mockRes();
    const next = vi.fn();
    auth().requireScope('cases:read')(user([], ['cases:write']), res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.error.code).toBe('INSUFFICIENT_SCOPE');
  });
  it('hasPermission keeps the v1 wildcard rules', () => {
    expect(hasPermission(['*'], 'x:y')).toBe(true);
    expect(hasPermission(['admin:*'], 'x:y')).toBe(true);
    expect(hasPermission(['cases:*'], 'cases:read')).toBe(true);
    expect(hasPermission(['cases:*'], 'audit:read')).toBe(false);
    expect(hasPermission(undefined, 'x')).toBe(false);
  });
  it('stripIdentityHeaders leaves other headers', () => {
    const req = { headers: { 'x-tenant-code': 'A', 'x-must-change-password': 'true', accept: 'json' } };
    stripIdentityHeaders(req);
    expect(req.headers).toEqual({ accept: 'json' });
  });
});

describe('shared/iam config', () => {
  it('requires the issuer and audience, and the client when asked', () => {
    expect(() => loadIamConfig({})).toThrow(/IAM_ISSUER, IACMS_API_IDENTIFIER/);
    expect(loadIamConfig({ IAM_ISSUER: 'http://iam/', IACMS_API_IDENTIFIER: 'a' }).issuer).toBe('http://iam');
    expect(() => loadIamConfig({ IAM_ISSUER: 'x', IACMS_API_IDENTIFIER: 'a' }, { requireClient: true })).toThrow(/IAM_CLIENT_ID/);
  });
});

describe('shared/iam service tokens', () => {
  it('asks once for concurrent callers and caches until near expiry', async () => {
    const fetchImpl = vi.fn(async (url, init) => {
      if (String(url).endsWith('/openid-configuration')) return { ok: true, json: async () => ({ token_endpoint: 'http://iam/token' }) };
      expect(init.body.get('resource')).toBe(AUDIENCE);
      expect(init.body.get('grant_type')).toBe('client_credentials');
      return { ok: true, json: async () => ({ access_token: 'tok', expires_in: 600 }) };
    });
    const source = createServiceTokenSource({ issuer: 'http://iam', audience: AUDIENCE, clientId: 'c', clientSecret: 's' }, { fetchImpl });
    expect(await Promise.all([source(), source()])).toEqual(['tok', 'tok']);
    expect(await source()).toBe('tok');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('reports a refused token request', async () => {
    const fetchImpl = vi.fn(async (url) => (String(url).endsWith('/openid-configuration')
      ? { ok: true, json: async () => ({ token_endpoint: 't' }) }
      : { ok: false, status: 400, json: async () => ({ error: 'invalid_target' }) }));
    await expect(createServiceTokenSource({ issuer: 'i', audience: 'a', clientId: 'c', clientSecret: 's' }, { fetchImpl })()).rejects.toThrow(/invalid_target/);
  });
});

describe('shared/iam department lookup', () => {
  it('reads the directory once per ttl and ignores inactive rows', async () => {
    const findUnique = vi.fn()
      .mockResolvedValueOnce({ departmentId: 'd1', isActive: true, deletedAt: null })
      .mockResolvedValueOnce({ departmentId: 'd2', isActive: false, deletedAt: null });
    const departmentOf = createDepartmentLookup({ identityProjection: { findUnique } });
    expect(await departmentOf('u', 't')).toBe('d1');
    expect(await departmentOf('u', 't')).toBe('d1');
    expect(await departmentOf('u2', 't')).toBeNull();
    expect(await departmentOf(null, 't')).toBeNull();
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});

describe('shared/iam iamServiceAuth (services)', () => {
  it('writes identity headers only from the verified token, with the department', async () => {
    const { iamServiceAuth } = await import('../iam/service.js');
    const mw = iamServiceAuth({ env: { IAM_ISSUER: issuer, IACMS_API_IDENTIFIER: AUDIENCE }, deps: { departmentOf: async () => 'dept-9' } });
    const { req, next } = await run(mw, { ...bearer(await sign()), 'x-user-id': 'spoofed', 'x-department-id': 'spoofed', 'x-user-roles': 'admin' });
    expect(next).toHaveBeenCalledWith();
    expect(req.headers).toMatchObject({ 'x-user-id': 'user-1', 'x-tenant-id': 'org-1', 'x-department-id': 'dept-9', 'x-user-roles': 'case_manager', 'x-user-permissions': 'cases:read,cases:update' });
  });

  it('refuses requests without a token, but serves health checks (headers stripped)', async () => {
    const { iamServiceAuth } = await import('../iam/service.js');
    const mw = iamServiceAuth({ env: { IAM_ISSUER: issuer, IACMS_API_IDENTIFIER: AUDIENCE } });
    expect((await run(mw, { 'x-user-id': 'a', 'x-tenant-id': 'b' })).res.statusCode).toBe(401);
    const req = { path: '/health', headers: { 'x-user-id': 'a' } };
    const next = vi.fn();
    mw(req, mockRes(), next);
    expect(next).toHaveBeenCalled();
    expect(req.headers['x-user-id']).toBeUndefined();
  });
});
