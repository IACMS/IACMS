import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from 'supertest';
import express from 'express';

const store = vi.hoisted(() => ({
  getUserNotifications: vi.fn().mockResolvedValue([]),
  createNotification: vi.fn().mockResolvedValue({ id: 'n1' }),
  markAllAsRead: vi.fn(),
  markAsRead: vi.fn(),
  savePushSubscription: vi.fn(),
}));
vi.mock('../../src/services/notification.store.js', () => store);

const { default: routes } = await import('../../src/routes/notification.routes.js');

const app = (user) => express().use(express.json()).use((req, _res, next) => {
  req.user = user;
  if (user) req.headers['x-user-id'] = user.id;
  next();
}).use('/notifications', routes);

describe('notifications follow the verified caller', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists only the caller\'s own notifications, whatever ?userId says', async () => {
    await request(app({ id: 'me', isMachine: false })).get('/notifications?userId=someone-else');
    expect(store.getUserNotifications).toHaveBeenCalledWith('me', expect.anything());
    expect((await request(app(undefined)).get('/notifications?userId=x')).status).toBe(401);
  });

  it('lets only IACMS services create notifications for someone', async () => {
    expect((await request(app({ id: 'me', isMachine: false })).post('/notifications').send({ recipientId: 'victim', title: 't' })).status).toBe(403);
    const ok = await request(app({ id: 'c_backend', isMachine: true })).post('/notifications').send({ recipientId: 'u2', title: 't' });
    expect(ok.status).toBe(201);
    expect(store.createNotification).toHaveBeenCalledWith(expect.objectContaining({ recipientId: 'u2' }));
  });
});
