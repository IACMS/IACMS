/**
 * The gateway's IAM v2 wiring: one verifier, one IAM API client (the IACMS backend machine client) and the directory
 * sync for the whole process. Settings: shared/iam/config.js (IAM_ISSUER, IACMS_API_IDENTIFIER, IACMS_API_ID,
 * IAM_CLIENT_ID, IAM_CLIENT_SECRET, IAM_WEBHOOK_SECRET).
 */
import { loadIamConfig, createIamAuth, createIamClient, createDepartmentLookup, attachDepartment } from '../../../shared/iam/index.js';
import prisma from './config/database.js';
import { createDirectorySync } from './iam/directorySync.js';

export const iamConfig = loadIamConfig();

/** IAM's own API, as the IACMS backend app: permission lookups, the app directory, people and roles on behalf. */
export const iamApi = iamConfig.clientId && iamConfig.clientSecret
  ? createIamClient({
    issuer: iamConfig.issuer,
    clientId: iamConfig.clientId,
    clientSecret: iamConfig.clientSecret,
    scopes: ['iam:authz:read', 'iam:roles:write', 'iam:directory:read', 'iam:members:write'],
  })
  : null;

export const iamAuth = createIamAuth(iamConfig, { iam: iamApi });
export const departmentOf = createDepartmentLookup(prisma);
export const withDepartment = attachDepartment(departmentOf);

export const directorySync = iamApi && iamConfig.apiId ? createDirectorySync({ iam: iamApi, apiId: iamConfig.apiId, db: prisma }) : null;

/** IAM_WEBHOOK_SECRET may hold two comma-separated secrets during a rotation. */
export const webhookSecrets = String(iamConfig.webhookSecret ?? '').split(',').map((s) => s.trim()).filter(Boolean);
