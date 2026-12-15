/**
 * Guards the IAM v2 migration: the gateway has no identity of its own anymore (no sessions, no signing secret,
 * no internal token, no identity headers). See docs/IAM_V2_INTEGRATION_PLAN.md.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === 'generated' || name === '__tests__') return [];
    if (statSync(full).isDirectory()) return sources(full);
    return name.endsWith('.js') ? [full] : [];
  });
}

describe('api-gateway trusts IAM v2 only', () => {
  it('has no session or token-signing dependencies', () => {
    const { dependencies } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    for (const dep of ['express-session', 'connect-redis', 'cookie-parser', 'jsonwebtoken', 'redis']) {
      expect(dependencies).not.toHaveProperty(dep);
    }
  });

  it.each([
    ['a JWT signing secret', /JWT_SECRET|SESSION_SECRET/],
    ['the internal service token', /INTERNAL_SERVICE_TOKEN|x-internal-service-token/i],
    ['identity headers', /['"`]x-(user|tenant)-[a-z]+['"`]/i],
    ['the v1 identity service', /IAM_SERVICE_URL|AUTH_SERVICE_URL|iam-service/],
  ])('does not use %s', (_what, pattern) => {
    const offenders = sources(join(root, 'src')).filter((f) => pattern.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
