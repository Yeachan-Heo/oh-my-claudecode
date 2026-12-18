import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { PalaceData } from '../collect.js';
import { jsonForScript, renderPalaceHtml } from '../render.js';

const HOSTILE_TITLE = '</script><img src=x onerror=alert(1)>';

function fixture(title: string): PalaceData {
  return {
    generatedAt: '2026-12-18T00:00:00.000Z',
    pages: [{
      filename: 'page.md',
      title,
      category: 'reference',
      tags: ['ops'],
      confidence: 'high',
      lifecycle: 'active',
      created: '2026-12-18T00:00:00.000Z',
      updated: '2026-12-18T00:00:00.000Z',
      sources: ['session-1'],
      conflict_with: [],
      content: 'Body text.',
    }],
    claims: [],
    projectMemory: null,
    notepad: null,
    candidates: null,
    conflicts: [],
    utility: [],
    history: { available: false, commits: [], diffs: [] },
    people: null,
  };
}

/** The text between the first `open` tag and the next `close` tag. */
function blockAfter(html: string, open: string, close: string): string {
  const start = html.indexOf(open);
  expect(start).toBeGreaterThanOrEqual(0);
  const from = start + open.length;
  return html.slice(from, html.indexOf(close, from));
}

function sha256Base64(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64');
}

describe('renderPalaceHtml', () => {
  it('escapes a hostile page title so only the two own script tags close a script element', () => {
    const html = renderPalaceHtml(fixture(HOSTILE_TITLE));

    expect(html.split('</script>').length - 1).toBe(2);
    expect(html).toContain('\\u003c/script');
    expect(html).not.toContain(HOSTILE_TITLE);
  });

  it('keeps the data block lossless: it parses back to the same page title', () => {
    const title = `a\u2028b\u2029 & <tag> ${HOSTILE_TITLE}`;
    const html = renderPalaceHtml(fixture(title));
    const block = blockAfter(html, '<script type="application/json" id="palace-data">', '</script>');

    expect(block).not.toContain('\u2028');
    expect(block).not.toContain('\u2029');
    expect(block).not.toContain('&');
    expect(block).not.toContain('<');
    expect(block).not.toContain('>');
    expect((JSON.parse(block) as PalaceData).pages[0].title).toBe(title);
  });

  it('allows the inline script and style only by their hashes in the policy', () => {
    const html = renderPalaceHtml(fixture('Deploy'));
    const script = blockAfter(html, '<script>', '</script>');
    const style = blockAfter(html, '<style>', '</style>');
    const policy = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/)?.[1] ?? '';

    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain(`script-src 'sha256-${sha256Base64(script)}'`);
    expect(policy).toContain(`style-src 'sha256-${sha256Base64(style)}'`);
  });

  it('has no external references and no inline event handlers', () => {
    const html = renderPalaceHtml(fixture('Deploy'));

    expect(html).not.toMatch(/\ssrc=|\shref=|@import|url\(\s*['"]?https?:/);
    expect(html).not.toMatch(/\son[a-z]+=/i);
  });

  it('writes memory text to the DOM only through textContent', () => {
    const html = renderPalaceHtml(fixture('Deploy'));
    const script = blockAfter(html, '<script>', '</script>');

    expect(script).not.toContain('innerHTML');
    expect(script).not.toContain('outerHTML');
    expect(script).not.toContain('insertAdjacentHTML');
    expect(script).toContain('textContent');
  });
});

describe('jsonForScript', () => {
  it('escapes the characters that can end or break a script element', () => {
    expect(jsonForScript({ v: '<>&\u2028\u2029' })).toBe('{"v":"\\u003c\\u003e\\u0026\\u2028\\u2029"}');
  });
});
