import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { extractArticle, isJsShell } from '../src/extract.js';

const article = readFileSync(new URL('./fixtures/article.html', import.meta.url), 'utf8');
const shell = readFileSync(new URL('./fixtures/shell.html', import.meta.url), 'utf8');

describe('extractArticle', () => {
  it('extracts the article as markdown and drops boilerplate', () => {
    const out = extractArticle(article, 'https://example.com/post');
    expect(out.title).toBe('Reading List Test Article');
    expect(out.markdown).toBeDefined();
    expect(out.markdown).toContain('# How Token Buckets Pace Traffic');
    expect(out.markdown).toContain('Why full jitter matters');
    expect(out.markdown).toContain('```');
    expect(out.text).toContain('politest possible queue');
    // boilerplate must go
    expect(out.text).not.toContain('NAVIGATION-SITE-LINKS');
    expect(out.text).not.toContain('FOOTER-BOILERPLATE');
    expect(out.text).not.toContain('COOKIE-BANNER-BLORP');
    expect(out.text).not.toContain('SIDEBAR-RELATED-NOISE');
  });

  it('falls back to plain text when Readability finds nothing', () => {
    const out = extractArticle(shell, 'https://example.com/app');
    expect(out.text).not.toContain('document.getElementById');
    expect(typeof out.text).toBe('string');
  });

  it('never throws on garbage HTML', () => {
    const out = extractArticle('<<<not html', 'https://example.com/');
    expect(typeof out.text).toBe('string');
  });
});

describe('isJsShell', () => {
  it('flags big HTML with almost no text', () => {
    const padded = shell + '\n<!-- ' + 'x'.repeat(60_000) + ' -->';
    expect(isJsShell(padded, 'rendered by javascript only')).toBe(true);
    expect(isJsShell(padded, 'x'.repeat(2000))).toBe(false);
    expect(isJsShell(shell, 'rendered by javascript only')).toBe(false); // small page
  });
});
