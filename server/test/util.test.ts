import { describe, expect, it } from 'vitest';
import { chunkText, collapseWhitespace, errorBody, sha1, WebreadError } from '../src/util.js';

describe('chunkText', () => {
  it('returns the whole text when it fits, with no cursor', () => {
    const c = chunkText('hello world', 100);
    expect(c).toEqual({ text: 'hello world', nextOffset: null, totalChars: 11 });
  });

  it('chunks at maxChars and hands back the cursor', () => {
    const text = 'a'.repeat(35);
    const c1 = chunkText(text, 20);
    expect(c1.text).toBe('a'.repeat(20));
    expect(c1.nextOffset).toBe(20);
    expect(c1.totalChars).toBe(35);
    const c2 = chunkText(text, 20, c1.nextOffset!);
    expect(c2.text).toBe('a'.repeat(15));
    expect(c2.nextOffset).toBeNull();
  });

  it('an offset at or past the end returns empty text', () => {
    expect(chunkText('abc', 10, 3)).toEqual({ text: '', nextOffset: null, totalChars: 3 });
    expect(chunkText('abc', 10, 99)).toEqual({ text: '', nextOffset: null, totalChars: 3 });
  });

  it('walks a long article to completion via cursors', () => {
    const text = Array.from({ length: 100 }, (_, i) => `PARA-${i} ${'x'.repeat(60)}`).join('\n\n');
    let offset = 0;
    const pages: string[] = [];
    for (;;) {
      const c = chunkText(text, 500, offset);
      pages.push(c.text);
      if (c.nextOffset === null) break;
      offset = c.nextOffset;
    }
    expect(pages.join('').length).toBe(text.length);
    expect(pages.length).toBeGreaterThan(10);
  });
});

describe('helpers', () => {
  it('sha1 is stable', () => {
    expect(sha1('a')).toBe(sha1('a'));
    expect(sha1('a')).not.toBe(sha1('b'));
    expect(sha1('a')).toHaveLength(40);
  });

  it('collapseWhitespace normalizes runs of blanks', () => {
    expect(collapseWhitespace('  a\t\tb  \n  c\n\n\n\nd  ')).toBe('a b\nc\n\nd');
  });

  it('errorBody maps typed errors and unknown throwables', () => {
    const typed = errorBody(new WebreadError('soft_block', 'nope', 'hint here', { retry_after_s: 5 }));
    expect(typed).toEqual({ error: 'nope', code: 'soft_block', hint: 'hint here', retry_after_s: 5 });
    const un = errorBody('boom');
    expect(un.code).toBe('internal_error');
    expect(un.error).toBe('boom');
    expect(un.hint).toBeTruthy();
  });
});
