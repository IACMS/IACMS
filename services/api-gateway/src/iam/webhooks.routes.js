/**
 * POST /api/v1/iam/webhooks — IAM's events for the IACMS API (mounted before authentication: IAM signs, it sends
 * no token). The webhook belongs to the operator organization (it owns the IACMS API), so it receives membership,
 * role, role-assignment and subscription events of every agency, plus user events of operator staff.
 *
 * The signature is checked over the raw body (`IAM-Signature`, IAM_WEBHOOK_SECRET; a comma-separated second secret is
 * accepted during a rotation). Events are answered 202 at once and applied in order in the background; deliveries
 * are at-least-once, so event ids are remembered for a while and every handler is idempotent. A missed or failed
 * event is repaired by the periodic directory reconcile.
 */
import express, { Router } from 'express';
import { verifyWebhook } from '../../../../shared/iam/sdk.js';
import Logger from '../../../../shared/common/logger.js';

const logger = new Logger('iam:webhooks');

export function createIamWebhookRouter({ secrets, sync, db, onRoleDeleted = async () => {}, rememberIds = 10_000 }) {
  const router = Router();
  const seen = new Set();
  let queue = Promise.resolve();

  const handlers = {
    'api_subscription.approved': async (e) => {
      await sync.syncAgencies();
      await sync.syncAgency(e.organizationId);
    },
    'membership.created': (e) => sync.syncMember(e.organizationId, e.data.userId),
    'membership.updated': (e) => sync.syncMember(e.organizationId, e.data.userId),
    'membership.removed': (e) => sync.removeMember(e.organizationId, e.data.userId),
    'user.deleted': async (e) => {
      await db.identityProjection.updateMany({ where: { subjectId: e.data.id, deletedAt: null }, data: { isActive: false, deletedAt: new Date() } });
    },
    'user.updated': (e) => resyncUser(e.data.id),
    'user.disabled': (e) => resyncUser(e.data.id),
    'user.enabled': (e) => resyncUser(e.data.id),
    'role.deleted': (e) => onRoleDeleted({ organizationId: e.organizationId, roleId: e.data.id, key: e.data.key }),
  };

  async function resyncUser(userId) {
    const rows = await db.identityProjection.findMany({ where: { subjectId: userId }, select: { tenantId: true } });
    for (const { tenantId } of rows) await sync.syncMember(tenantId, userId);
  }

  function remember(id) {
    seen.add(id);
    if (seen.size > rememberIds) seen.delete(seen.values().next().value);
  }

  router.post('/', express.raw({ type: '*/*', limit: '256kb' }), (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!secrets.length || !secrets.some((s) => verifyWebhook(s, req.get('iam-signature'), raw))) {
      return res.status(401).json({ error: { code: 'INVALID_SIGNATURE', message: 'IAM webhook signature is missing or invalid' } });
    }
    let event;
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      return res.status(400).json({ error: { code: 'INVALID_BODY', message: 'Body is not JSON' } });
    }
    if (!event?.id || !event?.type) return res.status(400).json({ error: { code: 'INVALID_BODY', message: 'Not an IAM event' } });
    if (seen.has(event.id)) return res.status(200).json({ status: 'duplicate' });
    remember(event.id);
    const handle = handlers[event.type];
    if (handle) {
      queue = queue.then(() => handle(event)).catch((err) => {
        logger.error('IAM event not applied (the next reconcile repairs it)', { id: event.id, type: event.type, error: err.message });
      });
    }
    return res.status(202).json({ status: handle ? 'accepted' : 'ignored' });
  });

  /** Resolves when every accepted event so far has been applied (tests, shutdown). */
  router.drain = () => queue;
  return router;
}
