import type { SearchProvider } from '../tools.js';
import { getJson, limitOf, line, numbered } from './shared.js';

export const hn: SearchProvider = {
  label: 'Hacker News',
  async run(deps, query, limit) {
    const j = await getJson(
      deps,
      `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&hitsPerPage=${limitOf(limit)}`
    );
    return numbered(
      (j.hits ?? []).map((h: any) =>
        line(
          h.title ?? h.story_title ?? '',
          h.url ?? h.story_url ?? `https://news.ycombinator.com/item?id=${h.objectID}`,
          `${h.points ?? 0} points, ${h.num_comments ?? 0} comments`
        )
      )
    );
  }
};
