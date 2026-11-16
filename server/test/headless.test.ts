import { describe, expect, it, afterAll } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { buildDeps, readUrlBody, type Deps } from '../src/tools.js';
import { HeadlessPool, buildT2, findChrome } from '../src/headless.js';
import { Limiter, realClock } from '../src/limiter.js';
import { Cache } from '../src/cache.js';
import { startTestServer, text, type TestServer } from './helpers.js';

const CHROME = findChrome(loadConfig({} as NodeJS.ProcessEnv));

const servers: TestServer[] = [];
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

async function start(handler: Parameters<typeof startTestServer>[0]): Promise<TestServer> {
  const s = await startTestServer(handler);
  servers.push(s);
  return s;
}

const pools: HeadlessPool[] = [];
afterAll(async () => {
  await Promise.all(pools.map((p) => p.close()));
});

function makeDeps(cfg: Config): Deps {
  const deps = buildDeps(cfg);
  const lookup: Deps['http']['lookup'] = async () => [{ address: '1.2.3.4', family: 4 }];
  deps.http.lookup = lookup;
  deps.http.allowPrivate = true;
  deps.limiter = new Limiter(realClock, cfg.budget, () => ({ rps: 100, concurrency: 4 }));
  deps.http.limiter = deps.limiter;
  deps.cache = new Cache(':memory:');
  deps.http.cache = deps.cache;
  deps.t2 = buildT2(cfg, deps.limiter, lookup, true);
  if (deps.t2) pools.push(deps.t2);
  return deps;
}

