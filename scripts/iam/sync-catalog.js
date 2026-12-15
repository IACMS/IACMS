#!/usr/bin/env node
/**
 * Publishes the IACMS permission catalogue and role templates to IAM (run on every deploy).
 *
 *   IAM_ISSUER=… IACMS_API_IDENTIFIER=… IACMS_API_ID=… IAM_CLIENT_ID=… IAM_CLIENT_SECRET=… \
 *     node scripts/iam/sync-catalog.js [--dry-run]
 *
 * The client is the operator organization's machine client with the scope `iam:catalog:write`. With --dry-run nothing
 * changes; the report lists added, updated and removed permissions and the agency roles that would lose permissions.
 */
import { loadIamConfig } from '../../shared/iam/config.js';
import { createIamClient, syncCatalog } from '../../shared/iam/sdk.js';
import { permissions, templates } from './catalog.js';

const dryRun = process.argv.includes('--dry-run');
const config = loadIamConfig(process.env, { requireClient: true, requireApiId: true });
const iam = createIamClient({ issuer: config.issuer, clientId: config.clientId, clientSecret: config.clientSecret, scopes: ['iam:catalog:write'] });

try {
  const report = await syncCatalog(iam, config.apiId, { permissions, templates, dryRun });
  const { catalog, roleTemplates } = report;
  console.log(dryRun ? 'Dry run (nothing changed):' : 'Published:');
  console.log(`  permissions  added ${catalog.added?.length ?? 0}, updated ${catalog.updated?.length ?? 0}, removed ${catalog.removed?.length ?? 0}`);
  if (catalog.removed?.length) console.log(`  removed: ${catalog.removed.join(', ')}`);
  if (catalog.affectedRoles?.length) {
    console.log('  agency roles that lose permissions:');
    for (const r of catalog.affectedRoles) console.log(`    ${r.organizationId} ${r.key}: ${r.removedPermissions.join(', ')}`);
  }
  if (roleTemplates) console.log(`  templates    added ${roleTemplates.added?.length ?? 0}, updated ${roleTemplates.updated?.length ?? 0}, removed ${roleTemplates.removed?.length ?? 0}`);
  else if (dryRun) console.log('  templates    not previewed (the catalogue gains permissions; run without --dry-run to publish both)');
} catch (err) {
  console.error(`Catalogue sync failed: ${err.message}`);
  if (err.body) console.error(JSON.stringify(err.body, null, 2));
  process.exit(1);
}
