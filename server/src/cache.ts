import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface StoredPage {
  status: number;
  body: string;
  etag: string | null;
  lastModified: string | null;
  contentType: string | null;
  fetchedAt: number;
  freshUntil: number;
  staleUntil: number;
}

export interface PageLookup {
  page: StoredPage;
  stale: boolean;
}

const ROBOTS_TTL_MS = 24 * 3600 * 1000;

interface PageRow {
  url: string;
  status: number;
  body: string;
  etag: string | null;
  last_modified: string | null;
  content_type: string | null;
  fetched_at: number;
  fresh_until: number;
  stale_until: number;
}

/** SQLite cache: pages (with ETag/Last-Modified + stale-while-revalidate windows) and robots.txt. */
export class Cache {
  private db: Database.Database;
  hits = 0;
  lookups = 0;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pages (
        url TEXT PRIMARY KEY,
        status INTEGER NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        etag TEXT,
        last_modified TEXT,
        content_type TEXT,
        fetched_at INTEGER NOT NULL,
        fresh_until INTEGER NOT NULL,
        stale_until INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS robots (
        domain TEXT PRIMARY KEY,
        body TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );
    `);
  }

  /** Returns the stored page while it is fresh or inside the SWR window; null when expired. */
  getPage(url: string): PageLookup | null {
    this.lookups += 1;
    const row = this.db.prepare('SELECT * FROM pages WHERE url = ?').get(url) as PageRow | undefined;
    if (!row) return null;
    const now = Date.now();
    const stale = now >= row.fresh_until;
    if (stale && now >= row.stale_until) return null;
    this.hits += 1;
    return {
      page: {
        status: row.status,
        body: row.body,
        etag: row.etag,
        lastModified: row.last_modified,
        contentType: row.content_type,
        fetchedAt: row.fetched_at,
        freshUntil: row.fresh_until,
        staleUntil: row.stale_until
      },
      stale
    };
  }

  putPage(
    url: string,
    p: { status: number; body: string; etag?: string | null; lastModified?: string | null; contentType?: string | null; freshForS: number; staleForS: number }
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO pages (url, status, body, etag, last_modified, content_type, fetched_at, fresh_until, stale_until)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET status=excluded.status, body=excluded.body, etag=excluded.etag,
           last_modified=excluded.last_modified, content_type=excluded.content_type, fetched_at=excluded.fetched_at,
           fresh_until=excluded.fresh_until, stale_until=excluded.stale_until`
      )
      .run(url, p.status, p.body, p.etag ?? null, p.lastModified ?? null, p.contentType ?? null, now, now + p.freshForS * 1000, now + p.staleForS * 1000);
  }

  /** Revalidation hit (304): keep the body, extend the freshness window. */
  refreshFresh(url: string, freshForS: number, staleForS: number): void {
    const now = Date.now();
    this.db
      .prepare('UPDATE pages SET fetched_at = ?, fresh_until = ?, stale_until = ? WHERE url = ?')
      .run(now, now + freshForS * 1000, now + staleForS * 1000, url);
  }

  getRobots(domain: string): string | null {
    const row = this.db.prepare('SELECT body, fetched_at FROM robots WHERE domain = ?').get(domain) as
      | { body: string; fetched_at: number }
      | undefined;
    if (!row) return null;
    if (Date.now() - row.fetched_at > ROBOTS_TTL_MS) return null;
    return row.body;
  }

  putRobots(domain: string, body: string): void {
    this.db
      .prepare('INSERT INTO robots (domain, body, fetched_at) VALUES (?, ?, ?) ON CONFLICT(domain) DO UPDATE SET body=excluded.body, fetched_at=excluded.fetched_at')
      .run(domain, body, Date.now());
  }

  hitRate(): { hits: number; lookups: number } {
    return { hits: this.hits, lookups: this.lookups };
  }

  close(): void {
    this.db.close();
  }
}
