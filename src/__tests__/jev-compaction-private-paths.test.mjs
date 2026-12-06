/* global setTimeout, clearTimeout */
/**
 * Tests for hooks/jev-compaction.mjs and OMC_JEV_COMPACT_PRIVATE_PATHS for calls that reach a private path without naming it: through the directory
 * the shell stands in, a relative path, or a Grep, Glob or Read. Each case compacts a conversation through register(on) in the active mode and reads
 * the whole body of every request to Jev and every file the module writes.
 */

import { describe, expect, it, vi } from 'vitest';

import { floorPrediction, register, withheldWithCopies } from '../../hooks/jev-compaction.mjs';

const ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_JEV_COMPACT_TARGET: '0.9', OMC_JEV_COMPACT_PRIVATE_PATHS: '~/vault, /data/clients' };
const mark = (i) => `MARK-${i}-END`;

const bash = (command, extra = {}) => ({ tool: 'Bash', input: { command }, ...extra });
const call = (tool, input, extra = {}) => ({ tool, input, ...extra });

// The rows of the calls: a call row and its result row each (a case may give a row of its own, `row`). The result of call i (counted from `from`) holds
// MARK-i-END, unless the case writes its own result with `text(mark)`; `after` is text the host adds at its end.
function turns(calls, from = 0) {
  return calls.flatMap((c, k) => {
    if (c.row) return [c.row];
    const i = from + k;
    const text = c.text ? c.text(mark(i)) : `${mark(i)} ${'v'.repeat(600)}${c.after ?? ''}`;
    return [
      { role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool: c.tool, input: c.input }] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text, isError: c.isError === true }] },
    ];
  });
}

const handled = (rows) => rows.map((x, k) => Object.freeze({ ...x, handle: x.handle ?? `h${k}` }));
const tail = () => [{ role: 'user', text: 'Go on.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] }];

// The calls under test, then reads of absolute paths (they depend on no directory) before the tail, so that a request is always made.
function conversation(calls) {
  const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${k}.txt` }));
  return handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([...calls, ...fillers]), ...tail()]);
}

// The API form of the transcript, which the notifications of background tasks need.
const apiForm = (messages) => messages.map((m) => ({
  role: m.role,
  content: m.role === 'assistant'
    ? [{ type: 'text', text: m.text }, ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
    : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])],
}));

// One process of the host: register(on) once, then any number of compactions, each of the messages it is given. `start` is the directory (or the
// directories, in order) the host reports with session.start before the first one; `cwd` may be changed between compactions; null makes the host throw,
// 'hang' makes it never answer. `jev.model` and `jev.usage` are fields of every answer of Jev besides its scores.
async function host({ env = {}, cwd = '/work/app', start = [], score = 3, tokens = 30000, jev = {} } = {}) {
  const e = { ...ENV, ...env };
  const files = new Map();
  const bodies = [];
  let messages = [];
  let current = cwd;
  const cwdRead = vi.fn(async () => {
    if (current === null) throw new Error('no directory');
    if (current === 'hang') return new Promise(() => {});
    return current;
  });
  const $ = {
    env: { get: async (n) => e[n] },
    settings: { read: async () => undefined },
    fs: { read: async (p) => { if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(p); }, exists: async (p) => files.has(p), stat: async () => ({ kind: 'file', size: 1, mtimeMs: Date.now(), isLink: false }), write: async (p, t) => { files.set(p, t); }, list: async () => [] },
    http: { fetch: async (url, init) => { bodies.push(init.body); const b = JSON.parse(init.body); return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers: Object.fromEntries(Object.keys(b.questions).map((q) => [q, { type: 'score', score, confidence: 0.9 }])), ...(jev.model !== undefined ? { model: jev.model } : {}), ...(jev.usage ? { usage: jev.usage } : {}) }) }; } },
    clock: { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error('sleep'); } },
    session: { id: async () => 'sess-paths', usage: async () => ({ context: { tokens, window: 200000 } }), messages: async (o) => (o?.as === 'api' ? apiForm(messages) : messages), compact: async () => ({}), cwd: cwdRead },
    ui: { log: () => {}, toast: () => {} },
  };
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  const started = [];
  for (const dir of [start].flat()) started.push(await handlers['session.start']($, Object.freeze({ cwd: dir, surface: 'terminal', isInteractive: true }), async (event) => ({ cwd: event.cwd, passedOn: true })));
  const compactRows = async (rows, { agentId, summary = { messages: [] }, instructions } = {}) => {
    messages = rows;
    const from = bodies.length;
    const seen = new Set(files.keys());
    const out = await handlers['session.compact']($, Object.freeze({ trigger: 'manual', messages, ...(instructions !== undefined ? { instructions } : {}), ...(agentId ? { agentId } : {}) }), async () => summary);
    const record = [...files.entries()].filter(([p]) => !seen.has(p) && p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'compact');
    return { out, record, body: bodies.slice(from).join('\n'), written: [...files.entries()].filter(([p]) => !seen.has(p)).map(([, t]) => t).join('\n'), messages, cwdRead };
  };
  return { compact: compactRows, started, setCwd: (dir) => { current = dir; }, $, handlers, files, bodies, load: (rows) => { messages = rows; } };
}

async function compact(calls, { messages = conversation(calls), ...options } = {}) {
  return (await host(options)).compact(messages, options);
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
    ['a change into the directory joined by &&, with a read after it', [bash('cd /data/clients && cat list.csv')]],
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
    ['a here-document whose quoted mark is no name', [bash('cd /data/clients'), bash('cat <<\\)\ncd /work/app\n)'), bash('cat a.csv')]],
    ['a here-document whose escaped mark starts with a hyphen', [bash('cd /data/clients'), bash('cat <<\\-x\ncd /work/app\n-x'), bash('cat a.csv')]],
    ['a here-document whose mark is quoted with a space', [bash('cd /data/clients'), bash("cat <<'END X'\ncd /work/app\nEND X"), bash('cat a.csv')]],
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
    ['a change out and a command in one call', [bash('cd /data/clients'), bash('cd /work/app && cat build.log'), bash('ls')]],
    ['a change out whose redirection stands before it', [bash('cd /data/clients'), bash('2>/dev/null cd /work/app'), bash('cat build.log')]],
    ['a change out whose error is redirected, the last command of the call', [bash('cd /data/clients'), bash('cd /work/app 2>/dev/null'), bash('cat build.log')]],
    ['a change out joined by &&, with a read after it', [bash('cd /data/clients'), bash('cd /work/app && cat x'), bash('cat build.log')]],
  ])('leaves it after %s', async (_label, calls, held = [0]) => {
    await expectHeld(calls, held);
  });

  it.each([
    ['a variable', 'cd "$SOMEWHERE"'],
    ['a glob', 'cd /work/ap*'],
    ['the directory of another user', 'cd ~other'],
    ['cd - of an earlier call', 'cd -'],
    ['popd with nothing pushed', 'popd'],
    ['cd with no target, to the home directory', 'cd'],
    ['a pushd to a public directory', 'pushd /work/app'],
    ['a change into a path under the home directory', 'cd ~/app'],
  ])('stays in it after a change it cannot follow (%s)', async (_label, change) => {
    await expectHeld([bash('cd /data/clients'), bash(change), bash('cat list.csv')], [0, 2]);
  });

  // Fail closed: only a plain cd to a literal path, certain to run, in a call without a construct the tracker does not model exactly, leaves it. The
  // call itself is held as well (it runs a command there, or names a path under it).
  it.each([
    ['cd - with the way back of an earlier change in the same call', 'cd /tmp; cd /data/clients; cd -'],
    ['a change in a call with a list that runs in the background', 'cd /work/app; sleep 1 &'],
    ['a change in a brace group', '{ cd /work/app; }'],
    ['a change in a function that is called', 'f() { cd /work/app; }; f'],
    ['a change in a call that holds a substitution', 'cd /work/app; echo $(date)'],
    ['a change after a sourced script', 'source env.sh; cd /work/app'],
    ['a change after eval', 'eval true; cd /work/app'],
    ['a relative change that CDPATH may resolve', 'cd app'],
    ['a change on a line of its own before another command, whose status that command hides', 'cd /work/app\ncat build.log'],
    ['a change whose error is redirected and whose status a later command hides', 'cd /work/missing 2>/dev/null; true'],
    ['a change whose status ! inverts', '! cd /work/missing 2>/dev/null && cat list.csv'],
    ['a change that command -v only describes', 'command -v cd /work/app'],
    ['a change that command -V only describes', 'command -V cd /work/app'],
  ])('stays in it through a call it does not model exactly (%s)', async (_label, change) => {
    await expectHeld([bash('cd /data/clients'), bash(change), bash('cat list.csv')], [0, 1, 2]);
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
    await expectHeld([bash('cd reports && cat a'), bash('ls')], []);
    await expectHeld([bash('cd "$SOMEWHERE"'), bash('cat build.log')], [1]);
    await expectHeld([bash('for d in a b; do cd "$d"; done'), bash('ls')], [0, 1]);
    await expectHeld([bash('D=/data/clients; cd "$D"'), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data/clie?ts'), bash('cat list.csv')], [1]);
    await expectHeld([bash('cd /data/zz?ts'), bash('cat list.csv')], [1]);
  });

  it.each([
    ['after ||', bash('test -d /nope || cd /work/app')],
    ['after || on a new line', bash('test -d /nope ||\ncd /work/app')],
    ['in a branch', bash('if false; then cd /work/app; fi')],
    ['in a failed call', bash('false && cd /work/app', { isError: true })],
    ['after && in the same list', bash('false && cd /work/app; true')],
    ['in a branch after another command of the body', bash('if false; then true; cd /work/app; fi')],
    ['in the body of an else branch', bash('if true; then true; else true; cd /work/app; fi')],
    ['in the body of an elif chain', bash('if false; then true; elif false; then true; else true; cd /work/app; fi')],
    ['in the body of a while loop', bash('while false; do true; cd /work/app; done')],
    ['in the body of an until loop', bash('until true; do true; cd /work/app; done')],
    ['in the body of a for loop', bash('for d in a b; do true; cd /work/app; done')],
    ['in a body of a case', bash('case a in a) true;; *) true; cd /work/app;; esac')],
    ['after &&, with a later cd -', bash('cd /data/clients && cd /work/app && cd - && cd - && true')],
    ['in a list that runs in the background', bash('cd /work/app && true &')],
    ['in a list that runs in the background, before another command', bash('cd /work/app && true & sleep 1')],
    ['in a list that runs in the background, after a subshell', bash('(true); cd /work/app && true &')],
    ['reported as failed by the shell', bash('cd /nope; true', { text: (m) => `${m} bash: line 1: cd: /nope: No such file or directory` })],
  ])('stays in it after a change out that may not have happened (%s)', async (_label, change) => {
    const run = await compact([bash('cd /data/clients'), change, bash('cat list.csv')]);
    expect(run.body).not.toContain(mark(2));
  });

  it.each([
    ['an if opened behind then', bash('if false; then if false; then :; fi; cd /work/app; fi')],
    ['an until opened behind do', bash('while false; do until false; do :; done; cd /work/app; done')],
    ['a for opened behind do, the list of the outer loop empty', bash('for d in $EMPTY; do for e in a; do :; done; cd /work/app; done')],
    ['a case opened behind then', bash('if false; then case a in a) :;; cd /work/app;; esac; fi')],
    ['an if opened behind !', bash('! if false; then cd /work/app; fi')],
    ['a for opened behind time', bash('time for d in a; do true; cd /work/app; done')],
    ['a select opened as the first word', bash('select d in a; do true; cd /work/app; done')],
    ['an if behind !, closed before the change', bash('! if false; then if false; then :; fi; cd /work/app; fi')],
    ['a case closed before the change of the branch', bash('if false; then case a in a) :;; esac; cd /work/app; fi')],
  ])('stays in it when a construct or loop opens %s', async (_label, change) => {
    const run = await compact([bash('cd /data/clients'), change, bash('cat list.csv')]);
    expect(run.body).not.toContain(mark(2));
  });

  it('stays in it when the construct opens with then on its own line', async () => {
    const run = await compact([bash('cd /data/clients'), bash('if false\nthen\ncd /work/app\nfi'), bash('cat list.csv')]);
    expect(run.body).not.toContain(mark(2));
  });

  it.each([
    ['a subshell', '(cd /data/clients && ls)'],
    ['a backquoted command', 'echo `cd /data/clients && ls`'],
    ['a command substitution', 'x=$(cd /data/clients && ls)'],
    ['a pipeline', 'cd /data/clients | cat'],
    ['a background job', 'cd /data/clients & sleep 1'],
    ['a comment', 'ls # then cd /data/clients'],
  ])('does not carry a change made in %s', async (_label, command) => {
    const run = await compact([bash(command), bash('cat build.log')]);
    expect(run.body).toContain(mark(1));
  });

  it('takes a change at the end of a Bash pipeline as one that may have stayed (lastpipe)', async () => {
    await expectHeld([bash('true | cd /data/clients'), bash('cat build.log')], [0, 1]);
    await expectHeld([bash('cd /data'), bash('shopt -s lastpipe; true | cd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    await expectHeld([bash('cd /data/clients'), bash('true | cd /work/app'), bash('cat list.csv')], [0, 1, 2]);
    await expectHeld([bash('true | cd /data/clients | cat'), bash('cat build.log')], [0]);
  });

  it('takes no verb from the lines of a here-document, also with no command before it', async () => {
    await expectHeld([bash('cd /data/clients'), bash('<<EOF\ncd\n/work/app\nEOF'), bash('cat list.csv')], [0, 2]);
    await expectHeld([bash('cd /data'), bash('<<EOF > out.txt\nnotes\nEOF\ncd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    // a new line after the document starts a command of its own, also after && before a command with no verb
    await expectHeld([bash('cd /data/clients'), bash('true && <<EOF\nx\nEOF\ncd /work/app'), bash('cat list.csv')], [0, 1]);
    // a private name in the lines is still found
    await expectHeld([bash('cat <<EOF > out.txt\n/data/clients/list.csv\nEOF'), bash('cat build.log')], [0]);
  });

  it('runs no substitution in a here-document mark, and reads the commands after the document', async () => {
    await expectHeld([bash('cd /data'), bash('cat <<$(printf EOF)\npayload\n$(printf EOF)\ncd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    // A parenthesis backquoted in the substitution of the mark closes nothing.
    await expectHeld([bash('cd /data'), bash('cat <<$(echo `printf )`)\npayload\n$(echo `printf )`)\ncd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
  });

  it('reads << and >> in a Bash arithmetic expression as shifts, not as a here-document', async () => {
    for (const shift of ['x=$((1<<2))', '(( x = 1<<2 ))', 'echo $(( (1<<2) + 1 ))', 'time (( x = 1<<2 ))', 'time -p (( x = 1<<2 ))',
      "x=$(( $(printf '%s' 1; : '(') << 2 ))", 'x=$(( $(printf "%s" 1; : "(") << 2 ))', 'x=$(( $(printf %s 1; : \\() << 2 ))',
      'x=$(( $(printf 1 # (\n) << 2 ))', 'x=$(( $# << 2 ))', "cat <<E\n'\nE\nx=$((1<<2))", 'x=$((1<<2))\nx=$((1<<3))']) {
      await expectHeld([bash('cd /data'), bash(`${shift}\ncd clients`), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    }
  });

  it('reads PowerShell: a backtick in a verb, and a line after the stop-parsing token as one for the native command', async () => {
    const ps = (command) => call('PowerShell', { command });
    const opts = { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Data\\Private' }, cwd: 'C:\\Work' };
    await expectHeld([ps('Set-Location C:\\Work'), ps('Set-Locati`on C:\\Data\\Private'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [1, 2], opts);
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('cmd.exe /c echo --% ; Set-Location C:\\Work'), ps('Get-Content list.csv'),
      ps('Set-Location C:\\Work')], [0, 1, 2], opts);
    // A path qualified by its provider (FileSystem::C:\Data\Private) is the path.
    await expectHeld([ps('Set-Location C:\\Work'), ps('Set-Location FileSystem::C:\\Data\\Private'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')],
      [1, 2], opts);
    // A subexpression in a double-quoted string runs in the session: its change of location is one.
    await expectHeld([ps('Set-Location C:\\Data'), ps('$x="$(Set-Location Private)"'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [1, 2], opts);
    // A drive with no path after it leads to the location kept on that drive, which may be the private one visited before.
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Set-Location D:\\Work'), ps('Set-Location C:'), ps('Get-Content list.csv'),
      ps('Set-Location C:\\Work')], [0, 3], opts);
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Set-Location D:\\Work'), ps('Set-Location C:'), ps('Get-Content list.csv'),
      ps('Set-Location C:\\Work')], [0, 3], { ...opts, env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '\\Data\\Private' } }); // an entry on no drive is on any
    // The call operator may run a change kept in a variable: a call that names a private path then enters it.
    await expectHeld([ps('Set-Location C:\\Work'), ps("$cmd='Set-Location'; & $cmd C:\\Data\\Private"), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')],
      [1, 2], opts);
    // A module-qualified Invoke-Expression runs other code: the change after it may not run.
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps("Microsoft.PowerShell.Utility\\Invoke-Expression 'exit 0'; Set-Location C:\\Work"),
      ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1, 2], opts);
    // .. at the root of a UNC share stays there.
    await expectHeld([ps('Set-Location \\\\server\\share'), ps('Set-Location ..'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1, 2],
      { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '\\\\server\\share' }, cwd: 'C:\\Work' });
    // A search from the share lists a private directory in it by its relative name.
    await expectHeld([ps('Set-Location \\\\server\\share'), call('Grep', { pattern: 'k' }, { text: (m) => `clients/a.csv:3:${m}` })], [1],
      { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '\\\\server\\share\\clients' }, cwd: 'C:\\Work' });
    // @' with more on its line opens no here-string: the command after it runs.
    await expectHeld([ps('Set-Location C:\\Work'), ps("$a = @'' ; Set-Location C:\\Data\\Private\n'@"), ps('Get-Content list.csv'),
      ps('Set-Location C:\\Work')], [1, 2], opts);
    // A pipe ends it: the command after the pipe is PowerShell's again.
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('cmd.exe /c echo --% x | Set-Location C:\\Work'), ps('Get-Content list.csv'),
      ps('Set-Location C:\\Work')], [0, 1], opts);
  });

  it('reads a word that runs other code past the options of a prefix (command -p exit)', async () => {
    await expectHeld([bash('cd /data/clients'), bash('command -p exit 0; cd /work/app'), bash('cat list.csv'), bash('cd /work/app')], [0, 1, 2]);
    await expectHeld([bash('cd /data/clients'), bash('e\\xit 0; cd /work/app'), bash('cat list.csv'), bash('cd /work/app')], [0, 1, 2]);
    // A word an expansion builds may be such a word (ex$@it after set --).
    await expectHeld([bash('cd /data/clients'), bash('set --; ex$@it 0; cd /work/app'), bash('cat list.csv'), bash('cd /work/app')], [0, 1, 2]);
    // A change split out of a word by IFS is one that cannot be followed: it enters the listed directory the command names.
    await expectHeld([bash('cd /work/app'), bash("IFS=' '; cd$IFS/data/clients"), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    // So is a verb an expansion builds (c\${x}d with x empty).
    await expectHeld([bash('cd /work/app'), bash('x=; c${x}d /data/clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
  });

  it('reads ANSI-C and locale quoting of Bash in a verb and a target', async () => {
    for (const change of ["$'cd' clients", "cd $'cli\\x65nts'", '$"cd" clients']) {
      await expectHeld([bash('cd /data'), bash(change), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    }
  });

  it('reads a change hidden by a backslash inside eval', async () => {
    await expectHeld([bash('cd /data'), bash("eval 'c\\d /data/clients'"), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
  });

  it('reads a mark after a continued here-document operator and blanks', async () => {
    await expectHeld([bash('cd /data'), bash('cat <<\\\n  EOF\nhello\nEOF\ncd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
  });

  it('takes +1 after -- for a directory, not a turn of the stack', async () => {
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/+1' };
    await expectHeld([bash('cd /data'), bash('pushd -- +1'), bash('cat list.csv'), bash('cd /work/app')], [1, 2], { env });
    await expectHeld([bash('cd /data'), bash('pushd -- +1'), bash('cd /work/app'), bash('cat list.csv')], [1], { env });
  });

  it('removes a line continuation inside double quotes', async () => {
    await expectHeld([bash('cd /data'), bash('cd "clie\\\nnts"'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    await expectHeld([bash('cat <<"EO\\\nF" > notes.txt\nnothing\nEOF\ncd /data/clients'), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data/clients'), bash('cat <<"EO\\\nF" > notes.txt\ncd /work/app\nEOF'), bash('cat list.csv')], [0, 1, 2]);
    await expectHeld([bash('cd /data'), bash('cat <<"EO\\\nF" > notes.txt\nnothing\nEOF\ncd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    await expectHeld([bash('cd /data/clients'), bash('cat <<"EO\\\nF" > notes.txt\nnothing\nEOF\ncd /work/app'), bash('cat build.log')], [0, 1]);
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

  it('follows the note of the host that it reset the shell directory, only at the end of the result of a call that changed it and never out of a private one', async () => {
    const reset = (to, extra = '') => ({ after: `\nShell cwd was reset to ${to}${extra}` });
    // The note is text of the result, which the command may have printed itself: it leads into a private directory, never out of one.
    await expectHeld([bash('cd /data/clients && ls', reset('/work/app')), bash('cat build.log')], [0, 1]);
    await expectHeld([bash("cd /data/clients && echo 'Shell cwd was reset to /work/app'", reset('/work/app')), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /tmp', reset('/data/clients')), bash('cat list.csv')], [1]);
    // Not at the end, not on a line of its own, or after a command that changed nothing: the note may be text the command printed.
    await expectHeld([bash('cd /data/clients && cat notes', reset('/work/app', '\nmore')), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data/clients && cat notes', { after: ' Shell cwd was reset to /work/app' }), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data/clients'), bash('cat notes', reset('/work/app')), bash('cat list.csv')], [0, 1, 2]);
    // From one private directory into another the note leaves the directory unknown: a later `cd ..` cannot climb out of the real one, which stands deeper.
    await expectHeld([bash("cd /data/clients/reports && echo 'Shell cwd was reset to /data/clients'", reset('/data/clients')), bash('cd ..'), bash('cat list.csv')], [0, 2]);
  });

  it.each([
    ['a redirection before the change', '>/dev/null cd /data/clients'],
    ['a redirection of a descriptor before the change', '2>&1 cd /data/clients'],
    ['a redirection that writes over a file, before the change', '>|/tmp/log cd /data/clients'],
    ['a here-string before the change', '<<<x cd /data/clients'],
    ['an option of command before the change', 'command -p cd /data/clients'],
    ['an option of time before the change', 'time -p cd /data/clients'],
    ['a change behind syntax the tracker does not read, in a call that names the directory', 'eval "cd /data/clients"'],
  ])('enters it through %s', async (_label, command) => {
    await expectHeld([bash(command), bash('cat list.csv')], [0, 1]);
  });

  // A relative target names no listed path, so only the reading of the change itself leads into the directory.
  it.each([
    ['a here-string', '<<<x cd clients'],
    ['an option of command', 'command -p cd clients'],
    ['options of command ended by --', 'command -p -- cd clients'],
    ['a backslash inside the command name', 'c\\d clients'],
    ['a here-string with a descriptor', '3<<<x cd clients'],
    ['builtin ended by --', 'builtin -- cd clients'],
    ['an escaped builtin', 'buil\\tin cd clients'],
    ['an escaped command', 'comm\\and -p cd clients'],
    ['two options of command', 'command -p -p cd clients'],
    ['an option of time', 'time -p cd clients'],
  ])('enters it by a relative change after %s', async (_label, command) => {
    await expectHeld([bash('cd /data'), bash(command), bash('cat list.csv')], [1, 2]);
  });

  it('enters a listed directory whose name starts with a hyphen after cd --', async () => {
    await expectHeld([bash('cd /data'), bash('cd -- -clients'), bash('cat list.csv')], [1, 2], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/-clients' } });
  });

  it('follows PowerShell: Set-Location and Push-Location, backslashes as separators, no subshell for a pipeline or parentheses', async () => {
    const ps = (command) => call('PowerShell', { command });
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Data\\Private' };
    await expectHeld([ps('Set-Location -Path C:\\Data'), ps('Get-Content Private\\a.txt'), ps('sl .\\Private | Out-Null'), ps('Get-Content a.txt')], [1, 2, 3], { env });
    // Pop-Location out of the private directory is no plain change, so it stays; a Set-Location to a literal path leaves it.
    await expectHeld([ps('(Push-Location C:\\Data\\Private)'), ps('Get-Content a.txt'), ps('Pop-Location'), ps('Get-Content b.txt'), ps('Set-Location C:\\Work'), ps('Get-Content c.txt')], [0, 1, 3], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('chdir "C:\\Data\\Private"; Get-Content a.txt'), ps('Get-ChildItem')], [0, 1], { env });
    // A parameter that takes a value (a common one such as -ErrorAction) is passed over with its value, so the path after it is the target.
    for (const change of ['Set-Location -ErrorAction Stop -Path C:\\Data\\Private', 'Set-Location -ErrorAction:Stop C:\\Data\\Private', 'Set-Location -PassThru -LiteralPath:C:\\Data\\Private', 'sl -ea Stop -Verbose C:\\Data\\Private', 'Set-Location -ErrorAction Stop -- C:\\Data\\Private']) {
      await expectHeld([ps(change), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1], { env, cwd: 'C:\\Work' });
    }
    // A drive with no slash after it is relative to the directory on that drive.
    await expectHeld([ps('Set-Location C:\\Data'), ps('Set-Location C:Private'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [1, 2], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Set-Location C:'), ps('Get-Content list.csv')], [0, 1, 2], { env, cwd: 'C:\\Data\\Private' });
    // On another drive it is relative to the directory of that drive, which is not tracked: not the one of this drive.
    await expectHeld([ps('Set-Location C:\\Data'), ps('Set-Location D:Private'), ps('Get-Content list.csv')], [], { env, cwd: 'C:\\Work' });
    // A path from the root with no drive is on the drive of the directory.
    await expectHeld([ps('Set-Location C:\\Work'), call('Read', { file_path: '\\Data\\Private\\list.csv' }), call('Read', { file_path: '/Data/Private/b.csv' })], [1, 2], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location D:\\Work'), call('Read', { file_path: '\\Data\\Private\\list.csv' })], [], { env, cwd: 'D:\\Work' });
    // A here-string holds data only, its quotes and line breaks too; the closing line starts with '@ or "@.
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps("$x=@'\n'\nSet-Location C:\\Work &&\n'@"), ps('Get-Content list.csv')], [0, 1, 2], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('$x=@"\n"\nSet-Location C:\\Work &&\n"@'), ps('Get-Content list.csv')], [0, 1, 2], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps("$x=@'\nnote ' here\n'@\nSet-Location C:\\Work"), ps('Get-Content list.csv')], [0, 1], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps("$x=@'\r\nnote\r\n'@\r\nSet-Location C:\\Work"), ps('Get-Content list.csv')], [0, 1], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps("$x=@'\r\n'\r\nSet-Location C:\\Work &&\r\n'@"), ps('Get-Content list.csv')], [0, 1, 2], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('$x=@"\n\'@\nSet-Location C:\\Work &&\n"@'), ps('Get-Content list.csv')], [0, 1, 2], { env, cwd: 'C:\\Work' });
    await expectHeld([ps("Set-Location @'\nC:\\Data\\Private\n'@"), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1], { env, cwd: 'C:\\Work' });
    // A backtick at the end of a line inside double quotes continues the word.
    await expectHeld([ps('Set-Location "C:\\Data\\Pri`\nvate"'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1], { env, cwd: 'C:\\Work' });
    // .. at the root of a drive stays there.
    const root = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Private' };
    await expectHeld([ps('Set-Location C:\\'), ps('Set-Location ..'), ps('Get-Content Private\\list.csv')], [2], { env: root, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Private'), ps('Set-Location ..\\..\\..'), ps('Set-Location Private'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 2, 3], { env: root, cwd: 'C:\\Work' });
    // Only a parameter that -StackName starts with names a stack; the value of -Path is a path.
    await expectHeld([ps('Set-Location C:\\Data'), ps("Push-Location -Path '-secret'"), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [1, 2],
      { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Data\\-secret' }, cwd: 'C:\\Work' });
    // Nor is it a switch: -Path '-wi' is no -WhatIf, -Path '-st' no -StackName.
    for (const name of ['-wi', '-st']) {
      await expectHeld([ps('Set-Location C:\\Data'), ps(`Push-Location -Path '${name}'`), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [1, 2],
        { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: `C:\\Data\\${name}` }, cwd: 'C:\\Work' });
    }
    // A named stack (-StackName) is not followed: the one stack kept here is not it.
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Push-Location C:\\Work -StackName s1'), ps('Set-Location C:\\Work'), ps('Push-Location C:\\Else -StackName s2'),
      ps('Pop-Location -StackName s1'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 5], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Push-Location C:\\Work -st:s1'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 2], { env, cwd: 'C:\\Work' });
    // A change a module qualifies inside text that runs is taken as entering a directory it names.
    await expectHeld([ps("Invoke-Expression 'Microsoft.PowerShell.Management\\Set-Location C:\\Data\\Private'"), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1], { env, cwd: 'C:\\Work' });
    // A module may qualify the name of the command.
    await expectHeld([ps('Microsoft.PowerShell.Management\\Set-Location C:\\Data\\Private'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Microsoft.PowerShell.Management\\Set-Location C:\\Work'), ps('Get-Content list.csv')], [0], { env, cwd: 'C:\\Work' });
    // Two single quotes in a row are one inside a single-quoted word.
    const quoted = { OMC_JEV_COMPACT_PRIVATE_PATHS: "C:\\Data\\Client's" };
    await expectHeld([ps("Set-Location 'C:\\Data\\Client''s'"), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1], { env: quoted, cwd: 'C:\\Work' });
    await expectHeld([ps("Set-Location 'C:\\Data\\Client''s' -PassThru"), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1], { env: quoted, cwd: 'C:\\Work' });
    // An explicit false -WhatIf makes the change; any other value of it makes none.
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Set-Location -WhatIf:$false C:\\Work'), ps('Get-Content list.csv')], [0], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Set-Location -wi:0 C:\\Work'), ps('Get-Content list.csv')], [0], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('Set-Location -WhatIf:$true C:\\Work'), ps('Get-Content list.csv')], [0, 1, 2], { env, cwd: 'C:\\Work' });
    // The aliases of the common switches take no value: the word after one is the target.
    for (const alias of ['vb', 'db', 'wi', 'cf']) {
      await expectHeld([ps(`Set-Location -${alias} C:\\Data\\Private`), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 1], { env, cwd: 'C:\\Work' });
    }
    // A block comment runs nothing, over any number of lines (a call of nothing else reads nothing).
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('<#\nSet-Location C:\\Work\n#>'), ps('Get-Content list.csv'), ps('Set-Location C:\\Work')], [0, 2], { env, cwd: 'C:\\Work' });
    await expectHeld([ps('Set-Location C:\\Data\\Private'), ps('<# note #> Set-Location C:\\Work'), ps('Get-Content list.csv')], [0], { env, cwd: 'C:\\Work' });
    // return, exit, break, continue and throw may end the script before the change after them.
    for (const word of ['return', 'exit', 'break', 'continue', 'throw']) {
      await expectHeld([ps('Set-Location C:\\Data\\Private'), ps(`${word}; Set-Location C:\\Work`), ps('Get-Content list.csv')], [0, 1, 2], { env, cwd: 'C:\\Work' });
    }
    // -WhatIf only tells what the change would do: the private directory is not left.
    for (const change of ['Set-Location -WhatIf C:\\Work', 'sl -wi C:\\Work', 'Set-Location C:\\Work -WhatIf:$true']) {
      await expectHeld([ps('Set-Location C:\\Data\\Private'), ps(change), ps('Get-Content list.csv')], [0, 1, 2], { env, cwd: 'C:\\Data\\Private' });
    }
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

  it('holds the calls before it as well when the session stands in that directory, since it may have been there before', async () => {
    const calls = [bash('cat build.log'), bash('cat list.csv')];
    await expectHeld(calls, [0, 1], { start: '/work/app', cwd: '/data/clients', messages: withTrace(calls, traced('Bash(cd /data/clients && ls)'), 1) });
  });

  it('is not followed from the trace of another tool', async () => {
    const calls = [bash('cat build.log')];
    await expectHeld(calls, [], { messages: withTrace(calls, traced('Agent(cd /data/clients)')) });
  });
});

describe('the stack of pushd across subshells and calls that run apart', () => {
  it('keeps a subshell popd from emptying the stack of the shell', async () => {
    await expectHeld([bash('cd /data/clients && pushd /work/app'), bash('(popd)'), bash('popd'), bash('cat list.csv')], [0, 1, 2, 3]);
  });

  it('keeps a background popd from emptying the stack of the shell', async () => {
    const apart = bash('popd');
    apart.input.run_in_background = true;
    await expectHeld([bash('cd /data/clients && pushd /work/app'), apart, bash('popd'), bash('cat list.csv')], [0, 1, 2, 3]);
  });

  it('keeps the stack when the shell certainly left the directory and a subshell pops it', async () => {
    await expectHeld([bash('cd /data/clients'), bash('pushd /work/app'), bash('(popd)'), bash('popd'), bash('cat list.csv')], [0, 2, 3, 4]);
  });

  it('keeps the stack when the shell certainly left the directory and a background call pops it', async () => {
    const apart = bash('popd');
    apart.input.run_in_background = true;
    await expectHeld([bash('cd /data/clients'), bash('pushd /work/app'), apart, bash('popd'), bash('cat list.csv')], [0, 2, 3, 4]);
  });

  it.each([
    ['a pushd after &&', 'false && pushd /tmp', [0, 2, 3]],
    ['a pushd after ||', 'true || pushd /tmp', [0, 2, 3]],
    // The pushd without a target may bring the private directory back, so its own call is held too.
    ['a pushd without a target after &&', 'false && pushd', [0, 1, 2, 3]],
    ['a pushd in a branch', 'if false; then pushd /tmp; fi', [0, 2, 3]],
  ])('keeps the private entry of the stack through %s that may not have run', async (_label, command, held) => {
    // pushd does not leave a private directory, so the cd after it does; the private entry stays on the stack.
    await expectHeld([bash('cd /data/clients; pushd /work/app; cd /work/app'), bash(command), bash('popd'), bash('cat list.csv')], held);
  });

  it('returns to the private entry of the stack after a pushd that failed', async () => {
    const failed = bash('pushd /missing', { isError: true });
    await expectHeld([bash('cd /data/clients; pushd /work/app; cd /work/app'), failed, bash('popd'), bash('cat list.csv')], [0, 3]);
  });

  // The stack after the first call is [/data/clients, /work/app] (the top last) under the shell in /work/app, and each command changes it the way
  // builtins/pushd.def does: pushd +1 rotates it to [/work/app, /data/clients] and stays in /work/app (the entry it brings up is the directory it is in), pushd -n
  // /tmp adds /tmp on top and stays, popd -n drops /work/app and stays. The popd that follows leads to the top: /data/clients after the turn and after popd -n,
  // /tmp after pushd -n. A popd that enters a private directory is held with the read behind it.
  it.each([
    ['a turn of the stack', 'pushd +1', [0, 6, 7]],
    ['pushd -n', 'pushd -n /tmp', [0]],
    ['popd -n', 'popd -n', [0, 6, 7]],
  ])('follows the entries of the stack through %s, to the one a later popd takes', async (_label, command, held) => {
    await expectHeld([bash('cd /data/clients; pushd /work/app'), bash('cd /work/app'), bash('pushd /tmp'), bash('cd /work/app'), bash(command), bash('cd /work/other'), bash('popd'), bash('cat list.csv')], held);
  });

  it('keeps the stack of the shell from a list that runs in the background', async () => {
    await expectHeld([bash('cd /data/clients'), bash('pushd /work/app'), bash('popd && true &'), bash('popd'), bash('cat list.csv')], [0, 2, 3, 4]);
  });

  it('reads the commands of a list that runs in the background in the directory its change leads to', async () => {
    await expectHeld([bash('cd /data/clients && cat list.csv &'), bash('cat build.log')], [0]);
  });

  it('reads the command after a list that runs in the background in the directory before the list, also inside a subshell', async () => {
    await expectHeld([bash('cd /data/clients'), bash('(cd /work/app && true & cat list.csv)'), bash('cat build.log')], [0, 1, 2]);
  });

  it('keeps a certain change made before a list that runs in the background, from a public directory', async () => {
    await expectHeld([bash('cd /work'), bash('cd /data/clients; sleep 1 &'), bash('cat build.log')], [1, 2]);
  });

  it('keeps the stack when the shell certainly left the directory and a monitor pops it', async () => {
    await expectHeld([bash('cd /data/clients'), bash('pushd /work/app'), call('Monitor', { command: 'popd' }), bash('popd'), bash('cat list.csv')], [0, 2, 3, 4]);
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
    // Standing in a private directory, the session may have been there already before a change the transcript shows into it (history it does not show):
    // the calls before that change are read from there as well.
    await expectHeld([bash('cat build.log'), bash('cd /data/clients'), bash('cat list.csv')], [0, 1, 2], { start: '/work/app', cwd: '/data/clients' });
    await expectHeld([bash('cat list.csv; cd /data/clients'), bash('cat other.csv')], [0, 1], { start: '/work/app', cwd: '/data/clients' });
    await expectHeld([bash('cat build.log'), bash('cd /data/clients'), bash('cd /work/app'), bash('cat build.log')], [1], { start: '/work/app', cwd: '/work/app' });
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

  it('reads the line of a private file whose name has a dot by its own name before a colon, whatever follows the dot', async () => {
    await expectHeld([bash('cd /data/store'), bash('cat build.log', output('keys.backup-2026:M'))], [1],
      { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/store/keys.backup-2026' } });
  });

  it('reads the line of a private file without an extension by its own name before a line number', async () => {
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/store/privatefile' };
    await expectHeld([bash('cd /data/store'), bash('grep -rn k .', output('privatefile:3:M')), bash('grep -C1 k p*', output('privatefile-4-M')),
      bash('cat build.log', output('privatefile: M'))], [1, 2], { env });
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

  it('keeps the notification of a background call that copies a withheld result out of every request', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const started = (id) => ({ text: (m) => `${m} Command running in background with ID: ${id}. Output is being written to: /tmp/tasks/${id}.output` });
    const background = (id, command) => ({ ...bash(command, started(id)), input: { command, run_in_background: true } });
    const notice = (id, body) => Object.freeze({ role: 'user', toolUses: [], handle: `n-${id}`, text: `<task-notification>\n<task-id>${id}</task-id>\n<output-file>/tmp/tasks/${id}.output</output-file>\n<summary>Task done</summary>\n<result>${body} ${'s'.repeat(7000)}</result>\n</task-notification>` });
    const calls = [{ ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` }, background('bcopy123', `printf '%s' ${IDENT}`), background('bpublic11', 'cat list.csv')];
    const all = conversation(calls);
    const at = 1 + calls.length * 2;
    const messages = [...all.slice(0, at), notice('bcopy123', 'NOTE-COPY'), notice('bpublic11', 'NOTE-PUBLIC'), ...all.slice(at)];
    const run = await compact(calls, { messages, env: { OMC_JEV_COMPACT_NOTIFICATIONS: '1', OMC_JEV_COMPACT_TARGET_PERCENT: '20' } });
    expect(run.record).toMatchObject({ result: 'jev', notifications: 2 });
    expect(run.body).toContain('NOTE-PUBLIC');
    expect(run.body).not.toContain('NOTE-COPY');
    expect(run.written).not.toContain('NOTE-COPY');
    expect(run.body).not.toContain(IDENT);
  });

  it('holds a read of the output file of a background call that ran there', async () => {
    const started = { text: (m) => `${m} Command running in background with ID: bkq1x2z3. Output is being written to: /tmp/tasks/bkq1x2z3.output` };
    const background = bash('cat list.csv', started);
    background.input.run_in_background = true;
    await expectHeld([bash('cd /data/clients'), background, bash('cd /work/app'), call('Read', { file_path: '/tmp/tasks/bkq1x2z3.output' })], [0, 1, 3]);
  });

  it('holds a read of the output file of an agent started in the background there', async () => {
    const started = { text: (m) => `${m} Async agent launched in the background with ID: a1b2c3d4. Output is being written to: /tmp/tasks/a1b2c3d4.output` };
    const agent = call('Agent', { description: 'count', prompt: 'count the rows', run_in_background: true }, started);
    await expectHeld([bash('cd /data/clients'), agent, bash('cd /work/app'), call('Read', { file_path: '/tmp/tasks/a1b2c3d4.output' })], [0, 1, 3], { score: 0 });
  });
});

describe('the trace of a call held for its directory', () => {
  const traceOf = (run, start) => run.out.messages.flatMap((m) => (m.text || '').split('\n')).find((l) => l.startsWith(`[compacted] Bash(${start}`));

  it('names the private path, once, also when the command is long', async () => {
    const long = `wc -l ${'a'.repeat(300)}`;
    const run = await compact([bash('cd /home/u/vault'), bash('cat today.md'), bash(long)]);
    expect(traceOf(run, 'cat today.md')).toBe('[compacted] Bash(cat today.md [private path /home/u/vault]) - result of 611 chars removed: withheld, the call names a private path or may run in one; to read a public file give its full path, or use a plain cd to a public directory first, as cd ./name or cd with an absolute path, since a bare name may be searched through CDPATH and a target with a variable, a substitution, a glob or a backslash is not read, so write the full literal path');
    expect(traceOf(run, 'wc -l')).toContain('a [private path /home/u/vault]) - result of');
    expect(traceOf(run, 'wc -l').indexOf(')') - '[compacted] Bash('.length).toBe(200);
    expect(traceOf(run, 'cd /home/u/vault')).toMatch(/^\[compacted\] Bash\(cd \/home\/u\/vault\) - result of 611 chars removed: withheld, .* \[dir [a-z0-9]+\]$/);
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

  it('writes no mark in a trace and reads no directory when the host summarizes', async () => {
    const session = await host({ score: 0, env: { OMC_JEV_COMPACT_PRIVATE_PATHS: undefined, OMC_JEV_COMPACT_TARGET: '0.1' } });
    await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...tail()]));
    const run = await session.compact(conversation([bash('cd /data/clients && ls'), bash('cd /work/app')]));
    expect(run.record).toMatchObject({ result: 'jev' });
    const traces = run.out.messages.flatMap((m) => (m.text || '').split('\n')).filter((l) => l.startsWith('[compacted] Bash(cd'));
    expect(traces).toHaveLength(2);
    for (const line of traces) expect(line).toMatch(/ chars removed$/);
    expect(run.cwdRead).not.toHaveBeenCalled();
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

  it('keeps a long directory stack and reads a long agent prompt in time linear in their length', async () => {
    const calls = [
      bash(`${'pushd /tmp;'.repeat(20_000)}${'pushd +1;cd -;'.repeat(10_000)}`),
      ...Array.from({ length: 200 }, () => bash('pushd /tmp')),
      call('Agent', { description: 'x', prompt: 'read the file clients. '.repeat(40_000) }),
    ];
    const started = Date.now();
    const run = await compact(calls);
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20000);
});

describe('copied text in long inputs', () => {
  it('holds a call that copies what a held copy derived from a withheld result', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const derived = 'c0ffee1234567890deadbeef5555aaaa';
    const calls = [
      { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      { ...bash(`printf %s ${IDENT} | sha256sum`), text: () => `${derived}  - ${'p'.repeat(400)}` },
      { ...bash(`echo ${derived}`), text: () => `${derived} ${'q'.repeat(400)}` },
      bash('grep -c r /work/app/a.txt'),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev', secret_held: 2 });
    expect(run.body).not.toContain(derived);
    expect(run.body).toContain(mark(3));
  });

  it('leaves the path words of an input out of the copy comparison', async () => {
    const path = '/work/app/build-2026-11-30-artifacts/report-final.txt';
    const calls = [
      { ...bash('cat /data/clients/today.md'), text: () => `see ${path} ${'v'.repeat(600)}` },
      bash(`wc -l ${path}`),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).toContain(mark(1));
  });

  it('compares a long input word without a slash in linear time', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const calls = [
      { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      call('Write', { file_path: '/work/app/big.txt', content: 'a'.repeat(100_000) }),
      bash('grep -c r /work/app/a.txt'),
    ];
    const started = Date.now();
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 30000);
});

// Score 0 and a low target: the public results before the tail give way to traces.
const TRACING = { score: 0, env: { OMC_JEV_COMPACT_TARGET: '0.1' } };

// The conversation after a compaction: the rows it installed (without the old tail), the new calls with ids from `from`, reads of public files and a new tail.
const followed = (run, calls, from, rows = run.out.messages) => {
  const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${from}-${k}.txt` }));
  return handled([...rows.slice(0, -2), ...turns([...calls, ...fillers], from), ...tail()]);
};

// The result of call i is in no request and no file when `held` names it, else in a request.
const expectSent = (run, calls, from, held) => {
  expect(run.record).toMatchObject({ result: 'jev' });
  calls.forEach((c, k) => {
    if (c.row) return;
    const label = `call ${from + k}: ${c.tool} ${JSON.stringify(c.input)}`;
    if (held.includes(k)) {
      expect(run.body, label).not.toContain(mark(from + k));
      expect(run.written, label).not.toContain(mark(from + k));
    } else expect(run.body, label).toContain(mark(from + k));
  });
};

const reply = (text) => ({ row: { role: 'assistant', text, toolUses: [] } });
const typedByUser = (text) => ({ row: { role: 'user', text, toolUses: [] } });
const traceRows = (run) => run.out.messages.filter((m) => m.role === 'assistant' && m.text.includes('[compacted] '));
const rowWith = (run, part) => traceRows(run).find((m) => m.text.includes(part))?.text;
const lineWith = (run, part) => rowWith(run, part)?.split('\n').find((l) => l.includes(part));

describe('the directory of the shell at the next compactions', () => {
  const visit = [bash('cd /data/clients && ls'), bash('cat list.csv'), bash('cd /work/app && npm test')];

  it('scores the calls again after a traced change out of a private directory, at a second and a third compaction', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation(visit));
    expectSent(one, visit, 0, [0, 1]);
    expect(lineWith(one, 'npm test')).toMatch(/^\[compacted\] Bash\(cd \/work\/app && npm test\) - result of \d+ chars removed \[dir [a-z0-9]+\]$/);
    const second = [bash('npm run build'), bash('cat src/a.js'), call('Read', { file_path: 'README.md' }), bash('cd /data/clients && ls'), bash('cat other.csv'), bash('cd /work/app && make'), bash('git status')];
    const two = await session.compact(followed(one, second, 100));
    expectSent(two, second, 100, [3, 4]);
    expect(two.record).toMatchObject({ secret_skipped: 2 });
    expect(lineWith(two, 'git status')).not.toContain('private path');
    const third = [bash('npm test'), bash('cd /home/u/vault'), bash('cat today.md'), bash('cd /work/app && ls'), bash('cat build.log')];
    const three = await session.compact(followed(two, third, 200));
    expectSent(three, third, 200, [1, 2]);
  });

  it('keeps a call held for copying a withheld result held in the next compaction', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const session = await host({ env: { OMC_JEV_COMPACT_ARCHIVE: 'active' } });
    const first = [
      { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(6000)}` },
      { ...call('Write', { file_path: '/work/app/copy.md', content: `today: ${IDENT}` }), text: () => `File written ${IDENT}` },
    ];
    const one = await session.compact(conversation(first));
    expect(one.record).toMatchObject({ result: 'jev' });
    expect(one.body).not.toContain(IDENT);
    const two = await session.compact(followed(one, [bash('grep -c r /work/app/a.txt')], 100));
    expect(two.record).toMatchObject({ result: 'jev' });
    expect(two.body).not.toContain(IDENT);
    expect(two.written).not.toContain(IDENT);
  });

  it('keeps a copying call held that stood in the tail when its source was traced', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const session = await host({ env: { OMC_JEV_COMPACT_ARCHIVE: 'active' } });
    const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${k}.txt` }));
    const source = { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(6000)}` };
    const copy = { ...call('Write', { file_path: '/work/app/copy.md', content: `today: ${IDENT}` }), text: () => `File written ${IDENT}` };
    const rows = handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([source, ...fillers]), ...turns([copy], 50), ...tail()]);
    const one = await session.compact(rows);
    expect(one.record).toMatchObject({ result: 'jev' });
    expect(JSON.stringify(one.out.messages)).toContain('cat /data/clients/today.md) - result of 6021 chars removed');
    const two = await session.compact(followed(one, [bash('grep -c r /work/app/a.txt')], 100));
    expect(two.record).toMatchObject({ result: 'jev' });
    expect(two.body).not.toContain(IDENT);
    expect(two.written).not.toContain(IDENT);
  });

  it('keeps the directory a traced change left the shell in', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const first = [bash('cd /data/clients'), bash('cd /data && ls')];
    const one = await session.compact(conversation(first));
    const second = [bash('cat clients/list.csv'), bash('cat build.log')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });

  it('keeps the directory a traced change left it in when another change came between two compactions', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation(visit));
    const second = [bash('cd /data && ls'), bash('cat build.log')];
    const two = await session.compact(followed(one, second, 100));
    expectSent(two, second, 100, []);
    const third = [bash('cat clients/list.csv'), bash('cat notes.log')];
    expectSent(await session.compact(followed(two, third, 200)), third, 200, [0]);
  });

  it.each([
    // Two certain calls, since the joined form may not leave the directory at all under the rule above.
    ['popd', [bash('cd /data/clients'), bash('pushd /tmp; cd /tmp')], [bash('cat a.log'), bash('popd'), bash('cat list.csv')], [1, 2]],
    ['cd -', [bash('cd /data/clients'), bash('cd /work/app')], [bash('cat a.log'), bash('cd - && ls'), bash('cat list.csv')], [1, 2]],
  ])('keeps the way back of %s to the directory of an earlier compaction', async (_label, leave, second, held) => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation(leave));
    expectSent(await session.compact(followed(one, second, 100)), second, 100, held);
  });

  // The result row between a traced change out of a private directory and a later change back goes with its result, so the two rows are one message at
  // the next compaction. The later call (a turn of the stack, with next to no output) stays in the conversation.
  it('keeps a later change into a private directory when its row is joined to the row of an earlier mark', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${k}.txt` }));
    const calls = [bash('cd /data/clients && pushd /tmp'), ...fillers, bash('cd /work/app && npm test'), bash('pushd +$n', { text: () => 'ok' }), bash('git status')];
    const one = await session.compact(handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns(calls), ...tail()]));
    expect(lineWith(one, 'npm test')).toContain('[dir ');
    expect(one.out.messages.some((m) => m.toolUses?.some((u) => u.tool_use_id === 't10'))).toBe(true);
    const second = [bash('cat a.txt')];
    const two = await session.compact(followed(one, second, 100));
    expectSent(two, second, 100, [0]);
    expect(rowWith(two, 'npm test')).toBeDefined();
    expect(two.out.messages.find((m) => m.text === rowWith(two, 'npm test')).toolUses.map((u) => u.tool_use_id)).toContain('t10');
    const third = [bash('cat b.txt')];
    expectSent(await session.compact(followed(two, third, 200)), third, 200, [0]);
  });

  it('keeps an agent report of a private directory back when the changes into and out of it stood in the same message', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const use = (id, c) => ({ role: 'assistant', text: `Step ${id}.`, toolUses: [{ tool_use_id: id, tool: c.tool, input: c.input }] });
    const result = (id, text) => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false }] });
    const long = (name) => `${name} ${'v'.repeat(600)}`;
    const first = conversation([bash('cd /data && ls')]);
    const parallel = [
      use('p0', bash('cd clients')), use('p1', call('Task', { description: 'count', prompt: 'count the rows' })), use('p2', bash('cd /work/app && ls')),
      result('p0', long('ENTER')), result('p1', 'AGENT-REPORT'), result('p2', long('LEAVE')),
    ];
    const one = await session.compact(handled([...first.slice(0, 3), ...parallel, ...first.slice(3)]));
    expect(resultOf(one.out.messages, 'p1')?.text).toBe('AGENT-REPORT');
    const second = [bash('cat build.log')];
    const two = await session.compact(followed(one, second, 100));
    expectSent(two, second, 100, []);
    expect(two.body).not.toContain('AGENT-REPORT');
    expect(two.record).toMatchObject({ secret_held: 1 });
  });

  it.each([
    ['a search that listed a private file', call('Grep', { pattern: 'x' }, { text: () => 'clients/a.csv:3:HELD-RESULT' })],
    ['an agent whose prompt led into a private directory', call('Task', { description: 'count', prompt: 'count clients/a.csv' }, { text: () => 'HELD-RESULT' })],
  ])('keeps %s back when the change of its directory stood in the same message', async (_label, kept) => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const use = (id, c) => ({ role: 'assistant', text: `Step ${id}.`, toolUses: [{ tool_use_id: id, tool: c.tool, input: c.input }] });
    const result = (id, text) => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError: false }] });
    const first = conversation([bash('cd /tmp && ls')]);
    const parallel = [use('p0', bash('cd /data')), use('p1', kept), result('p0', `ENTER ${'v'.repeat(600)}`), result('p1', kept.text())];
    const one = await session.compact(handled([...first.slice(0, 3), ...parallel, ...first.slice(3)]));
    expect(one.body).not.toContain('HELD-RESULT');
    expect(resultOf(one.out.messages, 'p1')).toBeDefined();
    const two = await session.compact(followed(one, [bash('cat build.log')], 100));
    expect(two.record).toMatchObject({ result: 'jev', secret_held: 1 });
    expect(two.body).not.toContain('HELD-RESULT');
    const three = await session.compact(followed(two, [bash('cat other.log')], 200));
    expect(three.body).not.toContain('HELD-RESULT');
  });

  // Without session.start the calls are read from the directory the session stands in, which may be another one at the next compaction.
  it('keeps a result back that the directory of the session held, after the session left it', async () => {
    const session = await host({ ...TRACING, cwd: '/data' });
    const calls = [call('Grep', { pattern: 'x' }, { text: () => 'clients/a.csv:3:HELD-RESULT' })];
    const one = await session.compact(conversation(calls));
    expect(one.body).not.toContain('HELD-RESULT');
    expect(resultOf(one.out.messages, 't0')).toBeDefined();
    session.setCwd('/work/app');
    const two = await session.compact(followed(one, [bash('cat build.log')], 100));
    expect(two.record).toMatchObject({ result: 'jev' });
    expect(two.body).not.toContain('HELD-RESULT');
  });

  it('traces a call of the tail that the directory of the session held, at the compaction after the session left it', async () => {
    const session = await host({ ...TRACING, start: '/work/app', cwd: '/data/clients' });
    const messages = conversation([]);
    const one = await session.compact(handled([...messages.slice(0, -2), ...turns([bash('cat list.csv')], 50), ...tail()]));
    expect(resultOf(one.out.messages, 't50')).toBeDefined();
    session.setCwd('/work/app');
    const two = await session.compact(followed(one, [bash('cat build.log')], 100));
    expect(two.record).toMatchObject({ result: 'jev', secret_skipped: 1 });
    expect(two.body).not.toContain(mark(50));
    expect(two.written).not.toContain(mark(50));
  });

  // A cleared conversation in a private directory: the change cannot be followed, so the reading from the directory of the session stays private.
  it('keeps what the reading from the directory of the session left in a row with a mark', async () => {
    const session = await host({ ...TRACING, start: '/work/app', cwd: '/data/clients' });
    const one = await session.compact(conversation([bash('cd "$BUILD_DIR"')]));
    expect(lineWith(one, 'BUILD_DIR')).toContain('[dir ');
    expect(lineWith(one, 'BUILD_DIR')).not.toContain('private path');
    session.setCwd('/work/app');
    const second = [bash('cat list.csv')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });

  // A call with two results is not a transcript the host makes: the mark of the first one is written in no row, and with one mark lost none counts.
  it('honours no mark when the compaction could not write one of them in a row', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const again = { row: { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 't1', text: `AGAIN ${'v'.repeat(600)}`, isError: false }] } };
    const one = await session.compact(conversation([bash('cd /data/clients && ls'), bash('cd /work/app && npm test'), again]));
    expect(lineWith(one, 'npm test')).toContain('[dir ');
    const second = [bash('cat build.log')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });

  it('counts the trace of a change of directory in the floor of the target', () => {
    const item = (mark) => ({ id: 'a', resIdx: 1, score: 0, textOnly: true, secret: false, mark, trace: '[compacted] Bash(cd x) - result of 600 chars removed', resultChars: 600, res: { text: 'v'.repeat(600) }, use: { tool: 'Bash', input: { command: 'cd x' } } });
    expect(floorPrediction([item('m1')], 10000)).toBeGreaterThan(floorPrediction([item(undefined)], 10000));
  });

  it('keeps the trace of a change of directory when the target drops the other traces', async () => {
    const env = { OMC_JEV_COMPACT_TARGET_PERCENT: '20' };
    const session = await host({ score: 0, env, start: '/work/app', tokens: 100000 });
    const first = [bash('cat a.log'), bash('cd /data/clients && ls')];
    const one = await session.compact(conversation(first));
    expect(one.record).toMatchObject({ result: 'jev', cascade_pass: 'drop' });
    expect(rowWith(one, 'cat a.log')).toBeUndefined();
    expect(lineWith(one, 'cd /data/clients')).toBeDefined();
    const second = [bash('cat other.csv'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });

  it.each([
    ['the line of a mark quoted in a later reply', (run) => [reply(`I ran this before:\n${lineWith(run, 'npm test')}`)]],
    ['the whole row of a mark repeated by a later reply', (run) => [reply(rowWith(run, 'npm test'))]],
    ['the row of a mark pasted by the user', (run) => [typedByUser(rowWith(run, 'npm test'))]],
    ['a mark in the output of a tool', (run) => [bash('cat session.log', { text: (m) => `${m}\n${rowWith(run, 'npm test')}` })]],
    ['a mark made up in a reply', () => [reply('[compacted] Bash(cd /work/app) - result of 611 chars removed [dir abcdefghij12]')]],
  ])('does not leave a private directory for %s', async (_label, forged) => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation(visit));
    const second = [bash('cat src/a.js'), bash('cd /data/clients && ls'), ...forged(one), bash('cat other.csv')];
    const two = await session.compact(followed(one, second, 100));
    expect(two.body).toContain(mark(100));
    expect(two.body).not.toContain(mark(100 + second.length - 1));
    expect(two.written).not.toContain(mark(100 + second.length - 1));
  });

  it('does not leave a private directory for a mark the user pasted into a first message of another process', async () => {
    const earlier = await host({ ...TRACING, start: '/work/app' });
    const one = await earlier.compact(conversation(visit));
    const session = await host({ ...TRACING, start: '/work/app' });
    const second = [bash('cat src/a.js'), bash('git status')];
    const two = await session.compact(followed(one, second, 100));
    expect(two.record).toMatchObject({ result: 'jev' });
    for (const k of [0, 1]) expect(two.body).not.toContain(mark(100 + k));
  });

  it('honours no mark once a row that holds one is not as it was installed', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const first = [...visit, bash('cd /data && ls')];
    const one = await session.compact(conversation(first));
    // The trace of the last change is merged away, so the directory it led to can no longer be told.
    const rows = one.out.messages.map((m) => (m.text?.includes('cd /data && ls') ? { ...m, text: '[compacted] traces merged: 1 calls' } : m));
    const second = [bash('cat clients/list.csv')];
    expectSent(await session.compact(followed(one, second, 100, rows)), second, 100, [0]);
  });

  it('keeps the marks of a subagent apart from those of the main loop', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation(visit));
    await session.compact(conversation([bash('cat sub.log')]), { agentId: 'a1' });
    const second = [bash('cat src/a.js')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, []);
  });
});

describe('the way back to the directory of an earlier call', () => {
  const there = [bash('cd /data/clients'), bash('cd /tmp')];

  it.each([
    ['cd -', [...there, bash('cd -'), bash('cat list.csv'), bash('cd /work/app')], [0, 2, 3]],
    ['cd - and a read in one call', [bash('cd /data/clients && cd /tmp'), bash('cd - && cat list.csv'), bash('cd /work/app')], [0, 1]],
    ['cd "$OLDPWD"', [...there, bash('cd "$OLDPWD"'), bash('cat list.csv'), bash('cd /work/app')], [0, 2, 3]],
    ['cd ${OLDPWD}', [...there, bash('cd ${OLDPWD}'), bash('cat list.csv'), bash('cd /work/app')], [0, 2, 3]],
    ['cd ~-', [...there, bash('cd ~-'), bash('cat list.csv'), bash('cd /work/app')], [0, 2, 3]],
    ['a directory under $OLDPWD', [...there, bash('cd "$OLDPWD/2026"'), bash('cat list.csv'), bash('cd /work/app')], [0, 2, 3]],
    ['a file under $OLDPWD', [...there, bash('cat "$OLDPWD/list.csv"'), bash('head ~-/list.csv'), bash('cat build.log')], [0, 2, 3]],
  ])('leads back into a private directory by %s', async (_label, calls, held) => {
    await expectHeld(calls, held, { start: '/work/app' });
  });

  it.each([
    ['a change that failed', [bash('cd /nope', { isError: true }), bash('cd -'), bash('cat list.csv')], [0, 3, 4]],
    ['a change the shell reported as failed, in one call with the way back', [bash('cd /nope; cd - && cat list.csv', { text: (m) => `${m} bash: line 1: cd: /nope: No such file or directory` })], [0, 2]],
    ['a change that may not have run', [bash('true || cd /tmp'), bash('cd -'), bash('cat list.csv')], [0, 3, 4]],
  ])('is not replaced by %s', async (_label, calls, held) => {
    await expectHeld([...there.slice(0, 1), bash('cd /work/app'), ...calls], held, { start: '/work/app' });
  });

  it('is not told by a way back that leads to no private directory', async () => {
    await expectHeld([bash('cd /work/lib'), bash('cd /work/app'), bash('cd -'), bash('cat build.log'), bash('cat "$OLDPWD/a.log"')], [], { start: '/work/app' });
  });
});

describe('the transcript after a summary of the host', () => {
  const short = (calls) => handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns(calls, 50), ...tail()]);
  const after = [bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];

  it.each([
    ['the directory the session stands in', '/data/clients', [bash('ls')]],
    ['the commands before the summary, when the host cannot tell the directory', null, [bash('cd /data/clients && ls')]],
  ])('is read from %s', async (_label, cwd, before) => {
    const session = await host({ start: '/work/app', cwd });
    const one = await session.compact(short(before));
    expect(one.record).toMatchObject({ result: 'fallback', reason: 'too_few_messages' });
    session.setCwd('/work/app');
    expectSent(await session.compact(conversation(after)), after, 0, [0]);
  });

  it('is read from the public directory the host tells, where a relative path leads into a private one', async () => {
    const session = await host({ start: '/work/app', cwd: '/data' });
    await session.compact(short([bash('ls')]));
    session.setCwd('/work/app');
    const calls = [bash('cat clients/list.csv'), bash('cat build.log')];
    expectSent(await session.compact(conversation(calls)), calls, 0, [0]);
  });

  it('is read from there after a compaction in the shadow mode as well', async () => {
    const session = await host({ start: '/work/app', cwd: '/data/clients', env: { OMC_JEV: 'compaction:shadow' } });
    const one = await session.compact(conversation([bash('ls')]));
    expect(one.record).toMatchObject({ result: 'shadow' });
    session.setCwd('/work/app');
    const two = await session.compact(conversation(after));
    expect(two.body).not.toContain(mark(0));
    expect(two.body).toContain(mark(2));
  });

  it('is read from the public directory the session stands in after a start in a private one', async () => {
    const session = await host({ start: '/data/clients', cwd: '/work/app' });
    await session.compact(short([bash('cd /work/app')]));
    const calls = [bash('cat build.log')];
    expectSent(await session.compact(conversation(calls)), calls, 0, []);
  });

  it('keeps its start when the summary is skipped, as the transcript stays', async () => {
    const session = await host({ start: '/work/app', cwd: '/data/clients' });
    await session.compact(short([bash('ls')]), { summary: { skip: 'not now' } });
    session.setCwd('/work/app');
    const calls = [bash('cat build.log')];
    expectSent(await session.compact(conversation(calls)), calls, 0, []);
  });

  it('keeps a subagent in a private directory across its summary when a change out of it still awaits its result', async () => {
    const session = await host({ start: '/work/app' });
    const open = { role: 'assistant', text: 'Step 51.', toolUses: [{ tool_use_id: 't51', tool: 'Bash', input: { command: 'cd /missing' } }] };
    await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns([bash('cd /data/clients')], 50), open, ...tail()]), { agentId: 'a1' });
    const calls = [bash('cat list.csv')];
    expectSent(await session.compact(conversation(calls), { agentId: 'a1' }), calls, 0, [0]);
    // A change into one that still awaits its result is taken: it may have happened.
    const into = { role: 'assistant', text: 'Step 51.', toolUses: [{ tool_use_id: 't51', tool: 'Bash', input: { command: 'cd /data/clients' } }] };
    await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns([bash('ls')], 50), into, ...tail()]), { agentId: 'a2' });
    expectSent(await session.compact(conversation(calls), { agentId: 'a2' }), calls, 0, [0]);
  });

  it('is read from the commands of a subagent for its own compaction only', async () => {
    const session = await host({ start: '/work/app' });
    await session.compact(short([bash('cd /data/clients && ls')]), { agentId: 'a1' });
    const calls = [bash('cat list.csv')];
    expectSent(await session.compact(conversation(calls), { agentId: 'a1' }), calls, 0, [0]);
    expectSent(await session.compact(conversation(calls)), calls, 0, []);
  });
});

describe('a directory is inside an entry only from a whole segment', () => {
  const ordinary = [bash('cat src/index.ts'), bash('npm test'), call('Read', { file_path: 'README.md' }), bash('git diff'), call('Grep', { pattern: 'export' })];

  it.each([
    ['a sibling that only starts with the name', '~/notes', '/home/u/notes-app'],
    ['a sibling of an entry written in full', '/data/clients', '/data/clients-old/app'],
    ['a name that only holds an entry without a slash', 'secrets', '/home/u/secrets-manager'],
    ['a name that only ends like an entry of two segments', 'team/secrets', '/srv/myteam/secrets'],
    ['the same names under another root', '/data/clients', '/mnt/data/clients'],
    ['a sibling on a Windows drive', '/data/clients', 'C:\\data\\clients-old'],
  ])('sends the results of %s', async (_label, entry, cwd) => {
    await expectHeld(ordinary, [], { start: cwd, cwd, env: { OMC_JEV_COMPACT_PRIVATE_PATHS: entry } });
  });

  it.each([
    ['the directory of an entry', '~/notes', '/home/u/notes'],
    ['a directory under it', '/data/clients', '/data/clients/2026'],
    ['a segment that is an entry without a slash', 'secrets', '/home/u/secrets/prod'],
    ['the segments of an entry of two', 'team/secrets', '/srv/team/secrets'],
    ['the same path on a Windows drive', '/data/clients', 'C:\\Data\\Clients\\2026'],
    ['the same path on a drive in the shell of Git for Windows', '/data/clients', '/c/data/clients'],
    ['the same path on a mounted drive', '/data/clients', '/mnt/c/data/clients/2026'],
    ['every directory when the entry is the root', '/', '/work/app'],
    ['a drive', 'C:\\', 'C:\\Work'],
  ])('holds the results of %s', async (_label, entry, cwd) => {
    await expectHeld([bash('cat index')], [0], { start: cwd, cwd, env: { OMC_JEV_COMPACT_PRIVATE_PATHS: entry } });
  });

  it('reads a relative path by whole segments too, and still takes a path named in the text as before', async () => {
    await expectHeld([bash('cd /mnt/data'), bash('cat clients/a.csv')], [], { start: '/work/app' });
    await expectHeld([bash('cd /srv/myteam'), bash('cat secrets/a')], [], { start: '/work/app', env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'team/secrets' } });
    await expectHeld([bash('cd /srv/x/team'), bash('cat secrets/a')], [1], { start: '/work/app', env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'team/secrets' } });
    await expectHeld([bash('cd C:/'), bash('cat data/clients/a.csv')], [1], { start: '/work/app' });
    await expectHeld([bash('cat /data/clients-old/a')], [0], { start: '/work/app' });
  });
});

describe('relative paths in the prose of an agent, message or task call', () => {
  it('keeps the report of a call whose prose leads into a private directory out of every request', async () => {
    const calls = [
      bash('cd /data'),
      call('Agent', { description: 'sum', prompt: 'Read clients/list.csv and report the totals' }),
      call('Task', { description: 'sum', prompt: 'cd clients and summarize every csv' }),
      call('Agent', { description: 'sum', prompt: 'Summarize every file in clients.' }),
      call('SendMessage', { to: 'worker', message: 'look at (./clients): it is new' }),
      call('Agent', { description: 'read ../data/clients/a.csv', prompt: 'go' }),
      call('Agent', { description: 'count', prompt: 'count the rows of build.log, not the clients-old ones.' }),
    ];
    const run = await expectHeld(calls, [1, 2, 3, 4, 5], { score: 0 });
    expect(run.record).toMatchObject({ secret_held: 5, secret_skipped: 0 });
    expect(resultOf(run.out.messages, 't1')).toBeDefined();
    expect(run.written).not.toContain('private path');
  });

  it('sends the report when the same words lead nowhere private', async () => {
    await expectHeld([bash('cd /work'), call('Agent', { description: 'sum', prompt: 'cd clients and read clients/list.csv' })], []);
  });
});

describe('changes of directory in other written forms', () => {
  it.each([
    ['pushd +1', 'pushd +1'],
    ['pushd -0', 'pushd -0'],
    ['popd +1', 'popd +1'],
  ])('stays held after a turn of the stack (%s) while the stack holds a private directory', async (_label, turn) => {
    // pushd +1 and pushd -0 bring /data/clients to the top and go there (their own call is held); popd +1 drops it and stays where the shell stands.
    await expectHeld([bash('cd /data/clients'), bash('pushd /tmp'), bash(turn), bash('cat list.csv'), bash('cd /work/app')], turn === 'popd +1' ? [0, 3] : [0, 2, 3]);
  });

  it('holds nothing after a turn of a stack without a private directory', async () => {
    await expectHeld([bash('cd /work && pushd /tmp'), bash('pushd +1'), bash('cat list.csv')], []);
  });

  it('reads a backslash before a character of a name as Bash does, and as a Windows path too', async () => {
    await expectHeld([bash('cd /data/cl\\ients'), bash('cat list.csv'), bash('cd /work/app')], [0, 1]);
    await expectHeld([bash('cd /data'), bash('cat cl\\ients/a.csv'), bash('cat /da\\ta/clients/b.csv'), bash('cat build.log')], [1, 2]);
    await expectHeld([bash('cd C:\\Data\\Private'), bash('cat a.txt')], [0, 1], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Data\\Private' }, cwd: 'C:\\Work' });
  });
});

describe('forms the transcript must not be read for', () => {
  it('passes session.start on with what the next handler returns', async () => {
    const session = await host({ start: '/work/app' });
    expect(session.started).toEqual([{ cwd: '/work/app', passedOn: true }]);
  });

  it('ends a subshell that is never closed with its call', async () => {
    await expectHeld([bash('echo a; (cd /data/clients && ls'), bash('cat build.log')], [0]);
  });

  it('reads a trace only at the start of a line', async () => {
    const calls = [bash('cat build.log')];
    const all = conversation(calls);
    const row = Object.freeze({ role: 'assistant', text: 'Earlier I saw [compacted] Bash(cd /data/clients && ls) - result of 9 chars removed', toolUses: [], handle: 'mid' });
    await expectHeld(calls, [], { messages: [all[0], row, ...all.slice(1)] });
  });

  it('reads no change after a word that may end the script, the function or the loop', async () => {
    for (const word of ['return', 'exit 0', 'logout', 'break', 'continue']) {
      await expectHeld([bash('cd /data/clients'), bash(`${word}; cd /work/app`), bash('cat list.csv')], [0, 1, 2]);
    }
  });

  it('reads a change behind assignments of any form as the verb', async () => {
    await expectHeld([bash('cd /data'), bash('X+=1 cd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    await expectHeld([bash('cd /data'), bash('a[1]=x cd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
  });

  it('reads a change behind an input duplication (<&) as one command', async () => {
    await expectHeld([bash('cd /data'), bash('0<&0 cd clients'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
    await expectHeld([bash('cd /data'), bash('cd clients <&-'), bash('cat list.csv'), bash('cd /work/app')], [1, 2]);
  });

  it('does not read an option as a relative path', async () => {
    await expectHeld([bash('cd /data'), bash('gcc -I/../clients main.c')], []);
  });

  it('reads an operand that starts with a hyphen after -- as a relative path', async () => {
    const env = { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/-clients' };
    await expectHeld([bash('cd /data'), bash('cat -- -clients/list.csv')], [1], { env });
    await expectHeld([bash('cd /data'), bash('cat -- -clients')], [1], { env });
    await expectHeld([bash('cd /data'), bash('cat -- -other/list.csv')], [], { env });
  });
});

describe('a host that never tells the directory', () => {
  it('is given only a moment', async () => {
    const session = await host({ start: '/work/app', cwd: 'hang' });
    const started = Date.now();
    const one = await session.compact(conversation([bash('cat build.log')]));
    expect(one.record).toMatchObject({ result: 'jev' });
    expect(Date.now() - started).toBeLessThan(1500);
    const again = Date.now();
    await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...tail()]));
    expect(Date.now() - again).toBeLessThan(1500);
  });
});

describe('a private path in the text of Jev and of the host', () => {
  it.each([
    ['a model that names a private path', 'jev-latest (/data/clients/x)', '[line omitted: secret path]'],
    ['a model whose second line names a private path', 'jev-latest\n/data/clients/x', 'jev-latest [line omitted: secret path]'],
    ['a model that names no private path', 'jev-latest', 'jev-latest'],
  ])('is left out of the record of the usage of Jev under %s', async (_label, model, expected) => {
    const run = await compact([bash('cat /data/clients/list.csv'), bash('cat notes.txt')], { env: { OMC_JEV_COMPACT_JEV_USAGE: 'active' }, jev: { model, usage: { input_tokens: 120, output_tokens: 30 } } });
    expect(run.record).toMatchObject({ result: 'jev', requests: 1, jev_usage: [{ model: expected, input_tokens: 120, output_tokens: 30 }] });
    expect(run.written).not.toContain('/data/clients');
  }, 20000);

  it.each([
    ['an error of the host', () => { throw new Error("EACCES: permission denied, open '/data/clients/state/x.json'"); }, 'host_error'],
    ['the text of a skip of the host', async () => ({ skip: 'compaction skipped: transcript at /data/clients/state/transcript.jsonl is locked' }), 'host_skipped'],
  ])('is left out of the detail of the own threshold under %s', async (_label, answer, reason) => {
    const session = await host({ env: { OMC_JEV_COMPACT_AT_PERCENT: '60' }, tokens: 190000 });
    session.$.session.compact = answer;
    const seen = new Set(session.files.keys());
    const reads = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    session.load(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns(reads), { role: 'user', text: 'Good, now sum up the results.', toolUses: [] }, { role: 'assistant', text: 'Summary: done.', toolUses: [] }]));
    const out = await session.handlers['turn.complete'](session.$, { isAborted: false }, async () => 'ok');
    expect(out).toBe('ok');
    const record = [...session.files.entries()].filter(([p]) => !seen.has(p)).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'own_threshold');
    expect(record).toMatchObject({ result: 'rejected', reason, detail: '[line omitted: secret path]' });
    expect([...session.files.entries()].filter(([p]) => !seen.has(p)).map(([, t]) => t).join('\n')).not.toContain('/data/clients');
  }, 20000);
});

describe('a verdict of an earlier pass with the verdicts off', () => {
  const allText = (out) => (out?.messages ?? []).map((m) => m.text ?? '').join('\n');
  const digits = '48291305'; // a run of 8 with a digit, the shortest quotation the comparison recognizes
  const body = `Report: ${'w'.repeat(2400)} PIN ${digits} ${'w'.repeat(2600)}`;
  const calls = [
    bash('cd /home/u/vault'),
    { ...bash('cat today.md'), text: () => `today: PIN ${digits} ${'v'.repeat(600)}` },
    { row: Object.freeze({ role: 'assistant', text: body, toolUses: [], handle: 'blk' }) },
  ];
  const withBlocks = { ...ENV, OMC_JEV_COMPACT_BLOCKS: 'active' };

  it('a first compaction without the list asks about the block and writes its verdict file', async () => {
    const s = await host({ score: 1 });
    s.$.env.get = async (n) => ({ ...withBlocks, OMC_JEV_COMPACT_PRIVATE_PATHS: '' })[n];
    const first = await s.compact(conversation(calls));
    expect(first.record).toMatchObject({ result: 'jev' });
    const verdicts = [...s.files.entries()].filter(([p]) => p.includes('/verdict-block-'));
    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts.some(([, t]) => t.includes('"level":1'))).toBe(true);
    expect(first.written).toContain('"level":1');
  });

  it('a second compaction with the verdicts off does not move a block that quotes a result this compaction withholds', async () => {
    const s = await host({ score: 1 });
    const list = ENV.OMC_JEV_COMPACT_PRIVATE_PATHS;
    s.$.env.get = async (n) => ({ ...withBlocks, OMC_JEV_COMPACT_PRIVATE_PATHS: list })[n];
    // The first compaction sees no withheld result: the block is asked about and its verdict file is written (under this list).
    await s.compact(conversation([calls[2]]));
    const verdicts = [...s.files.entries()].filter(([p]) => p.includes('/verdict-block-'));
    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts.some(([, t]) => t.includes('"level":1'))).toBe(true);
    // The second compaction adds the calls that read the vault file: the result is withheld, the stale verdict file names the block again, and the block quotes the result.
    s.$.env.get = async (n) => ({ ...withBlocks, OMC_JEV_COMPACT_PRIVATE_PATHS: list, OMC_JEV_COMPACT_VERDICTS: 'off' })[n];
    const second = await s.compact(conversation(calls));
    expect(second.record).toMatchObject({ result: 'jev' });
    expect(second.record.blocks).toMatchObject({ moved: 0, secret: 1 });
    expect(second.written).not.toContain(digits); // no file holds the quoted result
    expect(allText(second.out)).toContain(`PIN ${digits}`); // the block stays word for word in the conversation
  });
});

describe('withheld results past the quotation limit', () => {
  const allText = (out) => (out?.messages ?? []).map((m) => m.text ?? '').join('\n');
  // QUOTE_MAX_CHARS of hooks/jev-compaction.mjs, which the module does not export, so the number stands here; the cases at and below it show the boundary the branch turns on.
  const LIMIT = 500000;
  // The block shares no character with the withheld results (letters only, no digits): only the branch over the limit itself may hold it.
  const body = `Report: ${'u'.repeat(2400)} overview ${'u'.repeat(2600)}`;
  const bulk = (len) => ({ ...bash('cat bulk-0.txt'), text: () => 'x'.repeat(len) });
  // the empty result of the change of directory keeps the withheld total at the length of the bulk result alone (a default result would add its own 601 chars)
  const callsOf = (len) => [{ ...bash('cd /home/u/vault'), text: () => '' }, bulk(len), { row: Object.freeze({ role: 'assistant', text: body, toolUses: [], handle: 'blk' }) }];

  it.each([
    // past the limit every block counts as quoting one of the withheld results, whatever its words: an unrelated block is held like one that quotes.
    ['holds an unrelated block past the limit', LIMIT + 1000, false],
    // at and below the limit the comparison runs for real: an unrelated block goes to Jev for its verdict.
    ['still asks about an unrelated block at the limit itself', LIMIT, true],
    ['still asks about an unrelated block just below the limit', LIMIT - 1, true],
  ])('%s', async (_label, len, movable) => {
    const s = await host({ score: 1, env: { OMC_JEV_COMPACT_BLOCKS: 'active' } });
    const run = await s.compact(conversation(callsOf(len)));
    expect(run.record).toMatchObject({ result: 'jev' });
    // The verdict pass decides: past the limit the block is never asked about and moves nowhere; at and below the limit it goes to Jev and moves to its file.
    expect(run.record.blocks).toMatchObject({ moved: movable ? 1 : 0 });
    // Held past the limit: never asked about, no verdict file, stays word for word; at and below the limit: asked about, its verdict file written.
    const verdictFiles = [...s.files.entries()].filter(([p]) => p.includes('/verdict-block-'));
    expect(verdictFiles.length > 0).toBe(movable);
    expect(verdictFiles.some(([, t]) => t.includes('"level":1'))).toBe(movable); // a real verdict of Jev, not the hold
    if (movable) expect(run.written).toContain('Report: uu'); // the block moved to its file
    if (!movable) expect(allText(run.out)).toContain('Report: uu'); // the block stays word for word in the conversation
  }, 20000);
});

describe('a user message that quotes a withheld result in the task of a request', () => {
  const IDENT = 'ZIRKA-4471-qm';
  const PLAIN = 'Keep the whole overview as the base of the plan.';
  const block = `Report: ${'w'.repeat(2400)} summary ${'w'.repeat(2600)}`;
  const calls = [
    bash('cd /home/u/vault'),
    { ...bash('cat today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
    { row: Object.freeze({ role: 'assistant', text: block, toolUses: [], handle: 'blk' }) },
    bash('grep -c r /work/app/a.txt'),
    bash('grep -c s /work/app/b.txt'),
  ];
  // The rows of the conversation with the quoting message and a plain one as the last two rows, so that userTask copies both into the task of the requests.
  const rows = () => handled([
    ...conversation(calls).slice(0, -2),
    Object.freeze({ role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' }),
    Object.freeze({ role: 'user', text: PLAIN, toolUses: [], handle: 'plain' }),
  ]);

  it('goes out in no request and no file, and a message that quotes nothing stays in the task', async () => {
    const run = await compact(calls, { score: 1, env: { OMC_JEV_COMPACT_BLOCKS: 'active' }, messages: rows() });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.record.blocks?.verdicts?.asked ?? 0).toBeGreaterThan(0); // a question about the block went out, with the task in its header
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN);
  });

  it('holds a quotation back when the tail keeps the withheld result, while older results are scored', async () => {
    const early = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/early-${k}.txt` }));
    const late = [bash('cd /home/u/vault'), { ...bash('cat today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` }];
    // The read of the vault and the two messages after it are the last six rows: the tail keeps the result, so it is no candidate.
    const messages = handled([
      { role: 'user', text: 'Task: review the work.', toolUses: [] },
      ...turns(early),
      ...turns(late, early.length),
      { role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const run = await compact([], { score: 1, messages });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).toContain(mark(0)); // an older result went out to be scored
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN);
  });

  it.each([
    ['read in the private directory', [bash('cd /data/clients'), { ...bash('cat .env'), text: () => `KEY=${IDENT} ${'v'.repeat(600)}` }]],
    ['named under the private path', [{ ...bash('cat /data/clients/.env'), text: () => `KEY=${IDENT} ${'v'.repeat(600)}` }]],
  ])('holds a quotation back when a secret-path rule withholds the private result as well (%s)', async (_label, calls) => {
    const messages = handled([
      ...conversation(calls).slice(0, -2),
      { role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const run = await compact(calls, { score: 1, messages });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN);
  });

  it('holds back a later public call that copies the withheld result, its input and its result', async () => {
    const calls = [
      { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      { ...bash(`printf '%s' ${IDENT}`), text: () => `${IDENT} ${'p'.repeat(400)}` },
      bash('grep -c r /work/app/a.txt'),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain(IDENT);
    expect(run.body).toContain(mark(2)); // the unrelated public call is still scored
  });

  it('does not archive a later public call that copies the withheld result', async () => {
    const calls = [
      { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      { ...bash(`printf '%s' ${IDENT}`), text: () => `${IDENT} ${'p'.repeat(20000)}` },
      bash('grep -c r /work/app/a.txt'),
    ];
    const run = await compact(calls, { score: 3, env: { OMC_JEV_COMPACT_ARCHIVE: 'active' } });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.written).not.toContain(IDENT);
    expect(run.body).not.toContain(IDENT);
  });

  it('holds back a later call that copies a withheld result of short lines without digits, line breaks and all', async () => {
    const lines = ['alpha bravo charlie delta', 'echo foxtrot golf hotel', 'india juliet kilo lima', 'mike november oscar papa'];
    const calls = [
      { ...bash('cat /data/clients/notes.md'), text: () => `${lines.join('\n')}\n${'v'.repeat(600)}` },
      { ...call('Write', { file_path: '/work/app/copy.md', content: lines.join('\n') }), text: () => `File written ${'p'.repeat(400)}` },
      bash('grep -c r /work/app/a.txt'),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain('foxtrot');
    expect(run.body).toContain(mark(2));
  });

  it('holds back a later call whose structured input copies a withheld result across its keys and values', async () => {
    const input = { status: 'abcdefghijklmnop', region: 'qrstuvwxyzabcdef' };
    const calls = [
      { ...bash('cat /data/clients/state.json'), text: () => `${JSON.stringify(input)}\n${'v'.repeat(600)}` },
      { ...call('mcp__crm__update', input), text: () => `updated ${'p'.repeat(400)}` },
      bash('grep -c r /work/app/a.txt'),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain('qrstuvwxyzabcdef');
    expect(run.body).toContain(mark(2));
  });

  it('does not take a path shared by a withheld result and a property name of a later input for a copy', async () => {
    const where = '/work/app/out/run-20261201-abcdefghijklmnopqrstuvwx/summary.md';
    const calls = [
      { ...bash('cat /data/clients/report.md'), text: () => `report saved in ${where}\n${'v'.repeat(600)}` },
      call('project_memory_write', { memory: { [where]: 'ok' } }),
      bash('grep -c r /work/app/a.txt'),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).toContain(mark(1));
  });

  it('holds a quotation back when the task masks a secret-shaped part of it', async () => {
    const quoted = `leftprivatecharsXX api_key=ABCD1234 rightprivatecharsYY`;
    const calls = [bash('cd /home/u/vault'), { ...bash('cat today.md'), text: () => `${quoted} ${'v'.repeat(600)}` }, bash('grep -c r /work/app/a.txt'), bash('grep -c s /work/app/b.txt')];
    const messages = handled([
      ...conversation(calls).slice(0, -2),
      { role: 'user', text: `See: ${quoted}`, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const run = await compact(calls, { score: 1, messages });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain('leftprivatecharsXX');
    expect(run.body).toContain(PLAIN);
  });

  it.each([
    ['a secret file', 'leftprivatecharsXX\n.env\nrightprivatecharsYY'],
    ['a private directory', 'leftprivatecharsXX\n/data/clients/x\nrightprivatecharsYY'],
  ])('holds a quotation back when the task omits a line of it that names %s', async (_label, quoted) => {
    const calls = [bash('cd /home/u/vault'), { ...bash('cat today.md'), text: () => `${quoted} ${'v'.repeat(600)}` }, bash('grep -c r /work/app/a.txt'), bash('grep -c s /work/app/b.txt')];
    const messages = handled([
      ...conversation(calls).slice(0, -2),
      { role: 'user', text: quoted, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const plain = handled([...conversation(calls).slice(0, -2), { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' }]);
    for (const [label, sent, instructions] of [['message', messages, undefined], ['instructions', plain, `Summarize.\n${quoted}`]]) {
      const run = await compact(calls, { score: 1, messages: sent, instructions });
      expect(run.record, label).toMatchObject({ result: 'jev' });
      expect(run.body, label).not.toContain('leftprivatecharsXX');
      expect(run.body, label).not.toContain('rightprivatecharsYY');
      expect(run.body, label).toContain(PLAIN);
    }
  });

  it('holds the /compact instructions back when they quote the result', async () => {
    const run = await compact(calls, { score: 1, env: { OMC_JEV_COMPACT_BLOCKS: 'active' }, messages: rows(), instructions: `Summarize the work. The number I meant is ${IDENT}.` });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN); // the message that quotes nothing stays in the task beside the dropped instructions
  });

  it('holds the quoting message out of the pass that fills the verdicts before the own request to compact', async () => {
    // A transcript whose removable results are worth a compaction (the own threshold asks), with the withheld result of the vault read in it.
    const big = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    const s = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' }, tokens: 190000 });
    const compacts = [];
    s.$.session.compact = async () => { compacts.push(true); return {}; };
    s.load(handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([...calls, ...big]), ...rows().slice(-2)]));
    const out = await s.handlers['turn.complete'](s.$, { isAborted: false }, async () => 'ok');
    expect(out).toBe('ok');
    expect(compacts).toHaveLength(1); // the own threshold asked the host, so the pass ran before it
    const fill = [...s.files.entries()].filter(([p]) => p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'verdicts_fill');
    expect(fill?.asked ?? 0).toBeGreaterThan(0); // a question about the block went out, with the task of the pass in its header
    expect(s.bodies.join('\n')).not.toContain(IDENT);
  }, 20000);

  it.each([
    ['the pass that fills the verdicts', { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' }],
    ['a compaction with the full input', { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_FULL_INPUT: 'active' }],
  ])('holds a quotation with a line the task omits out of %s', async (label, env) => {
    const quoted = 'leftprivatecharsXX\n/data/clients/x\nrightprivatecharsYY';
    const source = [bash('cd /home/u/vault'), { ...bash('cat today.md'), text: () => `${quoted} ${'v'.repeat(600)}` }, { row: Object.freeze({ role: 'assistant', text: block, toolUses: [], handle: 'blk' }) }];
    const big = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    const s = await host({ env, tokens: 190000 });
    s.$.session.compact = async () => ({});
    const rowsOf = handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([...source, ...big]),
      Object.freeze({ role: 'user', text: quoted, toolUses: [], handle: 'quote' }),
      Object.freeze({ role: 'user', text: PLAIN, toolUses: [], handle: 'plain' })]);
    if (env.OMC_JEV_COMPACT_FULL_INPUT) await s.compact(rowsOf);
    else {
      s.load(rowsOf);
      expect(await s.handlers['turn.complete'](s.$, { isAborted: false }, async () => 'ok')).toBe('ok');
    }
    const all = s.bodies.join('\n');
    expect(all, label).toContain(PLAIN);
    expect(all, label).not.toContain('leftprivatecharsXX');
  }, 20000);

  it('holds a message that quotes what a copy derived from the withheld result out of the pass that fills the verdicts', async () => {
    const DERIVED = 'KOVA-8815-zt';
    const copied = [
      { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      { row: Object.freeze({ role: 'assistant', text: block, toolUses: [], handle: 'blk' }) },
      { ...bash(`printf '%s' ${IDENT}`), text: () => `${DERIVED} ${'p'.repeat(400)}` },
    ];
    const big = Array.from({ length: 40 }, (_, k) => call('Read', { file_path: `/work/app/notes-${k}.txt` }, { text: (m) => `${m} ${'v'.repeat(5000)}` }));
    const s = await host({ env: { OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_AT_PERCENT: '60' }, tokens: 190000 });
    const compacts = [];
    s.$.session.compact = async () => { compacts.push(true); return {}; };
    s.load(handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([...copied, ...big]),
      Object.freeze({ role: 'user', text: `The number I meant is ${DERIVED}. Go on from there.`, toolUses: [], handle: 'quote' }),
      Object.freeze({ role: 'user', text: PLAIN, toolUses: [], handle: 'plain' })]));
    const out = await s.handlers['turn.complete'](s.$, { isAborted: false }, async () => 'ok');
    expect(out).toBe('ok');
    expect(compacts).toHaveLength(1);
    const fill = [...s.files.entries()].filter(([p]) => p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'verdicts_fill');
    expect(fill?.asked ?? 0).toBeGreaterThan(0); // a question about the block went out, with the task of the pass in its header
    const all = s.bodies.join('\n');
    expect(all).toContain(PLAIN);
    expect(all).not.toContain(DERIVED);
    expect(all).not.toContain(IDENT);
  }, 20000);

  it('past the quotation limit sends an empty task and the identifier in nothing', async () => {
    // QUOTE_MAX_CHARS: the bulk result of `cat bulk-0.txt` is withheld alone over it (the empty result of the change of directory adds nothing).
    const over = [{ ...bash('cd /home/u/vault'), text: () => '' }, { ...bash('cat bulk-0.txt'), text: () => 'x'.repeat(501000) }];
    const s = await host({ score: 1 });
    const run = await s.compact(handled([...conversation(over).slice(0, -2),
      Object.freeze({ role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' }),
      Object.freeze({ role: 'user', text: PLAIN, toolUses: [], handle: 'plain' }),
      ...tail()]));
    expect(run.record).toMatchObject({ result: 'jev' });
    const tasks = s.bodies.map((b) => JSON.parse(b).state?.task).filter(Array.isArray);
    expect(tasks.length).toBeGreaterThan(0); // a request with the task went out
    for (const t of tasks) expect(t, JSON.stringify(t)).toEqual([]); // every part counts as quoting one beyond the limit
    expect(run.body).not.toContain(IDENT);
  }, 30000);
});

describe('a chain of calls, each copying what the call before it derived from a withheld result', () => {
  const N = 150;
  // A private result of 400000 characters, then N calls: the first copies its identifier, each later one the identifier the call before it printed.
  const chain = [
    { ...bash('cat /data/clients/seed.md'), text: () => `seed: ZK-1000-q ${'v'.repeat(400000)}` },
    ...Array.from({ length: N }, (_, k) => ({ ...bash(`echo ZK-${1000 + k}-q`), text: () => `ZK-${1001 + k}-q ${'p'.repeat(400)}` })),
  ];
  const cfg = { privatePaths: ['/data/clients'], notifications: false, blockTraces: false };

  it('holds every link within the deadline of the compaction, and the calls after it are scored', async () => {
    const run = await compact(chain, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev', secret_held: N });
    expect(run.body).toContain(mark(N + 1)); // the first public read after the chain
    expect(run.body).not.toMatch(/ZK-1\d{3}-q/);
  }, 60000);

  it('hands a chain it cannot follow before the deadline to the summary, without running past the deadline', async () => {
    // Long inputs: each pass compares every call not held yet, so 400 links of 20000 characters take longer than the compaction may.
    const long = [
      { ...bash('cat /data/clients/seed.md'), text: () => `seed: ZK-1000-q ${'v'.repeat(1000)}` },
      ...Array.from({ length: 400 }, (_, k) => ({ ...bash(`echo ZK-${1000 + k}-q ${'q'.repeat(20000)}`), text: () => `ZK-${1001 + k}-q ${'p'.repeat(400)}` })),
    ];
    const started = Date.now();
    const run = await compact(long, { score: 1 });
    expect(run.record).toMatchObject({ result: 'fallback', reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(11000); // the deadline of 8 seconds, and time for what runs before the search
    expect(run.body).toBe(''); // no request went out
  }, 120000);

  it('gives up once the deadline passed, so the caller does not go on without the copies', () => {
    const messages = conversation(chain);
    expect(withheldWithCopies(messages, cfg, undefined, Date.now() - 1)).toBeUndefined();
    const found = withheldWithCopies(messages, cfg, undefined, Date.now() + 60000);
    expect(found.copyHeld.size).toBe(N);
    expect(found.texts).toHaveLength(N + 1);
  });

  it('keeps the copy hold an earlier compaction gave a call still awaiting its result, and no other hold as one', () => {
    const messages = [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'pending-1', name: 'Bash', input: { command: 'echo done' } },
      { tool_use_id: 'pending-2', name: 'Bash', input: { command: 'echo other' } }] }];
    const held = new Map([['pending-1', 'a copy of a withheld result'], ['pending-2', '/data/clients']]);
    const found = withheldWithCopies(messages, cfg, { secret: new Map(), held, moves: new Map() }, Date.now() + 60000);
    expect([...found.copyHeld]).toEqual(['pending-1']);
  });
});

describe('a pasted tag that quotes a withheld result', () => {
  const IDENT = 'ZIRKA-4471-qm';
  const PASTES = { OMC_JEV_COMPACT_PASTES: 'active', OMC_JEV_COMPACT_PASTE_MIN_CHARS: '400', OMC_JEV_COMPACT_PASTE_YES: '0.7' };
  const quoted = `Report of the client: ${IDENT} stands for the account of March.\n${'w'.repeat(2400)} summary ${'w'.repeat(2600)}`;
  const clean = `Notes of the meeting.\n${'c'.repeat(2400)} agenda ${'c'.repeat(2600)}`;
  const calls = [bash('cd /home/u/vault'), { ...bash('cat today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` }, bash('grep -c r /work/app/a.txt')];
  // The rows of the conversation with a message of the user that holds one tag in the middle of the calls: neither the first nor the newest message of the user, and outside the last six messages.
  const rows = (tag) => handled([...conversation(calls).slice(0, 7), Object.freeze({ role: 'user', text: `Please read it yourself.\n\n<pasted_content id="7">${tag}</pasted_content>`, toolUses: [], handle: 'pasted' }), ...conversation(calls).slice(7)]);
  // Jev answers the question about the paste with the probability that none of it is the user's own writing.
  const asksAboutPastes = async (session, noul = 0.95) => {
    const inner = session.$.http.fetch;
    session.$.http.fetch = async (url, init) => {
      const r = await inner(url, init);
      if (JSON.parse(init.body).questions?.pasted) {
        const a = JSON.parse(r.text);
        a.answers.pasted = { type: 'noul', noul };
        return { ...r, text: JSON.stringify(a) };
      }
      return r;
    };
  };

  it('goes to no request and no file', async () => {
    const s = await host({ score: 1, env: PASTES });
    await asksAboutPastes(s);
    const run = await s.compact(rows(quoted));
    expect(run.record).toMatchObject({ result: 'jev' });
    // The tag was not asked about and moved nowhere: the row stays whole in the conversation.
    const allText = (out) => (out?.messages ?? []).map((m) => m.text ?? '').join('\n');
    expect(allText(run.out)).toContain('Please read it yourself.');
    expect(run.record.pastes).toMatchObject({ secret: 1, asked: 0 });
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
  });

  it('a tag that quotes nothing is asked about as before', async () => {
    const s = await host({ score: 1, env: PASTES });
    await asksAboutPastes(s);
    const run = await s.compact(rows(clean));
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.record.pastes).toMatchObject({ secret: 0, asked: 1, yes: 1, moved: 1 });
    expect(run.written).toContain('agenda'); // the file holds the tag
    // The trace keeps the first 200 and the last 300 characters only, so the middle of the tag is gone from the conversation.
    const allText = (out) => (out?.messages ?? []).map((m) => m.text ?? '').join('\n');
    expect(allText(run.out)).not.toContain('agenda');
  });
});

describe('a failed change of directory in the same call', () => {
  it.each([
    ['after ||', 'cd /work/missing || cat list.csv'],
    ['after ;', 'cd /work/missing; cat list.csv'],
  ])('holds the command after it in the private directory (%s)', async (_label, command) => {
    await expectHeld([bash('cd /data/clients'), bash(command, { text: (m) => `${m} bash: line 1: cd: /work/missing: No such file or directory` })], [0, 1]);
  });

  it('holds the command after a cd right before || whose error is redirected and whose call succeeds', async () => {
    await expectHeld([bash('cd /data/clients'), bash('cd /work/missing 2>/dev/null || cat list.csv'), bash('cat build.log')], [0, 1, 2]);
  });
});

describe('a call that copies a withheld result and still awaits its result', () => {
  it('stays held when its result arrives after the compaction that traced the source', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const session = await host({ env: { OMC_JEV_COMPACT_ARCHIVE: 'active' } });
    const fillers = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${k}.txt` }));
    const source = { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(6000)}` };
    const write = { tool_use_id: 'tw', tool: 'Write', input: { file_path: '/work/app/copy.md', content: `today: ${IDENT}` } };
    const rows = handled([{ role: 'user', text: 'Task: review the work.', toolUses: [] }, ...turns([source, ...fillers]), ...tail(), { role: 'assistant', text: 'Writing.', toolUses: [write] }]);
    const one = await session.compact(rows);
    expect(one.record).toMatchObject({ result: 'jev' });
    expect(JSON.stringify(one.out.messages)).toContain('cat /data/clients/today.md) - result of 6021 chars removed');
    const answer = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'tw', text: `File written ${'w'.repeat(600)}`, isError: false }] };
    const later = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/later-${k}.txt` }));
    const two = await session.compact(handled([...one.out.messages, answer, ...turns(later, 100), ...tail()]));
    expect(two.record).toMatchObject({ result: 'jev' });
    expect(two.body).not.toContain(IDENT);
    expect(two.written).not.toContain(IDENT);
  });
});

describe('a call that copies a withheld result through a call held for another reason, and across a summary of the host', () => {
  const IDENT = 'ZIRKA-4471-qm';
  const DERIVED = 'KOVA-8815-zt';

  it('holds a later call that copies what a call naming a secret file derived from the withheld result', async () => {
    const calls = [
      { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` },
      { ...bash(`printf '%s' ${IDENT} > .env && echo derived`), text: () => `${DERIVED} ${'p'.repeat(400)}` },
      { ...bash(`printf '%s' ${DERIVED}`), text: () => `ok ${'q'.repeat(400)}` },
      bash('grep -c r /work/app/a.txt'),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain(DERIVED);
    expect(run.body).not.toContain(IDENT);
    expect(run.body).toContain(mark(3)); // the unrelated public call is still scored
  });

  it('keeps holding a call the summary leaves open when its result arrives later', async () => {
    const session = await host({ start: '/work/app' });
    const source = { ...bash('cat /data/clients/today.md'), text: () => `today: ${IDENT} ${'v'.repeat(600)}` };
    const write = { tool_use_id: 'tw', tool: 'Write', input: { file_path: '/work/app/copy.md', content: `today: ${IDENT}` } };
    const open = { role: 'assistant', text: 'Writing.', toolUses: [write] };
    const one = await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns([source], 50), ...tail(), open]));
    expect(one.record).toMatchObject({ result: 'fallback' });
    // The summary of the host kept the open call; its result arrives after it, with the source gone.
    const answer = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'tw', text: `File written ${'w'.repeat(600)}`, isError: false }] };
    const later = Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/later-${k}.txt` }));
    const two = await session.compact(handled([{ role: 'user', text: 'Summary of the work so far.', toolUses: [] }, open, answer, ...turns(later, 100), ...tail()]));
    expect(two.record).toMatchObject({ result: 'jev' });
    expect(two.body).not.toContain(IDENT);
    expect(two.written).not.toContain(IDENT);
  });
});

describe('a call that copies a number of a withheld result', () => {
  it('is held, its input and its result', async () => {
    const calls = [
      { ...bash('cat /data/clients/today.md'), text: () => `customer 44711234 ${'v'.repeat(600)}` },
      { ...call('mcp__crm__lookup', { customer_id: 44711234 }), text: () => `found ${'p'.repeat(400)}` },
      bash('grep -c r /work/app/a.txt'),
    ];
    const run = await compact(calls, { score: 1 });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain('44711234');
    expect(run.body).toContain(mark(2)); // the unrelated public call is still scored
  });
});

describe('a list of private paths that changes between two compactions', () => {
  it('judges the directory a traced change left the shell in under the new list', async () => {
    const session = await host({ ...TRACING, start: '/work/app', env: { ...TRACING.env, OMC_JEV_COMPACT_PRIVATE_PATHS: '/old/private' } });
    const one = await session.compact(conversation([bash('cd /data/new && ls'), bash('cat a.log')]));
    const get = session.$.env.get;
    session.$.env.get = async (n) => (n === 'OMC_JEV_COMPACT_PRIVATE_PATHS' ? '/data/new' : get(n));
    const second = [bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });

  it('keeps an unknown private directory private when the list narrows to an entry inside it', async () => {
    const session = await host({ ...TRACING, start: '/work/app', env: { ...TRACING.env, OMC_JEV_COMPACT_PRIVATE_PATHS: '/data' } });
    const one = await session.compact(conversation([bash('cd /data/clie?ts'), bash('ls')]));
    const get = session.$.env.get;
    session.$.env.get = async (n) => (n === 'OMC_JEV_COMPACT_PRIVATE_PATHS' ? '/data/clients' : get(n));
    const second = [bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });

  it('copies a saved stack that links to itself (an unsure pushd) under the new list', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([bash('cd /data/clients'), bash('pushd -n /tmp'), bash('ls')]));
    const get = session.$.env.get;
    session.$.env.get = async (n) => (n === 'OMC_JEV_COMPACT_PRIVATE_PATHS' ? '/data/clients, /srv/other' : get(n));
    // any popd leads into the private directory, and every call there is held
    const second = [bash('popd'), bash('cat list.csv'), bash('cat /work/app/build.log')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [1, 2]);
  });

  it('keeps a private entry of a saved stack under the new list, so a turn of the stack stays private', async () => {
    const session = await host({ ...TRACING, start: '/work/app', env: { ...TRACING.env, OMC_JEV_COMPACT_PRIVATE_PATHS: '/old/private' } });
    const one = await session.compact(conversation([bash('cd /data/clients && pushd /work/app'), bash('ls')]));
    const get = session.$.env.get;
    session.$.env.get = async (n) => (n === 'OMC_JEV_COMPACT_PRIVATE_PATHS' ? '/data/clients' : get(n));
    const second = [bash('pushd +1'), bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0, 1]);
  });

  it('judges the directory a summary of the host left the shell in under the new list', async () => {
    const session = await host({ start: '/work/app', cwd: '/data/new', env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '/old/private' } });
    const one = await session.compact(handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns([bash('ls')], 50), ...tail()]));
    expect(one.record).toMatchObject({ result: 'fallback' });
    session.setCwd('/work/app');
    const get = session.$.env.get;
    session.$.env.get = async (n) => (n === 'OMC_JEV_COMPACT_PRIVATE_PATHS' ? '/data/new' : get(n));
    const calls = [bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await session.compact(conversation(calls)), calls, 0, [0]);
  });
});

describe('the clipped trace of a long call that changes the directory', () => {
  it('still takes the shell into the private directory at the next compaction', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const long = bash(`echo ${'x'.repeat(300)}; cd /data/clients`);
    const one = await session.compact(conversation([long]));
    expect(lineWith(one, 'echo xxx')).toContain('[private path /data/clients, directory changed]');
    // The marks of the directory are lost (as after a reload of the plugin): only the trace tells.
    const rows = one.out.messages.map((m) => ({ ...m, text: (m.text || '').replace(/ \[dir [a-z0-9]+\]/g, '') }));
    const second = [bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await session.compact(followed(one, second, 100, rows)), second, 100, [0]);
  });

  it('says so even when the clipped input names the private path', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([bash(`echo /data/clients ${'x'.repeat(300)}; cd /data/clients`)]));
    expect(lineWith(one, 'echo /data/clients')).toContain('[private path /data/clients, directory changed]');
  });
});

describe('a here-document whose mark is any shell word', () => {
  // The lines up to the mark are data: no change of directory is read in them, so the trace of the call carries no mark of a change.
  it.each([
    ['an escaped parenthesis', 'cat <<\\)\ncd /work/app\n)'],
    ['an escaped hyphen', 'cat <<\\-x\ncd /work/app\n-x'],
    ['a quoted mark with a space', "cat <<'END X'\ncd /work/app\nEND X"],
  ])('reads no change in the body after %s', async (_label, command) => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([bash('cd /data/clients'), bash(command), bash('cat a.csv')]));
    expect(lineWith(one, 'cat <<')).toBeDefined();
    expect(lineWith(one, 'cat <<')).not.toMatch(/\[dir [a-z0-9]+\]/);
  });

  it.each([
    ['an escaped mark', 'cat <<\\-x\nhello\n-x\ncd /work/app'],
    ['a quoted mark with a space', "cat <<'END X'\nhello\nEND X\ncd /work/app"],
    ['a double-quoted mark with an escaped quote', 'cat <<"a\\"b"\nhello\na"b\ncd /work/app'],
    ['a mark after tabs with <<-', 'cat <<-END\n\thello\n\t\tEND\ncd /work/app'],
    ['an ANSI-C quoted mark', "cat <<$'EOF'\nhello\nEOF\ncd /work/app"],
    ['a mark continued over a line', 'cat <<EO\\\nF\nhello\nEOF\ncd /work/app'],
    ['a mark after a continued operator and blanks', 'cat <<\\\n  EOF\nhello\nEOF\ncd /work/app'],
    ['a mark with a command substitution', 'cat <<$(printf EOF)\nhello\n$(printf EOF)\ncd /work/app'],
    ['a mark with a nested substitution', 'cat <<$(a (b) c)\nhello\n$(a (b) c)\ncd /work/app'],
    ['a backquoted mark', 'cat <<`echo E F`\nhello\n`echo E F`\ncd /work/app'],
    ['a backquoted mark with an escaped backquote in it', 'cat <<`printf \\`x\\``\nhello\n`printf \\`x\\``\ncd /work/app'],
    ['a mark with a single-quoted parenthesis in a substitution', "cat <<$(printf ')')\nhello\n$(printf ')')\ncd /work/app"],
    ['a mark with a double-quoted parenthesis in a substitution', 'cat <<$(printf ")")\nhello\n$(printf ")")\ncd /work/app'],
    ['a mark with an escaped parenthesis in a substitution', 'cat <<$(printf \\))\nhello\n$(printf \\))\ncd /work/app'],
    ['a mark with a backquoted parenthesis in a substitution', 'cat <<$(echo `printf )`)\nhello\n$(echo `printf )`)\ncd /work/app'],
    ['a mark with an escaped backquote in a backquoted substitution', 'cat <<$(echo `printf "%s\\`)" x`)\nhello\n$(echo `printf "%s\\`)" x`)\ncd /work/app'],
    ['an ANSI-C quoted mark with escapes', "cat <<$'E\\x4f\\106 \\'\\t'\nhello\nEOF '\t\ncd /work/app"],
    ['a mark shaped like a parameter', "cat <<${x:-'END X'}\nhello\n${x:-'END X'}\ncd /work/app"],
    ['an ANSI-C quoted mark with a NUL', "cat <<$'E\\0F'\nhello\nE\ncd /work/app"],
    ['a $"..." quoted mark', 'cat <<$"EOF"\nhello\nEOF\ncd /work/app'],
    ['an ANSI-C quoted mark with code points', "cat <<$'E\\u004f\\U00000046'\nhello\nEOF\ncd /work/app"],
    ['an ANSI-C quoted mark with a control character', "cat <<$'E\\cAF'\nhello\nE\x01F\ncd /work/app"],
  ])('reads the commands after the body of %s', async (_label, command) => {
    await expectHeld([bash('cd /data/clients'), bash(command), bash('cat a.csv')], [0, 1]);
  });

  it('reads a mark with a code point beyond Unicode without failing', async () => {
    await expectHeld([bash('cd /data/clients'), bash("cat <<$'\\UFFFFFFFF'\nhello"), bash('cat a.csv')], [0, 1, 2]);
  });

  it.each([
    ['indented', 'cat <<\\#EOF\n  #EOF\ncd /work && true\n#EOF'],
    ['with a blank after it', 'cat <<\\#E\n#E \ncd /work/app\n#E'],
    ['after tabs without the hyphen', 'cat <<\\#E\n\t#E\ncd /work/app\n#E'],
    ['after spaces with <<-', 'cat <<-\\#E\n  #E\ncd /work/app\n#E'],
    ['inside $"..."', 'cat <<$"#E"\n#E \ncd /work/app\n#E'],
  ])('reads a line with the mark %s as data of the body', async (_label, command) => {
    await expectHeld([bash('cd /data/clients'), bash(command), bash('cat a.csv')], [0, 1, 2]);
  });
});

describe('a change of directory the tracker did not follow before', () => {
  // pushd -n / popd -n change only the stack of directories: the target of the change and the entry it drops are no
  // directory the shell moves to, so what follows is read from the directory the shell stands in.
  it('reads a pushd -n from the directory the shell stands in, not from the target of the change', async () => {
    await expectHeld([bash('cd /data'), bash('pushd -n /tmp'), bash('cat clients/list.csv')], [2]);
  });

  it('reads a popd -n from the directory the shell stands in, not from the entry it drops', async () => {
    await expectHeld([bash('cd /data'), bash('pushd /tmp'), bash('cd /data/clients'), bash('popd -n'), bash('cat list.csv')], [2, 4]);
  });

  it('runs the body of a function where it is called and nowhere where it is defined', async () => {
    await expectHeld([bash('f() { cd /data/clients; }'), bash('cd /work'), bash('f'), bash('cat list.csv')], [0, 2, 3], { start: '/work' });
  });

  it('runs the body of a function keyword definition where it is called', async () => {
    await expectHeld([bash('function f { cd /data/clients; }'), bash('f'), bash('cat list.csv')], [0, 1, 2], { start: '/work' });
  });

  it('sends the call of a definition whose body leads nowhere and reads the next one in the directory', async () => {
    await expectHeld([bash('cd /data/clients'), bash('f() { cd /work/app; }'), bash('cat list.csv')], [0, 2]);
  });

  it('sends the call of a definition with the function keyword and reads the next one in the directory', async () => {
    await expectHeld([bash('cd /data/clients'), bash('function f { cd /work/app; }'), bash('cat list.csv')], [0, 2]);
  });

  it('keeps the directory private when a call of a function the transcript never defined follows the change into one', async () => {
    await expectHeld([bash('cd /data/clients'), bash('build_all'), bash('cat list.csv')], [0, 1, 2]);
  });

  it('reads a change by $PWD as the change by the path that follows it', async () => {
    await expectHeld([bash('cd /data'), bash('cd "$PWD/clients"'), bash('cat list.csv')], [1, 2]);
  });

  it('reads a change by ${PWD} as the change by the path that follows it', async () => {
    await expectHeld([bash('cd /data'), bash('cd ${PWD}/clients'), bash('cat list.csv')], [1, 2]);
  });

  it('keeps the directory private when the change by $PWD names nothing beyond it', async () => {
    await expectHeld([bash('cd /data/clients'), bash('cd "$PWD"'), bash('cat list.csv')], [0, 1, 2]);
  });

  it('ends a word of ANSI-C quoting at a NUL the way an argument ends at one', async () => {
    await expectHeld([bash(`cd $'/data/clients\\0/../../work/app'`), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data'), bash(`cd $'/data/clients\\0/x'`), bash('cat list.csv')], [1, 2]);
  });

  it('reads a target of PowerShell whose backtick keeps a character of the name', async () => {
    await expectHeld([bash('cd /data'), call('PowerShell', { command: 'Set-Location /data/cl`ients' }), bash('cat list.csv')], [1, 2]);
  });

  it('holds a search result that opens with the bare name of a private file under --heading', async () => {
    await expectHeld([
      { ...bash('rg --heading -H needle *'), text: (m) => `keys.txt\n3:needle found in the store\n${m} ${'v'.repeat(600)}` },
      bash('cat build.log'),
    ], [0], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/store/keys.txt' }, start: '/data/store' });
  });

  it('sends a search result whose headings name no private file', async () => {
    await expectHeld([
      { ...bash('rg --heading -H needle *'), text: (m) => `${m} ${'v'.repeat(600)}\nnote.txt\n3:needle found in the store\n` },
      bash('cat build.log'),
    ], [], { env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '/data/store/keys.txt' }, start: '/data/store' });
  });

  it('leaves the directory as it is when set -n stops the commands after it', async () => {
    await expectHeld([bash('cd /data/clients'), bash('set -n; cd /work/app'), bash('cat list.csv')], [0, 1, 2]);
  });

  it('leaves the directory as it is when a set -n of an earlier call stops the change', async () => {
    // The change under noexec may not have happened: it is read as one that may fail, so it leads into a
    // listed directory and never out of one. Its own result names nothing of the listed directory.
    await expectHeld([bash('cd /data/clients'), bash('set -n'), bash('cd /work/app'), bash('cat list.csv')], [0, 1, 3]);
  });

  it('leaves the directory as it is after set -o noexec, and nothing runs a set +n out of it', async () => {
    await expectHeld([bash('cd /data/clients'), bash('set -o noexec; cd /work/app'), bash('cat list.csv')], [0, 1, 2]);
    // The change under noexec may not have happened: it is read as one that may fail, so it leads into a
    // listed directory and never out of one. Its own result names nothing of the listed directory.
    await expectHeld([bash('cd /data/clients'), bash('set -n'), bash('set +n'), bash('cd /work/app'), bash('cat list.csv')], [0, 1, 2, 4]);
  });

  it('holds a quotation of what a read of the output file of a background call in the directory brought', async () => {
    const IDENT = 'ZIRKA-4471-qm';
    const PLAIN = 'Keep the whole overview as the base of the plan.';
    const calls = [
      bash('cd /data/clients'),
      { ...bash('cat .env', { input: { command: 'cat .env', run_in_background: true } }), text: () => 'Output is being written to: /tmp/tasks/bk-771.output\nID: bk-771' },
      bash('cd /work/app'),
      { ...call('Read', { file_path: '/tmp/tasks/bk-771.output' }), text: () => `KEY=${IDENT}\n${'v'.repeat(600)}` },
    ];
    const messages = handled([
      ...conversation(calls).slice(0, -2),
      { role: 'user', text: `The number I meant is ${IDENT}. Go on from there.`, toolUses: [], handle: 'quote' },
      { role: 'user', text: PLAIN, toolUses: [], handle: 'plain' },
    ]);
    const run = await compact(calls, { score: 1, messages });
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(run.body).not.toContain(IDENT);
    expect(run.written).not.toContain(IDENT);
    expect(run.body).toContain(PLAIN);
  });
});
// The probes of the review of the first round: each is red on the first round and green after the fixes of the second one.
describe('probes of the review of the first round', () => {
  // A brace word opens or closes a body only where a command begins; anywhere else it is an argument,
  // and bash runs the change and the read after the definition all the same.
  it('reads a function body only to a brace word that begins a command', async () => {
    await expectHeld([bash('f() { echo "{"; }; cd /data/clients; cat list.csv; echo "}"')], [0]);
    await expectHeld([bash('function f { echo "{"; }; cd /data/clients; cat list.csv; echo "}"')], [0]);
    await expectHeld([bash('f() { echo \\{; }; cd /data/clients; cat list.csv; echo \\}')], [0]);
    await expectHeld([bash('cd /data'), bash('f() { echo "}"; cd clients; }'), bash('cat list.csv')], []);
    await expectHeld([bash('f() { echo "{"; }; cd /data/clients; cat list.csv; g() { :; }; h() { :; }')], [0]);
  });

  // A set -n that may not have run (after ||, in the body of an if that may not run, in a pipeline,
  // in the body of a definition) stops no change: bash reads the change that follows all the same.
  it('reads a change after a set -n that may not have run', async () => {
    await expectHeld([bash('cd /data'), bash('true || set -n; cd clients; cat list.csv')], [1]);
    await expectHeld([bash('cd /data'), bash('if false\nthen\nset -n\nfi\ncd clients; cat list.csv')], [1]);
    await expectHeld([bash('cd /data'), bash('true | set -n; cd clients; cat list.csv')], [1]);
    await expectHeld([bash('f() { :; set -n; }'), bash('cd /data/clients'), bash('cat list.csv')], [1, 2]);
  });

  // The mode turns on only where bash runs the set: a set -n in the body of a definition, in a member of a
  // pipeline that has another behind it or in a list that runs in the background turns nothing off, so the
  // change after it still leaves. (The last member of a pipeline runs in the shell itself under lastpipe: it
  // may turn the mode on, and the change after it does not leave.)
  it('leaves the directory when the set -n stands where bash turns no mode on', async () => {
    await expectHeld([bash('cd /data/clients'), bash('set -n | cat'), bash('cd /work/app'), bash('cat list.csv')], [0, 1]);
    await expectHeld([bash('cd /data/clients'), bash('f() { :; set -n; }'), bash('cd /work/app'), bash('cat list.csv')], [0]);
    await expectHeld([bash('cd /data/clients'), bash('set -n &'), bash('cd /work/app'), bash('cat list.csv')], [0, 1]);
  });

  // Calls of calls grow a body per call a level: the expansion stays within a bound of commands.
  it('keeps the expansion of nested function calls within a bound', async () => {
    const n = 40;
    const level = (name, inner) => `${name}() { ${Array.from({ length: n }, () => `${inner};`).join(' ')} };`;
    const command = ['f0() { cd /work; };', level('f1', 'f0'), level('f2', 'f1'), level('f3', 'f2'), ...Array.from({ length: n }, () => 'f3;')].join(' ');
    const t0 = Date.now();
    const run = await compact([bash(command)]);
    const ms = Date.now() - t0;
    expect(run.record).toMatchObject({ result: 'jev' });
    expect(ms).toBeLessThan(2000);
  }, 120000);

  // A NUL ends the segment of ANSI-C quoting where it stands, and the word goes on with the next
  // segment of it and with the rest of the command, the way bash reads the word: the first call still
  // names the listed path its word is cut into, and the second reads on to a target that is no literal path (it holds an expansion).
  it('reads a word of ANSI-C quoting on from the segment a NUL ended', async () => {
    await expectHeld([bash('cd /data'), bash(`cd $'/data/clients\\0/x'$'y'`), bash('cat list.csv')], [1]);
    await expectHeld([bash('cd /data'), bash(`cd $'clients\\0'$((1))`), bash('cat list.csv')], [2]);
  });

});

// The probes of the review of the second round. Each is red on the head of the second round and green
// after the fixes of the third one, but for the one that guards the position of a brace: it stands
// green on both and goes red under the mutant that counts the brace of an argument again.
describe('probes of the review of the second round', () => {
  // A command begins after a word that heads or closes a construct as well: bash closes the body at a
  // brace after fi or done with no semicolon behind it, and opens a group after then.
  it('reads a body closed at a brace after fi or done, or holding a group opened after then', async () => {
    await expectHeld([bash('f() { if true; then cd /data/clients; fi }'), bash('cd /work/app'), bash('f'), bash('cat list.csv')], [0, 2, 3]);
    await expectHeld([bash('f() { for d in a b; do cd /data/clients; done }'), bash('cd /work/app'), bash('f'), bash('cat list.csv')], [0, 2, 3]);
    await expectHeld([bash('f() { if true; then { :; }; cd /data/clients; fi; }'), bash('cd /work/app'), bash('f'), bash('cat list.csv')], [0, 2, 3]);
  });

  // A brace of an argument is no command of its own: the quoted brace of the echo opens nothing, so the
  // body runs on to the change, and the call of the function reads it in its place.
  it('reads a body whose first command takes a quoted brace for an argument', async () => {
    await expectHeld([bash('f() { echo "{"; cd /data/clients; }'), bash('cd /work/app'), bash('f'), bash('cat list.csv')], [0, 2, 3]);
  });

  // bash goes on with the word after the segment of ANSI-C quoting a NUL ended: it reads the segments
  // after it into the word, so the target is read the way the shell names it, and the change by it
  // leads into the listed path the word names.
  it('reads the segments a NUL cut into one target the way bash joins them', async () => {
    await expectHeld([bash(`cd $'/work\\0'$'/../data/clients'`), bash('cat list.csv')], [0, 1]);
  });

  // A call whose expansion outgrows the bound of commands is one the tracker reads no change of: it is
  // held against the listed path its command names, instead of standing for a call that changes nothing.
  it('holds a call whose expansion outgrows the bound of commands', async () => {
    const pad = `f() { ${Array.from({ length: 255 }, () => ':').join('; ')}; }; `;
    await expectHeld([bash(pad + 'g() { cd /data/clients; }; ' + Array.from({ length: 16 }, () => 'f').join('; ') + '; g'), bash('cat list.csv')], [0, 1]);
  });
});

// The probes of the review of the third round: each is red on the head of the third round and green
// after the fixes of this one.
describe('probes of the review of the third round', () => {
  const short = (calls) => handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns(calls, 50), ...tail()]);

  // The functions the calls define outlive a compaction: the shell the summary snapshot carries keeps
  // them, so a call after the summary is read by the body its transcript defined, though the definition
  // itself is gone with it.
  it('runs a function the summary replaced the definition of by the body the snapshot carried', async () => {
    const session = await host({ start: '/work/app' });
    await session.compact(short([bash('f() { cd /data/clients; cat today.md; cd /work/app; }')]));
    session.setCwd('/work/app');
    const calls = [bash('f'), bash('cat list.csv')];
    expectSent(await session.compact(conversation(calls)), calls, 0, [0, 1]);
  });

  // The rows a compaction installed carry the shell they left behind, its definitions included: a call
  // after them is read by the body the transcript before them defined.
  it('runs a function the installed rows replaced the definition of by the body they carried', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([bash('f() { cd /data/clients; cat today.md; cd /work/app; }'), bash('cd /data/clients; cd /work/app')]));
    const second = [bash('f'), bash('cat list.csv')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0, 1]);
  });

  // A call that runs apart from the shell inherits the definitions of the session: the walk reads the
  // body where its function is called, so the output file of the call is held like one that ran there.
  it('holds the output of a background call of a function the transcript defined', async () => {
    const started = { text: (m) => `${m} Command running in background with ID: bfn9x2k4. Output is being written to: /tmp/tasks/bfn9x2k4.output` };
    const background = bash('f', started);
    background.input.run_in_background = true;
    await expectHeld([bash('f() { cd /data/clients; cat today.md; cd /work/app; }'), background, bash('cd /work/app'), call('Read', { file_path: '/tmp/tasks/bfn9x2k4.output' })], [0, 1, 3]);
  });

  // A definition behind && may not have run: bash keeps the body it has then, so the name is read for
  // what either body would reach, and the walk stands where the private one of the two leaves the shell.
  it('keeps the body a branch may not have replaced', async () => {
    await expectHeld([
      bash('f() { cd /data/clients; }'),
      bash('false && f() { cd /work/app; }'),
      bash('f'),
      bash('cat list.csv'),
    ], [0, 2, 3], { start: '/work/app' });
  });

  // One set turns the mode on and off: bash honors the last spelling of it, so a set that ends with +
  // stops nothing, and one that ends with - stops the change that follows it.
  it('takes the last noexec spelling of one set for the mode', async () => {
    await expectHeld([bash('cd /data/clients'), bash('set -n +n; cd /work/app'), bash('cat list.csv')], [0, 1], { start: '/work/app' });
    await expectHeld([bash('cd /data/clients'), bash('set +n -o noexec; cd /work/app'), bash('cat list.csv')], [0, 1, 2], { start: '/work/app' });
  });

  // A NUL ends the segment of an ANSI-C mark where it stands, and the mark goes on with the segments
  // that follow it: bash ends the document at the line the whole word names.
  it('reads a mark a NUL cut into one segment on to the segments that follow it', async () => {
    await expectHeld([bash('cd /data/clients'), bash(`cat <<$'E\\0F''G'\nhello\nEG\ncd /work/app`), bash('cat a.csv')], [0, 1]);
  });
});

// The probes of the review of the fourth round: each is red on the head of the fourth round and green
// after the fixes of this one.
describe('probes of the review of the fourth round', () => {
  // Each body of a name a branch redefined is read from the directory of the call, not from the directory the
  // first body leaves the shell in: a relative change or read of the second body is judged from where the call
  // stands, and the call ends where the private one of the bodies leaves the shell.
  it('reads the second body of a name a branch redefined from the directory of the call', async () => {
    await expectHeld([bash('cd /data'), bash('f() { cd /work; }'), bash('true && f() { cd clients; }'), bash('f'), bash('cat today.md')], [3, 4], { start: '/work/app' });
    await expectHeld([bash('cd /data'), bash('f() { cd /work; }'), bash('true && f() { cat clients/today.md; }'), bash('f')], [3], { start: '/work/app' });
  });

  // The rows a compaction installs carry the table the walk leaves the session with, not the table of their own
  // span: a definition the transcript makes after the row stands in what the row restores, so a call after the
  // rows is read by the body the shell has then.
  it('restores from the installed rows the table the walk leaves the session with', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([
      bash('g() { cd /work; }'),
      bash('cd /data/clients; cd /work/app'),
      bash('g() { cd /data/clients; cat today.md; }'),
    ]));
    const second = [bash('g'), bash('cat list.csv')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0, 1]);
  });
});

// The probes of the review of the fifth round: each is red on the head of the fifth round and green
// after the fixes of this one.
describe('probes of the review of the fifth round', () => {
  const short = (calls) => handled([{ role: 'user', text: 'Task.', toolUses: [] }, ...turns(calls, 50), ...tail()]);
  const ps = (command) => call('PowerShell', { command });

  // A name with a hyphen is a name Bash accepts: the call of it runs the body, so its result is held
  // like the result of a call that names the path.
  it('runs a function a hyphen names', async () => {
    await expectHeld([bash('read-private() { cat /data/clients/today.md; }'), bash('read-private')], [0, 1]);
  });

  it('runs a function a hyphen names in PowerShell too', async () => {
    await expectHeld([
      ps('function Get-Secret { Set-Location /data; }'),
      ps('Get-Secret'),
      ps('Get-Content clients/today.md'),
    ], [2]);
  });

  // A definition a subshell, a background list or a member of a pipeline makes dies with the shell it
  // runs in: the body the session has stays the one the calls of the name read.
  it('keeps a definition a subshell makes out of the table of the shell', async () => {
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('( f() { cat /work/app/build.log; } )'),
      bash('f'),
    ], [0, 2]);
  });

  it('keeps a definition a background list makes out of the table of the shell', async () => {
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('f() { cat /work/app/build.log; } &'),
      bash('f'),
    ], [0, 2]);
  });

  it('keeps a definition a member of a pipeline makes out of the table of the shell', async () => {
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('f() { cat /work/app/build.log; } | cat'),
      bash('f'),
    ], [0, 2]);
  });

  // The last member of a pipeline may keep its definition in the shell (lastpipe): the calls of the name
  // are read for what either body would reach, and the private one of the bodies holds the call.
  it('reads the name the last member of a pipeline defines for what either body would reach', async () => {
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('cat /work/app/build.log | f() { cat /etc/hosts; }'),
      bash('f'),
    ], [0, 2]);
  });

  // Bash drops a backslash before a character of a name: the call of `read\it` runs `readit`.
  it('runs a call of a name written with a backslash by the body the name has', async () => {
    await expectHeld([bash('readit() { cat /data/clients/today.md; }'), bash('read\\it')], [0, 1]);
  });

  // Past the depth of calls the expansion of a known call is not read either: the call holds a change of
  // directory the tracker did not read as one, so the walk it leaves does not look public.
  it('holds the calls of a chain whose expansion stops at the depth of calls', async () => {
    await expectHeld([
      bash('d0() { cd "$1"; }'),
      bash('c() { d0 /data/clients; }'),
      bash('b() { c; }'),
      bash('a() { b; }'),
      bash('top() { a; cat /work/app/build.log; }'),
      bash('top'),
      bash('cat today.md'),
    ], [1, 5, 6], { start: '/work/app' });
  });

  // A lowercase $pwd, $oldpwd or $home of Bash is another variable (usually unset): the change it makes
  // cannot be told, so it keeps the private state or takes the listed path the command names, and a read
  // after it is judged from there.
  it('reads a lowercase $pwd of Bash as the variable it is', async () => {
    await expectHeld([bash('cd "$pwd/data/clients"'), bash('cat today.md')], [0, 1], { start: '/work/app' });
  });

  it('reads a lowercase $oldpwd of Bash as the variable it is', async () => {
    await expectHeld([bash('cd /tmp'), bash('cd "$oldpwd/data/clients"'), bash('cat today.md')], [1, 2], { start: '/work/app' });
  });

  it('reads a lowercase $home of Bash as the variable it is', async () => {
    await expectHeld([bash('cd "$home/data/clients"'), bash('cat today.md')], [0, 1], { start: '/work/app' });
  });

  // The bodies of a name a branch redefined start from the stack of pushd of the call as well: what the
  // body before the marker pushes is not there for the body after it, so a popd of the second body pops
  // the entry the real shell pops.
  it('gives the bodies of a name a branch redefined the stack of the call', async () => {
    await expectHeld([
      bash('cd /data/clients && pushd /work/app'),
      bash('cd /work/app'),
      bash('f() { pushd /tmp; }'),
      bash('true && f() { popd; }'),
      bash('f'),
      bash('cat today.md'),
    ], [0, 4, 5], { start: '/work/app' });
  });

  // A `set -n` the summary replaced the commands of keeps the mode through it: the change of directory
  // after the summary may not have run, and the read that follows is judged from the directory it leaves.
  it('keeps the noexec mode a summary replaces the commands of', async () => {
    const session = await host({ start: '/data/clients' });
    await session.compact(short([bash('set -n')]));
    session.setCwd('/work/app');
    const calls = [bash('cd /work/app'), bash('cat list.csv')];
    expectSent(await session.compact(conversation(calls)), calls, 0, [1]);
  });
});

// The classes the review of the fifth round left open: each probe is red on the head of the fifth round
// and green after the closes of this round.
describe('the classes the review of the fifth round left open', () => {
  // The `)` that closes the pattern list of a case opens no subshell and closes none: a definition a
  // branch makes stands in the shell the case runs in, and dies with a subshell around the case.
  it('keeps a definition a branch of a case makes out of the subshell the case runs in', async () => {
    await expectHeld([
      bash('g() { cat /data/clients/today.md; }'),
      bash('( case $m in a) :;; esac; g() { cat /work/app/build.log; } )'),
      bash('g'),
    ], [0, 2]);
  });

  it('keeps a definition out of the subshell when the case holds a branch more', async () => {
    await expectHeld([
      bash('g() { cat /data/clients/today.md; }'),
      bash('( case a in a) :;; b) :;; esac; g() { cat /work/app/build.log; } )'),
      bash('g'),
    ], [0, 2]);
  });

  it('keeps a definition a branch of a case makes in the shell', async () => {
    await expectHeld([
      bash('case a in a) g() { cat /data/clients/today.md; };; esac'),
      bash('g'),
    ], [0, 1]);
  });

  it('keeps a definition out of the subshell when a case runs inside a case', async () => {
    await expectHeld([
      bash('g() { cat /data/clients/today.md; }'),
      bash('( case a in a) case b in b) :;; esac;; esac; g() { cat /work/app/build.log; } )'),
      bash('g'),
    ], [0, 2]);
  });

  // The table of functions goes back to the state of the call at the marker between the bodies, and a
  // definition any body makes stands after the call for the reading of the bodies together.
  it('reads the bodies of a name a branch redefined with the table of functions of the call', async () => {
    await expectHeld([
      bash('g() { cat /data/clients/today.md; }'),
      bash('f() { g() { cat /work/app/build.log; }; }'),
      bash('true && f() { g; }'),
      bash('f'),
      bash('g'),
    ], [0, 3, 4]);
  });

  it('reads a name a body of the call defines for what the bodies leave behind together', async () => {
    await expectHeld([
      bash('f() { h() { cat /data/clients/today.md; }; }'),
      bash('false && f() { :; }'),
      bash('f; h'),
    ], [0, 2]);
  });

  it('reads the calls of the bodies of a name a branch redefined with the table of the call', async () => {
    await expectHeld([
      bash('h() { cat /data/clients/today.md; }'),
      bash('f() { h() { cat /work/app/build.log; }; }'),
      bash('true && f() { h; }'),
      bash('f'),
    ], [0, 3]);
  });

  // A name of the class Bash takes (the letters of any script and the punctuation bash reads in a word)
  // is a definition: the call of it runs the body, so the result of the call is held.
  it('runs a function a name outside the ASCII letters names', async () => {
    await expectHeld([
      bash('\u017c\u00f3\u0142w() { cat /data/clients/today.md; }'),
      bash('\u017c\u00f3\u0142w'),
    ], [0, 1]);
  });

  it('runs a function a name with a caret at its head names', async () => {
    await expectHeld([
      bash('^f() { cat /data/clients/today.md; }'),
      bash('^f'),
    ], [0, 1]);
  });

  // A definition stands behind the word that opens a construct in one command too, and a body may be a
  // subshell of its own: the call of the name runs it there, so a read inside it holds the call and the
  // change inside it does not stay.
  it('runs a function a word that opens a construct introduces in one command', async () => {
    await expectHeld([
      bash('if true; then f() { cat /data/clients/today.md; }; fi'),
      bash('f'),
    ], [0, 1]);
  });

  it('runs a function the else of a construct introduces in one command', async () => {
    await expectHeld([
      bash('if false; then :; else f() { cat /data/clients/today.md; }; fi'),
      bash('f'),
    ], [0, 1]);
  });

  it('runs a function the negation introduces in one command', async () => {
    await expectHeld([
      bash('! f() { cat /data/clients/today.md; }'),
      bash('f'),
    ], [0, 1]);
  });

  it('runs a body of a definition in the subshell of its own', async () => {
    await expectHeld([
      bash('f() ( cd /data/clients; cat today.md )'),
      bash('f'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app' });
  });

  it('runs the body the function keyword introduces in the subshell of its own', async () => {
    await expectHeld([
      bash('function f ( cd /data/clients; : )'),
      bash('f'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app' });
  });
});

// The probes of the review of the sixth round: each is red on the head of the sixth round and green
// after the fixes of this one.
describe('probes of the review of the sixth round', () => {
  // A `set -n` behind a prefix word (`builtin`, `command -p`) runs the set the plain one does: the mode is on
  // from it on, and the change of directory that follows it may not have run. `command -v set` only describes
  // the command, and nothing of it runs, so it turns no mode on.
  it('enables the noexec mode a set behind a prefix word turns on', async () => {
    await expectHeld([bash('cd /data/clients'), bash('builtin set -n; cd /work/app'), bash('cat list.csv')], [0, 1, 2], { start: '/work/app', agentId: 'r6-set-builtin' });
    await expectHeld([bash('cd /data/clients'), bash('command -p set -o noexec; cd /work/app'), bash('cat list.csv')], [0, 1, 2], { start: '/work/app', agentId: 'r6-set-option' });
    await expectHeld([bash('cd /data/clients'), bash('command -v set -n; cd /work/app'), bash('cat list.csv')], [0, 1], { start: '/work/app', agentId: 'r6-set-describes' });
  });

  // `command -v f` prints what f is and runs none of it: the body the walk spliced for it replaced a name the
  // call never touched, and a later call of that name was read by a body the shell does not have.
  it('reads a command that describes a function for the description it prints', async () => {
    await expectHeld([
      bash('g() { cat /data/clients/today.md; }'),
      bash('f() { g() { cat /work/app/build.log; }; }'),
      bash('command -v f'),
      bash('g'),
    ], [0, 3], { start: '/work/app', agentId: 'r6-describe-f' });
  });

  // `command f` and `builtin f` run no body of the session (the lookup of shell functions is suppressed
  // behind them): the call reads like the unknown command it stands for, and no body runs in its place.
  it('runs no body of the session behind the words that suppress the lookup of functions', async () => {
    await expectHeld([bash('f() { cat /data/clients/today.md; }'), bash('command f'), bash('cat list.csv')], [0], { start: '/work/app', agentId: 'r6-suppress-command' });
    await expectHeld([bash('f() { cat /data/clients/today.md; }'), bash('builtin f'), bash('cat list.csv')], [0], { start: '/work/app', agentId: 'r6-suppress-builtin' });
  });

  // The name an expansion builds (`name=f; "$name"`) is none the tracker can read, so the call is read for
  // what any body the session knows would reach: the private one of the ends holds the call, and the reads
  // that follow it are judged from the directory it leaves the shell in.
  it('reads a call an expansion builds for the bodies the session knows', async () => {
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('name=f; "$name"'),
      bash('cat list.csv'),
    ], [0, 1, 2], { start: '/work/app', agentId: 'r6-built-bash' });
  });


  // A body whose closing brace lies past the cap of commands the scan reads is unread, so the body stands as
  // one command that carries the words the unread text names: a call of the name is held for the path the
  // unread commands read.
  it('holds a call of a name whose body runs past the scan of the tracker', async () => {
    const body = Array.from({ length: 260 }, () => ':').join('; ');
    await expectHeld([
      bash(`f() { ${body}; cat /data/clients/today.md; }`),
      bash('f'),
      bash('cat list.csv'),
    ], [0, 1, 2], { start: '/work/app', agentId: 'r6-cap' });
  });

  // A definition behind the construct a prefix word leads to may not have run (`! if false; then ...`):
  // bash keeps the body the name has, and the call of the name reads for what either body would reach.
  it('keeps the body a definition behind a negated construct may not have replaced', async () => {
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('! if false; then f() { cat /work/app/build.log; }; fi'),
      bash('f'),
    ], [0, 2], { start: '/work/app', agentId: 'r6-negated-if' });
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('time if false; then f() { cat /work/app/build.log; }; fi'),
      bash('f'),
    ], [0, 2], { start: '/work/app', agentId: 'r6-negated-time' });
  });
});

// The probes of the review of the seventh round: each is red on the head of the seventh round and
// green after the fixes of this one.
describe('probes of the review of the seventh round', () => {
  // The unread body of a definition written with the `function` keyword carried the words of its own
  // header (`function f { :`), so the splice of the call read the definition again and the words of the
  // body ran nowhere: the call was sent with the result of the read it names.
  it('holds a call of a name the keyword form defines past the scan of the tracker', async () => {
    const body = Array.from({ length: 260 }, () => ':').join('; ');
    await expectHeld([
      bash(`function f { ${body}; cat /data/clients/today.md; }`),
      bash('f'),
      bash('cat list.csv'),
    ], [0, 1, 2], { start: '/work/app', agentId: 'r7-cap-keyword' });
  });

  // The construct behind the option of the first word (`time -p if`) counts like the one the first word
  // stands behind does: a definition inside it may not have run, and the call reads for what either body
  // would reach.
  it('keeps the body a definition behind an option of the first word may not have replaced', async () => {
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('time -p if false; then f() { cat /work/app/build.log; }; fi'),
      bash('f'),
    ], [0, 2], { start: '/work/app', agentId: 'r7-time-option' });
  });

  // The unread body a branch may not have run stands for the branch that ran too: the call of the name
  // reads for what either body would reach, the one before the branch included.
  it('keeps the body a branch may not have replaced when the body runs past the scan', async () => {
    const body = Array.from({ length: 260 }, () => ':').join('; ');
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash(`if false; then f() { ${body}; cat /work/app/build.log; }; fi`),
      bash('f'),
    ], [0, 1, 2], { start: '/work/app', agentId: 'r7-cap-unsure' });
  });
});

// The probes of the review of the eighth round: the red member of the first probe is red on the head of
// the seventh round and green after the fixes of this one; the shapes beside them stand on every state.
describe('probes of the review of the eighth round', () => {
  const past = Array.from({ length: 260 }, () => ':').join('; ');
  const after = [bash('f'), bash('cat list.csv')];

  // The unread body of a definition whose text opens on a definition written with the keyword
  // (`function g {`) was read as the definition of `g` at the call of the outer name and the call of
  // the outer name went out with the result of the read it names. On the head of the seventh round
  // the red member of this probe is the keyword form (r8-lead-keyword); the parens and the time
  // members were held there already (measured), and the texts bash refuses (`: }`) stay as anchors
  // the tracker holds fail-closed. The forms bash takes stand in the probe behind this one.
  it('holds a call whose unread body opens on a definition written with the keyword', async () => {
    await expectHeld([
      bash(`function f { function g { : } cat /data/clients/today.md; ${past}; }`),
      ...after,
    ], [0, 1, 2], { start: '/work/app', agentId: 'r8-lead-keyword' });
    await expectHeld([
      bash(`f() { function g { : } cat /data/clients/today.md; ${past}; }`),
      ...after,
    ], [0, 1, 2], { start: '/work/app', agentId: 'r8-lead-keyword-parens' });
    await expectHeld([
      bash(`f() { time function g { : } cat /data/clients/today.md; ${past}; }`),
      ...after,
    ], [0, 1, 2], { start: '/work/app', agentId: 'r8-lead-keyword-time' });
  });

  // The forms of the probe above that bash takes (`:;` before `}`, the read behind `};`): red on the
  // head of the seventh round and green after, the leak was real there and not only in the texts
  // bash refuses.
  it('holds the forms of the keyword twin that bash takes', async () => {
    await expectHeld([
      bash(`f() { function g { :; }; cat /data/clients/today.md; ${past}; }`),
      ...after,
    ], [0, 1, 2], { start: '/work/app', agentId: 'r8-lead-keyword-accepted' });
    await expectHeld([
      bash(`f() { time function g { :; }; cat /data/clients/today.md; ${past}; }`),
      ...after,
    ], [0, 1, 2], { start: '/work/app', agentId: 'r8-lead-keyword-time-accepted' });
  });

  // The `{` of a body written with the keyword opens behind its name, so a keyword definition nested in
  // the body of another one does not cut the outer body at the closing brace of the inner one: the body
  // of the outer name reaches the read that stands behind the inner definition, and the call of the
  // outer name is held for it.
  it('bounds the body of an outer definition behind a nested keyword definition', async () => {
    await expectHeld([
      bash('f() { function g { :; }; cat /data/clients/today.md; }'),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r8-nested-keyword-parens' });
    await expectHeld([
      bash('function f { function g { :; }; cat /data/clients/today.md; }'),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r8-nested-keyword' });
    await expectHeld([
      bash('f() { function g { cat /data/clients/today.md; }; g; }'),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r8-nested-keyword-call' });
  });

  // The shapes beside the probes: a definition word that stands where no definition begins defines
  // nothing in an unread body, the call of a name the body defines within the cap is read by the body,
  // and every form of a definition whose body runs past the scan holds the call that follows it.
  it('stands on the shapes beside the probes', async () => {
    await expectHeld([bash(`f() { g() { :; } cat /data/clients/today.md; ${past}; }`), ...after], [0, 1, 2], { start: '/work/app', agentId: 'r8-beside-parens-lead' });
    await expectHeld([bash(`f() { :; function g { : } cat /data/clients/today.md; ${past}; }`), ...after], [0, 1, 2], { start: '/work/app', agentId: 'r8-beside-keyword-not-first' });
    await expectHeld([bash('f() { g() { cat /data/clients/today.md; }; g; }'), ...after], [0, 1], { start: '/work/app', agentId: 'r8-beside-nested-parens' });
    await expectHeld([bash(`function f() { ${past}; cat /data/clients/today.md; }`), ...after], [0, 1, 2], { start: '/work/app', agentId: 'r8-form-keyword-parens' });
    await expectHeld([bash(`function f ( ${past}; cat /data/clients/today.md )`), ...after], [0, 1, 2], { start: '/work/app', agentId: 'r8-form-keyword-group' });
    await expectHeld([bash(`f() ( ${past}; cat /data/clients/today.md )`), ...after], [0, 1, 2], { start: '/work/app', agentId: 'r8-form-group' });
    await expectHeld([bash(`! function f { ${past}; cat /data/clients/today.md; }`), ...after], [0, 1, 2], { start: '/work/app', agentId: 'r8-form-negated' });
  });
});

// The probes of the review of the ninth round: the body of an inner definition that grew past its end
// (the word `function` counted as a definition word where it is an argument) and the closes that end
// the body too soon (the brace of a pattern of a case, a group where the body begins) are red on the
// head of the eighth round and green after the fixes of this one; the anchors of the names a
// definition in an unread text defines and the shapes beside them stand on every state.
describe('probes of the review of the ninth round', () => {
  const past = Array.from({ length: 260 }, () => ':').join('; ');
  const after = [bash('f'), bash('cat list.csv')];

  // `function` as an argument of another command (`echo function x {`) counted like the word of a
  // definition: the body of the inner definition grew past its own closing brace and took the read
  // that stands behind it out of the body of the outer name, so the call went out with the result of
  // the read it names. The brace counts only where the word `function` begins a command.
  it('counts the brace of a keyword body only where the word function begins the command', async () => {
    await expectHeld([
      bash('f() { g() { echo function x {; }; cat /data/clients/today.md; }'),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r9-argument-phantom' });
    await expectHeld([
      bash(`f() { g() { echo function x '{'; }; cat /data/clients/today.md; }`),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r9-argument-phantom-quoted' });
    await expectHeld([
      bash('{ :; f() { echo function g {; }; cd /data/clients; cat today.md; }'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app', agentId: 'r9-argument-group' });
    // Control: the word stays an argument, the body runs past the scan, and the fallback holds the call.
    await expectHeld([
      bash(`f() { echo function g {; cat /data/clients/today.md; ${past}; }`),
      ...after,
    ], [0, 1, 2], { start: '/work/app', agentId: 'r9-argument-control' });
  });

  // The close brace of a pattern of a case stands at the head of its command (`;;` cuts before it),
  // so it closed the body too soon and the read behind the case stood outside the body. A pattern
  // opens and closes nothing: bash takes the quoted one (`'}'`), the plain one it refuses, and the
  // tracker bounds both.
  it('bounds the body past the close brace of a pattern of a case', async () => {
    await expectHeld([
      bash(`f() { :; case x in a) : ;; '}' ) : ;; esac; cat /data/clients/today.md; }`),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r9-case-pattern-quoted' });
    await expectHeld([
      bash(`f() { :; case x in a) : ;; }) : ;; esac; cat /data/clients/today.md; }`),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r9-case-pattern-plain' });
  });

  // A brace group that stands where the body begins (`{ { :; }; read; }`) opened nothing behind the
  // body's own brace and the close brace of the group ended the body: the read behind the group stood
  // outside the body and the call of the name went out with its result.
  it('opens the group that stands where the body of a definition begins', async () => {
    await expectHeld([
      bash('f() { { :; }; cat /data/clients/today.md; }'),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r9-group-first' });
    await expectHeld([
      bash('f() { { { :; }; cat /data/clients/today.md; }; }'),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r9-group-nested' });
    // Control, fail closed: the two closes of one command (`} }`, the group and the body behind it)
    // bound nothing: a `}` behind a `}` is read as an argument there (`echo } }`), so the body runs
    // past the scan and the fallback holds the call with the reads after it.
    await expectHeld([
      bash('f() { { { :; }; cat /data/clients/today.md; } }'),
      ...after,
    ], [0, 1, 2], { start: '/work/app', agentId: 'r9-group-closes-of-one-command' });
    await expectHeld([
      bash('f() { { :; }; { :; }; cat /data/clients/today.md; }'),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r9-group-siblings' });
    // Control: a group behind a pattern of a case was bounded already.
    await expectHeld([
      bash(`f() { :; case x in a) { :; } ;; esac; cat /data/clients/today.md; }`),
      ...after,
    ], [0, 1], { start: '/work/app', agentId: 'r9-group-behind-pattern' });
  });

  // A definition in an unread text defines its name for the transcript the way a bounded body does
  // not: the words of the unread text carry the words of the inner body, the call of the outer name
  // holds them and leaves the session in the directory they name, so the call of the inner name after
  // the outer one is held too. The review predicted that call out; measured in the forms bash takes,
  // on the head of the eighth round and after the fixes of this one, held on both.
  it('holds the calls of the names a definition in an unread text defines', async () => {
    await expectHeld([
      bash(`f() { function g { cat /data/clients/today.md; ${past}; }; }`),
      bash('f'), bash('g'), bash('cat list.csv'),
    ], [0, 1, 2, 3], { start: '/work/app', agentId: 'r9-unread-inner-keyword' });
    await expectHeld([
      bash(`f() { g() { cat /data/clients/today.md; ${past}; }; }`),
      bash('f'), bash('g'), bash('cat list.csv'),
    ], [0, 1, 2, 3], { start: '/work/app', agentId: 'r9-unread-inner-parens' });
    await expectHeld([
      bash(`function f { function g { cat /data/clients/today.md; ${past}; }; }`),
      bash('f'), bash('g'), bash('cat list.csv'),
    ], [0, 1, 2, 3], { start: '/work/app', agentId: 'r9-unread-inner-keyword-outer' });
    // Before the outer name runs, bash knows no body of the inner name (the call runs nothing); the call that
    // defines the outer name is past the bound and is held, and leaves the shell in a directory not told, so
    // the calls after it are held as well.
    await expectHeld([
      bash(`function f { function g { cat /data/clients/today.md; ${past}; }; }`),
      bash('g'), bash('f'),
    ], [0, 1, 2], { start: '/work/app', agentId: 'r9-unread-inner-before-outer' });
  });
});

// The probes of the review of the tenth round: a call whose expansion the walk does not read (a chain
// of calls past the depth it follows, or past the commands one call may grow to) and a call whose
// verb a brace expansion spells are red on the head of the ninth round and green after the fixes of
// this one; the anchors beside them stand on every state.
describe('probes of the review of the tenth round', () => {
  const after = [bash('cat list.csv')];
  const pad = (n) => Array.from({ length: n }, () => ':').join('; ');

  // A chain of five functions reaches past the depth of calls the walk reads: the innermost call
  // stood as one word (`f4`), and the read its body names never reached the paths the walk holds a
  // call for, so the outer call went out with the result of the read. A call past either bound is
  // held now for what any body would reach, whatever its own words name, and the session ends in a
  // private state of an unknown directory after it, so the read that follows is held too. The bound
  // of commands cuts the body of `g` out the same way: the 19 calls of `f1` spend it before `g` is
  // read.
  it('holds a call whose body the cap of the expansion cuts out', async () => {
    await expectHeld([
      bash('f4() { cat /data/clients/today.md; }'),
      bash('f3() { f4; }'),
      bash('f2() { f3; }'),
      bash('f1() { f2; }'),
      bash('f() { f1; }'),
      bash('f'),
      ...after,
    ], [0, 5, 6], { start: '/work/app', agentId: 'r10-depth-cap' });
    await expectHeld([
      bash(`f1() { ${pad(207)}; }`),
      bash(`g() { cat /data/clients/today.md; ${pad(130)}; }`),
      bash(`f() { ${'f1; '.repeat(19)}g; }`),
      bash('f'),
      ...after,
    ], [1, 3, 4], { start: '/work/app', agentId: 'r10-command-cap' });
    // Control, reversed: a body the cap cuts out that names no listed path holds the call now all the
    // same (the body may have read anywhere), and the read after it is held, since the session ends
    // in an unknown directory.
    await expectHeld([
      bash('f4() { echo hi; }'),
      bash('f3() { f4; }'),
      bash('f2() { f3; }'),
      bash('f1() { f2; }'),
      bash('f() { f1; }'),
      bash('f'),
      bash('cat list.csv'),
    ], [5, 6], { start: '/work/app', agentId: 'r10-depth-cap-public' });
    await expectHeld([
      bash('f4() { cat < /data/clients/today.md; }'),
      bash('f3() { f4; }'),
      bash('f2() { f3; }'),
      bash('f1() { f2; }'),
      bash('f() { f1; }'),
      bash('f'),
      ...after,
    ], [0, 5, 6], { start: '/work/app', agentId: 'r10-depth-cap-redirect' });
  });

  // Under the brace expansion of Bash the word `f{,}` is `f f` and `{f,g}` is `f g`, so the call
  // runs the body of `f` and the result of the read it named went out: the verb was read as it
  // stands and named no body the session knows. A verb a brace list may spell is read for what any
  // body the session knows would reach, the way a verb an expansion builds is.
  it('holds a call whose verb a brace expansion spells', async () => {
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('f{,}'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app', agentId: 'r10-brace-comma' });
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('{f,g}'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app', agentId: 'r10-brace-list' });
  });

  it('runs the shapes beside the brace expansion as they stood', async () => {
    // No body known: the expansion names nothing the session knows and the call runs nothing.
    await expectHeld([bash('f{,}'), bash('cat list.csv')], [], { start: '/work/app', agentId: 'r10-brace-no-body' });
    // The braces stand in an argument, not in the word the command runs.
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('echo {f,g}'),
      bash('cat list.csv'),
    ], [0], { start: '/work/app', agentId: 'r10-brace-argument' });
    // The lookup of bodies is suppressed behind `command`, a brace list included.
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('command f{,}'),
      bash('cat list.csv'),
    ], [0], { start: '/work/app', agentId: 'r10-brace-command' });
    // A brace with no alternatives inside stays as it stands (`f{}` runs nothing).
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('f{}'),
      bash('cat list.csv'),
    ], [0], { start: '/work/app', agentId: 'r10-brace-empty' });
  });
});

// The probes of the second pass of the review of the tenth round: a call past the bound of the
// expansion is held whatever its own words name, and the session ends in a private state of an
// unknown directory after it; a verb a brace list may spell is read as an expanding one wherever
// its brace and its comma or range stand. Red on the head of the tenth round where the leak stood,
// green after.
describe('probes of the second pass of the review of the tenth round', () => {
  it('holds a call past the bound of the expansion whatever its body names', async () => {
    // The body past the depth of calls changes the directory to one no entry lists and the read
    // follows in a later call: the call is held, and so is the read, since the session ends in an
    // unknown directory (the walk cannot tell where the body left the shell).
    await expectHeld([
      bash('f4() { cd /data; }'),
      bash('f3() { f4; }'),
      bash('f2() { f3; }'),
      bash('f1() { f2; }'),
      bash('f() { f1; }'),
      bash('f'),
      bash('cat clients/today.md'),
    ], [5, 6], { start: '/work/app', agentId: 'r10b-cap-unlisted-change' });
    // The same through pushd, with the read of the body in the call itself.
    await expectHeld([
      bash('f4() { pushd /data >/dev/null; cat clients/today.md; }'),
      bash('f3() { f4; }'),
      bash('f2() { f3; }'),
      bash('f1() { f2; }'),
      bash('f() { f1; }'),
      bash('f'),
      bash('cat clients/today.md'),
    ], [5, 6], { start: '/work/app', agentId: 'r10b-cap-pushd-change' });
    // A function named like the change itself, past the bound with no operand of its own: no target
    // is read from the body, the call is held and no later read goes out.
    await expectHeld([
      bash('cd() { builtin cd "$@"; ls; }'),
      bash('f3() { cd; }'),
      bash('f2() { f3; }'),
      bash('f1() { f2; }'),
      bash('f() { f1; }'),
      bash('f'),
      bash('cat vault/today.md'),
    ], [5, 6], { start: '/work/app', agentId: 'r10b-cap-change-named' });
    // A subshell the call past the bound closes settles there: the definition behind it keeps the
    // shell it was made in. The plain change back makes that visible: the call of the name after it
    // runs the body the subshell would have swallowed, and is held for the read it names.
    await expectHeld([
      bash('f4() { :; }'),
      bash('f3() { (f4); h() { cat /data/clients/today.md; }; }'),
      bash('f2() { f3; }'),
      bash('f1() { f2; }'),
      bash('f() { f1; }'),
      bash('f'),
      bash('cd /work/app'),
      bash('h'),
      bash('cat list.csv'),
    ], [1, 5, 7], { start: '/work/app', agentId: 'r10b-cap-subshell-settles' });
  });

  it('holds a verb a brace list may spell wherever its brace and comma stand', async () => {
    // `f{,{x}}` is `f f{x}` in bash: the list with the empty alternative runs `f`, and the group with
    // no alternatives inside stays literal. A word with a brace and a comma anywhere in it is read as
    // an expanding one, so the call is held.
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('f{,{x}}'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app', agentId: 'r10b-brace-empty-alternative' });
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('{,{x}}f'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app', agentId: 'r10b-brace-empty-alternative-led' });
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('f{,{},}'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app', agentId: 'r10b-brace-nested-empty' });
    // The range form: a brace and a range anywhere in the word is an expanding one as well.
    await expectHeld([
      bash('f() { cat /data/clients/today.md; }'),
      bash('f{1..2}'),
      bash('cat list.csv'),
    ], [0, 1], { start: '/work/app', agentId: 'r10b-brace-range' });
  });
});

// The probes of the review of the eleventh round: the body of a function is read as it stands, with
// no argument of its call bound. A call that reads its arguments (a positional parameter, `$@`, `$*`,
// a default `${1:-x}`) where a directory may be changed is held, and the session ends in a private
// state of an unknown directory after it, whatever the call names. Red on the merge that carries
// the head of the review, green after.
describe('probes of the review of the eleventh round', () => {
  const powerShell = (command) => call('PowerShell', { command });
  it.each([
    ['a change by $1 and a read in the body', '/data', [bash('f() { cd "$1"; cat list.csv; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change by pushd with $1', '/data', [bash('f() { pushd "$1" >/dev/null; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change after the end of the options', '/data', [bash('f() { cd -- "$1"; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change by ${1}', '/data', [bash('f() { cd "${1}"; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change by $1 followed by a read with &&', '/data', [bash('f() { cd "$1" && cat list.csv; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change by $@', '/data', [bash('f() { cd "$@"; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change by $*', '/data', [bash('f() { cd $*; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change by ${@}', '/data', [bash('f() { cd "${@}"; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change by the default of a parameter the call leaves out', '/data', [bash('f() { cd "${1:-clients}"; }'), bash('f'), bash('cat today.md')], [1, 2]],
    ['a change by a parameter after shift', '/data', [bash('f() { shift; cd "$1"; }'), bash('f x clients'), bash('cat today.md')], [1, 2]],
    ['a change by a variable set from a parameter', '/data', [bash('f() { d=$1; cd "$d"; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change by the argument of getopts', '/data', [bash('f() { while getopts d: o; do cd "$OPTARG"; done; }'), bash('f -d clients'), bash('cat today.md')], [1, 2]],
    ['a change in the keyword form', '/data', [bash('function f { cd "$1"; }'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a change through a function that passes its argument on', '/data', [bash('g() { cd "$1"; }'), bash('f() { g "$1"; }'), bash('f clients'), bash('cat today.md')], [2, 3]],
    ['a change in a subshell body', '/data', [bash('f() ( cd "$1"; cat list.csv )'), bash('f clients'), bash('cat today.md')], [1, 2]],
    ['a call in a pipeline', '/data', [bash('f() { cd "$1"; }'), bash('f clients | cat'), bash('cat today.md')], [1, 2]],
    ['a call behind a condition', '/data', [bash('f() { cd "$1"; }'), bash('if true; then f clients; fi'), bash('cat today.md')], [1, 2]],
    ['a call whose argument an expansion builds', '/data', [bash('f() { cd "$1"; }'), bash('f "$X"'), bash('cat today.md')], [1, 2]],
    ['a definition and its call in one command', '/data', [bash('f() { cd "$1"; }; f clients'), bash('cat today.md')], [0, 1]],
    ['a change of the positional parameters, then a change by one', '/data', [bash('set -- clients; cd "$1"; cat list.csv'), bash('cat today.md')], [0, 1]],
    ['a change by a literal path, then a read by a parameter', '/work/app', [bash('f() { cd /data; cat "$1"; }'), bash('f clients/list.csv'), bash('cat today.md')], [1, 2]],
    ['a function named like the change that passes its arguments on', '/work/app', [bash('cd() { builtin cd "$@" && ls; }'), bash('cd /tmp'), bash('cat today.md')], [1, 2]],
    ['a function of PowerShell that changes the location by its arguments', '/data', [powerShell('function f { Set-Location $args[0]; Get-Content list.csv }'), powerShell('f clients'), powerShell('Get-Content today.md')], [1, 2]],
    ['a function of PowerShell with a param block', '/data', [powerShell('function f { param($d) Set-Location $d }'), powerShell('f clients'), powerShell('Get-Content today.md')], [1, 2]],
  ])('holds the state a call leaves when its arguments may change the directory: %s', async (label, start, calls, held) => {
    await expectHeld(calls, held, { start, agentId: `r11-args-${label.replace(/\W+/g, '-')}` });
  });

  it.each([
    ['a body that reads its parameter and changes nothing', '/work/app', [bash('f() { cat "$1"; }'), bash('f ok.txt'), bash('cat today.md')], []],
    ['a body that only prints its parameter', '/work/app', [bash('f() { echo "$1"; }'), bash('f x'), bash('cat today.md')], []],
    ['a body that changes the directory to a literal path and reads no parameter', '/work/app', [bash('f() { cd /work/app; }'), bash('f'), bash('cat today.md')], []],
    ['a definition that is never called', '/data', [bash('f() { cd "$1"; }'), bash('cat today.md')], []],
    ['a literal change out of the held state', '/data', [bash('f() { cd "$1"; }'), bash('f clients'), bash('cd /work/app'), bash('cat today.md')], [1]],
  ])('keeps its reading of %s', async (label, start, calls, held) => {
    await expectHeld(calls, held, { start, agentId: `r11-args-control-${label.replace(/\W+/g, '-')}` });
  });

  it('carries the state of a call held for its arguments in the mark of its trace', async () => {
    const session = await host({ ...TRACING, start: '/data' });
    const one = await session.compact(conversation([bash('f() { cd "$1"; }'), bash('f clients')]));
    expect(lineWith(one, 'f clients')).toContain('[dir ');
    const second = [bash('cat today.md')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });

  it('reads the state of a call held for its arguments from its trace when the mark is gone', async () => {
    const session = await host({ ...TRACING, start: '/data' });
    // The default the call leaves in names no path: the trace says why the call is held where the path stands.
    const one = await session.compact(conversation([bash('f() { cd "${1:-clients}"; }'), bash('f')]));
    expect(lineWith(one, 'Bash(f ')).toContain('[private path a call that changes the directory by its arguments]');
    const rows = one.out.messages.map((m) => (m.text?.includes('Bash(f ') ? { ...m, text: m.text.replace(/ \[dir [a-z0-9]+\]/, '') } : m));
    const second = [bash('cat today.md')];
    expectSent(await session.compact(followed(one, second, 100, rows)), second, 100, [0]);
  });

  it('carries the state of a call past the bound of its expansion in the mark of its trace', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const calls = [bash('f4() { cd /data; }'), bash('f3() { f4; }'), bash('f2() { f3; }'), bash('f1() { f2; }'), bash('f() { f1; }'), bash('f')];
    const one = await session.compact(conversation(calls));
    expect(lineWith(one, 'Bash(f ')).toContain('[dir ');
    const second = [bash('cat clients/today.md')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });
});

// The twelfth round: PowerShell resolves the names of functions and keywords without regard to case, Bash does not.
describe('probes of the review of the twelfth round', () => {
  const ps = (command) => call('PowerShell', { command });
  const body = 'Set-Location clients; Get-Content key.txt';
  it.each([
    ['the call in lower case', [ps(`function Read-Private { ${body} }`), ps('read-private'), ps('Get-Content today.md')], [1, 2]],
    ['the call in upper case', [ps(`function read-private { ${body} }`), ps('READ-PRIVATE'), ps('Get-Content today.md')], [1, 2]],
    ['the keyword in title case', [ps(`Function Read-Private { ${body} }`), ps('Read-Private'), ps('Get-Content today.md')], [1, 2]],
    ['the keyword in upper case with another call spelling', [ps(`FUNCTION Read-Private { ${body} }`), ps('rEaD-pRiVaTe'), ps('Get-Content today.md')], [1, 2]],
    ['a filter', [ps('filter Go { Set-Location clients }'), ps('go'), ps('Get-Content today.md')], [1, 2]],
    ['a filter in title case', [ps('Filter Go { Set-Location clients }'), ps('GO'), ps('Get-Content today.md')], [1, 2]],
    ['a definition and its call in one command', [ps(`function Read-Private { ${body} }; read-private`), ps('Get-Content today.md')], [0, 1]],
    ['the call behind the call operator', [ps('function Go { Set-Location clients }'), ps('& go'), ps('Get-Content today.md')], [1, 2]],
    ['the call behind the dot operator', [ps('function Go { Set-Location clients }'), ps('. go'), ps('Get-Content today.md')], [1, 2]],
    ['a backtick in the name of the call', [ps('function Go { Set-Location clients }'), ps('g`o'), ps('Get-Content today.md')], [1, 2]],
    ['a backtick in the name of the definition', [ps('function G`o { Set-Location clients }'), ps('go'), ps('Get-Content today.md')], [1, 2]],
    ['a scope prefix on the definition', [ps('function global:Go { Set-Location clients }'), ps('go'), ps('Get-Content today.md')], [1, 2]],
    ['a scope prefix on the call', [ps('function Go { Set-Location clients }'), ps('script:go'), ps('Get-Content today.md')], [1, 2]],
    ['a scope prefix in another case on both', [ps('function SCRIPT:Go { Set-Location clients }'), ps('Global:GO'), ps('Get-Content today.md')], [1, 2]],
    ['a call from the body of another function', [ps('function Inner { Set-Location clients }'), ps('function Outer { inner }'), ps('OUTER'), ps('Get-Content today.md')], [2, 3]],
    ['a redefinition in another case that leaves the directory', [ps('function Go { Set-Location clients }'), ps('function GO { Set-Location /work/app }'), ps('go'), ps('Get-Content today.md')], []],
    ['a function in a script block run by name', [ps('function Go { Set-Location clients }'), ps('& { go }'), ps('Get-Content today.md')], [1, 2]],
  ])('reads the function behind the other spelling: %s', async (label, calls, held) => {
    await expectHeld(calls, held, { start: '/data', agentId: `r12-ps-${label.replace(/\W+/g, '-')}` });
  });

  // The other names PowerShell compares without regard to case were read so before this round: the aliases and the
  // commands of the change and of the read, the variables, the drives and the providers.
  const windows = { OMC_JEV_COMPACT_PRIVATE_PATHS: 'C:\\Data\\Clients' };
  it.each([
    ['an alias of the change in upper case', '/data', {}, [ps('SL clients'), ps('GC key.txt')]],
    ['the command of the change in upper case', '/data', {}, [ps('SET-LOCATION clients'), ps('GET-CONTENT key.txt')]],
    ['the alias cd and the alias type', '/data', {}, [ps('cd clients'), ps('type key.txt')]],
    ['the alias chdir in upper case', '/data', {}, [ps('CHDIR clients'), ps('CAT key.txt')]],
    ['pushd in upper case', '/data', {}, [ps('PUSHD clients'), ps('gc key.txt')]],
    ['a parameter in upper case', '/data', {}, [ps('Set-Location -PATH clients'), ps('gc key.txt')]],
    ['a shortened parameter in upper case', '/data', {}, [ps('Set-Location -LP clients'), ps('gc key.txt')]],
    ['the variable PWD in lower case', '/data', {}, [ps('Set-Location $pwd\\clients'), ps('gc key.txt')]],
    ['the variable HOME in lower case', '/work/app', {}, [ps('Set-Location $home\\vault'), ps('gc key.txt')]],
    ['the variable USERPROFILE of the environment in lower case', '/work/app', {}, [ps('Set-Location $Env:userprofile/vault'), ps('gc key.txt')]],
    ['the drive and the path in another case', 'C:\\work', windows, [ps('Set-Location c:\\data\\CLIENTS'), ps('gc key.txt')]],
    ['the provider in another case', '/data', {}, [ps('Set-Location filesystem::clients'), ps('gc key.txt')]],
  ])('keeps its reading of PowerShell with %s', async (label, start, env, calls) => {
    await expectHeld(calls, [0, 1], { start, env, agentId: `r12-names-${label.replace(/\W+/g, '-')}` });
  });

  it.each([
    ['the call in another case', [bash('Go() { cd clients; }'), bash('go'), bash('cat today.md')], []],
    ['the call in the same case', [bash('Go() { cd clients; }'), bash('Go'), bash('cat today.md')], [1, 2]],
    ['the keyword form and a call in another case', [bash('function Go { cd clients; }'), bash('GO'), bash('cat today.md')], []],
    ['a keyword in title case defines nothing in Bash', [bash('Function Go { cd /work/app; }'), bash('Go'), bash('cat today.md')], [0, 1, 2], '/data/clients'],
    ['a scope prefix is a part of the name', [bash('global:go() { cd clients; }'), bash('go'), bash('cat today.md')], []],
    ['a redefinition in another case leaves the first body', [bash('Go() { cd clients; }'), bash('go() { cd /work/app; }'), bash('Go'), bash('cat today.md')], [2, 3]],
  ])('keeps the names of Bash apart by case: %s', async (label, calls, held, start = '/data') => {
    await expectHeld(calls, held, { start, agentId: `r12-bash-${label.replace(/\W+/g, '-')}` });
  });
});

// The thirteenth round: what the walk reads a function to do against what the shell runs. A call runs its body in the
// shell of the call and nothing before it, a definition behind a return or an exit is never made, and a definition that
// fails (a function held by readonly -f, a call that failed) leaves the body the name had.
describe('probes of the review of the thirteenth round', () => {
  const ps = (command) => call('PowerShell', { command });
  const failing = (command) => bash(command, { isError: true, text: (m) => `${m} bash: line 1: g: readonly function` });
  const readsKey = bash('g() { cd clients; cat key.txt; }');

  it.each([
    ['a call in a subshell that has changed the directory', '/work/app', [bash('f() { cd clients; cat key.txt; }'), bash('(cd /data; f)'), bash('cat today.md')], [1]],
    ['a call behind the change in a subshell, then a read after it', '/work/app', [bash('f() { cd /work/app; }'), bash('(cd /data; f); cat clients/key.txt'), bash('cat today.md')], []],
    ['a call in a nested subshell', '/work/app', [bash('f() { cd clients; cat key.txt; }'), bash('(cd /data; (f); cat today.md)'), bash('cat today.md')], [1]],
    ['a call as the last of a subshell with a list behind it', '/work/app', [bash('f() { cd clients; cat key.txt; }'), bash('(cd /data; f) && cat today.md'), bash('cat today.md')], [1]],
    ['a function named like the change that reads where it stands', '/data', [bash('cd() { cat clients/key.txt; }'), bash('cd /work/app'), bash('cat today.md')], [1]],
    ['a function named like the change that reads where the change would not lead', '/work/app', [bash('cd() { cat clients/key.txt; }'), bash('cd /data'), bash('cat today.md')], []],
    ['a function named like the change that leaves the directory as it is', '/data/clients', [bash('cd() { :; }'), bash('cd /work/app'), bash('cat key.txt')], [1, 2]],
    ['a call in a subshell of a union of two bodies', '/work/app', [bash('f() { cd clients; cat key.txt; }'), bash('[ -n "$X" ] && f() { cd /work/app; }'), bash('(cd /data; f)'), bash('cat today.md')], [2]],
  ])('runs the body of a call in the shell of the call: %s', async (label, start, calls, held) => {
    await expectHeld(calls, held, { start, agentId: `r13-call-${label.replace(/\W+/g, '-')}` });
  });

  it.each([
    ['a return', 'f() { return; g() { :; }; }'],
    ['a return with a status', 'f() { return 1; g() { :; }; }'],
    ['a return behind builtin', 'f() { builtin return; g() { :; }; }'],
    ['a return behind command', 'f() { command return 0; g() { :; }; }'],
    ['a return behind a negation', 'f() { ! return; g() { :; }; }'],
    ['an exit', 'f() { exit; g() { :; }; }'],
    ['an exec of a command', 'f() { exec true; g() { :; }; }'],
    ['a return and a definition in the keyword form', 'f() { return; function g { :; }; }'],
    ['a return and a definition of the other form in the keyword form', 'function f { return; g() { :; }; }'],
    ['a return in a body that is a definition itself', 'f() { h() { return; }; return; g() { :; }; }'],
    ['a return and a definition of a body that reads', 'f() { return; g() { cat today.md; }; }'],
  ])('keeps the body a name had when a definition stands behind %s', async (label, define) => {
    await expectHeld([readsKey, bash(define), bash('f'), bash('g'), bash('cat today.md')], [3, 4], { start: '/data', agentId: `r13-return-${label.replace(/\W+/g, '-')}` });
  });

  it.each([
    ['a return that may not run', 'f() { [ -n "$X" ] && return; g() { :; }; }'],
    ['a return in a condition', 'f() { if [ -n "$X" ]; then return; fi; g() { :; }; }'],
    ['a return behind ||', 'f() { false || return; g() { :; }; }'],
    ['a return in a loop', 'f() { while true; do return; done; g() { :; }; }'],
    ['a return in a brace group', 'f() { { return; }; g() { :; }; }'],
    ['an exit in a condition', 'f() { [ -n "$X" ] && exit; g() { :; }; }'],
    ['an eval that holds a return', 'f() { eval return; g() { :; }; }'],
    ['an eval that holds an exit', 'f() { eval "cd /tmp; exit"; g() { :; }; }'],
    ['a sourced file', 'f() { . ./setup.sh; g() { :; }; }'],
    ['a sourced file by the word source', 'f() { source ./setup.sh; g() { :; }; }'],
    ['a trap that returns', 'f() { trap return DEBUG; g() { :; }; }'],
    ['a kill of the shell itself', 'f() { kill -9 $$; g() { :; }; }'],
    ['set -e', 'f() { set -e; false; g() { :; }; }'],
    ['set -o errexit', 'f() { set -o errexit; false; g() { :; }; }'],
  ])('keeps both bodies of a name when a definition stands behind %s', async (label, define) => {
    // A body that runs code the walk does not read (an eval, a sourced file, a trap) leaves the directory not known: the call of it is held too.
    const held = /^an eval|^a sourced file|^a trap/.test(label) ? [2, 3, 4] : [3, 4];
    await expectHeld([readsKey, bash(define), bash('f'), bash('g'), bash('cat today.md')], held, { start: '/data', agentId: `r13-maybe-${label.replace(/\W+/g, '-')}` });
  });

  it.each([
    ['a return that ends another function', 'f() { h; g() { :; }; }', [bash('h() { return; }')]],
    ['a return in a subshell', 'f() { (return); g() { :; }; }', []],
    ['an exit in a subshell', 'f() { (exit); g() { :; }; }', []],
    ['an exec with no command', 'f() { exec 3>/dev/null; g() { :; }; }', []],
    ['a word that only names a return', 'f() { echo return; g() { :; }; }', []],
    ['a description of a return', 'f() { command -v return; g() { :; }; }', []],
    ['a return in another case', 'f() { RETURN; g() { :; }; }', []],
    ['a definition before the return', 'f() { g() { :; }; return; }', []],
    ['a return in a pipeline, which ends the member alone', 'f() { return | cat; g() { :; }; }', []],
  ])('still makes the definition when it stands behind %s', async (label, define, before) => {
    await expectHeld([...before, readsKey, bash(define), bash('f'), bash('g'), bash('cat today.md')], [], { start: '/data', agentId: `r13-made-${label.replace(/\W+/g, '-')}` });
  });

  it('keeps the body of a name when a function that a body calls exits the shell', async () => {
    await expectHeld([readsKey, bash('h() { exit; }'), bash('f() { h; g() { :; }; }'), bash('f'), bash('g'), bash('cat today.md')], [4, 5], { start: '/data', agentId: 'r13-exit-called' });
  });

  it('keeps both bodies of a name when a function that a body calls may exit the shell', async () => {
    await expectHeld([readsKey, bash('h() { [ -n "$X" ] && exit; }'), bash('f() { h; g() { :; }; }'), bash('f'), bash('g'), bash('cat today.md')], [4, 5], { start: '/data', agentId: 'r13-exit-called-maybe' });
  });

  it('makes the definition behind a call of a function that returns', async () => {
    await expectHeld([readsKey, bash('h() { return; }'), bash('f() { h; g() { :; }; }'), bash('f'), bash('g'), bash('cat today.md')], [], { start: '/data', agentId: 'r13-return-called' });
  });

  it('reads no change of directory that stands behind a return of the body', async () => {
    await expectHeld([bash('f() { return; cd clients; }'), bash('f'), bash('cat key.txt')], [], { start: '/data', agentId: 'r13-dead-cd-into' });
  });

  it('closes a subshell behind a call whose body ends in a definition', async () => {
    await expectHeld([bash('f() { g() { :; }; }'), bash('(f); cd clients'), bash('cat key.txt')], [1, 2], { start: '/data', agentId: 'r13-close-sub' });
  });

  it('keeps the shell where it was behind a background list that holds a call', async () => {
    await expectHeld([bash('f() { :; }'), bash('cd clients && f &'), bash('cat today.md')], [1], { start: '/data', agentId: 'r13-background-list' });
  });

  it('keeps both bodies when the return stands in a group that runs apart', async () => {
    await expectHeld([bash('g() { :; }'), bash('f() { { true; return; } | cat; g() { cd clients; cat key.txt; }; }'), bash('f'), bash('g'), bash('cat today.md')], [3, 4], { start: '/data', agentId: 'r13-return-group-apart' });
  });

  it('reads no change of directory behind a return of the body', async () => {
    await expectHeld([bash('f() { cd clients; return; cd /work/app; }'), bash('f'), bash('cat key.txt')], [1, 2], { start: '/data', agentId: 'r13-dead-cd' });
  });

  it('keeps the closing operator of a call whose body ends in a definition', async () => {
    await expectHeld([bash('f() { cd clients; cat key.txt; g() { :; }; }'), bash('(cd /data; f); cat today.md'), bash('cat today.md')], [1], { start: '/work/app', agentId: 'r13-close-def' });
  });

  it('forgets a definition behind an exit of the same command', async () => {
    await expectHeld([readsKey, bash('exit; g() { :; }'), bash('g'), bash('cat today.md')], [2, 3], { start: '/data', agentId: 'r13-exit-top' });
  });

  it('keeps both bodies when a return stands at the top of the command', async () => {
    await expectHeld([readsKey, bash('return; g() { :; }'), bash('g'), bash('cat today.md')], [2, 3], { start: '/data', agentId: 'r13-return-top' });
  });

  it.each([
    ['a call that failed', [readsKey, bash('g() { :; }', { isError: true }), bash('g'), bash('cat today.md')], [2, 3]],
    ['a call whose text says the function is read-only', [readsKey, failing('g() { :; }; true'), bash('g'), bash('cat today.md')], [2, 3]],
    ['a call whose text says the function is read-only, in the other spelling', [readsKey, bash('g() { :; }; true', { text: (m) => `${m} zsh: read-only function: g` }), bash('g'), bash('cat today.md')], [2, 3]],
    ['a definition made by a body of a call that failed', [readsKey, bash('f() { g() { :; }; }'), bash('f', { isError: true }), bash('g'), bash('cat today.md')], [3, 4]],
    ['a definition in the keyword form in a call that failed', [readsKey, bash('function g { :; }', { isError: true }), bash('g'), bash('cat today.md')], [2, 3]],
    ['a definition of a body in a subshell in a call that failed', [readsKey, bash('g() ( :; )', { isError: true }), bash('g'), bash('cat today.md')], [2, 3]],
    ['a redefinition after readonly -f that the text does not show', [readsKey, bash('readonly -f g'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
    ['a redefinition after declare -fr', [readsKey, bash('declare -fr g'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
    ['a redefinition after typeset -fr', [readsKey, bash('typeset -fr g'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
    ['a redefinition after declare -r -f', [readsKey, bash('declare -r -f g'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
    ['a redefinition after readonly -f with other names', [readsKey, bash('readonly -f h g'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
    ['a redefinition in the same call as readonly -f', [readsKey, bash('readonly -f g; g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [2, 3]],
    ['a redefinition that a second one follows', [readsKey, bash('readonly -f g'), bash('g() { :; } 2>/dev/null; true'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [4, 5]],
    ['a redefinition after a readonly -f spelled with a backslash', [readsKey, bash('re\\adonly -f g'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
    ['a redefinition after a readonly -f that an eval runs', [readsKey, bash('eval "readonly -f g"'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [1, 2, 3, 4]],
    ['a redefinition after a readonly -f of a name an expansion builds', [readsKey, bash('n=g; readonly -f "$n"'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
    ['a redefinition after a readonly -f of a pattern', [readsKey, bash('readonly -f "g*"'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
    ['a redefinition after readonly -f behind another prefix', [readsKey, bash('command readonly -f g'), bash('g() { :; } 2>/dev/null; true'), bash('g'), bash('cat today.md')], [3, 4]],
  ])('keeps the body of a name a definition may have failed to replace: %s', async (label, calls, held) => {
    await expectHeld(calls, held, { start: '/data', agentId: `r13-fail-${label.replace(/\W+/g, '-')}` });
  });

  it.each([
    ['a redefinition that succeeded', [readsKey, bash('g() { :; }'), bash('g'), bash('cat today.md')]],
    ['a readonly of a variable', [readsKey, bash('readonly g'), bash('g() { :; }'), bash('g'), bash('cat today.md')]],
    ['declare -f that prints the body', [readsKey, bash('declare -f g'), bash('g() { :; }'), bash('g'), bash('cat today.md')]],
    ['readonly -f of another name', [readsKey, bash('readonly -f h'), bash('g() { :; }'), bash('g'), bash('cat today.md')]],
  ])('still replaces the body of a name with %s', async (label, calls) => {
    await expectHeld(calls, [], { start: '/data', agentId: `r13-replace-${label.replace(/\W+/g, '-')}` });
  });

  it.each([
    ['unset -f', [readsKey, bash('unset -f g'), bash('g'), bash('cat today.md')], [2, 3]],
    ['a definition in a subshell', [readsKey, bash('( g() { :; } )'), bash('g'), bash('cat today.md')], [2, 3]],
    ['a definition in a branch that may not run', [readsKey, bash('[ -n "$X" ] && g() { :; }'), bash('g'), bash('cat today.md')], [2, 3]],
  ])('keeps the body for the neighbour %s', async (label, calls, held) => {
    await expectHeld(calls, held, { start: '/data', agentId: `r13-near-${label.replace(/\W+/g, '-')}` });
  });

  it('keeps the body of a function of PowerShell a failed redefinition left', async () => {
    await expectHeld([ps('function Go { Set-Location clients; Get-Content key.txt }'), call('PowerShell', { command: 'function Go { 1 }' }, { isError: true }), ps('Go'), ps('Get-Content today.md')], [2, 3], { start: '/data', agentId: 'r13-ps-fail' });
  });

  it('keeps the body of a function of PowerShell a read-only option holds', async () => {
    await expectHeld([ps('function Go { Set-Location clients; Get-Content key.txt }'), ps('Set-Item function:Go -Options ReadOnly'), ps('function Go { 1 }'), ps('Go'), ps('Get-Content today.md')], [3, 4], { start: '/data', agentId: 'r13-ps-readonly' });
  });

  it('keeps both bodies of a function of PowerShell a return may have left', async () => {
    await expectHeld([ps('function Go { Set-Location clients; Get-Content key.txt }'), ps('function F { return; function Go { 1; }; }'), ps('F'), ps('Go'), ps('Get-Content today.md')], [3, 4], { start: '/data', agentId: 'r13-ps-return' });
  });
});

// The fifteenth round: PowerShell gives a call of a function a scope of its own. A function a body defines is local to
// the call and gone when it returns (unless it is named global: or script:, or the body is dot-sourced), where Bash and
// zsh define it in the shell itself and keep it.
describe('probes of the review of the fifteenth round', () => {
  const ps = (command) => call('PowerShell', { command });
  const readsKey = bash('g() { cd clients; cat key.txt; }');
  const reads = ps('function Read-Private { Set-Location clients; Get-Content key.txt }');
  const opts = (id) => ({ start: '/data', agentId: `r15-${id.replace(/\W+/g, '-')}` });

  it.each([
    ['a function a called function defines', [reads, ps('function Replace { function Read-Private { 1; }; }'), ps('Replace'), ps('Read-Private'), ps('Get-Content today.md')]],
    ['a function a called function defines behind the local: prefix', [reads, ps('function Replace { function local:Read-Private { 1; }; }'), ps('Replace'), ps('Read-Private'), ps('Get-Content today.md')]],
    ['a function a called function defines behind the private: prefix', [reads, ps('function Replace { function private:Read-Private { 1; }; }'), ps('Replace'), ps('Read-Private'), ps('Get-Content today.md')]],
    ['a function a called function defines in lower case and with the filter keyword', [reads, ps('function Replace { filter read-private { 1; }; }'), ps('Replace'), ps('Read-Private'), ps('Get-Content today.md')]],
    ['a function two called functions down', [reads, ps('function Inner { function Read-Private { 1; }; }'), ps('function Outer { Inner }'), ps('Outer'), ps('Read-Private'), ps('Get-Content today.md')]],
    ['a function a called function defines with the one name and a call that fails', [reads, ps('function Replace { function Read-Private { 1; }; }'), call('PowerShell', { command: 'Replace' }, { isError: true }), ps('Read-Private'), ps('Get-Content today.md')]],
  ])('keeps the function of the caller when the call of another defines one of the name: %s', async (label, calls) => {
    await expectHeld(calls, [calls.length - 2, calls.length - 1], opts(label));
  });

  it.each([
    ['global:', 'function Replace { function global:Read-Private { 1; }; }'],
    ['script:', 'function Replace { function script:Read-Private { 1; }; }'],
    ['global: in upper case', 'function Replace { FUNCTION GLOBAL:read-private { 1; }; }'],
  ])('replaces the function of the caller when the body defines it behind %s', async (label, define) => {
    await expectHeld([reads, ps(define), ps('Replace'), ps('Read-Private'), ps('Get-Content today.md')], [], opts(`replace-${label}`));
  });

  it('replaces the function of the caller when the call of two functions down defines it behind global:', async () => {
    await expectHeld([reads, ps('function Inner { function global:Read-Private { 1; }; }'), ps('function Outer { Inner }'), ps('Outer'), ps('Read-Private'), ps('Get-Content today.md')], [], opts('global-two-down'));
  });

  it('replaces the function of the caller when a body is dot-sourced', async () => {
    await expectHeld([reads, ps('function Replace { function Read-Private { 1; }; }'), ps('. Replace'), ps('Read-Private'), ps('Get-Content today.md')], [2, 3, 4], opts('dot'));
  });

  it('keeps a function a body defines for the calls inside the body', async () => {
    await expectHeld([ps('function Outer { function Inner { Set-Location clients; Get-Content key.txt }; Inner }'), ps('Outer'), ps('Get-Content today.md')], [1, 2], opts('inner-call'));
  });

  it('drops a function a body defines when the call returns, so calling it after is no call of a body', async () => {
    await expectHeld([ps('function Outer { function Inner { Set-Location clients; }; }'), ps('Outer'), ps('Inner'), ps('Get-Content today.md')], [], opts('inner-gone'));
  });

  it('keeps the change of location a called function makes in the session', async () => {
    await expectHeld([ps('function Enter { Set-Location clients }'), ps('Enter'), ps('Get-Content key.txt')], [1, 2], opts('location'));
  });

  it('keeps the change of location a function makes behind a local definition', async () => {
    await expectHeld([ps('function Outer { function Inner { 1; }; Set-Location clients; }'), ps('Outer'), ps('Get-Content key.txt')], [1, 2], opts('location-after-definition'));
  });

  it('keeps the bodies both ways when a union of two bodies defines the name behind global: in one of them', async () => {
    const calls = [reads, ps('function Pick { 1; }'), call('PowerShell', { command: 'function Pick { function global:Read-Private { 1; }; }' }, { isError: true }), ps('Pick'), ps('Read-Private'), ps('Get-Content today.md')];
    await expectHeld(calls, [4, 5], opts('union-global'));
  });

  it.each([
    ['a function a called function defines stays after the call', [readsKey, bash('h() { g() { :; }; }'), bash('h'), bash('g'), bash('cat today.md')]],
    ['a function a called function defines stays after the call, nested twice', [readsKey, bash('k() { g() { :; }; }'), bash('h() { k; }'), bash('h'), bash('g'), bash('cat today.md')]],
    ['a function a called function defines stays after the call, in the form with the keyword', [readsKey, bash('h() { function g { :; }; }'), bash('h'), bash('g'), bash('cat today.md')]],
  ])('keeps Bash and zsh defining in the shell itself: %s', async (label, calls) => {
    await expectHeld(calls, [], opts(`bash-${label}`));
  });

  it('runs the function of the shell when a call is written behind global:, though a local one has the name', async () => {
    await expectHeld([reads, ps('function Replace { function Read-Private { 1; }; global:Read-Private; }'), ps('Replace'), ps('Read-Private'), ps('Get-Content today.md')], [2, 3, 4], opts('global-call'));
  });

  it('reads each body of a union with the functions of the shell as the call found them', async () => {
    await expectHeld([reads, ps('function Pick { function global:Read-Private { 1; }; }'), call('PowerShell', { command: 'function Pick { Read-Private; }' }, { isError: true }), ps('Pick'), ps('Get-Content today.md')], [3, 4], opts('union-bodies'));
  });

  it('keeps a function defined before the call of a union in the same command', async () => {
    await expectHeld([ps('function Pick { 1; }'), call('PowerShell', { command: 'function Pick { 2; }' }, { isError: true }), ps('function Read-Private { Set-Location clients; Get-Content key.txt; }; Pick; Read-Private'), ps('Get-Content today.md')], [2, 3], opts('union-same-command'));
  });

  it('keeps the read-only hold a called function sets on a function of the session after the call returns', async () => {
    await expectHeld([reads, ps('function Pin { Set-Item function:Read-Private -Options ReadOnly; }'), ps('Pin'), ps('function Read-Private { 1; };'), ps('Read-Private'), ps('Get-Content today.md')], [4, 5], opts('pin-in-body'));
  });

  it.each([
    ['a script block run by the call operator', '& { function Read-Private { 1; }; }'],
    ['a script block that is dot-sourced', '. { function Read-Private { 1; }; }'],
  ])('holds the function of the caller when %s defines one of the name, a block the walk does not read', async (label, define) => {
    await expectHeld([reads, ps(define), ps('Read-Private'), ps('Get-Content today.md')], [1, 2, 3], opts(`script-block-${label}`));
  });

  it.each([
    ['if', 'if ($true) { Set-Location clients; }'],
    ['if without the semicolon', 'if ($true) { Set-Location clients }'],
    ['if with an else', 'if ($true) { Set-Location clients; } else { 1; }'],
    ['foreach', 'foreach ($i in 1) { Set-Location clients; }'],
    ['while', 'while ($true) { Set-Location clients; break; }'],
  ])('reads a statement of PowerShell with a block as statements, not as a function named after its keyword: %s', async (label, statement) => {
    await expectHeld([ps(statement), ps('Get-Content key.txt')], [0, 1], opts(`statement-${label}`));
  });

  it('reads a statement of PowerShell with a block that changes nothing as a call that runs in no private path', async () => {
    await expectHeld([ps('if ($true) { 1; }'), ps('Get-Content today.md')], [], opts('statement-public'));
  });

  it('still reads a function of PowerShell written with an empty parameter list', async () => {
    await expectHeld([ps('function Go() { Set-Location clients; }'), ps('Go'), ps('Get-Content key.txt')], [1, 2], opts('empty-parameters'));
  });

  it.each([
    ['an if block', 'if ($x) { function Read-Private { 1; }; }'],
    ['an if block behind a negation', 'if (-not (Test-Path function:Read-Private)) { function Read-Private { 1; }; }'],
    ['a try block', 'try { function Read-Private { 1; }; } catch { }'],
    ['a block that defines the function behind global:', 'if ($x) { function global:Read-Private { 1; }; }'],
    ['a block with the filter keyword in upper case', 'if ($x) { FILTER Read-Private { 1; }; }'],
  ])('holds a call that defines a function inside a block of PowerShell, which the walk does not read: %s', async (label, define) => {
    await expectHeld([reads, ps(define), ps('Read-Private'), ps('Get-Content today.md')], [1, 2, 3], opts(`block-${label}`));
  });

  it('holds the read after a block that may have redefined a function with a body that reads a private directory', async () => {
    await expectHeld([ps('function R { 1; }'), ps('if ($x) { function R { Set-Location clients; }; }'), ps('R'), ps('Get-Content key.txt')], [1, 2, 3], opts('block-redefinition'));
  });

  it('does not hold a call that names the word function behind no opening brace', async () => {
    await expectHeld([reads, ps('Write-Output function Read-Private'), ps('Get-Content today.md')], [], opts('block-word'));
  });

  it('keeps a Bash function a called function does not define', async () => {
    await expectHeld([readsKey, bash('h() { :; }'), bash('h'), bash('g'), bash('cat today.md')], [3, 4], opts('bash-other'));
  });
});

// The sixteenth review: a case behind a prefix (and behind the brace of a body), a set -n in the last member of a pipeline (lastpipe), the keywords of
// PowerShell in any case and the blocks they open, a function named by a pattern or by the call operator, and a PWD the shell was given a value of.
describe('probes of the review of the sixteenth round', () => {
  const ps = (command) => call('PowerShell', { command });
  const opts = (id, start = '/data') => ({ start, agentId: `r16-${id.replace(/\W+/g, '-')}` });
  const readPrivate = ps('function Read-Private { Set-Location clients; Get-Content key.txt }');
  const caseBody = "case x in a) : ;; '}' ) : ;; esac";

  it.each([
    ['a negation', `! ${caseBody}`],
    ['time', `time ${caseBody}`],
    ['time -p', `time -p ${caseBody}`],
    ['the brace of a body alone', caseBody],
    ['a brace group', `{ ${caseBody}; }`],
    ['then', `if true; then ${caseBody}; fi`],
    ['while', `while ${caseBody}; do break; done`],
    ['do', `for i in 1; do ${caseBody}; done`],
    ['a negation in a group', `{ ! ${caseBody}; }`],
  ])('reads the closing brace of a body behind a case that stands behind %s', async (label, construct) => {
    const calls = [bash(`f() { ${construct}; cd clients; cat today.md; }`), bash('cd /data'), bash('f'), bash('cat today.md')];
    await expectHeld(calls, [2, 3], opts(`case-${label}`, '/work/app'));
  });

  it('reads the word case in an argument as no case', async () => {
    const calls = [bash("f() { echo case x in a; cd clients; cat today.md; }"), bash('cd /data'), bash('f'), bash('cat today.md')];
    await expectHeld(calls, [2, 3], opts('case-argument', '/work/app'));
  });

  it.each([
    ['true | set -n'],
    ['echo | set -o noexec'],
    ['true |& set -n'],
    ['true | builtin set -n'],
    ['true | { set -n; }'],
    ['true | set -n; true'],
  ])('keeps the private state after a set -n in the last member of a pipeline, which lastpipe runs in the shell: %s', async (first) => {
    await expectHeld([bash(first), bash('cd /work/app'), bash('cat today.md')], [0, 2], opts(`lastpipe-${first}`, '/data/clients'));
  });

  it.each([
    ['a member that has another behind it', 'set -n | cat'],
    ['a pipeline in the background', 'true | set -n &'],
  ])('leaves the private state after a set -n that runs in a shell of its own: %s', async (label, first) => {
    await expectHeld([bash(first), bash('cd /work/app'), bash('cat today.md')], [0], opts(`pipe-apart-${label}`, '/data/clients'));
  });

  it.each([
    ['If', 'If ($false) {\n function Read-Private { 1 }\n}'],
    ['ForEach', 'FOREACH ($i in @()) {\n function Read-Private { 1 }\n}'],
    ['foreach', 'foreach ($i in @()) {\n function Read-Private { 1 }\n}'],
    ['While', 'While ($false) {\n function Read-Private { 1 }\n}'],
    ['Try', 'Try {\n function Read-Private { 1 }\n} catch { }'],
    ['try', 'try {\n function Read-Private { 1 }\n} catch { }'],
    ['Do', 'Do {\n function Read-Private { 1 }\n} While ($false)'],
    ['If with the brace on a line of its own', 'If ($false)\n{\n function Read-Private { 1 }\n}'],
    ['a script block run by the call operator', '& {\n function Read-Private { 1 }\n}'],
    ['ForEach-Object', '1 | ForEach-Object {\n function Read-Private { 1 }\n}'],
  ])('keeps the body of a function a block of PowerShell may not have redefined: %s', async (label, block) => {
    await expectHeld([ps('function Read-Private { Set-Location clients }'), ps(block), ps('Read-Private'), ps('Get-Content today.md')], [2, 3], opts(`block-${label}`));
  });

  it.each([
    ['IF on one line', 'IF ($false) { function Read-Private { 1 } }'],
    ['Switch', 'Switch (1) {\n 2 { function Read-Private { 1 } }\n}'],
    ['a script block that is dot-sourced', '. {\n function Read-Private { 1 }\n}'],
  ])('holds a call of PowerShell that defines a function inside a block, whatever its case: %s', async (label, block) => {
    await expectHeld([ps('function Read-Private { Set-Location clients }'), ps(block), ps('Read-Private'), ps('Get-Content today.md')], [1, 2, 3], opts(`block-held-${label}`));
  });

  // PowerShell has no word that ends a statement with a block (Bash has fi, done and esac), so what follows one in the call is read as conditional too.
  it.each([
    ['if'], ['If'], ['IF'], ['foreach'], ['ForEach'], ['while'], ['While'], ['switch'], ['Switch'], ['try'], ['Try'], ['for'], ['FOR'],
  ])('reads the keyword %s of a statement with a block in any case, so a definition after it may not have run', async (word) => {
    const head = word.toLowerCase() === 'switch' ? `${word} (1) { 2 { 1 } }` : word.toLowerCase() === 'try' ? `${word} { 1 } catch { }` : `${word} ($false) { 1 }`;
    await expectHeld([ps('function Read-Private { Set-Location clients }'), ps(`${head}; function Read-Private { 1 }`), ps('Read-Private'), ps('Get-Content today.md')], [2, 3], opts(`keyword-${word}`));
  });

  it('redefines the function when the definition stands behind no block', async () => {
    await expectHeld([ps('function Read-Private { Set-Location clients }'), ps('function Read-Private { 1 }'), ps('Read-Private'), ps('Get-Content today.md')], [], opts('block-none'));
  });

  it.each([
    ['If', "If ($false) {\n Set-Location /work/app\n}"],
    ['Try', "Try {\n Set-Location /work/app\n} finally { }"],
  ])('does not leave a private directory by a change inside a block of PowerShell that may not run: %s', async (label, block) => {
    await expectHeld([ps(block), ps('Get-Content today.md')], [0, 1], opts(`block-leave-${label}`, '/data/clients'));
  });

  it.each([
    ['a pattern with a star', 'f*'],
    ['a pattern with a question mark', 'f?'],
    ['a bracket expression', '[f]'],
    ['a bracket expression with a star', '[f]*'],
  ])('reads a call written as a pattern for the functions the shell knows: %s', async (label, word) => {
    const name = word === 'f?' || word === '[f]*' ? 'fx' : 'f';
    await expectHeld([bash(`${name}() { cd clients; cat key.txt; }`), bash(word), bash('cat today.md')], [1, 2], opts(`glob-${label}`));
  });

  it('does not read the test command as a pattern for a function', async () => {
    await expectHeld([bash('f() { cd clients; cat key.txt; }'), bash('[ -d /work/app ]'), bash('[[ -d /work/app ]]'), bash('cat today.md')], [], opts('glob-test'));
  });

  // An extended pattern of Bash (extglob) names a function the way a glob does, when a file of a name that matches exists: `!(g)` is every file but g,
  // so a call of it runs the function f. The tokenizer cut the parentheses off the word and looked up the letter inside them. Every operator is read
  // as the sum of the bodies the session knows, in every place a command may start, and so is a name a substitution builds or a pattern of zsh.
  it.each([
    ['a negated pattern', '!(g)', 'f'],
    ['a negated pattern that names the function', '!(f)', 'f'],
    ['an alternative', '@(f|g)', 'f'],
    ['one match', '@(f)', 'f'],
    ['one or more', '+(f)', 'f'],
    ['zero or one', '?(f)', 'f'],
    ['zero or more', '*(f)', 'f'],
    ['a pattern after a letter', 'f@(x|)', 'f'],
    ['a pattern after a letter, one or more', 'f+(x)', 'fx'],
    ['a pattern before a letter', '@(f)x', 'fx'],
    ['two negated patterns', '!(g)!(h)', 'f'],
    ['a nested pattern', '!(g|@(h|i))', 'f'],
    ['an argument behind the pattern', '!(g) arg', 'f'],
    ['a pattern that ends the command', '!(g);', 'f'],
    ['a pattern in a brace group', '{ !(g); }', 'f'],
    ['a pattern behind an assignment', 'x=1 !(g)', 'f'],
    ['a pattern behind time', 'time !(g)', 'f'],
    ['a pattern behind the negation', '! !(g)', 'f'],
    ['a name a backquoted substitution builds', '`echo f`', 'f'],
    ['a name a backquoted substitution builds, with an argument', '`echo f` arg', 'f'],
    ['the negation of zsh', '^g', 'f'],
    ['the exclusion of zsh', 'f~g', 'f'],
    ['the repetition of zsh', 'f#', 'f'],
  ])('reads a call written as an extended pattern for the functions the shell knows: %s', async (label, word, name) => {
    await expectHeld([bash(`${name}() { cd clients; cat key.txt; }`), bash(word), bash('cat today.md')], [1, 2], opts(`extglob-${label}`));
  });

  it('reads a builtin a pattern names as one that may run, so a change of directory by it is not told', async () => {
    for (const word of ['c[d]', 'c?', '@(cd)', '!(g)', '+(cd)']) {
      await expectHeld([bash('true'), bash(`${word} /data/clients`), bash('cat today.md')], [1, 2], opts(`extglob-builtin-${word}`, '/work/app'));
    }
  });

  it('holds the bodies of a name held against redefinition by a pattern', async () => {
    await expectHeld([bash('f() { cd clients; cat key.txt; }'), bash('readonly -f +(f)'), bash('f() { :; }'), bash('f'), bash('cat today.md')], [3, 4], opts('extglob-readonly'));
  });

  it('reads the shapes beside an extended pattern as they stood', async () => {
    const def = bash('f() { cd clients; cat key.txt; }');
    // The pattern stands in an argument, or behind command or builtin (no lookup of a function there): no body runs.
    await expectHeld([def, bash('echo !(g)'), bash('cat today.md')], [], opts('extglob-argument'));
    await expectHeld([def, bash('command !(g)'), bash('cat today.md')], [], opts('extglob-command'));
    await expectHeld([def, bash('a=(cd x)'), bash('a+=(y)'), bash('cat today.md')], [], opts('extglob-array'));
    await expectHeld([def, bash('echo `pwd`'), bash('cat today.md')], [], opts('extglob-backquote-argument'));
    // A name that stands as written is looked up as written, quotes and backslashes taken off, and a path is no name of a function or a builtin.
    for (const word of ['"f"', "'f'", '\\f', 'f""']) await expectHeld([def, bash(word), bash('cat today.md')], [1, 2], opts(`extglob-static-${word}`));
    await expectHeld([def, bash('./c* /data/clients'), bash('cat today.md')], [1], opts('extglob-path', '/work/app'));
    await expectHeld([def, bash('g'), bash('cat today.md')], [], opts('extglob-other-name'));
  });

  it.each([
    ['the call operator and a variable', '$cmd = "Read-Private"; & $cmd'],
    ['the call operator and a variable with an argument', '& $cmd -x'],
    ['the call operator and a string with a variable', '& "$cmd"'],
    ['the call operator and an expression', "& ('Read-' + 'Private')"],
    ['the call operator and a pattern', "& 'Read-Priv*'"],
    ['the call operator and a script block', '& { Read-Private }'],
    ['the dot and a variable', '. $cmd'],
    ['Invoke-Command', 'Invoke-Command -ScriptBlock { Read-Private }'],
    ['icm', 'icm { Read-Private }'],
    ['Invoke-Expression', 'Invoke-Expression "Read-Private"'],
    ['iex', "iex ('Read-' + 'Private')"],
  ])('reads a function PowerShell runs by %s for the functions the session knows', async (label, run) => {
    await expectHeld([readPrivate, ps(run), ps('Get-Content today.md')], [1, 2], opts(`invoke-${label}`));
  });

  it('runs no function when a variable stands alone, and none when no function is known', async () => {
    await expectHeld([readPrivate, ps('$cmd = "Read-Private"; $cmd'), ps('Get-Content today.md')], [], opts('invoke-bare'));
    await expectHeld([ps('function Pub { 1 }'), ps('& $cmd'), ps('Get-Content today.md')], [1, 2], opts('invoke-public', '/work/app'));
  });

  it.each([
    ['local', 'f() { local PWD=/data/clients; cd "$PWD"; }'],
    ['local with the variable in braces', 'f() { local PWD=/data/clients; cd "${PWD}/x"; }'],
    ['declare', 'f() { declare PWD=/data/clients; cd "$PWD"; }'],
    ['export', 'f() { export PWD=/data/clients; cd "$PWD"; }'],
    ['an assignment', 'f() { PWD=/data/clients; cd "$PWD"; }'],
    ['an assignment after a local without a value', 'f() { local PWD; PWD=/data/clients; cd "$PWD"; }'],
    ['read', 'f() { read PWD <<<"/data/clients"; cd "$PWD"; }'],
    ['printf -v', 'f() { printf -v PWD /data/clients; cd "$PWD"; }'],
    ['a loop variable', 'f() { for PWD in /data/clients; do cd "$PWD"; done; }'],
  ])('reads $PWD as a directory not told once a function binds it: %s', async (label, define) => {
    await expectHeld([bash(define), bash('f'), bash('cat today.md')], [0, 1, 2], opts(`pwd-${label}`, '/work/app'));
  });

  it.each([
    ['in the call', ['PWD=/data/clients; cd "$PWD"', 'cat today.md']],
    ['in an earlier call', ['PWD=/data/clients', 'cd "$PWD"', 'cat today.md']],
    ['in an earlier call, read in a word', ['PWD=/data/clients', 'cat "$PWD/today.md"']],
  ])('reads $PWD as the directory it was bound to: %s', async (label, commands) => {
    await expectHeld(commands.map((c) => bash(c)), commands.map((_, i) => i), opts(`pwd-bound-${label}`, '/work/app'));
  });

  it('reads $PWD as the directory of the shell when nothing binds it, and again after a change of directory', async () => {
    await expectHeld([bash('cd "$PWD"'), bash('cd "$PWD/src"'), bash('cat today.md')], [], opts('pwd-plain', '/work/app'));
    await expectHeld([bash('PWD=/data/clients'), bash('cd /work/app'), bash('cd "$PWD"'), bash('cat today.md')], [0], opts('pwd-reset', '/work/app'));
  });
});

describe('a change of directory whose target cannot be told statically', () => {
  const ps = (command) => call('PowerShell', { command });
  const opts = (id, start = '/data') => ({ start, agentId: `r17-${id.replace(/\W+/g, '-')}` });
  const read = bash('cat list.csv');
  const readPs = ps('Get-Content list.csv');

  // A target with a glob character, a variable, a substitution, ~user or the way back may lead into a listed directory: the shell is then in a directory
  // not known, taken as a listed one, so a later read is held. A pattern is not matched against the entries: any glob character holds.
  it.each([
    ['a pattern', 'cd cl*'],
    ['a pattern with a question mark', 'cd c?ients'],
    ['a pattern with a class', 'cd cl[a-z]ents'],
    ['a pattern that matches every name', 'cd *'],
    ['a pattern of the last segment of a path', 'cd ./cl*'],
    ['a pattern up the tree', 'cd ../data/cl*'],
    ['a brace', 'cd cl{i,x}ents'],
    ['an extended pattern', 'cd @(clients)'],
    ['a negated extended pattern', 'cd !(x)'],
    ['a variable', 'cd $x'],
    ['a variable in quotes', 'cd "$x"'],
    ['a variable in braces', 'cd ${x}'],
    ['a variable in the name', 'cd cl$x'],
    ['a variable at the end of a path', 'cd $HOME/../../data/$x'],
    ['a substitution', 'cd $(pwd)/x'],
    ['a backquoted substitution', 'cd `echo clients`'],
    ['the home directory of a user', 'cd ~root'],
    ['the way back, when the session has not changed the directory', 'cd -'],
    ['the way back in the form of a variable', 'cd $OLDPWD'],
    ['pushd with a pattern', 'pushd cl*'],
    ['pushd with a variable', 'pushd $x'],
    ['a pattern that is chained', 'true && cd cl*'],
    ['a pattern in a list', 'cd cl*; true'],
  ])('holds a read after a change into a target that cannot be told: %s', async (label, change) => {
    // A command of the same call runs in that directory too (the list, the substitution, a subshell the pattern is read as).
    const same = /;|\$\(|`|@\(/.test(change);
    await expectHeld([bash(change), read, bash('cat today.md')], same ? [0, 1, 2] : [1, 2], opts(label));
  });

  it('holds the read of the same call', async () => {
    await expectHeld([bash('cd cl* && cat list.csv'), bash('cat today.md')], [0, 1], opts('same-call'));
    await expectHeld([bash('cd $x; cat list.csv'), bash('cat today.md')], [0, 1], opts('same-call-variable'));
  });

  it('holds a read after a call of a function that changes into such a target', async () => {
    await expectHeld([bash('f() { cd cl*; }'), bash('f'), read], [1, 2], opts('function'));
  });

  it.each([
    ['a pattern', 'Set-Location cl*'],
    ['a pattern with its parameter', 'Set-Location -Path cl*'],
    ['a pattern with a question mark', 'Set-Location c?ients'],
    ['a pattern, written cd', 'cd cl*'],
    ['a pattern, written sl', 'sl cl*'],
    ['a variable', 'Set-Location $x'],
    ['a variable in a string', 'Set-Location "$env:HERE\\clients"'],
    ['a variable behind a path parameter', 'Set-Location -LiteralPath $x'],
    ['a subexpression', 'Set-Location $(Get-Location)'],
    ['the way back', 'Set-Location -'],
    ['push with a pattern', 'Push-Location cl*'],
    ['push with a variable', 'Push-Location $x'],
  ])('holds a read after a PowerShell change into a target that cannot be told: %s', async (label, change) => {
    await expectHeld([ps(change), readPs, ps('Get-Content today.md')], change.includes('$(') ? [0, 1, 2] : [1, 2], opts(`ps-${label}`));
  });

  it.each([
    ['the way back after a change that is known', 'cd /work/app; cd -', '/data'],
    ['a change in a subshell', '(cd cl*)', '/data'],
    ['a name beside CDPATH', 'echo $CDPATH', '/data'],
  ])('holds nothing for %s', async (label, change, start) => {
    await expectHeld([bash(change), read, bash('cat today.md')], [], opts(`none-${label}`, start));
  });

  it.each([
    ['a thread case, a class in a class', 'cd c[[:alpha:]]*'],
    ['a negated class', 'cd c[!x]*'],
    ['a range', 'cd c[a-z]*'],
    ['a brace list', 'cd {clients,x}'],
    ['an extended pattern', 'cd @(clients)'],
    ['an optional extended pattern', 'cd ?(clients)'],
    ['a repeated extended pattern', 'cd +(clients)'],
    ['a starred extended pattern', 'cd *(clients)'],
    ['a question mark', 'cd cl?ents'],
    ['a star after a literal start', 'cd src*'],
    ['a pattern that no listed entry could match', 'cd zz*'],
    ['a pattern of another path', 'cd /work/ap*'],
    ['a pattern up the tree', 'cd ../ap*'],
    ['pushd with a class', 'pushd c[[:alpha:]]*'],
  ])('holds a read after a change into a target with a glob character from any directory: %s', async (label, change) => {
    // The call itself is held from a directory with a listed one below it when its text holds a parenthesis (the shell may read it as a subshell that runs there).
    const own = /\(/.test(change);
    for (const start of ['/data', '/work/app', '/tmp']) await expectHeld([bash(change), read, bash('cat today.md')], own && start === '/data' ? [0, 1, 2] : [1, 2], opts(`glob-${label}-${start}`, start));
    await expectHeld([bash('cd c[[:alpha:]]*; cat today.md')], [0], opts('glob-same-call'));
    await expectHeld([bash(change), bash('cd /work/app'), bash('cat today.md')], own ? [0] : [], opts(`glob-leave-${label}`));
  });

  it.each([
    ['a class', 'Set-Location c[a-z]ients'],
    ['a star', 'Set-Location cl*'],
    ['a star of a path of another place', 'Set-Location zz*'],
    ['a question mark, written chdir', 'chdir c?ients'],
    ['a star, written sl', 'sl cl*'],
  ])('holds a read after a PowerShell change into a target with a glob character: %s', async (label, change) => {
    for (const start of ['/data', '/work/app']) await expectHeld([ps(change), readPs, ps('Get-Content today.md')], [1, 2], opts(`ps-glob-${label}-${start}`, start));
  });

  it('keeps a plain name read as it was beside a target with a glob character', async () => {
    await expectHeld([bash('cd clients'), read, bash('cat today.md')], [0, 1, 2], opts('glob-neighbor-private'));
    await expectHeld([bash('cd ./src'), read, bash('cat today.md')], [], opts('glob-neighbor-public'));
    await expectHeld([ps('Set-Location clients'), readPs], [0, 1], opts('glob-neighbor-ps-private'));
  });

  // A target is known only as a literal path. A variable the walk does not know can hold separators and `..`, so the part of the target before it does not
  // bound where it leads (`cd /tmp/$x` with `x=../data/clients`): any target that is not literal holds, whatever its fixed part says.
  it.each([
    ['a variable after a fixed prefix', 'cd /tmp/$x'],
    ['a braced variable after a prefix', 'cd /tmp/${x}'],
    ['a quoted variable after a prefix', 'cd "/tmp/$x"'],
    ['a substitution after a prefix', 'cd /tmp/$(cat f)'],
    ['a backquote after a prefix', 'cd /tmp/`cat f`'],
    ['the home directory of a user, below it', 'cd ~bob/x'],
    ['a variable of the home directory with ..', 'cd $HOME/../data/clients'],
    ['a variable after a relative prefix', 'cd src/$x'],
    ['a backslash', 'cd src\\app'],
    ['pushd with a variable after a prefix', 'pushd /tmp/$x'],
  ])('holds a read after a change into a target that is no literal path from any directory: %s', async (label, change) => {
    // The call itself is held only when it names a listed path (`$HOME/../data/clients`).
    const named = /data\/clients/.test(change);
    for (const start of ['/data', '/work/app', '/tmp']) await expectHeld([bash(change), read, bash('cat today.md')], named ? [0, 1, 2] : [1, 2], opts(`literal-${label}-${start}`, start));
    await expectHeld([bash(change), bash('cd /work/app'), bash('cat today.md')], named ? [0] : [], opts(`literal-leave-${label}`));
  });

  it.each([
    ['a variable of the environment', 'Set-Location $env:X'],
    ['a variable in a string after a prefix', 'Set-Location "C:\\tmp\\$x"'],
    ['a variable after a prefix', 'Set-Location C:\\tmp\\$x'],
    ['push with a variable after a prefix', 'Push-Location /tmp/$x'],
  ])('holds a read after a PowerShell change into a target that is no literal path: %s', async (label, change) => {
    for (const start of ['/data', '/work/app']) await expectHeld([ps(change), readPs, ps('Get-Content today.md')], [1, 2], opts(`ps-literal-${label}-${start}`, start));
  });

  it('keeps a literal path read as it was beside a target that is no literal path', async () => {
    await expectHeld([bash('cd clients'), read, bash('cat today.md')], [0, 1, 2], opts('literal-neighbor-private'));
    await expectHeld([bash('cd ./src'), read, bash('cat today.md')], [], opts('literal-neighbor-dot'));
    await expectHeld([bash('cd "/work/app"'), read, bash('cat today.md')], [], opts('literal-neighbor-quoted'));
    await expectHeld([bash('cd ~'), read, bash('cat today.md')], [], opts('literal-neighbor-home', '/work/app'));
    await expectHeld([bash('cd ~/src'), read], [], opts('literal-neighbor-home-below', '/work/app'));
    await expectHeld([ps('Set-Location "C:\\work\\app"'), readPs], [], opts('literal-neighbor-ps', '/work/app'));
  });

  // A target that starts with a variable or a substitution may be the absolute path of a listed directory, so it leads into one from any directory
  // (even one with no listed entry below it), unless the walk knows the value of the variable.
  it.each([
    ['a variable', 'cd $x'],
    ['a variable in quotes', 'cd "$x"'],
    ['a variable in braces', 'cd ${x}'],
    ['a variable with a path after it', 'cd "$x/sub"'],
    ['a variable with a default', 'cd "${x:-.}"'],
    ['pushd with a variable', 'pushd "$x"'],
    ['a variable of another name', 'cd "$SOMEWHERE"'],
    ['the home directory of a user', 'cd ~root'],
  ])('holds a read after a change into a variable from a directory with no listed entry below it: %s', async (label, change) => {
    for (const start of ['/work/app', '/tmp']) await expectHeld([bash(change), read, bash('cat today.md')], [1, 2], opts(`far-${label}-${start}`, start));
  });

  it('holds a read after a change into a substitution from a directory with no listed entry below it', async () => {
    await expectHeld([bash('cd "$(git rev-parse --show-toplevel)"'), read], [1], opts('far-substitution', '/work/app'));
    await expectHeld([bash('cd `pwd`'), read], [1], opts('far-backquote', '/work/app'));
  });

  it('holds a read after a PowerShell change into a variable from a directory with no listed entry below it', async () => {
    await expectHeld([ps('Set-Location $x'), readPs], [1], opts('far-ps', '/work/app'));
    await expectHeld([ps('Set-Location "$env:HERE\\app"'), readPs], [1], opts('far-ps-env', '/work/app'));
    await expectHeld([ps('Push-Location $x'), readPs], [1], opts('far-ps-push', '/work/app'));
  });

  it('reads a variable set by an earlier call to the path of a listed directory', async () => {
    await expectHeld([bash('D=/data/clients'), bash('cd "$D"'), read], [0, 1, 2], opts('far-set-earlier', '/work/app'));
    await expectHeld([bash('export D=/data/clients'), bash('cd $D/sub'), read], [0, 1, 2], opts('far-set-export', '/work/app'));
    await expectHeld([bash('D=/data/clients; cd "$D"'), read], [0, 1], opts('far-set-same', '/work/app'));
  });

  it('reads a variable bound in the same call to a listed path as that private directory, not as one unknown', async () => {
    const same = 'target=/data/clients; cd "$target"; cat key.txt; cd /work/app';
    const run = await expectHeld([bash(same), bash('cat key.txt')], [0], opts('thread-same-call', '/work/app'));
    expect(run.record).toMatchObject({ result: 'jev' });
    // Without the final change the shell stays in the directory: a read in a later call is held.
    await expectHeld([bash('target=/data/clients; cd "$target"; cat key.txt'), bash('cat key.txt')], [0, 1], opts('thread-stays', '/work/app'));
    await expectHeld([bash('target=/data/clients'), bash('cd "$target"'), bash('cat key.txt'), bash('cd /work/app'), bash('cat key.txt')], [0, 1, 2], opts('thread-calls', '/work/app'));
  });

  it('reads a read by a variable that holds a listed path', async () => {
    await expectHeld([bash('D=/data/clients'), bash('echo hi'), bash('cat "$D/list.csv"'), bash('cat ${D}/list.csv')], [0, 2, 3], opts('read-by-variable', '/work/app'));
  });

  it('reads a variable whose value the walk knows as the path it is', async () => {
    await expectHeld([bash('D=/work/app/src'), bash('cd "$D"'), read], [], opts('known-earlier', '/data'));
    await expectHeld([bash('export D=/work/app'), bash('cd ${D}/src'), read], [], opts('known-export', '/data'));
    await expectHeld([bash('D=/work/app; cd $D; cat list.csv')], [], opts('known-same', '/data'));
    await expectHeld([bash('D=src'), bash('cd "$D"'), read], [], opts('known-relative', '/work/app'));
    await expectHeld([bash('D=clients'), bash('cd "$D"'), read], [1, 2], opts('known-relative-entry', '/data'));
  });

  it('forgets the value of a variable a command binds again or code the walk does not read may', async () => {
    const forget = [
      ['an assignment from a substitution', 'D=$(cat target)'],
      ['an assignment that appends', 'D+=x'],
      ['an assignment of an expansion', 'D="$E"'],
      ['read', 'read D'],
      ['unset', 'unset D'],
      ['a loop variable', 'for D in a b; do true; done'],
      ['printf -v', 'printf -v D %s x'],
      ['an assignment after &&', 'true && D=/data/clients'],
      ['an assignment in a subshell', '(D=/data/clients)'],
      ['eval', 'eval "D=/data/clients"'],
      ['a source', 'source ./env.sh'],
    ];
    for (const [label, command] of forget) {
      const calls = [bash('D=/work/app'), bash(command), bash('cd "$D"'), read];
      const run = await compact(calls, opts(`forget-${label}`, '/work/app'));
      expect(run.body, label).not.toContain(mark(3));
    }
  });

  it('does not take a value assigned where it may not stand as the value of the shell', async () => {
    for (const [label, assign] of [['a subshell', '(E=/work/app/x)'], ['a subshell after another command', '(true; E=/work/app/x)'], ['a list after &&', 'true && E=/work/app/x'], ['a conditional', 'if x; then E=/work/app/x; fi'], ['a background list', 'E=/work/app/x &']]) {
      const run = await compact([bash(assign), bash('cd "$E"'), read], opts(`unsure-${label}`, '/work/app'));
      expect(run.body, label).not.toContain(mark(2));
    }
  });

  it('reads the assignment a function makes when it is called', async () => {
    const calls = [bash('D=/work/app'), bash('f() { D=/data/clients; }'), bash('f'), bash('cd "$D"'), read];
    const run = await compact(calls, opts('far-function', '/work/app'));
    expect(run.body).not.toContain(mark(4));
  });

  it('reads a pattern that matches an entry of the home directory', async () => {
    await expectHeld([bash('cd v*'), read], [1], opts('home', '/home/u'));
    await expectHeld([bash('cd ~/v*'), read], [1], opts('home-tilde', '/work/app'));
    await expectHeld([bash('cd $HOME/va*'), read], [1], opts('home-variable', '/work/app'));
  });

  it('leaves the state of an unknown directory by a plain change to a literal path', async () => {
    await expectHeld([bash('cd cl*'), bash('cd /work/app'), read], [], opts('leave'));
    await expectHeld([bash('cd $x'), bash('cd /work/app'), read], [], opts('leave-variable'));
    await expectHeld([bash('cd cl*'), bash('cd ..'), read], [2], opts('stay-relative'));
    await expectHeld([bash('cd cl*'), bash('cd $y'), bash('cd /work/app'), read], [], opts('leave-two'));
  });

  // CDPATH makes a name that is no path a name searched in the directories it lists: `cd reports` may lead into a listed directory from anywhere.
  it.each([
    ['set by an earlier call', ['export CDPATH=/data/clients', 'cd reports', 'cat a.csv']],
    ['set without an export', ['CDPATH=/data/clients', 'cd reports', 'cat a.csv']],
    ['set for the command', ['CDPATH=/data/clients cd reports', 'cat a.csv']],
    ['set in the same call', ['export CDPATH=/data/clients; cd reports; cat a.csv']],
    ['set with an append', ['CDPATH+=:/data/clients', 'cd reports', 'cat a.csv']],
    ['set in the form of declare', ['declare -x CDPATH=/data/clients', 'cd app', 'cat a.csv']],
  ])('reads a name that CDPATH may resolve into a listed directory: %s', async (label, commands) => {
    // The call that sets CDPATH to a listed directory names it, and the read after the change is held.
    const held = commands.map((_, i) => i).filter((i) => commands[i].includes('cat') || commands[i].includes('/data/clients'));
    await expectHeld(commands.map((c) => bash(c)), held, opts(`cdpath-${label}`, '/work/app'));
  });

  it('reads a name that CDPATH does not search as the path it is', async () => {
    for (const change of ['cd ./reports', 'cd ../reports', 'cd /work/app/reports', 'cd .']) {
      await expectHeld([bash('export CDPATH=/data/clients'), bash(change), bash('cat a.csv')], [0], opts(`cdpath-path-${change}`, '/work/app'));
    }
    await expectHeld([bash('cd reports'), bash('cat a.csv')], [], opts('cdpath-unset', '/work/app'));
    await expectHeld([bash('echo $CDPATH'), bash('cd reports'), bash('cat a.csv')], [], opts('cdpath-read', '/work/app'));
  });

  it('leaves the state a name of CDPATH made by a literal path, and makes it after one', async () => {
    await expectHeld([bash('export CDPATH=/data/clients'), bash('cd reports'), bash('cd /work/app'), bash('cat a.csv')], [0], opts('cdpath-leave', '/work/app'));
    await expectHeld([bash('export CDPATH=/data/clients'), bash('cd /work/app'), bash('cd reports'), bash('cat a.csv')], [0, 3], opts('cdpath-after', '/work/app'));
  });
});

describe('a target of a change of directory that a variable of the shell holds', () => {
  const ps = (command) => call('PowerShell', { command });
  const opts = (id, start = '/work/app') => ({ start, agentId: `r18-${id.replace(/\W+/g, '-')}` });
  const read = bash('cat today.md');

  // $_ is the last argument of the command before: no change by it can be told, in a function or a list.
  it.each([
    ['in a function', ['f() { cd "$_"; }', 'f', 'cat today.md'], [1, 2]],
    ['in a function, unquoted', ['f() { cd $_; }', 'f', 'cat today.md'], [1, 2]],
    ['in braces', ['f() { cd "${_}"; }', 'f', 'cat today.md'], [1, 2]],
    ['behind a command that names the path', ['f() { printf x /data/clients >/dev/null; cd "$_"; }', 'f', 'cat today.md'], [0, 1, 2]],
    ['with a path after it', ['f() { cd "$_/x"; }', 'f', 'cat today.md'], [1, 2]],
    ['in the call', ['mkdir -p x && cd $_', 'cat today.md'], [0, 1]],
  ])('reads $_ as a directory not told: %s', async (label, commands, held) => {
    await expectHeld(commands.map((c) => bash(c)), held, opts(`under-${label}`));
  });

  it('reads $_ as a name when it only reads, and a variable of another name as a variable not known', async () => {
    await expectHeld([bash('echo $_'), bash('ls $_'), read], [], opts('under-read'));
    await expectHeld([bash('cd $_x'), read], [1], opts('under-other-name'));
    await expectHeld([bash('f() { cd "${_x}"; }'), bash('f'), read], [1, 2], opts('under-other-braces'));
  });

  it.each([
    ['in a block', 'Get-ChildItem | ForEach-Object { Set-Location $_ }'],
    ['of the pipeline item', 'Get-ChildItem | ForEach-Object { Set-Location $PSItem }'],
    ['in a function', 'function Go { Set-Location $_ }; Go'],
  ])('reads $_ of PowerShell as a directory not told: %s', async (label, command) => {
    await expectHeld([ps(command), ps('Get-Content today.md')], [0, 1], opts(`ps-under-${label}`));
  });

  // A binding of OLDPWD (a local one in a function included) is what $OLDPWD, ~- and cd - read.
  it.each([
    ['local, then $OLDPWD', 'f() { local OLDPWD=/data/clients; cd "$OLDPWD"; }'],
    ['local, then cd -', 'f() { local OLDPWD=/data/clients; cd -; }'],
    ['local, then ~-', 'f() { local OLDPWD=/data/clients; cd ~-; }'],
    ['local, then a path behind ~-', 'f() { local OLDPWD=/data/clients; cd ~-/x; }'],
    ['declare', 'f() { declare OLDPWD=/data/clients; cd "$OLDPWD"; }'],
    ['export', 'f() { export OLDPWD=/data/clients; cd "${OLDPWD}"; }'],
    ['an assignment', 'f() { OLDPWD=/data/clients; cd -; }'],
    ['read', 'f() { read OLDPWD <<<"/data/clients"; cd "$OLDPWD"; }'],
  ])('reads OLDPWD as the directory it was bound to: %s', async (label, define) => {
    await expectHeld([bash(define), bash('f'), read], [0, 1, 2], opts(`oldpwd-${label}`));
  });

  it('reads a bound OLDPWD in another call, and in a word', async () => {
    await expectHeld([bash('OLDPWD=/data/clients'), bash('cd -'), read], [0, 2], opts('oldpwd-call'));
    await expectHeld([bash('OLDPWD=/data/clients'), bash('cat $OLDPWD/list.csv')], [0, 1], opts('oldpwd-word'));
    await expectHeld([bash('f() { local OLDPWD=$X; cd "$OLDPWD"; }'), bash('f'), read], [1, 2], opts('oldpwd-unnamed', '/data'));
    await expectHeld([bash('f() { local OLDPWD=$X; cd "$OLDPWD"; }'), bash('f'), read], [1, 2], opts('oldpwd-unnamed-public'));
  });

  it('reads OLDPWD as the shell sets it once a change ran, and when nothing binds it', async () => {
    await expectHeld([bash('OLDPWD=/data/clients'), bash('cd /work/app'), bash('cd /work'), bash('cd -'), read], [0], opts('oldpwd-reset'));
    await expectHeld([bash('cd /work'), bash('cd -'), read], [], opts('oldpwd-plain'));
  });

  // HOME bound apart from the one the module knows.
  it.each([
    ['cd with no target', 'f() { local HOME=/data/clients; cd; }'],
    ['cd ~', 'f() { local HOME=/data/clients; cd ~; }'],
    ['cd $HOME', 'f() { local HOME=/data/clients; cd "$HOME"; }'],
    ['cd ${HOME}', 'f() { local HOME=/data/clients; cd "${HOME}"; }'],
    ['an assignment', 'f() { HOME=/data/clients; cd; }'],
    ['an env prefix', 'f() { HOME=/data/clients cd; }'],
  ])('reads HOME as the directory it was bound to: %s', async (label, define) => {
    await expectHeld([bash(define), bash('f'), read], [0, 1, 2], opts(`home-${label}`));
  });

  it('reads HOME bound to a part of a listed path as any listed directory, and as the home directory of the shell when nothing binds it', async () => {
    await expectHeld([bash('f() { local HOME=/data; cd ~/clients; }'), bash('f'), read], [1, 2], opts('home-part'));
    await expectHeld([bash('cd'), read], [], opts('home-plain', '/work/app'));
    await expectHeld([bash('cd ~'), bash('cd /work/app'), read], [], opts('home-left', '/work/app'));
  });

  // The stack of pushd by its index, and the name of a variable that cdablevars of zsh reads.
  it.each([
    ['~1', 'cd ~1'],
    ['~+1', 'cd ~+1'],
    ['~-1', 'cd ~-1'],
    ['an element of DIRSTACK', 'cd "${DIRSTACK[1]}"'],
  ])('reads a place of the stack of pushd as a listed directory when the stack holds one: %s', async (label, change) => {
    await expectHeld([bash('pushd /data/clients'), bash('pushd /work/app'), bash('cd /work/app'), bash(change), read], [0, 4], opts(`stack-${label}`));
  });

  it('reads a name as a variable when cdablevars is on', async () => {
    await expectHeld([bash('setopt cdablevars'), bash('cd proj'), read], [2], opts('cdablevars'));
    await expectHeld([bash('setopt cdable_vars'), bash('cd proj'), read], [2], opts('cdable_vars'));
    await expectHeld([bash('cd proj'), read], [], opts('cdablevars-off'));
  });

  it('reads the PowerShell forms of the change that need no binding as they were', async () => {
    await expectHeld([ps('Set-Location $PWD'), ps('Get-Content today.md')], [], opts('ps-pwd', '/work/app'));
    await expectHeld([ps('Set-Location /work/app'), ps('Set-Location -'), ps('Get-Content today.md')], [], opts('ps-back-known', '/data'));
    await expectHeld([ps('Push-Location /work/app'), ps('Pop-Location'), ps('Get-Content today.md')], [], opts('ps-pop-known', '/data'));
  });
});


// The probes of the review of the fourteenth round: the unread tail of a body the cap cuts out stays out of the walk of the shell it
// stands in (a definition in it replaces no function the walk tracks), and the operations on the stack of directories that Bash and
// PowerShell document as stack-only (-n with an index, dirs -c, a named stack) leave the directory of the shell as it is.
describe('probes of the review of the fourteenth round', () => {
  const ps = (command) => ({ tool: 'PowerShell', input: { command } });
  const past = Array.from({ length: 260 }, () => ':').join('; ');
  const read = bash('cat list.csv');
  const g = bash('g() { cat /data/clients/today.md; }');

  it('keeps the function the walk tracks when the unread tail of a body redefines the name', async () => {
    await expectHeld([g, bash(`f() { :; g() { :; }; ${past}; }`), bash('g'), read], [0, 1, 2, 3], { start: '/work/app', agentId: 'r14-tail-before-cap' });
    await expectHeld([g, bash(`f() { ${past}; g() { :; }; }`), bash('g'), read], [0, 1, 2, 3], { start: '/work/app', agentId: 'r14-tail-past-cap' });
    await expectHeld([g, bash(`function f { ${past}; function g { :; }; }`), bash('g'), read], [0, 1, 2, 3], { start: '/work/app', agentId: 'r14-tail-keyword' });
  });

  it('holds a later use of a name the unread tail of a body may define', async () => {
    await expectHeld([bash('g() { :; }'), bash(`f() { ${past}; g() { cat /data/clients/today.md; }; }`), bash('f'), bash('g'), read], [1, 2, 3, 4], { start: '/work/app', agentId: 'r14-tail-defines' });
  });

  it('reads the directory the unread tail of a body may change as one not told, also where the shell stands in a public one', async () => {
    await expectHeld([bash('cd /work/app'), bash(`f() { ${past}; cd /work/app/src; }`), read], [1, 2], { start: '/data', agentId: 'r14-tail-public' });
  });

  it.each([
    ['pushd -n +1', 'pushd -n +1'],
    ['pushd -n -0', 'pushd -n -0'],
    ['popd -n +1', 'popd -n +1'],
    ['popd -n -0', 'popd -n -0'],
  ])('keeps the directory of the shell for %s', async (label, command) => {
    await expectHeld([bash('pushd /tmp'), bash('pushd /data/app'), bash(command), bash('cd ../clients'), bash('cat today.md')], [3, 4], { start: '/data/app', agentId: `r14-${label}` });
    await expectHeld([bash('pushd -n /tmp'), bash('pushd -n /usr'), bash(command), bash('cd ../clients'), bash('cat today.md')], [3, 4], { start: '/data/app', agentId: `r14-flat-${label}` });
  });

  it('reads dirs -c as the stack it empties: the popd after it finds no entry and leaves the shell where it is', async () => {
    await expectHeld([bash('pushd /data'), bash('dirs -c'), bash('popd'), bash('cd clients'), bash('cat today.md')], [3, 4], { start: '/work/app', agentId: 'r14-dirs-c' });
    await expectHeld([bash('pushd /data'), bash('dirs -v'), bash('popd'), bash('cat list.csv')], [], { start: '/work/app', agentId: 'r14-dirs-v' });
  });

  it('reads the directory after a PowerShell stack that is named as one the walk cannot tell', async () => {
    await expectHeld([ps('Push-Location /data'), ps('Set-Location -StackName other'), ps('Pop-Location'), ps('Set-Location clients'), ps('Get-Content today.md')], [4], { start: '/work/app', agentId: 'r14-ps-stackname' });
    await expectHeld([ps('Push-Location /data'), ps('Pop-Location -StackName other'), ps('Set-Location clients'), ps('Get-Content today.md')], [3], { start: '/work/app', agentId: 'r14-ps-pop-stackname' });
  });

  it('reads a stack the walk cannot follow as entries it cannot tell, also when none of them is listed', async () => {
    await expectHeld([bash('pushd /tmp'), bash('pushd /data'), bash('pushd +$n'), bash('cd /work/app'), bash('popd'), bash('cd clients'), bash('cat today.md')], [6], { start: '/work/app', agentId: 'r14-turned-stack' });
  });

  it('reads the directory a push to a stack by its name leaves the shell in as one it cannot tell', async () => {
    await expectHeld([ps('Push-Location /data -StackName other'), ps('Set-Location clients'), ps('Get-Content today.md')], [2], { start: '/work/app', agentId: 'r14-ps-push-stackname' });
  });

  it('takes no binding of the unread tail of a body for the value a variable keeps, and holds the calls after it', async () => {
    await expectHeld([bash('D=/data/clients'), bash(`f() { ${past}; D=/work/app; }`), bash('cd "$D"'), bash('cat today.md')], [0, 1, 3], { start: '/work/app', agentId: 'r14-tail-binding' });
  });
});

// The probes of the review of the fourteenth round: the commands behind a body the cap cuts out run in the shell and are none the walk
// reads, so the call that holds the definition is held and leaves the shell in a directory not told, and a name the unread text defines
// stands for it; a stack the walk cannot follow (an index, an option, a binding of the array DIRSTACK by any command) is no stack it keeps.
describe('probes of the review of the fifteenth round', () => {
  const ps = (command) => ({ tool: 'PowerShell', input: { command } });
  const past = Array.from({ length: 260 }, () => ':').join('; ');
  const read = bash('cat list.csv');
  const start = (id) => ({ start: '/work/app', agentId: `r15-${id.replace(/\W+/g, '-')}` });

  it('holds the call that defines a body past the bound together with the commands behind its closing brace', async () => {
    await expectHeld([bash(`f() { ${past}; }; cd /data; cat clients/today.md`)], [0], start('tail-behind'));
    await expectHeld([bash(`f() { ${past}; }; cd /data/clients && cat today.md`)], [0], start('tail-behind-private'));
    await expectHeld([bash(`function f { ${past}; }; cd /data; cat clients/today.md`)], [0], start('tail-behind-keyword'));
    await expectHeld([bash(`f() ( ${past}; ); cd /data; cat clients/today.md`)], [0], start('tail-behind-group'));
    await expectHeld([ps(`function F { ${past}; }; Set-Location /data; Get-Content clients/today.md`)], [0], start('tail-behind-ps'));
  });

  it('leaves the shell in a directory not told after a body past the bound, until a plain change leaves it', async () => {
    await expectHeld([bash(`f() { ${past}; }; cd /data`), bash('cat clients/today.md'), bash('cd /work/app'), read], [0, 1], start('tail-state'));
  });

  it('reads a name the unread tail defines as a body that may run anywhere', async () => {
    await expectHeld([bash(`f() { ${past}; }; g() { cd /data; cat clients/today.md; cd /work/app; }`), bash('g')], [0, 1], start('tail-unknown-name'));
    await expectHeld([bash(`f() { ${past}; }; g() { cd /data; cat clients/today.md; cd /work/app; }`), bash('cd /work/app'), bash('g'), read], [0, 2, 3], start('tail-unknown-name-later'));
    await expectHeld([bash(`f() { g() { ${past}; }; cd /data; cat clients/today.md; }`), bash('f')], [0, 1], start('tail-nested'));
    await expectHeld([bash(`f() { g() { ${past}; }; cd /data; cat clients/today.md; }`), bash('cd /work/app'), bash('f'), read], [0, 2, 3], start('tail-nested-later'));
  });

  it('holds a call of a body past the bound whatever directory it runs from', async () => {
    await expectHeld([bash(`f() { ${past}; cd /data; cat clients/today.md; }`), bash('cd /work/app'), bash('f'), read], [0, 2, 3], start('tail-call'));
  });

  it('reads the body of 255 commands as bounded and the body of 256 as past the bound', async () => {
    const body = (n) => Array.from({ length: n }, () => ':').join('; ');
    await expectHeld([bash(`f() { ${body(255)}; }; cd /work/app/src; cat list.csv`)], [], start('bound-255'));
    await expectHeld([bash(`f() { ${body(256)}; }; cd /work/app/src; cat list.csv`)], [0], start('bound-256'));
    await expectHeld([bash(`f() { ${body(255)}; }`)], [], start('bound-255-alone'));
    await expectHeld([bash(`f() { ${body(256)}; }`)], [0], start('bound-256-alone'));
  });

  it('reads a definition with its body inside the bound as before, and a body that is never closed', async () => {
    await expectHeld([bash('f() { :; }; cd /work/app/src; cat list.csv')], [], start('body-inside'));
    await expectHeld([bash(`f() { ${past}`), bash('cd /work/app'), read], [0], start('body-unclosed'));
  });

  // The order in which Bash reads the words of pushd and popd (builtins/pushd.def of Bash 5.2.37): they are read one after the other up to
  // the first word that is neither -n, a number nor --, and a -n anywhere among them keeps the directory, so `pushd +1 -n` turns the
  // stack and stays where the shell is, while `pushd +1` goes to the directory the turn brings to the top.
  it('keeps the directory of the shell when -n stands behind the index, as Bash reads the words', async () => {
    await expectHeld([bash('pushd /data'), bash('pushd +1 -n'), bash('cat clients/today.md')], [2], start('n-behind-index'));
    await expectHeld([bash('pushd /data'), bash('pushd -n +1'), bash('cat clients/today.md')], [2], start('n-before-index'));
    await expectHeld([bash('pushd /data'), bash('pushd +1 -n; cat clients/today.md')], [1], start('n-same-call'));
    await expectHeld([bash('pushd -n /tmp'), bash('pushd /data'), bash('popd +0 -n'), bash('cat clients/today.md')], [3], start('n-popd-behind-index'));
  });

  it('reads the word behind -- as a directory, the way Bash does', async () => {
    await expectHeld([bash('pushd /data'), bash('pushd -- -n'), bash('cd /work/app'), read], [], start('dashes-dir'));
  });

  it.each([
    ['read -a', 'read -a DIRSTACK <<< "/tmp $D"'],
    ['mapfile', 'mapfile -t DIRSTACK <<< "$D"'],
    ['readarray', 'readarray -t DIRSTACK <<< "$D"'],
    ['declare', 'declare -a DIRSTACK=(/tmp $D)'],
    ['an element', 'DIRSTACK[1]=$D'],
    ['printf -v', 'printf -v "DIRSTACK[1]" %s $D'],
    ['a name kept in a variable', 'n=DIRSTACK; read -a "$n" <<< "/tmp $D"'],
    ['a name an expansion gives', 'read -a "$n" <<< "/tmp $D"'],
    ['read of the first element', 'read DIRSTACK <<< "$D"'],
    ['a loop variable', 'for DIRSTACK in $D; do :; done'],
    ['getopts', 'getopts x DIRSTACK'],
    ['typeset', 'typeset -a DIRSTACK'],
    ['a name reference', 'declare -n r=DIRSTACK; read -a r <<< "/tmp $D"'],
    ['unset of a name an expansion gives', 'unset "$n"'],
  ])('reads a stack the array DIRSTACK was bound over as one the walk cannot tell: %s', async (label, binding) => {
    await expectHeld([bash(`D=/data/cl; D+=ients; pushd /tmp; ${binding}; popd; cat today.md; cd /work/app`)], [0], start(`dirstack-${label}`));
  });

  it('keeps the stack when a command binds some other array', async () => {
    await expectHeld([bash('D=/data/cl; D+=ients; pushd /tmp; read -a ENTRIES <<< "/tmp $D"; popd; cat list.csv')], [], start('dirstack-other'));
    await expectHeld([bash('D=/data/cl; D+=ients; pushd /tmp; mapfile -t ENTRIES <<< "$D"; popd; cat list.csv')], [], start('dirstack-other-mapfile'));
    await expectHeld([bash('D=/data/cl; D+=ients; pushd /tmp; printf "%s\\n" "$D"; read -r line <<< "$D"; declare x="$D"; local y=$D; popd; cat list.csv')], [], start('dirstack-other-expansions'));
  });

  it('reads Push-Location with a named stack and no target as a command that changes nothing', async () => {
    await expectHeld([ps('Push-Location -StackName other'), ps('Get-Content today.md')], [], start('ps-push-named-here'));
    await expectHeld([ps('Set-Location /data/clients'), ps('Push-Location -StackName other'), ps('Get-Content today.md')], [0, 1, 2], start('ps-push-named-private'));
  });
});

// The probes of the review of the fifteenth round: a definition the unread tail of a body holds is read from the same words the walk of a
// closed body reads (the ones behind the brace of the header, in every form of the header), and a name an array binding spells by an option glued
// to it, a backslash, a name reference or the text of eval and source is DIRSTACK as well; a target a pipe brings is no target the walk reads, and
// the value of an option of a binding command is no name it binds.
describe('probes of the review of the sixteenth round', () => {
  const ps = (command) => ({ tool: 'PowerShell', input: { command } });
  const past = Array.from({ length: 260 }, () => ':').join('; ');
  const read = bash('cat list.csv');
  const start = (id) => ({ start: '/work/app', agentId: `r16-${id.replace(/\W+/g, '-')}` });
  const g = 'g() { cd /data; cat clients/today.md; cd /work/app; }';
  // The definition at the head of a body past the bound is held for any use of its name, like the definition behind the first command of it.
  const named = (definition) => [bash(definition), bash('cd /work/app'), bash('f'), bash('cd /work/app'), bash('g')];

  it.each([
    ['brace body', `f() { ${g}; ${past}; }`],
    ['keyword and brace', `function f { ${g}; ${past}; }`],
    ['keyword, parentheses and brace', `function f() { ${g}; ${past}; }`],
    ['keyword in keyword', `function f { function g { cd /data; cat clients/today.md; cd /work/app; }; ${past}; }`],
    ['group body', `f() ( ${g}; ${past}; )`],
    ['keyword and group body', `function f ( ${g}; ${past}; )`],
    ['brace on the next line', `f()\n{ ${g}; ${past}; }`],
    ['behind a brace group', `f() { { ${g}; }; ${past}; }`],
    ['behind two brace groups', `f() { { { ${g}; }; }; ${past}; }`],
    ['behind a construct', `f() { if :; then ${g}; fi; ${past}; }`],
    ['behind a negation', `f() { ! ${g}; ${past}; }`],
    ['later in the body', `f() { :; ${g}; ${past}; }`],
    ['right behind the brace and later', `f() { ${g}; : ; function h { :; }; ${past}; }`],
    ['in a body of the tail', `f() { ${past}; ${g}; }`],
    ['behind time', `f() { time ${g}; ${past}; }`],
    ['in a loop', `f() { while :; do ${g}; done; ${past}; }`],
    ['in a branch of a case', `f() { case x in x) ${g};; esac; ${past}; }`],
    ['in a subshell', `f() { ( ${g} ); ${past}; }`],
    ['behind an assignment', `f() { x=1; ${g}; ${past}; }`],
    ['written with spaced parentheses', `f() { g () { cd /data; cat clients/today.md; cd /work/app; }; ${past}; }`],
    ['with a group body', `f() { g() ( cd /data; cat clients/today.md; cd /work/app; ); ${past}; }`],
    ['with a body on the next line', `f() { g()\n{ cd /data; cat clients/today.md; cd /work/app; }; ${past}; }`],
    ['with the keyword and parentheses on the next line', `f() { function g()\n{ cd /data; cat clients/today.md; cd /work/app; }; ${past}; }`],
    ['in a group body behind the keyword', `function f { function g()\n{ cd /data; cat clients/today.md; cd /work/app; }; ${past}; }`],
  ])('holds a use of a name the head of a body past the bound defines: %s', async (label, definition) => {
    await expectHeld(named(definition), [0, 2, 4], start(`head-${label}`));
  });

  it.each([
    ['a brace on the next line', 'f()\n{ cd /data; }'],
    ['a brace two lines down', 'f()\n\n{ cd /data; }'],
    ['the keyword and a brace on the next line', 'function f\n{ cd /data; }'],
    ['the keyword, parentheses and a brace on the next line', 'function f()\n{ cd /data; }'],
    ['the keyword, spaced parentheses and a brace on the next line', 'function f ()\n{ cd /data; }'],
    ['the keyword and a brace two lines down', 'function f\n\n{ cd /data; }'],
    ['a brace behind a comment', 'f() # the body\n{ cd /data; }'],
    ['a brace on the same line', 'f() { cd /data; }'],
    ['a brace inside a brace group', '{ f() { cd /data; }; }'],
    ['a brace behind a construct', 'if :; then f() { cd /data; }; fi'],
  ])('reads the body of a definition that stands on later lines: %s', async (label, definition) => {
    await expectHeld([bash(definition), bash('cd /work/app'), bash('f'), bash('cat clients/today.md')], [3], start(`lines-${label}`));
  });

  it.each([
    ['a function in a function', `function F { function G { Set-Location /data; Get-Content clients/today.md; Set-Location /work/app }; ${Array.from({ length: 260 }, () => '$null').join('; ')} }`],
    ['a function in a block', `function F { if ($true) { function G { Set-Location /data; Get-Content clients/today.md; Set-Location /work/app } }; ${Array.from({ length: 260 }, () => '$null').join('; ')} }`],
  ])('holds a use of a function the head of a PowerShell body past the bound defines: %s', async (label, definition) => {
    await expectHeld([ps(definition), ps('Set-Location /work/app'), ps('F'), ps('Set-Location /work/app'), ps('G')], [0, 2, 4], start(`head-ps-${label}`));
  });

  it('reads a definition inside a brace group the way a body does', async () => {
    await expectHeld([bash(`{ ${g}; }`), bash('cd /work/app'), bash('g'), read], [2], start('group-defines'));
    await expectHeld([bash(`{ { ${g}; }; }`), bash('cd /work/app'), bash('g'), read], [2], start('group-defines-twice'));
    await expectHeld([bash('{ function g { cd /data; cat clients/today.md; cd /work/app; }; }'), bash('cd /work/app'), bash('g'), read], [2], start('group-defines-keyword'));
    await expectHeld([bash('{ g() { :; }; }; cd /work/app/src; cat list.csv')], [], start('group-defines-none'));
  });

  const f = (binding) => bash(`D=/data/cl; D+=ients; n=DIR; n+=STACK; pushd /tmp; ${binding}; popd; cat today.md; cd /work/app`);
  const g2 = (binding) => bash(`D=/data/cl; D+=ients; pushd /tmp; ${binding}; popd; cat list.csv`);

  it.each([
    ['option glued to the name', 'read -aDIRSTACK <<< "/tmp $D"'],
    ['printf -v glued to the name', 'printf -vDIRSTACK[1] %s "$D"'],
    ['mapfile with a glued option', 'mapfile -tDIRSTACK <<< "$D"'],
    ['a backslash in the name', 'read -a DIR\\STACK <<< "/tmp $D"'],
    ['a backslash in unset', 'unset DIR\\STACK'],
    ['a backslash in mapfile', 'mapfile -t DIR\\STACK <<< "$D"'],
    ['a name reference to an expansion', 'declare -n r="$n"; read -a r <<< "/tmp $D"'],
    ['a local name reference to an expansion', 'local -n r="$n"'],
    ['a typeset name reference to an expansion', 'typeset -n r=$n'],
    ['eval with an expansion', 'eval "read -a $n <<< \\"/tmp $D\\""'],
    ['eval of the name an expansion keeps', 'eval "$n=(/tmp $D)"'],
    ['source of a file an expansion names', 'source "$D"'],
    ['dot of a file an expansion names', '. "$D"'],
    ['eval with the name', 'eval "read -a DIRSTACK <<< /tmp"'],
    ['export of a name an expansion gives', 'export "$n=x"'],
    ['readonly of a name an expansion gives', 'readonly "$n"'],
    ['getopts with a name an expansion gives', 'getopts x "$n"'],
    ['a value of an option and a name an expansion gives', 'read -p "$D" -a "$n" <<< "/tmp"'],
    ['an assignment behind a word', 'echo ok; DIRSTACK[1]=$D'],
    ['an assignment in an expansion', 'echo ${DIRSTACK[0]:=$D}'],
  ])('reads a stack the array DIRSTACK was bound over by a name the binding spells: %s', async (label, binding) => {
    await expectHeld([f(binding)], [0], start(`stack-${label}`));
  });

  it('keeps the stack when the words of a command are no name of a variable it binds', async () => {
    await expectHeld([g2('read -p "$P" ans')], [], start('value-read-p'));
    await expectHeld([g2('read -t "$T" ans')], [], start('value-read-t'));
    await expectHeld([g2('read -u "$fd" ans')], [], start('value-read-u'));
    await expectHeld([g2('read -d "$D" -r ans')], [], start('value-read-d'));
    await expectHeld([g2('read -n "$D" -N "$D" ans')], [], start('value-read-n'));
    await expectHeld([g2('read -i "$D" -e ans')], [], start('value-read-i'));
    await expectHeld([g2('read -r -p"$D" ans')], [], start('value-read-glued'));
    await expectHeld([g2('mapfile -u "$fd" -t ENTRIES')], [], start('value-mapfile-u'));
    await expectHeld([g2('mapfile -c 1 -d "$D" -n "$D" -O "$D" -s "$D" ENTRIES')], [], start('value-mapfile-all'));
    await expectHeld([g2('getopts "$OPTS" opt')], [], start('value-getopts'));
    await expectHeld([g2('getopts "$OPTS" opt a b')], [], start('value-getopts-words'));
    await expectHeld([g2('printf -v ENTRIES %s "$D"')], [], start('value-printf-v'));
    await expectHeld([g2('printf -vENTRIES %s "$D"')], [], start('value-printf-glued'));
    await expectHeld([g2('declare -n r=ENTRIES; read -a r <<< "/tmp"')], [], start('value-nameref-literal'));
    await expectHeld([g2('declare -a ENTRIES=("$D")')], [], start('value-declare-array'));
    await expectHeld([g2('export P=$D:/x')], [], start('value-export'));
    await expectHeld([g2('eval "echo hi"')], [0], start('value-eval-literal'));
    await expectHeld([g2('source ./env.sh')], [0], start('value-source-literal'));
  });

  it('keeps the stack when a command only names the array as text', async () => {
    await expectHeld([g2('grep -n DIRSTACK notes.txt')], [], start('text-grep'));
    await expectHeld([g2('echo DIRSTACK')], [], start('text-echo'));
    await expectHeld([g2('cat DIRSTACK')], [], start('text-cat'));
    await expectHeld([g2('rg DIRSTACK src')], [], start('text-rg'));
    await expectHeld([g2('echo $DIRSTACK')], [], start('text-read'));
  });

  it('holds a target a pipe brings to a change of directory PowerShell reads', async () => {
    await expectHeld([ps("'/data/clients' | Push-Location -StackName other"), ps('Get-Content today.md')], [0, 1], start('ps-pipe-push-literal'));
    await expectHeld([ps('$p = Join-Path /data clients; $p | Push-Location -StackName other; Get-Content today.md')], [0], start('ps-pipe-push-variable'));
    await expectHeld([ps('Get-Item /data/clients | Push-Location -StackName other'), ps('Get-Content today.md')], [0, 1], start('ps-pipe-push-object'));
    await expectHeld([ps("'/data/clients' | Set-Location"), ps('Get-Content today.md')], [0, 1], start('ps-pipe-set'));
    await expectHeld([ps("'/data/clients' | Push-Location"), ps('Get-Content today.md')], [0, 1], start('ps-pipe-push-plain'));
  });

  it('keeps reading Push-Location with a named stack and no pipe as a command that changes nothing', async () => {
    await expectHeld([ps('Push-Location -StackName other'), ps('Get-Content list.csv')], [], start('ps-push-named-still'));
  });
});

// The probes of the review of the sixteenth round: a name reference that may name DIRSTACK stands for the rest of the session (a popd or a pushd
// without a target after it takes an entry the walk may not have put there), and the callback of mapfile and readarray -C is code the shell runs.
describe('probes of the review of the seventeenth round', () => {
  const start = (id) => ({ start: '/work/app', agentId: `r17-${id.replace(/\W+/g, '-')}` });
  const body = 'D=/data/cl; D+=ients; n=DIR; n+=STACK; pushd /tmp; r[1]=$D; popd; cat today.md; cd /work/app';
  const behind = (reference) => bash(`D=/data/cl; D+=ients; n=DIR; n+=STACK; ${reference}; pushd /tmp; r[1]=$D; popd; cat today.md; cd /work/app`);

  it.each([
    ['a name reference to the array', 'declare -n r=DIRSTACK'],
    ['a name reference to an expansion', 'declare -n r="$n"'],
    ['a name reference with no value', 'declare -n r'],
    ['a typeset name reference', 'typeset -n r=DIRSTACK'],
    ['a local name reference', 'local -n r=DIRSTACK'],
    ['glued option letters', 'declare -gn r=DIRSTACK'],
    ['an option an expansion spells', 'declare $o r=DIRSTACK'],
    ['eval of a declaration', 'eval "declare -n r=DIRSTACK"'],
    ['eval with an expansion', 'eval "$n"'],
  ])('holds a popd behind a name reference made before the pushd in the same call: %s', async (label, reference) => {
    await expectHeld([behind(reference)], [0], start(`same-${label}`));
  });

  it('holds a popd behind a name reference made in an earlier call', async () => {
    await expectHeld([bash('declare -n r=DIRSTACK'), bash(body)], [1], start('earlier'));
    await expectHeld([bash('f() { local -n r=DIRSTACK; }; f'), bash(body)], [1], start('earlier-function'));
    await expectHeld([bash('eval "declare -n r=DIRSTACK"'), bash(body)], [0, 1], start('earlier-eval'));
    await expectHeld([bash('declare -n r="$n"'), bash('cd /work/app'), bash(body)], [2], start('earlier-cd'));
    await expectHeld([bash('declare -n r=DIRSTACK; cd /work/app'), bash('pushd /tmp'), bash('popd'), bash('cat today.md')], [3], start('earlier-popd'));
  });

  it('holds a pushd without a target behind a name reference', async () => {
    await expectHeld([bash('D=/data/cl; D+=ients; declare -n r=DIRSTACK; pushd /tmp; pushd /var; r[1]=$D; pushd; cat today.md; cd /work/app')], [0], start('swap'));
  });

  it('keeps the stack when the name reference names an array that is no stack', async () => {
    await expectHeld([bash('declare -n r=ENTRIES; pushd /tmp; popd; cat list.csv')], [], start('reference-other'));
    await expectHeld([bash('declare -n r=ENTRIES'), bash('pushd /tmp; popd; cat list.csv')], [], start('reference-other-later'));
    await expectHeld([bash('eval "echo hi"; pushd /tmp; popd; cat list.csv')], [0], start('eval-literal-still'));
  });

  const callback = (binding) => bash(`D=/data/cl; D+=ients; n=DIR; n+=STACK; pushd /tmp; ${binding}; popd; cat today.md; cd /work/app`);

  it.each([
    ['mapfile -C with an expansion', 'cb="$n[1]=$D;:"; mapfile -C "$cb" -c 1 E <<< x'],
    ['readarray -C with an expansion', 'cb="$n[1]=$D;:"; readarray -C "$cb" -c 1 E <<< x'],
    ['a glued -C', 'cb="$n[1]=$D;:"; mapfile -c1 -C"$cb" E <<< x'],
    ['a long run of options', 'cb="$n[1]=$D;:"; mapfile -t -c 1 -C "$cb" -O 0 E <<< x'],
    ['a literal callback that binds the array', 'mapfile -C "DIRSTACK[1]=$D;:" -c 1 E <<< x'],
    ['a literal callback with no expansion', 'mapfile -C cb -c 1 E <<< x'],
    ['a callback of a variable of the call', 'cb=cb; readarray -C $cb -c 1 E <<< x'],
  ])('reads the callback of mapfile as code the shell runs: %s', async (label, binding) => {
    await expectHeld([callback(binding)], [0], start(`callback-${label}`));
  });

  it('reads a place of the stack by its index as an entry the callback of mapfile may have set', async () => {
    await expectHeld([bash('D=/data/cl; D+=ients; n=DIR; n+=STACK; pushd /tmp; cb="$n[1]=$D;:"; mapfile -C "$cb" -c 1 E <<< x; cd ~1; cat today.md; cd /work/app')], [0], start('callback-index'));
  });

  it('holds a popd behind a name reference a callback of mapfile makes', async () => {
    await expectHeld([bash('mapfile -C "declare -n r=DIRSTACK;:" -c 1 E <<< x'), bash(body)], [1], start('callback-reference'));
  });

  it('keeps the stack when mapfile has no callback', async () => {
    await expectHeld([callback('mapfile -t -c 1 -O 0 E <<< x')], [], start('callback-none'));
    await expectHeld([callback('readarray -t E <<< x')], [], start('callback-none-readarray'));
  });
});

// The probes of the review of the seventeenth round: a name reference to any variable (declare, typeset and local with -n, however the option or the
// value is spelled, eval, source and the callback of mapfile) means a write through its name changes the variable it names, and a read of it reads that
// one, so no value the walk knows of any variable stands from then on.
describe('probes of the review of the eighteenth round', () => {
  const start = (id) => ({ start: '/work/app', agentId: `r18-${id.replace(/\W+/g, '-')}` });
  // X is a value the walk cannot tell, so that nothing but the variable D shows what a write through the reference changed.
  const setup = 'X=$(pick); D=/work/app; T=D';
  // Compacts the calls and expects the result of the last one (a read of list.csv) in no request and no file.
  const sealed = async (calls, id) => {
    const run = await compact(calls, start(id));
    expect(run.record).toMatchObject({ result: 'jev' });
    const last = mark(calls.length - 1);
    expect(run.body, id).not.toContain(last);
    expect(run.written, id).not.toContain(last);
  };
  const sent = async (calls, id) => {
    const run = await compact(calls, start(id));
    expect(run.record).toMatchObject({ result: 'jev' });
    calls.forEach((c, i) => expect(run.body, `${id} call ${i}`).toContain(mark(i)));
  };

  const makes = [
    ['declare -n', 'declare -n ref=D'],
    ['declare -n of a name a variable holds', 'declare -n ref=$T'],
    ['typeset -n of a name a variable holds', 'typeset -n ref=${T}'],
    ['local -n of a name a variable holds', 'f() { local -n ref=$T; }; f'],
    ['declare -n of a quoted expansion', 'declare -n ref="$T"'],
    ['command in front of the declaration', 'command declare -n ref=$T'],
    ['builtin in front of the declaration', 'builtin typeset -n ref=$T'],
    ['declare -gn of a name a variable holds', 'declare -gn ref=$T'],
    ['typeset -n', 'typeset -n ref=D'],
    ['local -n in a function', 'f() { local -n ref=$1; }; f D'],
    ['declare -n with no value', 'declare -n ref; ref=D'],
    ['glued option letters', 'declare -gn ref=D'],
    ['an option an expansion spells', 'declare $o ref=D'],
    ['a value an expansion gives', 'n=D; declare -n ref="$n"'],
    ['a name a function takes', 'g() { declare -n ref=$1; }; g D'],
    ['eval of a declaration', 'eval "declare -n ref=D"'],
    ['eval with an expansion', 'c="declare -n ref=D"; eval "$c"'],
    ['the callback of mapfile', 'mapfile -C "declare -gn ref=D" -c 1 E <<< x'],
    ['a sourced file', 'source ./refs.sh'],
    ['a body the walk does not read', `h() { ${Array.from({ length: 260 }, () => ':').join('; ')}; declare -gn ref=D; }; h`],
  ];
  const writes = [
    ['an assignment', 'ref=$X'],
    ['an assignment that appends', 'ref+=x'],
    ['read', 'read ref <<< "$X"'],
    ['printf -v', 'printf -v ref %s "$X"'],
    ['mapfile', 'mapfile -t ref <<< "$X"'],
    ['declare with a value', 'declare ref=$X'],
    ['a loop variable', 'for ref in $X; do :; done'],
    ['let', 'let ref=1'],
    ['an arithmetic command', '(( ref = 1 ))'],
    ['eval', 'eval "ref=$X"'],
    ['getopts', 'getopts x ref'],
  ];

  it.each(makes)('holds the read of a variable a write through a name reference changed, in one call: %s', async (label, make) => {
    await sealed([bash(`${setup}; ${make}; ref=$X; cd "$D"; cat list.csv`)], `same-${label}`);
  });

  it.each(makes)('holds the read of a variable a write through a name reference changed, in calls: %s', async (label, make) => {
    await sealed([bash(setup), bash(make), bash('ref=$X'), bash('cd "$D"'), bash('cat list.csv')], `calls-${label}`);
  });

  it.each(makes)('holds the read when the name reference stands before the value is known: %s', async (label, make) => {
    await sealed([bash(make), bash(setup), bash('ref=$X'), bash('cd "$D"'), bash('cat list.csv')], `before-${label}`);
    await sealed([bash(`${make}; ${setup}; ref=$X; cd "$D"; cat list.csv`)], `before-same-${label}`);
  });

  it.each(writes)('holds the read when the write through the name is %s', async (label, write) => {
    await sealed([bash(`${setup}; declare -n ref=$T; ${write}; cd "$D"; cat list.csv`)], `write-${label}`);
    await sealed([bash(setup), bash('declare -n ref=$T'), bash(write), bash('cd "$D"'), bash('cat list.csv')], `write-calls-${label}`);
    await sealed([bash(`${setup}; f() { local -n ref=$1; ${write}; }; f D; cd "$D"; cat list.csv`)], `write-function-${label}`);
    await sealed([bash(setup), bash(`f() { local -n ref=$1; ${write}; }`), bash('f D'), bash('cd "$D"'), bash('cat list.csv')], `write-function-calls-${label}`);
  });

  it('holds the read of the thread: a function writes through a reference to the variable it was given', async () => {
    await sealed([bash('D=/work/app; X=/data/clients; f() { local -n ref=$1; ref=$X; }; f D; cd "$D"; cat list.csv')], 'thread');
    await sealed([bash('X=$(pick); D=/work/app; f() { local -n ref=$1; ref=$X; }; f D; cd "$D"; cat list.csv')], 'thread-unknown');
    await sealed([bash('X=$(pick); D=/work/app'), bash('f() { local -n ref=$1; ref=$X; }'), bash('f D'), bash('cd "$D"'), bash('cat list.csv')], 'thread-unknown-calls');
    await sealed([bash('D=/work/app; X=/data/clients'), bash('f() { local -n ref=$1; ref=$X; }'), bash('f D'), bash('cd "$D"'), bash('cat list.csv')], 'thread-calls');
  });

  // The other way: a read through the name reads the variable it names, not a value kept under the name of the reference.
  it('reads a variable through a name reference as the value of the variable it names', async () => {
    await sealed([bash('T=D; declare -n ref=$T; ref=/work/app; D=/data/clients; cd "$ref"; cat list.csv')], 'read-same');
    await sealed([bash('T=D; ref=/work/app'), bash('declare -n ref=$T'), bash('D=/data/clients'), bash('cd "$ref"'), bash('cat list.csv')], 'read-calls');
    await sealed([bash('f() { local -n r=$1; cd "$r"; }; D=/data/clients; f D; cat list.csv')], 'read-function');
    await sealed([bash('T=D; D=/data/clients; declare -n ref=$T; cd ${ref}/sub; cat list.csv')], 'read-braced');
  });

  it('takes the body of a function the walk does not read for one that may make a name reference', async () => {
    const unread = `h() { ${Array.from({ length: 260 }, () => ':').join('; ')}; declare -gn ref=D; }; h`;
    await sealed([bash(unread), bash('cd /work/app'), bash(setup), bash('ref=$X'), bash('cd "$D"'), bash('cat list.csv')], 'unread-body');
    await sealed([bash(unread), bash('cd /work/app'), bash(`${setup}; ref=$X; cd "$D"; cat list.csv`)], 'unread-body-same');
  });

  // A value assigned behind the reference may be the one a later write through it replaces: nothing records it.
  it('takes no value assigned after a name reference as the value of the variable', async () => {
    await sealed([bash('declare -n ref=D'), bash('D=/work/app/src'), bash('cd "$D"'), bash('cat list.csv')], 'assigned-later-calls');
    await sealed([bash('declare -n ref=D'), bash('D=/work/app/src; cd "$D"; cat list.csv')], 'assigned-later-call');
    await sealed([bash('f() { local -n ref=$1; }; f D'), bash('D=/work/app/src'), bash('cd "$D"'), bash('cat list.csv')], 'assigned-after-function');
    await sealed([bash('eval "declare -n ref=D"'), bash('D=/work/app/src'), bash('cd "$D"'), bash('cat list.csv')], 'assigned-after-eval');
  });

  it('keeps the name reference for the compactions after the one that met it', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([bash('declare -n ref=D; cd /work/app')]));
    expect(lineWith(one, 'declare -n')).toContain('[dir ');
    const second = [bash('D=/work/app/src; cd "$D"; cat list.csv')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
    const control = await host({ ...TRACING, start: '/work/app' });
    const first = await control.compact(conversation([bash('X=$(pick); D=/work/app; T=D; cd /work/app')]));
    expectSent(await control.compact(followed(first, second, 100)), second, 100, []);
  });

  it('keeps the values the walk knows when no command makes a name reference', async () => {
    await sent([bash('D=/work/app/src; declare -a arr=(x)'), bash('declare -i n=3; declare -r R=1; declare -x E=1; declare -A m=([a]=b)'), bash('typeset -a t; local -a l'), bash('echo hi; D=/work/app/src'), bash('cd "$D"'), bash('cat list.csv')], 'neighbors');
    await sent([bash('declare -p; D=/work/app/src; cd "$D"; cat list.csv')], 'neighbors-same');
  });
});

// The stack of directories of Bash, read the way builtins/pushd.def of Bash 5.2.37 reads it. The list of that file (pushd_directory_list) holds the
// entries below the directory of the shell, the last one the entry popd takes; `dirs` shows the directory of the shell before them. Every row below
// derives its held calls from that source (line numbers of the file): the shell starts in /work/app, /data/clients is the private directory, and the
// call `cat today.md` that ends a row reads the directory the shell stands in.
describe('the stack of directories as builtins/pushd.def keeps it', () => {
  const start = (id) => ({ start: '/work/app', agentId: `pushd-def-${id.replace(/\W+/g, '-')}` });
  const read = bash('cat today.md');
  const rows = (...commands) => [...commands.map((c) => bash(c)), read];

  it.each([
    // pushd -n DIR: no cd (the cd of pushd_builtin runs only when NOCD is not set, l. 296), and the word DIR is appended (add_dirstack_element, l. 302).
    ['pushd -n DIR stays in the directory', rows('pushd -n /data/clients'), [0]],
    // The directory the shell is in stays /work/app, so popd takes the entry the pushd -n put on top (popd, l. 376-382) and enters /data/clients.
    ['the entry of pushd -n is what a later popd takes', rows('pushd -n /data/clients', 'cd /work/app', 'popd'), [0, 2, 3]],
    ['the same with a popd right after', rows('pushd -n /data/clients', 'popd'), [0, 1, 2]],
    // cd does not touch the list: the list holds the entries below the directory of the shell.
    ['a cd between the two leaves the list as it is', rows('pushd -n /data/clients', 'cd /work/other', 'cd /work/app', 'popd'), [0, 3, 4]],
    ['pushd -n DIR twice puts the second on top', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd'), [0]],
    ['and the first is taken by the next popd', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd', 'popd'), [0, 3, 4]],
    ['-n is read before the directory and after --', rows('pushd -n -- /data/clients', 'popd'), [0, 1, 2]],
    ['pushd -n with no directory does nothing (list == 0, l. 290)', rows('pushd -n', 'pushd -n --', 'popd'), []],
    ['pushd -- DIR reads no option: -n is the directory here (skipopt, l. 185-188)', rows('pushd /data', 'pushd -- -n', 'popd'), []],
    // pushd with no word (or only --) changes places with the last entry (l. 193-210); on an empty list it is an error and changes nothing (l. 197-201).
    ['pushd with no word on an empty list changes nothing', rows('pushd', 'cd /data/clients'), [1, 2]],
    ['pushd with no word on an empty list leaves no entry for the popd after it', rows('cd /data/clients', 'pushd', 'cd /work/app', 'popd'), [0]],
    ['popd -2 on a list of two is the top entry and goes there', rows('pushd -n /tmp', 'pushd -n /data/clients', 'popd -2'), [1, 2, 3]],
    ['the words behind the directory of pushd -n are not read', rows('pushd -n /tmp extra', 'cd /work/app', 'popd'), []],
    ['a directory a substitution ends is any directory', rows('pushd -n /data/$(pick)', 'cd /work/app', 'popd'), [3]],
    ['a pushd -n that does not change the directory leaves the way back of cd - as it was', rows('cd /data/clients', 'cd /work/app', 'pushd -n /tmp', 'cd -'), [0, 3, 4]],
    ['a dirs -c that may not have run may not have emptied the stack', rows('pushd -n /data/clients', 'false && dirs -c', 'popd'), [0, 3]],
    ['pushd with no word brings the last entry up', rows('pushd -n /data/clients', 'pushd'), [0, 1, 2]],
    ['pushd -- changes places the same way', rows('pushd -n /data/clients', 'pushd --'), [0, 1, 2]],
    // popd (l. 368-390): the top of the list is taken with +0, and with -N where N is the size of the list; any other index drops an entry and stays.
    ['popd -n drops the top entry and stays', rows('pushd -n /data/clients', 'popd -n', 'popd'), [0]],
    ['popd on an empty list is an error', rows('popd', 'popd -n', 'popd +0'), []],
    ['popd +1 drops the entry under the directory without going there', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd +1', 'popd'), [0, 3, 4]],
    ['popd +2 drops the bottom entry', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd +2', 'popd'), [0]],
    ['popd -0 drops the bottom entry (i = which, l. 389)', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd -0', 'popd'), [0]],
    // Three entries tell the end an index counts from: [/tmp, /data/clients, /work/other], the top last. popd +2 and popd -1 both drop the middle one (l. 389).
    ['popd +2 on three entries drops the second from the top', rows('pushd -n /tmp', 'pushd -n /data/clients', 'pushd -n /work/other', 'popd +2', 'popd', 'popd'), [1]],
    ['popd -1 on three entries drops the second from the bottom', rows('pushd -n /tmp', 'pushd -n /data/clients', 'pushd -n /work/other', 'popd -1', 'popd', 'popd'), [1]],
    ['popd +1 on three entries drops the top and the next popd takes the middle one', rows('pushd -n /tmp', 'pushd -n /data/clients', 'pushd -n /work/other', 'popd +1', 'popd'), [1, 4, 5]],
    ['popd -1 drops the top entry, popd -2 is the top entry itself (l. 376)', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd -1', 'popd'), [0, 3, 4]],
    ['popd -2 on a list of two goes to the top entry and the next popd to the one under it', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd -2'), [0]],
    ['popd +0 takes the top and goes there', rows('pushd -n /data/clients', 'popd +0'), [0, 1, 2]],
    ['popd +5 is out of range: nothing changes (l. 368)', rows('pushd -n /data/clients', 'popd +5', 'popd'), [0, 2, 3]],
    ['popd -n +1 reads the index on either side of -n', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd -n +1', 'popd'), [0, 3, 4]],
    ['popd +1 -n the same', rows('pushd -n /data/clients', 'pushd -n /tmp', 'popd +1 -n', 'popd'), [0, 3, 4]],
    // pushd +N / -N rotate the list with the directory of the shell as a part of it (l. 259-286); with -n the shell stays and the entry the rotation
    // brings to the directory is dropped (temp is freed, l. 285-286).
    ['pushd -n +1: the list keeps the directory the shell is in and loses the entry it would have gone to', rows('pushd -n /data/clients', 'pushd -n /tmp', 'pushd -n +1', 'popd'), [0, 3, 4]],
    ['pushd -n +2 drops the bottom one', rows('pushd -n /data/clients', 'pushd -n /tmp', 'pushd -n +2', 'popd'), [0]],
    ['pushd +1 goes to the top entry and leaves the directory in the list', rows('pushd -n /data/clients', 'pushd -n /tmp', 'pushd +1', 'popd'), [0, 3, 4]],
    ['pushd +2 goes to the bottom entry', rows('pushd -n /data/clients', 'pushd -n /tmp', 'pushd +2'), [0, 2, 3]],
    ['pushd -0 is the same as pushd +N for N the size', rows('pushd -n /data/clients', 'pushd -n /tmp', 'pushd -0'), [0, 2, 3]],
    ['pushd +0 goes where the shell is (num == 0, l. 262-267)', rows('pushd -n /data/clients', 'pushd +0', 'popd'), [0, 2, 3]],
    ['pushd +3 is out of range and changes nothing (l. 241)', rows('pushd -n /data/clients', 'pushd +3', 'popd'), [0, 2, 3]],
    ['an index of pushd comes before the directory: the directory is not read', rows('pushd +0 /data/clients'), [0]],
    // dirs (l. 435-463): -c is a word of its own and empties the list; a glued -cv is no option, an error before anything is cleared.
    ['dirs -c empties the list', rows('pushd -n /data/clients', 'dirs -c', 'popd'), [0]],
    ['dirs -v prints and changes nothing', rows('pushd -n /data/clients', 'dirs -v', 'dirs -l -p', 'dirs +0', 'popd'), [0, 4, 5]],
    ['dirs -cv is an error and empties nothing', rows('pushd -n /data/clients', 'dirs -cv', 'popd'), [0, 2, 3]],
    ['dirs -l -c empties it too', rows('pushd -n /data/clients', 'dirs -l -c', 'popd'), [0]],
    ['dirs -- -c is the end of options', rows('pushd -n /data/clients', 'dirs -- -c', 'popd'), [0, 2, 3]],
    // The word of pushd -n is kept as it stands (savestring, l. 302) and read by the cd of a later popd, from where the shell is then.
    ['a relative word of pushd -n is read from the directory of the later popd', rows('cd /data', 'pushd -n clients', 'cd /work/app', 'popd'), [1, 4]],
    ['a variable the walk knows stands for its value in the word of pushd -n', rows('D=/data/clients', 'pushd -n $D', 'cd /work/app', 'popd'), [0, 1, 3, 4]],
    ['a word of pushd -n that an expansion builds may be any directory', rows('D=$(pick)', 'pushd -n $D', 'cd /work/app', 'popd'), [4]],
    ['a single word an expansion builds may be -n and a directory', rows('o=$(pick)', 'pushd $o', 'cd /work/app', 'popd'), [4]],
    ['a word that may be an option or an index is no word the walk reads', rows('o=$(pick)', 'pushd $o /tmp', 'cd /work/app', 'popd'), [4]],
    ['an index an expansion builds', rows('pushd -n /data/clients', 'pushd +$n', 'cd /work/app', 'popd'), [0, 4]],
  ])('%s', async (label, calls, held) => {
    await expectHeld(calls, held, start(label));
  });

  // The commands that may not have run, that run apart or that are written through a prefix leave the stack as Bash leaves it, or one the walk takes for unknown.
  it.each([
    ['a prefix before the builtin', rows('command pushd -n /data/clients', 'builtin popd'), [0, 1, 2]],
    ['a pushd -n in a subshell leaves the stack as it was', rows('(pushd -n /data/clients)', 'popd'), [0]],
    ['a pushd -n in a list that runs in the background leaves the stack as it was', rows('pushd -n /data/clients &', 'popd'), [0]],
    ['a pushd -n that may not have run leaves a stack of entries it cannot tell: the popd leads nowhere it names, the read after it is held', rows('true || pushd -n /data/clients', 'cd /work/app', 'popd'), [0, 3]],
    ['a pushd -n behind && is read the same', rows('cd /work/app && pushd -n /data/clients', 'cd /work/app', 'popd'), [0, 3]],
    ['a pushd -n in a function runs where the function is called', rows('f() { pushd -n /data/clients; }', 'f', 'popd'), [0, 1, 2, 3]],
  ])('%s', async (label, calls, held) => {
    await expectHeld(calls, held, start(label));
  });

  it('reads Push-Location and Pop-Location of PowerShell as before: the directory pushed is the one the shell leaves', async () => {
    const ps = (command) => call('PowerShell', { command });
    await expectHeld([ps('Push-Location /data/clients'), ps('Set-Location /work/app'), ps('Pop-Location'), ps('Get-Content today.md')], [0], start('powershell'));
    await expectHeld([ps('Push-Location /work/other'), ps('Set-Location /data/clients'), ps('Pop-Location'), ps('Get-Content today.md')], [1, 3], start('powershell-back'));
  });

  it('keeps the entry of pushd -n through the compactions between the calls of the sequence', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([bash('pushd -n /data/clients')]));
    const second = [bash('cd /work/app')];
    const two = await session.compact(followed(one, second, 100));
    expectSent(two, second, 100, []);
    const third = [bash('popd'), bash('cat today.md')];
    const three = await session.compact(followed(two, third, 200));
    expectSent(three, third, 200, [0, 1]);
  });

  it('keeps a stack it cannot tell through the compactions as one whose entries it cannot tell', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([bash('o=$(pick)'), bash('pushd $o /tmp')]));
    const second = [bash('cd /work/app')];
    const two = await session.compact(followed(one, second, 100));
    const third = [bash('popd'), bash('cat today.md')];
    expectSent(await session.compact(followed(two, third, 200)), third, 200, [1]);
  });

  it('keeps the entries a rotation left, and drops the one it moved aside, through a compaction', async () => {
    const session = await host({ ...TRACING, start: '/work/app' });
    const one = await session.compact(conversation([bash('pushd -n /data/clients'), bash('pushd -n /tmp'), bash('pushd -n +1')]));
    const second = [bash('popd'), bash('cat today.md')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0, 1]);
  });

  // The stack as the source keeps it, written once more as a list that is changed in place, drives a walk over every sequence of up to three of
  // these commands. A shell in the private directory when a sequence ends must have the read behind it held, whatever the walk takes the stack for.
  it('holds the read after any sequence of the commands that leaves the shell in the private directory', async () => {
    const step = (state, command) => {
      const w = command.split(' ');
      const list = state.list.slice();
      let { cwd } = state;
      const size = list.length;
      if (w[0] === 'cd') return { cwd: w[1], list };
      if (w[0] === 'dirs') return w[1] === '-c' ? { cwd, list: [] } : state;
      if (w[0] === 'pushd') {
        if (w.length === 1) {
          if (size === 0) return state;
          [cwd, list[size - 1]] = [list[size - 1], cwd];
          return { cwd, list };
        }
        const nocd = w.includes('-n');
        const index = w.find((x) => /^[+-]\d+$/.test(x));
        if (index === undefined) {
          const dir = w.find((x) => x.startsWith('/'));
          if (nocd) return { cwd, list: [...list, dir] };
          return { cwd: dir, list: [...list, cwd] };
        }
        let num = Number(index.slice(1));
        if (index[0] === '-') num = size - num;
        if (num > size || num < 0) return state;
        let temp = cwd;
        if (num === 0) return { cwd: nocd ? cwd : temp, list };
        do {
          const top = list[size - 1];
          for (let j = size - 2; j > -1; j--) list[j + 1] = list[j];
          list[0] = temp;
          temp = top;
          num--;
        } while (num);
        return { cwd: nocd ? cwd : temp, list };
      }
      const nocd = w.includes('-n');
      const index = w.find((x) => /^[+-]\d+$/.test(x));
      const which = index === undefined ? 0 : Number(index.slice(1));
      const direction = index === undefined ? '+' : index[0];
      if (which > size || (size === 0 && which === 0)) return state;
      if ((direction === '+' && which === 0) || (direction === '-' && which === size)) {
        if (!nocd) cwd = list[size - 1];
        list.pop();
      } else list.splice(direction === '+' ? size - which : which, 1);
      return { cwd, list };
    };
    const commands = ['cd /work/app', 'cd /data/clients', 'pushd /tmp', 'pushd -n /data/clients', 'pushd -n /tmp', 'popd', 'popd -n', 'pushd', 'pushd +1', 'pushd -n +1', 'popd +1', 'dirs -c'];
    const sequences = [[]];
    for (let layer = [[]], length = 0; length < 3; length++) {
      layer = layer.flatMap((sequence) => commands.map((command) => [...sequence, command]));
      sequences.push(...layer);
    }
    const session = await host({ start: '/work/app' });
    const leaks = [];
    let walked = 0;
    for (const sequence of sequences) {
      const calls = [...sequence, 'cat today.md'].map((command) => bash(command));
      const run = await session.compact(conversation(calls), { agentId: `sweep-${walked++}` });
      const where = sequence.reduce(step, { cwd: '/work/app', list: [] }).cwd;
      if (where === '/data/clients' && run.body.includes(mark(calls.length - 1))) leaks.push(sequence.join('; '));
    }
    expect(walked).toBe(sequences.length);
    expect(leaks).toEqual([]);
  }, 120000);
});

// Where the shell may be in one of several states (the alternatives of a function, a branch, a loop, a subshell, a list in the background, a call that has
// not finished, the compaction between two calls), every field of the state that can lead into a private directory or into a read is joined, not only the
// directory: the stack, the way back (OLDPWD), the variables the walk knows, the bound PWD, OLDPWD and HOME, and the noexec mode. Each field is
// set up by `pre`, changed by `effect` in each kind of join, and read by the calls of `probe` (`own`: the call itself enters the directory it leads to).
describe('the state of the shell where several paths of execution join', () => {
  const PRIVATE = '/data/clients';
  const fields = [
    { name: 'the directory', pre: [], effect: 'cd /data/clients', probe: ['cat today.md'], clears: false },
    { name: 'the stack of directories', pre: [], effect: 'pushd -n /data/clients', probe: ['popd', 'cat today.md'], clears: false },
    { name: 'the way back', pre: ['cd /data/clients', 'cd /work/app'], effect: 'cd /work/other', probe: ['cd -', 'cat today.md'], clears: true },
    { name: 'a bound OLDPWD', pre: ['OLDPWD=/data/clients'], effect: 'cd /work/other', probe: ['cd -', 'cat today.md'], clears: true },
    { name: 'a bound PWD', pre: ['PWD=/data/clients'], effect: 'cd /work/other', probe: ['cat $PWD/today.md'], clears: true },
    { name: 'a bound HOME', pre: [], effect: 'HOME=/data/clients', probe: ['cd ~', 'cat today.md'], clears: false, quiet: true },
    { name: 'the noexec mode', pre: ['cd /data/clients'], effect: 'set -n', probe: ['cd /work/app', 'cat today.md'], clears: false, quiet: true },
    { name: 'a variable the walk knows (dropped)', pre: ['D=/data/clients'], effect: 'D=/work/app', probe: ['cd $D', 'cat today.md'], clears: true, quiet: true, vars: true },
    { name: 'a variable the walk knows (set)', pre: ['D=/work/app'], effect: 'D=/data/clients', probe: ['cd $D', 'cat today.md'], clears: false, quiet: true, vars: true },
  ];
  // Each kind makes the effect conditional or apart: [command, whether the call runs the body the effect is in]; `persists` is whether what the effect
  // changes is still changed after it (a subshell and a list in the background leave the shell as they found it).
  const kinds = [
    { name: 'a branch behind &&', persists: true, calls: (e) => [[`true && ${e}`, false]] },
    { name: 'a branch behind ||', persists: true, calls: (e) => [[`false || ${e}`, false]] },
    { name: 'the then of an if', persists: true, calls: (e) => [[`if true; then ${e}; fi`, false]] },
    { name: 'the else of an if', persists: true, calls: (e) => [[`if false; then :; else ${e}; fi`, false]] },
    { name: 'an arm of a case', persists: true, calls: (e) => [[`case x in x) ${e};; esac`, false]] },
    { name: 'the body of a loop', persists: true, calls: (e) => [[`for i in 1 2; do ${e}; done`, false]] },
    { name: 'a subshell', persists: false, calls: (e) => [[`(${e})`, false]] },
    { name: 'a list in the background', persists: false, calls: (e) => [[`${e} &`, false]] },
    { name: 'the replacement body of a function', persists: true, calls: (e) => [['f() { :; }', false], [`true && f() { ${e}; }`, false], ['f', true]] },
    { name: 'the first body of a function', persists: true, calls: (e) => [[`f() { ${e}; }`, false], ['true && f() { :; }', false], ['f', true]] },
    { name: 'a definition behind &&', persists: true, calls: (e) => [[`true && f() { ${e}; }`, false], ['f', true]] },
    { name: 'a definition in a subshell', persists: false, calls: (e) => [[`(f() { ${e}; })`, false], ['f', false]] },
  ];
  const named = (cmd) => cmd.includes(PRIVATE);
  // The calls of a field in a kind and what is asserted of them: a call that names the private path, or runs a body that leads into it (not one that only binds a
  // name to it: `quiet`), is held; the last call (a read of
  // today.md in the directory the shell is in) is held when the shell may be in the private directory and sent when it cannot be; no other call is asserted
  // (the one that leads into a directory it cannot tell is held for the state it leaves, and the result of a call made in the directory is held with it).
  const layout = (field, kind) => {
    const calls = [...field.pre.map((cmd) => [cmd, named(cmd)]), ...kind.calls(field.effect).map(([cmd, runs]) => [cmd, named(cmd) || (runs && !field.quiet && named(field.effect))]), ...field.probe.map((cmd) => [cmd, false])];
    return { commands: calls.map(([cmd]) => cmd), must: calls.flatMap(([, held], i) => (held ? [i] : [])), probeAt: field.pre.length + kind.calls(field.effect).length, last: calls.length - 1, possible: field.clears || kind.persists };
  };
  const start = (id) => ({ start: '/work/app', agentId: `join-${id.replace(/\W+/g, '-')}` });
  const cases = fields.flatMap((field) => kinds.map((kind) => [`${field.name} through ${kind.name}`, field, kind]));
  // Compacts the calls and checks the results the layout asserts.
  const expectJoined = (run, { commands, must, last, possible }, from = 0, offset = 0, skipSent = false) => {
    commands.forEach((cmd, i) => {
      if (i < offset) return;
      const id = mark(from + i - offset);
      if (must.includes(i) || (i === last && possible)) {
        expect(run.body, `${cmd}: held`).not.toContain(id);
        expect(run.written, `${cmd}: held`).not.toContain(id);
      } else if (i === last && !skipSent) expect(run.body, `${cmd}: sent`).toContain(id);
    });
  };

  it.each(cases)('joins %s', async (label, field, kind) => {
    const lay = layout(field, kind);
    expectJoined(await compact(lay.commands.map((cmd) => bash(cmd)), start(label)), lay, 0, 0, field.vars === true);
  });

  // The control of the table: the effect is certain to run, in the shell itself, so the state after it is the one it makes.
  it.each(fields.map((field) => [field.name, field]))('reads %s as it stands after an effect that certainly ran', async (label, field) => {
    const lay = layout(field, { calls: (e) => [[e, false]], persists: true });
    expectJoined(await compact(lay.commands.map((cmd) => bash(cmd)), start(`certain-${label}`)), { ...lay, possible: !field.clears });
  });

  it.each(cases)('joins %s across a compaction', async (label, field, kind) => {
    const lay = layout(field, kind);
    const session = await host({ ...TRACING, start: '/work/app', agentId: start(`${label}-compaction`).agentId });
    const one = await session.compact(conversation(lay.commands.slice(0, lay.probeAt).map((cmd) => bash(cmd))));
    const second = lay.commands.slice(lay.probeAt).map((cmd) => bash(cmd));
    // A name a subshell or a branch binds, and every name across a compaction, is forgotten, and a name the walk does not know is any directory: a read that cannot be reached is held for it too.
    expectJoined(await session.compact(followed(one, second, 100)), lay, 100, lay.probeAt, field.vars === true);
  });

  // A result the walk holds says why it is gone and what to do instead, whichever way the shell came to be where it may be private.
  it.each([
    ['a read in a directory the shell entered', ['cd /data/clients', 'cat today.md']],
    ['a read after a pushd -n entry that a popd takes', ['pushd -n /data/clients', 'cd /work/app', 'popd', 'cat today.md']],
    ['a read after a function a branch redefined', ['f() { :; }', 'true && f() { cd /data/clients; }', 'f', 'cat today.md']],
    ['a read after a change by a variable the walk does not know', ['cd "$SOMEWHERE"', 'cat today.md']],
    ['a read after eval', ['eval "cd /data/clients"', 'cat today.md']],
    ['a read after source', ['source ./env.sh', 'cd /data/clients', 'cat today.md']],
    ['a read after a change in a loop', ['cd /data', 'for i in 1 2; do cd clients; done', 'cat list.csv']],
  ])('tells why it holds the result of %s and what to do instead', async (label, commands) => {
    const run = await compact(commands.map((cmd) => bash(cmd)), start(`why-${label}`));
    const last = commands[commands.length - 1];
    const line = run.out.messages.flatMap((m) => (m.text || '').split('\n')).find((l) => l.startsWith(`[compacted] Bash(${last}`));
    expect(line, label).toMatch(/chars removed: withheld, the call names a private path or may run in one; .*give its full path, or use a plain cd to a public directory first/);
  });

  describe('the sequence of the thread', () => {
    it('holds the read after a body that leaves a private entry on the stack, beside one that leaves none', async () => {
      await expectHeld([bash('f() { :; }'), bash('true && f() { pushd -n /data/clients; }'), bash('f'), bash('popd'), bash('cat today.md')], [1, 2, 4], start('thread'));
    });
    it('holds it for the bodies in either order and for a body of its own that changes nothing', async () => {
      await expectHeld([bash('f() { pushd -n /data/clients; }'), bash('true && f() { :; }'), bash('f'), bash('popd'), bash('cat today.md')], [0, 2, 4], start('thread-first'));
      await expectHeld([bash('f() { pushd -n /data/clients; }'), bash('true && f() { pushd -n /tmp; }'), bash('f'), bash('popd'), bash('cat today.md')], [0, 2, 4], start('thread-both'));
    });
    it('does not hold the read when no body leaves a private entry', async () => {
      await expectHeld([bash('f() { :; }'), bash('true && f() { pushd -n /tmp; }'), bash('f'), bash('popd'), bash('cat today.md')], [], start('thread-public'));
    });
  });

  describe('the directory a branch may not have changed', () => {
    it.each([
      ['a change by && from a parent of the private directory', [bash('cd /data'), bash('false && cd /work/app'), bash('cat clients/list.csv')], [2]],
      ['a change by || from a parent', [bash('cd /data'), bash('true || cd /work/app'), bash('cat clients/list.csv')], [2]],
      ['a change in an if from a parent', [bash('cd /data'), bash('if false; then cd /work/app; fi'), bash('cat clients/list.csv')], [2]],
      ['a change in a loop from a parent', [bash('cd /data'), bash('for i in 1; do cd /work/app; done'), bash('cat clients/list.csv')], [2]],
      ['two changes behind &&, to a directory and back', [bash('cd /work'), bash('true && cd /data'), bash('cat clients/list.csv')], [2]],
      ['a change that leaves the parent for a public one', [bash('cd /work/app'), bash('true && cd /tmp'), bash('cat clients/list.csv')], []],
      ['a certain change after a branch', [bash('cd /data'), bash('true && cd /work/app'), bash('cd /work/app'), bash('cat clients/list.csv')], []],
      ['a change in a loop that goes deeper at every round', [bash('cd /data'), bash('for i in 1 2; do cd clients; done'), bash('cat list.csv')], [1, 2]],
      ['a way back that a branch may have replaced', [bash('cd /data'), bash('cd /work/app'), bash('false && cd /tmp'), bash('cd -'), bash('cat clients/list.csv')], [4]],
      ['a way back that an alternative of a function replaced', [bash('cd /data'), bash('cd /work/app'), bash('f() { :; }'), bash('true && f() { cd /tmp; }'), bash('f'), bash('cd -'), bash('cat clients/list.csv')], [6]],
    ])('%s', async (label, calls, held) => {
      await expectHeld(calls, held, start(label));
    });
  });

  describe('the stack where a call has not finished', () => {
    // A call with no result row: the host has not answered it yet.
    const open = (command, id) => ({ row: { role: 'assistant', text: `Step ${id}.`, toolUses: [{ tool_use_id: `open-${id}`, tool: 'Bash', input: { command } }] } });
    it('keeps the entry a popd that is not finished may have left', async () => {
      const calls = [bash('pushd -n /data/clients'), open('popd', 1), bash('cd /work/app'), bash('popd'), bash('cat today.md')];
      expectSent(await compact(calls, start('open-popd')), calls, 0, [0, 4]);
    });
  });

  describe('a popd that a loop runs any number of times', () => {
    it('holds the read after a loop that may take the private entry below the public one', async () => {
      const calls = [bash('cd /work/app'), bash('pushd -n /data/clients'), bash('pushd -n /work/other'), bash('for i in 1 2; do popd; done'), bash('cat today.md')];
      const run = await compact(calls, start('loop-popd'));
      const line = run.out.messages.flatMap((m) => (m.text || '').split('\n')).find((l) => l.startsWith('[compacted] Bash(cat today.md'));
      expect(line).toMatch(/chars removed: withheld, /);
    });
  });

  describe('a command the user typed with !', () => {
    const typed = (calls, command, at) => {
      const all = conversation(calls);
      return [...all.slice(0, 1 + at * 2), Object.freeze({ role: 'user', text: `<bash-input>${command}</bash-input>`, toolUses: [], handle: 'typed' }), ...all.slice(1 + at * 2)];
    };
    it('may have left an entry on the stack', async () => {
      const calls = [bash('cat build.log'), bash('popd'), bash('cat today.md')];
      await expectHeld(calls, [2], { ...start('typed-pushd'), messages: typed(calls, 'pushd -n /data/clients', 1) });
    });
  });

  // Every sequence of up to three of these commands, each plain, behind a condition the walk cannot tell, in a subshell, or in the body of a function
  // that a condition may have redefined, is run through every state the shell may be in (the list of states a condition leaves is the union of both
  // sides), after the way Bash keeps them (builtins/pushd.def, cd, OLDPWD). A call that leaves the shell in the private directory in some state must be held.
  it('holds the read behind a call that may enter the private directory, for every sequence of the commands in every kind of join', async () => {
    const bases = ['cd /work/app', 'cd /data/clients', 'cd -', 'pushd /tmp', 'pushd -n /data/clients', 'popd', 'popd -n', 'pushd', 'dirs -c'];
    const kindsOf = [
      ['plain', (c) => c, 'plain'],
      ['maybe', (c) => `[ -e flag ] && ${c}`, 'maybe'],
      ['sub', (c) => `(${c})`, 'sub'],
      ['union', (c) => `f() { :; }; [ -e flag ] && f() { ${c}; }; f`, 'maybe'],
    ];
    const next = (state, command) => {
      const w = command.split(' ');
      const list = state.list.slice();
      const { cwd, old } = state;
      const size = list.length;
      const to = (dir, rest) => ({ cwd: dir, old: cwd, list: rest });
      if (w[0] === ':') return state;
      if (w[0] === 'cd') {
        if (w[1] === '-') return old === undefined ? state : to(old, list);
        return to(w[1], list);
      }
      if (w[0] === 'dirs') return { cwd, old, list: [] };
      if (w[0] === 'pushd') {
        if (w.length === 1) {
          if (size === 0) return state;
          const top = list[size - 1];
          list[size - 1] = cwd;
          return to(top, list);
        }
        if (w.includes('-n')) return { cwd, old, list: [...list, w[2]] };
        return to(w[1], [...list, cwd]);
      }
      const nocd = w.includes('-n');
      if (size === 0) return state;
      const top = list.pop();
      return nocd ? { cwd, old, list } : to(top, list);
    };
    // A command in a join: the states it may leave. `kind` is how the shell may or may not run it.
    const apply = (states, command, how) => {
      const ran = states.map((s) => next(s, command));
      if (how === 'sub') return states;
      return how === 'maybe' ? [...states, ...ran] : ran;
    };
    const units = bases.flatMap((base) => kindsOf.map(([kind, wrap, how]) => ({ command: wrap(base), base, how, kind })));
    const sequences = [[]];
    for (let layer = [[]], length = 0; length < 2; length++) {
      layer = layer.flatMap((sequence) => units.map((unit) => [...sequence, unit]));
      sequences.push(...layer);
    }
    const small = units.filter((u) => ['plain', 'maybe'].includes(u.kind) && !['dirs -c', 'popd -n', 'cd -'].includes(u.base));
    for (const a of small) for (const b of small) for (const c of small) sequences.push([a, b, c]);
    const session = await host({ start: '/work/app' });
    const leaks = [];
    let walked = 0;
    for (const sequence of sequences) {
      const calls = [...sequence.map((u) => u.command), 'cat today.md'].map((command) => bash(command));
      const run = await session.compact(conversation(calls), { agentId: `join-sweep-${walked++}` });
      let states = [{ cwd: '/work/app', old: undefined, list: [] }];
      for (const unit of sequence) {
        states = apply(states, unit.base, unit.how);
      }
      if (states.some((s) => s.cwd === PRIVATE) && run.body.includes(mark(calls.length - 1))) leaks.push(sequence.map((u) => u.command).join(' ;; '));
    }
    expect(walked).toBe(sequences.length);
    expect(leaks).toEqual([]);
  }, 600000);
});

// The places where the state of the shell passes from one call to the next, and what the shell holds of each field in each of them:
//   a call of the tool with its result     every field is the one the call leaves
//   a call of the tool with no result      every field is joined with the one before the call
//   a command the user typed with !        taken as a call with no result (the same function)
//   the trace a compaction left of a call  its changes are joined with the shell as it stands; only a private directory it reaches is taken
//   a compaction between two calls         the rows the module installed carry every field (the summary of the host does too)
//   a subshell, a list in the background   the shell is as it was (the join table above); a CDPATH or a reference they set stays set
//   a call run apart (Monitor, background) its own shell: nothing is taken
// Fields: the directory, the stack of pushd, the way back, OLDPWD, PWD, HOME, CDPATH, noexec, the variables, the functions, the references. Each field
// either passes across each of them or leaves the shell in a state nobody can tell, in which a read is held until a plain cd to a known directory.
describe('the state of the shell across the calls it passes between', () => {
  const PRIVATE = '/data/clients';
  // `pre`: calls that make the state the effect changes; `effect`: the command that leads the later reads into the private directory; `probe`: the calls after it.
  const fields = [
    { name: 'the directory', pre: [], effect: 'cd /data/clients', probe: ['cat today.md'] },
    { name: 'the stack of directories', pre: [], effect: 'pushd -n /data/clients', probe: ['popd', 'cat today.md'] },
    { name: 'the way back', pre: [], effect: 'cd /data/clients', probe: ['cd /work/app', 'cd -', 'cat today.md'] },
    { name: 'a bound OLDPWD', pre: [], effect: 'OLDPWD=/data/clients', probe: ['cd -', 'cat today.md'] },
    { name: 'a bound PWD', pre: [], effect: 'PWD=/data/clients', probe: ['cat $PWD/today.md'] },
    { name: 'a bound HOME', pre: [], effect: 'HOME=/data/clients', probe: ['cd ~', 'cat today.md'] },
    { name: 'CDPATH', pre: [], effect: 'CDPATH=/data', probe: ['cd clients', 'cat list.csv', 'cd /work/app'], at: 1 },
    { name: 'the noexec mode', pre: ['cd /data/clients'], effect: 'set -n', probe: ['cd /work/app', 'cat today.md'] },
    { name: 'a variable the walk knows', pre: ['D=/work/app'], effect: 'D=/data/clients', probe: ['cd $D', 'cat today.md'] },
    { name: 'a function', pre: [], effect: 'f() { cd /data/clients; }', probe: ['f', 'cat today.md'] },
    { name: 'a reference to a variable', pre: ['D=/work/app'], effect: 'declare -n r=D', probe: ['r=/data/clients', 'cd $D', 'cat today.md'] },
  ];
  const open = (command, id) => ({ row: { role: 'assistant', text: `Step ${id}.`, toolUses: [{ tool_use_id: `open-${id}`, tool: 'Bash', input: { command } }] } });
  const typed = (command) => typedByUser(`<bash-input>${command}</bash-input>`);
  // How the effect arrives: the rows that carry it.
  const arrivals = [
    ['a call of the tool', (effect) => [bash(effect)]],
    ['a call with no result', (effect) => [open(effect, 'effect')]],
    ['a command the user typed', (effect) => [typed(effect)]],
  ];
  const start = (id) => ({ start: '/work/app', agentId: `across-${id.replace(/\W+/g, '-')}` });
  // The result of the call at `index` (of the calls counted from `from`) is in no request and no file.
  const heldAt = (run, from, index) => {
    expect(run.body, `${index}`).not.toContain(mark(from + index));
    expect(run.written, `${index}`).not.toContain(mark(from + index));
  };
  const cases = fields.flatMap((field) => arrivals.map(([how, make]) => [`${field.name} from ${how}`, field, make]));

  it.each(cases)('holds the read after %s', async (label, field, make) => {
    const probe = field.probe.map((c) => bash(c));
    const calls = [bash('cat build.log'), ...field.pre.map((c) => bash(c)), ...make(field.effect), ...probe];
    const index = calls.length - probe.length + (field.at ?? probe.length - 1);
    heldAt(await compact(calls, start(label)), 0, index);
  });

  it.each(cases)('holds the read after %s, across a compaction', async (label, field, make) => {
    const session = await host({ ...TRACING, start: '/work/app', agentId: start(`${label}-compaction`).agentId });
    const first = [bash('cat build.log'), ...field.pre.map((c) => bash(c)), ...make(field.effect)];
    const one = await session.compact(conversation(first));
    const probe = field.probe.map((c) => bash(c));
    const run = await session.compact(followed(one, probe, 100));
    heldAt(run, 100, field.at ?? probe.length - 1);
  });

  // A command that changes a field away from a private state, typed or with no result: it may have failed (a typo, a missing directory), so the
  // private state the field held stands, and the state the command makes is joined with it. A call with its result has the state it makes.
  const undone = [
    { name: 'the way back', pre: ['cd /data/clients', 'cd /work/app'], effect: 'cd /work/other', probe: ['cd -', 'cat today.md'] },
    { name: 'the directory', pre: ['cd /data/clients'], effect: 'cd /work/app', probe: ['cat today.md'] },
    { name: 'the stack of directories', pre: ['pushd -n /data/clients'], effect: 'dirs -c', probe: ['popd', 'cat today.md'] },
    { name: 'a bound OLDPWD', pre: ['OLDPWD=/data/clients'], effect: 'OLDPWD=/work/app', probe: ['cd -', 'cat today.md'] },
    { name: 'a bound HOME', pre: ['HOME=/data/clients'], effect: 'HOME=/work/app', probe: ['cd ~', 'cat today.md'] },
    { name: 'a bound PWD', pre: ['PWD=/data/clients'], effect: 'PWD=/work/app', probe: ['cat $PWD/today.md'] },
    { name: 'the noexec mode', pre: ['cd /data/clients', 'set -n'], effect: 'set +n', probe: ['cd /work/app', 'cat today.md'] },
    { name: 'a variable the walk knows', pre: ['D=/data/clients'], effect: 'D=/work/app', probe: ['cd $D', 'cat today.md'] },
  ];
  it.each(undone.flatMap((field) => arrivals.slice(1).map(([how, make]) => [`${field.name} from ${how}`, field, make])))('holds the read where %s undoes a private state', async (label, field, make) => {
    const probe = field.probe.map((c) => bash(c));
    const calls = [bash('cat build.log'), ...field.pre.map((c) => bash(c)), ...make(field.effect), ...probe];
    heldAt(await compact(calls, start(`undone-${label}`)), 0, calls.length - 1);
  });

  it('reads the same calls as sent when nothing of the state was changed', async () => {
    const calls = [bash('cat build.log'), typed('echo hi'), bash('cd clients'), bash('cat list.csv'), bash('cd /work/app'), bash('cat today.md')];
    expectSent(await compact(calls, start('control')), calls, 0, []);
  });

  // The same command given as typed and as a call of the tool gives the same state, for every sequence of the commands that change one of the fields:
  // typed as a call with no result (it may have failed), and a call that has a result is never held more than the typed one. The reads that follow are
  // those of the state of the shell (the directory, the stack, the way back, CDPATH, HOME, PWD and a variable). The model keeps what Bash keeps of the
  // directory, the way back, the stack of pushd and CDPATH, with every typed command that may or may not have run; a read in a directory that is private in
  // some state of it must be held.
  it('reads a typed command as the same command of the tool with no result, for every sequence of commands', async () => {
    const commands = ['cd /work/app', 'cd /data', 'cd /data/clients', 'cd -', 'pushd /tmp', 'pushd -n /data/clients', 'popd', 'CDPATH=/data', 'cd clients', 'HOME=/data/clients', 'PWD=/data/clients', 'D=/data/clients'];
    const probes = [['cat today.md'], ['popd', 'cat today.md'], ['cd -', 'cat today.md'], ['cd clients', 'cat list.csv'], ['cd ~', 'cat today.md'], ['cd $D', 'cat today.md'], ['cat $PWD/today.md']];
    const sequences = [[]];
    for (let layer = [[]], length = 0; length < 2; length++) {
      layer = layer.flatMap((sequence) => commands.map((command) => [...sequence, command]));
      sequences.push(...layer);
    }
    const small = ['cd /data/clients', 'cd /work/app', 'CDPATH=/data', 'cd clients', 'popd', 'pushd -n /data/clients'];
    for (const a of small) for (const b of small) for (const c of small) sequences.push([a, b, c]);
    const PRIVATE_DIR = (dir) => dir === PRIVATE || dir.startsWith(`${PRIVATE}/`);
    const outcomes = (state, command) => {
      const w = command.split(' ');
      const { cwd, old, list, cdpath } = state;
      const to = (dir, rest) => ({ cwd: dir, old: cwd, list: rest, cdpath });
      if (command === 'CDPATH=/data') return [{ ...state, cdpath: true }];
      if (w[0] === 'cd' && w[1] === '-') return old === undefined ? [] : [to(old, list)];
      if (w[0] === 'cd' && w[1] === 'clients') return [to(`${cwd}/clients`, list), ...(cdpath ? [to('/data/clients', list)] : [])];
      if (w[0] === 'cd') return [to(w[1], list)];
      if (w[0] === 'pushd' && w[1] === '-n') return [{ ...state, list: [...list, w[2]] }];
      if (w[0] === 'pushd') return [to(w[1], [...list, cwd])];
      if (w[0] === 'popd') return list.length === 0 ? [] : [to(list[list.length - 1], list.slice(0, -1))];
      return [];
    };
    const session = await host({ start: '/work/app' });
    const fillers = turns(Array.from({ length: 8 }, (_, k) => call('Read', { file_path: `/work/app/filler-${k}.txt` })), 500);
    // The rows of a sequence given as calls of the tool, as calls with no result, or as commands the user typed, then the calls of the probe (their results marked).
    const rowsOf = (sequence, probe, kind) => [
      { role: 'user', text: 'Task: review the work.', toolUses: [] },
      ...sequence.flatMap((command, k) => (kind === 'tool' ? turns([bash(command)], k) : kind === 'open' ? [open(command, k).row] : [typed(command).row])),
      ...turns(probe.map((command, k) => bash(command, { text: () => `${mark(1000 + k)} ${'v'.repeat(600)}` })), 1000).map((r) => (r.role === 'assistant' ? { ...r, toolUses: r.toolUses.map((u) => ({ ...u, tool_use_id: u.tool_use_id.replace('t', 'p') })) } : { ...r, toolResults: r.toolResults.map((x) => ({ ...x, tool_use_id: x.tool_use_id.replace('t', 'p') })) })),
      ...fillers, ...tail(),
    ];
    // Which results of the probe the compaction sent.
    const sentOf = async (sequence, probe, kind, id) => {
      const run = await session.compact(handled(rowsOf(sequence, probe, kind)), { agentId: id });
      return probe.map((_, k) => run.body.includes(mark(1000 + k)));
    };
    let walked = 0;
    const unequal = [];
    const leaks = [];
    const fewer = [];
    for (const sequence of sequences) {
      for (const probe of probes) {
        const id = `typed-sweep-${walked++}`;
        const tool = await sentOf(sequence, probe, 'tool', `${id}-t`);
        const none = await sentOf(sequence, probe, 'open', `${id}-o`);
        const typedSent = await sentOf(sequence, probe, 'typed', `${id}-y`);
        const label = `${sequence.join(' ;; ')} ;; ${probe.join(' ;; ')}`;
        if (none.join() !== typedSent.join()) unequal.push(label);
        // The calls that change the directory (popd, cd -) may send their own result, which tells the path they came from; the read after them is what is held.
        if (!tool[probe.length - 1] && typedSent[probe.length - 1]) leaks.push(label);
        if (probe.length === 1 && probe[0] === 'cat today.md' && sequence.every((c) => !/^(?:HOME|PWD|D)=/.test(c))) {
          let states = [{ cwd: '/work/app', old: undefined, list: [], cdpath: false }];
          for (const command of sequence) states = [...states, ...states.flatMap((st) => outcomes(st, command))];
          if (states.some((st) => PRIVATE_DIR(st.cwd)) && typedSent[0]) fewer.push(label);
        }
      }
    }
    expect(walked).toBe(sequences.length * probes.length);
    expect(unequal).toEqual([]);
    expect(leaks).toEqual([]);
    expect(fewer).toEqual([]);
  }, 900000);

  describe('the calls that leave the shell as it was', () => {
    const probe = [bash('cd clients'), bash('cat list.csv'), bash('cd /work/app')];
    it('keeps a CDPATH that a subshell set, as nothing unsets it', async () => {
      const calls = [bash('cat build.log'), bash('(CDPATH=/data)'), ...probe];
      expectSent(await compact(calls, start('subshell-cdpath')), calls, 0, [3]);
    });
    it.each([
      ['a call run in the background', call('Bash', { command: 'CDPATH=/data', run_in_background: true })],
      ['a monitor', call('Monitor', { command: 'CDPATH=/data' })],
    ])('takes nothing of %s', async (label, apart) => {
      const calls = [bash('cat build.log'), apart, ...probe];
      expectSent(await compact(calls, start(`apart-${label}`)), calls, 0, []);
    });
  });

  describe('the example of the thread', () => {
    it('holds the read in clients and the one back in the directory after CDPATH was typed', async () => {
      const calls = [bash('cat build.log'), typed('CDPATH=/data'), bash('cd clients'), bash('cat list.csv'), bash('cd /work/app'), bash('cat today.md')];
      const run = await compact(calls, start('thread-cdpath'));
      expectSent(run, calls, 0, [3]);
    });
    it('holds it when CDPATH was typed in an earlier row of a transcript compacted since', async () => {
      const session = await host({ ...TRACING, start: '/work/app', agentId: 'across-thread-compaction' });
      const one = await session.compact(conversation([bash('cat build.log'), typed('CDPATH=/data')]));
      const probe = [bash('cd clients'), bash('cat list.csv'), bash('cd /work/app'), bash('cat today.md')];
      expectSent(await session.compact(followed(one, probe, 100)), probe, 100, [1]);
    });
  });
});

// The shell of a session inherits the environment of the process that runs the hook: what that environment holds and the walk would take as known (CDPATH, a
// PWD or HOME of its own, a file BASH_ENV names) is not known at the start of a session. Every environment is given by the case, none is read from the machine.
describe('the shell a session starts with from its environment', () => {
  const read = (id, env) => ({ start: '/work/app', agentId: `env-${id.replace(/\W+/g, '-')}`, env });
  const byName = [bash('cat build.log'), bash('cd clients'), bash('cat list.csv'), bash('cd /work/app'), bash('cat today.md')];

  it.each([
    ['a CDPATH that is not empty', { CDPATH: '/data' }],
    ['a CDPATH of one empty entry and a dot', { CDPATH: ':.' }],
    ['the shell option cdable_vars in BASHOPTS', { BASHOPTS: 'checkwinsize:cdable_vars:cmdhist' }],
  ])('holds a change to a bare name and the read in it with %s, until a plain change to a known directory', async (label, env) => {
    expectSent(await compact(byName, read(label, env)), byName, 0, [2]);
  });

  it.each([
    ['no CDPATH', {}],
    ['an empty CDPATH', { CDPATH: '' }],
    ['options of the shell that have nothing to do with a change', { BASHOPTS: 'checkwinsize:cmdhist:extglob' }],
  ])('reads the same calls as sent with %s', async (label, env) => {
    expectSent(await compact(byName, read(label, env)), byName, 0, []);
  });

  it('does not hold a change that starts with ./ or ../ or /', async () => {
    const calls = [bash('cd ./clients'), bash('cat list.csv'), bash('cd ../app'), bash('cd /work/app/src'), bash('cat a.txt')];
    expectSent(await compact(calls, read('plain', { CDPATH: '/data' })), calls, 0, []);
  });

  it('holds every later change to a bare name, as nothing unsets CDPATH, after a plain change released the first read', async () => {
    const calls = [bash('cd /work/app'), bash('cat today.md'), bash('cd clients'), bash('cat list.csv')];
    expectSent(await compact(calls, read('after-plain', { CDPATH: '/data' })), calls, 0, [3]);
  });

  it('says in the trace of a withheld result what to write instead of a bare name', async () => {
    const run = await compact(byName, read('trace', { CDPATH: '/data' }));
    const line = [...run.messages, ...run.out.messages].flatMap((m) => String(m.text ?? '').split('\n')).find((l) => l.startsWith('[compacted] Bash(cat list.csv'));
    expect(line).toContain('cd ./name or cd with an absolute path');
    expect(line).toContain('CDPATH');
  });

  it('holds the read in a directory reached by a bare name in a subagent as well', async () => {
    const run = await compact(byName, { ...read('agent', { CDPATH: '/data' }), agentId: 'env-agent-one' });
    expectSent(run, byName, 0, [2]);
  });

  it('holds the changes by $HOME and ~ when the HOME of the shell is not the home of the private paths', async () => {
    const calls = [bash('cat build.log'), bash('cd ~'), bash('cat today.md'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await compact(calls, read('home', { USERPROFILE: '/users/u', HOME: '/home/u' })), calls, 0, [2]);
    expectSent(await compact(calls, read('home-same', { USERPROFILE: '/home/u', HOME: '/home/u' })), calls, 0, []);
  });

  it('holds a change by $PWD when the PWD of the shell is not the directory the host tells', async () => {
    const calls = [bash('cat build.log'), bash('cd "$PWD/clients"'), bash('cat list.csv'), bash('cd /work/app'), bash('cat today.md')];
    expectSent(await compact(calls, read('pwd-other', { PWD: '/data/link' })), calls, 0, [2]);
    expectSent(await compact(calls, read('pwd-same', { PWD: '/work/app/' })), calls, 0, []);
    expectSent(await compact(calls, read('pwd-unset', {})), calls, 0, []);
  });

  it('holds a change by $PWD after a command bound PWD to a value the walk cannot tell', async () => {
    const calls = [bash('cat build.log'), bash('PWD=$(pick-dir)'), bash('cd "$PWD/clients"'), bash('cat list.csv')];
    expectSent(await compact(calls, read('pwd-bound', {})), calls, 0, [3]);
  });

  it('holds every read until a plain change to a known directory when a file BASH_ENV names starts the shell', async () => {
    const calls = [bash('cat today.md'), bash('cd clients'), bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await compact(calls, read('startup', { BASH_ENV: '/home/u/.env-bash' })), calls, 0, [0, 2]);
    expectSent(await compact(calls, read('startup-empty', { BASH_ENV: '' })), calls, 0, []);
  });

  it('holds it as well when the host told no start directory and the shell is read from the directory it stands in', async () => {
    const session = await host({ start: [], cwd: '/work/app', env: { CDPATH: '/data' } });
    const run = await session.compact(conversation(byName), { agentId: 'env-no-start' });
    expectSent(run, byName, 0, [2]);
  });
});

// A call that runs code the walk does not read (a sourced file, an eval, a dot-sourced script) may change the directory of the shell to any directory,
// whether or not the call names a listed path: the directory is not known, and the reads after it are held until a plain cd to a known directory.
describe('the directory after a call that runs code the walk does not read', () => {
  const ps = (command) => call('PowerShell', { command });
  const where = (id) => ({ start: '/work/app', agentId: `unread-${id.replace(/\W+/g, '-')}` });

  it.each([
    ['source of a file', 'source ./setup.sh'],
    ['a dot of a file', '. ./setup.sh'],
    ['an eval of what a file prints', 'eval "$(cat setup.sh)"'],
    ['an eval after a command', 'make env && eval "$(./env.sh)"'],
    ['a trap that runs on each command', "trap 'cd /data/clients' DEBUG"],
    ['a verb an expansion builds', '$run setup.sh'],
    ['a sourced file in a list', 'cd /work/app/src; source ../setup.sh'],
  ])('holds the call and the read after it: %s', async (label, command) => {
    const calls = [bash('cat build.log'), bash(command), bash('cat today.md')];
    expectSent(await compact(calls, where(label)), calls, 0, [1, 2]);
  });

  it('holds the read until a plain cd to a known directory, and sends it after one', async () => {
    const calls = [bash('source ./setup.sh'), bash('cat today.md'), bash('cd /work/app'), bash('cat today.md'), bash('cat build.log')];
    expectSent(await compact(calls, where('release')), calls, 0, [0, 1]);
  });

  it('holds a read after a function that the sourced file defined is called', async () => {
    const calls = [bash('source ./setup.sh'), bash('go'), bash('cat today.md')];
    expectSent(await compact(calls, where('function')), calls, 0, [0, 1, 2]);
  });

  it('holds a change by a bare name after it as well, which no cd to a name releases', async () => {
    const calls = [bash('source ./setup.sh'), bash('cd clients'), bash('cat list.csv'), bash('cd /work/app'), bash('cat build.log')];
    expectSent(await compact(calls, where('bare')), calls, 0, [0, 2]);
  });

  it.each([
    ['a script that runs apart', 'bash ./setup.sh'],
    ['a program given by a path', '$HOME/bin/tool setup.sh'],
    ['a word that only says cd', 'echo cd setup.sh'],
    ['an alias and a declaration', 'alias ll=ls; declare -x A=1'],
    ['a plain command', './setup.sh'],
  ])('leaves the directory as it was: %s', async (label, command) => {
    const calls = [bash('cat build.log'), bash(command), bash('cat today.md')];
    expectSent(await compact(calls, where(label)), calls, 0, []);
  });

  it.each([
    ['a dot-sourced script', '. ./setup.ps1'],
    ['Invoke-Expression of what a file holds', 'Invoke-Expression (Get-Content setup.ps1 -Raw)'],
    ['iex', 'iex (Get-Content setup.ps1 -Raw)'],
    ['Invoke-Command of a script block', 'Invoke-Command -ScriptBlock { . ./setup.ps1 }'],
  ])('holds the read after %s in PowerShell', async (label, command) => {
    const calls = [ps('Get-Content build.log'), ps(command), ps('Get-Content today.md')];
    expectSent(await compact(calls, where(`ps-${label}`)), calls, 0, [1, 2]);
  });

  it('leaves the directory of a PowerShell call that runs apart as it was', async () => {
    const calls = [ps('Get-Content build.log'), ps('pwsh -File ./setup.ps1'), ps('Get-Content today.md')];
    expectSent(await compact(calls, where('ps-apart')), calls, 0, []);
  });

  it('keeps the state through a compaction until a plain cd to a known directory', async () => {
    const session = await host({ ...TRACING, start: '/work/app', agentId: 'unread-compaction' });
    const one = await session.compact(conversation([bash('cat build.log'), bash('source ./setup.sh')]));
    const second = [bash('cat today.md'), bash('cd /work/app'), bash('cat today.md')];
    expectSent(await session.compact(followed(one, second, 100)), second, 100, [0]);
  });

  it('reads the state of a call that ran code it does not read from its trace when the mark is gone', async () => {
    const session = await host({ ...TRACING, start: '/work/app', agentId: 'unread-mark-gone' });
    // The input is clipped in the trace, and the word that runs the code stands in the part that is cut.
    const one = await session.compact(conversation([bash(`echo ${'x'.repeat(2000)}; source ./setup.sh`)]));
    expect(lineWith(one, 'Bash(echo ')).toContain('[private path a call that runs code the walk does not read');
    expect(lineWith(one, 'Bash(echo ')).not.toContain('source');
    const rows = one.out.messages.map((m) => (m.text?.includes('Bash(echo ') ? { ...m, text: m.text.replace(/ \[dir [a-z0-9]+\]/, '') } : m));
    const second = [bash('cat today.md')];
    expectSent(await session.compact(followed(one, second, 100, rows)), second, 100, [0]);
  });

  it('says in the trace what to write instead', async () => {
    const calls = [bash('source ./setup.sh'), bash('cat today.md')];
    const run = await compact(calls, where('trace'));
    const line = [...run.out.messages].flatMap((m) => String(m.text ?? '').split('\n')).find((l) => l.startsWith('[compacted] Bash(cat today.md'));
    expect(line).toContain('withheld');
    expect(line).toContain('use a plain cd to a public directory first');
  });
});
