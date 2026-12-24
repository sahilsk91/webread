import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from 'playwright-core';
import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostOf } from './canonical.js';
import { isHumanPaced, type Config } from './config.js';
import { assertSafeTarget } from './security.js';
import { WebreadError, log, sha1 } from './util.js';

export interface TabInfo {
  index: number;
  title: string;
  url: string;
}

/** Either an existing tab (substring of URL or title, or an index) or a URL to open. */
export type Target = { tab: string } | { url: string };

export interface ReadOpts {
  mode?: 'auto' | 'text' | 'css';
  cssSel?: string;
}

export interface ScrollOpts {
  /** 1..30 scroll steps; default 15. */
  steps?: number;
  quietMs?: number;
  maxMs?: number;
}

export interface ReadResult {
  url: string;
  title: string;
  text: string;
  blockedRequests: number;
}

export interface SnapResult extends ReadResult {
  blocks: string[];
}

export interface FindResult {
  url: string;
  title: string;
  query: string;
  hits: string[];
  blockedRequests: number;
}

export interface ScrollResult {
  url: string;
  title: string;
  items: string[];
  steps: number;
  blockedRequests: number;
}

interface Intercept {
  blocked(): number;
  disable(): Promise<void>;
}

interface Session {
  page: Page;
  blocked(): number;
  end(): Promise<void>;
}

const SETTLE_QUIET_MS = 500;
const SETTLE_MAX_MS = 8000;
const BLOCK_MIN_CHARS = 20;
/** Human scroll pauses are irregular; a fixed 500ms metronome is a bot tell. */
const HUMAN_SETTLE_MIN_MS = 320;
const HUMAN_SETTLE_MAX_MS = 1050;
const HUMAN_OP_GAP_MIN_MS = 900;
const HUMAN_OP_GAP_MAX_MS = 2400;
/** A quiet DOM can still be an empty SPA shell, so give hydration a window. */
const CONTENT_WAIT_MS = 4000;

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Fixed, audited in-page scripts. They are plain sources on purpose: no eval of
 * page-controlled strings, no network access, no DOM writes — read-only walks.
 * Each takes exactly one array argument (Playwright serializes the function).
 */
function makeScript<T>(src: string): T {
  return new Function(`return (${src});`)() as T;
}

/** Wait until the DOM has been quiet for quietMs (or give up after maxMs). */
export const SETTLE_SCRIPT = makeScript<(args: number[]) => Promise<number>>(String.raw`
(args) => {
  const [quietMs, maxMs] = args || [500, 8000];
  return new Promise((resolve) => {
    const t0 = Date.now();
    let last = t0;
    let mo = null;
    try {
      mo = new MutationObserver(() => { last = Date.now(); });
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    } catch (e) { /* proceed without the observer */ }
    const iv = setInterval(() => {
      const now = Date.now();
      if (now - last >= quietMs || now - t0 >= maxMs) {
        clearInterval(iv);
        if (mo) mo.disconnect();
        resolve(Math.round(now - t0));
      }
    }, 100);
  });
}`);

