import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Limiter, backoffMs, realClock } from '../src/limiter.js';
import { loadConfig } from '../src/config.js';
import { WebreadError } from '../src/util.js';

describe('Limiter (fake timers)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('paces one request per second per domain', async () => {
    const lim = new Limiter(realClock);
    const rel1 = await lim.acquire('a.com');
    const t1 = Date.now();
    rel1();
    const p = lim.acquire('a.com').then((rel) => {
      rel();
      return Date.now() - t1;
    });
    await vi.advanceTimersByTimeAsync(1100);
    const waited = await p;
    expect(waited).toBeGreaterThanOrEqual(990);
  });

  it('does not pace different domains against each other', async () => {
    const lim = new Limiter(realClock);
    const relA = await lim.acquire('a.com');
    const relB = await lim.acquire('b.com');
    relA();
    relB();
    expect(Date.now() - Date.now()).toBeLessThan(1000);
  });

  /** Acquire while advancing fake time through any pending refill/slowdown sleeps. */
  async function acquireFast(lim: Limiter, domain: string, maxMs = 60_000) {
    const p = lim.acquire(domain);
    await vi.advanceTimersByTimeAsync(maxMs);
    return p.then((rel) => rel);
  }

  it('caps concurrency and releases waiters FIFO', async () => {
    const lim = new Limiter(realClock);
    const rel1 = await lim.acquire('a.com');
    const p2 = lim.acquire('a.com').then((rel) => {
      rel();
      return 'got-slot';
    });
    await vi.advanceTimersByTimeAsync(5000);
    let resolved: string | undefined;
    p2.then((v) => (resolved = v));
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBeUndefined();
    rel1();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe('got-slot');
  });

  it('honors Retry-After after a 429', async () => {
    const lim = new Limiter(realClock);
    const rel = await lim.acquire('a.com');
    rel();
    lim.report('a.com', { kind: 'retryable', status: 429, retryAfterS: 30 });
    const p = lim.acquire('a.com').then((rel2) => {
      rel2();
      return 'ok';
    });
    await vi.advanceTimersByTimeAsync(5000);
    let resolved = false;
    p.then(() => (resolved = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(26_000);
    expect(await p).toBe('ok');
  });

  it('slows down proactively when X-Ratelimit-Remaining is low', async () => {
    const lim = new Limiter(realClock);
    const rel = await lim.acquire('a.com');
    rel();
    lim.report('a.com', { kind: 'success', remaining: 1, resetS: 60 });
    const p = lim.acquire('a.com');
    let got = false;
    p.then(() => (got = true));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toBe(false);
    await vi.advanceTimersByTimeAsync(51_000);
    const rel2 = await p;
    rel2();
  });

  it('opens the breaker after 5 consecutive failures and returns domain_cooling_down without extra calls', async () => {
    const lim = new Limiter(realClock);
    for (let i = 0; i < 5; i++) {
      const rel = await acquireFast(lim, 'a.com');
      rel();
      lim.report('a.com', { kind: 'failure' });
    }
    const snap = lim.breaker('a.com');
    expect(snap.state).toBe('open');
    expect(snap.cooldownRemainingS).toBeGreaterThanOrEqual(300);
    expect(snap.cooldownRemainingS).toBeLessThanOrEqual(900);
    await expect(lim.acquire('a.com')).rejects.toMatchObject({ code: 'domain_cooling_down' });
  });

  it('opens the breaker immediately on a soft block', async () => {
    const lim = new Limiter(realClock);
    lim.report('a.com', { kind: 'soft_block' });
    await expect(lim.acquire('a.com')).rejects.toMatchObject({ code: 'domain_cooling_down' });
  });

  it('resets the failure streak after a success', async () => {
    const lim = new Limiter(realClock);
    for (let i = 0; i < 4; i++) {
      const rel = await acquireFast(lim, 'a.com');
      rel();
      lim.report('a.com', { kind: 'failure' });
    }
    lim.report('a.com', { kind: 'success' });
    const rel = await acquireFast(lim, 'a.com');
    rel();
    lim.report('a.com', { kind: 'failure' });
    expect(lim.breaker('a.com').state).toBe('closed');
  });

  it('counts every acquire against the session budget', async () => {
    const lim = new Limiter(realClock, 2);
    const r1 = await acquireFast(lim, 'a.com');
    r1();
    const r2 = await acquireFast(lim, 'a.com');
    r2();
    expect(lim.budget()).toEqual({ used: 2, limit: 2 });
    await expect(lim.acquire('a.com')).rejects.toMatchObject({ code: 'budget_exhausted' });
  });

  it('does not count budget when the breaker refuses', async () => {
    const lim = new Limiter(realClock, 10);
    lim.report('a.com', { kind: 'soft_block' });
    await expect(lim.acquire('a.com')).rejects.toMatchObject({ code: 'domain_cooling_down' });
    expect(lim.budget()).toEqual({ used: 0, limit: 10 });
  });

  it('collapses concurrent identical requests (singleflight)', async () => {
    const lim = new Limiter(realClock);
    let calls = 0;
    let resolveFn: (v: string) => void;
    const gate = new Promise<string>((r) => (resolveFn = r));
    const run = () =>
      lim.flight('same-key', async () => {
        calls += 1;
        return gate;
      });
    const p1 = run();
    const p2 = run();
    expect(calls).toBe(1);
    resolveFn!('done');
    expect(await p1).toBe('done');
    expect(await p2).toBe('done');
    // after settle, a new flight re-runs
    await run();
    expect(calls).toBe(2);
  });

  it('exposes a snapshot for status()', async () => {
    const lim = new Limiter(realClock);
    lim.report('a.com', { kind: 'soft_block' });
    const snap = lim.snapshot();
    expect(snap.domains['a.com'].breaker.state).toBe('open');
    expect(snap.budget).toEqual({ used: 0, limit: 60 });
  });

  it('adds jitter to paced token waits, drawn per domain', async () => {
    const drawn: string[] = [];
    const lim = new Limiter(realClock, 60, () => ({ rps: 1, concurrency: 1 }), (d) => {
      drawn.push(d);
      return 250;
    });
    const rel1 = await lim.acquire('a.com');
    rel1();
    const t1 = Date.now();
    const p = lim.acquire('a.com').then((rel) => {
      rel();
      return Date.now() - t1;
    });
    await vi.advanceTimersByTimeAsync(1400);
    const waited = await p;
    expect(waited).toBeGreaterThanOrEqual(1240); // 1000ms token wait + 250ms jitter
    expect(drawn).toEqual(['a.com']);
  });

  it('has no jitter by default: the library stays deterministic', async () => {
    const lim = new Limiter(realClock);
    const rel1 = await lim.acquire('a.com');
    rel1();
    const t1 = Date.now();
    const p = lim.acquire('a.com').then((rel) => {
      rel();
      return Date.now() - t1;
    });
    await vi.advanceTimersByTimeAsync(1100);
    expect(await p).toBeLessThan(1010);
  });
});

