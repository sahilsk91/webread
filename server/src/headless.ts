import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { accessSync, constants } from 'node:fs';
import { hostOf } from './canonical.js';
import { isHumanPaced, type Config } from './config.js';
import { isJsShell } from './extract.js';
import type { HttpDeps } from './http.js';
import type { Limiter } from './limiter.js';
import { assertSafeTarget, classifySoftBlock } from './security.js';
import { READ_SCRIPT, SETTLE_SCRIPT } from './browser.js';
import { WebreadError } from './util.js';

export interface T2Result {
  url: string;
  title: string;
  text: string;
  blockedRequests: number;
}

const QUIET_MS = 500;
const MAX_MS = 8000;
/** Resource types never needed for text extraction. */
const BLOCKED_TYPES = new Set(['image', 'media', 'font']);

const CHROME_CANDIDATES = [
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium'
];

export function findChrome(cfg: Config): string | null {
  // An explicit path is authoritative: a bad value disables the pool rather
  // than silently falling back.
  if (cfg.chromePath) {
    try {
      accessSync(cfg.chromePath, constants.X_OK);
      return cfg.chromePath;
    } catch {
      return null;
    }
  }
  for (const c of CHROME_CANDIDATES) {
    try {
      accessSync(c, constants.X_OK);
      return c;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** The pool exists only when a runnable Chrome/Chromium is around. */
export function buildT2(cfg: Config, limiter: Limiter, lookup?: HttpDeps['lookup'], allowPrivate?: boolean): HeadlessPool | undefined {
  return findChrome(cfg) ? new HeadlessPool(cfg, limiter, { lookup, allowPrivate }) : undefined;
}

export interface T2Opts {
  idleMs?: number;
  maxConcurrent?: number;
  /** DNS override for the SSRF guard (test hook). */
  lookup?: HttpDeps['lookup'];
  /** Test hook only: skip IP-range checks so tests can exercise the pool over loopback. */
  allowPrivate?: boolean;
}

/**
 * Tier-2 fallback for pages whose content only exists after JavaScript:
 * one persistent headless Chrome (system binary), a fresh context per
 * request, images/media/fonts blocked, non-GET/HEAD requests aborted, at
 * most 2 concurrent contexts, closed after 60s idle. Read-only: only the
 * fixed scripts from browser.ts run in pages.
 */
export class HeadlessPool {
  private browser: Browser | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private waiters: Array<() => void> = [];
  private active = 0;

  constructor(
    private cfg: Config,
    private limiter: Limiter,
    private opts: T2Opts = {}
  ) {}

  // ------------------------------------------------------------------ lifecycle

  private async ensureLaunched(): Promise<void> {
    if (this.browser && this.browser.isConnected()) return;
    const exe = findChrome(this.cfg);
    if (!exe) {
      throw new WebreadError(
        'chrome_missing',
        'no Chrome/Chromium executable found for the headless pool',
        'set WEBREAD_CHROME to the chrome binary path, or install chromium; or read the page from a user tab instead'
      );
    }
    try {
      this.browser = await chromium.launch({
        executablePath: exe,
        headless: true,
        args: ['--no-sandbox', '--no-first-run', '--disable-gpu', '--disable-dev-shm-usage']
      });
    } catch (e) {
      throw new WebreadError(
        'chrome_launch_failed',
        `could not launch headless chrome: ${e instanceof Error ? e.message : e}`,
        'try a different binary via WEBREAD_CHROME; or read the page from a user tab instead'
      );
    }
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      const b = this.browser;
      this.browser = null;
      if (b) void b.close().catch(() => {});
    }, this.opts.idleMs ?? 60_000);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  /** Disconnect (this browser is ours; closing it is safe). */
  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const b = this.browser;
    this.browser = null;
    if (b) await b.close().catch(() => {});
  }

  // ------------------------------------------------------------------ slots

  /** Concurrency gate: at most maxConcurrent contexts at once. */
  private async slot(): Promise<() => void> {
    const max = this.opts.maxConcurrent ?? 2;
    if (this.active < max) {
      this.active += 1;
      return () => this.releaseSlot();
    }
    return new Promise((res) => this.waiters.push(() => res(() => this.releaseSlot())));
  }

  private releaseSlot(): void {
    const next = this.waiters.shift();
    if (next) next(); // hand the slot over without changing the count
    else this.active -= 1;
  }

  // ------------------------------------------------------------------ read

  async read(rawUrl: string): Promise<T2Result> {
    let u: URL;
    try {
      u = new URL(rawUrl);
    } catch {
      throw new WebreadError('invalid_url', `not a URL: ${rawUrl}`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new WebreadError('invalid_url', `only http(s) URLs can be read here, not ${u.protocol}`);
    }
    if (isHumanPaced(u.host, this.cfg.humanPaced)) {
      throw new WebreadError(
        'human_paced_refusal',
        `webread will not open ${u.host} on its own; it is a logged-in social platform`,
        'read it from a tab the user already has open (pass tab instead of url)'
      );
    }
    // Strict SSRF guard on the entry URL: the browser re-fetches it on its
    // own, so re-check even though the HTTP tier already validated it.
    // (Redirects the browser follows on its own are a known limitation.)
    await assertSafeTarget(u.href, { lookup: this.opts.lookup, allowPrivate: this.opts.allowPrivate });
    await this.ensureLaunched();
    // Politeness: hold a limiter token for the whole browser-driven op
    // (the browser's own subrequests all fire while we hold it).
    const release = await this.limiter.acquire(hostOf(u.href));
    const freeSlot = await this.slot();
    let ctx: BrowserContext | null = null;
    try {
      ctx = await this.browser!.newContext({ serviceWorkers: 'block' });
      let blocked = 0;
      await ctx.route('**/*', (route, req) => {
        const method = req.method().toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
          blocked += 1;
          void route.abort('blockedbyclient').catch(() => {});
          return;
        }
        if (BLOCKED_TYPES.has(req.resourceType())) {
          void route.abort('blockedbyclient').catch(() => {});
          return;
        }
        void route.continue().catch(() => {});
      });
      const page = await ctx.newPage();
      try {
        await page.goto(u.href, { waitUntil: 'load', timeout: 45_000 });
      } catch (e) {
        throw new WebreadError(
          'page_load_failed',
          `could not load ${u.href} in the headless pool: ${e instanceof Error ? e.message : e}`,
          'the site may be down or may block automated browsers; do not retry in a loop'
        );
      }
      await page.evaluate(SETTLE_SCRIPT, [QUIET_MS, MAX_MS]);
      const r = await page.evaluate(READ_SCRIPT, ['auto', '']);
      const text = r.text ?? '';
      const soft = classifySoftBlock(text, r.title ?? '');
      if (soft) {
        this.limiter.report(hostOf(page.url()), { kind: 'soft_block' });
        throw new WebreadError(
          soft,
          `${page.url()} served a bot-check or login wall even after rendering`,
          'do not retry and do not try to bypass it; ask the user to open the page in their own browser'
        );
      }
      if (text.trim().length < 50) {
        throw new WebreadError(
          'js_shell_required',
          `${page.url()} produced no readable content even after JavaScript rendering`,
          'the page may need a login or interaction; ask the user to open it in a tab and read the tab'
        );
      }
      return { url: page.url(), title: r.title ?? '', text, blockedRequests: blocked };
    } finally {
      await ctx?.close().catch(() => {});
      freeSlot();
      release();
      this.armIdle();
    }
  }
}
