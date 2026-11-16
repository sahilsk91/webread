import { canonicalize, hostOf } from './canonical.js';
import { assertSafeTarget } from './security.js';
import type { Cache, StoredPage } from './cache.js';
import type { Limiter } from './limiter.js';
import { backoffMs } from './limiter.js';
import { WebreadError, log } from './util.js';

export interface HttpDeps {
  limiter: Limiter;
  cache: Cache;
  userAgent: string;
  /** Test hook: DNS lookup override. */
  lookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  /** Test hook only: skip IP-range checks for the FIRST hop (redirect hops stay strict). */
  allowPrivate?: boolean;
  /** Test hook: fetch implementation override. */
  fetchImpl?: typeof fetch;
}

export interface HttpResult {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  contentType: string;
  fetchedAt: number;
  fromCache: boolean;
  stale: boolean;
}

export interface HttpOpts {
  /** robots.txt check; off for robots fetches and API endpoints. Default true. */
  robots?: boolean;
  freshForS?: number;
  staleForS?: number;
  retries?: number;
  backoffBaseMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  extraHeaders?: Record<string, string>;
}

const DEFAULTS = {
  freshForS: 3600,
  staleForS: 24 * 3600,
  retries: 3,
  backoffBaseMs: 500,
  timeoutMs: 20_000,
  maxBytes: 5_000_000
};
const MAX_REDIRECTS = 5;

export async function httpGet(deps: HttpDeps, rawUrl: string, opts: HttpOpts = {}): Promise<HttpResult> {
  const o: typeof DEFAULTS & HttpOpts = { ...DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) };
  let url: string;
  try {
    url = canonicalize(rawUrl);
  } catch {
    throw new WebreadError('invalid_url', `not an http(s) URL: ${rawUrl}`);
  }
  const cached = deps.cache.getPage(url);
  if (cached && !cached.stale) {
    return {
      url,
      status: cached.page.status,
      headers: {},
      body: cached.page.body,
      contentType: cached.page.contentType ?? '',
      fetchedAt: cached.page.fetchedAt,
      fromCache: true,
      stale: false
    };
  }
  if (o.robots !== false) await robotsAllows(deps, url);
  if (cached && cached.stale) {
    // Stale-while-revalidate: serve the stale copy now, refresh in the background.
    void deps.limiter
      .flight(`get:${url}`, () => core(deps, url, o, cached))
      .catch((e) => log('background revalidate failed for', url, e instanceof Error ? e.message : e));
    return {
      url,
      status: cached.page.status,
      headers: {},
      body: cached.page.body,
      contentType: cached.page.contentType ?? '',
      fetchedAt: cached.page.fetchedAt,
      fromCache: true,
      stale: true
    };
  }
  return deps.limiter.flight(`get:${url}`, () => core(deps, url, o, cached));
}

