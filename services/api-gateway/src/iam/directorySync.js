/**
 * Keeps IACMS's copy of who works where in line with IAM:
 *   - the agency registry (`tenants`): one row per organization that subscribes to the IACMS API (id = org id);
 *   - the staff directory (`identity_projection`): one row per (person, agency) with email, names and status.
 * Departments stay IACMS data and are never touched here.
 *
 * Sources: IAM's app directory (`iam:directory:read`) — subscribers and their members — called from the webhook
 * receiver when IAM reports a change, and by a periodic reconcile (IAM sends user events such as name changes only
 * to the user's own organizations, not to the app).
 */
import Logger from '../../../../shared/common/logger.js';

const logger = new Logger('iam:directory');
const PAGE = 100;

/** Short agency code (case numbers, referrals) from the IAM slug: upper case, unique. */
export function codeFromSlug(slug, taken) {
  const base = String(slug || 'AGENCY').toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'AGENCY';
  let code = base;
  for (let i = 2; taken.has(code); i += 1) code = `${base.slice(0, 16)}-${i}`;
  return code;
}

/** IAM member → identity_projection fields. */
export function projectionOf(m) {
  const parts = String(m.name ?? '').trim().split(/\s+/).filter(Boolean);
  const local = String(m.email ?? '').split('@')[0];
  return {
    email: m.email,
    username: local || m.userId,
    firstName: m.givenName ?? parts[0] ?? local ?? '',
    lastName: m.familyName ?? parts.slice(1).join(' ') ?? '',
    isActive: m.status === 'active' && (m.userStatus ?? 'active') === 'active',
    deletedAt: null,
    sourceUpdatedAt: new Date(),
  };
}

export function createDirectorySync({ iam, apiId, db, platformTenantCode = 'ADMIN' }) {
  async function* pages(path) {
    let cursor = null;
    do {
      const sep = path.includes('?') ? '&' : '?';
      const page = await iam.request('GET', `${path}${sep}limit=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      yield* page.items;
      cursor = page.nextCursor;
    } while (cursor);
  }

  /** Creates or renames agency records for every subscribing organization. Returns their ids. */
  async function syncAgencies() {
    const ids = [];
    const existing = await db.tenant.findMany({ select: { id: true, code: true } });
    const known = new Set(existing.map((t) => t.id));
    const taken = new Set(existing.map((t) => t.code));
    for await (const org of pages(`/apis/${apiId}/subscribers`)) {
      ids.push(org.id);
      if (known.has(org.id)) {
        await db.tenant.update({ where: { id: org.id }, data: { name: org.name } });
      } else {
        const code = codeFromSlug(org.slug, taken);
        taken.add(code);
        await db.tenant.create({ data: { id: org.id, name: org.name, code, isActive: true } });
        logger.info('Agency registered from IAM', { tenantId: org.id, code });
      }
    }
    return ids;
  }

  async function upsertMember(tenantId, m) {
    const data = projectionOf(m);
    await db.identityProjection.upsert({
      where: { subjectId_tenantId: { subjectId: m.userId, tenantId } },
      create: { subjectId: m.userId, tenantId, ...data },
      update: data,
    });
  }

  /** Replaces an agency's directory with IAM's member list; people no longer members are marked deleted. */
  async function syncAgency(tenantId) {
    const seen = new Set();
    for await (const m of pages(`/orgs/${tenantId}/apis/${apiId}/members`)) {
      if (m.status === 'invited') continue;
      seen.add(m.userId);
      await upsertMember(tenantId, m);
    }
    const gone = await db.identityProjection.updateMany({
      where: { tenantId, deletedAt: null, subjectId: { notIn: [...seen] } },
      data: { isActive: false, deletedAt: new Date() },
    });
    return { members: seen.size, removed: gone.count };
  }

  /** One person in one agency (membership events). */
  async function syncMember(tenantId, userId) {
    const page = await iam.request('GET', `/orgs/${tenantId}/apis/${apiId}/members?userId=${encodeURIComponent(userId)}`);
    const m = page.items.find((x) => x.userId === userId);
    if (m && m.status !== 'invited') return upsertMember(tenantId, m);
    return removeMember(tenantId, userId);
  }

  async function removeMember(tenantId, userId) {
    await db.identityProjection.updateMany({ where: { subjectId: userId, tenantId, deletedAt: null }, data: { isActive: false, deletedAt: new Date() } });
  }

  /** Everything: agencies, then each agency's people. Errors in one agency do not stop the others. */
  async function reconcile() {
    const tenantIds = await syncAgencies();
    const summary = { agencies: tenantIds.length, failed: [] };
    for (const id of tenantIds) {
      try {
        await syncAgency(id);
      } catch (err) {
        summary.failed.push(id);
        logger.error('Directory sync failed for an agency', { tenantId: id, error: err.message });
      }
    }
    return summary;
  }

  return { syncAgencies, syncAgency, syncMember, removeMember, reconcile, platformTenantCode };
}
