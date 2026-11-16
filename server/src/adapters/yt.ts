import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { Deps, YtAdapter } from '../tools.js';
import type { Config } from '../config.js';
import { WebreadError } from '../util.js';
import { getJson } from './shared.js';

/**
 * YouTube adapter on top of the local yt-dlp binary:
 *  - metadata + description via `yt-dlp -J`;
 *  - transcript via the auto-generated/manual subtitle VTT files;
 *  - top comments via the YouTube Data API when YT_API_KEY is set.
 * Only canonical youtube watch URLs are passed to the binary: the input is
 * reduced to an 11-char video id first.
 */

export function findYtDlp(cfg: Config): string | null {
  // An explicit path is authoritative: a bad value disables the adapter
  // (surfacing not_configured with the env-var hint) rather than silently
  // falling back to whatever is on PATH.
  if (cfg.ytdlpPath) {
    try {
      fs.accessSync(cfg.ytdlpPath, fs.constants.X_OK);
      return cfg.ytdlpPath;
    } catch {
      return null;
    }
  }
  const candidates = [
    ...(process.env.PATH ?? '')
      .split(':')
      .filter(Boolean)
      .map((d) => path.join(d, 'yt-dlp')),
    path.join(os.homedir(), '.local', 'bin', 'yt-dlp'),
    '/usr/local/bin/yt-dlp',
    '/usr/bin/yt-dlp'
  ];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      /* try next */
    }
  }
  return null;
}

export class YtDlp implements YtAdapter {
  constructor(private bin: string) {}

  async run(deps: Deps, url: string, comments?: number): Promise<string> {
    const id = videoId(url);
    const canonical = `https://www.youtube.com/watch?v=${id}`;
    const meta = await this.meta(canonical);
    const parts: string[] = [metaBlock(meta)];
    const tr = await this.transcript(canonical, id);
    parts.push(tr ? `## Transcript\n${tr}` : '(no transcript available for this video)');
    if (comments) parts.push(await this.comments(deps, id, comments));
    return parts.join('\n\n');
  }

  private async meta(url: string): Promise<any> {
    const out = await run(this.bin, ['-J', '--no-warnings', url], 90_000);
    try {
      return JSON.parse(out);
    } catch {
      throw new WebreadError('yt_dlp_failed', 'yt-dlp -J output was not JSON', 'update yt-dlp (pip install -U yt-dlp)');
    }
  }

  /** Returns formatted transcript text, or '' when the video has no subs. */
  private async transcript(url: string, id: string): Promise<string> {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'webread-yt-'));
    try {
      await run(
        this.bin,
        [
          '--skip-download',
          '--write-auto-subs',
          '--write-subs',
          '--sub-langs',
          'en.*,en',
          '--sub-format',
          'vtt',
          '-o',
          path.join(tmp, '%(id)s.%(ext)s'),
          '--no-warnings',
          url
        ],
        120_000
      ).catch(() => {
        /* missing subs are common; fall through to reading the dir */
      });
      const vtt = pickVtt(readdirSync(tmp), id);
      if (!vtt) return '';
      return formatTranscript(parseVtt(readFileSync(path.join(tmp, vtt), 'utf8')));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  private async comments(deps: Deps, id: string, count: number): Promise<string> {
    if (!deps.cfg.ytApiKey) {
      throw new WebreadError('not_configured', 'comments need the YouTube Data API', 'set YT_API_KEY (free: https://console.cloud.google.com/apis/library/youtube.googleapis.com) or omit comments');
    }
    const j = await getJson(
      deps,
      `https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&videoId=${id}&maxResults=${Math.min(50, count)}&order=relevance&key=${deps.cfg.ytApiKey}`
    );
    const lines = (j.items ?? []).map((it: any, i: number) => {
      const s = it.snippet?.topLevelComment?.snippet ?? {};
      return `${i + 1}. ${s.authorDisplayName ?? '?'} (${s.likeCount ?? 0} likes): ${(s.textOriginal ?? '').replace(/\s+/g, ' ').slice(0, 400)}`;
    });
    return `## Comments\n${lines.length ? lines.join('\n') : '(no comments)'}`;
  }
}

