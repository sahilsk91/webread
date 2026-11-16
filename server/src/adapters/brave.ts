import type { SearchProvider } from '../tools.js';
import { WebreadError } from '../util.js';
import { getJson, limitOf, line, numbered } from './shared.js';

export const brave: SearchProvider = {
  label: 'Brave Search',
  async run(deps, query, limit) {
    if (!deps.cfg.braveKey) {
      throw new WebreadError('not_configured', 'the brave provider needs an API key', 'set BRAVE_API_KEY (free tier: https://brave.com/search/api/)');
    }
    const j = await getJson(
      deps,
      `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limitOf(limit)}`,
      { extraHeaders: { 'x-subscription-token': deps.cfg.braveKey, accept: 'application/json' } }
    );
    return numbered(
      (j.web?.results ?? []).map((r: any) => line(r.title ?? '', r.url ?? '', r.description ?? ''))
    );
  }
};
