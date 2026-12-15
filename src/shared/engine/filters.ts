/** Filter matching: all filters evaluate against ORIGINAL stage metadata. */

import type { Rule, StageMeta } from '../types';

/** Body media types eligible for replacement in v1. */
export const BODY_MEDIA = new Set([
  'text/plain',
  'text/html',
  'text/css',
  'text/javascript',
  'application/javascript',
  'application/json',
  'application/xml',
  'text/xml',
  'application/x-www-form-urlencoded',
]);

export function mediaEssence(contentType: string | null | undefined): string | null {
  if (!contentType) return null;
  const semi = contentType.indexOf(';');
  const ess = (semi < 0 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  return ess === '' ? null : ess;
}

export function charsetOf(contentType: string | null | undefined): string | null {
  if (!contentType) return null;
  const m = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType);
  return m ? m[1]!.trim().toLowerCase() : null;
}

export function isJsonMedia(essence: string | null): boolean {
  return essence === 'application/json' || (essence !== null && essence.endsWith('+json'));
}

export function isXmlMedia(essence: string | null): boolean {
  return (
    essence === 'application/xml' ||
    essence === 'text/xml' ||
    (essence !== null && essence.endsWith('+xml')) ||
    essence === 'application/xhtml+xml'
  );
}

export function isFormMedia(essence: string | null): boolean {
  return essence === 'application/x-www-form-urlencoded';
}

export function isBodyMediaEligible(essence: string | null): boolean {
  if (essence === null) return false;
  return BODY_MEDIA.has(essence) || isJsonMedia(essence) || isXmlMedia(essence);
}

/** 'all', 'type/*', '*+suffix' or exact essence entries. */
export function mediaListMatches(list: string[] | 'all', essence: string | null): boolean {
  if (list === 'all') return true;
  if (essence === null) return false; // missing filtered field fails the filter
  for (const raw of list) {
    const e = raw.trim().toLowerCase();
    if (e === '*/*' || e === '*') return true;
    if (e.endsWith('/*')) {
      if (essence.startsWith(e.slice(0, -1))) return true;
      continue;
    }
    if (e.startsWith('*+')) {
      if (essence.endsWith(e.slice(1))) return true;
      continue;
    }
    if (essence === e) return true;
  }
  return false;
}

export function methodMatches(methods: string[] | 'all', method: string): boolean {
  if (methods === 'all') return true;
  return methods.includes(method.toUpperCase());
}

/** Exact or prefix path match. Prefix '/api' matches '/api' and '/api/…' but
 *  never '/apix' (segment boundary required). No query/fragment ever. */
export function pathMatches(rule: Rule, path: string): boolean {
  const cond = rule.path;
  if (cond === null) return true;
  if (cond.kind === 'exact') return path === cond.value;
  if (path === cond.value) return true;
  return cond.value.endsWith('/')
    ? path.startsWith(cond.value)
    : path.startsWith(cond.value + '/');
}

export interface FilterCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Where a rule applies. The initiator site is never used for matching — only
 * the request's destination and the rule's explicit scope.
 *  - 'all':   any destination in an eligible, attached tab
 *  - 'sites': destination must be in the rule's editable origin set
 *  - 'site':  destination must equal the origin recorded at save
 *  - 'tab':   the request must come from the rule's bound tab
 */
export function ruleScopeMatches(rule: Rule, meta: StageMeta): FilterCheck {
  switch (rule.scope.kind) {
    case 'all':
      return { ok: true };
    case 'sites':
      return rule.scope.origins.includes(meta.destinationOrigin)
        ? { ok: true }
        : { ok: false, reason: 'destination-not-selected' };
    case 'tab':
      return rule.scope.tabId !== undefined && rule.scope.tabId === meta.tabId
        ? { ok: true }
        : { ok: false, reason: 'wrong-tab' };
    default: // 'site'
      return rule.destinationOrigin === meta.destinationOrigin
        ? { ok: true }
        : { ok: false, reason: 'wrong-origin' };
  }
}

export function ruleMatchesMeta(rule: Rule, meta: StageMeta): FilterCheck {
  const scope = ruleScopeMatches(rule, meta);
  if (!scope.ok) return scope;
  if (!methodMatches(rule.methods, meta.method))
    return { ok: false, reason: 'method' };
  if (!pathMatches(rule, meta.path)) return { ok: false, reason: 'path' };
  const isBodyRule = rule.target.endsWith('-body');
  if (isBodyRule && !mediaListMatches(rule.mediaTypes, meta.mediaType))
    return { ok: false, reason: 'media-type' };
  return { ok: true };
}

/** Direction/kind a rule participates in. */
export function ruleDirection(rule: Rule): 'request' | 'response' {
  return rule.target.startsWith('request') ? 'request' : 'response';
}

/* ------------------------------------------------------- header policy */

/**
 * Conservative editable-header policy (v1): only custom X-* test headers may
 * be modified, minus a denylist of routing/security-sensitive names. This is
 * intentionally narrow — see docs/LIMITATIONS.md.
 */
const HEADER_NAME_RE = /^x-[a-z0-9][a-z0-9-]{0,62}$/i;

const HEADER_DENYLIST = new Set([
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-server',
  'x-forwarded-prefix',
  'x-real-ip',
  'x-original-url',
  'x-rewrite-url',
  'x-http-method-override',
  'x-middleware-subrequest',
  'x-host',
  'x-frame-options',
  'x-content-type-options',
  'x-xss-protection',
  'x-webkit-csp',
  'x-download-options',
  'x-permitted-cross-domain-policies',
  'x-chrome-id-consistency-request',
  'x-devtools-emulate-network-conditions-client-id',
]);

export function headerNameEditable(name: string): { ok: boolean; reason?: string } {
  if (!HEADER_NAME_RE.test(name))
    return {
      ok: false,
      reason: 'header-name-not-allowed: only custom X-* test headers are editable',
    };
  if (HEADER_DENYLIST.has(name.toLowerCase()))
    return { ok: false, reason: `header-denied: ${name} is not editable` };
  return { ok: true };
}

/** Reject control characters / absurd lengths in a replacement header value. */
export function headerValueSafe(v: string): boolean {
  if (v.length > 8192) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 && c !== 0x09) return false;
    if (c >= 0x7f) return false; // DEL and non-ASCII don't belong on the wire
  }
  return true;
}
