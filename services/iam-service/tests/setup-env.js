// Test-only values for the secrets src/ requires at import time, so the unit tests
// run without a services/iam-service/.env (as in CI). Values already in the
// environment are kept. .env itself is not loaded here: src/env.js does that, and
// several tests depend on its flags appearing only then.
import crypto from 'node:crypto';

process.env.OIDC_COOKIE_SECRET ??= 'test-oidc-cookie-secret-at-least-32-chars-long';
process.env.CLIENT_SECRET_KEY ??= crypto.randomBytes(32).toString('hex');

if (!process.env.OIDC_JWKS_JSON) {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...privateKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
  process.env.OIDC_JWKS_JSON = JSON.stringify({ keys: [jwk] });
}
