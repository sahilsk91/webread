import { httpGet, type HttpOpts } from '../http.js';
import { WebreadError } from '../util.js';
import type { Deps } from '../tools.js';

/** Numbered result lines for search-style output. */
export function numbered(items: string[]): string {
  if (!items.length) return '(no results)';
  return items.map((t, i) => `${i + 1}. ${t}`).join('\n');
}

/** GET a JSON API politely (robots off for API endpoints) and parse it. */
export async function getJson(deps: Deps, url: string, opts: HttpOpts = {}): Promise<any> {
  const r = await httpGet(deps.http, url, { robots: false, ...opts });
  if (r.status !== 200) {
    throw new WebreadError(
      'upstream_error',
      `${hostLabel(url)} returned HTTP ${r.status}`,
      'the API may be rate limiting us (its limiter state is tracked); do not retry in a loop',
      { status: r.status }
    );
  }
  try {
    return JSON.parse(r.body);
  } catch {
    throw new WebreadError('upstream_error', `${hostLabel(url)} returned non-JSON body`);
  }
}

function hostLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Clamp a result count from tool args. */
export function limitOf(limit: number | undefined, max = 50): number {
  return Math.max(1, Math.min(max, limit ?? 10));
}

/** One-line title with URL and trailing metadata, truncating long titles. */
export function line(title: string, url: string, meta: string): string {
  const t = title.replace(/\s+/g, ' ').trim().slice(0, 200) || '(untitled)';
  return `${t} — ${url}${meta ? ` (${meta})` : ''}`;
}