/** Shared DOM helpers for the reading scripts (injected into each script body). */
const DOM_PRELUDE = String.raw`
const NOISE_RE = /cookie|consent|gdpr|newsletter|paywall|modal|popup|overlay|interstitial|breadcrumb|sidebar/i;
const SKIP_TAGS = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','IFRAME','CANVAS','LINK','META','SOURCE','TRACK','OBJECT','EMBED','AUDIO','VIDEO','MAP','DATALIST','OPTION','SELECT','BUTTON','INPUT','TEXTAREA']);
const BLOCK_TAGS = new Set(['P','H1','H2','H3','H4','H5','H6','LI','BLOCKQUOTE','PRE','FIGCAPTION','DD','DT','TD','TH','DIV','SECTION','ARTICLE','ASIDE','NAV','HEADER','FOOTER','UL','OL','TABLE','FIGURE','MAIN','DL','ADDRESS']);
const BLOCK_SEL = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,figcaption,dd,dt,td,[role=article]';
function visible(el) {
  if (el.closest('[aria-hidden="true"]')) return false;
  let cs;
  try { cs = getComputedStyle(el); } catch (e) { return false; }
  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  if (cs.position === 'fixed') return false;
  if (cs.position === 'absolute') {
    const vh = window.innerHeight || 900;
    const vw = window.innerWidth || 1280;
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) return false;
  }
  return true;
}
function noisy(el) {
  if (el.id && NOISE_RE.test(el.id)) return true;
  for (const c of el.classList) if (NOISE_RE.test(c)) return true;
  return false;
}
function isBlockEl(el) {
  if (BLOCK_TAGS.has(el.tagName)) return true;
  const d = getComputedStyle(el).display;
  return d === 'block' || d === 'flex' || d === 'grid' || d === 'list-item' || d === 'table' || d === 'table-row' || d === 'table-cell';
}
function walkText(root, out) {
  let buf = [];
  const flush = () => {
    if (!buf.length) return;
    const t = buf.join(' ').replace(/\s+/g, ' ').trim();
    buf = [];
    if (t) out.push(t);
  };
  const visit = (node) => {
    if (node.nodeType === 3) { buf.push(node.nodeValue); return; }
    if (node.nodeType !== 1) return;
    const el = node;
    if (SKIP_TAGS.has(el.tagName) || !visible(el) || noisy(el)) return;
    const kids = () => {
      for (const c of el.childNodes) visit(c);
      if (el.shadowRoot) for (const c of el.shadowRoot.childNodes) visit(c);
    };
    if (isBlockEl(el)) { flush(); kids(); flush(); } else { kids(); }
  };
  const walkKids = (n) => {
    for (const c of n.childNodes) visit(c);
    if (n.nodeType === 1 && n.shadowRoot) for (const c of n.shadowRoot.childNodes) visit(c);
  };
  if (root.nodeType === 11) { for (const c of root.childNodes) visit(c); }
  else walkKids(root);
  flush();
}
function pickRoot(mode, cssSel) {
  if (mode === 'css') {
    const el = cssSel ? document.querySelector(cssSel) : null;
    if (!el) throw new Error('css selector matched nothing: ' + cssSel);
    return el;
  }
  if (mode === 'text') return document.body || document.documentElement;
  for (const sel of ['main', '[role=main]', 'article', '[itemprop="articleBody"]', '#content', '.content']) {
    for (const el of document.querySelectorAll(sel)) {
      if (visible(el) && (el.innerText || '').trim().length > 200) return el;
    }
  }
  let best = document.body || document.documentElement;
  let bestLen = -1;
  const pool = [...document.querySelectorAll('main,article,section,div')].slice(0, 400);
  for (const el of pool) {
    if (!visible(el)) continue;
    let t = '';
    try { t = el.innerText || ''; } catch (e) { t = ''; }
    if (t.length > bestLen) { bestLen = t.length; best = el; }
  }
  return best;
}`;

/** Read visible text of the chosen root, one line per block boundary. */
export const READ_SCRIPT = makeScript<(args: string[]) => { title: string; text: string; error?: string }>(String.raw`
(args) => {
  ${DOM_PRELUDE}
  const [mode, cssSel] = args || ['auto', ''];
  let root;
  try { root = pickRoot(mode, cssSel); }
  catch (e) { return { title: document.title || '', text: '', error: String((e && e.message) || e) }; }
  const out = [];
  walkText(root, out);
  return { title: document.title || '', text: out.join('\n') };
}`);

/** Content blocks (innermost matches of BLOCK_SEL), optionally visible-only. */
export const BLOCKS_SCRIPT = makeScript<(args: unknown[]) => string[]>(String.raw`
(args) => {
  ${DOM_PRELUDE}
  const [visibleOnly, minChars] = args || [true, ${BLOCK_MIN_CHARS}];
  const roots = [];
  const stack = [document];
  while (stack.length) {
    const r = stack.pop();
    roots.push(r);
    for (const el of r.querySelectorAll('*')) if (el.shadowRoot) stack.push(el.shadowRoot);
  }
  const seen = new Set();
  const out = [];
  for (const r of roots) {
    for (const el of r.querySelectorAll(BLOCK_SEL)) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.querySelector(BLOCK_SEL)) continue;
      if (visibleOnly && !visible(el)) continue;
      if (noisy(el)) continue;
      const sub = [];
      walkText(el, sub);
      const t = sub.join(' ').replace(/\s+/g, ' ').trim();
      if (t.length >= (minChars || ${BLOCK_MIN_CHARS})) out.push(t);
    }
  }
  return out;
}`);

export interface ScrollTarget {
  kind: 'window' | 'element' | 'end';
  /** Viewport point to place the pointer before wheeling. */
  x: number;
  y: number;
  /** Height of the scrolling viewport, used to size the wheel delta. */
  h: number;
}

