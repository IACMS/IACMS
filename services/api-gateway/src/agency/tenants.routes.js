/**
 * /api/v1/tenants — the IACMS agency record (an agency is an IAM organization; `tenants.id` = its `org_id`).
 *
 *   GET    /                         agencies: all for platform operators, otherwise the caller's own
 *   GET    /validate/:code           look an active agency up by its short code (referrals)
 *   GET    /:id                      agency record with branding (own agency, or platform)
 *   PATCH  /:id/config               branding and letter settings            (tenants:update)
 *   POST   /:id/logo                 upload the logo (png, jpeg, webp ≤ 5 MB) (tenants:update)
 *   GET    /:id/departments          departments (any active agency: referrals pick the receiving department)
 *   POST   /:id/departments          { code, name, description? }             (tenants:update, own agency)
 *   PATCH  /:id/departments/:deptId  { name?, description?, isActive? }        (tenants:update, own agency)
 *   DELETE /:id/departments/:deptId  deactivates (cases keep pointing at it)  (tenants:update, own agency)
 *
 * Creating agencies and approving them is IAM's job (organizations + IACMS API subscriptions); there is no
 * registration here. Uploaded logos are served publicly by `logoAssets` (branding shown before sign-in).
 */
import express, { Router } from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import prisma from '../config/database.js';
import {
  wrap, configOf, recordAudit, assertAgencyAccess, requirePermission, isPlatformOperator, agencyErrors,
  NotFoundError, ValidationError,
} from './common.js';
import { pickTenantConfigResponse, validateTenantConfigPatch } from './tenantConfig.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOGO_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
const DEPARTMENT_CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/;

export const assetRoot = () => path.resolve(process.env.TENANT_ASSETS_DIR || path.join(process.cwd(), 'uploads'));

/** Public: GET /api/v1/tenants/assets/tenants/:tenantId/logo.<ext> (mounted before authentication). */
export function logoAssets() {
  const router = Router();
  router.use('/tenants/:tenantId', (req, res, next) => (UUID.test(req.params.tenantId) ? next() : res.status(404).end()));
  router.use(express.static(assetRoot(), { index: false, dotfiles: 'deny', fallthrough: false, maxAge: '1h' }));
  router.use((err, _req, res, _next) => res.status(err.status === 404 ? 404 : 500).end());
  return router;
}

const departmentSelect = { id: true, tenantId: true, code: true, name: true, description: true, isActive: true, createdAt: true, updatedAt: true };

