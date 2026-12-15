/** Agency branding and letter settings (tenants.config), validated as in IACMS v1. */
import { ValidationError } from './common.js';

const BRANDING_KEYS = ['primaryColor', 'secondaryColor', 'logoUrl', 'fontPreference'];
const LETTER_KEYS = ['letterHeader', 'letterFooter', 'letterAddress', 'letterClosing'];
const TENANT_CONFIG_KEYS = new Set([...BRANDING_KEYS, ...LETTER_KEYS]);
const FONT_WHITELIST = new Set(['Inter', 'Roboto', 'Outfit', 'system-ui']);
const LETTER_TEXT_MAX = 5000;

function hexColor(value, field) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  const v = value.trim();
  if (!/^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})$/.test(v)) throw new ValidationError(`${field} must be a valid hex color like #RRGGBB`);
  return v.toLowerCase();
}

function logoUrl(value) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new ValidationError('logoUrl must be a string');
  const v = value.trim();
  if (v.startsWith('/api/v1/tenants/assets/')) return v; // uploaded through POST /tenants/:id/logo
  let url;
  try {
    url = new URL(v);
  } catch {
    throw new ValidationError('logoUrl must be a valid URL');
  }
  if (url.protocol !== 'https:' && !(process.env.NODE_ENV === 'development' && url.protocol === 'http:')) {
    throw new ValidationError('logoUrl must use https:// (http:// allowed in development only)');
  }
  return v;
}

function font(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || !FONT_WHITELIST.has(value.trim())) {
    throw new ValidationError(`fontPreference must be one of: ${[...FONT_WHITELIST].join(', ')}`);
  }
  return value.trim();
}

function letterText(value, field) {
  if (value == null) return null;
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  const v = value.trim();
  if (v.length > LETTER_TEXT_MAX) throw new ValidationError(`${field} must be at most ${LETTER_TEXT_MAX} characters`);
  return v;
}

export function pickTenantConfigResponse(cfg) {
  return Object.fromEntries([...BRANDING_KEYS, ...LETTER_KEYS].map((k) => [k, cfg[k] ?? null]));
}

export function validateTenantConfigPatch(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new ValidationError('Config must be an object');
  for (const k of Object.keys(config)) {
    if (!TENANT_CONFIG_KEYS.has(k)) throw new ValidationError(`Unknown config field "${k}"`);
  }
  const next = {};
  if ('primaryColor' in config) next.primaryColor = hexColor(config.primaryColor, 'primaryColor');
  if ('secondaryColor' in config) next.secondaryColor = hexColor(config.secondaryColor, 'secondaryColor');
  if ('logoUrl' in config) next.logoUrl = logoUrl(config.logoUrl);
  if ('fontPreference' in config) next.fontPreference = font(config.fontPreference);
  for (const k of LETTER_KEYS) if (k in config) next[k] = letterText(config[k], k);
  return next;
}
