/**
 * WebSocket authentication: the IAM access token for the IACMS API, sent as `?token=` or in Sec-WebSocket-Protocol
 * (`access_token, <jwt>`). The gateway checks it before proxying the upgrade; chat-service checks it again.
 */
import { loadIamConfig, createIamAuth, createDepartmentLookup } from '../../../../shared/iam/index.js';
import prisma from '../config/database.js';

let iam;
let departmentOf;
function deps() {
  iam ??= createIamAuth(loadIamConfig());
  departmentOf ??= createDepartmentLookup(prisma);
  return { iam, departmentOf };
}

/** Extract token from WebSocket upgrade request (query param or Sec-WebSocket-Protocol). */
export function extractWsToken(req) {
  try {
    const url = new URL(req.url, `http://${req.headers?.host || 'localhost'}`);
    const token = url.searchParams.get('token');
    if (token && token !== 'null' && token !== 'undefined') return token;

    const protocols = req.headers?.['sec-websocket-protocol'];
    if (protocols) {
      const parts = protocols.split(',').map((s) => s.trim());
      const tokenIndex = parts.indexOf('access_token');
      if (tokenIndex !== -1 && parts[tokenIndex + 1]) return parts[tokenIndex + 1];
    }
  } catch {
    // Malformed URL or headers
  }
  return null;
}

/** The person behind a WebSocket upgrade, or null when the token is missing or invalid. */
export async function authenticateWsRequestAsync(req, overrides = {}) {
  const token = extractWsToken(req);
  if (!token) return null;
  const { iam: auth, departmentOf: lookup } = { ...deps(), ...overrides };
  try {
    const actor = await auth.actorFromToken(token);
    if (actor.isMachine || !actor.tenantId) return null;
    return {
      userId: actor.id,
      tenantId: actor.tenantId,
      departmentId: await lookup(actor.id, actor.tenantId),
      roles: actor.roles,
      permissions: actor.permissions,
    };
  } catch (error) {
    console.warn('[ws-auth] IAM token refused:', error.message);
    return null;
  }
}
