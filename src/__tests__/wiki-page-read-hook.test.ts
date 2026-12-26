import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT_PATH = join(resolve(join(__dirname, '..', '..')), 'scripts', 'post-tool-rules-injector.mjs');

function runHook(pluginRoot: string, input: Record<string, unknown>) {
  const raw = execFileSync(process.execPath, [SCRIPT_PATH], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      CLAUDE_CONFIG_DIR: join(tmpdir(), 'omc-wiki-page-read-hook-no-global-rules'),
      NODE_ENV: 'test',
    },
    timeout: 15000,
  }).trim();
  return JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } };
}

describe('post-tool-rules-injector: Check lines on a plain Read of a wiki page', () => {
  it('forwards a wiki page file to the wiki module with the root of its cwd, and nothing else', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-wiki-page-read-hook-'));
    try {
      const dist = join(root, 'dist');
      mkdirSync(join(dist, 'hooks', 'wiki'), { recursive: true });
      mkdirSync(join(dist, 'tools'), { recursive: true });
      const marker = join(root, 'called.txt');
      writeFileSync(join(dist, 'tools', 'wiki-root.js'), `
        export function resolveWikiRoot(cwd) { return { ok: true, root: cwd }; }`);
      writeFileSync(join(dist, 'hooks', 'wiki', 'wiki-evidence.js'), `
        import { appendFileSync } from 'node:fs';
        export function staleLinesForPageFile(root, file) {
          appendFileSync(${JSON.stringify(marker)}, root + '\\t' + file + '\\n');
          return ['docs/a.md changed since this note was written; check the note against it'];
        }`);

      const page = join(root, '.omc', 'wiki', 'two-files.md');
      const statePage = join(root, 'state', 'project', 'wiki', 'state.md');
      const onPage = runHook(root, { cwd: root, tool_name: 'Read', tool_input: { file_path: page } });
      expect(onPage.hookSpecificOutput?.additionalContext).toContain(
        '**Check:** docs/a.md changed since this note was written; check the note against it',
      );
      runHook(root, { cwd: root, tool_name: 'Read', tool_input: { file_path: statePage } });

      const onOther = runHook(root, { cwd: root, tool_name: 'Read', tool_input: { file_path: join(root, 'docs', 'a.md') } });
      expect(onOther.hookSpecificOutput?.additionalContext ?? '').not.toContain('**Check:**');

      expect(readFileSync(marker, 'utf-8').trim().split('\n')).toEqual([`${root}\t${page}`, `${root}\t${statePage}`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
