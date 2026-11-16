import type { Deps, SearchProvider } from '../tools.js';
import { httpGet } from '../http.js';
import { WebreadError } from '../util.js';
import { getJson, limitOf, line, numbered } from './shared.js';

/**
 * Reddit via the free OAuth tier (client-credentials, app-only, read-only):
 * 100 requests/minute per client-id, 10-minute enforcement window; the API's
 * X-Ratelimit-* headers feed the limiter through httpGet. Unauthenticated
 * search.json is used only when WEBREAD_REDDIT_UNAUTH=1 because reddit blocks
 * it from datacenter IPs; OAuth is the supported path.
 */
const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const TOKEN_HOST = 'www.reddit.com';

interface Token {
  bearer: string;
  expiresAt: number;
}

export const reddit: SearchProvider = {
  label: 'Reddit',
  async run(deps, query, limit) {
    const per = limitOf(limit, 100);
    if (deps.cfg.redditClientId && deps.cfg.redditClientSecret) {
      const tok = await bearer(deps);
      const j = await getJson(
        deps,
        `https://oauth.reddit.com/search?q=${encodeURIComponent(query)}&limit=${per}`,
        {
          extraHeaders: {
            authorization: `Bearer ${tok.bearer}`,
            'user-agent': deps.cfg.redditUserAgent,
            accept: 'application/json'
          }
        }
      );
      return numbered((j.data?.children ?? []).map((c: any) => childLine(c.data ?? {})));
    }
    if (deps.cfg.redditUnauth) {
      const j = await getJson(
        deps,
        `https://www.reddit.com/search.json?q=${encodeURIComponent(query)}&limit=${per}`,
        { extraHeaders: { 'user-agent': deps.cfg.redditUserAgent, accept: 'application/json' } }
      );
      return numbered((j.data?.children ?? []).map((c: any) => childLine(c.data ?? {})));
    }
    throw new WebreadError(
      'not_configured',
      'the reddit provider needs OAuth credentials (unauthenticated search is blocked from most IPs)',
      'create a free "script" app at https://www.reddit.com/prefs/apps and set REDDIT_CLIENT_ID + REDDIT_CLIENT_SECRET'
    );
  }
};

function childLine(d: any): string {
  const tags: string[] = [];
  if (d.over_18) tags.push('nsfw');
  const title: string = d.title ?? '';
  if (/\[?(removed|deleted)\]?/i.test(title) || d.removed_by_category) tags.push('removed');
  const url = d.permalink ? `https://www.reddit.com${d.permalink}` : d.url ?? '';
  const meta = [`r/${d.subreddit ?? '?'}`, `${d.score ?? 0} points`, `${d.num_comments ?? 0} comments`].join(', ');
  return `${tags.length ? `[${tags.join(' ')}] ` : ''}${line(title, url, meta)}`;
}

let cachedToken: Token | null = null;

/** App-only token; cached with a 60s expiry skew. */
async function bearer(deps: Deps): Promise<Token> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken;
  const release = await deps.limiter.acquire(TOKEN_HOST);
  try {
    const resp = await (deps.http.fetchImpl ?? fetch)(TOKEN_URL, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${deps.cfg.redditClientId}:${deps.cfg.redditClientSecret}`).toString('base64')}`,
        'user-agent': deps.cfg.redditUserAgent,
        'content-type': 'application/x-www-form-urlencoded'
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(15_000)
    });
    if (!resp.ok) {
      void resp.body?.cancel().catch(() => {});
      throw new WebreadError(
        'reddit_auth_failed',
        `reddit token endpoint returned HTTP ${resp.status}`,
        'check REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET; the app must be a "script" app',
        { status: resp.status }
      );
    }
    const j = (await resp.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) {
      throw new WebreadError('reddit_auth_failed', 'reddit token endpoint returned no access_token');
    }
    deps.limiter.report(TOKEN_HOST, { kind: 'success' });
    cachedToken = { bearer: j.access_token, expiresAt: Date.now() + Math.max(60, (j.expires_in ?? 3600) - 60) * 1000 };
    return cachedToken;
  } catch (e) {
    if (!(e instanceof WebreadError)) {
      deps.limiter.report(TOKEN_HOST, { kind: 'failure' });
      throw new WebreadError('network_error', `reddit token request failed: ${e instanceof Error ? e.message : e}`);
    }
    throw e;
  } finally {
    release();
  }
}