describe.skipIf(!CHROME)('tier-2 headless pool (needs a Chrome binary)', () => {
  it('finds the system chrome, and a bogus WEBREAD_CHROME disables the pool', () => {
    expect(CHROME).toBeTruthy();
    expect(buildT2(loadConfig({ WEBREAD_CHROME: '/no/such/chrome' } as NodeJS.ProcessEnv), new Limiter())).toBeUndefined();
  });

  it('readUrlBody falls back to tier-2 for JS shells and returns rendered text', async () => {
    const srv = await start((req, res) => {
      const p = (req.url ?? '/').split('?')[0];
      if (p === '/robots.txt') return text(res, 'not found', { 'content-type': 'text/plain' }, 404);
      if (p === '/shell') {
        // >50KB HTML with no server-rendered text: a real app shell.
        return text(
          res,
          `<!doctype html><html><head><title>App Shell</title></head><body><div id="root"></div><script>document.getElementById("root").textContent = "rendered by javascript only — the client bundle produced this paragraph and this one too, so the readable threshold is comfortably passed.";</script><!-- ${'x'.repeat(60_000)} --></body></html>`
        );
      }
      return text(res, 'nf', {}, 404);
    });
    const deps = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    expect(deps.t2).toBeDefined();
    const body = await readUrlBody(deps, srv.url('/shell'));
    expect(body).toContain('rendered by javascript only');
    expect(body).toContain('# App Shell');

    // Without a pool the same URL keeps the typed error pointing at tabs.
    const depsNoT2 = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    depsNoT2.t2 = undefined;
    await expect(readUrlBody(depsNoT2, srv.url('/shell'))).rejects.toMatchObject({ code: 'js_shell_required' });
  }, 60_000);

  it('aborts non-GET requests in its own contexts', async () => {
    const srv = await start((req, res) => {
      const p = (req.url ?? '/').split('?')[0];
      if (p === '/postabort') {
        return text(
          res,
          '<!doctype html><html><head><title>Post Abort</title></head><body><p>POST-ABORT-PAGE-TEXT with plenty of content for the block threshold to pass.</p><script>setTimeout(() => { fetch("/api/post", { method: "POST", body: "{\\"x\\":1}" }).catch(() => {}); }, 300);</script></body></html>'
        );
      }
      return text(res, 'nf', {}, 404);
    });
    const deps = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    const r = await deps.t2!.read(srv.url('/postabort'));
    expect(r.text).toContain('POST-ABORT-PAGE-TEXT');
    expect(r.blockedRequests).toBeGreaterThanOrEqual(1);
    await new Promise((res) => setTimeout(res, 600));
    expect(srv.requests.filter((q) => q.method === 'POST')).toHaveLength(0);
  }, 60_000);

  it('blocks image/media/font requests before they hit the network', async () => {
    const srv = await start((req, res) => {
      const p = (req.url ?? '/').split('?')[0];
      if (p === '/imgpage') {
        return text(
          res,
          '<!doctype html><html><head><title>Img Page</title></head><body><p>IMG-BLOCK-TEST paragraph with enough text to be a content block here.</p><img src="/img.png"><video src="/movie.mp4"></video></body></html>'
        );
      }
      return text(res, 'nf', {}, 404);
    });
    const deps = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    const r = await deps.t2!.read(srv.url('/imgpage'));
    expect(r.text).toContain('IMG-BLOCK-TEST');
    const hit = srv.requests.filter((q) => q.url === '/img.png' || q.url === '/movie.mp4');
    expect(hit).toHaveLength(0);
  }, 60_000);

  it('caps concurrent contexts at 2', async () => {
    let cur = 0;
    let peak = 0;
    const srv = await start((req, res) => {
      cur += 1;
      peak = Math.max(peak, cur);
      setTimeout(() => {
        cur -= 1;
        text(res, '<!doctype html><html><head><title>Slow</title></head><body><p>SLOW-PAGE-BODY rendered after a delay with enough filler text to read well.</p></body></html>');
      }, 250);
    });
    const deps = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    const urls = [srv.url('/a'), srv.url('/b'), srv.url('/c')];
    await Promise.all(urls.map((u) => deps.t2!.read(u)));
    expect(peak).toBe(2);
  }, 60_000);

  it('closes after idle and relaunches transparently', async () => {
    const srv = await start((req, res) => {
      text(res, '<!doctype html><html><head><title>Idle</title></head><body><p>IDLE-RELAUNCH-TEST paragraph with enough text to be readable after rendering.</p></body></html>');
    });
    const deps = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    const pool = new HeadlessPool(loadConfig({} as NodeJS.ProcessEnv), deps.limiter, {
      idleMs: 300,
      lookup: deps.http.lookup,
      allowPrivate: true
    });
    pools.push(pool);
    const r1 = await pool.read(srv.url('/'));
    expect(r1.text).toContain('IDLE-RELAUNCH-TEST');
    await new Promise((res) => setTimeout(res, 600));
    expect((pool as unknown as { browser: unknown }).browser).toBeNull();
    const r2 = await pool.read(srv.url('/'));
    expect(r2.text).toContain('IDLE-RELAUNCH-TEST');
    await pool.close();
  }, 60_000);

  it('refuses human-paced domains without launching', async () => {
    const deps = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    await expect(deps.t2!.read('https://www.instagram.com/p/xyz/')).rejects.toMatchObject({
      code: 'human_paced_refusal'
    });
  });

  it('rejects non-http schemes', async () => {
    const deps = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    await expect(deps.t2!.read('file:///etc/passwd')).rejects.toMatchObject({ code: 'invalid_url' });
  });

  it('reports a soft block as typed error and reports it to the limiter', async () => {
    const srv = await start((req, res) => {
      text(
        res,
        `<html><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing. Please turn JavaScript on and reload the page. ${'filler '.repeat(200)}</p></body></html>`
      );
    });
    const deps = makeDeps(loadConfig({} as NodeJS.ProcessEnv));
    const host = `127.0.0.1:${srv.port}`;
    await expect(deps.t2!.read(srv.url('/'))).rejects.toMatchObject({ code: 'soft_block' });
    expect(deps.limiter.breaker(host).state).toBe('open');
  }, 60_000);
});
