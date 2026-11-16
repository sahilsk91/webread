import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Cache } from '../src/cache.js';
import { Limiter, realClock } from '../src/limiter.js';
import { loadConfig, type Config } from '../src/config.js';
import { buildDeps, type Deps } from '../src/tools.js';
import { buildProviders, buildYt } from '../src/adapters/index.js';
import { findYtDlp, formatTranscript, parseVtt, videoId, YtDlp } from '../src/adapters/yt.js';

function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
}

/** Assert-friendly URL breakdown (canonicalize reorders/encodes query strings). */
function parts(url: string): { host: string; path: string; q: URLSearchParams } {
  const u = new URL(url);
  return { host: u.host, path: u.pathname, q: u.searchParams };
}

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

function makeDeps(env: Record<string, string>): Deps {
  const cfg = loadConfig(env as unknown as NodeJS.ProcessEnv);
  const deps = buildDeps(cfg);
  deps.http.lookup = async () => [{ address: '1.2.3.4', family: 4 }];
  deps.http.allowPrivate = true;
  deps.limiter = new Limiter(realClock, cfg.budget, () => ({ rps: 100, concurrency: 4 }));
  deps.http.limiter = deps.limiter;
  deps.cache = new Cache(':memory:');
  deps.http.cache = deps.cache;
  return deps;
}

describe('search adapters: formatting and wiring', () => {
  it('hn formats algolia hits with points and comments', async () => {
    const deps = makeDeps({});
    let url = '';
    deps.http.fetchImpl = async (u) => {
      url = String(u);
      return json({
        hits: [
          { title: 'How Token Buckets Work', url: 'https://a.test/1', points: 12, num_comments: 4, objectID: '11' },
          { story_title: 'Text-only hit', points: 0, num_comments: 0, objectID: '22' }
        ]
      });
    };
    const out = await buildProviders().hn.run(deps, 'token bucket', 5);
    const u = parts(url);
    expect(u.host).toBe('hn.algolia.com');
    expect(u.path).toBe('/api/v1/search');
    expect(u.q.get('query')).toBe('token bucket');
    expect(u.q.get('hitsPerPage')).toBe('5');
    expect(out).toContain('1. How Token Buckets Work — https://a.test/1 (12 points, 4 comments)');
    expect(out).toContain('2. Text-only hit — https://news.ycombinator.com/item?id=22');
  });

  it('github searches repositories by default and issues with a prefix', async () => {
    const deps = makeDeps({});
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    deps.http.fetchImpl = async (u, init) => {
      calls.push({ url: String(u), headers: Object.fromEntries(new Headers(init?.headers)) });
      return json({
        items: [
          {
            full_name: 'a/b',
            html_url: 'https://github.com/a/b',
            stargazers_count: 42,
            language: 'Rust',
            description: 'A thing'
          }
        ]
      });
    };
    const repos = await buildProviders().github.run(deps, 'token bucket rate limiter', 3);
    expect(parts(calls[0].url)).toMatchObject({ host: 'api.github.com', path: '/search/repositories' });
    expect(parts(calls[0].url).q.get('q')).toBe('token bucket rate limiter');
    expect(parts(calls[0].url).q.get('per_page')).toBe('3');
    expect(repos).toContain('1. a/b — https://github.com/a/b (★42, Rust — A thing)');

    calls.length = 0;
    deps.http.fetchImpl = async (u, init) => {
      calls.push({ url: String(u), headers: Object.fromEntries(new Headers(init?.headers)) });
      return json({
        items: [{ title: 'Limiter deadlock', html_url: 'https://github.com/a/b/issues/7', state: 'open', comments: 2 }]
      });
    };
    const issues = await buildProviders().github.run(deps, 'issues: limiter deadlock', 5);
    expect(parts(calls[0].url)).toMatchObject({ host: 'api.github.com', path: '/search/issues' });
    expect(parts(calls[0].url).q.get('q')).toBe('limiter deadlock');
    expect(parts(calls[0].url).q.get('per_page')).toBe('5');
    expect(issues).toContain('1. [open] Limiter deadlock — https://github.com/a/b/issues/7 (2 comments)');
  });

  it('brave needs a key and then sends it as subscription token', async () => {
    const unconfigured = makeDeps({});
    await expect(buildProviders().brave.run(unconfigured, 'q', 5)).rejects.toMatchObject({ code: 'not_configured' });

    const deps = makeDeps({ BRAVE_API_KEY: 'k123' });
    let url = '';
    let tok = '';
    deps.http.fetchImpl = async (u, init) => {
      url = String(u);
      tok = Object.fromEntries(new Headers(init?.headers))['x-subscription-token'];
      return json({ web: { results: [{ title: 'Brave Hit', url: 'https://b.test/', description: 'desc' }] } });
    };
    const out = await buildProviders().brave.run(deps, 'q', 8);
    const u = parts(url);
    expect(u).toMatchObject({ host: 'api.search.brave.com', path: '/res/v1/web/search' });
    expect(u.q.get('q')).toBe('q');
    expect(u.q.get('count')).toBe('8');
    expect(tok).toBe('k123');
    expect(out).toContain('1. Brave Hit — https://b.test/ (desc)');
  });

  it('searxng needs an instance URL and then queries its JSON API', async () => {
    const unconfigured = makeDeps({});
    await expect(buildProviders().searxng.run(unconfigured, 'q', 5)).rejects.toMatchObject({ code: 'not_configured' });

    const deps = makeDeps({ WEBREAD_SEARXNG_URL: 'http://searx.example/' });
    let url = '';
    deps.http.fetchImpl = async (u) => {
      url = String(u);
      return json({ results: [{ title: 'SearX Hit', url: 'https://s.test/', content: 'snippet' }] });
    };
    const out = await buildProviders().searxng.run(deps, 'q', 10);
    const u = parts(url);
    expect(u).toMatchObject({ host: 'searx.example', path: '/search' });
    expect(u.q.get('q')).toBe('q');
    expect(u.q.get('format')).toBe('json');
    expect(u.q.get('number_of_results')).toBe('10');
    expect(out).toContain('1. SearX Hit — https://s.test/ (snippet)');
  });
});

