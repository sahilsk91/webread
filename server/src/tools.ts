import { z } from 'zod';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { buildProviders, buildYt } from './adapters/index.js';
import { Cache } from './cache.js';
import { TabReader, type Target } from './browser.js';
import { hostOf } from './canonical.js';
import { isHumanPaced, type Config } from './config.js';
import { extractArticle, isJsShell } from './extract.js';
import { httpGet, type HttpDeps } from './http.js';
import { HeadlessPool, buildT2 } from './headless.js';
import { Limiter } from './limiter.js';
import { classifySoftBlock, wrapUntrusted } from './security.js';
import { chunkText, errorBody, WebreadError } from './util.js';

export const DEFAULT_MAX_CHARS = 15000;

export interface SearchProvider {
  label: string;
  run(deps: Deps, query: string, limit: number): Promise<string>;
}

export interface YtAdapter {
  run(deps: Deps, url: string, comments?: number): Promise<string>;
}

export interface Deps {
  cfg: Config;
  limiter: Limiter;
  cache: Cache;
  tabs: TabReader;
  http: HttpDeps;
  providers: Record<string, SearchProvider>;
  yt?: YtAdapter;
  /** Tier-2 headless pool, present when a Chrome binary is available. */
  t2?: HeadlessPool;
}

export function buildDeps(cfg: Config): Deps {
  const limiter = new Limiter(
    undefined,
    cfg.budget,
    (domain) => cfg.domainPolicies[domain] ?? { rps: 1, concurrency: 1 },
    // Randomized pacing: polite crawlers jitter their delays so concurrent
    // readers never synchronize into a bot-pattern metronome.
    cfg.jitterMs > 0 ? () => Math.random() * cfg.jitterMs : undefined
  );
  const cache = new Cache(cfg.dbPath);
  const http: HttpDeps = { limiter, cache, userAgent: cfg.userAgent };
  return {
    cfg,
    limiter,
    cache,
    tabs: new TabReader(cfg),
    http,
    providers: buildProviders(),
    yt: buildYt(cfg),
    t2: buildT2(cfg, limiter, http.lookup)
  };
}

// ---------------------------------------------------------------------------
// Output shaping: untrusted wrapping, cursor chunking, budget footer
// ---------------------------------------------------------------------------

class Out {
  constructor(private deps: Deps) {}

  private budget(): string {
    const b = this.deps.limiter.budget();
    return `budget: ${b.used}/${b.limit}`;
  }

  /** Web content: wrapped as untrusted, chunked by max_chars/offset, budget footer. */
  web(
    source: string,
    body: string,
    opts: { maxChars?: number; offset?: number; notes?: string[] } = {}
  ): CallToolResult {
    const wrapped = wrapUntrusted(source, new Date().toISOString(), body);
    const { text, nextOffset, totalChars } = chunkText(wrapped, opts.maxChars ?? DEFAULT_MAX_CHARS, opts.offset ?? 0);
    const parts: string[] = [];
    if (opts.offset) parts.push(`(continuation, offset ${opts.offset})`);
    parts.push(text);
    if (nextOffset !== null) {
      parts.push(`[truncated; ${totalChars} chars total — call again with offset=${nextOffset}]`);
    }
    if (opts.notes?.length) parts.push(...opts.notes);
    parts.push(this.budget());
    return { content: [{ type: 'text', text: parts.join('\n\n') }] };
  }

  /** Local output (status, errors): no web wrapping, still a budget footer. */
  plain(text: string, notes: string[] = []): CallToolResult {
    return { content: [{ type: 'text', text: [text, ...notes, this.budget()].join('\n\n') }] };
  }
}

function fail(e: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(errorBody(e), null, 2) }], isError: true };
}

export type ToolHandler = (args: any, extra: unknown) => Promise<CallToolResult>;

function targetOf(args: { url?: string; tab?: string }): Target {
  if (args.url && args.tab) throw new WebreadError('bad_request', 'pass either url or tab, not both');
  if (args.url) return { url: args.url };
  if (args.tab) return { tab: args.tab };
  throw new WebreadError('bad_request', 'pass a url, or a tab (an index, or a substring of its url/title)');
}

function ints(args: { max_chars?: number; offset?: number }): { maxChars: number; offset: number } {
  return { maxChars: args.max_chars ?? DEFAULT_MAX_CHARS, offset: args.offset ?? 0 };
}

