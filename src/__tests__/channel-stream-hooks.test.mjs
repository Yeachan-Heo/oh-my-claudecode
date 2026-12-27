/* global performance */
/**
 * Channel stream, hook side (scripts/lib/progress-draft.mjs and
 * scripts/channel-stream-hook.mjs). With OMC_CHANNEL_STREAM unset every hook
 * writes nothing. With it set, a turn appends JSON rows to the session's
 * progress.jsonl and leaves a pointer the reply daemon reads. Cases: flag
 * parsing, start and tool rows with redaction and the 120-character cut,
 * the 2 KB row cap, rotation at 256 KB, unsafe session ids, and the hook
 * entry for StopFailure runs as a subprocess.
 */
import { spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { channelStreamFlags, recordChannelStreamRow } from '../../scripts/lib/progress-draft.mjs';
import { secretsDir, setSecret } from '../../scripts/lib/secret-store.mjs';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const HOOK = join(ROOT, 'scripts', 'channel-stream-hook.mjs');

const SAVED = {};
const KEYS = ['OMC_CHANNEL_STREAM', 'OMC_HOME', 'OMC_STATE_DIR', 'TMUX_PANE'];

let base;
let proj;
let globalRoot;

beforeEach(() => {
  for (const key of KEYS) SAVED[key] = process.env[key];
  base = mkdtempSync(join(tmpdir(), 'channel-stream-hook-'));
  proj = join(base, 'project');
  mkdirSync(proj);
  globalRoot = join(base, 'home', 'state');
  process.env.OMC_HOME = join(base, 'home');
  process.env.OMC_STATE_DIR = join(base, 'omc-state');
  process.env.TMUX_PANE = '%7';
  delete process.env.OMC_CHANNEL_STREAM;
});

afterEach(() => {
  for (const key of KEYS) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
  rmSync(base, { recursive: true, force: true });
});

const enable = () => {
  process.env.OMC_CHANNEL_STREAM = 'progress,blocks,typing';
};

const pointerOf = (sid) => JSON.parse(readFileSync(join(globalRoot, 'channel-stream', `${sid}.json`), 'utf8'));

const rowsOf = (sid) => {
  const path = pointerOf(sid).progressPath;
  return readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
};

describe('channel stream flags', () => {
  it('reads the comma list and ignores names it does not know', () => {
    expect([...channelStreamFlags({ OMC_CHANNEL_STREAM: ' progress, typing,nope ' })].sort()).toEqual(['progress', 'typing']);
    expect(channelStreamFlags({}).size).toBe(0);
  });
});

describe('channel stream hook rows', () => {
  it('writes nothing while the switch is off', () => {
    expect(recordChannelStreamRow('UserPromptSubmit', { session_id: 's-off', cwd: proj }, proj)).toBe(false);
    expect(existsSync(join(base, 'omc-state'))).toBe(false);
    expect(existsSync(join(globalRoot, 'channel-stream'))).toBe(false);
  });

  it('appends a start row and leaves a pointer with the project, the pane and the transcript', () => {
    enable();
    const written = recordChannelStreamRow(
      'UserPromptSubmit',
      { session_id: 's-start', transcript_path: '/t/s-start.jsonl', cwd: proj },
      proj,
    );
    expect(written).toBe(true);
    const pointer = pointerOf('s-start');
    expect(pointer).toMatchObject({
      sessionId: 's-start',
      projectPath: proj,
      tmuxPaneId: '%7',
      transcriptPath: '/t/s-start.jsonl',
    });
    expect(pointer.progressPath.endsWith(join('sessions', 's-start', 'progress.jsonl'))).toBe(true);
    const rows = rowsOf('s-start');
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('start');
    expect(typeof rows[0].ts).toBe('string');
  });

  it('keeps the redacted tool argument and cuts it to 120 characters', () => {
    enable();
    recordChannelStreamRow(
      'PostToolUse',
      { session_id: 's-tool', cwd: proj, tool_name: 'Bash', tool_input: { command: 'echo sk-ant-api03-AAAABBBB' } },
      proj,
    );
    recordChannelStreamRow(
      'PostToolUse',
      { session_id: 's-tool', cwd: proj, tool_name: 'Bash', tool_input: { command: `ls ${'a'.repeat(300)}` } },
      proj,
    );
    const [redacted, long] = rowsOf('s-tool').slice(-2);
    expect(redacted).toMatchObject({ kind: 'tool', tool: 'Bash', arg: 'echo sk-****' });
    expect(long.arg).toHaveLength(120);
    expect(long.arg.startsWith('ls aaa')).toBe(true);
  });

  it('leaves a --user-data-dir flag unmasked by the --user rule', () => {
    enable();
    recordChannelStreamRow('PostToolUse', { session_id: 's-userdir', cwd: proj, tool_name: 'Bash', tool_input: { command: 'chrome --user-data-dir=C:/tmp/x' } }, proj);
    const [row] = rowsOf('s-userdir');
    expect(row.arg).toBe('chrome --user-data-dir=C:/tmp/x');
  });

  it('masks a token-shaped Bearer value in the end row of an assistant message', () => {
    enable();
    recordChannelStreamRow('Stop', { session_id: 's-bearer', cwd: proj, last_assistant_message: 'use Bearer 9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c now' }, proj);
    const [row] = rowsOf('s-bearer');
    expect(row).toMatchObject({ kind: 'end', text: 'use Bearer **** now' });
  });

  it('masks the secrets in a tool argument that the token rules do not match', () => {
    enable();
    const commands = [
      'curl -u admin:hunter2 https://example.test/',
      'export DB_URL=postgres://u:pw123@host/db',
      'mysql -pSECRET123 db',
      'API_TOKEN=abc123xyz node x.js',
      'git clone https://user:tok9@github.com/x/y',
    ];
    const secrets = ['hunter2', 'pw123', 'SECRET123', 'abc123xyz', 'tok9'];
    commands.forEach((command, i) => {
      const sid = `s-secret-${i}`;
      recordChannelStreamRow('PostToolUse', { session_id: sid, cwd: proj, tool_name: 'Bash', tool_input: { command } }, proj);
      const [row] = rowsOf(sid);
      expect(row.arg).not.toContain(secrets[i]);
    });
  });

  it('masks a quoted KEY=value secret in full and the -p password of a login command, even with a space', () => {
    enable();
    const commands = [
      'docker login -p haslo42 registry.example.test',
      'podman login -p "dwa slowa" registry.example.test',
      'mysql -p "dwa slowa" db',
      'sshpass -p "dwa slowa" ssh host',
      'PGPASSWORD="dwa slowa" psql -h db.example.test',
      "PGPASSWORD='dwa slowa' psql -h db.example.test",
    ];
    const secrets = ['haslo42', 'slowa', 'slowa', 'slowa', 'slowa', 'slowa'];
    commands.forEach((command, i) => {
      const sid = `s-login-${i}`;
      recordChannelStreamRow('PostToolUse', { session_id: sid, cwd: proj, tool_name: 'Bash', tool_input: { command } }, proj);
      const [row] = rowsOf(sid);
      expect(row.arg).not.toContain(secrets[i]);
    });
  });

  it('masks a KEY=value word in full, quoted or not, and reads a login line with a prefix, quotes or a continuation', () => {
    enable();
    const cases = [
      [String.raw`DB_PASSWORD="Zx9\"Qr7" ./deploy`, 'DB_PASSWORD=**** ./deploy'],
      [String.raw`DB_PASSWORD="a\"b c" cmd`, 'DB_PASSWORD=**** cmd'],
      [String.raw`DB_PASSWORD='it'\''sSecret' cmd`, 'DB_PASSWORD=**** cmd'],
      [String.raw`API_TOKEN="$PREFIX"hunter2 cmd`, 'API_TOKEN=**** cmd'],
      [String.raw`DB_PASSWORD="abc def cmd`, 'DB_PASSWORD=**** def cmd'],
      ['sudo docker login -p hunter2 reg', 'sudo docker login -p **** reg'],
      ['DOCKER_CONFIG=/tmp/d docker login -u a -p hunter2', 'DOCKER_CONFIG=/tmp/d docker login -u a -p ****'],
      ['docker --config /tmp/d login -p hunter2', 'docker --config /tmp/d login -p ****'],
      ['docker login -u a -p "x;y" reg', 'docker login -u a -p **** reg'],
      ["docker login -u a -p 'Pa&ss w0rd' reg", 'docker login -u a -p **** reg'],
      ['docker login -u "a|b" -p hunter2', 'docker login -u "a|b" -p ****'],
      ['docker login -u a \\\n  -p hunter2 reg', 'docker login -u a    -p **** reg'],
    ];
    cases.forEach(([command, masked], i) => {
      const sid = `s-mask-${i}`;
      recordChannelStreamRow('PostToolUse', { session_id: sid, cwd: proj, tool_name: 'Bash', tool_input: { command } }, proj);
      expect(rowsOf(sid)[0].arg).toBe(masked);
    });
  });

  it('masks a command with many quoted strings in linear time', () => {
    enable();
    const json = JSON.stringify(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, `v${i}`])));
    const commands = [`DATA='${json}' node run.js`, `docker --config '${json}' ps`];
    commands.forEach((command, i) => {
      const sid = `s-quoted-${i}`;
      const started = performance.now();
      recordChannelStreamRow('PostToolUse', { session_id: sid, cwd: proj, tool_name: 'Bash', tool_input: { command } }, proj);
      expect(performance.now() - started).toBeLessThan(2000);
      expect(rowsOf(sid)).toHaveLength(1);
    });
  });

  it('leaves the -p flag of a command that is not a login readable', () => {
    enable();
    const commands = ['mkdir -p src', 'docker run -p 80:80 mysql', 'docker run -p 80:80 nginx'];
    commands.forEach((command, i) => {
      const sid = `s-plain-${i}`;
      recordChannelStreamRow('PostToolUse', { session_id: sid, cwd: proj, tool_name: 'Bash', tool_input: { command } }, proj);
      expect(rowsOf(sid)[0].arg).toBe(command);
    });
  });

  it('masks the -p password of a login after quotes, an escape or a shell expansion, and leaves -p of other commands', () => {
    enable();
    const cases = [
      [String.raw`docker login -u a -p "a\"b c" reg`, 'docker login -u a -p **** reg'],
      [String.raw`docker login -u a -p 'it'\''sSecret' reg`, 'docker login -u a -p **** reg'],
      [String.raw`docker login -u a -p "$P"hunter2 reg`, 'docker login -u a -p **** reg'],
      ['docker run -p 80:80 nginx', 'docker run -p 80:80 nginx'],
      ['mkdir -p src', 'mkdir -p src'],
    ];
    cases.forEach(([command, expected], i) => {
      const sid = `s-login-p-${i}`;
      recordChannelStreamRow('PostToolUse', { session_id: sid, cwd: proj, tool_name: 'Bash', tool_input: { command } }, proj);
      expect(rowsOf(sid)[0].arg).toBe(expected);
    });
  });

  it('records a login that comes after 30 quoted options within a second', () => {
    enable();
    const options = Array.from({ length: 30 }, () => '--x "a b"').join(' ');
    const started = performance.now();
    recordChannelStreamRow('PostToolUse', { session_id: 's-options', cwd: proj, tool_name: 'Bash', tool_input: { command: `docker ${options} login -p hunter2 reg` } }, proj);
    recordChannelStreamRow('PostToolUse', { session_id: 's-options-ps', cwd: proj, tool_name: 'Bash', tool_input: { command: `docker ${options} ps` } }, proj);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(rowsOf('s-options-ps')[0].arg.startsWith('docker --x "a b"')).toBe(true);
  });

  it('masks a login that comes after 20 short options, within 120 characters', () => {
    enable();
    const options = ' -D'.repeat(20);
    recordChannelStreamRow('PostToolUse', { session_id: 's-short-options', cwd: proj, tool_name: 'Bash', tool_input: { command: `docker${options} login -p hunter2 reg` } }, proj);
    expect(rowsOf('s-short-options')[0].arg).toBe(`docker${options} login -p **** reg`);
  });

  it('caps every row at 2 KB even when the last assistant text is long', () => {
    enable();
    recordChannelStreamRow('Stop', { session_id: 's-end', cwd: proj, last_assistant_message: 'é'.repeat(5000) }, proj);
    const line = readFileSync(pointerOf('s-end').progressPath, 'utf8').trimEnd();
    expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(2048);
    const row = JSON.parse(line);
    expect(row.kind).toBe('end');
    expect(row.text.startsWith('ééé')).toBe(true);
  });

  it('rotates the progress file to progress.jsonl.1 once it reaches 256 KB', () => {
    enable();
    recordChannelStreamRow('UserPromptSubmit', { session_id: 's-rot', cwd: proj }, proj);
    const progressPath = pointerOf('s-rot').progressPath;
    writeFileSync(progressPath, `${'x'.repeat(256 * 1024)}\n`);
    recordChannelStreamRow('PostToolUse', { session_id: 's-rot', cwd: proj, tool_name: 'Read', tool_input: { file_path: '/a' } }, proj);
    expect(existsSync(`${progressPath}.1`)).toBe(true);
    expect(statSync(progressPath).size).toBeLessThan(2048);
    expect(rowsOf('s-rot').map((row) => row.kind)).toEqual(['tool']);
  });

  it('refuses a session id that is not a plain identifier', () => {
    enable();
    expect(recordChannelStreamRow('UserPromptSubmit', { session_id: '../escape', cwd: proj }, proj)).toBe(false);
    expect(existsSync(join(globalRoot, 'channel-stream'))).toBe(false);
  });
});