async function core(deps: HttpDeps, url: string, o: typeof DEFAULTS & HttpOpts, cached: { page: StoredPage } | null): Promise<HttpResult> {
  const fetchFn = deps.fetchImpl ?? fetch;
  const conditional: Record<string, string> = {};
  if (cached?.page.etag) conditional['if-none-match'] = cached.page.etag;
  if (cached?.page.lastModified) conditional['if-modified-since'] = cached.page.lastModified;

  let attempt = 0;
  for (;;) {
    let current = url;
    let hops = 0;
    let resp: Response | undefined;
    for (;;) {
      // SSRF check on every hop. Redirect hops are always strict — the
      // allowPrivate escape exists only so tests can reach a loopback server.
      await assertSafeTarget(current, {
        lookup: deps.lookup,
        allowPrivate: deps.allowPrivate === true && hops === 0
      });
      const domain = hostOf(current);
      const release = await deps.limiter.acquire(domain);
      let r: Response;
      try {
        r = await fetchFn(current, {
          redirect: 'manual',
          headers: {
            'user-agent': deps.userAgent,
            accept: o.extraHeaders?.['accept'] ?? 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
            ...(o.extraHeaders ?? {}),
            ...conditional
          },
          signal: AbortSignal.timeout(o.timeoutMs)
        });
      } catch (e) {
        release();
        deps.limiter.report(domain, { kind: 'failure' });
        log('fetch failed', current, e instanceof Error ? e.message : e);
        resp = undefined;
        break;
      }
      release();
      const headers = Object.fromEntries(r.headers);
      if (r.status >= 300 && r.status < 400 && headers['location']) {
        void r.body?.cancel().catch(() => {});
        deps.limiter.report(domain, { kind: 'success' });
        if (++hops > MAX_REDIRECTS) throw new WebreadError('too_many_redirects', `more than ${MAX_REDIRECTS} redirects from ${url}`);
        try {
          current = canonicalize(new URL(headers['location'], current).href);
        } catch {
          throw new WebreadError('invalid_url', `bad redirect target from ${current}`);
        }
        continue;
      }
      if (r.status === 429 || r.status >= 500) {
        resp = r;
        break; // reported in the retry-handling branch below
      }
      deps.limiter.report(domain, { kind: 'success', remaining: num(headers['x-ratelimit-remaining']), resetS: num(headers['x-ratelimit-reset']) });
      resp = r;
      break;
    }

    if (!resp) {
      if (attempt < o.retries) {
        attempt += 1;
        await sleep(backoffMs(attempt, o.backoffBaseMs));
        continue;
      }
      throw new WebreadError('network_error', `request to ${hostOf(url)} failed`, 'site unreachable from here; do not retry in a loop');
    }

    const status = resp.status;
    const headers = Object.fromEntries(resp.headers);
    if (status === 429 || status >= 500) {
      const ra = retryAfterS(headers);
      deps.limiter.report(hostOf(current), { kind: 'retryable', status, retryAfterS: ra, remaining: num(headers['x-ratelimit-remaining']), resetS: num(headers['x-ratelimit-reset']) });
      void resp.body?.cancel().catch(() => {});
      if (attempt < o.retries) {
        attempt += 1;
        await sleep(ra && ra > 0 ? Math.min(300, ra) * 1000 : backoffMs(attempt, o.backoffBaseMs));
        continue;
      }
      // Give up: count this as a failure for the circuit breaker.
      deps.limiter.report(hostOf(current), { kind: 'failure' });
      return finish(deps, o, current, status, headers, '', false, false);
    }

    if (status === 304) {
      if (!cached) throw new WebreadError('internal_error', 'got 304 without a cached copy');
      deps.cache.refreshFresh(url, o.freshForS, o.staleForS);
      return {
        url,
        status: cached.page.status,
        headers,
        body: cached.page.body,
        contentType: cached.page.contentType ?? '',
        fetchedAt: cached.page.fetchedAt,
        fromCache: true,
        stale: false
      };
    }

    const cl = Number(headers['content-length'] ?? NaN);
    if (Number.isFinite(cl) && cl > o.maxBytes) {
      void resp.body?.cancel().catch(() => {});
      throw new WebreadError('too_large', `body of ${current} is ${cl} bytes (limit ${o.maxBytes})`);
    }
    let body: string;
    try {
      body = await resp.text();
    } catch (e) {
      deps.limiter.report(hostOf(current), { kind: 'failure' });
      if (attempt < o.retries) {
        attempt += 1;
        await sleep(backoffMs(attempt, o.backoffBaseMs));
        continue;
      }
      throw new WebreadError('network_error', `reading body of ${current} failed: ${e instanceof Error ? e.message : e}`);
    }
    if (body.length > o.maxBytes) body = body.slice(0, o.maxBytes);
    return finish(deps, o, current, status, headers, body, false, false);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function num(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function retryAfterS(headers: Record<string, string>): number | undefined {
  const v = headers['retry-after'];
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const d = Date.parse(v);
  return Number.isFinite(d) ? Math.max(0, Math.round((d - Date.now()) / 1000)) : undefined;
}

function finish(
  deps: HttpDeps,
  o: typeof DEFAULTS & HttpOpts,
  url: string,
  status: number,
  headers: Record<string, string>,
  body: string,
  fromCache: boolean,
  stale: boolean
): HttpResult {
  const contentType = headers['content-type'] ?? '';
  if (!fromCache) {
    if (status === 200) {
      deps.cache.putPage(url, {
        status,
        body,
        etag: headers['etag'] ?? null,
        lastModified: headers['last-modified'] ?? null,
        contentType,
        freshForS: o.freshForS,
        staleForS: o.staleForS
      });
    } else if (status === 403 || status === 404 || status === 410) {
      // Brief negative caching so blocked/missing pages are not hammered.
      deps.cache.putPage(url, { status, body: '', etag: null, lastModified: null, contentType, freshForS: 600, staleForS: 600 });
    }
  }
  return { url, status, headers, body, contentType, fetchedAt: Date.now(), fromCache, stale };
}

// ---------------------------------------------------------------------------
// robots.txt
// ---------------------------------------------------------------------------

export async function robotsAllows(deps: HttpDeps, pageUrl: string): Promise<void> {
  let u: URL;
  try {
    u = new URL(pageUrl);
  } catch {
    throw new WebreadError('invalid_url', `not a URL: ${pageUrl}`);
  }
  const key = u.host;
  let body = deps.cache.getRobots(key);
  if (body === null) {
    try {
      const r = await deps.limiter.flight(`robots:${key}`, () =>
        httpGet(deps, `${u.protocol}//${u.host}/robots.txt`, {
          robots: false,
          retries: 1,
          backoffBaseMs: 250,
          extraHeaders: { accept: 'text/plain,*/*;q=0.5' }
        })
      );
      // 4xx (or anything non-200 that is not a server error) → allow all.
      body = r.status === 200 ? r.body : r.status >= 500 ? null : '';
      if (body === null) return; // robots unreachable → allow, don't cache a verdict
    } catch {
      return; // robots fetch failed → allow, don't cache
    }
    deps.cache.putRobots(key, body);
  }
  const verdict = parseRobots(body ?? '', 'webread', u.pathname + u.search);
  if (verdict.crawlDelayS > 0) deps.limiter.setCrawlDelay(key, verdict.crawlDelayS);
  if (!verdict.allowed) {
    throw new WebreadError(
      'robots_disallowed',
      `${key} disallows fetching ${u.pathname} for our agent`,
      'respecting robots.txt; ask the user to open this page in a tab instead'
    );
  }
}

export interface RobotsVerdict {
  allowed: boolean;
  crawlDelayS: number;
}

/** Minimal robots.txt parser: our-agent group else *, wildcard paths, longest-match-wins, allow wins ties. */
export function parseRobots(body: string, token: string, path: string): RobotsVerdict {
  interface Group {
    agents: string[];
    rules: Array<{ allow: boolean; p: string }>;
    crawlDelayS: number;
  }
  const groups: Group[] = [];
  let cur: Group | null = null;
  let lastWasAgent = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === 'user-agent') {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [], crawlDelayS: 0 };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (!cur) continue;
      if (field === 'disallow') cur.rules.push({ allow: false, p: value });
      else if (field === 'allow') cur.rules.push({ allow: true, p: value });
      else if (field === 'crawl-delay') {
        const n = Number(value);
        if (Number.isFinite(n)) cur.crawlDelayS = Math.max(0, n);
      }
    }
  }
  const t = token.toLowerCase();
  const agentGroups = groups.filter((g) => g.agents.some((a) => a !== '*' && (a === t || t.includes(a))));
  const group = agentGroups[0] ?? groups.find((g) => g.agents.includes('*'));
  if (!group) return { allowed: true, crawlDelayS: 0 };
  const hits = group.rules.filter((r) => r.p !== '' && ruleMatches(r.p, path));
  const crawlDelayS = group.crawlDelayS;
  if (hits.length === 0) return { allowed: true, crawlDelayS };
  hits.sort((a, b) => b.p.length - a.p.length);
  const longest = hits[0].p.length;
  const allowed = hits.filter((h) => h.p.length === longest).some((h) => h.allow);
  return { allowed, crawlDelayS };
}

function ruleMatches(rule: string, path: string): boolean {
  let re = '^';
  for (let i = 0; i < rule.length; i++) {
    const c = rule[i];
    if (c === '*') re += '.*';
    else if (c === '$' && i === rule.length - 1) re += '$';
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re).test(path);
}
