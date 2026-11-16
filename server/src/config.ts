import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

export interface DomainPolicy {
  rps: number;
  concurrency: number;
}

export interface Config {
  cdpUrl: string;
  budget: number;
  contact: string;
  userAgent: string;
  /** Suffix list; fetch() refuses to navigate or read these autonomously. */
  humanPaced: string[];
  domainPolicies: Record<string, DomainPolicy>;
  /** Max extra milliseconds added to paced token waits (0 disables jitter). */
  jitterMs: number;
  dbPath: string;
  braveKey?: string;
  searxngUrl?: string;
  redditClientId?: string;
  redditClientSecret?: string;
  redditUserAgent: string;
  ytApiKey?: string;
  redditUnauth: boolean;
  /** Explicit path to the yt-dlp binary (MCP processes often have a minimal PATH). */
  ytdlpPath?: string;
  /** Explicit Chrome executable for the tier-2 headless pool. */
  chromePath?: string;
}

/** Logged-in social platforms: tab reader only, never autonomous fetch. */
export const DEFAULT_HUMAN_PACED = [
  'instagram.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'tiktok.com'
];

/** Suffix match: www.instagram.com matches 'instagram.com'. */
export function isHumanPaced(host: string, suffixes: string[]): boolean {
  const h = host.toLowerCase();
  return suffixes.some((s) => {
    const t = s.toLowerCase();
    return h === t || h.endsWith('.' + t);
  });
}

function intOr(v: string | undefined, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
}

/** Like intOr but 0 is a valid value (used to disable jitter). */
function numOr(v: string | undefined, d: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : d;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const contact = env.WEBREAD_CONTACT || 'you@example.com';
  let humanPaced = [...DEFAULT_HUMAN_PACED];
  const domainPolicies: Record<string, DomainPolicy> = {};

  const cfgPath = env.WEBREAD_CONFIG;
  if (cfgPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        humanPaced?: string[];
        domains?: Record<string, { rps?: number; concurrency?: number }>;
      };
      if (Array.isArray(raw.humanPaced)) {
        humanPaced = [...new Set([...humanPaced, ...raw.humanPaced.map((s) => s.trim()).filter(Boolean)])];
      }
      for (const [d, p] of Object.entries(raw.domains ?? {})) {
        domainPolicies[d] = { rps: p.rps ?? 1, concurrency: p.concurrency ?? 1 };
      }
    } catch (e) {
      console.error(`[webread] ignoring unreadable config ${cfgPath}: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (env.WEBREAD_HUMAN_PACED !== undefined) {
    humanPaced = env.WEBREAD_HUMAN_PACED.split(',').map((s) => s.trim()).filter(Boolean);
  }

  return {
    cdpUrl: env.WEBREAD_CDP_URL || 'http://127.0.0.1:9222',
    budget: intOr(env.WEBREAD_BUDGET, 60),
    contact,
    userAgent: `Mozilla/5.0 (compatible; webread/0.1; +mailto:${contact})`,
    humanPaced,
    domainPolicies,
    jitterMs: numOr(env.WEBREAD_JITTER_MS, 400),
    dbPath: env.WEBREAD_DB || path.join(os.homedir(), '.cache', 'webread', 'cache.db'),
    braveKey: env.BRAVE_API_KEY || undefined,
    searxngUrl: env.WEBREAD_SEARXNG_URL || env.SEARXNG_URL || undefined,
    redditClientId: env.REDDIT_CLIENT_ID || undefined,
    redditClientSecret: env.REDDIT_CLIENT_SECRET || undefined,
    redditUserAgent: env.REDDIT_USER_AGENT || `webread:0.1 (contact: ${contact})`,
    ytApiKey: env.YT_API_KEY || undefined,
    redditUnauth: env.WEBREAD_REDDIT_UNAUTH === '1',
    ytdlpPath: env.WEBREAD_YTDLP || undefined,
    chromePath: env.WEBREAD_CHROME || undefined
  };
}
