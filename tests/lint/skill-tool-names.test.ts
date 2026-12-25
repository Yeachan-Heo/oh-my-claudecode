import { describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
  const skills = readdirSync(SKILLS_DIR).filter((entry) => statSync(join(SKILLS_DIR, entry)).isDirectory());

  it('checks every shipped skill, so a new skill cannot skip the check', () => {
    expect(skills).toContain('prompt-craft');
    expect(skills).toContain('adversarial-qa');
  });

  it('names only lsp_*, ast_grep_* and python_repl tools, and each one exists in allTools', async () => {
    // lsp_replace_symbol is opt-in write tooling, registered only when OMC_LSP_APPLY=1 at module load.
    vi.stubEnv('OMC_LSP_APPLY', '1');
    vi.resetModules();
    try {
      const { allTools } = await import('../../src/mcp/tool-registry.js');
      const registered = new Set(allTools.map((tool) => tool.name));
      const seen = new Set<string>();
      const unknown: string[] = [];
      for (const skill of skills) {
        const text = markdownFiles(join(SKILLS_DIR, skill)).map((file) => readFileSync(file, 'utf-8')).join('\n');
        for (const token of new Set(text.match(TOOL_TOKEN) ?? [])) {
          seen.add(token);
          if (!registered.has(token)) unknown.push(`${skill} names ${token}, which is not in allTools`);
        }
      }
      // The scan must reach the tool names that skills really use, or the check above proves nothing.
      expect(seen.has('lsp_diagnostics_directory')).toBe(true);
      expect(unknown).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
