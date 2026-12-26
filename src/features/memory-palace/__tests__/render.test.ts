import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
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
    history: { available: false, patchesAvailable: false, commits: [], diffs: [] },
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

/** A minimal element: enough of the DOM for the page script (tree, text, children, click listeners). */
interface FakeNode {
  tag: string;
  textContent: string;
  value: string;
  type: string;
  children: FakeNode[];
  readonly firstChild: FakeNode | null;
  listeners: Map<string, Array<() => void>>;
  appendChild(child: FakeNode): FakeNode;
  removeChild(child: FakeNode): FakeNode;
  addEventListener(type: string, listener: () => void): void;
}

function fakeNode(tag: string): FakeNode {
  const node: FakeNode = {
    tag,
    textContent: '',
    value: '',
    type: '',
    children: [],
    listeners: new Map(),
    get firstChild() {
      return node.children[0] ?? null;
    },
    appendChild(child) {
      node.children.push(child);
      return child;
    },
    removeChild(child) {
      node.children = node.children.filter(item => item !== child);
      return child;
    },
    addEventListener(type, listener) {
      node.listeners.set(type, [...(node.listeners.get(type) ?? []), listener]);
    },
  };
  return node;
}

function textOf(node: FakeNode): string {
  return [node.textContent, ...node.children.map(textOf)].filter(Boolean).join(' ');
}

function buttonsIn(node: FakeNode): FakeNode[] {
  return node.children.flatMap(child => (child.tag === 'button' ? [child] : []).concat(buttonsIn(child)));
}

function clickButton(root: FakeNode, label: string): void {
  const button = buttonsIn(root).find(item => item.textContent === label);
  expect(button, `button "${label}"`).toBeDefined();
  for (const listener of button?.listeners.get('click') ?? []) listener();
}

/** Runs the page script of the rendered HTML against fake elements and returns the regions it fills. */
function runPage(data: PalaceData): { nav: FakeNode; main: FakeNode; tabs: FakeNode } {
  const html = renderPalaceHtml(data);
  const script = blockAfter(html, '<script>', '</script>');
  const palaceData = fakeNode('script');
  palaceData.textContent = blockAfter(html, '<script type="application/json" id="palace-data">', '</script>');
  const nav = fakeNode('nav');
  const main = fakeNode('main');
  const tabs = fakeNode('div');
  const byId: Record<string, FakeNode> = {
    'palace-data': palaceData,
    nav,
    main,
    tabs,
    search: fakeNode('input'),
    meta: fakeNode('p'),
  };
  runInNewContext(script, {
    document: {
      getElementById: (id: string) => byId[id] ?? null,
      createElement: (tag: string) => fakeNode(tag),
    },
  });
  return { nav, main, tabs };
}

/** A palace with a commit, a claim and a person, for the page script to show. */
function richFixture(): PalaceData {
  const base = fixture('Deploy');
  return {
    ...base,
    pages: [{ ...base.pages[0], updated: '2026-12-22T20:30:00.000Z' }],
    claims: [{
      id: 'claim-1',
      subject: 'page.md',
      claim_kind: 'fact',
      lifecycle: 'active',
      text: 'Deploy runs nightly.',
      attribution: 'Alice',
      evidence: [],
      recorded_at: '2026-12-18T00:00:00.000Z',
    }],
    history: {
      available: true,
      patchesAvailable: true,
      // +01:00 in the commit date: 20:00Z, half an hour before the page update.
      commits: [{ hash: 'abcdef1234567890', date: '2026-12-22T21:00:00+01:00', subject: 'Ship it', files: ['deploy.sh'], author: 'Alice' }],
      diffs: [],
    },
    people: {
      persons: [{ name: 'Alice', commits: 1, files: [{ path: 'deploy.sh', commits: 1 }], claims: ['claim-1'], pages: [] }],
      cochanges: [],
    },
  };
}

describe('the page script', () => {
  it('lists the page and the commit on the timeline, the newer first even when their zones differ', () => {
    const { main, tabs } = runPage(richFixture());
    clickButton(tabs, 'Timeline');

    expect(buttonsIn(main).map(button => button.textContent)).toEqual([
      'wiki Deploy [active]',
      'commit abcdef123456 Ship it',
    ]);
  });

  it('says the patches could not be read when the history has commits but no patches', () => {
    const data = richFixture();
    data.history.patchesAvailable = false;
    const { main, tabs } = runPage(data);
    clickButton(tabs, 'Timeline');

    expect(textOf(main)).toContain('The patches could not be read');
  });

  it('opens a page, then a claim from it, then the people view', () => {
    const { nav, main, tabs } = runPage(richFixture());
    clickButton(nav, 'Deploy [active]');
    clickButton(main, 'claim-1: Deploy runs nightly.');
    expect(textOf(main)).toContain('Attribution: Alice');

    clickButton(tabs, 'People');
    expect(textOf(main)).toContain('Alice (1 commits)');
    expect(textOf(main)).toContain('deploy.sh (1)');
  });
});

describe('jsonForScript', () => {
  it('escapes the characters that can end or break a script element', () => {
    expect(jsonForScript({ v: '<>&\u2028\u2029' })).toBe('{"v":"\\u003c\\u003e\\u0026\\u2028\\u2029"}');
  });
});
