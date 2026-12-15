/**
 * A stand-in IAM for service tests: answers discovery and JWKS for `issuer` through globalThis.fetch (other URLs
 * pass through) and signs access tokens for the IACMS API like IAM does (RS256, typ at+jwt).
 *
 *   const iam = await installTestIssuer();                       // issuer http://iam.test (the services' test env)
 *   const token = await iam.sign({ sub: USER, org_id: AGENCY, permissions: ['cases:read'] });
 */
import { generateKeyPair, exportJWK, SignJWT } from 'jose';

export async function installTestIssuer({ issuer = 'http://iam.test', audience = 'https://api.iacms.test' } = {}) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const original = globalThis.fetch;
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return json({ issuer, jwks_uri: `${issuer}/jwks`, token_endpoint: `${issuer}/token` });
    }
    if (url === `${issuer}/jwks`) return json({ keys: [jwk] });
    return original(input, init);
  };

  async function sign(claims = {}, { expiresIn = '10m', typ = 'at+jwt', aud = audience } = {}) {
    const { sub = 'user-1', ...rest } = claims;
    return new SignJWT({ client_id: 'iacms-web', roles: [], permissions: [], ...rest })
      .setProtectedHeader({ alg: 'RS256', typ, kid: 'test-key' })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(privateKey);
  }

  return { issuer, audience, sign, restore: () => { globalThis.fetch = original; } };
}