describe('channel stream hook entry', () => {
  const runHook = (payload, extraEnv = {}) => spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd: proj, ...payload }),
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });

  it('records an error row with the code for StopFailure', () => {
    enable();
    const failure = runHook({ hook_event_name: 'StopFailure', session_id: 's-hook', error: 'rate_limit' }, { OMC_CHANNEL_STREAM: 'progress' });
    expect(failure.status).toBe(0);
    expect(rowsOf('s-hook').map((row) => [row.kind, row.error])).toEqual([['error', 'rate_limit']]);
  });

  it('exits 0 with no output and writes nothing when the switch is off or stdin is empty', () => {
    const off = runHook({ hook_event_name: 'StopFailure', session_id: 's-off-hook' });
    expect(off.status).toBe(0);
    expect(off.stdout).toBe('');
    const empty = spawnSync(process.execPath, [HOOK], { input: '', encoding: 'utf8', env: { ...process.env, OMC_CHANNEL_STREAM: 'progress' } });
    expect(empty.status).toBe(0);
    expect(existsSync(join(globalRoot, 'channel-stream'))).toBe(false);
  });

  it('starts no child through run.cjs while the switch is off, and one when it is on', () => {
    const timing = join(base, 'jev');
    const viaRunner = (extraEnv) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'run.cjs'), HOOK], {
      input: JSON.stringify({ hook_event_name: 'StopFailure', session_id: 's-runner', cwd: proj }),
      encoding: 'utf8',
      env: { ...process.env, OMC_HOOK_TIMING: '1', OMC_JEV_LOG_DIR: timing, ...extraEnv },
    });
    const timingRows = () => (existsSync(join(timing, 'hook-timing.jsonl'))
      ? readFileSync(join(timing, 'hook-timing.jsonl'), 'utf8').trimEnd().split('\n')
      : []);

    expect(viaRunner({}).status).toBe(0);
    expect(timingRows()).toEqual([]);

    expect(viaRunner({ OMC_CHANNEL_STREAM: 'progress' }).status).toBe(0);
    expect(timingRows().filter((line) => line.includes('channel-stream-hook.mjs'))).toHaveLength(1);
  });
});

