import type { SearchProvider } from '../tools.js';
import { getJson, limitOf, line, numbered } from './shared.js';

/**
 * GitHub search: repositories by default; `issues: ...` searches issues.
 * Unauthenticated API (10 searches/min) — the limiter paces us below that.
 */
export const github: SearchProvider = {
  label: 'GitHub',
  async run(deps, query, limit) {
    const per = limitOf(limit, 30);
    const issues = query.startsWith('issues:');
    const q = (issues ? query.slice('issues:'.length) : query.replace(/^repos:/, '')).trim() || query;
    const j = await getJson(
      deps,
      issues
        ? `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&per_page=${per}`
        : `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&per_page=${per}`
    );
    return numbered(
      (j.items ?? []).map((it: any) =>
        issues
          ? line(
              `[${it.state}] ${it.title}`,
              it.html_url,
              `${it.comments ?? 0} comments${it.closed_at ? ', closed' : ''}`
            )
          : line(it.full_name, it.html_url, `★${it.stargazers_count ?? 0}${it.language ? `, ${it.language}` : ''} — ${it.description ?? ''}`)
      )
    );
  }
};
