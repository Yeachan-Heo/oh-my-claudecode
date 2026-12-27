import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { allTools } from '../../src/mcp/tool-registry.js';
import { lspReplaceSymbolTool } from '../../src/tools/lsp-tools.js';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const SKILLS_DIR = join(REPO_ROOT, 'skills');
const TOOL_TOKEN = /\b(?:lsp_[a-z_]+|ast_grep_[a-z_]+|python_repl)\b/g;

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return markdownFiles(path);
    return entry.endsWith('.md') ? [path] : [];
  });
}

describe('tool names named by skills', () => {
  // lsp_replace_symbol is registered only when lspApplyEnabled(), so it is absent from allTools by default.
  const defined = new Set([...allTools, lspReplaceSymbolTool].map((tool) => tool.name));
  const skills = readdirSync(SKILLS_DIR).filter((entry) => statSync(join(SKILLS_DIR, entry)).isDirectory());

  it('checks every shipped skill, so a new skill cannot skip the check', () => {
    expect(skills).toContain('prompt-craft');
    expect(skills).toContain('adversarial-qa');
  });

  it('names only lsp_*, ast_grep_* and python_repl tools, and each one has a tool definition', () => {
    const seen = new Set<string>();
    const unknown: string[] = [];
    for (const skill of skills) {
      const text = markdownFiles(join(SKILLS_DIR, skill)).map((file) => readFileSync(file, 'utf-8')).join('\n');
      for (const token of new Set(text.match(TOOL_TOKEN) ?? [])) {
        seen.add(token);
        if (!defined.has(token)) unknown.push(`${skill} names ${token}, which no tool definition has`);
      }
    }
    // The scan must reach the tool names that skills really use, or the check above proves nothing.
    expect(seen.has('lsp_diagnostics_directory')).toBe(true);
    expect(unknown).toEqual([]);
  });
});
