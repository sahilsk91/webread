import { createHash } from 'node:crypto';

/** Typed error carrying a machine-readable code and an optional hint. */
export class WebreadError extends Error {
  code: string;
  hint?: string;
  extra?: Record<string, unknown>;
  constructor(code: string, message: string, hint?: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = 'WebreadError';
    this.code = code;
    this.hint = hint;
    this.extra = extra;
  }
}

export function errorBody(e: unknown): Record<string, unknown> {
  if (e instanceof WebreadError) {
    return {
      error: e.message,
      code: e.code,
      ...(e.hint ? { hint: e.hint } : {}),
      ...(e.extra ?? {})
    };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return {
    error: msg,
    code: 'internal_error',
    hint: 'unexpected server error; retry once, then stop and report'
  };
}

export function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

export interface Chunk {
  text: string;
  nextOffset: number | null;
  totalChars: number;
}

/** Slice text with a cursor; never dumps more than maxChars. */
export function chunkText(text: string, maxChars: number, offset = 0): Chunk {
  const totalChars = text.length;
  if (offset >= totalChars) return { text: '', nextOffset: null, totalChars };
  const text2 = text.slice(offset, offset + maxChars);
  const next = offset + text2.length;
  return { text: text2, nextOffset: next < totalChars ? next : null, totalChars };
}

export function collapseWhitespace(text: string): string {
  return text
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function log(...args: unknown[]): void {
  if (process.env.WEBREAD_DEBUG) console.error('[webread]', ...args);
}
