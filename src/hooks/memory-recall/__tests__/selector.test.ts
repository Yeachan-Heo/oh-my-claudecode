import { describe, expect, it } from 'vitest';
import { type Candidate, sha256Of } from '../candidates.js';
import { selectorPrompt } from '../selector.js';

function note(id: string, title: string, text: string): Candidate {
  return { id, kind: 'note', created: '2026-12-31', title, text, sha256: sha256Of(text) };
}

describe('selectorPrompt', () => {
  it('leaves the title field out of an item whose title is empty or blank', () => {
    const prompt = selectorPrompt('what package manager?', [note('note:1', '   ', 'Use pnpm here.')]);
    expect(prompt).toContain('- id: note:1; summary: Use pnpm here.');
    expect(prompt).not.toContain('title:');
  });

  it('keeps the collapsed title of an item that has one', () => {
    const prompt = selectorPrompt('how to deploy?', [note('wiki:deploy', '  Deploy   steps ', 'Run the script.')]);
    expect(prompt).toContain('- id: wiki:deploy; title: Deploy steps; summary: Run the script.');
  });
});
