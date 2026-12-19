import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { allTools } from '../../src/mcp/tool-registry.js';

// Skills added by workflow steps. Each step appends its own skill name here.
const NEW_SKILLS = ['adversarial-qa'];

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const TOOL_TOKEN = /\b(?:lsp_[a-z_]+|ast_grep_[a-z_]+|python_repl)\b/g;

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return entry.endsWith('.md') ? [path] : [];
  });
}

describe('tool names named by new skills', () => {
  const registered = new Set(allTools.map((tool) => tool.name));

  it('lists at least one skill', () => {
    expect(NEW_SKILLS.length).toBeGreaterThan(0);
  });

  it.each(NEW_SKILLS)('%s names only tools that exist in allTools', (skill) => {
    const dir = join(REPO_ROOT, 'skills', skill);
    const text = markdownFiles(dir).map((file) => readFileSync(file, 'utf-8')).join('\n');
    for (const token of new Set(text.match(TOOL_TOKEN) ?? [])) {
      expect(registered.has(token), `${skill} names ${token}, which is not in allTools`).toBe(true);
    }
  });
});
