/**
 * Library of the session guard (scripts/lib/session-guard.mjs): the state file, the freeze verdict and the careful label.
 * The hook and the CLI are tested through their own runs in src/__tests__/session-guard.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { WRITE_PATH_FIELDS, WRITE_TOOLS } from '../../scripts/lib/kernel-path.mjs';
import {
  carefulLabel,
  freezeVerdict,
  guardStatePaths,
  readGuardState,
  removeGuardState,
  writeGuardState,
} from '../../scripts/lib/session-guard.mjs';

const UNREADABLE = 'a command the guard cannot read';

let root = '';
let base = '';
let stateDir = '';
let savedProjectDir: string | undefined;

beforeEach(() => {
  // freezeVerdict resolves the project root from CLAUDE_PROJECT_DIR before the cwd, so a value inherited from the shell would change the expected root.
  savedProjectDir = process.env.CLAUDE_PROJECT_DIR;
  delete process.env.CLAUDE_PROJECT_DIR;
  root = mkdtempSync(join(tmpdir(), 'session-guard-lib-'));
  base = realpathSync(root);
  stateDir = join(base, 'state');
  mkdirSync(join(base, 'src'));
  mkdirSync(join(base, 'other'));
});

afterEach(() => {
  if (savedProjectDir === undefined) delete process.env.CLAUDE_PROJECT_DIR;
  else process.env.CLAUDE_PROJECT_DIR = savedProjectDir;
  rmSync(root, { recursive: true, force: true });
});

describe('guardStatePaths', () => {
  it('resolves the file through the canonical session-state resolver under a cwd-independent root', async () => {
    const paths = await guardStatePaths(stateDir, 'ses_A-1');
    expect(paths).toMatchObject({
      writePath: join(stateDir, 'state', 'sessions', 'ses_A-1', 'guard-state.json'),
      sessionScopedPath: join(stateDir, 'state', 'sessions', 'ses_A-1', 'guard-state.json'),
      legacyPath: join(stateDir, 'state', 'guard-state.json'),
    });
  });

  it('hashes a session id that fails the shared resolver validation', async () => {
    const hash = createHash('sha256').update('../x').digest('hex');
    const paths = await guardStatePaths(stateDir, '../x');
    expect(paths.writePath).toBe(join(stateDir, 'state', 'sessions', hash, 'guard-state.json'));
  });

  it('uses the same extended options with or without CLAUDE_PLUGIN_ROOT', async () => {
    const previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    const previousStateDir = process.env.OMC_STATE_DIR;
    try {
      process.env.OMC_STATE_DIR = stateDir;
      delete process.env.CLAUDE_PLUGIN_ROOT;
      const fallback = [await guardStatePaths(stateDir, 'ses_A-1'), await guardStatePaths(stateDir, '../x')];
      process.env.CLAUDE_PLUGIN_ROOT = process.cwd();
      const plugin = [await guardStatePaths(stateDir, 'ses_A-1'), await guardStatePaths(stateDir, '../x')];
      expect(plugin).toEqual(fallback);
    } finally {
      if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
    }
  });
});

describe('guard state file', () => {
  it('reads back what was written and returns null after removal', async () => {
    await writeGuardState(stateDir, 'ses-1', { careful: true, freeze: join(base, 'src'), since: '2026-12-18T00:00:00.000Z' });
    expect(await readGuardState(stateDir, 'ses-1')).toEqual({
      careful: true,
      freeze: join(base, 'src'),
      since: '2026-12-18T00:00:00.000Z',
    });
    await removeGuardState(stateDir, 'ses-1');
    expect(await readGuardState(stateDir, 'ses-1')).toBeNull();
  });

  it('returns null for a missing or corrupt file', async () => {
    expect(await readGuardState(stateDir, 'ses-missing')).toBeNull();
    const { writePath } = await guardStatePaths(stateDir, 'ses-bad');
    mkdirSync(dirname(writePath), { recursive: true });
    writeFileSync(writePath, '{not json');
    expect(await readGuardState(stateDir, 'ses-bad')).toBeNull();
  });
});

describe('freezeVerdict', () => {
  const guard = () => ({ careful: false, freeze: join(base, 'src'), since: 'now' });

  it('denies a Write outside the frozen directory and names it', () => {
    const verdict = freezeVerdict('Write', { file_path: join(base, 'README.md') }, base, guard());
    expect(verdict).toEqual({ path: join(base, 'README.md'), frozen: join(base, 'src') });
  });

  it('passes a Write inside the frozen directory, relative paths included', () => {
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'a.ts') }, base, guard())).toBeNull();
    expect(freezeVerdict('Edit', { file_path: 'src/a.ts' }, base, guard())).toBeNull();
  });

  it('denies a path that leaves the frozen directory with ".."', () => {
    expect(freezeVerdict('Edit', { file_path: 'src/../README.md' }, base, guard())).not.toBeNull();
  });

  it('denies a write through a link that leaves the frozen directory', () => {
    symlinkSync(join(base, 'other'), join(base, 'src', 'out'));
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'out', 'x') }, base, guard())).not.toBeNull();
  });

  it('denies conflict_resolve outside the frozen directory, a relative path resolved against cwd', () => {
    const block = { block: 1, hash: 'h', take: 'ours' };
    expect(freezeVerdict('mcp__t__conflict_resolve', { ...block, path: join(base, 'README.md') }, base, guard())).toEqual({
      path: join(base, 'README.md'),
      frozen: join(base, 'src'),
    });
    expect(freezeVerdict('conflict_resolve', { ...block, path: 'README.md' }, base, guard())).toEqual({
      path: 'README.md',
      frozen: join(base, 'src'),
    });
    expect(freezeVerdict('mcp__t__conflict_resolve', { ...block, path: 'src/../README.md' }, base, guard())).not.toBeNull();
  });

  it('passes conflict_resolve inside the frozen directory, relative paths included', () => {
    const block = { block: 1, hash: 'h', take: 'ours' };
    expect(freezeVerdict('mcp__t__conflict_resolve', { ...block, path: join(base, 'src', 'a.ts') }, base, guard())).toBeNull();
    expect(freezeVerdict('mcp__t__conflict_resolve', { ...block, path: 'src/a.ts' }, base, guard())).toBeNull();
  });

  it('does not judge conflict_list, which only reads', () => {
    expect(freezeVerdict('mcp__t__conflict_list', { path: join(base, 'README.md') }, base, guard())).toBeNull();
  });

  it('judges only the write tools, calls without a path, and guards without a freeze', () => {
    expect(freezeVerdict('Bash', { command: 'rm -rf x' }, base, guard())).toBeNull();
    expect(freezeVerdict('Write', { content: 'x' }, base, guard())).toBeNull();
    expect(freezeVerdict('Write', { file_path: join(base, 'README.md') }, base, { careful: true, freeze: null })).toBeNull();
  });

  const pairs = [...WRITE_TOOLS].flatMap((tool) => WRITE_PATH_FIELDS.map((field) => [tool, field] as const));

  it.each(pairs)('denies %s with %s outside the frozen directory', (tool, field) => {
    expect(freezeVerdict(tool, { [field]: join(base, 'README.md') }, base, guard())).toEqual({
      path: join(base, 'README.md'),
      frozen: join(base, 'src'),
    });
  });

  it.each(pairs)('passes %s with %s inside the frozen directory', (tool, field) => {
    expect(freezeVerdict(tool, { [field]: join(base, 'src', 'a.ts') }, base, guard())).toBeNull();
  });

  it('denies a sibling directory whose name starts with the frozen name', () => {
    expect(freezeVerdict('Write', { file_path: join(base, 'src2', 'x.ts') }, base, guard())).not.toBeNull();
    expect(freezeVerdict('Write', { file_path: join(base, 'src-evil', 'x.ts') }, base, guard())).not.toBeNull();
  });

  it('denies a path through a dangling link (fail closed)', () => {
    symlinkSync(join(base, 'missing'), join(base, 'src', 'dangling'));
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'dangling', 'x') }, base, guard())).not.toBeNull();
  });

  it('denies a path that uses a regular file as a directory (fail closed)', () => {
    writeFileSync(join(base, 'src', 'file.txt'), 'x');
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'file.txt', 'x') }, base, guard())).not.toBeNull();
  });

  it('judges every target of the patch and text tools by their MCP names, and refuses apply_patch_undo', () => {
    const patch = 'mcp__plugin_oh-my-claudecode_t__apply_patch';
    const headers = (...lines: string[]) => ({ input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') });
    expect(freezeVerdict(patch, headers('*** Update File: src/a.ts', '@@', '-a', '+b', '*** Update File: README.md', '@@', '-a', '+b'), base, guard())).toEqual({
      path: 'README.md',
      frozen: join(base, 'src'),
    });
    expect(freezeVerdict(patch, headers('*** Update File: src/a.ts', '@@', '-a', '+b', '*** Move to: README.md'), base, guard())).not.toBeNull();
    expect(freezeVerdict(patch, headers('*** Update File: src/a.ts', '@@', '-a', '+b'), base, guard())).toBeNull();
    expect(freezeVerdict('mcp__plugin_oh-my-claudecode_t__text_edit', { path: 'README.md', old_string: 'a', new_string: 'b' }, base, guard())).not.toBeNull();
    expect(freezeVerdict('mcp__plugin_oh-my-claudecode_t__text_edit', { path: 'src/a.ts', old_string: 'a', new_string: 'b' }, base, guard())).toBeNull();
    expect(freezeVerdict('mcp__plugin_oh-my-claudecode_t__apply_patch_undo', { id: '00000000-0000-4000-8000-000000000000' }, base, guard())).toEqual({
      path: 'apply_patch_undo',
      frozen: join(base, 'src'),
    });
    expect(freezeVerdict('mcp__plugin_oh-my-claudecode_t__apply_patch_undo', { id: 'x' }, base, { careful: true, freeze: null })).toBeNull();
  });

  it('judges a patch path as the writer resolves it, before a link is followed', () => {
    mkdirSync(join(base, 'src', 'sub'));
    symlinkSync(join(base, 'src', 'sub'), join(base, 'other', 'link'));
    const patch = { input: '*** Begin Patch\n*** Update File: other/link/../f.ts\n@@\n-a\n+b\n*** End Patch' };
    expect(freezeVerdict('mcp__plugin_oh-my-claudecode_t__apply_patch', patch, base, guard())).toEqual({
      path: 'other/link/../f.ts',
      frozen: join(base, 'src'),
    });
  });

  it('judges every file an edit_file call names: hashline headers and find sections', () => {
    const tool = 'mcp__plugin_oh-my-claudecode_t__edit_file';
    const edit = (text: string) => ({ input: text });
    expect(freezeVerdict(tool, edit('[src/a.ts#AB]\n[README.md#CD]'), base, guard())).toEqual({
      path: 'README.md',
      frozen: join(base, 'src'),
    });
    expect(freezeVerdict('edit_file', edit('@@:open README.md'), base, guard())).not.toBeNull();
    expect(freezeVerdict(tool, edit('[src/a.ts#AB]'), base, guard())).toBeNull();
    expect(freezeVerdict('edit_file', edit('@@:open src/a.ts'), base, guard())).toBeNull();
  });

  it('judges an edit_file target by the path the writer takes: `..` before a link is followed', () => {
    mkdirSync(join(base, 'src', 'inner'));
    symlinkSync(join(base, 'src', 'inner'), join(base, 'alias'));
    expect(freezeVerdict('edit_file', { input: '[alias/../x.ts#AB]' }, base, guard())).toEqual({
      path: 'alias/../x.ts',
      frozen: join(base, 'src'),
    });
    expect(freezeVerdict('edit_file', { input: '[alias/x.ts#AB]' }, base, guard())).toBeNull();
  });

  it('judges the MV destination of an edit_file call the same way', () => {
    mkdirSync(join(base, 'src', 'inner'));
    symlinkSync(join(base, 'src', 'inner'), join(base, 'alias'));
    const tool = 'mcp__plugin_oh-my-claudecode_t__edit_file';
    expect(freezeVerdict(tool, { input: '[src/a.ts#AB]\nMV alias/../b.ts' }, base, guard())).toEqual({
      path: 'alias/../b.ts',
      frozen: join(base, 'src'),
    });
    expect(freezeVerdict(tool, { input: '[src/a.ts#AB]\nMV src/b.ts' }, base, guard())).toBeNull();
  });

  it('judges every path field of a call, not only the first', () => {
    expect(freezeVerdict('Write', { file_path: join(base, 'src', 'a.ts'), path: join(base, 'README.md') }, base, guard())).toEqual({
      path: join(base, 'README.md'),
      frozen: join(base, 'src'),
    });
  });
});

describe('patch root of the freeze in the hook (pre-tool-enforcer.mjs, OMC_SESSION_GUARD=1)', () => {
  const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
  const SID = 'ses_patch_root';

  it('judges a patch path against the project root (CLAUDE_PROJECT_DIR), not against the cwd of the call', async () => {
    const omcRoot = join(base, 'omc');
    await writeGuardState(omcRoot, SID, { careful: false, freeze: join(base, 'src'), since: 'now' });
    mkdirSync(join(base, 'sub'));
    const hook = (input: string) => {
      const run = spawnSync(process.execPath, ['scripts/run.cjs', 'scripts/pre-tool-enforcer.mjs'], {
        cwd: REPO,
        encoding: 'utf8',
        input: JSON.stringify({ session_id: SID, cwd: join(base, 'sub'), tool_name: 'mcp__plugin_oh-my-claudecode_t__apply_patch', tool_input: { input } }),
        env: { PATH: process.env.PATH ?? '', HOME: base, OMC_JEV_LOG_DIR: base, OMC_JEV_QUIET: '1', OMC_SESSION_GUARD: '1', OMC_STATE_DIR: omcRoot, CLAUDE_PROJECT_DIR: base },
        timeout: 30000,
      });
      const output = JSON.parse(run.stdout.trim()) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
      return { denied: output.hookSpecificOutput?.permissionDecision === 'deny', reason: output.hookSpecificOutput?.permissionDecisionReason ?? '' };
    };
    const inside = hook('*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Move to: src/b.ts\n*** End Patch');
    expect(inside.denied, inside.reason).toBe(false);
    const outside = hook('*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Move to: README.md\n*** End Patch');
    expect(outside.denied, 'a move out of the frozen directory is refused').toBe(true);
    expect(outside.reason).toContain('Writes are frozen');
  });
});

describe('edit_file target in the hook (pre-tool-enforcer.mjs, OMC_SESSION_GUARD=1)', () => {
  const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
  const SID = 'ses_edit_root';

  function runHook(input: string, extraEnv: Record<string, string>) {
    const run = spawnSync(process.execPath, ['scripts/run.cjs', 'scripts/pre-tool-enforcer.mjs'], {
      cwd: REPO,
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: SID,
        cwd: join(base, 'src'),
        tool_name: 'mcp__plugin_oh-my-claudecode_t__edit_file',
        tool_input: { input },
      }),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: base,
        OMC_JEV_LOG_DIR: base,
        OMC_JEV_QUIET: '1',
        OMC_SESSION_GUARD: '1',
        OMC_STATE_DIR: join(base, 'omc'),
        CLAUDE_PROJECT_DIR: base,
        ...extraEnv,
      },
      timeout: 30000,
    });
    const output = JSON.parse(run.stdout.trim()) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    return { denied: output.hookSpecificOutput?.permissionDecision === 'deny', reason: output.hookSpecificOutput?.permissionDecisionReason ?? '' };
  }

  it('judges an edit_file target against the project root, not the cwd of the call', async () => {
    await writeGuardState(join(base, 'omc'), SID, { careful: false, freeze: join(base, 'src'), since: 'now' });
    // The writer resolves [a.ts] against the project root: base/a.ts is outside the frozen src, whatever the cwd is.
    const outside = runHook('[a.ts#AB]', {});
    expect(outside.denied, 'a target outside the freeze is refused').toBe(true);
    expect(outside.reason).toContain('Writes are frozen');
    const inside = runHook('[src/a.ts#AB]', {});
    expect(inside.denied, inside.reason).toBe(false);
  });

  it('reads an edit_file target for the generated-file guard where the writer writes it', async () => {
    await writeGuardState(join(base, 'omc'), SID, { careful: false, freeze: base, since: 'now' });
    writeFileSync(join(base, 'gen.ts'), '// DO NOT EDIT: written by gen.sh\nexport const value = 1;\n');
    const run = runHook('[gen.ts#AB]', { OMC_GENERATED_FILE_GUARD: '1' });
    expect(run.denied, run.reason).toBe(true);
    expect(run.reason).toContain('GENERATED FILE GUARD');
  });
});

describe('carefulLabel', () => {
  it.each([
    'rm -rf build',
    'rm -r dir',
    'rm --recursive dir',
    'sudo rm -rf x',
    'env FOO=1 rm -r x',
    'echo ok && rm -rf x',
    'echo $(rm -rf x)',
    'bash -c "rm -rf x"',
    "bash -rcfile rc.sh -c 'rm -rf x'",
    "bash -init-file rc.sh -c 'rm -rf x'",
    'git push --force origin main',
    'git push -f origin main',
    'git push --force-with-lease origin main',
    'git -C repo push --force',
    'git reset --hard',
    'git clean -fd',
    'psql -c "DROP TABLE users"',
    'mysql -e "DELETE FROM users"',
    'sqlite3 db.sqlite "TRUNCATE t"',
    'psql mydb <<EOF\nDROP TABLE x;\nEOF\n',
    'for d in a b; do rm -rf "$d"; done',
    'if [ -d x ]; then rm -rf x; fi',
    '{ rm -rf x; }',
    '! git push -f origin main',
    'while read f; do rm -rf "$f"; done < list.txt',
    'timeout 5 rm -rf x',
    'sudo -u root rm -rf x',
    'xargs rm -r',
    'sh -lc "rm -rf x"',
    'echo `rm -rf x`',
    'git push -uf origin main',
    'git push -fu origin main',
    'psql -c "DELETE FROM users; SELECT 1 WHERE true"',
    'sqlite3 db "DELETE FROM users" "SELECT 1 WHERE 1"',
    'psql -c "SELECT 1; DELETE FROM users"',
    'sqlite3 db "DELETE FROM users -- WHERE omitted"',
    'sqlite3 db "DELETE FROM users /* WHERE id = 1 */"',
    'mysql -e "DELETE FROM users # WHERE omitted"',
    'mysql -e "DELETE LOW_PRIORITY FROM users"',
    'mysql -e "DELETE LOW_PRIORITY QUICK IGNORE FROM users"',
    'mysql -e "DELETE IGNORE FROM users"',
    'mysql -e "DELETE /**/ FROM users"',
    'sqlite3 db "DELETE FROM [where]"',
    '>/dev/null rm -rf build',
    'rm >/dev/null -rf build',
    'git >/dev/null push --force origin main',
    'git push --force >/dev/null origin main',
    'echo `sqlite3 db <<EOF\nDROP TABLE x;\nEOF\n`',
    'sudo -iu root rm -rf build',
    'sudo -s -u root rm -rf build',
    "bash -c -e 'rm -rf build'",
    "bash -c -- 'rm -rf build'",
    "env -S 'rm\\_-rf\\_build'",
    "env -S $'\\u0072m -rf build'",
    "env -S 'bash -c' 'rm -rf build'",
    "printf 'rm -rf build\\n' | xargs -I{} bash -c '{}'",
    'xargs rm',
    'xargs -I{} rm {}',
    'xargs -I{} git {}',
    "printf 'DROP TABLE users\\n' | xargs sqlite3 db",
    'flags=-rf; rm "$flags" build',
    'flags=-c; bash "$flags" "rm -rf build"',
    'spec="push --force"; git $spec origin main',
    'sql="DROP TABLE users"; sqlite3 db "$sql"',
    "printf 'rm\\n' | xargs -I{} env {} -rf build",
    "sudo -s bash -c 'rm -rf build'",
    '"r\\\nm" -rf build',
    'git reset --ha',
    'git clean --for -d build',
    'git push --forc origin main',
    '{fd}>/dev/null rm -rf build',
    'function clean { rm -rf build; }; clean',
    "sqlite3 test.db <<< 'DROP TABLE users;'",
    'sqlite3 test.db <<< "$sql"',
    String.raw`psql -c "SELECT ARRAY[']']; DROP TABLE users;"`,
    'flags=-rf; env -S rm "$flags" build',
    '/usr/bin/r[m] -rf build',
    'r{m,} -rf build',
    "bash <<< 'rm -rf build'",
    "bash <<'EOF'\nrm -rf build\nEOF\n",
    "bash -s <<< 'rm -rf build'",
    "psql db <<'EOF'\nSELECT $$O'Reilly$$; DROP TABLE users;\nEOF\n",
    "flags=-rf; env -S \"rm '$flags' build\"",
    "flags=-rf; env -S\"rm '$flags' build\"",
    'rm {--recursive,--force} build',
    'rm *.tmp',
    String.raw`mysql -e "/*! DROP TABLE users */"`,
    String.raw`mariadb -e "/*!80000 DELETE FROM users */"`,
    'coproc worker { rm -rf build; }; wait',
    'opt=unset; env --"$opt" FOO rm -rf build',
    'env -S rm {--recursive,--force} build',
    String.raw`mysql -e "SELECT 1--1; DROP TABLE users;"`,
    'rm.exe -rf build',
    "bash.exe -c 'rm -rf build'",
    "V='x rm -rf build'; env FOO=$V",
    String.raw`env -S 'bash -c "rm\t-rf\tbuild"'`,
    "psql db <<'EOF'\nDO $$BEGIN DROP TABLE users; END;$$;\nEOF\n",
    "psql db <<'EOF'\nDO $$BEGIN EXECUTE 'SELECT 1'; END;$$;\nEOF\n",
    "V='NAME rm -rf build'; env -u $V",
    "env -S 'bash -c # ignored\ntrue' 'rm -rf build'",
    String.raw`env -S "bash -c 'r\\m -rf build'"`,
    "V='core.pager=cat reset --hard'; git -c $V",
    "V='posix -c'; bash -o $V 'rm -rf build'",
    "V='ignored -c'; bash --rcfile $V 'rm -rf build'",
    "V='1 rm -rf build'; timeout $V",
    'rm {--rec"ursive",--force} build',
    "env -S 'bash\f-c' 'rm -rf build'",
    "env -S 'bash\v-c' 'rm -rf build'",
    "sqlite3 test.db 'DELETE FROM whereé;'",
    'env -u || rm -rf build',
    'git --attr-source HEAD reset --hard',
    "sqlite3 test.db <<'EOF'\nSELECT $author(O'Reilly); DROP TABLE users;\nEOF\n",
    "bash -O extglob -c '/usr/bin/@(rm) -rf build'",
    "sqlite3 test.db <<'EOF'\nSELECT $p((); DROP TABLE users; -- )\nEOF\n",
    "psql db <<'EOF'\nSELECT 1 AS foo$$bar; DROP TABLE users;\nEOF\n",
    "printf 'unset\\n' | xargs -I@ env --@ FOO rm -rf build",
    "bash /dev/stdin <<< 'rm -rf build'",
    "bash /dev/fd/0 <<< 'rm -rf build'",
    "bash /dev/fd/3 3<<< 'rm -rf build'",
    "bash /proc/self/fd/3 3<<< 'rm -rf build'",
    "bash /dev/fd/3 3<<'EOF'\nrm -rf build\nEOF\n",
    'bash /dev/fd/3',
    'bash /dev/fd/3 3< script.sh',
    "sqlite3 db <<'EOF'\n.print O'Reilly\nDROP TABLE users;\nEOF\n",
    'V=(NAME rm -rf build); env -u "${V[@]}"',
    'set -- unset; env -u "$@" rm -rf build',
    'flock guard.lock rm -rf build',
    "flock /tmp/lock -c 'rm -rf build'",
    'chrt -f 10 rm -rf build',
    'taskset 0x1 rm -rf build',
    "script out -c 'rm -rf build'",
    "script -q -o 1M /dev/null -c 'rm -rf build'",
    "script -q -m advanced /dev/null -c 'rm -rf build'",
    "script -q /dev/null <<< 'rm -rf build'",
    "V='rm -rf build wrapper'; $V/env true",
    "sqlite3 db <<'EOF'\nSELECT $é(O'Reilly); DROP TABLE users;\nEOF\n",
    "env -S 'sqlite3 db' <<EOF\nDROP TABLE users;\nEOF\n",
    "bash -c 'sqlite3 db' <<EOF\nDROP TABLE users;\nEOF\n",
    "psql db <<EOF\nSELECT 1 # 1; DROP TABLE users;\nEOF\n",
    "sqlite3 test.db <<EOF\nDR\\\nOP TABLE users;\nEOF\n",
    "sql='DROP TABLE users'; sqlite3 test.db <<EOF\n$sql\nEOF\n",
    'rm --rec build',
    String.raw`psql -c "WITH one AS (SELECT 1 WHERE 1) DELETE FROM users"`,
    String.raw`sqlite3 db "WITH one AS (SELECT 1 WHERE 1) DELETE FROM users"`,
    String.raw`sqlite3 db "DELETE FROM users RETURNING (SELECT 1 WHERE 1)"`,
    String.raw`psql -c "SELECT E'can\'t'; DROP TABLE users"`,
    String.raw`mysql -e "SELECT 'can\'t'; DROP TABLE users"`,
    String.raw`psql -c "SELECT 'a\' AS x; DROP TABLE users"`,
    String.raw`mysql -e "SELECT 'a\'; DROP TABLE users"`,
    'cat <<EOF\n$(rm -rf build)\nEOF\n',
    'cat <<EOF\n`rm -rf build`\nEOF\n',
    "sqlite3 db 'DELETE /* /* */ FROM users'",
    "psql -c 'DELETE /* /* */ */ FROM users'",
    '$RM -rf dir',
    "$'\\x72m' -rf dir",
    'bash -c "$CMD"',
    'echo "rm',
  ])('asks before running %j', (command) => {
    expect(carefulLabel(command)).toEqual(expect.any(String));
  });

  it('names the reason of each kind of command', () => {
    expect(carefulLabel('rm -rf build')).toBe('rm -r (recursive delete)');
    expect(carefulLabel('git push -uf origin main')).toBe('git push --force');
    expect(carefulLabel('psql -c "DELETE FROM users; SELECT 1 WHERE true"')).toBe('SQL DROP, TRUNCATE or DELETE without WHERE');
  });

  it('names a command the guard cannot read: a tokenizer error, or an expanded command name', () => {
    expect(carefulLabel('echo "rm')).toBe(UNREADABLE);
    expect(carefulLabel('$RM -rf dir')).toBe(UNREADABLE);
    expect(carefulLabel("$'\\x72m' -rf dir")).toBe(UNREADABLE);
    expect(carefulLabel('bash -c "$CMD"')).toBe(UNREADABLE);
    expect(carefulLabel(`env -S '${'-S '.repeat(2000)}rm -rf build'`)).toBe(UNREADABLE);
    const tags = Array.from({ length: 70 }, (_, index) => `t${index}`);
    const sql = tags.map((tag) => `DO $${tag}$`).join('') + [...tags].reverse().map((tag) => `$${tag}$`).join('');
    expect(carefulLabel(`psql db <<'EOF'\n${sql}\nEOF\n`)).toBe(UNREADABLE);
  });

  it.each([
    'ls -la',
    'echo "rm -rf x"',
    'grep "DROP TABLE" a.sql',
    'rm file.txt',
    'git push origin main',
    'git status',
    'git clean -n',
    'psql -c "SELECT 1"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE id = 1"',
    'sqlite3 db.sqlite "SELECT 1; DELETE FROM t WHERE id = 1"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE id = 1 -- DROP TABLE t"',
    'sqlite3 db.sqlite "SELECT 1 -- DROP TABLE t"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE name = \'DROP TABLE t\'"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE name = \'-- WHERE omitted\' AND id = 1"',
    'sqlite3 db.sqlite "DELETE FROM t WHERE name = \'; DROP TABLE t\'"',
    'sqlite3 db.sqlite "DELETE FROM [t] WHERE [where] = 1"',
    '>/dev/null ls -la',
    'rm >/dev/null file.txt',
    'git >/dev/null status',
    'echo `cat <<EOF\nhello\nEOF\n`',
    "cat <<'EOF'\n$(rm -rf build)\nEOF\n",
    'sudo -iu root echo hi',
    "bash -c -e 'echo hi'",
    "bash -c -- 'echo hi'",
    "env -S 'echo hi'",
    "env -S 'bash -c' 'echo hi'",
    "printf 'rm -rf build\\n' | xargs -I{} bash -c 'echo hi'",
    'xargs echo hi',
    'rm -- "$file"',
    'sudo -s echo hi',
    'git -C "$dir" status',
    'git status "$path"',
    'git reset --soft HEAD~1',
    'git push --follow-tags origin main',
    '{fd}>/dev/null echo hi',
    'function clean { echo hi; }; clean',
    "sqlite3 test.db <<< 'SELECT 1;'",
    String.raw`psql -c "SELECT ARRAY[']']"`,
    'flags=-rf; env -S echo "$flags"',
    "bash script.sh <<< 'rm -rf build'",
    "bash <<< 'echo hi'",
    "psql db <<'EOF'\nSELECT $$O'Reilly$$\nEOF\n",
    'rm -- {--recursive,--force}',
    "rm '*.tmp'",
    String.raw`mysql -e "SELECT 1 /*! */"`,
    'coproc worker { echo hi; }; wait',
    'env -S echo {a,b}',
    String.raw`mysql -e "SELECT 1--1"`,
    String.raw`mysql -e "SELECT 1 -- DROP TABLE users"`,
    'rm.exe -f file',
    'V=x; env FOO="$V" echo hi',
    "psql db <<'EOF'\nDO $$BEGIN RAISE NOTICE 'hi'; END;$$;\nEOF\n",
    'V=NAME; env -u "$V" echo hi',
    'git -c core.pager=cat reset --soft HEAD~1',
    "bash -o pipefail -c 'echo hi'",
    'timeout 1 echo hi',
    'rm "{--recursive,--force}"',
    "sqlite3 test.db 'DELETE FROM whereé WHERE id=1;'",
    'git --attr-source HEAD status',
    "sqlite3 test.db <<'EOF'\nSELECT $author(O'Reilly);\nEOF\n",
    "psql db <<'EOF'\nSELECT 1 AS foo$$bar;\nEOF\n",
    "bash /dev/stdin <<< 'echo hi'",
    "bash /dev/fd/0 <<< 'echo hi'",
    "bash /dev/fd/3 3<<< 'echo hi'",
    "bash /dev/fd/3 3<<'EOF'\necho hi\nEOF\n",
    "script -q /dev/null <<< 'echo hi'",
    "script -q -o 1M /dev/null -c 'echo hi'",
    "sqlite3 db <<'EOF'\nSELECT $é(O'Reilly);\nEOF\n",
    "sqlite3 db <<'EOF'\n.print O'Reilly\nSELECT 1;\nEOF\n",
    "sqlite3 db <<'EOF'\n.print DROP TABLE users;\nSELECT 1;\nEOF\n",
    "env -S 'sqlite3 db' <<EOF\nSELECT 1;\nEOF\n",
    String.raw`psql -c "SELECT 1 # 1"`,
    "sqlite3 test.db <<'EOF'\nDR\\\nOP TABLE users;\nEOF\n",
    "sqlite3 test.db <<'EOF'\n$sql\nEOF\n",
    String.raw`psql -c "WITH one AS (SELECT 1) DELETE FROM users WHERE id = 1"`,
    String.raw`psql -c "DELETE FROM users WHERE id IN (SELECT id FROM other WHERE active)"`,
    String.raw`psql -c "SELECT E'can\'t'"`,
    String.raw`mysql -e "SELECT 'C:\\path'"`,
    "psql -c 'SELECT 1 /* /* */ */'",
    'for f in a b; do echo "$f"; done',
  ])('does not ask before running %j', (command) => {
    expect(carefulLabel(command)).toBeNull();
  });
});
