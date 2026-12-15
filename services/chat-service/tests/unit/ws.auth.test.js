import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/config/database.js', () => ({ default: {} }));
import { extractWsToken, authenticateWsRequestAsync } from '../../src/websocket/ws.auth.js';

const upgrade = (url, headers = {}) => ({ url, headers: { host: 'chat', ...headers } });

describe('WebSocket authentication (IAM tokens)', () => {
  it('reads the token from ?token= or Sec-WebSocket-Protocol', () => {
    expect(extractWsToken(upgrade('/ws?token=abc'))).toBe('abc');
    expect(extractWsToken(upgrade('/ws', { 'sec-websocket-protocol': 'access_token, xyz' }))).toBe('xyz');
    expect(extractWsToken(upgrade('/ws?token=null'))).toBeNull();
    expect(extractWsToken(upgrade('/ws'))).toBeNull();
  });

  it('returns the person (with department) for a valid token', async () => {
    const iam = { actorFromToken: vi.fn().mockResolvedValue({ id: 'u1', tenantId: 't1', isMachine: false, roles: ['clerk'], permissions: ['cases:read'] }) };
    const user = await authenticateWsRequestAsync(upgrade('/ws?token=good'), { iam, departmentOf: async () => 'd1' });
    expect(iam.actorFromToken).toHaveBeenCalledWith('good');
    expect(user).toEqual({ userId: 'u1', tenantId: 't1', departmentId: 'd1', roles: ['clerk'], permissions: ['cases:read'] });
  });

  it('refuses invalid tokens, machines and tokens without an agency', async () => {
    const refuse = { actorFromToken: vi.fn().mockRejectedValue(Object.assign(new Error('bad'), { status: 401 })) };
    expect(await authenticateWsRequestAsync(upgrade('/ws?token=bad'), { iam: refuse, departmentOf: async () => null })).toBeNull();
    const machine = { actorFromToken: vi.fn().mockResolvedValue({ id: 'c', tenantId: 't1', isMachine: true }) };
    expect(await authenticateWsRequestAsync(upgrade('/ws?token=m'), { iam: machine, departmentOf: async () => null })).toBeNull();
    const noAgency = { actorFromToken: vi.fn().mockResolvedValue({ id: 'u', tenantId: null, isMachine: false }) };
    expect(await authenticateWsRequestAsync(upgrade('/ws?token=n'), { iam: noAgency, departmentOf: async () => null })).toBeNull();
    expect(await authenticateWsRequestAsync(upgrade('/ws'), { iam: refuse, departmentOf: async () => null })).toBeNull();
  });
});
