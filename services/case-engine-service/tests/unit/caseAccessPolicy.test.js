import { describe, it, expect } from 'vitest';
import { userHasTenantWideCaseAccess } from '../../src/security/caseAccessPolicy.js';

describe('agency-wide case access (IAM permission, not a role name)', () => {
  it('needs cases:admin from the verified token', () => {
    expect(userHasTenantWideCaseAccess('cases:read,cases:admin')).toBe(true);
    expect(userHasTenantWideCaseAccess(['cases:*'])).toBe(true);
    expect(userHasTenantWideCaseAccess('cases:read,cases:update')).toBe(false);
    expect(userHasTenantWideCaseAccess(undefined)).toBe(false);
    expect(userHasTenantWideCaseAccess('tenant_admin')).toBe(false);
  });
});
