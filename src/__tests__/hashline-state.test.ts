import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { snapshotTag } from '../../scripts/lib/edit-apply.mjs';
import { hashlineForRead, hashlineTagLine } from '../../scripts/lib/hashline-state.mjs';

const INJECTOR = fileURLToPath(new URL('../../scripts/post-tool-rules-injector.mjs', import.meta.url));
const DIST_DIRECTORY_HOOK = fileURLToPath(new URL('../../dist/hooks/directory-readme-injector/index.js', import.meta.url));
const DIST_RULES_HOOK = fileURLToPath(new URL('../../dist/hooks/rules-injector/index.js', import.meta.url));
const CONTEXT_LIMIT_CHARS = 9000;
const NOT_INJECTED = /not injected to fit the context limit/i;

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hashline-state-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('hashlineTagLine', () => {
  it('is the path and the snapshot tag in the header form', () => {
    expect(hashlineTagLine('src/a.ts', 'x\n')).toBe(`[src/a.ts#${snapshotTag('x\n')}]`);
  });

  it('keeps a path whose line fits in 120 characters whole', () => {
    const path = `${'d/'.repeat(40)}a.ts`;
    expect(hashlineTagLine(path, 'x\n')).toBe(`[${path}#${snapshotTag('x\n')}]`);
  });

  it('gives no tag line rather than cut the path, because a cut path names another file', () => {
    expect(hashlineTagLine(`${'d/'.repeat(100)}a.ts`, 'x\n')).toBe('');
  });
});

describe('hashlineForRead', () => {
  it('tags a file with a UTF-8 BOM by the text edit_file checks, which has no BOM', () => {
    writeFileSync(join(root, 'a.txt'), '\uFEFFx\n');
    expect(hashlineForRead({ displayPath: 'a.txt', filePath: join(root, 'a.txt') })).toBe(`[a.txt#${snapshotTag('x\n')}]`);
  });

  it('gives no tag for a file over 4 MB, a directory and a missing file', () => {
    writeFileSync(join(root, 'big.txt'), Buffer.alloc(4 * 1024 * 1024 + 1, 'x'));
    mkdirSync(join(root, 'dir.txt'));
    for (const name of ['big.txt', 'dir.txt', 'missing.txt']) {
      expect(hashlineForRead({ displayPath: name, filePath: join(root, name) }), name).toBe('');
    }
  });
});

