import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cache } from '../src/cache.js';

describe('Cache', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('roundtrips pages and reports staleness across the SWR window', () => {
    const c = new Cache(':memory:');
    c.putPage('https://x/y', { status: 200, body: 'hello', etag: '"v1"', lastModified: 'Mon, 01 Jan 2026 00:00:00 GMT', contentType: 'text/html', freshForS: 10, staleForS: 100 });
    const l1 = c.getPage('https://x/y');
    expect(l1).not.toBeNull();
    expect(l1!.stale).toBe(false);
    expect(l1!.page.etag).toBe('"v1"');

    vi.advanceTimersByTime(11_000);
    const l2 = c.getPage('https://x/y');
    expect(l2).not.toBeNull();
    expect(l2!.stale).toBe(true);

    vi.advanceTimersByTime(100_000);
    expect(c.getPage('https://x/y')).toBeNull();
  });

  it('serves negative-cached statuses while fresh', () => {
    const c = new Cache(':memory:');
    c.putPage('https://x/gone', { status: 404, body: '', freshForS: 600, staleForS: 600 });
    const l = c.getPage('https://x/gone');
    expect(l!.page.status).toBe(404);
    expect(l!.stale).toBe(false);
  });

  it('refreshFresh extends windows without touching the body', () => {
    const c = new Cache(':memory:');
    c.putPage('https://x/y', { status: 200, body: 'b', freshForS: 1, staleForS: 10 });
    vi.advanceTimersByTime(2000);
    c.refreshFresh('https://x/y', 3600, 7200);
    const l = c.getPage('https://x/y');
    expect(l!.stale).toBe(false);
    expect(l!.page.body).toBe('b');
  });

  it('caches robots.txt with a 24h TTL', () => {
    const c = new Cache(':memory:');
    c.putRobots('example.com', 'User-agent: *\nDisallow: /p/');
    expect(c.getRobots('example.com')).toContain('Disallow');
    vi.advanceTimersByTime(25 * 3600 * 1000);
    expect(c.getRobots('example.com')).toBeNull();
  });

  it('tracks hit rate', () => {
    const c = new Cache(':memory:');
    c.putPage('u', { status: 200, body: '', freshForS: 10, staleForS: 10 });
    c.getPage('u');
    c.getPage('miss');
    expect(c.hitRate()).toEqual({ hits: 1, lookups: 2 });
  });
});
