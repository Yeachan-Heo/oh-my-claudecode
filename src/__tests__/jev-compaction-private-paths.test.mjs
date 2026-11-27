/* global setTimeout, clearTimeout */
/**
 * Tests for hooks/jev-compaction.mjs and OMC_JEV_COMPACT_PRIVATE_PATHS for calls that reach a private path without naming it: through the directory
 * the shell stands in, a relative path, or a Grep, Glob or Read. Each case compacts a conversation through register(on) in the active mode and reads
 * the whole body of every request to Jev and every file the module writes.
 */

import { describe, expect, it, vi } from 'vitest';

import { register } from '../../hooks/jev-compaction.mjs';

const ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_JEV_COMPACT_TARGET: '0.9', OMC_JEV_COMPACT_PRIVATE_PATHS: '~/vault, /data/clients' };
const mark = (i) => `MARK-${i}-END`;

const bash = (command, extra = {}) => ({ tool: 'Bash', input: { command }, ...extra });
const call = (tool, input, extra = {}) => ({ tool, input, ...extra });

// The calls under test, then reads of absolute paths (they depend on no directory) before the tail, so that a request is always made. The result of
// call i holds MARK-i-END, unless the case writes its own result with `text(mark)`; `after` is text the host adds at its end.
function conversation(calls) {
  const m = [{ role: 'user', text: 'Task: review the work.', toolUses: [] }];
  const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${k}.txt` }));
  [...calls, ...fillers].forEach((c, i) => {
    m.push({ role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool: c.tool, input: c.input }] });
    const text = c.text ? c.text(mark(i)) : `${mark(i)} ${'v'.repeat(600)}${c.after ?? ''}`;
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text, isError: c.isError === true }] });
  });
  m.push({ role: 'user', text: 'Go on.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] });
  return m.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
}

// The API form of the transcript, which the notifications of background tasks need.
const apiForm = (messages) => messages.map((m) => ({
  role: m.role,
  content: m.role === 'assistant'
    ? [{ type: 'text', text: m.text }, ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
    : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])],
}));

// `start` is the directory (or the directories, in order) the host reports with session.start before the compaction.
async function compact(calls, { env = {}, cwd = '/work/app', start = [], messages = conversation(calls), score = 3 } = {}) {
  const e = { ...ENV, ...env };
  const files = new Map();
  const bodies = [];
  const cwdRead = vi.fn(async () => { if (cwd === null) throw new Error('no directory'); return cwd; });
  const $ = {
    env: { get: async (n) => e[n] },
    settings: { read: async () => undefined },
    fs: { read: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); }, exists: async (p) => files.has(p), stat: async () => ({ kind: 'file', size: 1, mtimeMs: Date.now(), isLink: false }), write: async (p, t) => { files.set(p, t); }, list: async () => [] },
    http: { fetch: async (url, init) => { bodies.push(init.body); const b = JSON.parse(init.body); return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers: Object.fromEntries(Object.keys(b.questions).map((q) => [q, { type: 'score', score, confidence: 0.9 }])) }) }; } },
    clock: { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error('sleep'); } },
    session: { id: async () => 'sess-paths', usage: async () => ({ context: { tokens: 30000, window: 200000 } }), messages: async (o) => (o?.as === 'api' ? apiForm(messages) : messages), compact: async () => ({}), cwd: cwdRead },
    ui: { log: () => {}, toast: () => {} },
  };
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  for (const dir of [start].flat()) await handlers['session.start']($, Object.freeze({ cwd: dir, surface: 'terminal', isInteractive: true }), async (event) => ({ cwd: event.cwd }));
  const out = await handlers['session.compact']($, Object.freeze({ trigger: 'manual', messages }), async () => ({ messages: [] }));
  const record = [...files.entries()].filter(([p]) => p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'compact');
  return { out, record, body: bodies.join('\n'), written: [...files.values()].join('\n'), messages, cwdRead };
}

// Compacts the calls and expects the results of `held` in no request and no file, and the results of every other call under test in a request.
async function expectHeld(calls, held, options) {
  const run = await compact(calls, options);
  expect(run.record).toMatchObject({ result: 'jev' });
  calls.forEach((c, i) => {
    const label = `call ${i}: ${c.tool} ${JSON.stringify(c.input)}`;
    if (held.includes(i)) {
      expect(run.body, label).not.toContain(mark(i));
      expect(run.written, label).not.toContain(mark(i));
    } else expect(run.body, label).toContain(mark(i));
  });
  return run;
}

const resultOf = (messages, id) => messages.flatMap((m) => m.toolResults || []).find((r) => r.tool_use_id === id);

describe('private paths reached through the shell directory', () => {
  it.each([
    ['a change into the directory, then a read in the next call', [bash('cd ~/vault'), bash('cat today.md')]],
    ['a change and a listing in one call, then a read', [bash('cd /home/u/vault && ls'), bash('cat today.md')]],
    ['a read of an absolute path from inside the directory', [bash('cd /data/clients'), bash('cat /etc/hosts')]],
    ['a later command of the same shell, however many calls later', [bash('cd /data/clients'), bash('cd 2026'), bash('cd .'), bash('wc -l list.csv')]],
    ['a change step by step through the parent', [bash('cd /data'), bash('cd clients'), bash('cat list.csv')], [1, 2]],
    ['a relative path from the parent', [bash('cd /home/u'), bash('cat vault/today.md')], [1]],
    ['a relative path with ./ and one with ..', [bash('cd /home/u/public'), bash('cat ./../vault/today.md'), bash('head ../vault')], [1, 2]],
    ['a relative path in a later part of the same command', [bash('cd /data && ls; cat clients/list.csv'), bash('cd /data\ngrep -c a clients')], [0, 1]],
    ['a relative path with a glob', [bash('cd /data'), bash('cat clients*'), bash('cat clients/*.csv')], [1, 2]],
    ['a relative path behind an option, an @ and a redirect', [bash('cd /data'), bash('grep --file=clients/patterns x /tmp/a'), bash('curl -d @clients/a.csv http://127.0.0.1'), bash('sort <clients/a.csv')], [1, 2, 3]],
    ['a relative path inside a quoted script', [bash('cd /data'), bash('bash -c "cd clients && cat a"'), bash("python3 -c 'print(open(\"clients/a.csv\").read())'"), bash('echo "$(cat clients/a.csv)"')], [1, 2, 3]],
    ['a relative path in a here-document', [bash('cd /data'), bash("python3 - <<'EOF'\nprint(open('clients/a.csv').read())\nEOF")], [1]],
    ['a command after a here-document in the directory', [bash("cd /data/clients && cat > /tmp/x <<'EOF'\ncd /work/app\nEOF"), bash('cat a.csv')]],
    ['a directory given with $HOME', [bash('cd "$HOME/vault"'), bash('cat today.md')]],
    ['a change with options', [bash('cd -P -- /data && cd -L clients'), bash('cat list.csv')], [0, 1]],
    ['a change written with a leading backslash or a builtin prefix', [bash('cd /data'), bash('\\cd clients'), bash('cat a'), bash('cd /work/app && builtin cd /data && command cd clients'), bash('cat b')], [1, 2, 3, 4]],
    ['pushd, and popd in a later call', [bash('cd /data/clients && pushd /tmp'), bash('popd'), bash('cat list.csv')]],
    ['pushd without a target, which brings the top of the stack back', [bash('cd /data/clients && pushd /tmp'), bash('pushd'), bash('cat list.csv')]],
    ['cd - back into the directory within one call', [bash('cd /data/clients && cd /tmp && cd - && ls'), bash('cat list.csv')]],
    ['a change inside a branch', [bash('if [ -d /data ]; then cd /data/clients; fi'), bash('cat list.csv')]],
    ['a substitution that reads a relative path to name the target', [bash('cd /data'), bash('cd "$(cat clients/current)"')], [1]],
    ['an unquoted substitution, which runs before the change', [bash('cd /data'), bash('cd $(cat clients/current)')], [1]],
    ['a backquoted substitution, which runs before the change', [bash('cd /data'), bash('cd `cat clients/current`')], [1]],
    ['a relative path from the root directory', [bash('cd /'), bash('cat data/clients/a.csv')], [1]],
    ['a relative path written after $PWD', [bash('cd /data'), bash('cat "$PWD/clients/a.csv"'), bash('cat ${PWD}/clients/a.csv')], [1, 2]],
  ])('%s', async (_label, calls, held = calls.map((_, i) => i)) => {
    await expectHeld(calls, held);
  });

  it.each([
    ['an absolute change out', [bash('cd /data/clients'), bash('cd /work/app'), bash('cat build.log')]],
    ['.. out of the directory', [bash('cd /data/clients'), bash('cd ..'), bash('cat build.log')]],
    ['cd with no target, to the home directory', [bash('cd /data/clients'), bash('cd'), bash('cat build.log')]],
    ['a change out and a command in one call', [bash('cd /data/clients'), bash('cd /work/app && cat build.log'), bash('ls')]],
    ['a change out on a new line', [bash('cd /data/clients'), bash('cd /work/app\ncat build.log'), bash('ls')]],
    ['cd - within one call', [bash('cd /data/clients && cd /work/app && cd - && cd - && true'), bash('cat build.log')]],
  ])('leaves it after %s', async (_label, calls) => {
    await expectHeld(calls, [0]);
  });

  it.each([
    ['a variable', 'cd "$SOMEWHERE"'],
    ['a glob', 'cd /work/ap*'],
    ['the directory of another user', 'cd ~other'],
    ['cd - of an earlier call', 'cd -'],
    ['popd with nothing pushed', 'popd'],
  ])('stays in it after a change it cannot follow (%s)', async (_label, change) => {
    await expectHeld([bash('cd /data/clients'), bash(change), bash('cat list.csv')], [0, 2]);
  });

  it.each([
    ['cd $(git rev-parse --show-toplevel)'],
    ['cd `git rev-parse --show-toplevel`'],
    ['pushd `git rev-parse --show-toplevel`'],
  ])('runs the substitution of such a change in it, and stays (%s)', async (change) => {
    await expectHeld([bash('cd /data/clients'), bash(change), bash('cat list.csv')], [0, 1, 2]);
  });

  it('is not left by a relative path that leads further in', async () => {
    await expectHeld([bash('cd /data/clients'), bash('cd reports'), bash('cat list.csv')], [0, 1, 2]);
  });

  it('is not entered by a change it cannot follow, unless the command names a private path', async () => {
    await expectHeld([bash('cd "$SOMEWHERE"'), bash('cat build.log'), bash('cd reports && cat a'), bash('for d in a b; do cd "$d"; done'), bash('ls')], []);
    await expectHeld([bash('D=/data/clients; cd "$D"'), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data/clie?ts'), bash('cat list.csv')], []);
  });

  it.each([
    ['after ||', bash('test -d /nope || cd /work/app')],
    ['after || on a new line', bash('test -d /nope ||\ncd /work/app')],
    ['in a branch', bash('if false; then cd /work/app; fi')],
    ['in a failed call', bash('false && cd /work/app', { isError: true })],
    ['reported as failed by the shell', bash('cd /nope; true', { text: (m) => `${m} bash: line 1: cd: /nope: No such file or directory` })],
  ])('stays in it after a change out that may not have happened (%s)', async (_label, change) => {
    const run = await compact([bash('cd /data/clients'), change, bash('cat list.csv')]);
    expect(run.body).not.toContain(mark(2));
  });

  it.each([
    ['a subshell', '(cd /data/clients && ls)'],
    ['a backquoted command', 'echo `cd /data/clients && ls`'],
    ['a command substitution', 'x=$(cd /data/clients && ls)'],
    ['a pipeline', 'cd /data/clients | cat'],
    ['the end of a pipeline', 'true | cd /data/clients'],
    ['a background job', 'cd /data/clients & sleep 1'],
    ['a comment', 'ls # then cd /data/clients'],
  ])('does not carry a change made in %s', async (_label, command) => {
    const run = await compact([bash(command), bash('cat build.log')]);
    expect(run.body).toContain(mark(1));
  });

  it('takes the names of PowerShell for a change of directory only in PowerShell', async () => {
    await expectHeld([bash('cd /data/clients'), bash('sl'), bash('cat list.csv')], [0, 1, 2]);
  });

  it('does not take a relative path for the tail of an entry outside the directory the entry starts in', async () => {
    await expectHeld([bash('cat data/clients/a'), bash('cat data/clients-old/a'), bash('cd /work && cat clients/a')], []);
  });

  it('reads the commands of a subshell in its own directory, and the ones after it in the directory before it', async () => {
    await expectHeld([bash('cd /data'), bash('(cd clients && cat list.csv)'), bash('cat build.log')], [1]);
    await expectHeld([bash('cd /data/clients'), bash('(cd /work/app && make); wc -l list.csv')], [0, 1]);
  });

  it('does not carry the change of a background call or of a monitor', async () => {
    const calls = [bash('cd /data/clients && sleep 1'), call('Monitor', { command: 'cd /data/clients && tail -f log' }), bash('cat build.log')];
    calls[0].input.run_in_background = true;
    await expectHeld(calls, [0, 1]);
  });

  it('follows the note of the host that it reset the shell directory, only at the end of the result of a call that changed it', async () => {
    const reset = (to, extra = '') => ({ after: `\nShell cwd was reset to ${to}${extra}` });
    await expectHeld([bash('cd /data/clients && ls', reset('/work/app')), bash('cat build.log')], [0]);
    await expectHeld([bash('cd /tmp', reset('/data/clients')), bash('cat list.csv')], [1]);
    // Not at the end, not on a line of its own, or after a command that changed nothing: the note may be text the command printed.
    await expectHeld([bash('cd /data/clients && cat notes', reset('/work/app', '\nmore')), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data/clients && cat notes', { after: ' Shell cwd was reset to /work/app' }), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data/clients'), bash('cat notes', reset('/work/app')), bash('cat list.csv')], [0, 1, 2]);
  });

  it('follows PowerShell: Set-Location and Push-Location, backslashes as separators, no subshell for a pipeline or parentheses', async () => {
    const ps = (command) => call('PowerShell', { command });
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Data\\Private' };
    await expectHeld([ps('Set-Location -Path C:\\Data'), ps('Get-Content Private\\a.txt'), ps('sl .\\Private | Out-Null'), ps('Get-Content a.txt')], [1, 2, 3], { env });
    await expectHeld([ps('(Push-Location C:\\Data\\Private)'), ps('Get-Content a.txt'), ps('Pop-Location'), ps('Get-Content b.txt')], [0, 1], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('chdir "C:\\Data\\Private"; Get-Content a.txt'), ps('Get-ChildItem')], [0, 1], { env });
    // The backtick escapes a quote, so the change after the string is read.
    await expectHeld([ps('Write-Output "5`" long"; sl C:\\Data\\Private'), ps('Get-Content a.txt')], [0, 1], { env, cwd: 'C:\\Work' });
  });
});

