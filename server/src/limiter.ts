import { WebreadError } from './util.js';

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms))
};

export interface DomainPolicy {
  rps: number;
  concurrency: number;
}

export type Report =
  | { kind: 'success'; remaining?: number; resetS?: number }
  | { kind: 'retryable'; status: number; retryAfterS?: number; remaining?: number; resetS?: number }
  | { kind: 'failure' }
  | { kind: 'soft_block' };

const BREAKER_FAILS = 5;
const BREAKER_MIN_S = 5 * 60;
const BREAKER_MAX_S = 15 * 60;
const SLOT_WAIT_HINT = 'do not retry now; try again later or ask the user to open the page in a tab';

interface DomainState {
  tokens: number;
  updated: number;
  inflight: number;
  waiters: Array<() => void>;
  slowUntil: number;
  crawlDelayMs: number;
  fails: number;
  openUntil: number;
}

export interface BreakerSnapshot {
  state: 'open' | 'closed';
  cooldownRemainingS: number;
}

export interface DomainSnapshot {
  rps: number;
  concurrency: number;
  tokens: number;
  inflight: number;
  breaker: BreakerSnapshot;
  slowForS: number;
  crawlDelayS: number;
}

/** Exponential backoff with full jitter. */
export function backoffMs(attempt: number, baseMs = 500, capMs = 8000): number {
  const exp = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.random() * exp;
}

/**
 * Per-domain politeness: token bucket + concurrency cap + Retry-After /
 * X-Ratelimit slowdowns + circuit breaker + session budget + singleflight.
 * Optional pacing jitter: when set, paced token waits get an extra random
 * draw (capped) so concurrent agents never form a synchronized metronome.
 */
export class Limiter {
  private domains = new Map<string, DomainState>();
  private flights = new Map<string, Promise<unknown>>();
  private used = 0;

  constructor(
    private clock: Clock = realClock,
    private budgetLimit = 60,
    private policyFor: (domain: string) => DomainPolicy = () => ({ rps: 1, concurrency: 1 }),
    private jitterFor?: (domain: string) => number
  ) {}

  private st(domain: string): DomainState {
    let s = this.domains.get(domain);
    if (!s) {
      s = { tokens: 1, updated: this.clock.now(), inflight: 0, waiters: [], slowUntil: 0, crawlDelayMs: 0, fails: 0, openUntil: 0 };
      this.domains.set(domain, s);
    }
    return s;
  }

  policy(domain: string): DomainPolicy {
    return this.policyFor(domain) ?? { rps: 1, concurrency: 1 };
  }

  private refill(domain: string, s: DomainState): void {
    const p = this.policy(domain);
    const now = this.clock.now();
    const elapsed = Math.max(0, now - s.updated) / 1000;
    const cap = Math.max(1, Math.ceil(p.rps));
    s.tokens = Math.min(cap, s.tokens + elapsed * p.rps);
    s.updated = now;
  }

  /**
   * Wait until a token and a concurrency slot are available, then reserve both.
   * Each acquire counts as one outbound attempt against the session budget.
   * Throws typed errors for cooling-down domains and exhausted budget.
   */
  async acquire(domain: string): Promise<() => void> {
    if (this.used >= this.budgetLimit) {
      throw new WebreadError('budget_exhausted', `session budget used up (${this.used}/${this.budgetLimit})`, 'stop browsing; start a new session with a higher WEBREAD_BUDGET if needed');
    }
    const s = this.st(domain);
    const now = this.clock.now();
    if (now < s.openUntil) {
      throw new WebreadError(
        'domain_cooling_down',
        `${domain} is cooling down after repeated failures or a soft block`,
        SLOT_WAIT_HINT,
        { retry_after_s: Math.ceil((s.openUntil - now) / 1000) }
      );
    }
    const p = this.policy(domain);
    for (;;) {
      this.refill(domain, s);
      const t = this.clock.now();
      if (s.tokens < 1) {
        const j = this.jitterFor ? this.jitterFor(domain) : 0;
        await this.clock.sleep(((1 - s.tokens) / p.rps) * 1000 + j);
        continue;
      }
      if (t < s.slowUntil) {
        await this.clock.sleep(s.slowUntil - t);
        continue;
      }
      if (s.inflight >= p.concurrency) {
        await new Promise<void>((res) => s.waiters.push(res));
        continue;
      }
      s.tokens -= 1;
      s.inflight += 1;
      this.used += 1;
      break;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      s.inflight -= 1;
      if (s.crawlDelayMs > 0) {
        s.slowUntil = Math.max(s.slowUntil, this.clock.now() + s.crawlDelayMs);
      }
      const w = s.waiters.shift();
      if (w) w();
    };
  }

