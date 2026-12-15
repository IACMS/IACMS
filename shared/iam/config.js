/**
 * IAM settings shared by every IACMS service.
 *
 *   IAM_ISSUER              IAM's issuer URL, exactly as in its discovery document (e.g. http://localhost:3001)
 *   IACMS_API_IDENTIFIER    the IACMS API identifier in IAM = the `aud` of IACMS access tokens
 *   IACMS_API_ID            the IACMS API's id in IAM (uuid), for permission lookups and the role API
 *   IAM_CLIENT_ID           the IACMS backend machine client (client_credentials)
 *   IAM_CLIENT_SECRET
 *   IAM_WEBHOOK_SECRET      secret of the IAM webhook that calls the gateway (gateway only)
 */
export function loadIamConfig(env = process.env, { requireClient = false, requireApiId = false } = {}) {
  const config = {
    issuer: trimSlash(env.IAM_ISSUER),
    audience: env.IACMS_API_IDENTIFIER,
    apiId: env.IACMS_API_ID || null,
    clientId: env.IAM_CLIENT_ID || null,
    clientSecret: env.IAM_CLIENT_SECRET || null,
    webhookSecret: env.IAM_WEBHOOK_SECRET || null,
  };
  const missing = [];
  if (!config.issuer) missing.push('IAM_ISSUER');
  if (!config.audience) missing.push('IACMS_API_IDENTIFIER');
  if (requireClient) {
    if (!config.clientId) missing.push('IAM_CLIENT_ID');
    if (!config.clientSecret) missing.push('IAM_CLIENT_SECRET');
  }
  if (requireApiId && !config.apiId) missing.push('IACMS_API_ID');
  if (missing.length) throw new Error(`[iam] missing settings: ${missing.join(', ')}`);
  return config;
}

function trimSlash(url) {
  return url ? String(url).replace(/\/+$/, '') : url;
}
