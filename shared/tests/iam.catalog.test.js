import { describe, it, expect } from 'vitest';
import { permissions, templates } from '../../scripts/iam/catalog.js';

// IAM's rules (iam-backend src/domain/catalog.js).
const PERMISSION_KEY = /^[a-z0-9][a-z0-9:._-]{0,127}$/;
const ROLE_KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;

describe('IACMS permission catalogue', () => {
  const keys = permissions.map((p) => p.key);

  it('uses keys IAM accepts, each once', () => {
    for (const key of keys) expect(key).toMatch(PERMISSION_KEY);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('has templates with valid keys that only use published permissions', () => {
    expect(new Set(templates.map((t) => t.key)).size).toBe(templates.length);
    for (const t of templates) {
      expect(t.key).toMatch(ROLE_KEY);
      expect(t.permissions.length).toBeGreaterThan(0);
      for (const p of t.permissions) expect(keys).toContain(p);
    }
  });

  it('keeps platform permissions out of agency roles', () => {
    for (const t of templates.filter((x) => x.key !== 'platform_operator')) {
      expect(t.permissions.some((p) => p.startsWith('platform:'))).toBe(false);
    }
  });
});
