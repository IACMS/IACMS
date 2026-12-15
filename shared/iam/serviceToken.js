/**
 * Machine tokens for calls between IACMS services and from workers. The IACMS backend client asks IAM for an
 * access token for the IACMS API itself (client_credentials, `resource` = the IACMS API identifier); the receiving
 * service verifies it like any other token. Its `sub` is the client id and its permissions are the client's machine
 * roles in the operator organization.
 *
 *   const serviceToken = createServiceTokenSource(loadIamConfig(process.env, { requireClient: true }));
 *   await fetch(url, { headers: { authorization: `Bearer ${await serviceToken()}` } });
 */
export function createServiceTokenSource({ issuer, audience, clientId, clientSecret, scopes = [] }, { fetchImpl = fetch } = {}) {
  let cached = null;
  let pending = null;
  let tokenEndpoint = null;

  async function endpoint() {
    if (tokenEndpoint) return tokenEndpoint;
    const res = await fetchImpl(`${issuer}/.well-known/openid-configuration`);
    if (!res.ok) throw new Error(`IAM discovery failed (${res.status})`);
    tokenEndpoint = (await res.json()).token_endpoint;
    return tokenEndpoint;
  }

  async function fetchToken() {
    const body = new URLSearchParams({ grant_type: 'client_credentials', resource: audience });
    if (scopes.length) body.set('scope', scopes.join(' '));
    const res = await fetchImpl(await endpoint(), {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`IAM token request failed: ${data.error ?? res.status}`), { status: res.status, body: data });
    cached = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
    return cached.value;
  }

  return async function serviceToken() {
    if (cached && cached.expiresAt > Date.now() + 30_000) return cached.value;
    pending ??= fetchToken().finally(() => { pending = null; });
    return pending;
  };
}
