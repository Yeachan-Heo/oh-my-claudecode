import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SKILL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'api-debug');

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith('.md') ? [path] : [];
  });
}

const FILES = markdownFiles(SKILL_DIR);
const TEXT = FILES.map((file) => readFileSync(file, 'utf8')).join('\n');

describe('api-debug skill', () => {
  it('GraphQL reference warns that HTTP 200 can carry errors', () => {
    const graphql = readFileSync(join(SKILL_DIR, 'references', 'graphql-and-templates.md'), 'utf8');
    expect(graphql).toContain('errors');
    expect(graphql).toContain('200');
  });

  it('contains no literal bearer token', () => {
    expect(TEXT).not.toMatch(/Bearer [A-Za-z0-9._-]{20,}/);
  });

  it('prints only the technical claims of the decoded token', () => {
    const line = TEXT.split('\n').find((text) => text.includes('base64 -d'));
    expect(line).toContain("| jq '{exp,iat,aud,iss,scope,scp}'");
  });

  it('redacts the request headers at capture time, before they reach a file', () => {
    const line = TEXT.split('\n').find((text) => text.includes('curl -sS -v'));
    expect(line).toContain("| sed -E 's/(authorization|cookie): .*/\\1: <redacted>/I' > ");
  });

  it('every Authorization header in the docs reads the token from $API_TOKEN', () => {
    // Line-based: a curl continued with a backslash still carries its header on one line.
    const lines = TEXT.split('\n').filter((line) => line.includes('Authorization'));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line, 'Authorization header line').toContain('$API_TOKEN');
    }
  });
});
