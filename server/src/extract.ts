import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { collapseWhitespace, log } from './util.js';

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });

export interface Extracted {
  title?: string;
  markdown?: string;
  text: string;
}

/** HTML → article markdown via Readability; falls back to plain text extraction. */
export function extractArticle(html: string, baseUrl: string): Extracted {
  try {
    const { document } = parseHTML(html);
    const doc = document as unknown as Document;
    const article = new Readability(doc, { charThreshold: 200 }).parse() as
      | { title?: string; content?: unknown; textContent?: string }
      | null;
    if (article && article.textContent && article.textContent.trim().length > 0) {
      let md: string | undefined;
      const content = article.content;
      if (content) {
        const inner = typeof content === 'string' ? content : (content as { outerHTML?: string }).outerHTML ?? '';
        if (inner) {
          try {
            md = turndown.turndown(inner);
          } catch {
            // markdown optional; text still returned
          }
        }
      }
      return { title: article.title || undefined, markdown: md, text: collapseWhitespace(article.textContent) };
    }
  } catch (e) {
    log('readability failed:', e instanceof Error ? e.message : e);
  }
  return fallbackExtract(html);
}

function fallbackExtract(html: string): Extracted {
  try {
    const { document } = parseHTML(html);
    for (const el of document.querySelectorAll('script, style, noscript, template, svg')) el.remove();
    const title = document.querySelector('title')?.textContent ?? undefined;
    return { title: title || undefined, text: collapseWhitespace(document.body?.textContent ?? '') };
  } catch {
    return { text: '' };
  }
}

/** A JS shell: large HTML, almost no server-rendered text → needs the browser tier. */
export function isJsShell(html: string, text: string): boolean {
  return html.length > 50_000 && text.length < 500;
}
