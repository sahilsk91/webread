import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, type Browser } from 'playwright-core';
import { TabReader } from '../src/browser.js';
import { loadConfig, type Config } from '../src/config.js';
import { startTestServer, text, type TestServer } from './helpers.js';

const CHROME = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'].find((p) => existsSync(p));

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function handler() {
  return (req, res) => {
    const p = (req.url ?? '/').split('?')[0];
    if (p === '/article.html') return text(res, fixture('article.html'));
    if (p === '/feed.html') return text(res, fixture('feed.html'));
    if (p === '/shadow.html') return text(res, fixture('shadow.html'));
    if (p === '/postabort.html') return text(res, fixture('postabort.html'));
    if (p === '/late.html') return text(res, fixture('late.html'));
    if (p === '/slow.js') {
      return setTimeout(() => {
        text(
          res,
          "document.getElementById('app').textContent = 'HYDRATED-LATE-CONTENT that arrived after the DOM first went quiet.';",
          { 'content-type': 'application/javascript' }
        );
      }, 1200);
    }
    return text(res, 'not found', {}, 404);
  };
}

interface Chrome {
  proc: ChildProcess;
  port: number;
  dir: string;
}

function spawnChrome(): Promise<Chrome | null> {
  if (!CHROME) return Promise.resolve(null);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'webread-chrome-'));
  const proc = spawn(
    CHROME,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${dir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--remote-allow-origins=*',
      '--window-size=1280,800',
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('chrome did not report a devtools endpoint in 20s'));
    }, 20_000);
    let buf = '';
    proc.stderr?.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        resolve({ proc, port: Number(m[1]), dir });
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`chrome exited during startup (code ${code})`));
    });
  });
}

