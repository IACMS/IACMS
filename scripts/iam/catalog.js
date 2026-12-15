/**
 * The IACMS permission catalogue and default role templates, published to IAM on every deploy
 * (scripts/iam/sync-catalog.js). IAM is the only place roles and their permissions live; agencies create their roles
 * from these templates and may combine the published permissions differently.
 *
 * Keys are `resource:action`, lowercase (IAM's rule). They are the strings the gateway's ROUTE_PERMISSIONS and the
 * web client check. Changing or removing a key removes it from every agency role that used it: run the sync with
 * --dry-run first and read `affectedRoles`.
 */
export const permissions = [
  { key: 'cases:create', description: 'Create new cases' },
  { key: 'cases:read', description: 'View cases' },
  { key: 'cases:update', description: 'Update cases' },
  { key: 'cases:delete', description: 'Delete cases' },
  { key: 'cases:assign', description: 'Assign cases to staff' },
  { key: 'cases:close', description: 'Close cases' },
  { key: 'cases:admin', description: 'Agency-wide case administration (all cases of the agency, registrar edits)' },
  { key: 'users:read', description: 'View the agency staff directory' },
  { key: 'users:create', description: 'Invite staff to the agency' },
  { key: 'users:update', description: 'Change staff departments and status' },
  { key: 'users:delete', description: 'Remove staff from the agency' },
  { key: 'roles:read', description: 'View the agency roles' },
  { key: 'roles:create', description: 'Create agency roles' },
  { key: 'roles:update', description: 'Change agency roles' },
  { key: 'roles:delete', description: 'Delete agency roles' },
  { key: 'roles:assign', description: 'Assign roles to staff' },
  { key: 'workflows:create', description: 'Create workflows' },
  { key: 'workflows:read', description: 'View workflows' },
  { key: 'workflows:update', description: 'Update workflows' },
  { key: 'workflows:delete', description: 'Delete workflows' },
  { key: 'audit:read', description: 'View audit logs' },
  { key: 'tenants:read', description: 'View agency details' },
  { key: 'tenants:update', description: 'Update agency settings, branding and departments' },
  { key: 'platform:manage_tenants', description: 'Operate the IACMS platform (all agencies)' },
  { key: 'referrals:read', description: 'View referrals involving the agency' },
  { key: 'referrals:create', description: 'Create outbound case referrals' },
  { key: 'referrals:update', description: 'Accept or reject incoming referrals' },
  { key: 'file:read', description: 'View and download files' },
  { key: 'file:upload', description: 'Upload files' },
  { key: 'file:delete', description: 'Delete files' },
  { key: 'file:admin', description: 'Cross-service file administration' },
  { key: 'webhooks:read', description: 'View the agency outbound webhooks' },
  { key: 'webhooks:manage', description: 'Create, change and delete the agency outbound webhooks' },
];

const all = permissions.map((p) => p.key);
const without = (...excluded) => all.filter((k) => !excluded.some((e) => (e.endsWith(':*') ? k.startsWith(e.slice(0, -1)) : k === e)));

export const templates = [
  {
    key: 'agency_admin',
    name: 'Agency administrator',
    description: 'Runs the agency in IACMS: staff, roles, departments, workflows, settings and all cases',
    permissions: without('platform:*', 'file:admin'),
  },
  {
    key: 'case_manager',
    name: 'Case manager',
    description: 'Manages cases and assignments',
    permissions: [
      'cases:create', 'cases:read', 'cases:update', 'cases:assign', 'cases:close',
      'users:read', 'workflows:read', 'audit:read', 'tenants:read',
      'referrals:read', 'referrals:create', 'referrals:update',
      'file:read', 'file:upload', 'file:delete',
    ],
  },
  {
    key: 'intake_specialist',
    name: 'Intake specialist',
    description: 'Creates cases and prepares intake packages for review',
    permissions: [
      'cases:create', 'cases:read', 'cases:update', 'users:read', 'workflows:read', 'tenants:read',
      'referrals:read', 'referrals:create', 'referrals:update',
      'file:read', 'file:upload', 'file:delete',
    ],
  },
  {
    key: 'viewer',
    name: 'Viewer',
    description: 'Read-only access to cases',
    permissions: ['cases:read', 'users:read', 'workflows:read', 'tenants:read', 'referrals:read', 'file:read'],
  },
  {
    key: 'platform_operator',
    name: 'Platform operator',
    description: 'IACMS operator staff: all agencies, platform settings (operator organization only)',
    permissions: without('cases:*', 'workflows:*', 'referrals:*'),
  },
];