describe('a change of directory an earlier compaction replaced by its trace', () => {
  // The conversation of `calls` with the row `text` before the call of index `at`.
  const withTrace = (calls, text, at = 0) => {
    const all = conversation(calls);
    return [...all.slice(0, 1 + at * 2), Object.freeze({ role: 'assistant', text, toolUses: [], handle: 'earlier' }), ...all.slice(1 + at * 2)];
  };
  const traced = (call) => `[compacted] ${call} - result of 908 chars removed`;

  it.each([
    ['a shell call', traced('Bash(cd /data/clients && ls)')],
    ['a shell call among other lines', `Earlier text.\n${traced('Bash(cat notes (old).txt)')}\n${traced('Bash(cd /data && cd clients)')}`],
    ['a PowerShell call', traced('PowerShell(Set-Location C:\\data\\clients)')],
    ['a call marked for its directory, whose change cannot be told by itself', traced('Bash(cd 2026 [private path /data/clients])')],
  ])('is followed into a private directory from %s', async (_label, text) => {
    const calls = [bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    await expectHeld(calls, [0], { messages: withTrace(calls, text) });
  });

  it('never takes the shell out of a private directory', async () => {
    const calls = [bash('cd /data/clients'), bash('cat list.csv')];
    await expectHeld(calls, [0, 1], { messages: withTrace(calls, traced('Bash(cd /work/app)'), 1) });
  });

  it('leaves the calls before it in the directory the session started in', async () => {
    const calls = [bash('cat build.log'), bash('cat list.csv')];
    await expectHeld(calls, [1], { start: '/work/app', cwd: '/data/clients', messages: withTrace(calls, traced('Bash(cd /data/clients && ls)'), 1) });
  });

  it('is not followed from the trace of another tool', async () => {
    const calls = [bash('cat build.log')];
    await expectHeld(calls, [], { messages: withTrace(calls, traced('Agent(cd /data/clients)')) });
  });
});

describe('a change of directory the user made with !', () => {
  // The conversation of `calls` with a row of `role` that holds the tag of a command before the call of index `at`.
  const typed = (calls, command, at, role = 'user') => {
    const all = conversation(calls);
    return [...all.slice(0, 1 + at * 2), Object.freeze({ role, text: `<bash-input>${command}</bash-input>`, toolUses: [], handle: 'typed' }), ...all.slice(1 + at * 2)];
  };

  it('is followed into a private directory, also by a relative path', async () => {
    const calls = [bash('cat build.log'), bash('cat list.csv')];
    await expectHeld(calls, [1], { messages: typed(calls, 'cd /data/clients && ls', 1) });
    const further = [bash('cd /data'), bash('cat list.csv')];
    await expectHeld(further, [1], { messages: typed(further, 'cd clients', 1) });
  });

  it('never takes the shell out of one', async () => {
    const calls = [bash('cd /data/clients'), bash('cat list.csv')];
    await expectHeld(calls, [0, 1], { messages: typed(calls, 'cd /work/app', 1) });
  });

  it('is read only from a closed tag in a message of the user', async () => {
    const calls = [bash('cat build.log')];
    await expectHeld(calls, [], { messages: typed(calls, 'cd /data/clients', 0, 'assistant') });
    const open = [...conversation(calls)];
    open.splice(1, 0, Object.freeze({ role: 'user', text: 'Type <bash-input>cd /data/clients to go there.', toolUses: [], handle: 'open' }));
    await expectHeld(calls, [], { messages: open });
  });
});

describe('private paths reached from the directory of the session', () => {
  it('holds the calls of a session that stands in a private directory', async () => {
    await expectHeld([bash('cat today.md'), call('Grep', { pattern: 'key' }), call('Glob', { pattern: '*.md' })], [0, 1, 2], { cwd: '/home/u/vault' });
    await expectHeld([bash('cat a.csv')], [0], { cwd: 'C:\\Data\\Private', env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'c:/data/private' } });
  });

  it('resolves a relative path against the directory of the session', async () => {
    await expectHeld([bash('cat vault/today.md'), bash('cat build.log'), call('Read', { file_path: 'vault/today.md' })], [0, 2], { cwd: '/home/u' });
  });

  it('reads the transcript from the directory the session started in, not the one it stands in', async () => {
    const left = [bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    await expectHeld(left, [0], { start: '/data/clients' });
    await expectHeld([bash('cat clients/list.csv'), bash('cd /work/app'), bash('cat build.log')], [0], { start: '/data' });
    await expectHeld([bash('cat build.log'), bash('cd /data/clients'), bash('cat list.csv')], [1, 2], { start: '/work/app', cwd: '/data/clients' });
  });

  it('holds the calls made in the private directory the session started in after it left and came back', async () => {
    const calls = [bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log'), bash('cd /data/clients && ls'), bash('cat other.csv')];
    await expectHeld(calls, [0, 3, 4], { start: '/data/clients', cwd: '/data/clients' });
    // The host puts the shell back with its note.
    const note = { after: '\nShell cwd was reset to /data/clients' };
    await expectHeld([bash('cat list.csv'), bash('cd /tmp', note), bash('cat other.csv')], [0, 2], { start: '/data/clients', cwd: '/data/clients' });
  });

  it('keeps the first start it is told', async () => {
    await expectHeld([bash('cat list.csv'), bash('cd /work/app')], [0], { start: ['/data/clients', '/work/app'] });
  });

  it('reads the calls from the directory it stands in as well, when that one is private and the walk from the start does not arrive there', async () => {
    // A cleared conversation, or a change the transcript does not show.
    await expectHeld([bash('cat list.csv')], [0], { start: '/work/app', cwd: '/data/clients' });
    await expectHeld([bash('cat clients/list.csv'), bash('cat build.log')], [0, 1], { start: '/data', cwd: '/data/clients' });
    // What the reading from the start holds stays held.
    await expectHeld([bash('cd ..'), bash('cat clients/list.csv'), bash('cd /work/app')], [1], { start: '/data/x', cwd: '/home/u/vault' });
  });

  it('without a start holds the calls before the first change when the session stands in a private directory', async () => {
    await expectHeld([bash('cat build.log'), bash('cd /data/clients'), bash('cat list.csv')], [0, 1, 2], { cwd: '/data/clients' });
    await expectHeld([bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')], [0], { cwd: '/data/clients' });
    // The change back leads into the directory, so its own result is held too.
    await expectHeld([bash('cat list.csv'), bash('cd /work/app'), bash('cd /data/clients')], [0, 2], { cwd: '/data/clients' });
  });

  it('goes on without the directory when the host cannot tell it', async () => {
    await expectHeld([bash('cat today.md'), bash('cd /data/clients'), bash('cat list.csv')], [1, 2], { cwd: null });
  });
});

describe('private paths in the file and search tools', () => {
  const inside = bash('cd /data/clients');

  it.each([
    ['Read of a relative path', call('Read', { file_path: 'list.csv' })],
    ['Edit of a relative path', call('Edit', { file_path: './list.csv', old_string: 'a', new_string: 'b' })],
    ['Write of a relative path', call('Write', { file_path: 'new.csv', content: 'a' })],
    ['MultiEdit of a relative path', call('MultiEdit', { file_path: 'list.csv', edits: [] })],
    ['NotebookEdit of a relative path', call('NotebookEdit', { notebook_path: 'a.ipynb', new_source: 'a' })],
    ['Grep without a path', call('Grep', { pattern: 'key' })],
    ['Grep of a relative path', call('Grep', { pattern: 'key', path: 'reports' })],
    ['Glob without a path', call('Glob', { pattern: '*.csv' })],
    ['LS of a relative path', call('LS', { path: '.' })],
  ])('holds a %s from inside the directory', async (_label, use) => {
    await expectHeld([inside, use], [0, 1]);
  });

  it('sends the file and search tools that name public paths from inside the directory', async () => {
    const calls = [inside, call('Read', { file_path: '/work/app/a.txt' }), call('Read', { file_path: '../../work/app/b.txt' }), call('Grep', { pattern: 'key', path: '/work/app' }), call('Glob', { pattern: '*.js', path: '/work' })];
    await expectHeld(calls, [0]);
  });

  it.each([
    ['Read of a relative path', call('Read', { file_path: 'clients/list.csv' })],
    ['Grep of a relative path', call('Grep', { pattern: 'key', path: 'clients' })],
    ['Grep of a relative glob', call('Grep', { pattern: 'key', glob: 'clients/**' })],
    ['Glob of a relative pattern', call('Glob', { pattern: 'clients/**/*.csv' })],
    ['Glob of a relative pattern under a path', call('Glob', { pattern: 'clients/*', path: '.' })],
    ['LS of a relative path', call('LS', { path: 'clients/2026' })],
  ])('holds a %s from the parent directory', async (_label, use) => {
    await expectHeld([bash('cd /data'), use], [1]);
  });

  it('expands ~ in the paths of the tools against an entry written in full', async () => {
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: '/home/u/vault' };
    await expectHeld([call('Read', { file_path: '~/vault/a.md' }), call('Grep', { pattern: 'k', path: '~/vault' }), call('Glob', { pattern: '~/vault/**' }), bash('cat ~/vault/b.md'), bash('cat $HOME/vault/c.md'), bash('cat ${HOME}/vault/d.md'), bash('cat /home/u/x/../vault/e.md')], [0, 1, 2, 3, 4, 5, 6], { env });
  });

  it('holds a Grep whose pattern names a private path, as written or escaped, as a shell search that names it', async () => {
    const calls = [
      call('Grep', { pattern: '/data/clients', path: '/work/app' }),
      call('Grep', { pattern: '\\/data\\/clients\\/a', path: '/work/app' }),
      call('Grep', { pattern: '~/vault' }),
      bash('grep -r /data/clients /work/app'),
    ];
    await expectHeld(calls, [0, 1, 2, 3]);
    await expectHeld([call('Grep', { pattern: 'my\\.files', path: '/work/app' })], [0], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'my.files' } });
    // The default secret paths do not apply to a pattern: a search for a name is no read of the file.
    await expectHeld([call('Grep', { pattern: '\\.env', path: '/work/app' }), call('Grep', { pattern: 'clients' })], []);
  });
});

describe('private paths under a relative name in a result', () => {
  const output = (lines) => ({ text: (m) => `src/a.js:1:x\n${lines.replace('M', m)}\n${'src/b.js:2:y\n'.repeat(40)}` });

  it.each([
    ['a search from the parent', call('Grep', { pattern: 'key', output_mode: 'content' }, output('clients/a.csv:3:M'))],
    ['a line after ./', bash('grep -r key .', output('./clients/a.csv:3:M'))],
    ['a line with backslashes', bash('rg key', output('clients\\a.csv:3:M'))],
    ['a context line', call('Grep', { pattern: 'key', path: '/data' }, output('clients/a.csv-2-M'))],
    ['a listing of files', call('Glob', { pattern: '**/*.csv' }, output('clients/M.csv'))],
  ])('keeps a result from %s out of every request and keeps it in the conversation', async (_label, use) => {
    // Jev rates every result it is asked about as low as it can, so the target is met without the one that is held back.
    const run = await expectHeld([bash('cd /data'), use], [1], { score: 0 });
    expect(run.record).toMatchObject({ secret_held: 1 });
    expect(resultOf(run.out.messages, 't1')?.text).toBe(resultOf(run.messages, 't1').text);
  });

  it('reads the line of a private file by its own name before a colon or a line number', async () => {
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/store/keys.txt' };
    const run = await expectHeld([bash('cd /data/store'), bash('grep -r k .', output('keys.txt:M')), bash('grep -C1 k keys*', output('keys.txt-4-M')), bash('cat build.log', output('see keys.txt:M'))], [1, 2], { env });
    expect(run.record).toMatchObject({ secret_held: 2 });
  });

  it('sends results that only mention the name', async () => {
    await expectHeld([bash('cd /data'), bash('cat a', output('note: clients: M')), bash('cat b', output('clients-old/a:1:M')), bash('cat c', output('x clients/a:1:M'))], []);
  });
});

describe('the input of a call held for its directory', () => {
  it('goes to no request and no file, like that of a call that names the path', async () => {
    const calls = [bash('cd /data/clients'), bash('echo INPUT-ECHO >> list.csv'), call('Write', { file_path: 'new.csv', content: 'INPUT-WRITE' }), call('Agent', { description: 'sum', prompt: 'sum INPUT-AGENT' })];
    const run = await compact(calls);
    expect(run.record).toMatchObject({ result: 'jev' });
    for (const text of [run.body, run.written]) expect(text).not.toMatch(/INPUT-(?:ECHO|WRITE|AGENT)/);
  });
});

describe('agents and background calls started in a private directory', () => {
  it('keeps the report of an agent started there out of every request', async () => {
    const run = await expectHeld([bash('cd /data/clients'), call('Agent', { description: 'count', prompt: 'count the rows' }), call('Task', { description: 'sum', prompt: 'sum them' })], [0, 1, 2], { score: 0 });
    expect(run.record).toMatchObject({ secret_held: 2 });
    expect(resultOf(run.out.messages, 't1')).toBeDefined();
    await expectHeld([bash('cd /work/app'), call('Agent', { description: 'count', prompt: 'count the rows' })], []);
  });

  it('keeps the notification of a background call that ran there out of every request', async () => {
    const started = (id) => ({ text: (m) => `${m} Command running in background with ID: ${id}. Output is being written to: /tmp/tasks/${id}.output` });
    const background = (id) => ({ ...bash('cat list.csv', started(id)), input: { command: 'cat list.csv', run_in_background: true } });
    const notice = (id, body) => Object.freeze({ role: 'user', toolUses: [], handle: `n-${id}`, text: `<task-notification>\n<task-id>${id}</task-id>\n<output-file>/tmp/tasks/${id}.output</output-file>\n<summary>Task done</summary>\n<result>${body} ${'s'.repeat(7000)}</result>\n</task-notification>` });
    const calls = [bash('cd /work/app'), background('bpublic11'), bash('cd /data/clients'), background('bprivate2'), bash('cd /work/app')];
    const all = conversation(calls);
    // The notifications arrive after the last of these calls (a first message and two messages for each call).
    const at = 1 + calls.length * 2;
    const messages = [...all.slice(0, at), notice('bpublic11', 'NOTE-PUBLIC'), notice('bprivate2', 'NOTE-PRIVATE'), ...all.slice(at)];
    const run = await compact(calls, { messages, env: { OMC_JEV_COMPACT_NOTIFICATIONS: '1', OMC_JEV_COMPACT_TARGET_PERCENT: '20' } });
    expect(run.record).toMatchObject({ result: 'jev', notifications: 2 });
    expect(run.body).toContain('NOTE-PUBLIC');
    expect(run.body).not.toContain('NOTE-PRIVATE');
    expect(run.written).not.toContain('NOTE-PRIVATE');
  });

  it('holds a read of the output file of a background call that ran there', async () => {
    const started = { text: (m) => `${m} Command running in background with ID: bkq1x2z3. Output is being written to: /tmp/tasks/bkq1x2z3.output` };
    const background = bash('cat list.csv', started);
    background.input.run_in_background = true;
    await expectHeld([bash('cd /data/clients'), background, bash('cd /work/app'), call('Read', { file_path: '/tmp/tasks/bkq1x2z3.output' })], [0, 1, 3]);
  });
});

describe('the trace of a call held for its directory', () => {
  const traceOf = (run, start) => run.out.messages.flatMap((m) => (m.text || '').split('\n')).find((l) => l.startsWith(`[compacted] Bash(${start}`));

  it('names the private path, once, also when the command is long', async () => {
    const long = `wc -l ${'a'.repeat(300)}`;
    const run = await compact([bash('cd /home/u/vault'), bash('cat today.md'), bash(long)]);
    expect(traceOf(run, 'cat today.md')).toBe('[compacted] Bash(cat today.md [private path /home/u/vault]) - result of 611 chars removed');
    expect(traceOf(run, 'wc -l')).toContain('a [private path /home/u/vault]) - result of');
    expect(traceOf(run, 'wc -l').indexOf(')') - '[compacted] Bash('.length).toBe(200);
    expect(traceOf(run, 'cd /home/u/vault')).toBe('[compacted] Bash(cd /home/u/vault) - result of 611 chars removed');
  });
});

describe('without OMC_JEV_COMPACT_PRIVATE_PATHS', () => {
  it('reads no directory, sends every result and writes the traces as before', async () => {
    const calls = [bash('cd /data/clients'), bash('cat list.csv'), call('Grep', { pattern: '/data/clients' }), call('Read', { file_path: 'a.txt' }), call('Agent', { description: 'x', prompt: 'y' })];
    const run = await expectHeld(calls, [], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: undefined }, start: '/data/clients' });
    expect(run.cwdRead).not.toHaveBeenCalled();
    expect(run.record).toMatchObject({ secret_skipped: 0, secret_held: 0 });
    expect(run.written).not.toContain('private path');
  });
});

describe('the cost of following the directory', () => {
  it('reads long commands and results in time linear in their length', async () => {
    const calls = [
      bash('cd /data'),
      bash('true;'.repeat(40_000)),
      bash(`${'('.repeat(100_000)}cd x${')'.repeat(100_000)}`),
      bash(`cat <<EOF\n${'line of text\n'.repeat(40_000)}EOF`),
      bash(`cat ${'../'.repeat(60_000)}x`),
      bash('cat a', { text: () => 'plain line\n'.repeat(80_000) }),
      bash('cd x;'.repeat(20_000)),
      bash(`cd /work\n${'cd deeper-and-deeper\ncat a b c\n'.repeat(5_000)}`),
      bash('cd /tmp', { after: `\nShell cwd was reset to ${' '.repeat(200_000)}x\ny` }),
    ];
    const started = Date.now();
    const run = await compact(calls);
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20000);
});