/** Locate the scrolling surface and a point inside it; the wheel is sent from Node. */
export const SCROLL_TARGET_SCRIPT = makeScript<() => ScrollTarget>(String.raw`
() => {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 900;
  const doc = document.scrollingElement || document.documentElement;
  if (doc && doc.scrollHeight - doc.clientHeight > 4 && doc.scrollTop < doc.scrollHeight - doc.clientHeight - 4) {
    return { kind: 'window', x: Math.round(vw / 2), y: Math.round(vh / 2), h: doc.clientHeight };
  }
  let best = null;
  let bestDelta = 0;
  for (const el of document.querySelectorAll('div,ul,ol,section,main,article,table,tbody')) {
    const dy = el.scrollHeight - el.clientHeight;
    if (el.clientHeight > 120 && dy > bestDelta) {
      const ov = getComputedStyle(el).overflowY;
      if (ov === 'auto' || ov === 'scroll') { bestDelta = dy; best = el; }
    }
  }
  if (best && best.scrollTop < bestDelta - 4) {
    const r = best.getBoundingClientRect();
    return {
      kind: 'element',
      x: Math.round(clamp(r.left + r.width / 2, 8, vw - 8)),
      y: Math.round(clamp(r.top + r.height / 2, 8, vh - 8)),
      h: best.clientHeight
    };
  }
  return { kind: 'end', x: 0, y: 0, h: 0 };
}`);

/**
 * Read-only reader over the user's Chrome via CDP. Hard rules enforced here:
 * - every op arms raw-CDP Fetch interception first and aborts any non-GET/HEAD
 *   request the page attempts while we are attached (fail closed);
 * - no typing, clicking, JS eval of arbitrary strings: only the fixed scripts
 *   above;
 * - the connection is disconnected after 60s idle; Chrome itself is never
 *   killed.
 */
export class TabReader {
  private browser: Browser | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHumanOp = new Map<string, number>();

  constructor(
    private cfg: Config,
    private idleMs = 60_000
  ) {}

