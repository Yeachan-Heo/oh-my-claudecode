/**
 * The ssh file tools (ssh_read, ssh_write, ssh_edit, ssh_search) with a fake ssh (fixtures/fake-ssh.sh) that runs the
 * remote python3 program locally under a temporary root. Covers the opt-in group, the line endings and the BOM of an
 * edit, the stale check, the root boundary, the size limits, the connection failure, and the .gitignore rule of search.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { buildAllTools, buildListToolsResponse } from '../../mcp/tool-registry.js';
import { buildOptInTools } from '../opt-in-tools.js';
import { REMOTE_COMMAND } from '../ssh/remote.js';
import { sshFileTools } from '../ssh-file-tools.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type FileTool = {
  name: string;
  annotations?: Record<string, boolean>;
  handler: (args: unknown) => Promise<ToolResult>;
};

const FIXTURE = join(import.meta.dirname, 'fixtures', 'fake-ssh.sh');
const FILE_TOOL_NAMES = ['ssh_read', 'ssh_write', 'ssh_edit', 'ssh_search'];
const posix = process.platform !== 'win32';
const MIB = 1024 * 1024;
// A group the test user belongs to besides its own: a file owned by the user can be moved to it, and it is the group an edit must keep.
const supplementaryGroup = posix ? (process.getgroups?.() ?? []).find((gid) => gid !== process.getegid?.()) : undefined;
// Permission checks do not apply to uid 0, so the cases that need a directory the account cannot enter or read are skipped there.
const unprivileged = posix && (process.geteuid?.() ?? 0) !== 0;

let base: string;
let rootDir: string;
let bin: string;
let callsLog: string;
let savedEnv: Record<string, string | undefined>;
let savedCwd: string;

function tool(name: string): FileTool {
  const found = sshFileTools.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no ssh file tool named ${name}`);
  return found as unknown as FileTool;
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function registerHosts(entries: unknown[]): void {
  mkdirSync(process.env.OMC_HOME as string, { recursive: true });
  writeFileSync(join(process.env.OMC_HOME as string, 'ssh-hosts.json'), JSON.stringify(entries));
}

// Runs the remote program through a python3 on the remote PATH that first runs a preamble of Python statements (the remote
// command is `python3 -I -c CODE`). A test uses it to stand in for what the test machine does not have: a file system that
// folds case, or an account other than the owner of a .git directory.
function stubRemotePython(preamble: string): void {
  const real = execFileSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).trim();
  const wrapper = join(bin, 'python3');
  writeFileSync(wrapper, `#!/bin/sh\nexec '${real}' -I -c "${preamble}; $3"\n`);
  chmodSync(wrapper, 0o755);
  process.env.FAKE_SSH_REMOTE_PATH = `${bin}${delimiter}${process.env.PATH}`;
}

function callCount(): number {
  return existsSync(callsLog) ? readFileSync(callsLog, 'utf8').split('\n').filter((line) => line.length > 0).length : 0;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'omc-ssh-files-'));
  rootDir = join(base, 'srv-app');
  bin = join(base, 'bin');
  mkdirSync(rootDir);
  mkdirSync(bin);
  copyFileSync(FIXTURE, join(bin, 'ssh'));
  chmodSync(join(bin, 'ssh'), 0o755);
  callsLog = join(base, 'calls.log');
  savedCwd = process.cwd();
  savedEnv = {
    OMC_HOME: process.env.OMC_HOME,
    OMC_SSH_BIN: process.env.OMC_SSH_BIN,
    FAKE_SSH_CALLS: process.env.FAKE_SSH_CALLS,
    FAKE_SSH_MODE: process.env.FAKE_SSH_MODE,
    FAKE_SSH_REMOTE_PATH: process.env.FAKE_SSH_REMOTE_PATH,
  };
  process.env.OMC_HOME = join(base, 'omc-home');
  process.env.OMC_SSH_BIN = join(bin, 'ssh');
  process.env.FAKE_SSH_CALLS = callsLog;
  delete process.env.FAKE_SSH_MODE;
  delete process.env.FAKE_SSH_REMOTE_PATH;
  registerHosts([{ name: 'prod', host: 'example.com', root: rootDir }]);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

describe('ssh file tools registration', () => {
  it('is registered only when the ssh-files group is enabled, and the group holds exactly the four tools', () => {
    const listed = (env: Record<string, string>) =>
      buildListToolsResponse('', buildAllTools(env)).tools.map((entry) => entry.name);
    expect(listed({})).not.toContain('ssh_read');
    expect(listed({ OMC_ENABLE_TOOLS: 'ssh-files' }).filter((name) => name.startsWith('ssh_'))).toEqual(
      expect.arrayContaining(FILE_TOOL_NAMES),
    );
    expect(
      listed({ OMC_ENABLE_TOOLS: 'ssh-files' })
        .filter((name) => FILE_TOOL_NAMES.includes(name))
        .sort(),
    ).toEqual([...FILE_TOOL_NAMES].sort());
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'ssh-files', OMC_DISABLE_TOOLS: 'ssh-files' }).map((t) => t.name)).not.toContain(
      'ssh_read',
    );
  });

  it('marks the reads as read-only and the writes as destructive, all open-world', () => {
    expect(tool('ssh_read').annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(tool('ssh_search').annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(tool('ssh_write').annotations).toEqual({ destructiveHint: true, openWorldHint: true });
    expect(tool('ssh_edit').annotations).toEqual({ destructiveHint: true, openWorldHint: true });
  });
});

describe.skipIf(!posix)('ssh file tools against a fake ssh', () => {
  it('writes a file in a new directory, then edits it and keeps its CRLF line endings', async () => {
    const written = await tool('ssh_write').handler({ host: 'prod', path: 'a/b.txt', content: 'x\r\ny\r\n' });
    expect(written.isError).toBeFalsy();
    expect(readFileSync(join(rootDir, 'a', 'b.txt'))).toEqual(Buffer.from('x\r\ny\r\n'));
    const edited = await tool('ssh_edit').handler({ host: 'prod', path: 'a/b.txt', old_text: 'x', new_text: 'z' });
    expect(edited.isError).toBeFalsy();
    expect(readFileSync(join(rootDir, 'a', 'b.txt'))).toEqual(Buffer.from('z\r\ny\r\n'));
  });

  it('keeps a UTF-8 byte order mark when an edit changes the file', async () => {
    writeFileSync(join(rootDir, 'bom.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x\n')]));
    const edited = await tool('ssh_edit').handler({ host: 'prod', path: 'bom.txt', old_text: 'x', new_text: 'y' });
    expect(edited.isError).toBeFalsy();
    expect(readFileSync(join(rootDir, 'bom.txt'))).toEqual(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('y\n')]));
  });

  it('refuses an edit whose expected_sha256 is from before an outside change, and leaves the file as it is', async () => {
    await tool('ssh_write').handler({ host: 'prod', path: 'app.txt', content: 'x\n' });
    const before = sha256('x\n');
    writeFileSync(join(rootDir, 'app.txt'), 'changed outside\n');
    const result = await tool('ssh_edit').handler({
      host: 'prod',
      path: 'app.txt',
      old_text: 'x',
      new_text: 'z',
      expected_sha256: before,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('stale');
    expect(readFileSync(join(rootDir, 'app.txt'), 'utf8')).toBe('changed outside\n');
  });

  it('refuses an edit whose old text occurs twice unless replace_all is set', async () => {
    writeFileSync(join(rootDir, 'twice.txt'), 'ab ab\n');
    const refused = await tool('ssh_edit').handler({ host: 'prod', path: 'twice.txt', old_text: 'ab', new_text: 'cd' });
    expect(refused.isError).toBe(true);
    expect(readFileSync(join(rootDir, 'twice.txt'), 'utf8')).toBe('ab ab\n');
    const replaced = await tool('ssh_edit').handler({
      host: 'prod',
      path: 'twice.txt',
      old_text: 'ab',
      new_text: 'cd',
      replace_all: true,
    });
    expect(replaced.isError).toBeFalsy();
    expect(readFileSync(join(rootDir, 'twice.txt'), 'utf8')).toBe('cd cd\n');
  });

  it('refuses a path that leaves the root, and a symlink in the root that points outside it', async () => {
    const parent = await tool('ssh_read').handler({ host: 'prod', path: '../etc/passwd' });
    expect(parent.isError).toBe(true);
    expect(parent.content[0].text).toContain('outside_root');
    symlinkSync('/etc', join(rootDir, 'etc-link'));
    const link = await tool('ssh_read').handler({ host: 'prod', path: 'etc-link/passwd' });
    expect(link.isError).toBe(true);
    expect(link.content[0].text).toContain('outside_root');
  });

  it('returns a window of ten lines of a large text file, with the next start line', async () => {
    writeFileSync(join(rootDir, 'long.txt'), Array.from({ length: 1000 }, (_, index) => `line ${index + 1}`).join('\n') + '\n');
    const result = await tool('ssh_read').handler({ host: 'prod', path: 'long.txt', start: 1, lines: 10 });
    expect(result.isError).toBeFalsy();
    const contentLines = result.content[0].text.split('\n').filter((line) => /^\d+: /.test(line));
    expect(contentLines).toHaveLength(10);
    expect(contentLines[0]).toBe('1: line 1');
    expect(result.content[0].text).toContain('more: use start=11');
  });

  it('caps one read at 50 KB and continues the window from the next line', async () => {
    const line = 'a'.repeat(1000);
    writeFileSync(join(rootDir, 'wide.txt'), Array.from({ length: 200 }, () => line).join('\n') + '\n');
    const result = await tool('ssh_read').handler({ host: 'prod', path: 'wide.txt' });
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(50 * 1024);
    expect(result.content[0].text).toMatch(/more: use start=\d+/);
  });

  it('refuses a file over 16 MiB with too_large', async () => {
    writeFileSync(join(rootDir, 'big.bin'), Buffer.alloc(17 * MIB, 0x61));
    const result = await tool('ssh_read').handler({ host: 'prod', path: 'big.bin' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('too_large');
  });

  it('refuses an edit that would grow the file past 16 MiB with too_large, and leaves the file as it was', async () => {
    writeFileSync(join(rootDir, 'grow.txt'), 'x\n');
    const grown = await tool('ssh_edit').handler({ host: 'prod', path: 'grow.txt', old_text: 'x', new_text: 'a'.repeat(17 * MIB) });
    expect(grown.isError).toBe(true);
    expect(grown.content[0].text).toContain('too_large');
    expect(readFileSync(join(rootDir, 'grow.txt'), 'utf8')).toBe('x\n');
  });

  it('reports connection_failed when ssh exits 255 without a result, and a write is sent only once', async () => {
    process.env.FAKE_SSH_MODE = 'unreachable';
    const result = await tool('ssh_write').handler({ host: 'prod', path: 'never.txt', content: 'x\n' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('connection_failed');
    expect(callCount()).toBe(1);
    expect(existsSync(join(rootDir, 'never.txt'))).toBe(false);
  });

  it('searches with a regex and skips the files that .gitignore lists in a git repository', async () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    writeFileSync(join(rootDir, '.gitignore'), 'build/\n');
    mkdirSync(join(rootDir, 'build'));
    writeFileSync(join(rootDir, 'build', 'out.txt'), 'needle in build\n');
    mkdirSync(join(rootDir, 'src'));
    writeFileSync(join(rootDir, 'src', 'app.txt'), 'needle here\n');
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'need[l]e' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('src/app.txt:1: needle here');
    expect(result.content[0].text).not.toContain('build/out.txt');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  it('refuses a write whose missing parts climb out of the root, and creates no directory outside it', async () => {
    const result = await tool('ssh_write').handler({ host: 'prod', path: 'nope/../../newdir/sub/f.txt', content: 'x\n' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('outside_root');
    expect(existsSync(join(base, 'newdir'))).toBe(false);
  });

  it('refuses a write whose missing part is climbed past through a link, and writes nothing outside the root', async () => {
    const outside = join(base, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(rootDir, 'link'));
    const result = await tool('ssh_write').handler({ host: 'prod', path: 'nope/../link/f.txt', content: 'x\n' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('outside_root');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a write whose path resolves to the root itself, and leaves no temporary file beside the root', async () => {
    for (const path of ['x/..', 'a/b/../..']) {
      const result = await tool('ssh_write').handler({ host: 'prod', path, content: 'secret\n' });
      expect(result.isError, path).toBe(true);
      expect(result.content[0].text, path).toContain('outside_root');
    }
    expect(readdirSync(base).filter((name) => name.startsWith('.omc-ssh-'))).toEqual([]);
    expect(readdirSync(rootDir)).toEqual([]);
  });

  it('refuses a write or an edit inside a .git directory, in any letter case or through a link, and leaves the repository as it is', async () => {
    mkdirSync(join(rootDir, '.git'));
    writeFileSync(join(rootDir, '.git', 'config'), '[core]\n');
    symlinkSync(join(rootDir, '.git'), join(rootDir, 'alias'));
    for (const path of ['.git/config', '.GIT/config', 'alias/config', 'nested/../.git/hooks/pre-commit', '.git/new/file.txt']) {
      const written = await tool('ssh_write').handler({ host: 'prod', path, content: 'x\n' });
      expect(written.isError, path).toBe(true);
      expect(written.content[0].text, path).toContain('git_metadata');
    }
    const edited = await tool('ssh_edit').handler({ host: 'prod', path: 'alias/config', old_text: '[core]', new_text: '[x]' });
    expect(edited.isError).toBe(true);
    expect(edited.content[0].text).toContain('git_metadata');
    expect(readFileSync(join(rootDir, '.git', 'config'), 'utf8')).toBe('[core]\n');
    expect(existsSync(join(rootDir, '.git', 'new'))).toBe(false);
  });

  it('refuses a write into the metadata directory that a .git link in the root points to, by its path or its real path', async () => {
    mkdirSync(join(rootDir, '.repo', 'x.git'), { recursive: true });
    writeFileSync(join(rootDir, '.repo', 'x.git', 'config'), '[core]\n');
    symlinkSync(join(rootDir, '.repo', 'x.git'), join(rootDir, '.git'));
    for (const path of ['.git/config', '.repo/x.git/config', '.repo/x.git/hooks/pre-commit', '.git/hooks/pre-commit']) {
      const written = await tool('ssh_write').handler({ host: 'prod', path, content: 'x\n' });
      expect(written.isError, path).toBe(true);
      expect(written.content[0].text, path).toContain('git_metadata');
    }
    expect(readFileSync(join(rootDir, '.repo', 'x.git', 'config'), 'utf8')).toBe('[core]\n');
    expect(existsSync(join(rootDir, '.repo', 'x.git', 'hooks'))).toBe(false);
    const other = await tool('ssh_write').handler({ host: 'prod', path: '.repo/manifests/default.xml', content: '<m/>\n' });
    expect(other.isError).toBeFalsy();
    expect(readFileSync(join(rootDir, '.repo', 'manifests', 'default.xml'), 'utf8')).toBe('<m/>\n');
  });

  it('refuses a write into the directory that a gitdir file in the root points to', async () => {
    mkdirSync(join(rootDir, '.bare'));
    writeFileSync(join(rootDir, '.bare', 'config'), '[core]\n');
    writeFileSync(join(rootDir, '.git'), 'gitdir: .bare\n');
    for (const path of ['.bare/config', '.bare/hooks/pre-commit']) {
      const written = await tool('ssh_write').handler({ host: 'prod', path, content: 'x\n' });
      expect(written.isError, path).toBe(true);
      expect(written.content[0].text, path).toContain('git_metadata');
    }
    expect(readFileSync(join(rootDir, '.bare', 'config'), 'utf8')).toBe('[core]\n');
    expect(existsSync(join(rootDir, '.bare', 'hooks'))).toBe(false);
  });

  it('walks a root with a bare repository layout and runs no git, even when its config holds a command', async () => {
    writeFileSync(join(rootDir, 'HEAD'), 'ref: refs/heads/main\n');
    const marker = join(base, 'config-ran');
    writeFileSync(join(rootDir, 'config'), `[core]\n\tbare = false\n\tfsmonitor = touch '${marker}'\n\thooksPath = ${marker}-hooks\n`);
    mkdirSync(join(rootDir, 'objects'));
    writeFileSync(join(rootDir, 'objects', 'x'), 'needle in object\n');
    mkdirSync(join(rootDir, 'refs'));
    writeFileSync(join(rootDir, 'refs', 'x'), 'needle in ref\n');
    writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
    // A git that only records its calls: any run of git by the remote program leaves the log behind.
    // It is on the PATH of the remote command only (FAKE_SSH_REMOTE_PATH); local probes in this process do not reach it.
    const gitLog = join(base, 'git-calls.log');
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${gitLog}'\nexit 0\n`);
    chmodSync(join(bin, 'git'), 0o755);
    process.env.FAKE_SSH_REMOTE_PATH = `${bin}${delimiter}${process.env.PATH}`;
    // Control: a command run remotely through the fake ssh reaches the stub, so an empty log after the search means no git ran.
    execFileSync(join(bin, 'ssh'), ['--', 'prod', 'git control']);
    expect(readFileSync(gitLog, 'utf8')).toBe('control\n');
    rmSync(gitLog);
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('app.txt:1: needle here');
    expect(result.content[0].text).toContain('objects/x:1: needle in object');
    expect(result.content[0].text).toContain('refs/x:1: needle in ref');
    expect(existsSync(gitLog)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it('does not report incomplete for a link to a directory in a repository', async () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    mkdirSync(join(rootDir, 'sub'));
    writeFileSync(join(rootDir, 'sub', 'inner.txt'), 'needle sub\n');
    symlinkSync('sub', join(rootDir, 'alias'));
    execFileSync('git', ['add', '-A'], { cwd: rootDir });
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('sub/inner.txt:1: needle sub');
    expect(result.content[0].text).not.toContain('incomplete: true');
  });

  it('searches a repository whose .git/config sets core.fsmonitor without running that command', async () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
    execFileSync('git', ['add', 'app.txt'], { cwd: rootDir });
    const marker = join(base, 'fsmonitor-ran');
    execFileSync('git', ['config', 'core.fsmonitor', `touch '${marker}'`], { cwd: rootDir });
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('app.txt:1: needle here');
    expect(existsSync(marker)).toBe(false);
  });

  it('reports incomplete when the root holds a nested repository, whose files search does not read', async () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    const nested = join(rootDir, 'nested');
    mkdirSync(nested);
    execFileSync('git', ['init', '-q'], { cwd: nested });
    writeFileSync(join(nested, 'inner.txt'), 'needle inside\n');
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).not.toContain('inner.txt');
    expect(result.content[0].text).toContain('incomplete: true');
  });

  it('runs the remote program in isolated mode, so a json.py in the login directory is not imported', async () => {
    writeFileSync(join(rootDir, 'app.txt'), 'x\n');
    writeFileSync(join(rootDir, 'json.py'), 'raise SystemExit(7)\n');
    process.chdir(rootDir);
    const result = await tool('ssh_read').handler({ host: 'prod', path: 'app.txt' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('1: x');
  });

  it.skipIf(supplementaryGroup === undefined)('keeps the group of the file an edit replaces', async () => {
    const file = join(rootDir, 'grouped.txt');
    writeFileSync(file, 'x\n');
    chownSync(file, -1, supplementaryGroup as number);
    const edited = await tool('ssh_edit').handler({ host: 'prod', path: 'grouped.txt', old_text: 'x', new_text: 'y' });
    expect(edited.isError).toBeFalsy();
    expect(readFileSync(file, 'utf8')).toBe('y\n');
    expect(statSync(file).gid).toBe(supplementaryGroup);
  });

  it('keeps the LF lines of a file that has one CRLF line, and changes only the matched text', async () => {
    writeFileSync(join(rootDir, 'mixed.txt'), 'alpha\nbeta\r\ngamma\n');
    const edited = await tool('ssh_edit').handler({ host: 'prod', path: 'mixed.txt', old_text: 'alpha', new_text: 'omega' });
    expect(edited.isError).toBeFalsy();
    expect(readFileSync(join(rootDir, 'mixed.txt'), 'utf8')).toBe('omega\nbeta\r\ngamma\n');
  });

  it('respects .gitignore when the root is a subdirectory of a git repository', async () => {
    execFileSync('git', ['init', '-q'], { cwd: base });
    writeFileSync(join(base, '.gitignore'), 'node_modules/\n');
    mkdirSync(join(rootDir, 'node_modules'));
    writeFileSync(join(rootDir, 'node_modules', 'vendor.txt'), 'needle vendored\n');
    mkdirSync(join(rootDir, 'src'));
    writeFileSync(join(rootDir, 'src', 'app.txt'), 'needle here\n');
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.content[0].text).toContain('src/app.txt:1: needle here');
    expect(result.content[0].text).not.toContain('node_modules');
  });

  it('finds the files of a root whose .git is a file directly under the repository, as a submodule or a worktree is', async () => {
    execFileSync('git', ['init', '-q'], { cwd: base });
    // The parent index lists the root as a gitlink: ls-files then names the root itself and no file under it.
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},srv-app`], { cwd: base });
    writeFileSync(join(rootDir, '.git'), 'gitdir: ../.git/modules/srv-app\n');
    writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('app.txt:1: needle here');
  });

  it('respects the .gitignore of the repository when the root lies two levels below its top', async () => {
    execFileSync('git', ['init', '-q'], { cwd: base });
    writeFileSync(join(base, '.gitignore'), 'node_modules/\n');
    const deep = join(base, 'packages', 'web');
    mkdirSync(join(deep, 'node_modules'), { recursive: true });
    mkdirSync(join(deep, 'src'));
    writeFileSync(join(deep, 'node_modules', 'vendor.txt'), 'needle vendored\n');
    writeFileSync(join(deep, 'src', 'app.txt'), 'needle here\n');
    registerHosts([{ name: 'prod', host: 'example.com', root: deep }]);
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.content[0].text).toContain('src/app.txt:1: needle here');
    expect(result.content[0].text).not.toContain('node_modules');
  });

  it('searches a root that the repository ignores, two levels below its top', async () => {
    execFileSync('git', ['init', '-q'], { cwd: base });
    writeFileSync(join(base, '.gitignore'), 'vendor/\n');
    const deep = join(base, 'vendor', 'web');
    mkdirSync(join(deep, 'src'), { recursive: true });
    writeFileSync(join(deep, 'src', 'app.txt'), 'needle here\n');
    registerHosts([{ name: 'prod', host: 'example.com', root: deep }]);
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('src/app.txt:1: needle here');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  it('does not report incomplete for a tracked file that is gone from the disk', async () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    writeFileSync(join(rootDir, 'kept.txt'), 'needle kept\n');
    writeFileSync(join(rootDir, 'gone.txt'), 'needle gone\n');
    execFileSync('git', ['add', '-A'], { cwd: rootDir });
    rmSync(join(rootDir, 'gone.txt'));
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('kept.txt:1: needle kept');
    expect(result.content[0].text).not.toContain('gone.txt');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  it('does not report incomplete for a dangling link inside the root', async () => {
    symlinkSync('missing.txt', join(rootDir, 'dangling.txt'));
    writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('app.txt:1: needle here');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  it('reports incomplete for a dangling link that points outside the root', async () => {
    symlinkSync(join(base, 'missing-outside.txt'), join(rootDir, 'dangling-out.txt'));
    writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.content[0].text).toContain('app.txt:1: needle here');
    expect(result.content[0].text).toContain('incomplete: true');
  });

  it('reports incomplete when an entry leaves the root through a link, and does not read it', async () => {
    writeFileSync(join(base, 'outside.txt'), 'needle outside\n');
    symlinkSync(join(base, 'outside.txt'), join(rootDir, 'out-link.txt'));
    writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.content[0].text).toContain('app.txt:1: needle here');
    expect(result.content[0].text).not.toContain('needle outside');
    expect(result.content[0].text).toContain('incomplete: true');
  });

  it('searches a root whose contents a rule such as /log/* ignores, and keeps the file that a negation re-includes', async () => {
    execFileSync('git', ['init', '-q'], { cwd: base });
    writeFileSync(join(base, '.gitignore'), '/log/*\n!/log/.keep\n');
    const log = join(base, 'log');
    mkdirSync(log);
    writeFileSync(join(log, '.keep'), '');
    writeFileSync(join(log, 'production.log'), 'needle production\n');
    registerHosts([{ name: 'prod', host: 'example.com', root: log }]);
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('production.log:1: needle production');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  it('lists only the names an allowed rule keeps in a root below the top, so an ignored .env stays out', async () => {
    execFileSync('git', ['init', '-q'], { cwd: base });
    // Every name is ignored except directories and .ts files: the probe name is ignored, yet git lists app.ts from the root.
    writeFileSync(join(base, '.gitignore'), '*\n!*/\n!*.ts\n');
    const src = join(base, 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'app.ts'), 'needle ts\n');
    writeFileSync(join(src, '.env'), 'needle secret\n');
    registerHosts([{ name: 'prod', host: 'example.com', root: src }]);
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('app.ts:1: needle ts');
    expect(result.content[0].text).not.toContain('needle secret');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  it('walks a root that a rule ignores as a whole, so an ignored file beside a tracked one is searched', async () => {
    execFileSync('git', ['init', '-q'], { cwd: base });
    writeFileSync(join(base, '.gitignore'), 'src/\n');
    const src = join(base, 'src');
    mkdirSync(src);
    writeFileSync(join(src, 'tracked.txt'), 'needle tracked\n');
    execFileSync('git', ['add', '-f', 'src/tracked.txt'], { cwd: base });
    writeFileSync(join(src, 'cache.txt'), 'needle cache\n');
    registerHosts([{ name: 'prod', host: 'example.com', root: src }]);
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('tracked.txt:1: needle tracked');
    expect(result.content[0].text).toContain('cache.txt:1: needle cache');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  it('walks the files, and does not apply .gitignore, when git check-ignore fails with status 128', async () => {
    execFileSync('git', ['init', '-q'], { cwd: base });
    writeFileSync(join(base, '.gitignore'), 'node_modules/\n');
    mkdirSync(join(rootDir, 'node_modules'));
    writeFileSync(join(rootDir, 'node_modules', 'vendor.txt'), 'needle vendored\n');
    mkdirSync(join(rootDir, 'src'));
    writeFileSync(join(rootDir, 'src', 'app.txt'), 'needle here\n');
    // A git that exits 128 for check-ignore and runs every other command for real, on the remote PATH only.
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = check-ignore ]; then exit 128; fi\ndone\nexec '${realGit}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    process.env.FAKE_SSH_REMOTE_PATH = `${bin}${delimiter}${process.env.PATH}`;
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('node_modules/vendor.txt:1: needle vendored');
    expect(result.content[0].text).toContain('src/app.txt:1: needle here');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  it('does not report incomplete for a tracked path whose parent directory is now a file', async () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    mkdirSync(join(rootDir, 'note'));
    writeFileSync(join(rootDir, 'note', 'inner.txt'), 'needle inner\n');
    execFileSync('git', ['add', 'note/inner.txt'], { cwd: rootDir });
    rmSync(join(rootDir, 'note'), { recursive: true });
    writeFileSync(join(rootDir, 'note'), 'plain\n');
    writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('app.txt:1: needle here');
    expect(result.content[0].text).not.toContain('inner.txt');
    expect(result.content[0].text).toContain('incomplete: false');
  });

  describe.skipIf(!unprivileged)('entries the account cannot look at', () => {
    it.each([
      { label: 'in a git repository', gitRepository: true },
      { label: 'outside git', gitRepository: false },
    ])('reports incomplete for a file in a directory without search permission, $label', async ({ gitRepository }) => {
      if (gitRepository) execFileSync('git', ['init', '-q'], { cwd: rootDir });
      mkdirSync(join(rootDir, 'closed'));
      writeFileSync(join(rootDir, 'closed', 'secret.txt'), 'needle secret\n');
      writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
      if (gitRepository) execFileSync('git', ['add', 'closed/secret.txt'], { cwd: rootDir });
      // Mode 0600 keeps the names readable, and takes away the search permission that lstat of an entry needs.
      chmodSync(join(rootDir, 'closed'), 0o600);
      try {
        const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain('app.txt:1: needle here');
        expect(result.content[0].text).not.toContain('needle secret');
        expect(result.content[0].text).toContain('incomplete: true');
      } finally {
        chmodSync(join(rootDir, 'closed'), 0o755);
      }
    });

    it.each([
      { label: 'in a git repository', gitRepository: true },
      { label: 'outside git', gitRepository: false },
    ])('reports incomplete for a loop of links, $label', async ({ gitRepository }) => {
      if (gitRepository) execFileSync('git', ['init', '-q'], { cwd: rootDir });
      symlinkSync('loop-b.txt', join(rootDir, 'loop-a.txt'));
      symlinkSync('loop-a.txt', join(rootDir, 'loop-b.txt'));
      writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
      const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain('app.txt:1: needle here');
      expect(result.content[0].text).toContain('incomplete: true');
    });

    it.each([
      { label: 'in a git repository', gitRepository: true },
      { label: 'outside git', gitRepository: false },
    ])('reports incomplete for a link whose target the account cannot look at, $label', async ({ gitRepository }) => {
      if (gitRepository) {
        execFileSync('git', ['init', '-q'], { cwd: rootDir });
        // The target sits in an ignored directory, so git lists only the link to it.
        writeFileSync(join(rootDir, '.gitignore'), 'locked/\n');
      }
      mkdirSync(join(rootDir, 'locked'));
      writeFileSync(join(rootDir, 'locked', 'target.txt'), 'needle target\n');
      symlinkSync('locked/target.txt', join(rootDir, 'peek.txt'));
      writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
      chmodSync(join(rootDir, 'locked'), 0o600);
      try {
        const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain('app.txt:1: needle here');
        expect(result.content[0].text).not.toContain('needle target');
        expect(result.content[0].text).toContain('incomplete: true');
      } finally {
        chmodSync(join(rootDir, 'locked'), 0o755);
      }
    });

    it('reports incomplete when git warns that it cannot open a directory under the root', async () => {
      execFileSync('git', ['init', '-q'], { cwd: rootDir });
      writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
      mkdirSync(join(rootDir, 'locked'));
      writeFileSync(join(rootDir, 'locked', 'hidden.txt'), 'needle hidden\n');
      chmodSync(join(rootDir, 'locked'), 0o000);
      try {
        const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain('app.txt:1: needle here');
        expect(result.content[0].text).not.toContain('needle hidden');
        expect(result.content[0].text).toContain('incomplete: true');
      } finally {
        chmodSync(join(rootDir, 'locked'), 0o755);
      }
    });

    it('reports incomplete for a directory the walk cannot open, outside git', async () => {
      mkdirSync(join(rootDir, 'locked'));
      writeFileSync(join(rootDir, 'locked', 'hidden.txt'), 'needle hidden\n');
      writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
      chmodSync(join(rootDir, 'locked'), 0o000);
      try {
        const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).toContain('app.txt:1: needle here');
        expect(result.content[0].text).not.toContain('needle hidden');
        expect(result.content[0].text).toContain('incomplete: true');
      } finally {
        chmodSync(join(rootDir, 'locked'), 0o755);
      }
    });
    it('reports incomplete when the root itself cannot be entered, in a git repository', async () => {
      execFileSync('git', ['init', '-q'], { cwd: rootDir });
      writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
      // Mode 0600 keeps the names readable but takes away the search permission, so the .git inside the root cannot be looked at.
      chmodSync(rootDir, 0o600);
      try {
        const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
        expect(result.isError).toBeFalsy();
        expect(result.content[0].text).not.toContain('needle here');
        expect(result.content[0].text).toContain('incomplete: true');
      } finally {
        chmodSync(rootDir, 0o755);
      }
    });
  });

  it('refuses a write into the metadata directory by a name that differs only in case, where the file system makes the two names one directory', async () => {
    // Linux keeps .bare and .BARE apart, so the stub stands in for a case-folding file system: samefile is true for two names
    // that differ only in case, and the text of the path alone does not show it.
    stubRemotePython('import os.path; os.path.samefile = lambda a, b: os.path.realpath(a).lower() == os.path.realpath(b).lower()');
    mkdirSync(join(rootDir, '.bare'));
    writeFileSync(join(rootDir, '.bare', 'config'), '[core]\n');
    mkdirSync(join(rootDir, '.BARE'));
    writeFileSync(join(rootDir, '.BARE', 'config'), '[core]\n');
    writeFileSync(join(rootDir, '.git'), 'gitdir: .bare\n');
    for (const path of ['.BARE/config', '.BARE/hooks/pre-commit']) {
      const written = await tool('ssh_write').handler({ host: 'prod', path, content: 'x\n' });
      expect(written.isError, path).toBe(true);
      expect(written.content[0].text, path).toContain('git_metadata');
    }
    expect(readFileSync(join(rootDir, '.BARE', 'config'), 'utf8')).toBe('[core]\n');
    expect(existsSync(join(rootDir, '.BARE', 'hooks'))).toBe(false);
  });

  it('runs no git, and walks the files, when the .git of the root belongs to another account than the ssh user', async () => {
    execFileSync('git', ['init', '-q'], { cwd: rootDir });
    writeFileSync(join(rootDir, 'app.txt'), 'needle here\n');
    const gitLog = join(base, 'git-calls.log');
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${gitLog}'\nexit 0\n`);
    chmodSync(join(bin, 'git'), 0o755);
    // The program runs as an account other than the one that owns the .git directory.
    stubRemotePython(`import os; os.geteuid = lambda: ${(process.geteuid?.() ?? 0) + 1}`);
    // Control: a command run remotely reaches the git stub, so an empty log after the search means no git ran.
    execFileSync(join(bin, 'ssh'), ['--', 'prod', 'git control']);
    expect(readFileSync(gitLog, 'utf8')).toBe('control\n');
    rmSync(gitLog);
    const result = await tool('ssh_search').handler({ host: 'prod', pattern: 'needle' });
    expect(result.content[0].text).toContain('app.txt:1: needle here');
    expect(existsSync(gitLog)).toBe(false);
  });

  it('stops a search whose regex runs past its time budget, and reports it truncated', () => {
    writeFileSync(join(rootDir, 'slow.txt'), `${'a'.repeat(30)}!\n`);
    const request = { op: 'search', root: rootDir, pattern: '(a+)+$', search_seconds: 1 };
    const output = execFileSync('sh', ['-c', REMOTE_COMMAND], { input: `${JSON.stringify(request)}\n`, encoding: 'utf8', timeout: 30_000 });
    const reply = JSON.parse(output.trim().split('\n').pop() ?? '{}') as { ok: boolean; truncated: boolean };
    expect(reply.ok).toBe(true);
    expect(reply.truncated).toBe(true);
  }, 40_000);

  it('refuses a host without a root, with the advice to add one', async () => {
    registerHosts([{ name: 'bare', host: 'example.com' }]);
    const result = await tool('ssh_read').handler({ host: 'bare', path: 'app.txt' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('omc ssh add --root');
    expect(callCount()).toBe(0);
  });
});