export function createTenantsRouter({ db = prisma } = {}) {
  const router = Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => cb(LOGO_TYPES[file.mimetype] ? null : new ValidationError('Logo must be a PNG, JPEG or WebP image'), Boolean(LOGO_TYPES[file.mimetype])),
  });

  async function agencyOr404(id, select = { id: true, name: true, code: true, description: true, isActive: true, createdAt: true, config: true }) {
    if (!UUID.test(id)) throw new NotFoundError('Tenant');
    const tenant = await db.tenant.findUnique({ where: { id }, select });
    if (!tenant) throw new NotFoundError('Tenant');
    return tenant;
  }

  router.get('/', wrap(async (req, res) => {
    const where = isPlatformOperator(req.user) ? {} : { id: req.user.tenantId };
    const tenants = await db.tenant.findMany({ where, orderBy: { code: 'asc' }, select: { id: true, name: true, code: true, description: true, isActive: true, createdAt: true } });
    res.json({ tenants });
  }));

  router.get('/validate/:code', wrap(async (req, res) => {
    const code = String(req.params.code || '').trim();
    if (!code) throw new ValidationError('Tenant code is required');
    const tenant = await db.tenant.findFirst({ where: { code: { equals: code, mode: 'insensitive' } }, select: { id: true, name: true, code: true, isActive: true } });
    if (!tenant) throw new NotFoundError('Tenant');
    res.json({ valid: tenant.isActive, tenant: { id: tenant.id, name: tenant.name, code: tenant.code } });
  }));

  router.get('/:id', wrap(async (req, res) => {
    assertAgencyAccess(req, req.params.id);
    const t = await agencyOr404(req.params.id);
    res.json({ tenant: { id: t.id, name: t.name, code: t.code, description: t.description, isActive: t.isActive, createdAt: t.createdAt, config: pickTenantConfigResponse(configOf(t)) } });
  }));

  router.patch('/:id/config', express.json(), wrap(async (req, res) => {
    assertAgencyAccess(req, req.params.id);
    requirePermission(req, 'tenants:update');
    const patch = validateTenantConfigPatch(req.body?.config);
    const tenant = await agencyOr404(req.params.id, { id: true, config: true });
    const updated = await db.$transaction(async (tx) => {
      const row = await tx.tenant.update({ where: { id: tenant.id }, data: { config: { ...configOf(tenant), ...patch } }, select: { id: true, name: true, code: true, config: true } });
      await recordAudit(tx, req, { tenantId: tenant.id, entityType: 'tenant', entityId: tenant.id, action: 'tenant_branding_updated', newValues: patch });
      return row;
    });
    res.json({ tenant: { id: updated.id, name: updated.name, code: updated.code, config: pickTenantConfigResponse(configOf(updated)) } });
  }));

  router.post('/:id/logo', (req, res, next) => {
    try {
      assertAgencyAccess(req, req.params.id);
      requirePermission(req, 'tenants:update');
    } catch (err) {
      return next(err);
    }
    return upload.single('file')(req, res, (err) => {
      if (err instanceof multer.MulterError) return next(new ValidationError(err.message));
      return next(err);
    });
  }, wrap(async (req, res) => {
    if (!req.file) throw new ValidationError('Logo file is required (multipart field "file")');
    const tenant = await agencyOr404(req.params.id, { id: true, config: true });
    const filename = `logo${LOGO_TYPES[req.file.mimetype]}`;
    const dir = path.join(assetRoot(), 'tenants', tenant.id);
    fs.mkdirSync(dir, { recursive: true });
    for (const old of fs.readdirSync(dir)) if (old.startsWith('logo.')) fs.rmSync(path.join(dir, old));
    fs.writeFileSync(path.join(dir, filename), req.file.buffer);
    const logoUrl = `/api/v1/tenants/assets/tenants/${tenant.id}/${filename}`;
    await db.$transaction(async (tx) => {
      await tx.tenant.update({ where: { id: tenant.id }, data: { config: { ...configOf(tenant), logoUrl } } });
      await recordAudit(tx, req, { tenantId: tenant.id, entityType: 'tenant', entityId: tenant.id, action: 'tenant_logo_uploaded', newValues: { logoUrl }, metadata: { filename: req.file.originalname, mimetype: req.file.mimetype, size: req.file.size } });
    });
    res.status(201).json({ logoUrl, url: logoUrl });
  }));

  // ── Departments (IACMS data; IAM does not know them) ──
  router.get('/:id/departments', wrap(async (req, res) => {
    const tenant = await agencyOr404(req.params.id, { id: true, isActive: true });
    const own = tenant.id === req.user.tenantId || isPlatformOperator(req.user);
    if (!own && !tenant.isActive) throw new NotFoundError('Tenant');
    const includeInactive = own && req.query.includeInactive === 'true';
    const departments = await db.department.findMany({
      where: { tenantId: tenant.id, ...(includeInactive ? {} : { isActive: true }) },
      orderBy: { name: 'asc' },
      select: departmentSelect,
    });
    res.json({ departments });
  }));

  router.post('/:id/departments', express.json(), wrap(async (req, res) => {
    assertAgencyAccess(req, req.params.id);
    requirePermission(req, 'tenants:update');
    const tenant = await agencyOr404(req.params.id, { id: true });
    const code = String(req.body?.code ?? '').trim();
    const name = String(req.body?.name ?? '').trim();
    if (!DEPARTMENT_CODE.test(code)) throw new ValidationError('code: letters, digits, "-" and "_" (max 50)');
    if (!name || name.length > 200) throw new ValidationError('name is required (max 200 characters)');
    const description = req.body?.description == null ? null : String(req.body.description).slice(0, 2000);
    const clash = await db.department.findFirst({ where: { tenantId: tenant.id, OR: [{ code }, { name }] }, select: { id: true } });
    if (clash) return res.status(409).json({ error: { code: 'CONFLICT', message: 'A department with this code or name already exists' } });
    const department = await db.$transaction(async (tx) => {
      const row = await tx.department.create({ data: { tenantId: tenant.id, code, name, description }, select: departmentSelect });
      await recordAudit(tx, req, { tenantId: tenant.id, entityType: 'department', entityId: row.id, action: 'department.created', newValues: { code, name, description } });
      return row;
    });
    return res.status(201).json({ department });
  }));

  async function departmentOr404(tenantId, deptId) {
    if (!UUID.test(deptId)) throw new NotFoundError('Department');
    const d = await db.department.findFirst({ where: { id: deptId, tenantId }, select: departmentSelect });
    if (!d) throw new NotFoundError('Department');
    return d;
  }

  router.patch('/:id/departments/:deptId', express.json(), wrap(async (req, res) => {
    assertAgencyAccess(req, req.params.id);
    requirePermission(req, 'tenants:update');
    const before = await departmentOr404(req.params.id, req.params.deptId);
    const data = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name || name.length > 200) throw new ValidationError('name must be 1-200 characters');
      data.name = name;
    }
    if (req.body?.description !== undefined) data.description = req.body.description == null ? null : String(req.body.description).slice(0, 2000);
    if (req.body?.isActive !== undefined) {
      if (typeof req.body.isActive !== 'boolean') throw new ValidationError('isActive must be a boolean');
      data.isActive = req.body.isActive;
    }
    if (!Object.keys(data).length) throw new ValidationError('Nothing to change (name, description, isActive)');
    const department = await db.$transaction(async (tx) => {
      const row = await tx.department.update({ where: { id: before.id }, data, select: departmentSelect });
      await recordAudit(tx, req, { tenantId: before.tenantId, entityType: 'department', entityId: before.id, action: 'department.updated', oldValues: Object.fromEntries(Object.keys(data).map((k) => [k, before[k]])), newValues: data });
      return row;
    });
    res.json({ department });
  }));

  router.delete('/:id/departments/:deptId', wrap(async (req, res) => {
    assertAgencyAccess(req, req.params.id);
    requirePermission(req, 'tenants:update');
    const before = await departmentOr404(req.params.id, req.params.deptId);
    await db.$transaction(async (tx) => {
      await tx.department.update({ where: { id: before.id }, data: { isActive: false } });
      await recordAudit(tx, req, { tenantId: before.tenantId, entityType: 'department', entityId: before.id, action: 'department.deactivated', oldValues: { isActive: before.isActive }, newValues: { isActive: false } });
    });
    res.status(204).end();
  }));

  router.use(agencyErrors);
  return router;
}
