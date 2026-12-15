import express from 'express';
import { authenticateAdminRequest } from '../middleware/admin-auth.middleware.js';

const router = express.Router();

export function getAllowedActions(scope) {
  if (scope?.type === 'platform') {
    return [
      '*',
      'manage:all',
      'manage:organizations',
      'manage:clients',
      'manage:providers',
      'manage:identities',
      'manage:roles',
      'manage:api_keys',
      'manage:tenants',
      'manage:users',
    ];
  }
  return [
    'read:organizations',
    'update:organization',
    'manage:clients',
    'read:providers',
    'manage:identities',
    'manage:roles',
    'manage:api_keys',
    'manage:users',
  ];
}

router.get('/', authenticateAdminRequest, (req, res) => {
  const scope = req.iamAdminScope || { type: 'organization', organizationIds: [], tenantId: null };
  res.json({
    user: {
      id: req.user?.id || null,
      email: req.user?.email || null,
      username: req.user?.username || null,
      firstName: req.user?.firstName || null,
      lastName: req.user?.lastName || null,
    },
    scope: {
      type: scope.type,
      organizationIds: scope.organizationIds || [],
      tenantId: scope.tenantId || null,
    },
    allowedActions: getAllowedActions(scope),
  });
});

export default router;
