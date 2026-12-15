/**
 * The gateway's IAM v2 wiring: one verifier and permission lookup for the whole process.
 * Settings: shared/iam/config.js (IAM_ISSUER, IACMS_API_IDENTIFIER, IACMS_API_ID, IAM_CLIENT_ID, IAM_CLIENT_SECRET).
 */
import { loadIamConfig, createIamAuth, createDepartmentLookup, attachDepartment } from '../../../shared/iam/index.js';
import prisma from './config/database.js';

export const iamConfig = loadIamConfig();
export const iamAuth = createIamAuth(iamConfig);
export const departmentOf = createDepartmentLookup(prisma);
export const withDepartment = attachDepartment(departmentOf);