describe('reddit adapter', () => {
  it('reports not_configured without OAuth creds unless unauth is explicitly on', async () => {
    const deps = makeDeps({});
    await expect(buildProviders().reddit.run(deps, 'q', 5)).rejects.toMatchObject({ code: 'not_configured' });

    const depsUnauth = makeDeps({ WEBREAD_REDDIT_UNAUTH: '1' });
    const urls: string[] = [];
    depsUnauth.http.fetchImpl = async (u) => {
      urls.push(String(u));
      return json({ data: { children: [{ data: { title: 'Unauth hit', permalink: '/r/x/comments/1/', subreddit: 'x', score: 5, num_comments: 1 } }] } });
    };
    const out = await buildProviders().reddit.run(depsUnauth, 'q', 5);
    const u = parts(urls[0]);
    expect(u).toMatchObject({ host: 'www.reddit.com', path: '/search.json' });
    expect(u.q.get('q')).toBe('q');
    expect(u.q.get('limit')).toBe('5');
    expect(out).toContain('1. Unauth hit — https://www.reddit.com/r/x/comments/1/ (r/x, 5 points, 1 comments)');
  });

  it('oauth: token request then bearer search; token is reused for a second search; results annotated', async () => {
    const deps = makeDeps({ REDDIT_CLIENT_ID: 'cid', REDDIT_CLIENT_SECRET: 'sek' });
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    deps.http.fetchImpl = async (u, init) => {
      const url = String(u);
      const method = init?.method ?? 'GET';
      const headers = Object.fromEntries(new Headers(init?.headers));
      calls.push({ url, method, headers });
      if (url.includes('/api/v1/access_token')) {
        return json({ access_token: 'tok123', expires_in: 3600 });
      }
      return json({
        data: {
          children: [
            {
              data: {
                title: 'A removed [deleted] post',
                permalink: '/r/y/comments/2/',
                subreddit: 'y',
                score: 9,
                num_comments: 3,
                over_18: true
              }
            }
          ]
        }
      });
    };
    const out1 = await buildProviders().reddit.run(deps, 'first', 5);
    const out2 = await buildProviders().reddit.run(deps, 'second', 5);

    expect(out1).toContain('[nsfw removed] A removed [deleted] post');
    expect(out2).toContain('[nsfw removed] A removed [deleted] post');

    const tokenCalls = calls.filter((c) => c.url.includes('/api/v1/access_token'));
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].method).toBe('POST');
    expect(tokenCalls[0].headers.authorization).toBe(`Basic ${Buffer.from('cid:sek').toString('base64')}`);
    expect(tokenCalls[0].headers['content-type']).toContain('x-www-form-urlencoded');

    const searchCalls = calls.filter((c) => c.url.includes('oauth.reddit.com/search'));
    expect(searchCalls).toHaveLength(2);
    for (const c of searchCalls) {
      expect(c.headers.authorization).toBe('Bearer tok123');
      expect(c.headers['user-agent']).toContain('webread:0.1');
    }
    expect(parts(searchCalls[0].url)).toMatchObject({ host: 'oauth.reddit.com', path: '/search' });
    expect(parts(searchCalls[0].url).q.get('q')).toBe('first');
    expect(parts(searchCalls[0].url).q.get('limit')).toBe('5');
    expect(parts(searchCalls[1].url).q.get('q')).toBe('second');
  });
});

