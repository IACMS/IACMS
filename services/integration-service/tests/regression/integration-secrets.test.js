/**
 * Regression — Integration API must never leak apiKey/apiSecret (security contract).
 */
import { describe, it, expect, vi } from 'vitest';

const { findFirst } = vi.hoisted(() => ({ findFirst: vi.fn() }));
vi.mock('../../src/config/database.js', () => ({ default: { integration: { findFirst } } }));
vi.mock('../../../../shared/utils/eventBus.js', () => ({ default: class { publish = vi.fn(); } }));

import { getIntegration } from '../../src/controllers/integration.controller.js';

describe('Integration secrets regression', () => {
  it('getIntegration never returns apiKey or apiSecret', async () => {
    findFirst.mockResolvedValue({ id: 'i1', apiKey: 'leak', apiSecret: 'leak', apiKeyEnc: 'x', apiSecretEnc: 'y', name: 'X', type: 'api', config: {} });
    const res = { json: vi.fn() };
    await getIntegration({ params: { id: 'i1' }, headers: {}, query: {}, user: { id: 'u', tenantId: 't' } }, res, vi.fn());
    const payload = res.json.mock.calls[0][0].integration;
    for (const k of ['apiKey', 'apiSecret', 'apiKeyEnc', 'apiSecretEnc']) expect(payload).not.toHaveProperty(k);
  });
});
