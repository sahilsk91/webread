const TRACKING_KEY = /^(?:utm_|fbclid$|gclid$|ref$|igshid$|si$|mc_cid$|mc_eid$)/i;

/**
 * Normalize a URL into a stable cache/rate-limit key:
 * lowercase host, no fragment, no tracking params, sorted params,
 * no trailing slash (except root), no userinfo.
 */
export function canonicalize(rawUrl: string): string {
  const u = new URL(rawUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`unsupported scheme ${u.protocol}`);
  }
  u.hash = '';
  u.username = '';
  u.password = '';
  u.hostname = u.hostname.toLowerCase();
  if (u.hostname === 'old.reddit.com') u.hostname = 'www.reddit.com';
  const keep: Array<[string, string]> = [];
  for (const [k, v] of u.searchParams) {
    if (!TRACKING_KEY.test(k)) keep.push([k, v]);
  }
  keep.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const qs = keep.length ? '?' + new URLSearchParams(keep).toString() : '';
  const p = u.pathname === '' ? '/' : u.pathname.replace(/\/+$/, '') || '/';
  return `${u.protocol}//${u.host}${p}${qs}`;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Rate-limit bucket key: last two labels of the host (no PSL, documented). */
export function domainOf(url: string): string {
  const host = hostOf(url);
  const parts = host.split('.');
  return parts.length <= 2 ? host : parts.slice(-2).join('.');
}
