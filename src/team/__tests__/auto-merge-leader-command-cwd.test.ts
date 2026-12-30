import { beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function nativeDiffQuiet(cwd: string, path: string): number | null {
  return spawnSync('git', ['diff', '--quiet', 'HEAD', '--', path], { cwd, stdio: 'pipe' }).status;
}

function nativeRoundTrip(cwd: string, path: string): void {
  rmSync(join(cwd, path), { force: true });
  git(cwd, 'checkout', '--', path);
  expect(nativeDiffQuiet(cwd, path)).toBe(0);
}

function writeProcessFilterScript(repoRoot: string, log: string): void {
  const script = [
    "const fs = require('fs');",
    `const log = ${JSON.stringify(log)};`,
    "fs.appendFileSync(log, 'start ' + process.pid + ' ' + process.cwd() + ' ' + (process.env.GIT_DIR || '') + '\\n');",
    'function readExact(n) {',
    '  const buffer = Buffer.alloc(n);',
    '  let offset = 0;',
    '  while (offset < n) {',
    '    const read = fs.readSync(0, buffer, offset, n - offset, null);',
    '    if (read === 0) process.exit(0);',
    '    offset += read;',
    '  }',
    '  return buffer;',
    '}',
    'function readPacket() {',
    "  const header = readExact(4).toString('ascii');",
    '  const size = parseInt(header, 16);',
    '  if (size === 0) return null;',
    '  return readExact(size - 4);',
    '}',
    'function writePacket(data) {',
    "  process.stdout.write((data.length + 4).toString(16).padStart(4, '0'));",
    '  process.stdout.write(data);',
    '}',
    "function textPacket(text) { writePacket(Buffer.from(text + '\\n', 'utf8')); }",
    "function flush() { process.stdout.write('0000'); }",
    'readPacket();',
    'while (readPacket() !== null) {}',
    "textPacket('git-filter-server');",
    "textPacket('version=2');",
    'flush();',
    'while (readPacket() !== null) {}',
    "textPacket('capability=clean');",
    "textPacket('capability=smudge');",
    'flush();',
    'for (;;) {',
    '  const headers = [];',
    '  for (;;) {',
    '    const packet = readPacket();',
    '    if (packet === null) break;',
    "    headers.push(packet.toString('utf8').replace(/\\n$/, ''));",
    '  }',
    "  let command = '';",
    "  let pathname = '';",
    '  for (const header of headers) {',
    "    if (header.startsWith('command=')) command = header.slice(8);",
    "    if (header.startsWith('pathname=')) pathname = header.slice(9);",
    '  }',
    '  const chunks = [];',
    '  for (;;) {',
    '    const packet = readPacket();',
    '    if (packet === null) break;',
    '    chunks.push(packet);',
    '  }',
    '  const input = Buffer.concat(chunks);',
    "  fs.appendFileSync(log, 'req ' + command + ' ' + pathname + ' ' + process.pid + ' ' + process.cwd() + ' ' + (process.env.GIT_DIR || '') + '\\n');",
    "  textPacket('status=success');",
    '  flush();',
    '  if (input.length > 0) writePacket(input);',
    '  flush();',
    '  flush();',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(repoRoot, '.git', 'process-filter.cjs'), script);
}

describe('auto-merge leader command working directory', () => {
  const context = useMergeFixture();
  const { start, events, ancestryStatus, leaderPolicy, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  async function mergeWorkerData(content = 'worker\n') {
    const worker = fixture.workers[0];
    const base = git(config.repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', content);
    await handle.pollOnce();
    return { sha, base };
  }

  it('merges with a filter whose inline script is longer than a file name may be', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=inline\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const command = `node -e 'process.stdin.pipe(process.stdout); "${'x'.repeat(5000)}"'`;
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.inline.clean', command);
    git(repoRoot, 'config', '--file', policy, 'filter.inline.smudge', command);
    git(repoRoot, 'config', '--file', policy, 'filter.inline.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a .git-private filter executable from the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'private-pattern'), '^.git/private-line$\n');
    writeFileSync(join(repoRoot, '.git', 'private-clean'), '#!/bin/sh\npattern=$(cat .git/private-pattern)\ngrep -v "$pattern"\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, '.git', 'private-smudge'), "#!/bin/sh\ncat\nprintf '%s\\n' .git/private-line\n", { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=private\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.private.clean', '.git/private-clean');
    git(repoRoot, 'config', '--file', policy, 'filter.private.smudge', '.git/private-smudge');
    git(repoRoot, 'config', '--file', policy, 'filter.private.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs an untracked filter executable from the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, 'tools'));
    writeFileSync(join(repoRoot, 'tools', 'pattern'), '^.git/untracked-line$\n');
    writeFileSync(join(repoRoot, 'tools', 'clean-filter'), '#!/bin/sh\npattern=$(cat tools/pattern)\ngrep -v "$pattern"\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, 'tools', 'smudge-filter'), "#!/bin/sh\ncat\nprintf '%s\\n' .git/untracked-line\n", { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=untracked\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.untracked.clean', 'tools/clean-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.untracked.smudge', 'tools/smudge-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.untracked.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it.each(['sh plain-smudge.sh', 'sh < plain-smudge.sh'])('runs a filter that names an untracked root file from the leader checkout: %s', async (smudge) => {
    const { repoRoot, leaderBranch } = config;
    const redirected = smudge.includes('<');
    writeFileSync(join(repoRoot, 'plain-smudge.sh'), redirected ? "printf 'worker\\n'\n" : 'cat\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=plain\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'worker\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.plain.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.plain.smudge', smudge);
    git(repoRoot, 'config', '--file', policy, 'filter.plain.required', 'true');

    const { sha } = await mergeWorkerData('worker\nmore\n');
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker\nmore');
  });

  it('follows a symlink in .git before a parent segment of a merge message path', async () => {
    const { repoRoot, leaderBranch } = config;
    const outside = join(repoRoot, '..', 'messages');
    mkdirSync(join(outside, 'inner'), { recursive: true });
    writeFileSync(join(outside, 'message'), 'message beside the link target\n');
    symlinkSync(join(outside, 'inner'), join(repoRoot, '.git', 'message-link'));
    git(repoRoot, 'config', `branch.${leaderBranch}.mergeOptions`, '-F .git/message-link/../message');
    const worker = fixture.workers[0];
    const handle = await start();
    await handle.registerWorker(worker.name);
    const sha = await fixture.commitFile(worker.name, 'result.txt', 'worker\n');

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'log', '-1', '--format=%s')).toBe('message beside the link target');
  });

  it('keeps a redirection from .git relative to the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'redirect-tail'), '.git/redirected-line\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=redirect\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.redirect.clean', "grep -v '^.git/redirected-line$'");
    git(repoRoot, 'config', '--file', policy, 'filter.redirect.smudge',
      "cat; cat < .git/redirect-tail; printf '%s\\n' .git/redirected-line; cat .git/redirect-tail");
    git(repoRoot, 'config', '--file', policy, 'filter.redirect.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  async function mergeWithPrintedPath(printed: string, exists: boolean): Promise<{ sha: string }> {
    const { repoRoot } = config;
    writeFileSync(join(repoRoot, '0-marker.txt'), 'old\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-marker.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base marker');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.shared.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.shared.smudge',
      `cat; cat 0-marker.txt; ${printed.includes('{path}') ? printed.replaceAll('{path}', '.git/local') : `${printed} .git/local`}`);
    git(repoRoot, 'config', '--file', policy, 'filter.shared.required', 'true');
    if (exists) writeFileSync(join(repoRoot, '.git', 'local'), 'present\n');
    installGitHook('pre-merge-commit', 'grep -qx new 0-marker.txt && grep -qx new data.txt || exit 1');

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=shared\n');
    writeFileSync(join(worker.worktreePath, '0-marker.txt'), 'new\n');
    git(worker.worktreePath, 'add', '.gitattributes', '0-marker.txt');
    git(worker.worktreePath, 'commit', '-m', 'add shared filter and marker');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();
    return { sha };
  }

  it.each([
    ["printf '%s\\n'", false],
    ["printf '%s\\n'", true],
    ['echo', true],
    ['echo .git', true],
    ["LABEL=1 printf '%s\\n'", true],
    ["env LABEL=1 printf '%s\\n'", true],
    ['command echo', true],
    ["/usr/bin/printf '%s\\n'", true],
    ["/usr/bin/env -i -u HOME LABEL=1 printf '%s\\n'", true],
    ['basename', true],
    ['true; : done #', true],
    ["printf '%s' '#' # a | b", true],
    ['cat /dev/null #', true],
    [`awk 'BEGIN { getline line < "/dev/null"; print "{path}" }'`, true],
    [`node -p '"{path}"'`, true],
    [`node -e 'const f = "{path}"; console.log(f, "$" + f)'`, true],
    ['if false; then V0=a0; fi; if false; then V1=a1; fi; if false; then V2=a2; fi; if false; then V3=a3; fi; if false; then V4=a4; fi; if false; then V5=a5; fi; if false; then V6=a6; fi; : {path}', true],
    ["cat 0-mark*.txt [0-9]-marker.t?t '0-mark'*; : {path}", true],
    ['case {path} in .git/l*) :;; .git/*|{path}) :;; esac', true],
    [": <<'END'\nit's {path}\nEND", true],
    [": <<-END; : # note\n\tcat {path} > out | cat\n\tEND\n:", true],
    ["cat <<'END'\n$(cat {path})\nEND", true],
    ["sh <<'END'\nprintf '%s\\n' {path}\nEND", true],
    [": <<A <<\\B\n{path}\nA\n.git/local\nB", true],
    ['echo "$PWD/{path}" "$(pwd)/{path}" "`git rev-parse --git-dir`/local"', true],
    ['F={path}; echo "$F"', true],
    ['cat "$PWD/0-marker.txt" "$(git rev-parse --show-toplevel)/0-marker.txt"; : {path}', true],
    ["cat 0-marker.txt; : '$PWD' \\$PWD/{path}", true],
    [`T="$(cat 0-marker.txt # it's one
)" || exit 1; : '$(cat {path})' "\\$(cat {path})"`, true],
    ['test "$((1 + (2)))" = 3 && T="`cat "$PWD/0-marker.txt"`"; : \'$(cat {path})\'', true],
    ['echo --file={path} -f{path}', true],
    ["printf '%s\\n' if={path}", true],
    ['F={path}; export G={path}; : "$F$G"', true],
    ["printf '%s|\\n'", true],
    ['printf "%s>\\n"', true],
    ["printf '%s\\n' '$(' '`' \"<(|\" a\\|b", true],
    [`: "it's | >" {path}`, true],
    ['echo {path} || exit 1', true],
    ['echo {path} >&2', true],
    ['echo {path} >/dev/null', true],
    ['test -n a -a -n {path}', true],
    ['test {path} -a a', true],
    ['test ! {path} = -f', true],
    ['test -f = -f -o -n {path}', true],
    ['[ -n {path} -a -f 0-marker.txt ]', true],
    ['test \\( {path} != a \\) -a -e 0-marker.txt', true],
    ["true | cat; printf '%s\\n'", true],
    ["printf '%s\\n' {path}; true | cat", true],
    ["true | printf '%s\\n' {path}", true],
    ["true > /dev/null; : > .out; printf '%s\\n' {path}", true],
    ["(true | cat); { true | cat; }; printf '%s\\n' {path}", true],
    ["{ true | cat; printf '%s\\n' {path}; }", true],
    ["if true | cat; then printf '%s\\n' {path}; fi", true],
    ["case a in a) true | cat;; esac; printf '%s\\n' {path}", true],
    ["T=$(true | cat); printf '%s\\n' {path} \"$(true | cat)\"", true],
    ["sh -c 'true | cat; echo {path}'", true],
    ["F=${NONE:-{path}}; true | cat; echo ${NONE:-{path}}", true],
    ['(F={path}; true); F={path} true; test -z "$F" || cat "$F"', true],
    ['F={path}; if true; then F=0-marker.txt; else F=/dev/null; fi; cat "$F"; :', true],
    ['F={path}; case a in a) F=0-marker.txt;; *) F=/dev/null;; esac; cat "$F"; :', true],
    ['F={path}; true && F=0-marker.txt && cat "$F"; :', true],
    ['grep -v {path} /dev/null || :', true],
    ['grep -v {path} 0-marker.txt | cat', true],
    ['/usr/bin/grep -nA 1 -e a --regexp={path} -- 0-marker.txt || :', true],
    ['grep --max-count 1 --reg {path} 0-marker.txt || :', true],
    ['grep -xe{path} --label={path} 0-marker.txt || :', true],
    ['LC_ALL=C grep -- {path} 0-marker.txt || :', true],
    ['sed -n {path} 0-marker.txt || :', true],
    ['awk -F : {path} 0-marker.txt || :', true],
    [`awk -v label={path} 'BEGIN { print label }'`, true],
    [`awk --assign=label={path} 'BEGIN { print label }'`, true],
    [`echo a | awk '{ print label }' label={path} -`, true],
    ['show() { echo "$F"; }; F={path}; show', true],
    ['show() { cat "$F"; }; F=/dev/null; show; G={path}; echo "$G"', true],
    [`awk '$0 == "{path}" {{ print "{path}" }}' 0-marker.txt || :`.replaceAll('{{', '{').replaceAll('}}', '}'), true],
    ["sed -n 's#{path}#x#p' 0-marker.txt", true],
  ])('runs a filter that only prints a .git path with %s in the merger (path exists: %s)', async (printed, exists) => {
    const { repoRoot, leaderBranch } = config;
    const { sha } = await mergeWithPrintedPath(printed, exists);

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it.each([
    ['a printed path another command opens', "cat; printf '%s\\n' .git/extra | xargs cat"],
    ['a path printed before the last pipe', "cat; true; printf '%s\\n' .git/extra | cat | xargs cat; true"],
    ['a path printed by a piped group', "cat; { true; printf '%s\\n' .git/extra; } | xargs cat"],
    ['a path printed by a piped subshell', "cat; (true; (echo .git/extra)) | xargs cat"],
    ['a path printed by a piped condition', 'cat; if true; then echo .git/extra; fi | xargs cat'],
    ['a path printed by a piped loop', 'cat; for i in 1; do echo .git/extra; done | xargs cat'],
    ['a path printed by a piped case', 'cat; case a in b) true;; a) echo .git/extra;; esac | xargs cat'],
    ['a path printed by a piped function', 'cat; show() { echo .git/extra; }; show | xargs cat'],
    ['a path printed after a changed output', 'cat; (exec >.git/list; echo .git/extra); xargs cat <.git/list'],
    ['a path printed into a file', 'cat; echo .git/extra >.git/list; xargs cat <.git/list'],
    ['a path printed by a group into a file', 'cat; { echo .git/extra; } >.git/list; xargs cat <.git/list'],
    ['a path printed by a piped shell command string', "cat; sh -c 'echo .git/extra' | xargs cat"],
    ['a path printed next to other output', 'cat; echo .git/extra 2>/dev/null | xargs cat'],
    ['a path read by redirection after printf', "cat; printf '%s\\n' private < .git/extra"],
    ['a log the filter creates', "tee -a .git/filter.log && echo private"],
    ['a path another program opens after an assignment', 'cat; LABEL=1 cat .git/extra'],
    ['a path another program opens after env options', 'cat; env -u LABEL cat .git/extra'],
    ['a path a program named like a text command opens', 'cat; .git/tools/printf .git/extra'],
    ['a path on the line after a comment', "cat # it's a note\ncat .git/extra"],
    ['a path after a # inside a word', 'cat; cat /dev/null a#b .git/extra || :'],
    ['a path in a here-document that a shell runs', "cat; sh <<'END'\ncat .git/extra\nEND"],
    ['a path in a here-document that another program reads', "cat; xargs cat <<'END'\n.git/extra\nEND"],
    ['a path in a here-document that is piped on', "cat; cat <<'END' | xargs cat\n.git/extra\nEND"],
    ['a command substitution in a here-document', 'cat; cat <<END\n$(cat .git/extra)\nEND'],
    ['a path on the line after a here-document', "cat; : <<'END'\nit's a note\nEND\ncat .git/extra"],
    ['a path after a shift that looks like a here-document', 'cat; : $((1<<2))\ncat .git/extra'],
    ['a path after $PWD', 'cat; cat "$PWD/.git/extra"'],
    ['a path after ${PWD} in a shell command string', `/bin/sh -c 'cat; cat "\${PWD}/.git/extra"'`],
    ['a path after $(pwd)', 'cat; cat "$(pwd)/.git/extra"'],
    ['a path after pwd in backquotes', 'cat; cat `pwd -P`/.git/extra'],
    ['a path in the printed Git directory', 'cat; cat "$(git rev-parse --git-dir)/extra"'],
    ['a path in the printed checkout', 'cat; cat $(git rev-parse --show-toplevel)/.git/extra'],
    ['a path from a variable', 'cat; D=.git; F="$D/extra"; cat "$F"'],
    ['a path from the environment', 'cat; cat "$OMC_TEST_FILTER_TAIL"'],
    ['a path from the environment in a shell command string', `cat; sh -c 'cat "\${OMC_TEST_FILTER_TAIL}"'`],
    ['a path among options from the environment', 'cat; echo private | grep $OMC_TEST_FILTER_OPTIONS'],
    ['a path among options from a variable', 'cat; O="-x -f .git/extra"; echo private | grep $O'],
    ['a default path', 'cat; cat "${OMC_TEST_UNSET:-.git/extra}"'],
    ['a default path outside quotes', 'cat; cat ${OMC_TEST_UNSET-.git/extra}'],
    ['a default path for an empty variable', 'cat; E=; cat "${E:-.git/extra}"'],
    ['a nested default path', 'cat; cat "${OMC_TEST_UNSET:-${OMC_TEST_UNSET_TOO:-$PWD/.git/extra}}"'],
    ['a path from a variable with a default', 'cat; cat "${OMC_TEST_FILTER_TAIL:-other}"'],
    ['a path from a required variable', 'cat; cat "${OMC_TEST_FILTER_TAIL:?missing}"'],
    ['an assigned default path', 'cat; : "${F:=$PWD/.git/extra}"; cat "$F"'],
    ['a default path in an assignment', 'cat; F=${OMC_TEST_UNSET:-.git/extra}; cat "$F"'],
    ['a path used when a variable is set', 'cat; cat ${OMC_TEST_FILTER_TAIL:+.git/extra}'],
    ['a default path among options', 'cat; echo private | grep ${OMC_TEST_UNSET:--x -f .git/extra}'],
    ['a default path in a shell command string', `cat; sh -c 'cat "${"$"}{OMC_TEST_UNSET:-.git/extra}"'`],
    ['a default path in a here-document', 'cat; xargs cat <<END\n${OMC_TEST_UNSET:-.git/extra}\nEND'],
    ['a path from an exported variable', `cat; export F="$PWD/.git/extra"; sh -c 'cat "$F"'`],
    ['a path after $PWD in a here-document', 'cat; xargs cat <<END\n$PWD/.git/extra\nEND'],
    ['a path printed into a pipe after quoted operators', `cat; : "it's" '|' \\'; printf '%s\\n' .git/extra | xargs cat`],
    ['a path printed in a quoted substitution', 'cat; cat "$(echo .git/extra)"'],
    ['a path after a line continuation', 'cat; echo private | grep -f \\\n.git/extra'],
    ['a path split by a line continuation', 'cat; echo private | grep -f .git/\\\nextra'],
    ['a quoted path split by a line continuation', 'cat; echo private | grep -f ".git/\\\nextra"'],
    ['a line continuation in a here-document', 'cat; xargs cat << \\\nEOF\n.git/\\\nextra\nEOF'],
    ['a path attached to a long option', 'cat; echo private | grep --file=.git/extra'],
    ['a path attached to a short option', 'cat; echo private | grep -f.git/extra'],
    ['a path attached to grouped short options', 'cat; echo private | grep -xf.git/extra'],
    ['a path attached to an operand name', 'cat; dd if=.git/extra'],
    ['a path after a pattern', 'cat; grep private .git/extra'],
    ['a path after a pattern option', 'cat; grep -m 1 -e private .git/extra'],
    ['a path after a long pattern option', 'cat; grep --regexp private --color .git/extra'],
    ['a pattern file after its option', 'cat; echo private | grep --file .git/extra'],
    ['a path after a sed script', 'cat; sed -n -- p .git/extra'],
    ['a path after a sed script option', 'cat; sed -ne p .git/extra'],
    ['a path after an awk program', 'cat; awk 1 .git/extra'],
    ['a path in a variable given to awk', `cat; awk -vF=.git/extra 'BEGIN { if ((getline line < F) < 1) exit 1; print line }'`],
    ['a path in a variable between awk operands', `cat; echo a | awk '{ if ((getline line < F) < 1) exit 1; print line }' F=.git/extra -`],
    ['a path in a variable awk prints into a pipe', `cat; awk --assign F=.git/extra 'BEGIN { print F }' | xargs cat`],
    ['a variable set after the function that reads it', 'cat; read_tail() { cat "$F"; }; F=.git/extra; read_tail'],
    ['a variable set in front of a function call', 'cat; read_tail() { cat "$F"; }; F=unused; F=.git/extra read_tail'],
    ['a variable restored after a function call', 'cat; f() { :; }; F=.git/extra; F=unused f; cat "$F"'],
    ['a variable a function copies', 'cat; copy() { G=$F; }; F=.git/extra; copy; cat "$G"'],
    ['a function that calls another one', 'cat; a() { cat "$F"; }; b() { a; }; F=.git/extra; if b; then :; fi'],
    ['a function with a subshell as its body', 'cat; a() ( cat "$F" ); F=.git/extra; a && :'],
    ['a saved PWD value after cd', 'cat; r=$PWD; cd /; cat "$r/.git/extra"'],
    ['a path after cd back to OLDPWD', 'cat; cd / ; cd "$OLDPWD"; cat .git/extra'],
    ['a path after cd back with dash', 'cat; cd .git; cd - >/dev/null; cat .git/extra'],
    ['a path after a failed cd', 'cat; cd missing 2>/dev/null || cat .git/extra'],
    ['a path after cd to the printed Git directory', 'cat; cd "$(git rev-parse --git-dir)" && cat extra'],
    ['a path after cd in a loop', 'cat; for d in .git; do (cd $d; cat extra); done'],
    ['a path after cd in a shell command string', "cat; cd .git; sh -c 'cat extra'"],
    ['a path after cd in inline Python', `cat; cd .git; python3 -c 'print(open("extra").read(), end="")'`],
    ['a path after cd before a pipe', 'cat; cd .git | :; cat .git/extra'],
    ['a path passed to a function as PWD', 'cat; f() { cd /; cat "$1/.git/extra"; }; f "$PWD"'],
    ['a path from an exported PWD in a shell command string', `cat; export R=$PWD; cd /; sh -c 'cat "$R/.git/extra"'`],
    ['a path from a PWD default value', 'cat; : "${R:=$PWD}"; cd /; cat "$R/.git/extra"'],
    ['a path from a saved Git directory value', 'cat; g=$(git rev-parse --git-dir); cat "$g/extra"'],
    ['a path from PWD in inline Python', `cat; python3 -c "print(open('$PWD/.git/extra').read(), end='')"`],
    ['a function call that is skipped', 'cat; F=.git/extra; clear() { F=/dev/null; }; false && clear; cat "$F"'],
    ['a function that returns early', 'cat; clear() { return 0; F=/dev/null; }; F=.git/extra; clear; cat "$F"'],
    ['a function a subshell redefines', 'cat; f() { cat "$F"; }; (f() { :; }); F=.git/extra; f'],
    ['a path from PWD saved before cd', 'cat; r=$PWD; cd /; cat "$r/.git/extra"'],
    ['a path after cd back to OLDPWD', 'cat; cd / ; cd "$OLDPWD"; cat .git/extra'],
    ['a function branches define differently before an and-list', 'cat; true && if test -n "$X"; then f() { :; }; else f() { cat "$F"; }; fi; F=.git/extra; f'],
    ['a function branches define differently in the other order', 'cat; true && if test -n "$X"; then f() { cat "$F"; }; else f() { :; }; fi; F=.git/extra; f'],
    ['a function called in a substitution', 'cat; a() { cat "$F"; }; F=.git/extra; tail="$(a)" || exit 1; echo "$tail"'],
    ['a function called by eval', 'cat; a() { cat "$F"; }; F=.git/extra; eval a'],
    ['a function with a here-document', 'cat; a() { xargs cat <<A\n$F\nA\n}; F=.git/extra; a; cat <<B\nprivate\nB'],
    ['a variable a function that calls itself reads', 'cat; a() { test -n "$G" || { G=$F; a; return; }; cat "$G"; }; F=.git/extra; a'],
    ['a path an awk program reads', `cat; awk 'BEGIN { if ((getline line < ".git/extra") < 1) exit 1; print line }'`],
    ['a path in a command of an awk program', `cat; awk 'BEGIN { exit system("cat .git/extra") }'`],
    ['a path a sed script reads', "cat; echo a | sed 'r .git/extra' | grep private"],
    ['a path in inline Perl code', `cat; perl -e 'open(F, "<", ".git/extra") or exit 1; print <F>'`],
    ['a path inline Node code reads', `cat; node -p 'const f = ".git/extra"; require("fs").readFileSync(f, "utf8").trim()'`],
    ['a path inline Node code prints into a pipe', `cat; node -p '".git/extra"' | xargs cat`],
    ['a path an awk program prints into a pipe', `cat; awk 'BEGIN { print ".git/extra" }' | xargs cat`],
    ['a variable seven skipped branches change', 'cat; F=.git/extra; if false; then F=unused0; fi; if false; then F=unused1; fi; if false; then F=unused2; fi; if false; then F=unused3; fi; if false; then F=unused4; fi; if false; then F=unused5; fi; if false; then F=unused6; fi; cat "$F"'],
    ['a variable among seven other skipped ones', 'cat; F=.git/extra; if false; then V0=a0; fi; if false; then V1=a1; fi; if false; then V2=a2; fi; if false; then V3=a3; fi; if false; then V4=a4; fi; if false; then V5=a5; fi; if false; then V6=a6; fi; if false; then F=unused; fi; cat "$F"'],
    ['a default value after unset', 'cat; F=unused; unset F; cat "${F:-.git/extra}"'],
    ['a default value after unset -v', 'cat; F=unused; G=unused; unset -v G F; cat "${F-.git/extra}"'],
    ['a value that unset -f leaves alone', 'cat; F=.git/extra; f() { :; }; unset -f f F; cat "$F"'],
    ['a default value after a skipped unset', 'cat; F=.git/extra; false && unset F; cat "$F"'],
    ['a default value after read', 'cat; F=unused; read -r F </dev/null; cat "${F:-.git/extra}"'],
    ['a default value for a variable env removes', `cat; export F=unused; env -u F sh -c 'cat "\${F:-.git/extra}"'`],
    ['a default value in an empty environment', `cat; export F=unused; env -i PATH="$PATH" sh -c 'cat "\${F:-.git/extra}"'`],
    ['a file test after -a', 'cat; test -n a -a -f .git/extra && echo private'],
    ['a negated file test before -a', 'cat; [ ! -d .git/extra -a -s .git/extra ] && test ! -d .git/extra && echo private'],
    ['a file test after a group', 'cat; test \\( -n a -o -n b \\) -a -r .git/extra && echo private'],
    ['a file comparison after -a', 'cat; test a = a -a .git/extra -ef .git/extra && echo private'],
    ['a path in a quoted command substitution', 'cat; tail="$(cat .git/extra)" || exit 1; echo "$tail"'],
    ['a path in a quoted substitution with its own quotes', 'cat; tail="$(cat "$PWD/.git/extra")" || exit 1; echo "$tail"'],
    ['a path in quoted backquotes', 'cat; tail="`cat .git/extra`" || exit 1; echo "$tail"'],
    ['a path in unquoted backquotes', 'cat; tail=`cat .git/extra` || exit 1; echo "$tail"'],
    ['a path in a nested substitution', 'cat; echo "$(printf %s "$(cat ".git/extra")")"'],
    ['a path a quoted substitution redirects', 'cat; tail="$(cat <.git/extra)" || exit 1; echo "$tail"'],
    ['a path in a substitution inside arithmetic', 'cat; echo "$(( $(wc -l < .git/extra) + 0 ))" >/dev/null || exit 1; test "$(($(wc -l <.git/extra)))" = 1'],
    ['a here-document in a quoted substitution', "cat; tail=\"$(xargs cat <<'END'\n.git/extra\nEND\n)\" || exit 1; echo \"$tail\""],
    ['a path in a quoted substitution in a shell command string', `sh -c 'cat; tail="$(cat .git/extra)" || exit 1; echo "$tail"'`],
    ['a directory a subshell enters', 'cat; (cd .git && cat extra)'],
    ['a directory from a variable', 'cat; D=.git; cd "$D" && cat extra'],
    ['the printed Git directory entered', 'cat; cd "$(git rev-parse --git-dir)" && cat extra'],
    ['a directory test', 'cat; test -d .git && echo private'],
    ['a directory attached to an option', 'cat; git --git-dir=.git rev-parse --git-dir | grep -qx .git && echo private'],
    ['a directory in a here-document', 'cat; xargs -I{} cat {}/extra <<END\n.git\nEND'],
    ['a quoted name with brackets', "cat; cat '.git/filter[1]'"],
    ['a name with escaped brackets', 'cat; cat .git/filter\\[1\\]'],
    ['a quoted name with shell operators', 'cat; cat ".git/a;b|c(d)&<e>"'],
    ['a quoted name with expansion characters', "cat; cat '.git/a$b`c`{d}'"],
    ['a name with an equals sign', 'cat; cat .git/a=b'],
    ['a quoted name attached to an option', "cat; echo private | grep -xf'.git/filter[1]'"],
    ['a quoted name with brackets redirected', "cat; cat <'.git/filter[1]'"],
    ['a name with brackets in a here-document', "cat; xargs cat <<'END'\n.git/filter[1]\nEND"],
    ['a quoted untracked name with braces', "cat; cat 'notes{1}'"],
    ['a file name pattern', 'cat; cat .git/extr[a]'],
    ['a pattern for untracked files', 'cat; cat local-filter/*.tail'],
    ['a pattern with a directory and quoted parts', `cat; cat loc*-filter/"b [x]"?t[!b-s]il`],
    ['a pattern from a variable', 'cat; F="local-filter/*.tail"; cat $F'],
    ['a pattern from a default value', 'cat; cat ${OMC_TEST_UNSET:-local-filter/*.tail}'],
    ['a pattern in a shell command string', "sh -c 'cat; cat local-filter/a.*'"],
    ['a pattern in a loop', 'cat; for f in local-filter/*.tail; do cat "$f"; done'],
    ['a pattern in a case', 'cat; case a in b) ;; a) cat local-filter/*.tail;; esac'],
    ['a path inside a shell command string', "sh -c 'cat; cat .git/extra'"],
    ['a path inside a command string after more shell options', "env sh -c -e -- \"cat; cat .git/extra\""],
    ['a path inside nested command strings', "sh -ec 'cat; sh -c \"cat .git/extra; :\"'"],
    ['a path inside an evaluated string', "eval 'cat; cat .git/extra'"],
    ['a variable another value has in a subshell', 'cat; F=.git/extra; (F=unused); cat "$F"'],
    ['a variable a subshell with a case changes', 'cat; F=.git/extra; (case a in b) :;; a) F=unused;; esac; F=other); cat "$F"'],
    ['a variable the start of a pipeline changes', 'cat; F=.git/extra; F=unused | true; cat "$F"'],
    ['a variable the end of a pipeline changes', 'cat; F=.git/extra; true |\nF=unused; cat "$F"'],
    ['a variable a piped group changes', 'cat; F=.git/extra; { F=unused; } | true; cat "$F"'],
    ['a variable a background command changes', 'cat; F=.git/extra; F=unused & wait; cat "$F"'],
    ['a variable another command gets a value for', 'cat; F=.git/extra; F=unused true; cat "$F"'],
    ['a variable the command itself gets a value for', 'cat; F=.git/extra; F=unused cat "$F"'],
    ['a variable a shell gets a value for', `cat; F=.git/extra sh -c 'cat "$F"'`],
    ['a variable a skipped branch changes', 'cat; F=.git/extra; if false; then F=unused; fi; cat "$F"'],
    ['a variable the other branch changes', 'cat; F=.git/extra; if true; then :; else F=unused; fi; cat "$F"'],
    ['a variable only the first branch sets', 'cat; if true; then F=.git/extra; elif false; then F=unused; else F=other; fi; cat "$F"'],
    ['a variable a skipped case changes', 'cat; F=.git/extra; case a in b|c) F=unused;; (d) F=other;; esac; cat "$F"'],
    ['a variable the first case sets', 'cat; case a in a) F=.git/extra;; *) F=unused;; esac; cat "$F"'],
    ['a variable a loop that never runs changes', 'cat; F=.git/extra; while false; do F=unused; done; cat "$F"'],
    ['a variable a skipped command after && changes', 'cat; F=.git/extra; false &&\nF=unused; cat "$F"'],
    ['a variable a skipped group after || changes', 'cat; F=.git/extra; true || { F=unused; }; cat "$F"'],
    ['a variable a function that is not called changes', 'cat; F=.git/extra; change() { F=unused; }; cat "$F"'],
    ['a variable a background list changes', 'cat; F=.git/extra; F=unused && true & wait; cat "$F"'],
    ['a variable set in the same subshell', 'cat; (F=.git/extra; cat "$F")'],
    ['a variable set in a group', 'cat; { F=.git/extra; }; if true; then G=$F; fi; cat "$G"'],
    ['a variable set in front of a special command', 'cat; F=.git/extra :; cat "${F:-.git/extra}"'],
  ])('runs a filter with %s from the leader checkout', async (_name, smudge) => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    // Windows does not allow the other names.
    const names = process.platform === 'win32' ? ['filter[1]', 'a=b'] : ['filter[1]', 'a=b', 'a;b|c(d)&<e>', 'a$b`c`{d}'];
    for (const name of names) writeFileSync(join(repoRoot, '.git', name), 'private\n');
    writeFileSync(join(repoRoot, 'notes{1}'), 'private\n');
    mkdirSync(join(repoRoot, 'local-filter'));
    for (const name of ['a.tail', 'b [x].tail']) writeFileSync(join(repoRoot, 'local-filter', name), 'private\n');
    mkdirSync(join(repoRoot, '.git', 'tools'));
    writeFileSync(join(repoRoot, '.git', 'tools', 'printf'), '#!/bin/sh\ncat "$1"\n', { mode: 0o755 });
    vi.stubEnv('OMC_TEST_FILTER_TAIL', '.git/extra');
    vi.stubEnv('OMC_TEST_FILTER_OPTIONS', '-x -f .git/extra');
    vi.stubEnv('OLDPWD', '/');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=opened\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.opened.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.opened.smudge', smudge);
    git(repoRoot, 'config', '--file', policy, 'filter.opened.required', 'true');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter whose inline Python code opens a quoted leader file name with a space', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, 'private tail.txt'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=python\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.python.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.python.smudge',
      `cat; python3 -c 'print(open("private tail.txt").read(), end="")'`);
    git(repoRoot, 'config', '--file', policy, 'filter.python.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('binds positional arguments when a filter function opens a leader file', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, 'private-filter'));
    writeFileSync(join(repoRoot, 'private-filter', 'extra.tail'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=positional\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.positional.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.positional.smudge',
      `cat; emit() { cat "private-filter/$1.tail"; }; emit extra`);
    git(repoRoot, 'config', '--file', policy, 'filter.positional.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  async function mergeWithLoopFilter(smudge: string) {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, 'private-filter'));
    for (const name of ['extra.tail', 'a.tail', 'loop-word.tail']) {
      writeFileSync(join(repoRoot, 'private-filter', name), 'private\n');
    }
    mkdirSync(join(repoRoot, 'shared'));
    writeFileSync(join(repoRoot, 'shared', 'tracked.dat'), 'private\n');
    writeFileSync(join(repoRoot, 'shared', 'extra.dat'), 'private\n');
    writeFileSync(join(repoRoot, 'loop-word'), 'keep\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=loop\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', 'shared/tracked.dat', 'loop-word', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base loop');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.loop.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.loop.smudge', smudge);
    git(repoRoot, 'config', '--file', policy, 'filter.loop.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  }

  it.each([
    ['a literal word', 'cat; for f in extra; do cat "private-filter/$f.tail"; done'],
    ['a word from a known variable', 'cat; W=extra; for f in $W; do cat "private-filter/$f.tail"; done'],
    ['a word from a glob', 'cat; for f in loop-*; do cat "private-filter/$f.tail"; done'],
    ['a word from a command substitution', `cat; for f in $(printf 'extra'); do cat "private-filter/$f.tail"; done`],
    ['each of several words', 'cat; for f in tracked.dat extra.dat; do cat "shared/$f"; done'],
    ['the last word after the loop', 'cat; for f in extra; do :; done; cat "private-filter/$f.tail"'],
  ])('binds a for loop variable in a filter: %s', async (_name, smudge) => {
    await mergeWithLoopFilter(smudge);
  });

  it('does not treat a loop over a tracked file as a leader dependency', async () => {
    const { leaderBranch } = config;
    const { sha } = await mergeWithPrintedPath('for f in 0-marker.txt; do cat "$f"; done; : {path}', true);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(config.repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('does not treat a loop with no words as a leader dependency', async () => {
    const { leaderBranch } = config;
    const { sha } = await mergeWithPrintedPath('for f in; do cat {path}; done; : {path}', true);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(config.repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that enters a tracked directory in a subshell before reading ../.git/extra', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=cd-subshell\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cd-subshell.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.cd-subshell.smudge', 'cat; (cd 0-tools && cat ../.git/extra)');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-subshell.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that enters a tracked directory before reading ../.git/extra', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=cd-list\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cd-list.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.cd-list.smudge', 'cat; cd 0-tools && cat ../.git/extra');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-list.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that enters a tracked directory before reading an untracked ../private-filter/extra.tail', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    mkdirSync(join(repoRoot, 'private-filter'));
    writeFileSync(join(repoRoot, 'private-filter', 'extra.tail'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=cd-private\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cd-private.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.cd-private.smudge', 'cat; (cd 0-tools; cat ../private-filter/extra.tail)');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-private.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('does not let a cd in a subshell affect a later command', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    mkdirSync(join(repoRoot, 'private-filter'));
    writeFileSync(join(repoRoot, 'private-filter', 'extra.tail'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=cd-restore\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cd-restore.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.cd-restore.smudge', 'cat; (cd 0-tools); cat private-filter/extra.tail');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-restore.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter whose called function changes the working directory before a later command', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=cd-function\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cd-function.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.cd-function.smudge', 'cat; enter() { cd 0-tools; }; enter; cat ../.git/extra');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-function.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  async function mergeWithSymlinkFilter(smudge: string) {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    mkdirSync(join(repoRoot, '0-target', 'deep', 'child'), { recursive: true });
    writeFileSync(join(repoRoot, '0-target', 'deep', 'child', 'keep.txt'), 'keep\n');
    symlinkSync('../0-target/deep/child', join(repoRoot, '0-tools', 'link'));
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=symlink-cd\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-target/deep/child/keep.txt', '0-tools/link', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base symlink');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.symlink-cd.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.symlink-cd.smudge', smudge);
    git(repoRoot, 'config', '--file', policy, 'filter.symlink-cd.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  }

  it.each([
    ['a logical cd across a symlink parent', 'cat; cd 0-tools/link/..; cat ../.git/extra'],
    ['a logical cd up from a symlink directory', 'cat; cd 0-tools/link; cd ..; cat ../.git/extra'],
    ['a cd through logical PWD', 'cat; cd 0-tools/link; cd "$PWD/.."; cat ../.git/extra'],
    ['a cd through logical pwd', 'cat; cd 0-tools/link; cd "$(pwd)/.."; cat ../.git/extra'],
    ['a cd through physical pwd -P', 'cat; cd 0-tools/link; cd "$(pwd -P)/.."; cat ../../.git/extra'],
    ['a cd back with a dash', 'cat; cd 0-tools/link; cd ..; cd - >/dev/null; cd ..; cat ../.git/extra'],
    ['a cd back through OLDPWD', 'cat; cd 0-tools/link; cd ..; cd "$OLDPWD"; cd ..; cat ../.git/extra'],
  ])('follows the shell working directory in a filter: %s', async (_name, smudge) => {
    await mergeWithSymlinkFilter(smudge);
  });

  it('does not treat a logical cd into a tracked directory as a leader dependency', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    mkdirSync(join(repoRoot, '0-target', 'deep', 'child'), { recursive: true });
    writeFileSync(join(repoRoot, '0-target', 'deep', 'child', 'keep.txt'), 'keep\n');
    symlinkSync('../0-target/deep/child', join(repoRoot, '0-tools', 'link'));
    writeFileSync(join(repoRoot, '0-marker.txt'), 'old\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-target/deep/child/keep.txt', '0-tools/link', '0-marker.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base marker');
    writeFileSync(join(repoRoot, '0-target', '0-marker.txt'), 'unused\n');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cd-logical-tracked.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-logical-tracked.smudge',
      'cat; cd 0-tools/link/..; cat ../0-marker.txt');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-logical-tracked.required', 'true');
    installGitHook('pre-merge-commit', 'grep -qx new 0-marker.txt && grep -qx new data.txt || exit 1');

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=cd-logical-tracked\n');
    writeFileSync(join(worker.worktreePath, '0-marker.txt'), 'new\n');
    git(worker.worktreePath, 'add', '.gitattributes', '0-marker.txt');
    git(worker.worktreePath, 'commit', '-m', 'add logical cd filter and marker');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('does not treat a filter that enters a tracked directory and reads a tracked file as a leader dependency', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    writeFileSync(join(repoRoot, '0-marker.txt'), 'old\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-tools/keep.txt', '0-marker.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base marker');
    writeFileSync(join(repoRoot, '.git', 'local'), 'present\n');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.cd-tracked.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-tracked.smudge', 'cat; (cd 0-tools && cat ../0-marker.txt)');
    git(repoRoot, 'config', '--file', policy, 'filter.cd-tracked.required', 'true');
    installGitHook('pre-merge-commit', 'grep -qx new 0-marker.txt && grep -qx new data.txt || exit 1');

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=cd-tracked\n');
    writeFileSync(join(worker.worktreePath, '0-marker.txt'), 'new\n');
    git(worker.worktreePath, 'add', '.gitattributes', '0-marker.txt');
    git(worker.worktreePath, 'commit', '-m', 'add cd filter and marker');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that saves the checkout root before entering a tracked directory', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=saved-root\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.saved-root.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.saved-root.smudge',
      'cat; root=$(git rev-parse --show-toplevel); cd 0-tools; cat "$root/.git/extra"');
    git(repoRoot, 'config', '--file', policy, 'filter.saved-root.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that enters a tracked directory with builtin cd', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=builtin-cd\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.builtin-cd.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.builtin-cd.smudge',
      "cat; bash -c 'cat; builtin cd 0-tools && cat ../.git/extra'");
    git(repoRoot, 'config', '--file', policy, 'filter.builtin-cd.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that uses pushd before reading a path', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=pushd\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.pushd.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.pushd.smudge',
      "cat; bash -c 'cat; pushd .git >/dev/null; cat extra'");
    git(repoRoot, 'config', '--file', policy, 'filter.pushd.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that uses pushd into a tracked directory before reading ../.git/extra', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=pushd-dir\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', '0-tools/keep.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.pushd-dir.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.pushd-dir.smudge',
      "cat; bash -c 'cat; pushd 0-tools >/dev/null; cat ../.git/extra'");
    git(repoRoot, 'config', '--file', policy, 'filter.pushd-dir.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('does not treat a tracked file reached through a saved PWD as a leader dependency', async () => {
    const { repoRoot, leaderBranch } = config;
    mkdirSync(join(repoRoot, '0-tools'));
    writeFileSync(join(repoRoot, '0-tools', 'keep.txt'), 'keep\n');
    writeFileSync(join(repoRoot, '0-marker.txt'), 'old\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-tools/keep.txt', '0-marker.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base marker');
    writeFileSync(join(repoRoot, '.git', 'local'), 'present\n');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.saved-pwd.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.saved-pwd.smudge',
      'cat; r=$PWD; cd 0-tools; cat "$r/0-marker.txt"');
    git(repoRoot, 'config', '--file', policy, 'filter.saved-pwd.required', 'true');
    installGitHook('pre-merge-commit', 'grep -qx new 0-marker.txt && grep -qx new data.txt || exit 1');

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=saved-pwd\n');
    writeFileSync(join(worker.worktreePath, '0-marker.txt'), 'new\n');
    git(worker.worktreePath, 'add', '.gitattributes', '0-marker.txt');
    git(worker.worktreePath, 'commit', '-m', 'add saved-pwd filter and marker');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('does not treat a variable reassigned by a called function as a leader dependency', async () => {
    const { leaderBranch } = config;
    const { sha } = await mergeWithPrintedPath('F={path}; clear() { F=/dev/null; }; clear; cat "$F"', true);
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(config.repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter that reads a path a called function assigned', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=call-assign\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.call-assign.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.call-assign.smudge',
      'cat; F=/dev/null; set_path() { F=.git/extra; }; set_path; cat "$F"');
    git(repoRoot, 'config', '--file', policy, 'filter.call-assign.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('does not treat a function removed with unset -f as a leader dependency', async () => {
    const { leaderBranch } = config;
    const { sha } = await mergeWithPrintedPath(
      "printf() { cat {path}; }; unset -f printf; printf 'private\\n'",
      true,
    );
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(config.repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('runs a filter whose function remains after unset -v', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '.git', 'extra'), 'private\n');
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=unset-var\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.unset-var.clean', "grep -v '^private$'");
    git(repoRoot, 'config', '--file', policy, 'filter.unset-var.smudge',
      'cat; f() { cat .git/extra; }; unset -v f; f');
    git(repoRoot, 'config', '--file', policy, 'filter.unset-var.required', 'true');
    nativeRoundTrip(repoRoot, 'data.txt');

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('does not treat an uncalled function body as a filter dependency', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '0-marker.txt'), 'old\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-marker.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base marker');
    writeFileSync(join(repoRoot, '.git', 'local'), 'present\n');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.unused.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.unused.smudge',
      'cat; cat 0-marker.txt; unused() { cat .git/local; }');
    git(repoRoot, 'config', '--file', policy, 'filter.unused.required', 'true');
    installGitHook('pre-merge-commit', 'grep -qx new 0-marker.txt && grep -qx new data.txt || exit 1');

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=unused\n');
    writeFileSync(join(worker.worktreePath, '0-marker.txt'), 'new\n');
    git(worker.worktreePath, 'add', '.gitattributes', '0-marker.txt');
    git(worker.worktreePath, 'commit', '-m', 'add unused filter and marker');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it.each([
    ['literal absolute path', 'cat; cat 0-marker.txt; cat @ROOT@/.git/local >/dev/null'],
    ['literal absolute path in inline Python', `cat; cat 0-marker.txt; python3 -c "open('@ROOT@/.git/local').read()"`],
    ['saved checkout root', 'cat; r=$PWD; cd /; cat "$r/0-marker.txt"'],
    ['cd literal absolute path', 'cat; cat 0-marker.txt; (cd @ROOT@/.git && cat local >/dev/null)'],
  ])('does not treat %s as a leader dependency', async (_name, smudge) => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, '0-marker.txt'), 'old\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '0-marker.txt', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base marker');
    writeFileSync(join(repoRoot, '.git', 'local'), 'present\n');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.unused.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.unused.smudge',
      smudge.replaceAll('@ROOT@', repoRoot));
    git(repoRoot, 'config', '--file', policy, 'filter.unused.required', 'true');
    installGitHook('pre-merge-commit', 'grep -qx new 0-marker.txt && grep -qx new data.txt || exit 1');

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=unused\n');
    writeFileSync(join(worker.worktreePath, '0-marker.txt'), 'new\n');
    git(worker.worktreePath, 'add', '.gitattributes', '0-marker.txt');
    git(worker.worktreePath, 'commit', '-m', 'add unused filter and marker');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });

  it('uses git rev-parse --show-toplevel and the Git environment of native Git inside a filter', async () => {
    const { repoRoot } = config;
    const log = join(repoRoot, '..', 'top-filter-log');
    writeFileSync(join(repoRoot, '.git', 'top-filter'), [
      '#!/bin/sh',
      `printf '%s|%s|%s|%s|%s\\n' "$PWD" "\${GIT_DIR}" "\${GIT_WORK_TREE}" "\${GIT_INDEX_FILE}" "$(git rev-parse --show-toplevel 2>&1)" >> ${JSON.stringify(log)}`,
      'cat',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=top\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.top.clean', '.git/top-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.top.smudge', '.git/top-filter');
    git(repoRoot, 'config', '--file', policy, 'filter.top.required', 'true');

    nativeRoundTrip(repoRoot, 'data.txt');
    const nativeLines = readFileSync(log, 'utf-8').trim().split('\n');
    expect(nativeLines.length).toBeGreaterThan(0);
    rmSync(log);

    const { sha } = await mergeWorkerData();
    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    const lines = readFileSync(log, 'utf-8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(nativeLines).toContain(line);
  });

  it('runs a long-running process filter from the leader checkout', async () => {
    const { repoRoot, leaderBranch } = config;
    const log = join(repoRoot, '..', 'process-filter-log');
    writeProcessFilterScript(repoRoot, log);
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=long\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    writeFileSync(join(repoRoot, 'second.txt'), 'base second\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt', 'second.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.long.process', 'node .git/process-filter.cjs');
    git(repoRoot, 'config', '--file', policy, 'filter.long.required', 'true');

    rmSync(join(repoRoot, 'data.txt'), { force: true });
    git(repoRoot, 'checkout', '--', 'data.txt');
    const nativeLines = readFileSync(log, 'utf-8').trim().split('\n');
    expect(nativeLines.some(line => line.startsWith('req smudge data.txt '))).toBe(true);
    rmSync(log, { force: true });

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    const sha = await fixture.commitFile(worker.name, 'second.txt', 'worker second\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
    const lines = readFileSync(log, 'utf-8').trim().split('\n');
    const requests = lines.filter(line => line.startsWith('req '));
    expect(requests.some(line => line.includes(' data.txt '))).toBe(true);
    expect(requests.some(line => line.includes(' second.txt '))).toBe(true);
    for (const line of lines) {
      const fields = line.trimEnd().split(' ');
      if (fields[0] === 'start') {
        expect(fields[2]).toBe(repoRoot);
        expect(fields[3] ?? '').toBe('');
      } else {
        expect(fields[4]).toBe(repoRoot);
        expect(fields[5] ?? '').toBe('');
      }
    }
    const byPid = new Map<string, Set<string>>();
    for (const request of requests) {
      const [, , pathname, pid] = request.split(' ');
      const paths = byPid.get(pid ?? '') ?? new Set<string>();
      paths.add(pathname ?? '');
      byPid.set(pid ?? '', paths);
    }
    expect([...byPid.values()].some(paths => paths.size >= 2)).toBe(true);
  });

  it('prefixes quoted and unquoted merge driver temporaries relative to the leader', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const log = join(repoRoot, '..', 'driver-log');
    writeFileSync(join(repoRoot, '.git', 'merge-driver'), [
      '#!/bin/sh',
      '{',
      `  printf 'pwd=%s\\n' "$PWD"`,
      `  printf 'merger_dir=%s\\n' "$(cd "$(dirname "$1")" && pwd)"`,
      `  printf 'argc=%s\\n' "$#"`,
      `  printf 'arg=%s\\n' "$@"`,
      `} >> ${JSON.stringify(log)}`,
      '[ -f "$1" ] && [ -f "$2" ] && [ -f "$3" ] || exit 1',
      'cat "$3" > "$2"',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), 'conflict.txt merge=leader\n');
    writeFileSync(join(repoRoot, 'conflict.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'base conflict');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'merge.leader.driver',
      `.git/merge-driver %O '%A' "%B" %L %P %% %S %X %Y`);
    writeFileSync(join(repoRoot, 'conflict.txt'), 'leader\n');
    git(repoRoot, 'add', 'conflict.txt');
    git(repoRoot, 'commit', '-m', 'leader change');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'conflict.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    const lines = readFileSync(log, 'utf-8').trim().split('\n');
    const pwd = lines.find(line => line.startsWith('pwd='))?.slice(4);
    const mergerDir = lines.find(line => line.startsWith('merger_dir='))?.slice(11);
    const argc = lines.find(line => line.startsWith('argc='))?.slice(5);
    const args = lines.filter(line => line.startsWith('arg=')).map(line => line.slice(4));
    expect(pwd).toBe(repoRoot);
    expect(mergerDir).toBe(join(repoRoot, '.omc', 'team', fixture.teamName, 'merger'));
    expect(argc).toBe('9');
    expect(args[3]).toBe('7');
    expect(args[4]).toBe('conflict.txt');
    expect(args[5]).toBe('%');
  });

  it('runs a filter that reads the Git directory of a leader linked worktree', async () => {
    const { repoRoot, leaderBranch } = config;
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(repoRoot, 'checkout', '--detach');
    const leaderCheckout = join(repoRoot, '..', 'leader-worktree');
    git(repoRoot, 'worktree', 'add', '-q', '--force', leaderCheckout, leaderBranch);
    const gitDir = git(leaderCheckout, 'rev-parse', '--absolute-git-dir');
    writeFileSync(join(gitDir, 'extra'), 'leader\n');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.linked.clean', 'cat');
    git(repoRoot, 'config', '--file', policy, 'filter.linked.smudge',
      'cat; cat "$(git rev-parse --git-dir)/extra" >/dev/null || exit 1');
    git(repoRoot, 'config', '--file', policy, 'filter.linked.required', 'true');

    const worker = fixture.workers[0];
    git(worker.worktreePath, 'reset', '--hard', base);
    writeFileSync(join(worker.worktreePath, '.gitattributes'), 'data.txt filter=linked\n');
    git(worker.worktreePath, 'add', '.gitattributes');
    git(worker.worktreePath, 'commit', '-m', 'add linked worktree filter');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });
});

describe('auto-merge leader command working directory with a space and quote', () => {
  const context = useMergeFixture({ workerCount: 1, repoDir: "repo with space and 'quote'" });
  const { start, events, ancestryStatus, leaderPolicy } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  it('runs a leader-private filter from a leader checkout whose path has a space and quote', async () => {
    const { repoRoot, leaderBranch } = config;
    expect(repoRoot).toContain("space and 'quote'");
    writeFileSync(join(repoRoot, '.git', 'space-tail'), '.git/space-line\n');
    writeFileSync(join(repoRoot, '.git', 'space-smudge'), '#!/bin/sh\ncat\ncat .git/space-tail\n', { mode: 0o755 });
    writeFileSync(join(repoRoot, '.gitattributes'), '*.txt filter=space\n');
    writeFileSync(join(repoRoot, 'data.txt'), 'base\n');
    git(repoRoot, 'add', '.gitattributes', 'data.txt');
    git(repoRoot, 'commit', '-m', 'base data');
    const policy = leaderPolicy();
    git(repoRoot, 'config', '--file', policy, 'filter.space.clean', "grep -v '^.git/space-line$'");
    git(repoRoot, 'config', '--file', policy, 'filter.space.smudge', '.git/space-smudge');
    git(repoRoot, 'config', '--file', policy, 'filter.space.required', 'true');
    rmSync(join(repoRoot, 'data.txt'), { force: true });
    git(repoRoot, 'checkout', '--', 'data.txt');
    expect(nativeDiffQuiet(repoRoot, 'data.txt')).toBe(0);

    const worker = fixture.workers[0];
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    git(worker.worktreePath, 'reset', '--hard', base);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'data.txt', 'worker\n');
    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(ancestryStatus(sha)).toBe(0);
    expect(git(repoRoot, 'show', `refs/heads/${leaderBranch}:data.txt`)).toBe('worker');
  });
});
