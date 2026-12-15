import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { encodeProjectPath as mjsEncode } from '../../scripts/lib/encode-project-path.mjs';
import { encodeProjectPath as tsEncode } from '../utils/encode-project-path.js';

const require = createRequire(import.meta.url);
const { encodeProjectPath: cjsEncode } = require('../../scripts/lib/encode-project-path.cjs');

// The hook runtime (context-guard-stop / pre-tool-enforcer / post-tool-verifier)
// can't import the compiled TS util, so it uses this .mjs mirror. Before the
// mirror existed the three hooks inlined `replace(/[/\\]/g, '-')`, which dropped
// dots and the Windows drive colon — so native-git-worktree transcript
// resolution looked under the wrong ~/.claude/projects/<dir> and silently found
// nothing (any repo whose path contains a dot, cross-platform; all repos on Windows).
describe('encode-project-path.mjs (hook-runtime mirror)', () => {
  it('folds path separators, dots, and the Windows drive colon', () => {
    // Literal-string assertions, so they run and guard on any OS.
    expect(mjsEncode('C:\\Users\\me\\my.app')).toBe('C--Users-me-my-app');
    expect(mjsEncode('/home/me/my.service')).toBe('-home-me-my-service');
    expect(mjsEncode('/home/me/proj')).toBe('-home-me-proj');
  });

  it('cuts a name longer than 200 chars and appends the hash', () => {
    expect(mjsEncode('/home/me/projects/' + 'a'.repeat(183))).toBe('-home-me-projects-' + 'a'.repeat(182) + '-2aj7r2');
  });

  it('stays in sync with the canonical TS encoder (src/utils/encode-project-path.ts)', () => {
    const longPaths = [
      '/home/me/projects/' + 'a'.repeat(182), // 200 chars: unchanged
      '/home/me/projects/' + 'a'.repeat(183), // 201 chars: cut + hash
      '/home/me/projects/' + 'a_'.repeat(92),
      'C:\\Users\\me\\' + 'Long Folder\\'.repeat(20),
    ];
    for (const p of ['C:\\Users\\me\\my.app', '/home/me/my.service', 'D:\\a.b\\c', '/x/y/z', '/home/me/00_proj/My App', ...longPaths]) {
      expect(mjsEncode(p)).toBe(tsEncode(p));
    }
  });
});

// CommonJS scripts (scripts/provider/*.cjs) can't load the .mjs copy with require() on every
// supported Node (require(esm) needs 20.19+ / 22.12+), so they use this .cjs mirror. Before it
// existed, provider-quota-guard.cjs inlined `replaceAll(/[/.]/g, '-')`, which kept underscores,
// spaces and non-ASCII characters and skipped the long-path step, so the session id it records
// for --resume came out empty for those working directories.
describe('encode-project-path.cjs (CommonJS mirror)', () => {
  it('replaces every character that is not an ASCII letter or digit', () => {
    expect(cjsEncode('C:\\Users\\me\\my.app')).toBe('C--Users-me-my-app');
    expect(cjsEncode('/home/me/my_proj')).toBe('-home-me-my-proj');
    expect(cjsEncode('/home/me/My Project')).toBe('-home-me-My-Project');
    expect(cjsEncode('/home/me/프로젝트')).toBe('-home-me-----');
  });

  it('cuts a name longer than 200 chars and appends the hash', () => {
    expect(cjsEncode('/home/me/projects/' + 'a'.repeat(182))).toBe('-home-me-projects-' + 'a'.repeat(182));
    expect(cjsEncode('/home/me/projects/' + 'a'.repeat(183))).toBe('-home-me-projects-' + 'a'.repeat(182) + '-2aj7r2');
  });

  it('stays in sync with the canonical TS encoder (src/utils/encode-project-path.ts)', () => {
    const paths = [
      'C:\\Users\\me\\my.app', '/home/me/my.service', 'D:\\a.b\\c', '/x/y/z', '/home/me/00_proj/My App', '/home/me/프로젝트',
      '/home/me/projects/' + 'a'.repeat(182),
      '/home/me/projects/' + 'a'.repeat(183),
      '/home/me/projects/' + 'a_'.repeat(92),
      '/home/me/projects/' + 'a/'.repeat(92),
      'C:\\Users\\me\\' + 'Long Folder\\'.repeat(20),
    ];
    for (const p of paths) {
      expect(cjsEncode(p)).toBe(tsEncode(p));
    }
  });
});