// ---------------------------------------------------------------------------
// URL reading (HTTP tier): status, soft blocks, JS shells, extraction
// ---------------------------------------------------------------------------

export async function readUrlBody(deps: Deps, url: string): Promise<string> {
  // Defense in depth: the fetch tool and tab sessions check this too, but the
  // read tool's URL path must never autonomously touch logged-in platforms.
  if (isHumanPaced(hostOf(url), deps.cfg.humanPaced)) {
    throw new WebreadError(
      'human_paced_refusal',
      `webread will not read ${hostOf(url)} autonomously; it is a logged-in social platform`,
      'read it from a tab the user already has open (pass tab instead of url)'
    );
  }
  const r = await httpGet(deps.http, url);
  if (r.status !== 200) {
    throw new WebreadError(
      'fetch_status',
      `${r.url} returned HTTP ${r.status}`,
      'the page may be gone, blocked, or paywalled; do not retry in a loop',
      { status: r.status }
    );
  }
  const isHtml = /html|xml/.test(r.contentType) || /^\s*</.test(r.body);
  if (!isHtml) return r.body; // text/json passthrough (already size-capped)

  const ex = extractArticle(r.body, r.url);
  if (isJsShell(r.body, ex.text)) {
    // Tier-2: the page renders with JS, so read it in our own headless
    // Chrome (fresh context, resources blocked, non-GET aborted). Unavailable
    // pool keeps the typed error that points at the user's tabs.
    if (deps.t2) {
      const t2 = await deps.t2.read(r.url);
      const head = t2.title ? `# ${t2.title}\n\n` : '';
      return head + t2.text;
    }
    throw new WebreadError(
      'js_shell_required',
      `${r.url} renders its content with JavaScript`,
      'ask the user to open it in a Chrome tab, then read the tab (tabs + read); no automatic fallback',
      { received_text_chars: ex.text.length }
    );
  }
  const soft = classifySoftBlock(ex.text, ex.title);
  if (soft) {
    deps.limiter.report(hostOf(r.url), { kind: 'soft_block' });
    throw new WebreadError(
      soft,
      `${r.url} served a bot-check or login wall instead of content`,
      'do not retry and do not try to bypass it; ask the user to open the page in a tab and read the tab'
    );
  }
  const head = ex.title ? `# ${ex.title}\n\n` : '';
  return head + (ex.markdown ?? ex.text);
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export function registerTools(server: McpServer, deps: Deps): Record<string, ToolHandler> {
  const out = new Out(deps);
  const handlers: Record<string, ToolHandler> = {};
  const targetShape = {
    url: z.string().optional(),
    tab: z.string().optional()
  };
  const chunkShape = {
    max_chars: z.number().int().min(200).max(100_000).optional(),
    offset: z.number().int().min(0).optional()
  };
  const reg = (
    name: string,
    cfg: { title?: string; description?: string; inputSchema: z.ZodObject<any> },
    handler: ToolHandler
  ) => {
    handlers[name] = handler;
    server.registerTool(name, { ...cfg, annotations: { readOnlyHint: true } }, handler);
  };

  reg(
    'open',
    {
      title: 'Open a page in sandbox Chrome',
      description:
        "Launch the dedicated sandbox Chrome profile (~/.claude-browser, port 9222) if it isn't already running, open `url` in a new tab, and return its index/title/url. Use this for login-walled sites (X/Twitter, Instagram, Reddit, etc.): open the page, have the user log in in that Chrome window, then read/snap/scrollread the tab. Does not fetch the page itself and never automates login.",
      inputSchema: z.object({ url: z.string() })
    },
    async (args: { url: string }) => {
      try {
        const r = await deps.tabs.open(args.url);
        const body = `opened tab ${r.index}: ${r.title || '(untitled)'}\nurl: ${r.url}\nchrome launched: ${r.launched}\n\nLog in in the sandbox Chrome window if needed, then read it with: read { tab: "${r.index}" }`;
        return out.web(args.url, body);
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'tabs',
    {
      title: 'List browser tabs',
      description:
        "List the user's open Chrome tabs with an index, title and url. Read-only. Pass an index or a distinctive url/title substring as the `tab` argument of read/snap/find/scrollread.",
      inputSchema: z.object({})
    },
    async () => {
      try {
        const list = await deps.tabs.tabs();
        const body = list.length
          ? list.map((t) => `${t.index}. ${t.title} — ${t.url}`).join('\n')
          : '(no open tabs)';
        return out.web('tabs: user chrome', body);
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'read',
    {
      title: 'Read a page or tab',
      description:
        'Read a public URL politely (HTTP first: robots.txt, per-domain pacing, cache, article extraction) or read one of the user\'s tabs verbatim (`tab`). Tab-only extras: mode auto|text|css and css_sel. Web content is wrapped as untrusted and truncated at max_chars with an offset cursor.',
      inputSchema: z.object({
        ...targetShape,
        mode: z.enum(['auto', 'text', 'css']).optional(),
        css_sel: z.string().optional(),
        ...chunkShape
      })
    },
    async (args: {
      url?: string;
      tab?: string;
      mode?: 'auto' | 'text' | 'css';
      css_sel?: string;
      max_chars?: number;
      offset?: number;
    }) => {
      try {
        const { maxChars, offset } = ints(args);
        const t = targetOf(args);
        if ('tab' in t) {
          const r = await deps.tabs.read(
            { tab: args.tab! },
            { mode: args.mode ?? 'auto', cssSel: args.css_sel }
          );
          const notes = r.blockedRequests > 0 ? [`requests aborted (non-read): ${r.blockedRequests}`] : [];
          return out.web(r.url, `# ${r.title}\n\n${r.text}`, { maxChars, offset, notes });
        }
        return out.web(t.url, await readUrlBody(deps, t.url), { maxChars, offset });
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'snap',
    {
      title: 'Snap a page structure',
      description:
        'Full visible text plus the list of content blocks of a tab or URL, including open shadow DOM. Use to find selectors and see page structure before a targeted read.',
      inputSchema: z.object({ ...targetShape, ...chunkShape })
    },
    async (args: { url?: string; tab?: string; max_chars?: number; offset?: number }) => {
      try {
        const { maxChars, offset } = ints(args);
        const r = await deps.tabs.snap(targetOf(args));
        const blocks = r.blocks.length
          ? r.blocks.map((b, i) => `${i + 1}. ${b}`).join('\n')
          : '(no content blocks found)';
        const notes = r.blockedRequests > 0 ? [`requests aborted (non-read): ${r.blockedRequests}`] : [];
        return out.web(r.url, `${r.title}\n\n${r.text}\n\n## Blocks\n${blocks}`, { maxChars, offset, notes });
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'scrollread',
    {
      title: 'Scroll-read a feed',
      description:
        'Walk a virtualized/infinite feed (tab or URL): capture visible blocks, scroll, settle, repeat; dedupes by content hash. steps 1-30 (default 15). Returns unique blocks in page order.',
      inputSchema: z.object({
        ...targetShape,
        steps: z.number().int().min(1).max(30).optional(),
        ...chunkShape
      })
    },
    async (args: { url?: string; tab?: string; steps?: number; max_chars?: number; offset?: number }) => {
      try {
        const { maxChars, offset } = ints(args);
        const r = await deps.tabs.scrollread(targetOf(args), { steps: args.steps });
        const notes = [
          `steps: ${r.steps}`,
          ...(r.blockedRequests > 0 ? [`requests aborted (non-read): ${r.blockedRequests}`] : [])
        ];
        return out.web(r.url, r.items.join('\n\n'), { maxChars, offset, notes });
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'find',
    {
      title: 'Find text on a page',
      description:
        'Search a tab or URL for a substring (case-insensitive) across visible text lines and content blocks. Returns matching lines, deduped.',
      inputSchema: z.object({
        ...targetShape,
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional()
      })
    },
    async (args: { url?: string; tab?: string; query: string; limit?: number }) => {
      try {
        const r = await deps.tabs.find(targetOf(args), args.query, { limit: args.limit });
        const body = r.hits.length ? r.hits.map((h, i) => `${i + 1}. ${h}`).join('\n') : '(no matches)';
        return out.web(r.url, body, { notes: [`query: ${args.query}`] });
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'fetch',
    {
      title: 'Fetch raw content',
      description:
        'GET a URL and return the raw body (HTML/JSON/text), politely: SSRF-guarded, robots.txt-checked, cached, per-domain paced. For APIs and raw files. Logged-in social platforms are refused.',
      inputSchema: z.object({ url: z.string().min(1), ...chunkShape })
    },
    async (args: { url: string; max_chars?: number; offset?: number }) => {
      try {
        const { maxChars, offset } = ints(args);
        if (isHumanPaced(hostOf(args.url), deps.cfg.humanPaced)) {
          throw new WebreadError(
            'human_paced_refusal',
            `webread will not fetch ${hostOf(args.url)} autonomously; it is a logged-in social platform`,
            'read it from a tab the user already has open (tabs, then read with tab)'
          );
        }
        const r = await httpGet(deps.http, args.url);
        if (r.status !== 200) {
          throw new WebreadError('fetch_status', `${r.url} returned HTTP ${r.status}`, 'do not retry in a loop', {
            status: r.status
          });
        }
        const notes = [`content-type: ${r.contentType || 'unknown'}`, `final url: ${r.url}`];
        if (r.fromCache) notes.push('served from cache');
        return out.web(r.url, r.body, { maxChars, offset, notes });
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'search',
    {
      title: 'Web search',
      description:
        'Search the web. Providers: brave (BRAVE_API_KEY), searxng (WEBREAD_SEARXNG_URL), hn (Hacker News, built-in), github (built-in), reddit (REDDIT_CLIENT_ID/SECRET). Default: brave if configured, else searxng, else hn.',
      inputSchema: z.object({
        query: z.string().min(1),
        provider: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
        ...chunkShape
      })
    },
    async (args: { query: string; provider?: string; limit?: number; max_chars?: number; offset?: number }) => {
      try {
        const provider =
          args.provider ??
          (deps.cfg.braveKey ? 'brave' : deps.cfg.searxngUrl ? 'searxng' : 'hn');
        const impl = deps.providers[provider];
        if (!impl) {
          const hints: Record<string, string> = {
            brave: 'set BRAVE_API_KEY',
            searxng: 'set WEBREAD_SEARXNG_URL to your SearXNG instance',
            reddit: 'set REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET (free OAuth tier, 100 QPM per client)',
            hn: 'built-in provider missing — report this as a bug',
            github: 'built-in provider missing — report this as a bug'
          };
          throw new WebreadError(
            'not_configured',
            `search provider "${provider}" is not configured`,
            hints[provider] ?? 'pick a configured provider; run the status tool to see what is set'
          );
        }
        const body = await impl.run(deps, args.query, args.limit ?? 10);
        return out.web(`${provider}-search: ${args.query}`, body, ints(args));
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'yt',
    {
      title: 'YouTube transcript',
      description:
        'Transcript (and metadata) of a YouTube video via yt-dlp; top comments via the YouTube Data API when YT_API_KEY is set (comments: N). Pass a video URL or id.',
      inputSchema: z.object({ url: z.string().min(1), comments: z.number().int().min(1).max(50).optional(), ...chunkShape })
    },
    async (args: { url: string; comments?: number; max_chars?: number; offset?: number }) => {
      try {
        const { maxChars, offset } = ints(args);
        if (!deps.yt) {
          throw new WebreadError(
            'not_configured',
            'the yt adapter is not available',
            'install yt-dlp (e.g. pip install yt-dlp) and make sure it is on PATH, or set WEBREAD_YTDLP to its path'
          );
        }
        const body = await deps.yt.run(deps, args.url, args.comments);
        return out.web(args.url, body, { maxChars, offset });
      } catch (e) {
        return fail(e);
      }
    }
  );

  reg(
    'status',
    {
      title: 'webread status',
      description: 'Session budget, per-domain limiter state (breakers, slowdowns), cache hit rate, and which providers are configured.',
      inputSchema: z.object({})
    },
    async () => {
      const snap = deps.limiter.snapshot();
      const body = JSON.stringify(
        {
          budget: snap.budget,
          domains: snap.domains,
          cache: deps.cache.hitRate(),
          configured: {
            cdpUrl: deps.cfg.cdpUrl,
            brave: !!deps.cfg.braveKey,
            searxng: !!deps.cfg.searxngUrl,
            reddit_oauth: !!(deps.cfg.redditClientId && deps.cfg.redditClientSecret),
            youtube_api: !!deps.cfg.ytApiKey,
            yt_dlp: deps.yt !== undefined,
            headless_pool: !!deps.t2,
            providers: Object.keys(deps.providers)
          }
        },
        null,
        2
      );
      return out.plain(body);
    }
  );

  return handlers;
}
