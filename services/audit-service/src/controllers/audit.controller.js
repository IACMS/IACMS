import prisma from '../config/database.js';
import { NotFoundError, ValidationError, ForbiddenError } from '../../../../shared/common/errors.js';
import EventBus from '../../../../shared/utils/eventBus.js';

const eventBus = new EventBus(process.env.KAFKA_BROKERS || 'localhost:9092', 'audit-service');

const SORT_FIELDS = new Set(['createdAt', 'action', 'entityType', 'entityId']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Build Prisma OR filters for free-text audit search (no invalid UUID `contains`). */
export function buildAuditSearchOr(q) {
  const or = [
    { action: { contains: q, mode: 'insensitive' } },
    { entityType: { contains: q, mode: 'insensitive' } },
  ];
  if (UUID_RE.test(q)) {
    or.push({ entityId: q });
    or.push({ userId: q });
  }
  return or;
}

/** Attach profile data from IACMS's local projection, never through IAM's User relation. */
async function attachProjectedUsers(logs) {
  if (!logs.length) return logs;
  const pairs = new Map();
  for (const log of logs) {
    for (const tenantId of [log.tenantId, log.relatedTenantId].filter(Boolean)) {
      if (log.userId) pairs.set(`${log.userId}:${tenantId}`, { subjectId: log.userId, tenantId });
    }
  }
  const pairRows = [...pairs.values()];
  const identities = pairRows.length
    ? (await Promise.all(Array.from({ length: Math.ceil(pairRows.length / 500) }, (_, index) =>
        prisma.identityProjection.findMany({
          where: { OR: pairRows.slice(index * 500, (index + 1) * 500) },
          select: {
            subjectId: true, tenantId: true, email: true, username: true,
            firstName: true, lastName: true, phone: true, isActive: true,
          },
        }),
      ))).flat()
    : [];
  const byKey = new Map(identities.map((identity) => [`${identity.subjectId}:${identity.tenantId}`, identity]));
  return logs.map((log) => {
    const identity = byKey.get(`${log.userId}:${log.tenantId}`)
      || byKey.get(`${log.userId}:${log.relatedTenantId}`);
    return {
      ...log,
      user: identity ? {
        id: identity.subjectId,
        tenantId: identity.tenantId,
        email: identity.email,
        username: identity.username,
        firstName: identity.firstName,
        lastName: identity.lastName,
        phone: identity.phone,
        isActive: identity.isActive,
      } : null,
    };
  });
}

async function findIdentitySubjectIds(search) {
  const rows = await prisma.identityProjection.findMany({
    where: {
      OR: [
        { email: { contains: search, mode: 'insensitive' } },
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName: { contains: search, mode: 'insensitive' } },
      ],
    },
    select: { subjectId: true },
    take: 5000,
  });
  return [...new Set(rows.map((row) => row.subjectId))];
}

function parseDate(value, endOfDay = false) {
  if (!value) return null;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return null;
  if (endOfDay && String(value).length <= 10) {
    d.setHours(23, 59, 59, 999);
  }
  return d;
}

/** Platform operators (IAM permission platform:manage_tenants) may read any agency; everyone else only their own. */
const isPlatformOperator = (req) => String(req.headers['x-user-permissions'] ?? '').split(',').includes('platform:manage_tenants');

function buildTenantScope(tenantId, callerTenant, platform = false) {
  const scope = (platform && tenantId) || callerTenant;
  if (!scope) return platform ? {} : { tenantId: '00000000-0000-0000-0000-000000000000' };
  return {
    OR: [{ tenantId: scope }, { relatedTenantId: scope }],
  };
}

export async function getAuditLogs(req, res, next) {
  try {
    const callerTenant = req.headers['x-tenant-id'] ? String(req.headers['x-tenant-id']) : null;
    const {
      tenantId,
      entityType,
      entityId,
      userId,
      action,
      startDate,
      endDate,
      search,
      sortBy,
      sortDir,
    } = req.query;

    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

    // Parse comma-separated action substrings to exclude (e.g. "login,logout,password")
    const excludeActionsRaw = req.query.excludeActions ? String(req.query.excludeActions) : '';
    const excludePatterns = excludeActionsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const where = {
      ...buildTenantScope(tenantId ? String(tenantId) : null, callerTenant, isPlatformOperator(req)),
      ...(entityType && { entityType: String(entityType) }),
      ...(entityId && { entityId: String(entityId) }),
      ...(userId && { userId: String(userId) }),
      ...(action && { action: { contains: String(action), mode: 'insensitive' } }),
      // Exclude each pattern: a row is kept only when its action does NOT contain the pattern
      ...(excludePatterns.length > 0 && {
        AND: excludePatterns.map((pattern) => ({
          NOT: { action: { contains: pattern, mode: 'insensitive' } },
        })),
      }),
    };

    const start = parseDate(startDate, false);
    const end = parseDate(endDate, true);
    if (start || end) {
      where.createdAt = {
        ...(start && { gte: start }),
        ...(end && { lte: end }),
      };
    }

    const q = typeof search === 'string' ? search.trim() : '';
    if (q) {
      const matchingSubjectIds = await findIdentitySubjectIds(q);
      const searchOr = buildAuditSearchOr(q);
      if (matchingSubjectIds.length) searchOr.push({ userId: { in: matchingSubjectIds } });
      where.AND = [
        ...(where.AND ?? []),
        { OR: searchOr },
      ];
    }

    const field = SORT_FIELDS.has(String(sortBy)) ? String(sortBy) : 'createdAt';
    const direction = String(sortDir).toLowerCase() === 'asc' ? 'asc' : 'desc';

    const [rows, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: {
          tenant: true,
          relatedTenant: true,
        },
        orderBy: { [field]: direction },
        take: limit,
        skip: offset,
      }),
      prisma.auditLog.count({ where }),
    ]);
    const logs = await attachProjectedUsers(rows);

    res.json({
      logs,
      total,
      limit,
      offset,
      sortBy: field,
      sortDir: direction,
    });
  } catch (error) {
    next(error);
  }
}

