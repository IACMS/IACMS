// Vendored from IACMS/iam-backend sdk/node/iam.js (commit 4971bee). Keep in sync; do not edit here.
/**
 * IAM Node snippets for apps (P5.7). One file, one dependency (`jose`); copy it into your app or import it.
 *
 *   const iam = createIamClient({ issuer, clientId, clientSecret });            // your app's M2M client
 *   const verifyToken = createVerifier({ issuer, audience: API_IDENTIFIER });  // user/machine tokens for your API
 *   app.get('/items', requirePermission('items:read', { verifyToken, iam, apiId }), handler);
 *   await syncCatalog(iam, apiId, { permissions, templates });                 // on deploy / startup
 *   verifyWebhook(secret, req.get('IAM-Signature'), rawBody);                  // webhook receiver
 *
 * Tokens for your API are JWTs (`typ: at+jwt`, exactly one `aud`) with `sub`, `org_id`, `roles`, `permissions`; when a
 * user has many permissions the token carries `permissions_ref: true` instead, and `requirePermission` asks IAM
 * (`GET /api/v1/authz/permissions`, scope iam:authz:read) — cached for 30 s.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const discoveryCache = new Map();
async function discover(issuer, fetchImpl = fetch) {
  if (!discoveryCache.has(issuer)) {
    discoveryCache.set(issuer, fetchImpl(`${issuer}/.well-known/openid-configuration`).then(async (res) => {
      if (!res.ok) throw new Error(`IAM discovery failed (${res.status})`);
      return res.json();
    }).catch((err) => { discoveryCache.delete(issuer); throw err; }));
  }
  return discoveryCache.get(issuer);
}

/**
 * Verifies access tokens for your API. Returns the claims, or throws (jose errors) when invalid. A DPoP-bound token
 * (`cnf.jkt`) is refused: it is only valid together with a DPoP proof, which this helper does not verify.
 */
export function createVerifier({ issuer, audience, clockTolerance = 5 }) {
  let jwks;
  return async function verifyToken(token) {
    jwks ??= createRemoteJWKSet(new URL((await discover(issuer)).jwks_uri));
    const { payload } = await jwtVerify(token, jwks, { issuer, audience, typ: 'at+jwt', algorithms: ['RS256', 'PS256', 'ES256'], clockTolerance });
    if (payload.cnf) throw new Error('DPoP-bound access token: verify its DPoP proof (not supported by createVerifier)');
    return payload;
  };
}

/**
 * Your app's machine client for IAM's own API (catalogue sync, authz lookups, role management).
 * `request(method, path, body?, { headers })` calls `${issuer}/api/v1${path}` with a cached client_credentials token.
 */
export function createIamClient({ issuer, clientId, clientSecret, apiAudience = `${issuer}/api`, scopes = ['iam:catalog:write', 'iam:authz:read', 'iam:roles:write'], fetchImpl = fetch }) {
  let cached = null;
  async function token() {
    if (cached && cached.expiresAt > Date.now() + 30_000) return cached.value;
    const { token_endpoint: endpoint } = await discover(issuer, fetchImpl);
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', resource: apiAudience, scope: scopes.join(' ') }),
    });
    const body = await res.json();
    if (!res.ok) throw Object.assign(new Error(`IAM token request failed: ${body.error}`), { status: res.status, body });
    cached = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return cached.value;
  }
  async function request(method, path, body, { headers = {} } = {}) {
    const res = await fetchImpl(`${issuer}/api/v1${path}`, {
      method, headers: { authorization: `Bearer ${await token()}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined,
    });
    const data = res.status === 204 ? null : await res.json();
    if (!res.ok) throw Object.assign(new Error(data?.error?.message ?? `IAM API ${res.status}`), { status: res.status, body: data });
    return data;
  }
  return { token, request };
}

/** Roles and permissions of a user in an organization for your API (cached 30 s per user and organization). */
export function createPermissionLookup(iam, { apiId, ttlMs = 30_000 }) {
  const cache = new Map();
  return async function lookup(sub, orgId) {
    const key = `${sub}:${orgId}`;
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    const value = await iam.request('GET', `/authz/permissions?${new URLSearchParams({ sub, org_id: orgId, api_id: apiId })}`);
    cache.set(key, { value, until: Date.now() + ttlMs });
    if (cache.size > 10_000) cache.delete(cache.keys().next().value);
    return value;
  };
}

/**
 * Express middleware: a valid token for your API holding `permission` (directly or via `permissions_ref`).
 * Sets `req.auth = { sub, orgId, roles, permissions, claims }`. 401 without a valid token, 403 without the permission.
 */
export function requirePermission(permission, { verifyToken, iam, apiId, lookup = iam && createPermissionLookup(iam, { apiId }) }) {
  return async function permissionCheck(req, res, next) {
    const [scheme, token] = String(req.headers.authorization ?? '').split(' ');
    let claims;
    try {
      if (!/^bearer$/i.test(scheme) || !token) throw new Error('missing token');
      claims = await verifyToken(token);
    } catch {
      return res.status(401).set('WWW-Authenticate', 'Bearer error="invalid_token"').json({ error: 'invalid_token' });
    }
    try {
      let { roles = [], permissions = [] } = claims;
      if (claims.permissions_ref) {
        if (!lookup) throw new Error('permissions_ref needs an IAM client for lookups');
        ({ roles, permissions } = await lookup(claims.sub, claims.org_id));
      }
      req.auth = { sub: claims.sub, orgId: claims.org_id ?? null, roles, permissions, claims };
      if (!permissions.includes(permission)) return res.status(403).json({ error: 'insufficient_permission', permission });
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Publishes your API's permission catalogue and role templates (idempotent; run on every deploy). With
 * `dryRun: true` nothing changes and the reports show what would (including roles that would lose permissions).
 * Templates are checked against the published catalogue, so a dry run previews them only when the catalogue would
 * not gain permissions (`roleTemplates: null` otherwise).
 */
export async function syncCatalog(iam, apiId, { permissions, templates, dryRun = false }) {
  const q = dryRun ? '?dry_run=true' : '';
  const catalog = await iam.request('PUT', `/apis/${apiId}/permissions${q}`, { permissions });
  const preview = !dryRun || !catalog.added.length;
  const roleTemplates = templates && preview ? await iam.request('PUT', `/apis/${apiId}/role-templates${q}`, { templates }) : null;
  return { catalog, roleTemplates };
}

/**
 * Checks an IAM webhook: `IAM-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` (several v1 values
 * during a secret rotation). Use the RAW body (e.g. express.raw()), not re-serialized JSON.
 */
export function verifyWebhook(secret, header, rawBody, { toleranceS = 300, now = Math.floor(Date.now() / 1000) } = {}) {
  const parts = String(header ?? '').split(',').map((p) => p.trim().split('='));
  const t = Number(parts.find(([k]) => k === 't')?.[1]);
  if (!Number.isInteger(t) || Math.abs(now - t) > toleranceS) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest();
  return parts.filter(([k]) => k === 'v1').some(([, v]) => {
    const given = Buffer.from(String(v ?? ''), 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