describe('channel stream hook registration', () => {
  const HOOKS_DOC = new URL('../../docs/HOOKS.md', import.meta.url);

  it('registers the channel stream hook under StopFailure and not under Interrupt', () => {
    const hooks = JSON.parse(readFileSync(new URL('../../hooks/hooks.json', import.meta.url), 'utf8')).hooks;
    const registered = (event) => (hooks[event] ?? []).some((entry) => entry.hooks.some((hook) => hook.args.some((arg) => arg.endsWith('channel-stream-hook.mjs'))));
    expect(registered('StopFailure')).toBe(true);
    expect(registered('Interrupt')).toBe(false);
  });

  it('the hooks reference documents StopFailure in the row of the stop-failure record', () => {
    const row = readFileSync(HOOKS_DOC, 'utf8').split('\n').find((line) => line.startsWith('| `OMC_JEV_STOP_FAILURE` |'));
    expect(row).toContain('`StopFailure`');
  });
});

describe('channel stream rows from the other hook scripts', () => {
  const runScript = (script, payload) => spawnSync(process.execPath, [join(ROOT, 'scripts', script)], {
    input: JSON.stringify({ cwd: proj, ...payload }),
    encoding: 'utf8',
    env: { ...process.env, OMC_CHANNEL_STREAM: 'progress' },
  });

  it('the keyword detector writes a start row on UserPromptSubmit', () => {
    runScript('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', session_id: 's-kw', prompt: 'hello there' });
    expect(rowsOf('s-kw').some((row) => row.kind === 'start')).toBe(true);
  });

  it('the post-tool verifier writes a tool row on PostToolUse', () => {
    runScript('post-tool-verifier.mjs', {
      hook_event_name: 'PostToolUse',
      session_id: 's-pt',
      tool_name: 'Bash',
      tool_input: { command: 'ls -la' },
      tool_response: { stdout: '' },
    });
    expect(rowsOf('s-pt').some((row) => row.kind === 'tool' && row.tool === 'Bash' && row.arg === 'ls -la')).toBe(true);
  });

  it('the post-tool verifier keeps a stored secret out of the progress row it writes', () => {
    const LIT = 'stored-literal-7f3a9c2e';
    setSecret(secretsDir(), { name: 'CHANNEL_LEAK_TEST', kind: 'env', value: LIT });
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    try {
      runScript('post-tool-verifier.mjs', {
        hook_event_name: 'PostToolUse',
        session_id: 's-secret',
        tool_name: 'Bash',
        tool_input: { command: `curl https://host/?t=${LIT}` },
        tool_response: { stdout: '' },
      });
    } finally {
      delete process.env.OMC_ENABLE_TOOLS;
    }
    expect(readFileSync(pointerOf('s-secret').progressPath, 'utf8')).not.toContain(LIT);
    expect(rowsOf('s-secret').some((row) => row.kind === 'tool' && row.arg.startsWith('curl https://host/?t='))).toBe(true);
  });

  it('persistent mode writes an end row on a plain stop', () => {
    runScript('persistent-mode.mjs', { hook_event_name: 'Stop', session_id: 's-plain', last_assistant_message: 'done' });
    expect(rowsOf('s-plain').some((row) => row.kind === 'end')).toBe(true);
  });

  it('persistent mode writes an end row when an early exit lets an aborted stop through', () => {
    runScript('persistent-mode.mjs', { hook_event_name: 'Stop', session_id: 's-abort', stop_reason: 'aborted', last_assistant_message: 'stopped' });
    expect(rowsOf('s-abort').some((row) => row.kind === 'end')).toBe(true);
  });
});
