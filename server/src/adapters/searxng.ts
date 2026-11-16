import type { SearchProvider } from '../tools.js';
import { WebreadError } from '../util.js';
import { getJson, limitOf, line, numbered } from './shared.js';

export const searxng: SearchProvider = {
  label: 'SearXNG',
  async run(deps, query, limit) {
    if (!deps.cfg.searxngUrl) {
      throw new WebreadError('not_configured', 'the searxng provider needs an instance URL', 'set WEBREAD_SEARXNG_URL to the base URL of your SearXNG instance with the JSON format enabled');
    }
    const base = deps.cfg.searxngUrl.replace(/\/+$/, '');
    const j = await getJson(deps, `${base}/search?q=${encodeURIComponent(query)}&format=json&number_of_results=${limitOf(limit)}`);
    return numbered((j.results ?? []).slice(0, limitOf(limit)).map((r: any) => line(r.title ?? '', r.url ?? '', r.content ?? '')));
  }
};