describe('post-tool-rules-injector with OMC_HASHLINE', () => {
  // Each run gets its own HOME and OMC state root, so no injected-path cache and no user rule leaks in between runs.
  const run = (env: Record<string, string | undefined>, tool = 'Read', file = 'a.txt', session = 's2') => {
    if (!existsSync(join(root, 'a.txt'))) writeFileSync(join(root, 'a.txt'), '1\n2\n3\n');
    const input = JSON.stringify({
      tool_name: tool,
      tool_input: { file_path: file, offset: 1, limit: 2 },
      session_id: session,
      cwd: root,
    });
    const result = spawnSync(process.execPath, [INJECTOR], {
      input,
      env: { ...process.env, DISABLE_OMC: '', HOME: root, OMC_HOME: join(root, 'omc'), ...env },
      encoding: 'utf8',
    });
    return JSON.parse(result.stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
  };
  const context = (output: ReturnType<typeof run>) => output.hookSpecificOutput?.additionalContext ?? '';

  it.skipIf(!existsSync(DIST_DIRECTORY_HOOK))('puts the tag line first, and the directory context follows it', () => {
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'a.txt'), '1\n2\n3\n');
    writeFileSync(join(root, 'sub', 'README.md'), 'Directory note for the reader.\n');
    const text = context(run({ OMC_HASHLINE: '1' }, 'Read', 'sub/a.txt'));
    const tag = `[sub/a.txt#${snapshotTag('1\n2\n3\n')}]`;
    expect(text.startsWith(`${tag}\n\n`), text).toBe(true);
    expect(text.slice(tag.length)).toContain('Directory note for the reader.');
  });

  it.skipIf(!existsSync(DIST_RULES_HOOK) || !existsSync(DIST_DIRECTORY_HOOK))(
    'orders the tag line, then the rule, then the directory note',
    () => {
      mkdirSync(join(root, '.git'));
      mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
      writeFileSync(join(root, '.claude', 'rules', 'style.md'), '---\nalwaysApply: true\n---\nUse this rule.');
      mkdirSync(join(root, 'sub'));
      writeFileSync(join(root, 'sub', 'a.txt'), '1\n2\n3\n');
      writeFileSync(join(root, 'sub', 'README.md'), 'Directory note for the reader.\n');
      const text = context(run({ OMC_HASHLINE: '1' }, 'Read', 'sub/a.txt'));
      const tagAt = text.indexOf(`[sub/a.txt#${snapshotTag('1\n2\n3\n')}]`);
      const ruleAt = text.indexOf('Use this rule.');
      const noteAt = text.indexOf('Directory note for the reader.');
      expect(tagAt, text).toBe(0);
      expect(ruleAt, text).toBeGreaterThan(tagAt);
      expect(noteAt, text).toBeGreaterThan(ruleAt);
    },
  );

  it.skipIf(!existsSync(DIST_RULES_HOOK) || !existsSync(DIST_DIRECTORY_HOOK))(
    'keeps a tag line and a rule near the limit within 9000 characters, and names the README it leaves out',
    () => {
      mkdirSync(join(root, '.git'));
      mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
      writeFileSync(join(root, '.claude', 'rules', 'style.md'), `---\nalwaysApply: true\n---\n${'R'.repeat(4000)}`);
      mkdirSync(join(root, 'sub'));
      writeFileSync(join(root, 'sub', 'a.txt'), '1\n2\n3\n');
      writeFileSync(join(root, 'sub', 'README.md'), `${'D'.repeat(8000)}\n`);
      const text = context(run({ OMC_HASHLINE: '1' }, 'Read', 'sub/a.txt'));
      expect(text.length, 'the whole context').toBeLessThanOrEqual(CONTEXT_LIMIT_CHARS);
      expect(text.startsWith(`[sub/a.txt#${snapshotTag('1\n2\n3\n')}]`), text.slice(0, 80)).toBe(true);
      expect(text, 'the rule is injected whole').toContain('R'.repeat(4000));
      expect(text.includes('D'.repeat(8000)) || NOT_INJECTED.test(text), 'the note is injected or named as left out').toBe(true);
    },
  );

  it.skipIf(!existsSync(DIST_DIRECTORY_HOOK))(
    'keeps the whole context within the 9000-character limit around the size where the note stops fitting beside the tag line',
    () => {
      mkdirSync(join(root, 'sub'));
      writeFileSync(join(root, 'sub', 'a.txt'), '1\n2\n3\n');
      const tag = `[sub/a.txt#${snapshotTag('1\n2\n3\n')}]`;
      const outcomes = new Set<string>();
      // The note is injected whole while its block fits beside the tag line. The sizes straddle that edge for the temp
      // paths of this test. Each size has its own session, so an injected note is not deduplicated away in a later step.
      for (let size = 8900; size <= 8960; size += 2) {
        writeFileSync(join(root, 'sub', 'README.md'), `${'n'.repeat(size)}\n`);
        const text = context(run({ OMC_HASHLINE: '1' }, 'Read', 'sub/a.txt', `s-${size}`));
        expect(text.length, `note of ${size} characters`).toBeLessThanOrEqual(CONTEXT_LIMIT_CHARS);
        expect(text.startsWith(tag), `note of ${size} characters`).toBe(true);
        const injected = text.includes('n'.repeat(size));
        expect(injected || NOT_INJECTED.test(text), `note of ${size} characters is injected or named as left out`).toBe(true);
        outcomes.add(injected ? 'injected' : 'left out');
      }
      expect(outcomes, 'the sizes cross the edge').toEqual(new Set(['injected', 'left out']));
    },
    120000,
  );

  it('adds no tag line without the switch, for a Write or an Edit, or for a file that cannot be tagged', () => {
    expect(context(run({ OMC_HASHLINE: undefined }))).not.toContain('#');
    expect(context(run({ OMC_HASHLINE: '1' }, 'Write'))).not.toContain('[a.txt#');
    expect(context(run({ OMC_HASHLINE: '1' }, 'Edit'))).not.toContain('[a.txt#');
    expect(context(run({ OMC_HASHLINE: '1' }, 'Read', 'missing.txt'))).not.toContain('#');
    mkdirSync(join(root, 'dir.txt'));
    expect(context(run({ OMC_HASHLINE: '1' }, 'Read', 'dir.txt'))).not.toContain('[dir.txt#');
  });

  it.skipIf(process.platform === 'win32')('gives no tag line for a named pipe', () => {
    spawnSync('mkfifo', [join(root, 'pipe.txt')]);
    expect(context(run({ OMC_HASHLINE: '1' }, 'Read', 'pipe.txt'))).not.toContain('[pipe.txt#');
  });
});