function metaBlock(j: any): string {
  const ch = j.uploader ?? j.channel;
  const bits = [
    ch ? `channel: ${ch}` : '',
    j.upload_date ? `published: ${j.upload_date.slice(0, 4)}-${j.upload_date.slice(4, 6)}-${j.upload_date.slice(6, 8)}` : '',
    j.duration ? `duration: ${hms(j.duration)}` : '',
    j.view_count ? `views: ${j.view_count.toLocaleString('en-US')}` : ''
  ].filter(Boolean);
  const desc = String(j.description ?? '').slice(0, 2000);
  return [`# ${j.title ?? '(untitled)'}`, bits.join(' · '), '', desc].join('\n');
}

/** Manual subs (id.en.vtt) over auto ones (id.en-xx.vtt). */
function pickVtt(files: string[], id: string): string | null {
  const vtt = files.filter((f) => f.startsWith(`${id}.`) && f.endsWith('.vtt')).sort((a, b) => score(b) - score(a));
  return vtt[0] ?? null;
}

function score(f: string): number {
  if (f.endsWith('.en.vtt')) return 2;
  if (/\.en[.-]/.test(f)) return 1;
  return 0;
}

/** Extract an 11-char YouTube video id from common URL shapes or a bare id. */
export function videoId(input: string): string {
  const s = input.trim();
  const ok = (v: string | undefined | null): string | null =>
    v && /^[A-Za-z0-9_-]{11}$/.test(v) ? v : null;
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.hostname === 'youtu.be' || u.hostname.endsWith('.youtu.be')) {
      const v = ok(u.pathname.slice(1).split('/')[0]);
      if (v) return v;
    }
    if (u.hostname === 'youtube.com' || u.hostname.endsWith('.youtube.com')) {
      const v = ok(u.searchParams.get('v'));
      if (v) return v;
      const m = u.pathname.match(/\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[1];
    }
  } catch {
    /* fall through */
  }
  throw new WebreadError(
    'bad_request',
    `not a YouTube video URL or 11-char id: ${s.slice(0, 100)}`,
    'examples: https://www.youtube.com/watch?v=VIDEO_ID, https://youtu.be/VIDEO_ID, shorts/embed/live links'
  );
}

export interface Cue {
  t: number;
  text: string;
}

/** Parse a VTT file into cues, stripping markup and inline timing tags. */
export function parseVtt(src: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of src.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const stampIdx = lines.findIndex((l) => /-->/.test(l));
    if (stampIdx < 0) continue;
    const stamp = lines[stampIdx].match(/(\d{1,2}:\d{2}(?::\d{2})?)\.(\d{3})\s+-->/);
    if (!stamp) continue;
    const text = lines
      .slice(stampIdx + 1)
      .join(' ')
      .replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) continue;
    cues.push({ t: stampToS(stamp[1], Number(stamp[2])), text });
  }
  return cues;
}

function stampToS(stamp: string, ms: number): number {
  const parts = stamp.split(':').map(Number);
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0], parts[1]];
  return h * 3600 + m * 60 + s + ms / 1000;
}

/**
 * Format cues as "[mm:ss] text", dropping rolling-caption duplicates: auto
 * subs repeat the previous cue's text as more words arrive.
 */
export function formatTranscript(cues: Cue[]): string {
  const lines: string[] = [];
  let last = '';
  for (const c of cues) {
    if (c.text === last || last.includes(c.text)) continue;
    lines.push(`[${hms(c.t)}] ${c.text}`);
    last = c.text;
  }
  return lines.join('\n');
}

function hms(sec: number): string {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function run(bin: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const why = (stderr || err.message).trim().split('\n').slice(-3).join('; ');
        reject(new WebreadError('yt_dlp_failed', `yt-dlp failed: ${why.slice(-400)}`, 'check the video is public and yt-dlp is current (pip install -U yt-dlp)'));
      } else {
        resolve(stdout);
      }
    });
  });
}
