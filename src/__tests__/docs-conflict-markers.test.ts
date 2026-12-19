/**
 * Committed docs carry no git conflict markers. A merge once left <<<<<<<, ======= and >>>>>>> lines in docs/TOOLS.md,
 * and the docs tests did not see them, because they match headings only.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DOCS = join(ROOT, 'docs');

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return name.endsWith('.md') ? [path] : [];
  });
}

describe('docs carry no git conflict markers', () => {
  it('no Markdown file under docs/ has a <<<<<<<, ======= or >>>>>>> line', () => {
    const files = markdownFiles(DOCS);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const marker = readFileSync(file, 'utf8')
        .split('\n')
        .find((line) => /^(<{7}|={7}|>{7})(\s|$)/.test(line));
      expect(marker, relative(ROOT, file)).toBeUndefined();
    }
  });
});