describe.skipIf(!CHROME)('TabReader (needs a disposable headless Chrome)', () => {
  let chrome: Chrome;
  let srv: TestServer;
  let reader: TabReader;
  let cfg: Config;
  let testBrowser: Browser;

  beforeAll(async () => {
    [chrome, srv] = (await Promise.all([spawnChrome(), startTestServer(handler())])) as [Chrome, TestServer];
    cfg = loadConfig({ WEBREAD_CDP_URL: `http://127.0.0.1:${chrome.port}` } as NodeJS.ProcessEnv);
    reader = new TabReader(cfg);
    // A second connection that keeps long-lived tabs open for the reader to resolve.
    testBrowser = await chromium.connectOverCDP(`http://127.0.0.1:${chrome.port}`);
    const ctx = await testBrowser.newContext();
    for (const f of ['article.html', 'feed.html', 'shadow.html']) {
      const p = await ctx.newPage();
      await p.goto(srv.url(`/${f}`), { waitUntil: 'load' });
    }
  });

  afterAll(async () => {
    await reader.close();
    await testBrowser.close().catch(() => {});
    chrome.proc.kill('SIGKILL');
    if (chrome.proc.exitCode === null) {
      await new Promise<void>((resolve) => chrome.proc.once('exit', () => resolve()));
    }
    try {
      rmSync(chrome.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Chrome can hold files briefly after exit on CI runners; temp cleanup is best-effort.
    }
    await srv.close();
  });

  it('lists tabs with title and url', async () => {
    const tabs = await reader.tabs();
    const titles = tabs.map((t) => t.title);
    expect(titles).toContain('Reading List Test Article');
    expect(titles).toContain('Virtualized Feed');
    expect(titles).toContain('Shadow Fixture');
    const web = tabs.filter((t) => t.url !== 'about:blank'); // chrome spawns with one blank tab
    expect(web.every((t) => t.url.startsWith('http://127.0.0.1:'))).toBe(true);
    expect(tabs.map((t) => t.index)).toEqual(tabs.map((_, i) => i));
  });

  it('read(auto) extracts the article and excludes boilerplate', async () => {
    const r = await reader.read({ tab: 'article.html' });
    expect(r.title).toBe('Reading List Test Article');
    expect(r.text).toContain('How Token Buckets Pace Traffic');
    expect(r.text).toContain('politest possible queue');
    expect(r.blockedRequests).toBe(0);
    expect(r.text).not.toContain('NAVIGATION-SITE-LINKS');
    expect(r.text).not.toContain('FOOTER-BOILERPLATE');
    expect(r.text).not.toContain('COOKIE-BANNER-BLORP');
    expect(r.text).not.toContain('SIDEBAR-RELATED-NOISE');
  });

  it('read(text) keeps visible page text minus noise classes', async () => {
    const r = await reader.read({ tab: 'article.html' }, { mode: 'text' });
    expect(r.text).toContain('SIDEBAR-RELATED-NOISE');
    expect(r.text).not.toContain('COOKIE-BANNER-BLORP');
  });

  it('read(css) scopes to a selector; no match is a typed error', async () => {
    const r = await reader.read({ tab: 'article.html' }, { mode: 'css', cssSel: 'pre' });
    expect(r.text).toContain('delay = random()');
    await expect(
      reader.read({ tab: 'article.html' }, { mode: 'css', cssSel: '#does-not-exist' })
    ).rejects.toMatchObject({ code: 'css_selector_no_match' });
  });

  it('snap pierces open shadow DOM and keeps light text', async () => {
    const r = await reader.snap({ tab: 'shadow.html' });
    expect(r.text).toContain('LIGHT-TEXT-VISIBLE');
    expect(r.text).toContain('SHADOW-SECRET-42');
    expect(r.blockedRequests).toBe(0);
  });

  it('find returns matching lines, case-insensitive, deduped', async () => {
    const r = await reader.find({ tab: 'shadow.html' }, 'shadow-secret-42');
    expect(r.hits.length).toBeGreaterThanOrEqual(1);
    expect(r.hits[0]).toContain('SHADOW-SECRET-42');
    const none = await reader.find({ tab: 'shadow.html' }, 'zzz-not-on-page');
    expect(none.hits).toEqual([]);
  });

  it('read waits out a pre-hydration shell instead of returning empty text', async () => {
    const p = await testBrowser.contexts()[0].newPage();
    await p.goto(srv.url('/late.html'), { waitUntil: 'commit' });
    const r = await reader.read({ tab: 'late.html' });
    expect(r.text).toContain('HYDRATED-LATE-CONTENT');
  }, 20_000);

  it('scrollread collects all 30 virtualized feed items exactly once', async () => {
    const r = await reader.scrollread({ tab: 'feed.html' }, { steps: 30 });
    expect(r.steps).toBeGreaterThan(1);
    expect(r.blockedRequests).toBe(0);
    for (let i = 0; i < 30; i++) {
      const matches = r.items.filter((t) => t.includes(`FEED-ITEM-${i} `));
      expect(matches, `item ${i}`).toHaveLength(1);
    }
    expect(r.items.length).toBe(30);
  }, 60_000);

  it('aborts non-GET requests made while attached and records zero POSTs', async () => {
    const r = await reader.read({ url: srv.url('/postabort.html') });
    expect(r.text).toContain('POST-ABORT-PAGE-TEXT');
    expect(r.blockedRequests).toBeGreaterThanOrEqual(1);
    await new Promise((res) => setTimeout(res, 500));
    expect(srv.requests.filter((q) => q.method === 'POST')).toHaveLength(0);
  }, 30_000);

  it('refuses to open human-paced (logged-in social) domains autonomously', async () => {
    await expect(reader.read({ url: 'https://www.instagram.com/p/somepost/' })).rejects.toMatchObject({
      code: 'human_paced_refusal'
    });
  });

  it('rejects non-http schemes', async () => {
    await expect(reader.read({ url: 'file:///etc/passwd' })).rejects.toMatchObject({ code: 'invalid_url' });
  });

  it('errors with chrome_unreachable on a dead CDP port', async () => {
    const dead = new TabReader(loadConfig({ WEBREAD_CDP_URL: 'http://127.0.0.1:1' } as NodeJS.ProcessEnv));
    await expect(dead.tabs()).rejects.toMatchObject({ code: 'chrome_unreachable' });
    await dead.close();
  });

  it('tab_not_found carries a helpful message', async () => {
    await expect(reader.read({ tab: 'https://no-such-page.example' })).rejects.toMatchObject({
      code: 'tab_not_found'
    });
  });

  it('disconnects after the idle window and reconnects transparently', async () => {
    const idle = new TabReader(cfg, 250);
    const r = await idle.read({ tab: 'shadow.html' });
    expect(r.text).toContain('LIGHT-TEXT-VISIBLE');
    await new Promise((res) => setTimeout(res, 500));
    expect((idle as unknown as { browser: Browser | null }).browser).toBeNull();
    const tabs = await idle.tabs();
    expect(tabs.length).toBeGreaterThanOrEqual(3);
    await idle.close();
  });

  it('close() disconnects without killing the browser', async () => {
    await reader.close();
    const resp = await fetch(`http://127.0.0.1:${chrome.port}/json/version`);
    expect(resp.ok).toBe(true);
  });
});
