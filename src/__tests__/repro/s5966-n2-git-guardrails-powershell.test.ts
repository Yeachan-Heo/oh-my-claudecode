import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const hooksJson: unknown = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../hooks/hooks.json', import.meta.url)), 'utf8'),
);

// Collects the matcher of every hook group whose command runs git-guardrails.mjs.
function guardMatchers(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) guardMatchers(item, found);
  } else if (node && typeof node === 'object') {
    const group = node as { matcher?: unknown; hooks?: unknown };
    if (typeof group.matcher === 'string' && JSON.stringify(group.hooks ?? null).includes('git-guardrails.mjs')) {
      found.push(group.matcher);
    }
    for (const value of Object.values(node)) guardMatchers(value, found);
  }
  return found;
}

function matches(matcher: string, toolName: string): boolean {
  return new RegExp(`^(?:${matcher})$`).test(toolName);
}

describe('[D03356] git-guardrails hook is registered for PowerShell calls', () => {
  const matchers = guardMatchers(hooksJson);

  it('keeps the guard registered for the Bash tool', () => {
    expect(matchers.length).toBeGreaterThan(0);
    expect(matchers.some((matcher) => matches(matcher, 'Bash'))).toBe(true);
  });

  it('runs the guard when the tool is PowerShell', () => {
    expect(matchers.length).toBeGreaterThan(0);
    expect(matchers.some((matcher) => matches(matcher, 'PowerShell'))).toBe(true);
  });
});