  /** Feed response outcomes back so the limiter can slow down and break. */
  report(domain: string, r: Report): void {
    const s = this.st(domain);
    const now = this.clock.now();
    if (r.kind === 'success') {
      s.fails = 0;
      this.applySlow(s, now, r.remaining, r.resetS);
    } else if (r.kind === 'soft_block') {
      this.trip(s, now);
    } else if (r.kind === 'failure') {
      s.fails += 1;
      if (s.fails >= BREAKER_FAILS) this.trip(s, now);
    } else {
      if (r.retryAfterS !== undefined && r.retryAfterS > 0) {
        s.slowUntil = Math.max(s.slowUntil, now + Math.min(300, r.retryAfterS) * 1000);
      }
      this.applySlow(s, now, r.remaining, r.resetS);
    }
  }

  private applySlow(s: DomainState, now: number, remaining?: number, resetS?: number): void {
    if (remaining !== undefined && remaining <= 2 && resetS !== undefined) {
      s.slowUntil = Math.max(s.slowUntil, now + Math.min(120, resetS) * 1000);
    }
  }

  private trip(s: DomainState, now: number): void {
    s.fails = 0;
    s.openUntil = now + (BREAKER_MIN_S + Math.random() * (BREAKER_MAX_S - BREAKER_MIN_S)) * 1000;
  }

  setCrawlDelay(domain: string, seconds: number): void {
    this.st(domain).crawlDelayMs = Math.min(60, Math.max(0, seconds)) * 1000;
  }

  breaker(domain: string): BreakerSnapshot {
    const s = this.st(domain);
    const now = this.clock.now();
    return {
      state: now < s.openUntil ? 'open' : 'closed',
      cooldownRemainingS: now < s.openUntil ? Math.ceil((s.openUntil - now) / 1000) : 0
    };
  }

  budget(): { used: number; limit: number } {
    return { used: this.used, limit: this.budgetLimit };
  }

  /** Collapse concurrent identical requests into one execution. */
  flight<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing) return existing as Promise<T>;
    const p = fn().finally(() => {
      this.flights.delete(key);
    });
    this.flights.set(key, p);
    return p;
  }

  snapshot(): { domains: Record<string, DomainSnapshot>; budget: { used: number; limit: number } } {
    const out: Record<string, DomainSnapshot> = {};
    const now = this.clock.now();
    for (const [domain, s] of this.domains) {
      const p = this.policy(domain);
      out[domain] = {
        rps: p.rps,
        concurrency: p.concurrency,
        tokens: Number(s.tokens.toFixed(2)),
        inflight: s.inflight,
        breaker: {
          state: now < s.openUntil ? 'open' : 'closed',
          cooldownRemainingS: now < s.openUntil ? Math.ceil((s.openUntil - now) / 1000) : 0
        },
        slowForS: now < s.slowUntil ? Math.ceil((s.slowUntil - now) / 1000) : 0,
        crawlDelayS: Math.round(s.crawlDelayMs / 1000)
      };
    }
    return { domains: out, budget: { used: this.used, limit: this.budgetLimit } };
  }
}