  // ------------------------------------------------------------------ lifecycle

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      const b = this.browser;
      this.browser = null;
      if (b) void b.close().catch(() => {});
    }, this.idleMs);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  private async ensureConnected(): Promise<void> {
    if (this.browser && this.browser.isConnected()) return;
    try {
      this.browser = await chromium.connectOverCDP(this.cfg.cdpUrl, { timeout: 5000 });
    } catch (e) {
      log('cdp connect failed:', e instanceof Error ? e.message : e);
      throw new WebreadError(
        'chrome_unreachable',
        `cannot reach Chrome DevTools at ${this.cfg.cdpUrl}`,
        'run scripts/launch-chrome.sh (starts a dedicated Chrome profile on 127.0.0.1:9222) or point WEBREAD_CDP_URL at a running Chrome'
      );
    }
  }

  /** Disconnect from Chrome. Never terminates the browser itself. */
  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const b = this.browser;
    this.browser = null;
    if (b) await b.close().catch(() => {});
  }

  // ------------------------------------------------------------------ launch / open

  private resolveChromeExe(): string | null {
    const candidates = [
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium'
    ];
    if (this.cfg.chromePath) {
      try {
        accessSync(this.cfg.chromePath, constants.X_OK);
        return this.cfg.chromePath;
      } catch {
        return null;
      }
    }
    for (const c of candidates) {
      try {
        accessSync(c, constants.X_OK);
        return c;
      } catch {
        /* try next */
      }
    }
    return null;
  }

  private async launchChrome(): Promise<void> {
    const exe = this.resolveChromeExe();
    if (!exe) {
      throw new WebreadError(
        'chrome_unavailable',
        'no Chrome/Chromium found to launch',
        'install Chrome/Chromium or set WEBREAD_CHROME to its path'
      );
    }
    const cdp = new URL(this.cfg.cdpUrl);
    if (cdp.hostname !== '127.0.0.1' && cdp.hostname !== 'localhost') {
      throw new WebreadError(
        'chrome_unreachable',
        `cannot auto-launch Chrome for remote endpoint ${this.cfg.cdpUrl}`,
        'run Chrome there manually with remote debugging enabled, or point WEBREAD_CDP_URL at 127.0.0.1'
      );
    }
    const port = cdp.port || '9222';
    const profile = process.env.WEBREAD_BROWSER_PROFILE || path.join(os.homedir(), '.claude-browser');
    mkdirSync(profile, { recursive: true });
    const child = spawn(
      exe,
      [
        '--remote-debugging-address=127.0.0.1',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check'
      ],
      { detached: true, stdio: 'ignore' }
    );
    child.unref();
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (r.ok) return;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new WebreadError(
      'chrome_unreachable',
      `Chrome did not expose DevTools on 127.0.0.1:${port} within 10s`,
      'run scripts/launch-chrome.sh manually to diagnose'
    );
  }

  /** Launch the dedicated sandbox Chrome (if needed), open a tab at `url`, and return its index. */
  async open(url: string): Promise<{ index: number; title: string; url: string; launched: boolean }> {
    await assertSafeTarget(url);
    let launched = false;
    try {
      await this.ensureConnected();
    } catch (e) {
      if (!(e instanceof WebreadError) || e.code !== 'chrome_unreachable') throw e;
      await this.launchChrome();
      launched = true;
      await this.ensureConnected();
    }
    const ctx: BrowserContext = this.browser!.contexts()[0] ?? (await this.browser!.newContext());
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    const idx = this.pages().indexOf(page);
    const info = { index: idx >= 0 ? idx : 0, title: await page.title().catch(() => ''), url: page.url(), launched };
    this.armIdle();
    return info;
  }

  // ------------------------------------------------------------------ tabs

  private pages(): Page[] {
    const out: Page[] = [];
    if (!this.browser) return out;
    for (const ctx of this.browser.contexts()) for (const p of ctx.pages()) out.push(p);
    return out;
  }

  async tabs(): Promise<TabInfo[]> {
    await this.ensureConnected();
    const out: TabInfo[] = [];
    for (const p of this.pages()) {
      out.push({
        index: out.length,
        title: await p.title().catch(() => ''),
        url: p.url()
      });
    }
    return out;
  }

  private async resolveTab(tab: string): Promise<Page> {
    const list = await this.tabs();
    const hint = 'run the tabs tool to list current tabs';
    if (/^\d+$/.test(tab.trim())) {
      const idx = Number(tab.trim());
      if (idx < 0 || idx >= list.length) {
        throw new WebreadError('tab_not_found', `no tab at index ${idx} (0..${list.length - 1})`, hint);
      }
      return this.pages()[idx];
    }
    const q = tab.toLowerCase();
    const hit =
      list.find((t) => t.url.toLowerCase().includes(q)) ??
      list.find((t) => t.title.toLowerCase().includes(q));
    if (!hit) {
      throw new WebreadError('tab_not_found', `no open tab matches "${tab}"`, hint);
    }
    return this.pages()[hit.index];
  }

  // ------------------------------------------------------------------ human input

  /** Real wheel input at a jittered point, so the page sees trusted scroll events. */
  private async humanScroll(page: Page, t: ScrollTarget): Promise<void> {
    await page.mouse.move(t.x + rand(-36, 36), t.y + rand(-30, 30), {
      steps: Math.round(rand(6, 16))
    });
    const distance = Math.round(t.h * rand(0.55, 0.95));
    await page.mouse.wheel(0, distance);
    // Sometimes re-read a little, the way a person scrolls back up.
    if (Math.random() < 0.12) {
      await sleep(rand(220, 600));
      await page.mouse.wheel(0, -Math.round(distance * rand(0.08, 0.22)));
    }
  }

  /**
   * A quiet DOM can still be an empty SPA shell that booted after it settled.
   * Retry only while the document is incomplete, so empty pages still return fast.
   */
  private async readContent(
    page: Page,
    mode: string,
    cssSel: string
  ): Promise<{ title: string; text: string; error?: string }> {
    const deadline = Date.now() + CONTENT_WAIT_MS;
    for (;;) {
      const r = await page.evaluate(READ_SCRIPT, [mode, cssSel]);
      if (r.error || r.text.trim().length >= 20) return r;
      const rs = await page.evaluate(() => document.readyState).catch(() => 'complete');
      if (rs === 'complete' || Date.now() >= deadline) return r;
      await sleep(rand(200, 420));
    }
  }

  /** Space out separate tab ops on logged-in sites; internal scroll steps pace themselves. */
  private async paceHuman(url: string): Promise<void> {
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      return;
    }
    if (!isHumanPaced(host, this.cfg.humanPaced)) return;
    const last = this.lastHumanOp.get(host) ?? 0;
    const wait = last + rand(HUMAN_OP_GAP_MIN_MS, HUMAN_OP_GAP_MAX_MS) - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastHumanOp.set(host, Date.now());
  }

  // ------------------------------------------------------------------ hardening

  /**
   * Arm raw-CDP Fetch interception on the page: every request the page makes
   * while we are attached is paused; GET/HEAD continue, anything else is
   * failed with BlockedByClient. Detached again at the end of the op.
   */
  private async harden(page: Page): Promise<Intercept> {
    let cdp: CDPSession;
    try {
      cdp = await page.context().newCDPSession(page);
    } catch (e) {
      throw new WebreadError(
        'interception_unavailable',
        `could not open a CDP session on this tab: ${e instanceof Error ? e.message : e}`
      );
    }
    let blockedCount = 0;
    let enabled = false;
    try {
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
      enabled = true;
    } catch (e) {
      await cdp.detach().catch(() => {});
      throw new WebreadError(
        'interception_unavailable',
        `could not arm request interception on this tab: ${e instanceof Error ? e.message : e}`,
        'an unguardable tab is off limits for webread'
      );
    }
    const onPaused = (params: { requestId: string; request: { method: string; url: string } }) => {
      const method = (params.request?.method ?? 'GET').toUpperCase();
      if (method === 'GET' || method === 'HEAD') {
        void cdp.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      } else {
        blockedCount += 1;
        log('aborted non-read request', method, params.request?.url ?? '');
        void cdp
          .send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' })
          .catch(() => {});
      }
    };
    cdp.on('Fetch.requestPaused', onPaused);
    return {
      blocked: () => blockedCount,
      disable: async () => {
        try {
          if (enabled) await cdp.send('Fetch.disable', {});
        } catch {
          /* tab may already be gone */
        }
        cdp.off('Fetch.requestPaused', onPaused);
        await cdp.detach().catch(() => {});
      }
    };
  }

  // ------------------------------------------------------------------ sessions

  private async session(target: Target): Promise<Session> {
    if ('url' in target) {
      let u: URL;
      try {
        u = new URL(target.url);
      } catch {
        throw new WebreadError('invalid_url', `not a URL: ${target.url}`);
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new WebreadError('invalid_url', `only http(s) URLs can be opened here, not ${u.protocol}`);
      }
      if (isHumanPaced(u.host, this.cfg.humanPaced)) {
        throw new WebreadError(
          'human_paced_refusal',
          `webread will not open ${hostOf(target.url)} on its own; it is a logged-in social platform`,
          'read it from a tab the user already has open (pass tab instead of url)'
        );
      }
      await this.ensureConnected();
      const ctx = await this.browser!.newContext();
      const page = await ctx.newPage();
      await page.bringToFront().catch(() => {});
      let icpt: Intercept;
      try {
        icpt = await this.harden(page);
      } catch (e) {
        await ctx.close().catch(() => {});
        throw e;
      }
      try {
        await page.goto(target.url, { waitUntil: 'load', timeout: 45_000 });
      } catch (e) {
        await icpt.disable();
        await ctx.close().catch(() => {});
        throw new WebreadError(
          'page_load_failed',
          `could not load ${target.url}: ${e instanceof Error ? e.message : e}`,
          'the site may be down or may block automated browsers; do not retry in a loop'
        );
      }
      return {
        page,
        blocked: icpt.blocked,
        end: async () => {
          await icpt.disable();
          await ctx.close().catch(() => {});
        }
      };
    }
    await this.ensureConnected();
    const page = await this.resolveTab(target.tab);
    // Background tabs get their rendering updates (and thus scroll events)
    // throttled by Chrome; activate the tab so reads see current DOM.
    await page.bringToFront().catch(() => {});
    await this.paceHuman(page.url());
    const icpt = await this.harden(page);
    return {
      page,
      blocked: icpt.blocked,
      end: async () => {
        await icpt.disable();
      }
    };
  }

  private async run<T>(target: Target, fn: (s: Session) => Promise<T>): Promise<T> {
    // Idle means "no op in progress": cancel the pending timer for the
    // duration of the op and re-arm it when the op completes.
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const s = await this.session(target);
    try {
      return await fn(s);
    } finally {
      await s.end();
      this.armIdle();
    }
  }

  // ------------------------------------------------------------------ ops

  async read(target: Target, opts: ReadOpts = {}): Promise<ReadResult> {
    const mode = opts.mode ?? 'auto';
    if (mode === 'css' && !opts.cssSel) {
      throw new WebreadError('bad_request', 'mode "css" requires cssSel');
    }
    return this.run(target, async (s) => {
      await s.page.evaluate(SETTLE_SCRIPT, [SETTLE_QUIET_MS, SETTLE_MAX_MS]);
      const r = await this.readContent(s.page, mode, opts.cssSel ?? '');
      if (r.error) {
        throw new WebreadError('css_selector_no_match', r.error, 'check the selector; run snap to inspect the page structure');
      }
      return { url: s.page.url(), title: r.title, text: r.text, blockedRequests: s.blocked() };
    });
  }

  async snap(target: Target): Promise<SnapResult> {
    return this.run(target, async (s) => {
      await s.page.evaluate(SETTLE_SCRIPT, [SETTLE_QUIET_MS, SETTLE_MAX_MS]);
      const [r, blocks] = await Promise.all([
        this.readContent(s.page, 'text', ''),
        s.page.evaluate(BLOCKS_SCRIPT, [true, BLOCK_MIN_CHARS])
      ]);
      return { url: s.page.url(), title: r.title, text: r.text, blocks, blockedRequests: s.blocked() };
    });
  }

  async find(target: Target, query: string, opts: { limit?: number } = {}): Promise<FindResult> {
    if (!query.trim()) throw new WebreadError('bad_request', 'find needs a non-empty query');
    const limit = Math.max(1, opts.limit ?? 20);
    return this.run(target, async (s) => {
      await s.page.evaluate(SETTLE_SCRIPT, [SETTLE_QUIET_MS, SETTLE_MAX_MS]);
      const [r, blocks] = await Promise.all([
        this.readContent(s.page, 'text', ''),
        s.page.evaluate(BLOCKS_SCRIPT, [true, BLOCK_MIN_CHARS])
      ]);
      const q = query.toLowerCase();
      const seen = new Set<string>();
      const hits: string[] = [];
      for (const line of [...r.text.split('\n'), ...blocks]) {
        const t = line.trim();
        if (!t || !t.toLowerCase().includes(q)) continue;
        const key = sha1(t);
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push(t);
        if (hits.length >= limit) break;
      }
      return { url: s.page.url(), title: r.title, query, hits, blockedRequests: s.blocked() };
    });
  }

  /**
   * Walk a virtualized feed: capture visible blocks, scroll the page window or
   * the largest scrollable element, settle, repeat. Blocks are deduped by
   * content hash; stops after two captures with nothing new or step cap.
   */
  async scrollread(target: Target, opts: ScrollOpts = {}): Promise<ScrollResult> {
    const maxSteps = Math.min(30, Math.max(1, opts.steps ?? 15));
    const quietMs = opts.quietMs ?? SETTLE_QUIET_MS;
    const maxMs = opts.maxMs ?? SETTLE_MAX_MS;
    return this.run(target, async (s) => {
      await s.page.evaluate(SETTLE_SCRIPT, [quietMs, maxMs]);
      const seen = new Set<string>();
      const items: string[] = [];
      let noNew = 0;
      let steps = 0;
      for (;;) {
        const blocks = await s.page.evaluate(BLOCKS_SCRIPT, [true, BLOCK_MIN_CHARS]);
        let added = 0;
        for (const b of blocks) {
          const key = sha1(b);
          if (seen.has(key)) continue;
          seen.add(key);
          items.push(b);
          added += 1;
        }
        steps += 1;
        log('scrollread step', steps, 'added', added, 'total', items.length);
        if (added === 0) {
          noNew += 1;
          if (noNew >= 2) break;
        } else {
          noNew = 0;
        }
        if (steps >= maxSteps) break;
        const target = await s.page.evaluate(SCROLL_TARGET_SCRIPT, []);
        if (target.kind === 'end') break;
        await this.humanScroll(s.page, target);
        await s.page.evaluate(SETTLE_SCRIPT, [
          opts.quietMs ?? Math.round(rand(HUMAN_SETTLE_MIN_MS, HUMAN_SETTLE_MAX_MS)),
          maxMs
        ]);
      }
      return {
        url: s.page.url(),
        title: await s.page.title(),
        items,
        steps,
        blockedRequests: s.blocked()
      };
    });
  }
}
