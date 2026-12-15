/**
 * Origin parsing and runtime scope authorization. Origins are ALWAYS parsed
 * with URL — never substring-matched — so 'https://example.com.evil.test'
 * can never match 'https://example.com'.
 */

export function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Exact-origin equality (scheme + effective host + effective port). */
export function sameOrigin(a: string, b: string): boolean {
  return a === b;
}

/** Path for matching: pathname only (query/fragment stripped). */
export function pathOf(url: string): string {
  try {
    return new URL(url).pathname || '/';
  } catch {
    return '/';
  }
}

export function isRestrictedPage(url: string): boolean {
  try {
    const u = new URL(url);
    return !['http:', 'https:'].includes(u.protocol);
  } catch {
    return true;
  }
}

/** Permission origin pattern for chrome/firefox permissions.request. */
export function originPattern(origin: string): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}

/**
 * Reset & open preset URL policy: absolute http(s) URL with no credentials —
 * never file:, javascript:, chrome:, data: or any executable/embedded scheme.
 * Returns the parsed URL, or null when invalid.
 */
export function validatePresetUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username !== '' || u.password !== '') return null;
    if (u.hostname === '') return null;
    return u;
  } catch {
    return null;
  }
}

/** Does the granted pattern list cover the exact origin o? */
export function grantsOrigin(patterns: string[], o: string): boolean {
  let url: URL;
  try {
    url = new URL(o);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const scheme = url.protocol.replace(':', '');
  for (const p of patterns) {
    if (p === '<all_urls>' || p === '*://*/*') return true;
    const m = /^(\*|http|https):\/\/(\*|\*\.[^/]+|[^/]+)\/\*$/.exec(p);
    if (!m) continue;
    const [, ps, ph] = m;
    if (ps !== '*' && ps !== scheme) continue;
    if (ph === '*') return true;
    const phost = ph!.replace(/:\d+$/, '');
    if (phost!.startsWith('*.')) {
      const base = phost!.slice(2);
      if (url.hostname === base || url.hostname.endsWith(`.${base}`)) return true;
    } else if (url.hostname === phost) {
      return true;
    }
  }
  return false;
}
