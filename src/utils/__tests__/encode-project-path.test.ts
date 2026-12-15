import { describe, it, expect } from 'vitest';
import { encodeProjectPath } from '../encode-project-path.js';

describe('encodeProjectPath', () => {
  it('encodes a Windows drive path the way Claude Code names its project dir', () => {
    // Regression: the drive colon must be replaced with "-" so the encoded
    // directory matches Claude Code's actual project dir
    // (e.g. ~/.claude/projects/C--Users-me-proj). Before the colon was added to
    // the character class this returned "C:-Users-me-proj", which never matched
    // on Windows. Asserts on a literal string, so it runs and guards on any OS.
    expect(encodeProjectPath('C:\\Users\\me\\proj')).toBe('C--Users-me-proj');
  });

  it('encodes a POSIX path (colon replacement is a no-op there)', () => {
    expect(encodeProjectPath('/home/me/proj')).toBe('-home-me-proj');
  });

  it('replaces dots so paths with dotted segments still match', () => {
    expect(encodeProjectPath('/home/me/my.proj')).toBe('-home-me-my-proj');
  });

  it('replaces underscores so paths with underscored segments still match', () => {
    // Regression for #3329: `_` was left intact, so current-scope session_search
    // looked up ~/.claude/projects/<dir> that never existed for any path with "_".
    expect(encodeProjectPath('/home/me/00_proj/01_x')).toBe('-home-me-00-proj-01-x');
  });

  it('replaces spaces and other non-alphanumerics while preserving case', () => {
    expect(encodeProjectPath('/home/me/My Proj')).toBe('-home-me-My-Proj');
  });
});

describe('encodeProjectPath long paths', () => {
  // Claude Code cuts an encoded name longer than 200 chars to 200 and appends
  // `-<hash>`: the absolute 32-bit Java-style string hash of the ORIGINAL path
  // in base 36. Expected values come from that rule as shipped in Claude Code
  // 2.1.305.

  it('leaves a name of exactly 200 chars unchanged', () => {
    const path = '/home/me/projects/' + 'a'.repeat(182);
    expect(path).toHaveLength(200);
    expect(encodeProjectPath(path)).toBe('-home-me-projects-' + 'a'.repeat(182));
  });

  it('cuts a name of 201 chars to 200 and appends the hash', () => {
    // The hash of this path is negative before Math.abs.
    const path = '/home/me/projects/' + 'a'.repeat(183);
    expect(encodeProjectPath(path)).toBe('-home-me-projects-' + 'a'.repeat(182) + '-2aj7r2');
  });

  it('matches an independent implementation of the rule (claudepot)', () => {
    // xiaolai/claudepot-app crates/claudepot-core/src/project/sanitize.rs
    // locks hash('/Users/joker/' + 'a' * 250) to 'lwkvhu'.
    const path = '/Users/joker/' + 'a'.repeat(250);
    expect(encodeProjectPath(path)).toBe('-Users-joker-' + 'a'.repeat(187) + '-lwkvhu');
  });

  it('cuts a long Windows path the same way', () => {
    const path = 'C:\\Users\\me\\Documents\\Projects\\' + 'Long Folder Name With Spaces\\'.repeat(6) + 'app';
    expect(encodeProjectPath(path)).toBe(
      'C--Users-me-Documents-Projects-' +
        'Long-Folder-Name-With-Spaces-'.repeat(5) +
        'Long-Folder-Name-With-Sp-6wfezy',
    );
  });

  it('hashes the original path, not the sanitized one', () => {
    // Both paths sanitize to the same 202-char string.
    const underscored = '/home/me/projects/' + 'a_'.repeat(92);
    const slashed = '/home/me/projects/' + 'a/'.repeat(92);
    const prefix = ('-home-me-projects-' + 'a-'.repeat(92)).slice(0, 200);
    expect(encodeProjectPath(underscored)).toBe(`${prefix}-sqqfvr`);
    expect(encodeProjectPath(slashed)).toBe(`${prefix}-97nb8n`);
  });
});
