/**
 * The Bash write-target scanner (scripts/lib/bash-write-targets.mjs): every path a Bash command writes, in command order, with
 * the kinds and depths the /dev guard reads. The TDD guard uses the list with anyPathJudge (every path counts).
 */
import { describe, it, expect } from 'vitest';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const { tokenizeBash } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'shell-parse.mjs')).href);
const { bashWriteTargets, anyPathJudge } = await import(pathToFileURL(join(ROOT, 'scripts', 'lib', 'bash-write-targets.mjs')).href);

const CWD = '/ws';

/** The paths of the write targets of a command, in order; unreadable texts show as "unread". */
function targetsOf(command: string, cwd: string | null = CWD): string[] {
  return bashWriteTargets(tokenizeBash(command), { cwd: cwd ?? undefined, judge: anyPathJudge }).map((f: { path?: string; unread?: boolean }) => (f.unread ? 'unread' : f.path));
}

describe('bashWriteTargets: write targets by command kind', () => {
  it.each([
    ['a redirect', 'echo x > src/a.ts', ['/ws/src/a.ts']],
    ['an append redirect', 'echo x >> src/a.ts', ['/ws/src/a.ts']],
    ['tee', 'echo x | tee src/a.ts', ['/ws/src/a.ts']],
    ['sed -i', 'sed -i s/a/b/ src/a.ts', ['/ws/src/a.ts']],
    ['cp to a file', 'cp new.ts src/a.ts', ['/ws/src/a.ts']],
    ['dd of=', 'dd if=x of=src/a.ts', ['/ws/src/a.ts']],
    ['a nested bash -c', 'bash -c "echo x > src/a.ts"', ['/ws/src/a.ts']],
    ['a bash -c after a cluster with o (-euo pipefail)', 'bash -euo pipefail -c \'rm -f /dev/null\'', ['/dev/null']],
    ['a bash -c after a cluster with o (-eo pipefail)', 'bash -eo pipefail -c "echo x > plik"', ['/ws/plik']],
    ['a bash -c after a cluster with o and c (-eoc pipefail)', "bash -eoc pipefail 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after +o', "bash +o pipefail -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after -o', "bash -o pipefail -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after a cluster ending in a letter after o (-euox pipefail)', "bash -euox pipefail -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after a cluster that starts with o and has c (-oc pipefail)', "bash -oc pipefail 'echo x > a.ts'", ['/ws/a.ts']],
    ['a zsh -c after a glued option value (-oerrexit)', 'zsh -oerrexit -c "echo x > a.ts"', ['/ws/a.ts']],
    ['a bash -c after a glued option value (-Ocheckwinsize)', "bash -Ocheckwinsize -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after a single-dash long option (-login)', "bash -login -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after a single-dash long option (-norc)', "bash -norc -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a zsh -c after a glued option name (-onomatch)', "zsh -c -onomatch 'echo x > a.ts'", ['/ws/a.ts']],
    ['a zsh -c before a glued option name (-onomatch)', "zsh -onomatch -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after -rcfile (its value is the next word)', "bash -rcfile /dev/null -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after -init-file (its value is the next word)', "bash -init-file /dev/null -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['a bash -c after a short option and -posix (a cluster, not a long option)', "bash -e -posix pipefail -c 'echo x > a.ts'", ['/ws/a.ts']],
    ['eval', 'eval "echo x > src/a.ts"', ['/ws/src/a.ts']],
    ['find -exec', 'find src -name a.ts -exec sed -i s/a/b/ {} \\;', ['/ws/src']],
    ['find -delete', 'find src -name a.ts -delete', ['/ws/src']],
    ['rm', 'rm src/a.ts', ['/ws/src/a.ts']],
    ['xargs fed by echo (the path reaches the command)', 'echo src/a.ts | xargs sed -i s/a/b/', ['/ws/src/a.ts']],
  ])('%s is a write target', (_label, command, expected) => {
    expect(targetsOf(command)).toEqual(expected);
  });

  it.each([
    ['chmod (mode only)', 'chmod +x src/run.py'],
    ['chown (owner only)', 'chown user src/a.ts'],
    ['touch (timestamps only)', 'touch src/a.ts'],
    ['setfacl (ACL only)', 'setfacl -m u:user:r src/a.ts'],
  ])('%s is no write target of the TDD judge (only content changes count)', (_label, command) => {
    expect(targetsOf(command)).toEqual([]);
  });

  it.each([
    ['a copy into a directory (the directory, not the file)', 'cp /tmp/new.ts src/', ['/ws/src']],
    ['a tar member (the directory it extracts into)', 'tar xf a.tar -C src a.ts', ['/ws/src']],
  ])('%s is reported as the directory', (_label, command, expected) => {
    expect(targetsOf(command)).toEqual(expected);
  });

  it.each([
    ['sed -i after then', 'if true; then sed -i s/a/b/ src/a.ts; fi', ['/ws/src/a.ts']],
    ['cp after else', 'if false; then echo; else cp new.ts src/a.ts; fi', ['/ws/src/a.ts']],
  ])('a keyword before the command is skipped: %s', (_label, command, expected) => {
    expect(targetsOf(command)).toEqual(expected);
  });

  it('every target of a command list, in order', () => {
    expect(targetsOf('echo a > x.ts && cp y.ts z.ts; ls > out.txt')).toEqual(['/ws/x.ts', '/ws/z.ts', '/ws/out.txt']);
  });

  it('a read is no target', () => {
    expect(targetsOf('cat src/a.ts')).toEqual([]);
    expect(targetsOf('ls > /dev/null')).toEqual(['/dev/null']);
  });

  it('a single-dash long option takes no value and marks no -c: bash -norc reads its operand as a script', () => {
    expect(targetsOf("bash -norc 'echo x > a.ts'")).toEqual([]);
  });

  it('python -c is no target: the scanner reads no interpreter code', () => {
    expect(targetsOf("python3 -c \"open('src/a.ts','w')\"")).toEqual([]);
  });

  it('a cd before the write resolves the path against the new directory', () => {
    expect(targetsOf('cd sub && echo x > a.ts')).toEqual(['/ws/sub/a.ts']);
  });

  it('a relative path after a cd that cannot be followed is not a target', () => {
    expect(targetsOf('cd "$DIR" && echo x > a.ts')).toEqual([]);
  });

  it('a relative path with no working directory is not a target', () => {
    expect(targetsOf('echo x > a.ts', null)).toEqual([]);
  });

  it('a drive-letter working directory gives Windows paths, also after cd, and a drive-letter target is kept', () => {
    expect(targetsOf('echo x > src/a.ts', 'C:\\proj')).toEqual(['C:\\proj\\src\\a.ts']);
    expect(targetsOf('echo x > C:/proj/a.ts', CWD)).toEqual(['C:\\proj\\a.ts']);
    expect(targetsOf('cd C:/proj && echo x > a.ts', CWD)).toEqual(['C:\\proj\\a.ts']);
    expect(targetsOf("echo x > 'C:\\proj\\a.ts'", CWD)).toEqual(['C:\\proj\\a.ts']);
  });

  it('an unzip member lands under a drive-letter working directory, as under a POSIX one', () => {
    expect(targetsOf('unzip a.zip api.pb.go', 'C:\\proj')).toEqual(['C:\\proj', 'C:\\proj\\api.pb.go']);
    expect(targetsOf('unzip a.zip api.pb.go', CWD)).toEqual(['/ws', '/ws/api.pb.go']);
  });

  it('a text nested deeper than the limit is unread', () => {
    const deep = 'echo x > a.ts';
    let text = deep;
    for (let i = 0; i < 8; i += 1) text = `bash -c '${text.replace(/'/g, "'\\''")}'`;
    expect(targetsOf(text)).toEqual(['unread']);
  });

  it('a text the tokenizer cannot read to its end is unread', () => {
    expect(targetsOf('echo $(( 1 + ')).toEqual(['unread']);
  });
});

describe('bashWriteTargets: first finding only', () => {
  it('first: true stops at the first target', () => {
    const found = bashWriteTargets(tokenizeBash('echo x > a.ts; echo y > b.ts'), { cwd: CWD, judge: anyPathJudge, first: true });
    expect(found.map((f: { path: string }) => f.path)).toEqual(['/ws/a.ts']);
  });
});