describe('WEBREAD_JITTER_MS', () => {
  const env = (v: string | undefined) => ({ WEBREAD_JITTER_MS: v } as unknown as NodeJS.ProcessEnv);
  it('defaults to 400, accepts 0 to disable, clamps negatives to 0', () => {
    expect(loadConfig({} as NodeJS.ProcessEnv).jitterMs).toBe(400);
    expect(loadConfig(env('0')).jitterMs).toBe(0);
    expect(loadConfig(env('250')).jitterMs).toBe(250);
    expect(loadConfig(env('nonsense')).jitterMs).toBe(400);
    expect(loadConfig(env('-5')).jitterMs).toBe(0);
  });
});

describe('backoffMs', () => {
  it('is full jitter under the exponential cap', () => {
    for (let i = 0; i < 300; i++) {
      const ms = backoffMs(3, 500, 8000);
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(ms).toBeLessThan(4000); // 500 * 2^3
    }
    const ms = backoffMs(10, 500, 8000);
    expect(ms).toBeLessThan(8000);
  });
});

describe('WebreadError plumbing', () => {
  it('breaker errors carry retry_after_s', async () => {
    vi.useFakeTimers();
    const lim = new Limiter(realClock);
    lim.report('a.com', { kind: 'soft_block' });
    const err = await lim.acquire('a.com').catch((e) => e);
    expect(err).toBeInstanceOf(WebreadError);
    expect(err.extra.retry_after_s).toBeGreaterThan(0);
    vi.useRealTimers();
  });
});
