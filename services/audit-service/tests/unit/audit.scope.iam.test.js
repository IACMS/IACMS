import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  auditLog: { findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0), findFirst: vi.fn(), create: vi.fn() },
  identityProjection: { findMany: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../../src/config/database.js', () => ({ default: db }));

const { getAuditLogs, getAuditLog, createAuditLog } = await import('../../src/controllers/audit.controller.js');

const req = (permissions = 'audit:read', query = {}, extra = {}) => ({ headers: { 'x-tenant-id': 'A', 'x-user-permissions': permissions }, query, params: {}, user: { id: 'u', tenantId: 'A', isMachine: false }, ...extra });
const res = () => ({ json: vi.fn(), status: vi.fn().mockReturnThis() });

describe('audit reads are scoped to the caller\'s agency', () => {
  beforeEach(() => vi.clearAllMocks());

  it('ignores ?tenantId for agency staff and honours it for platform operators', async () => {
    await getAuditLogs(req('audit:read', { tenantId: 'B' }), res(), vi.fn());
    expect(JSON.stringify(db.auditLog.findMany.mock.calls[0][0].where)).toContain('"A"');
    expect(JSON.stringify(db.auditLog.findMany.mock.calls[0][0].where)).not.toContain('"B"');
    await getAuditLogs(req('platform:manage_tenants', { tenantId: 'B' }), res(), vi.fn());
    expect(JSON.stringify(db.auditLog.findMany.mock.calls[1][0].where)).toContain('"B"');
  });

  it('reads one entry only within the agency', async () => {
    db.auditLog.findFirst.mockResolvedValue(null);
    const next = vi.fn();
    await getAuditLog(req('audit:read', {}, { params: { id: 'x' } }), res(), next);
    expect(db.auditLog.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'x', OR: [{ tenantId: 'A' }, { relatedTenantId: 'A' }] });
    expect(next.mock.calls[0][0].statusCode).toBe(404);
  });

  it('lets only IACMS services write entries over HTTP', async () => {
    const next = vi.fn();
    await createAuditLog(req('audit:read', {}, { body: { action: 'x' } }), res(), next);
    expect(next.mock.calls[0][0].statusCode).toBe(403);
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
});