export async function getAuditLog(req, res, next) {
  try {
    const row = await prisma.auditLog.findFirst({
      where: { id: req.params.id, ...buildTenantScope(null, req.headers['x-tenant-id'], isPlatformOperator(req)) },
      include: {
        tenant: true,
        relatedTenant: true,
      },
    });
    if (!row) throw new NotFoundError('Audit log');
    const [log] = await attachProjectedUsers([row]);
    res.json({ log });
  } catch (error) {
    next(error);
  }
}

export async function createAuditLog(req, res, next) {
  try {
    // Audit rows are written by IACMS services (machine token); people read them.
    if (!req.user?.isMachine) throw new ForbiddenError('Only IACMS services may write audit logs');
    const row = await prisma.auditLog.create({
      data: req.body,
      include: {
        tenant: true,
      },
    });
    const [log] = await attachProjectedUsers([row]);
    // Audit logs are immutable, so we don't publish update events
    res.status(201).json({ log });
  } catch (error) {
    next(error);
  }
}

export async function getAuditLogsByEntity(req, res, next) {
  try {
    const { entityType, entityId } = req.params;
    const rows = await prisma.auditLog.findMany({
      where: {
        entityType,
        entityId,
        ...buildTenantScope(null, req.headers['x-tenant-id'], isPlatformOperator(req)),
      },
      include: {
        tenant: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    const logs = await attachProjectedUsers(rows);
    res.json({ logs });
  } catch (error) {
    next(error);
  }
}

export async function getCaseAuditTrail(req, res, next) {
  try {
    const callerTenant = req.headers['x-tenant-id'];
    if (!callerTenant) throw new ValidationError('x-tenant-id required');
    const { caseId } = req.params;
    const rows = await prisma.auditLog.findMany({
      where: {
        entityType: 'case',
        entityId: caseId,
        OR: [{ tenantId: callerTenant }, { relatedTenantId: callerTenant }],
      },
      include: {
        tenant: true,
        relatedTenant: true,
      },
      orderBy: { createdAt: 'asc' },
      take: Math.min(parseInt(req.query.limit, 10) || 500, 5000),
    });
    const logs = await attachProjectedUsers(rows);
    res.json({ logs });
  } catch (e) {
    next(e);
  }
}

export async function getUserAuditActions(req, res, next) {
  try {
    const callerTenant = req.headers['x-tenant-id'];
    if (!callerTenant) throw new ValidationError('x-tenant-id required');
    const { userId } = req.params;
    const { action, from, to } = req.query;
    const logs = await prisma.auditLog.findMany({
      where: {
        tenantId: callerTenant,
        userId,
        ...(action && { action }),
        ...(from || to ?
          {
            createdAt: {
              ...(from && { gte: new Date(from) }),
              ...(to && { lte: new Date(to) }),
            },
          } :
          {}),
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(parseInt(req.query.limit, 10) || 200, 2000),
      skip: parseInt(req.query.offset, 10) || 0,
    });
    res.json({ logs });
  } catch (e) {
    next(e);
  }
}

export async function exportComplianceCsv(req, res, next) {
  try {
    const callerTenant = req.headers['x-tenant-id'];
    if (!callerTenant) throw new ValidationError('x-tenant-id required');
    if (callerTenant !== req.params.tenantId) {
      return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Tenant mismatch' } });
    }
    const format = req.query.format || 'json';
    const { from, to } = req.query;
    const where = {
      OR: [{ tenantId: req.params.tenantId }, { relatedTenantId: req.params.tenantId }],
      ...(from || to ?
        {
          createdAt: {
            ...(from && { gte: new Date(from) }),
            ...(to && { lte: new Date(to) }),
          },
        } :
        {}),
    };

    const logs = await prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      take: 50000,
    });

    if (format !== 'csv') {
      return res.json({ logs });
    }

    const { csvEscape } = await import('../utils/csv.js');
    res.setHeader('Content-Type', 'text/csv');
    res.write(
      'createdAt,tenantId,relatedTenantId,entityType,entityId,action,userId\n',
    );
    for (const row of logs) {
      res.write(
        `${csvEscape(row.createdAt instanceof Date ? row.createdAt.toISOString() : '')},${csvEscape(row.tenantId)},${csvEscape(row.relatedTenantId)},${csvEscape(row.entityType)},${csvEscape(row.entityId)},${csvEscape(row.action)},${csvEscape(row.userId)}\n`,
      );
    }
    res.end();
  } catch (e) {
    next(e);
  }
}