describe('yt: id extraction, vtt parsing, dedupe', () => {
  it('videoId accepts the common shapes and rejects the rest', () => {
    expect(videoId('https://www.youtube.com/watch?v=abcdefghijk')).toBe('abcdefghijk');
    expect(videoId('https://youtu.be/abcdefghijk')).toBe('abcdefghijk');
    expect(videoId('https://www.youtube.com/shorts/abcdefghijk')).toBe('abcdefghijk');
    expect(videoId('https://music.youtube.com/embed/abcdefghijk')).toBe('abcdefghijk');
    expect(videoId('abcdefghijk')).toBe('abcdefghijk');
    expect(() => videoId('https://example.com/watch?v=abcdefghijk')).toThrow(/not a YouTube video URL/);
    expect(() => videoId('https://youtube.com/watch?v=short')).toThrow();
  });

  it('parseVtt strips markup and cue identifiers', () => {
    const vtt = [
      'WEBVTT',
      'Kind: captions',
      '',
      '1',
      '00:00:01.000 --> 00:00:03.000',
      '<c>hello <00:00:01.500><c>world</c></c>',
      '',
      '2',
      '00:01:02.500 --> 00:01:04.000',
      'two lines',
      'joined'
    ].join('\n');
    const cues = parseVtt(vtt);
    expect(cues).toEqual([
      { t: 1, text: 'hello world' },
      { t: 62.5, text: 'two lines joined' }
    ]);
  });

  it('formatTranscript drops rolling-caption duplicates', () => {
    const out = formatTranscript([
      { t: 0, text: 'hello' },
      { t: 2, text: 'hello world' },
      { t: 4, text: 'world' },
      { t: 6, text: 'hello world' },
      { t: 8, text: 'goodbye now' }
    ]);
    expect(out).toBe('[0:00] hello\n[0:02] hello world\n[0:08] goodbye now');
  });
});

describe('yt: binary discovery', () => {
  it('findYtDlp honors an explicit path and rejects bogus ones', () => {
    expect(findYtDlp(loadConfig({ WEBREAD_YTDLP: '/no/such/yt-dlp' } as NodeJS.ProcessEnv))).toBeNull();
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'webread-ytbin-'));
    tmpDirs.push(tmp);
    writeFileSync(path.join(tmp, 'yt-dlp'), '#!/bin/sh\n');
    chmodSync(path.join(tmp, 'yt-dlp'), 0o755);
    expect(findYtDlp(loadConfig({ WEBREAD_YTDLP: path.join(tmp, 'yt-dlp') } as NodeJS.ProcessEnv))).toBe(path.join(tmp, 'yt-dlp'));
  });

  it('buildYt is undefined without a binary', () => {
    expect(buildYt(loadConfig({ WEBREAD_YTDLP: '/no/such/yt-dlp' } as NodeJS.ProcessEnv))).toBeUndefined();
  });
});

describe('yt: full adapter against a fake yt-dlp', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'webread-ytfake-'));
  tmpDirs.push(tmp);
  const fake = path.join(tmp, 'yt-dlp');

  beforeAll(() => {
    writeFileSync(
      fake,
      `#!/bin/bash
case "$*" in
  *--write-auto-subs*)
    out=""
    prev=""
    for a in "$@"; do
      if [ "$prev" = "-o" ]; then out="$a"; fi
      prev="$a"
    done
    d=$(dirname "$out")
    printf 'WEBVTT\\n\\n00:00:00.000 --> 00:00:02.000\\nhello\\n\\n00:00:02.000 --> 00:00:04.000\\nhello world\\n\\n00:00:04.000 --> 00:00:06.000\\nworld\\n\\n00:00:06.000 --> 00:00:08.000\\ngoodbye now\\n' > "$d/abc12345678.en.vtt"
    ;;
  *)
    echo '{"id":"abc12345678","title":"Fake Video","uploader":"Chan","upload_date":"20240501","duration":80,"view_count":1234,"description":"A fake description."}'
    ;;
esac
`
    );
    chmodSync(fake, 0o755);
  });

  it('returns metadata plus a deduped transcript', async () => {
    const deps = makeDeps({});
    const out = await new YtDlp(fake).run(deps, 'https://youtu.be/abc12345678');
    expect(out).toContain('# Fake Video');
    expect(out).toContain('channel: Chan');
    expect(out).toContain('published: 2024-05-01');
    expect(out).toContain('duration: 1:20');
    expect(out).toContain('views: 1,234');
    expect(out).toContain('A fake description.');
    expect(out).toContain('## Transcript');
    expect(out).toContain('[0:00] hello');
    expect(out).toContain('[0:02] hello world');
    expect(out).toContain('[0:06] goodbye now');
    expect(out).not.toContain('[0:04] world');
  }, 30_000);

  it('comments: without YT_API_KEY a typed not_configured; with one, comment threads are fetched', async () => {
    const deps = makeDeps({});
    await expect(new YtDlp(fake).run(deps, 'https://youtu.be/abc12345678', 5)).rejects.toMatchObject({
      code: 'not_configured'
    });

    const depsApi = makeDeps({ YT_API_KEY: 'k' });
    let url = '';
    depsApi.http.fetchImpl = async (u) => {
      url = String(u);
      return json({
        items: [
          { snippet: { topLevelComment: { snippet: { authorDisplayName: '@ada', likeCount: 7, textOriginal: 'Nice one' } } } }
        ]
      });
    };
    const out = await new YtDlp(fake).run(depsApi, 'https://youtu.be/abc12345678', 5);
    const u = parts(url);
    expect(u).toMatchObject({ host: 'www.googleapis.com', path: '/youtube/v3/commentThreads' });
    expect(u.q.get('videoId')).toBe('abc12345678');
    expect(u.q.get('maxResults')).toBe('5');
    expect(out).toContain('1. @ada (7 likes): Nice one');
  }, 30_000);
});
