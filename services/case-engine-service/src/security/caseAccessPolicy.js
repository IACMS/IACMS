/**
 * Central case visibility: agency admins (`cases:admin`) see all cases of the agency; others see assigned or created.
 */

import { ValidationError, NotFoundError } from '../../../../shared/common/errors.js';
import {
  readableCaseConditions,
  incomingReferralReadableCondition,
} from '../utils/tenant-scope.js';

/**
 * Agency-wide case visibility: the `cases:admin` permission from the caller's IAM token (the agency_admin role
 * template has it). Platform operators are not expanded here by design.
 * `permissions` is the verified `x-user-permissions` header (comma-separated) or an array.
 */
export function userHasTenantWideCaseAccess(permissions) {
  const list = Array.isArray(permissions) ? permissions : String(permissions ?? '').split(',').map((p) => p.trim());
  return list.includes('cases:admin') || list.includes('cases:*') || list.includes('*');
}

export const permissionsOf = (req) => req.headers['x-user-permissions'];

export async function findCaseForUser(prisma, { tenantId, userId, caseId, include, select, permissions }) {
  if (!tenantId || !userId) {
    throw new ValidationError('Tenant ID and User ID are required in headers');
  }
  const isAdmin = userHasTenantWideCaseAccess(permissions);
  const visibility = readableCaseConditions(tenantId);

  const where = isAdmin
    ? { id: caseId, ...visibility }
    : {
        id: caseId,
        ...visibility,
        AND: [
          {
            OR: [
              { assignedTo: userId },
              { createdBy: userId },
              { tenantId },
              { currentTenantId: tenantId },
              { originatingTenantId: tenantId },
              incomingReferralReadableCondition(tenantId),
            ],
          },
        ],
      };

  const opts = { where };
  if (include) opts.include = include;
  if (select) opts.select = select;
  return prisma.case.findFirst(opts);
}

export async function assertCaseReadable(prisma, req, caseId, options) {
  const tenantId = req.headers['x-tenant-id'];
  const userId = req.headers['x-user-id'];
  const include = options?.include;
  const select = options?.select;
  const row = await findCaseForUser(prisma, { tenantId, userId, caseId, include, select, permissions: permissionsOf(req) });
  if (!row) throw new NotFoundError('Case');
  return row;
}

export async function assertCaseMutable(prisma, req, caseId, options) {
  return assertCaseReadable(prisma, req, caseId, options);
}

/** Steps where non-admins may edit case metadata (aligned with intake / draft). */
export const REGISTRAR_EDITABLE_STEP_KEYS = new Set(['intake', 'draft']);

/**
 * Non–tenant-admins may only patch profile fields on early steps.
 */
export async function assertRegistrarMetadataEditAllowed(prisma, req, caseRow) {
  const isAdmin = userHasTenantWideCaseAccess(permissionsOf(req));
  if (isAdmin) return;

  if (!caseRow.currentStepId) {
    throw new ValidationError('Case has no current step; metadata edit is not allowed');
  }
  const step = await prisma.workflowStep.findFirst({
    where: { id: caseRow.currentStepId },
    select: { key: true },
  });
  const key = step?.key || '';
  if (!REGISTRAR_EDITABLE_STEP_KEYS.has(key)) {
    throw new ValidationError(
      'Case metadata can only be edited during intake/draft steps unless you are a tenant administrator'
    );
  }
}
