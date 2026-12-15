import prisma from '../config/database.js';
import { NotFoundError, ValidationError, ConflictError } from '../../../../shared/common/errors.js';
import EventBus from '../../../../shared/utils/eventBus.js';
import { listScope, findScoped, withoutOwnership } from './scope.js';

const eventBus = new EventBus(process.env.KAFKA_BROKERS || 'localhost:9092', 'integration-service');

export async function getWebhooks(req, res, next) {
  try {
    const { isActive } = req.query;
    const webhooks = await prisma.webhook.findMany({
      where: {
        ...listScope(req),
        ...(isActive !== undefined && { isActive: isActive === 'true' }),
      },
      include: { tenant: true },
    });
    res.json({ webhooks });
  } catch (error) {
    next(error);
  }
}

export async function getWebhook(req, res, next) {
  try {
    const webhook = await findScoped(prisma.webhook, req, 'Webhook', { include: { tenant: true } });
    res.json({ webhook });
  } catch (error) {
    next(error);
  }
}

export async function createWebhook(req, res, next) {
  try {
    const webhook = await prisma.webhook.create({
      data: { ...withoutOwnership(req.body), tenantId: req.user.tenantId, createdBy: req.user.isMachine ? null : req.user.id },
      include: { tenant: true },
    });
    await eventBus.publish('webhook.created', {
      webhookId: webhook.id,
      tenantId: webhook.tenantId,
    });
    res.status(201).json({ webhook });
  } catch (error) {
    if (error.code === 'P2002' && error.meta?.target?.includes('url')) {
      return next(new ConflictError('A webhook with this URL is already registered for this tenant.'));
    }
    next(error);
  }
}

export async function updateWebhook(req, res, next) {
  try {
    await findScoped(prisma.webhook, req, 'Webhook', { select: { id: true } });
    const webhook = await prisma.webhook.update({
      where: { id: req.params.id },
      data: withoutOwnership(req.body),
    });
    await eventBus.publish('webhook.updated', { webhookId: webhook.id });
    res.json({ webhook });
  } catch (error) {
    if (error.code === 'P2002' && error.meta?.target?.includes('url')) {
      return next(new ConflictError('A webhook with this URL is already registered for this tenant.'));
    }
    next(error);
  }
}

export async function deleteWebhook(req, res, next) {
  try {
    await findScoped(prisma.webhook, req, 'Webhook', { select: { id: true } });
    await prisma.webhook.delete({ where: { id: req.params.id } });
    res.json({ message: 'Webhook deleted' });
  } catch (error) {
    next(error);
  }
}

export async function testWebhook(req, res, next) {
  try {
    const webhook = await findScoped(prisma.webhook, req, 'Webhook');

    // Publish test event
    await eventBus.publish('webhook.test', {
      webhookId: webhook.id,
      url: webhook.url,
    });
    
    res.json({ message: 'Test webhook event published' });
  } catch (error) {
    next(error);
  }
}

