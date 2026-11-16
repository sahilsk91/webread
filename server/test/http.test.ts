import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { Cache } from '../src/cache.js';
import { Limiter, realClock } from '../src/limiter.js';
import { httpGet, parseRobots } from '../src/http.js';
import type { HttpDeps } from '../src/http.js';
import { startTestServer, text, type TestServer } from './helpers.js';

const article = readFileSync(new URL('./fixtures/article.html', import.meta.url), 'utf8');
const servers: TestServer[] = [];

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fastLimiter(): Limiter {
  return new Limiter(realClock, 100, () => ({ rps: 100, concurrency: 2 }));
}

function makeDeps(over: Partial<HttpDeps> = {}): HttpDeps {
  return {
    limiter: fastLimiter(),
    cache: new Cache(':memory:'),
    userAgent: 'webread-test/0.1',
    // Tests that hit a loopback server must set allowPrivate (first hop only);
    // tests that use fake public hostnames get this DNS override.
    lookup: async (host) => [{ address: host.startsWith('b.') ? '1.2.3.5' : '1.2.3.4', family: 4 }],
    ...over
  };
}

interface MockResp {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

function mockFetch(responses: MockResp[] | ((i: number, url: string) => MockResp | Promise<MockResp>)) {
  const calls: string[] = [];
  const impl = (async (url: string | URL) => {
    calls.push(String(url));
    const i = calls.length - 1;
    const r = await (typeof responses === 'function' ? responses(i, String(url)) : responses[Math.min(i, responses.length - 1)]);
    return {
      status: r.status,
      headers: new Headers(r.headers ?? {}),
      body: { cancel: async () => {} },
      text: async () => r.body ?? ''
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

async function start(handler: Parameters<typeof startTestServer>[0]): Promise<TestServer> {
  const s = await startTestServer(handler);
  servers.push(s);
  return s;
}

describe('httpGet: fetch + cache', () => {
  it('fetches, canonicalizes, and serves repeats from cache', async () => {
    const srv = await start((req, res) => text(res, article));
    const deps = makeDeps({ allowPrivate: true });
    const r1 = await httpGet(deps, srv.url('/a?utm_source=x&utm_campaign=y'), { robots: false });
    expect(r1.status).toBe(200);
    expect(r1.url).toBe(srv.url('/a'));
    expect(r1.body).toContain('How Token Buckets');
    expect(srv.requests.filter((q) => q.url === '/a').length).toBe(1);

    const r2 = await httpGet(deps, srv.url('/a'), { robots: false });
    expect(r2.fromCache).toBe(true);
    expect(r2.body).toContain('How Token Buckets');
    expect(srv.requests.length).toBe(1);
  });

  it('serves stale immediately and revalidates in the background with ETag', async () => {
    const srv = await start((req, res) => {
      if (req.headers['if-none-match'] === '"v1"') {
        res.writeHead(304);
        res.end();
        return;
      }
      text(res, article, { etag: '"v1"' });
    });
    const deps = makeDeps({ allowPrivate: true });
    await httpGet(deps, srv.url('/p'), { robots: false, freshForS: 1 });
    await sleepMs(1100); // go stale (still inside the 24h SWR window)

    const r2 = await httpGet(deps, srv.url('/p'), { robots: false });
    expect(r2.fromCache).toBe(true);
    expect(r2.stale).toBe(true);

    await sleepMs(400); // let the background revalidation finish
    expect(srv.requests.some((q) => q.url === '/p' && q.headers['if-none-match'] === '"v1"')).toBe(true);

    const r3 = await httpGet(deps, srv.url('/p'), { robots: false });
    expect(r3.stale).toBe(false);
  });

  it('negative-caches 404 briefly', async () => {
    const srv = await start((req, res) => text(res, 'nope', {}, 404));
    const deps = makeDeps({ allowPrivate: true });
    const r1 = await httpGet(deps, srv.url('/gone'), { robots: false });
    expect(r1.status).toBe(404);
    const r2 = await httpGet(deps, srv.url('/gone'), { robots: false });
    expect(r2.fromCache).toBe(true);
    expect(r2.status).toBe(404);
    expect(srv.requests.length).toBe(1);
  });
});

describe('httpGet: SSRF guard', () => {
  it('blocks loopback targets without the test hook', async () => {
    const srv = await start((req, res) => text(res, 'hi'));
    const deps = makeDeps();
    await expect(httpGet(deps, srv.url('/x'), { robots: false })).rejects.toMatchObject({ code: 'private_target' });
  });

  it('blocks a redirect that lands on a private IP (hop checks stay strict)', async () => {
    const srv = await start((req, res) => {
      if (req.url === '/redir') {
        res.writeHead(302, { location: srv.url('/evil') });
        res.end();
      } else {
        text(res, 'secret');
      }
    });
    const deps = makeDeps({ allowPrivate: true });
    await expect(httpGet(deps, srv.url('/redir'), { robots: false })).rejects.toMatchObject({ code: 'private_target' });
    expect(srv.requests.some((q) => q.url === '/evil')).toBe(false);
  });

  it('follows public redirects and re-checks every hop', async () => {
    const seen: string[] = [];
    const mock = mockFetch((i) =>
      i === 0
        ? { status: 302, headers: { location: 'http://b.public.test/x?utm_source=s' }, body: '' }
        : { status: 200, headers: {}, body: 'final-body' }
    );
    const deps = makeDeps({
      fetchImpl: mock.impl,
      lookup: async (host) => {
        seen.push(host);
        return [{ address: host.startsWith('b.') ? '1.2.3.5' : '1.2.3.4', family: 4 }];
      }
    });
    const r = await httpGet(deps, 'http://a.public.test/start', { robots: false });
    expect(r.status).toBe(200);
    expect(r.body).toBe('final-body');
    expect(r.url).toBe('http://b.public.test/x');
    expect(mock.calls.length).toBe(2);
    expect(seen).toEqual(['a.public.test', 'b.public.test']);
  });
});

describe('httpGet: retries and soft failures', () => {
  it('retries 5xx with backoff, then returns the failed status', async () => {
    const mock = mockFetch(() => ({ status: 503, headers: {}, body: '' }));
    const deps = makeDeps({ fetchImpl: mock.impl });
    const r = await httpGet(deps, 'http://a.public.test/x', { robots: false, retries: 2, backoffBaseMs: 1 });
    expect(r.status).toBe(503);
    expect(mock.calls.length).toBe(3);
  });

  it('honors Retry-After on 429', async () => {
    const mock = mockFetch((i) => (i === 0 ? { status: 429, headers: { 'retry-after': '1' } } : { status: 200, headers: {}, body: 'ok' }));
    const deps = makeDeps({ fetchImpl: mock.impl });
    const r = await httpGet(deps, 'http://a.public.test/x', { robots: false, retries: 1, backoffBaseMs: 1 });
    expect(r.status).toBe(200);
    expect(mock.calls.length).toBe(2);
  });

  it('hammering a failing domain trips the breaker; further calls make zero requests', async () => {
    const srv = await start((req, res) => text(res, 'boom', {}, 500));
    const deps = makeDeps({ allowPrivate: true });
    for (let i = 0; i < 5; i++) {
      const r = await httpGet(deps, srv.url('/x'), { robots: false, retries: 1, backoffBaseMs: 1 });
      expect(r.status).toBe(500);
    }
    const before = srv.requests.length;
    await expect(httpGet(deps, srv.url('/x'), { robots: false })).rejects.toMatchObject({ code: 'domain_cooling_down' });
    await sleepMs(150);
    expect(srv.requests.length).toBe(before);
    expect(deps.limiter.breaker('127.0.0.1:' + srv.port).state).toBe('open');
  });

  it('collapses concurrent identical requests (singleflight)', async () => {
    const mock = mockFetch(async () => {
      await sleepMs(150);
      return { status: 200, headers: {}, body: 'once' };
    });
    const deps = makeDeps({ fetchImpl: mock.impl });
    const [a, b] = await Promise.all([
      httpGet(deps, 'http://a.public.test/one', { robots: false }),
      httpGet(deps, 'http://a.public.test/one', { robots: false })
    ]);
    expect(a.body).toBe('once');
    expect(b.body).toBe('once');
    expect(mock.calls.length).toBe(1);
  });

  it('refuses bodies over the size cap', async () => {
    const srv = await start((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-length': '6000000' });
      res.end('small');
    });
    const deps = makeDeps({ allowPrivate: true });
    await expect(httpGet(deps, srv.url('/big'), { robots: false })).rejects.toMatchObject({ code: 'too_large' });
  });

  it('truncates oversized bodies when no content-length is given', async () => {
    const srv = await start((req, res) => text(res, 'y'.repeat(100)));
    const deps = makeDeps({ allowPrivate: true });
    const r = await httpGet(deps, srv.url('/t'), { robots: false, maxBytes: 50 });
    expect(r.body.length).toBe(50);
  });
});

describe('robots.txt', () => {
  it('blocks disallowed paths and caches the robots fetch', async () => {
    const srv = await start((req, res) => {
      if (req.url === '/robots.txt') {
        text(res, 'User-agent: *\nDisallow: /private/\nCrawl-delay: 2', { 'content-type': 'text/plain' });
      } else {
        text(res, article);
      }
    });
    const deps = makeDeps({ allowPrivate: true });
    const r = await httpGet(deps, srv.url('/ok'));
    expect(r.status).toBe(200);
    await expect(httpGet(deps, srv.url('/private/secret'))).rejects.toMatchObject({ code: 'robots_disallowed' });
    expect(srv.requests.filter((q) => q.url === '/robots.txt').length).toBe(1);
    expect(deps.limiter.snapshot().domains[`127.0.0.1:${srv.port}`].crawlDelayS).toBe(2);
  });

  it('prefers an agent-specific group over *', async () => {
    const srv = await start((req, res) => {
      if (req.url === '/robots.txt') {
        text(res, 'User-agent: webread\nDisallow: /\n\nUser-agent: *\nDisallow:', { 'content-type': 'text/plain' });
      } else {
        text(res, article);
      }
    });
    const deps = makeDeps({ allowPrivate: true });
    await expect(httpGet(deps, srv.url('/anything'))).rejects.toMatchObject({ code: 'robots_disallowed' });
  });
});

describe('parseRobots', () => {
  it('longest match wins, allow wins ties', () => {
    const body = 'User-agent: *\nDisallow: /x/\nAllow: /x/free';
    expect(parseRobots(body, 'webread', '/x/locked').allowed).toBe(false);
    expect(parseRobots(body, 'webread', '/x/free/item').allowed).toBe(true);
  });

  it('supports $ anchoring and wildcards', () => {
    const body = 'User-agent: *\nDisallow: /*.pdf$';
    expect(parseRobots(body, 'webread', '/a.pdf').allowed).toBe(false);
    expect(parseRobots(body, 'webread', '/a.pdf?x=1').allowed).toBe(true);
  });

  it('empty disallow means allow-all; missing group means allow', () => {
    expect(parseRobots('User-agent: *\nDisallow:', 'webread', '/x').allowed).toBe(true);
    expect(parseRobots('', 'webread', '/x').allowed).toBe(true);
  });
});
