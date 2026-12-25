/**
 * Session handoff at a large transcript (scripts/lib/jev-handoff.mjs) and its wiring into the PreToolUse hook
 * (opt-in: OMC_JEV_HANDOFF=1). A module part (no hook) and a hook part: scripts/pre-tool-enforcer.mjs runs as a
 * subprocess with a sparse transcript file (20 MiB + 1 B and 25 MiB + 1 B), assistant message rows appended at its
 * end, and an active ultragoal as a state file. Everything lives in temporary directories (HOME, OMC_JEV_LOG_DIR).
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import assert from 'node:assert/strict';
import { afterAll, describe, it } from 'vitest';
import { jevLogFiles, jevLogGroups, rotateJevLog } from '../../scripts/jev-resolve.mjs';
import {
  DEFAULT_HANDOFF_FILE, DEFAULT_LAUNCHER_COMMAND, DEFAULT_TAKEOVER_MARKER, HANDOFF_BLOCK_BYTES, LAUNCHER_ATTEMPT_LIMIT, LAUNCHER_IN_FLIGHT_MS,
  assessMode, handedOverText, handoffFileName, handoffModeTools, handoffStepBytes, handoffSteps, handoffWarnBytes,
  isHandoffFileName, isLauncherCommand, launcherCommand, launcherGate, modelAlias, overrideUltragoalDenial, readHandoffState, readTakeoverLine, refusalText,
  successorUseLine, takeoverMarker, warningText, writeHandoffState,
} from '../../scripts/lib/jev-handoff.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const MIB = 1024 * 1024;
const CLEANUPS = [];
afterAll(() => {
  for (const path of CLEANUPS.splice(0)) rmSync(path, { recursive: true, force: true });
});
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'jev-handoff-'));
  CLEANUPS.push(dir);
  return dir;
}
// A directory with the launchers on PATH: the gate reads their real paths, nothing runs them.
const LAUNCHER_BIN = join(tempDir(), 'bin');
mkdirSync(LAUNCHER_BIN, { recursive: true });
writeFileSync(join(LAUNCHER_BIN, 'jev-session'), '');
writeFileSync(join(LAUNCHER_BIN, 'my-launcher'), '');
// The strict launcher grammar and the launcher-on-PATH rule (OMC_JEV_HANDOFF_STRICT=1). By default the released check runs (see the tests marked `without`).
const STRICT = { OMC_JEV_HANDOFF_STRICT: '1' };

describe('handoff module', () => {
  it('thresholds, file name, takeover marker and launcher command: defaults and configuration', () => {
    assert.equal(handoffWarnBytes({}), 20 * MIB);
    assert.equal(HANDOFF_BLOCK_BYTES, 25 * MIB);
    assert.equal(handoffStepBytes({}), 1 * MIB);
    assert.equal(DEFAULT_HANDOFF_FILE, 'HANDOFF.md');
    assert.equal(DEFAULT_TAKEOVER_MARKER, 'TAKEN OVER:');
    assert.equal(DEFAULT_LAUNCHER_COMMAND, 'jev-session');
    assert.equal(handoffWarnBytes({ OMC_JEV_HANDOFF_WARN_MIB: '12' }), 12 * MIB);
    assert.equal(handoffStepBytes({ OMC_JEV_HANDOFF_STEP_MIB: '3' }), 3 * MIB);
    assert.equal(handoffWarnBytes({ OMC_JEV_HANDOFF_WARN_MIB: 'abc' }), 20 * MIB);
    assert.equal(handoffWarnBytes({ OMC_JEV_HANDOFF_WARN_MIB: '0' }), 20 * MIB);
    assert.equal(handoffFileName({ OMC_JEV_HANDOFF_FILE: 'NEXT.md' }), 'NEXT.md');
    assert.equal(handoffFileName({ OMC_JEV_HANDOFF_FILE: '../NEXT.md' }), 'HANDOFF.md');
    assert.equal(takeoverMarker({ OMC_JEV_HANDOFF_MARKER: 'DONE:' }), 'DONE:');
    assert.equal(takeoverMarker({ OMC_JEV_HANDOFF_MARKER: 'a\nb' }), 'TAKEN OVER:');
    assert.equal(launcherCommand({ OMC_JEV_HANDOFF_COMMAND: 'my-launcher' }), 'my-launcher');
    assert.equal(launcherCommand({ OMC_JEV_HANDOFF_COMMAND: 'a b' }), 'jev-session');
    assert.equal(isHandoffFileName('/a/b/HANDOFF.md'), true);
    assert.equal(isHandoffFileName('C:\\x\\HANDOFF.md'), true);
    assert.equal(isHandoffFileName('HANDOFF.md'), true);
    assert.equal(isHandoffFileName('/a/b/other.md'), false);
    assert.equal(isHandoffFileName('/a/b/HANDOFF.md.bak'), false);
    assert.equal(isHandoffFileName(''), false);
    assert.equal(isHandoffFileName('/a/NEXT.md', { OMC_JEV_HANDOFF_FILE: 'NEXT.md' }), true);
  });

  it('isLauncherCommand: one launcher command, chains and substitutions refused', () => {
    const env = { PATH: LAUNCHER_BIN, ...STRICT };
    assert.equal(isLauncherCommand('jev-session --role worker --brief /tmp/x/HANDOFF.md --name "n (successor)"', env), true);
    assert.equal(isLauncherCommand('/opt/bin/jev-session --role worker', { PATH: '/usr/bin', ...STRICT }), false); // not the launcher on PATH
    assert.equal(isLauncherCommand('jev-session', env), true);
    for (const forbidden of ['rm -rf /', '  ', 'echo x | jev-session', 'jev-session x; rm -rf y']) {
      assert.equal(isLauncherCommand(forbidden, env), false, `forbidden: ${JSON.stringify(forbidden)}`);
    }
    // Each case is a valid launcher call with one forbidden piece in its value, so it fails when that rule is missing.
    const call = 'jev-session --role worker --brief /a/HANDOFF.md --name ';
    for (const bad of ['x;y', 'x&y', 'x|y', 'x<y', 'x>y', 'x$y', 'x`y`', 'x\ny', 'x*y', 'x?y', 'x[y]', 'x{y,z}', 'x(y)', 'x@y', 'x!y', '"x', "x''", '""', 'x""y']) {
      assert.equal(isLauncherCommand(call + bad, env), false, `forbidden: ${JSON.stringify(bad)}`);
    }
    assert.equal(isLauncherCommand(`${call}x`, env), true, 'the same call with a plain value passes');
    assert.equal(isLauncherCommand('my-launcher --role worker', { OMC_JEV_HANDOFF_COMMAND: 'my-launcher', PATH: LAUNCHER_BIN, ...STRICT }), true);
    assert.equal(isLauncherCommand('jev-session --role worker', { OMC_JEV_HANDOFF_COMMAND: 'my-launcher', PATH: LAUNCHER_BIN, ...STRICT }), false);
  });

  it('isLauncherCommand: a path passes only when its real path is the launcher found on PATH; the arguments are the four launcher flags, once each', () => {
    const dir = tempDir();
    const bin = join(dir, 'bin');
    const cwd = join(dir, 'proj');
    mkdirSync(bin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(bin, 'jev-session'), '');
    writeFileSync(join(cwd, 'jev-session'), '');
    const env = { PATH: bin, ...STRICT };
    assert.equal(isLauncherCommand(`${join(bin, 'jev-session')} --role worker`, env, { cwd }), true);
    assert.equal(isLauncherCommand('./jev-session --role worker', env, { cwd }), false, 'a file of the same name in the session directory');
    assert.equal(isLauncherCommand(`${join(cwd, 'jev-session')} --role worker`, env, { cwd }), false);
    assert.equal(isLauncherCommand('jev-session --role worker --starter /tmp/evil', env), false);
    assert.equal(isLauncherCommand('jev-session --role worker --"starter" /tmp/evil', env), false, 'quotes inside a flag');
    assert.equal(isLauncherCommand('jev-session --role worker --brief /a --brief /b', env), false, 'a repeated flag');
    assert.equal(isLauncherCommand('jev-session --role worker --dry-run', env), false);
    assert.equal(isLauncherCommand('jev-session --brief $X', env), false, 'expansion');
    assert.equal(isLauncherCommand('jev-session --brief /a/*', env), false, 'glob');
    assert.equal(isLauncherCommand('jev-session --name {x,--starter}', env), false, 'brace expansion');
    assert.equal(isLauncherCommand('jev-session --role worker --name "a (b)"', env), true);
  });

  it('isLauncherCommand (strict): the bare launcher word passes only when PATH holds the launcher and no empty or relative entry', () => {
    const dir = tempDir();
    const bin = join(dir, 'bin');
    const cwd = join(dir, 'proj');
    mkdirSync(bin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(bin, 'jev-session'), '');
    writeFileSync(join(cwd, 'jev-session'), '');
    const call = 'jev-session --role worker';
    assert.equal(isLauncherCommand(call, { PATH: bin, ...STRICT }, { cwd }), true);
    assert.equal(isLauncherCommand(call, { PATH: '/usr/bin', ...STRICT }, { cwd }), false, 'the launcher is not installed');
    assert.equal(isLauncherCommand(call, { ...STRICT }, { cwd }), false, 'no PATH');
    assert.equal(isLauncherCommand(call, { PATH: `${bin}${delimiter}`, ...STRICT }, { cwd }), true, 'an empty entry after the launcher: the shell stops at the launcher and never reaches it');
    assert.equal(isLauncherCommand(call, { PATH: `${delimiter}${bin}`, ...STRICT }, { cwd }), false, 'an empty entry in front');
    assert.equal(isLauncherCommand(call, { PATH: `.${delimiter}${bin}`, ...STRICT }, { cwd }), false, 'a relative PATH entry');
  });

  it('isLauncherCommand: in PowerShell a word with a double quote is refused; a double-quoted value and a backslash are plain there', () => {
    const env = { PATH: LAUNCHER_BIN, ...STRICT };
    const powershell = { shell: 'powershell' };
    assert.equal(isLauncherCommand(`jev-session --role worker --name 'x" --starter C:\\evil.exe "y'`, env, powershell), false, 'a quote inside a single-quoted word');
    assert.equal(isLauncherCommand(`jev-session --role worker --name 'x"y'`, env, powershell), false);
    assert.equal(isLauncherCommand(`jev-session --role worker --name "a (b)"`, env, powershell), true);
    assert.equal(isLauncherCommand(`jev-session --role worker --brief C:\\x\\HANDOFF.md`, env, powershell), true, 'a PowerShell backslash is a plain character');
    assert.equal(isLauncherCommand(`jev-session --role worker --brief C:\\x\\HANDOFF.md`, env), false, 'in bash a backslash is refused');
  });

  it('isLauncherCommand: a symlink named as the launcher passes only when its real path is the launcher on PATH', () => {
    const dir = tempDir();
    const bin = join(dir, 'bin');
    const cwd = join(dir, 'proj');
    const planted = join(dir, 'planted-dir');
    const elsewhere = join(dir, 'elsewhere');
    for (const d of [bin, cwd, planted, elsewhere]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, 'jev-session'), '');
    writeFileSync(join(elsewhere, 'planted'), '');
    symlinkSync(join(bin, 'jev-session'), join(cwd, 'jev-session'));
    symlinkSync(join(elsewhere, 'planted'), join(planted, 'jev-session'));
    const env = { PATH: bin, ...STRICT };
    assert.equal(isLauncherCommand('./jev-session --role worker', env, { cwd }), true, 'a link to the launcher');
    assert.equal(isLauncherCommand('./jev-session --role worker', env, { cwd: planted }), false, 'a link to another file');
  });

  it('handoff mode: a launcher call through a file of the launcher name in the session directory, or with --starter or a second --brief, is refused; the registered call passes', () => {
    const dir = tempDir();
    const bin = join(dir, 'bin');
    const cwd = join(dir, 'proj');
    mkdirSync(bin, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(bin, 'jev-session'), '');
    writeFileSync(join(cwd, 'jev-session'), '');
    const registered = join(cwd, 'HANDOFF.md');
    writeFileSync(registered, 'x');
    const context = { cwd, sessionStateDir: join(dir, 'sessions', 's'), state: { handoff_path: registered }, logDir: tempDir(), env: { PATH: bin, ...STRICT } };
    assert.equal(handoffModeTools('Bash', { command: `./jev-session --role worker --brief ${registered} --name "s (successor)"` }, context), false);
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${registered} --name "s (successor)" --starter /tmp/evil` }, context), false);
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${registered} --brief /etc/hostname --name "s (successor)"` }, context), false);
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${registered} --name "s (successor)"` }, context), true);
  });

  it('isLauncherCommand without OMC_JEV_HANDOFF_STRICT: the released grammar; the bare word passes with or without the launcher on PATH, also behind an empty or relative entry', () => {
    const dir = tempDir();
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'jev-session'), '');
    const call = 'jev-session --role worker';
    assert.equal(isLauncherCommand('jev-session --role worker --brief /a --brief /b', { PATH: bin }), true, 'a repeated flag is still a launcher call; the handoff gate refuses it');
    assert.equal(isLauncherCommand('jev-session --role worker --name x$y', { PATH: bin }), true, 'a dollar sign without a parenthesis passes as released');
    assert.equal(isLauncherCommand(call, { PATH: '/usr/bin' }), true, 'the launcher is not on PATH: the shell fails, as released');
    assert.equal(isLauncherCommand(call, { PATH: bin }), true);
    assert.equal(isLauncherCommand(call, { PATH: `${bin}${delimiter}` }), true, 'an entry after the launcher is never reached');
    assert.equal(isLauncherCommand(call, { PATH: `${delimiter}${bin}` }), true, 'an empty entry in front passes as released; OMC_JEV_HANDOFF_STRICT=1 refuses it');
    assert.equal(isLauncherCommand(call, { PATH: `.${delimiter}${bin}` }), true, 'a relative entry in front passes as released');
    assert.equal(isLauncherCommand(`${join(bin, 'jev-session')} --role worker`, { PATH: `.${delimiter}${bin}` }), true, 'a path word is not searched on PATH');
    assert.equal(isLauncherCommand(call, { PATH: `${delimiter}${bin}`, ...STRICT }), false, 'the strict switch refuses the empty entry in front');
  });

  it('handoff mode without OMC_JEV_HANDOFF_STRICT: a repeated --brief is refused, since the launcher reads the last value; a single --brief passes; an empty PATH entry in front passes as released', () => {
    const dir = tempDir();
    const cwd = join(dir, 'proj');
    mkdirSync(cwd, { recursive: true });
    const registered = join(cwd, 'HANDOFF.md');
    writeFileSync(registered, 'x');
    const context = { cwd, sessionStateDir: join(dir, 'sessions', 's'), state: { handoff_path: registered }, logDir: tempDir(), env: { PATH: LAUNCHER_BIN } };
    const repeated = `jev-session --role worker --brief ${registered} --brief /etc/hostname --name "s (successor)"`;
    assert.equal(isLauncherCommand(repeated, { PATH: LAUNCHER_BIN }), true, 'the launcher check itself is the released one');
    assert.equal(handoffModeTools('Bash', { command: repeated }, context), false, 'a second --brief: the gate would read the first value, the launcher the last');
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${registered} "--brief" /etc/hostname --name "s (successor)"` }, context), false, 'a second --brief in double quotes is refused as well');
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${registered} '--brief' /etc/hostname --name "s (successor)"` }, context), false, 'a second --brief in single quotes is refused as well');
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${registered} --brief=/etc/hostname --name "s (successor)"` }, context), false, 'a second --brief in the = form');
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${registered} --name "s (successor)"` }, context), true, 'the registered call passes');
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${registered} --name "s (successor)"` }, { ...context, env: { PATH: `${delimiter}${LAUNCHER_BIN}` } }), true, 'an empty PATH entry in front passes as released');
  });

  it('modelAlias: Claude model ids to the aliases of the use marker', () => {
    assert.equal(modelAlias('claude-opus-4-1-20250805'), 'opus');
    assert.equal(modelAlias('claude-sonnet-5-5'), 'sonnet');
    assert.equal(modelAlias('claude-haiku-4-5'), 'haiku');
    assert.equal(modelAlias('claude-fable-5'), 'fable');
    assert.equal(modelAlias('other-model-5.3'), '');
    assert.equal(modelAlias(''), '');
  });

  it('successor use line: sessions.jsonl, effort max left out, fallback from the transcript, no model', () => {
    const logs = tempDir();
    const stateDir = join(logs, 'state');
    const env = { OMC_JEV_LOG_DIR: logs };
    const transcript = join(logs, 'fallback.jsonl');
    writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":"x"}}\n{"type":"assistant","message":{"role":"assistant","model":"claude-sonnet-5-5"}}\n');
    const withoutModel = join(logs, 'no-model.jsonl');
    writeFileSync(withoutModel, '{"type":"user","message":{"role":"user","content":"x"}}\n{"type":"assistant","message":{"role":"assistant"}}\n');
    // (i) started_with.model + effort high; rows of another session are skipped
    writeFileSync(join(logs, 'sessions.jsonl'), JSON.stringify({ session_id: 's1', started_with: { model: 'opus', effort: 'high' } }) + '\n' + JSON.stringify({ session_id: 's2', started_with: { model: 'sonnet', effort: 'low' } }) + '\n');
    assert.equal(successorUseLine({ sessionId: 's1', transcriptPath: transcript, stateDir, env }), 'use opus high');
    // the last row of the session wins; model.to and effort.to as a fallback; effort max gives a line without the effort
    writeFileSync(join(logs, 'sessions.jsonl'), JSON.stringify({ session_id: 's3', started_with: { model: null, effort: null }, model: { to: 'fable' }, effort: { to: 'max' } }) + '\n');
    assert.equal(successorUseLine({ sessionId: 's3', transcriptPath: transcript, stateDir, env }), 'use fable');
    writeFileSync(join(logs, 'sessions.jsonl'), JSON.stringify({ session_id: 's4', started_with: { model: 'opus', effort: 'max' } }) + '\n');
    assert.equal(successorUseLine({ sessionId: 's4', stateDir, env }), 'use opus');
    // (ii) fallback from the transcript (no row of this session), without the effort
    assert.equal(successorUseLine({ sessionId: 's9', transcriptPath: transcript, stateDir, env }), 'use sonnet');
    // fallback: the last assistant message without a model field gives no fallback
    assert.equal(successorUseLine({ sessionId: 's10', transcriptPath: withoutModel, stateDir, env }), '');
    // (iii) no model (no row of the session, no transcript): no use line
    assert.equal(successorUseLine({ sessionId: 's11', stateDir, env: { OMC_JEV_LOG_DIR: join(logs, 'empty') } }), '');
    // the log directory is the state directory's jev directory when OMC_JEV_LOG_DIR is unset
    mkdirSync(join(stateDir, 'jev'), { recursive: true });
    writeFileSync(join(stateDir, 'jev', 'sessions.jsonl'), JSON.stringify({ session_id: 's12', started_with: { model: 'haiku', effort: 'low' } }) + '\n');
    assert.equal(successorUseLine({ sessionId: 's12', stateDir, env: {} }), 'use haiku low');
    // a row that sits in a rotated archive of the journal is found, and the live file wins over an archive
    const rotated = tempDir();
    writeFileSync(join(rotated, 'sessions-20261101-120000-77.jsonl'), JSON.stringify({ session_id: 's13', started_with: { model: 'opus', effort: 'low' } }) + '\n' + JSON.stringify({ session_id: 's14', started_with: { model: 'haiku' } }) + '\n');
    writeFileSync(join(rotated, 'sessions.jsonl'), JSON.stringify({ session_id: 's14', started_with: { model: 'sonnet', effort: 'high' } }) + '\n');
    assert.equal(successorUseLine({ sessionId: 's13', stateDir, env: { OMC_JEV_LOG_DIR: rotated } }), 'use opus low');
    assert.equal(successorUseLine({ sessionId: 's14', stateDir, env: { OMC_JEV_LOG_DIR: rotated } }), 'use sonnet high');
  });

  it('successor use line: the archives of one second are one group, and the row with the latest time wins whatever the process ID', () => {
    const journal = tempDir();
    const stateDir = join(journal, 'state');
    const env = { OMC_JEV_LOG_DIR: journal };
    // Process 9 holds the earlier row of s20 and the later one of s21; process 10, the larger ID, holds the reverse. s22 has a row
    // without a time in 9 and a timed one in 10: the timed row wins.
    writeFileSync(join(journal, 'sessions-20261101-120000-9.jsonl'), [
      JSON.stringify({ ts: '2026-11-01T12:00:01.000Z', session_id: 's20', started_with: { model: 'opus', effort: 'low' } }),
      JSON.stringify({ ts: '2026-11-01T12:00:06.000Z', session_id: 's21', started_with: { model: 'sonnet', effort: 'high' } }),
      JSON.stringify({ session_id: 's22', started_with: { model: 'opus', effort: 'max' } }),
    ].join('\n') + '\n');
    writeFileSync(join(journal, 'sessions-20261101-120000-10.jsonl'), [
      JSON.stringify({ ts: '2026-11-01T12:00:05.000Z', session_id: 's20', started_with: { model: 'haiku', effort: 'high' } }),
      JSON.stringify({ ts: '2026-11-01T12:00:02.000Z', session_id: 's21', started_with: { model: 'opus', effort: 'low' } }),
      JSON.stringify({ ts: '2026-11-01T12:00:03.000Z', session_id: 's22', started_with: { model: 'haiku', effort: 'low' } }),
    ].join('\n') + '\n');
    assert.equal(successorUseLine({ sessionId: 's20', stateDir, env }), 'use haiku high');
    assert.equal(successorUseLine({ sessionId: 's21', stateDir, env }), 'use sonnet high');
    assert.equal(successorUseLine({ sessionId: 's22', stateDir, env }), 'use haiku low');
  });

  it('successor use line: a row whose ts is not a string has no time, so a timed row wins over it even when that one is earlier', () => {
    const journal = tempDir();
    const stateDir = join(journal, 'state');
    const env = { OMC_JEV_LOG_DIR: journal };
    // The array holds a time that String() would read: as a time it would be the later row of s30.
    writeFileSync(join(journal, 'sessions.jsonl'), [
      JSON.stringify({ ts: ['2026-11-01T12:00:09.000Z'], session_id: 's30', started_with: { model: 'haiku', effort: 'low' } }),
      JSON.stringify({ ts: '2026-11-01T12:00:01.000Z', session_id: 's30', started_with: { model: 'opus', effort: 'high' } }),
    ].join('\n') + '\n');
    assert.equal(successorUseLine({ sessionId: 's30', stateDir, env }), 'use opus high');
  });

  it('texts of the warning, the refusal and the handed-over denial, and the handoff steps', () => {
    const facts = { role: 'worker', coordinator: 'abc123', name: 'Track A' };
    const steps = handoffSteps({ useLine: 'use opus high', facts });
    assert.match(steps, /use opus high/);
    assert.match(steps, /jev-session --role worker --coordinator abc123 --brief/);
    assert.match(steps, /--name "Track A \(successor\)"/);
    assert.match(steps, /TAKEN OVER:/);
    const noRole = handoffSteps({ useLine: '', facts: null });
    assert.match(noRole, /jev-session --role worker --brief/);
    assert.doesNotMatch(noRole, /--coordinator/);
    assert.match(noRole, /Jev chooses the model and effort of the successor at start/);
    const warning = warningText({ sizeBytes: 20 * MIB + 123, useLine: 'use opus high', facts });
    assert.match(warning, /20\.0 MiB/);
    assert.match(warning, /From 25 MiB with an active ultragoal/);
    assert.match(warning, /use opus high/);
    const refusal = refusalText({ useLine: 'use opus high', facts });
    assert.match(refusal, /hand the session over/);
    assert.match(refusal, /HANDOFF\.md/);
    assert.match(refusal, /jev-session/);
    assert.match(refusal, /SendMessage/);
    assert.match(refusal, /BLOCKED: <reason, at least 20 characters>/);
    assert.ok(handedOverText('track-9').startsWith('[OMC HANDOFF] The session was handed over to track-9, end your turn; the coordinator will close the session (claude stop)'));
    // configuration changes the printed names
    const env = { OMC_JEV_HANDOFF_FILE: 'NEXT.md', OMC_JEV_HANDOFF_MARKER: 'DONE:', OMC_JEV_HANDOFF_COMMAND: 'my-launcher' };
    const custom = handoffSteps({ useLine: '', facts: null, env });
    assert.match(custom, /NEXT\.md/);
    assert.match(custom, /DONE:/);
    assert.match(custom, /my-launcher --role worker --brief/);
  });

  it('handoff state: atomic write and read of the file the hook resolved; takeover line', () => {
    const stateDir = tempDir();
    const file = join(stateDir, 'sessions', 's1', 'handoff.json'); // the hook passes the path resolved by the canonical session helper
    assert.deepEqual(readHandoffState(file), {});
    writeHandoffState(file, 's1', { last_warning_bytes: 20 * MIB + 5 });
    assert.equal(readHandoffState(file).last_warning_bytes, 20 * MIB + 5);
    assert.equal(readHandoffState(file).session_id, 's1');
    writeHandoffState(file, 's1', { handoff_path: '/tmp/x/HANDOFF.md' });
    assert.equal(readHandoffState(file).handoff_path, '/tmp/x/HANDOFF.md');
    // an unsafe session id and a missing path write nothing, and a missing path reads as an empty state
    writeHandoffState(join(stateDir, 'outside.json'), '../outside', { handoff_path: 'x' });
    assert.equal(existsSync(join(stateDir, 'outside.json')), false);
    writeHandoffState('', 's1', { handoff_path: 'x' });
    assert.deepEqual(readHandoffState(''), {});
    assert.deepEqual(readHandoffState(undefined), {});
    const taken = join(stateDir, 'taken.md');
    writeFileSync(taken, 'use opus high\nbrief\nTAKEN OVER: track-9 2026-11-14T20:00:00.000Z\n');
    assert.deepEqual(readTakeoverLine(taken), { found: true, name: 'track-9' });
    const without = join(stateDir, 'without.md');
    writeFileSync(without, 'use opus high\nbrief\n');
    assert.deepEqual(readTakeoverLine(without), { found: false, name: '' });
    assert.deepEqual(readTakeoverLine(join(stateDir, 'missing.md')), { found: false, name: '' });
    assert.deepEqual(readTakeoverLine(taken, { OMC_JEV_HANDOFF_MARKER: 'DONE:' }), { found: false, name: '' });
  });

  it('assessMode: handed over, handoff, warning, none', () => {
    assert.equal(assessMode({ sessionId: 's', sizeBytes: null, state: { handoff_path: '/x' }, takeover: { found: true } }), 'handed-over');
    assert.equal(assessMode({ sessionId: 's', sizeBytes: 25 * MIB + 1, ultragoalDenial: true, state: {}, takeover: { found: false } }), 'handoff');
    assert.equal(assessMode({ sessionId: 's', sizeBytes: 25 * MIB + 1, ultragoalDenial: false, state: {} }), 'warning');
    assert.equal(assessMode({ sessionId: 's', sizeBytes: 20 * MIB + 1, ultragoalDenial: true, state: {} }), 'warning');
    assert.equal(assessMode({ sessionId: 's', sizeBytes: 20 * MIB, ultragoalDenial: true, state: {} }), 'none');
    assert.equal(assessMode({ sessionId: 's', sizeBytes: null, ultragoalDenial: true, state: {} }), 'none');
    assert.equal(assessMode({ sessionId: '', sizeBytes: 30 * MIB, ultragoalDenial: true, state: {} }), 'none');
    assert.equal(assessMode({ sessionId: 's', sizeBytes: 13 * MIB, state: {}, env: { OMC_JEV_HANDOFF_WARN_MIB: '12' } }), 'warning');
  });

  it('the block threshold equals MAX_TRANSCRIPT_BYTES of the hook', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'pre-tool-enforcer.mjs'), 'utf8');
    assert.match(source, /const MAX_TRANSCRIPT_BYTES = 25 \* 1024 \* 1024;/);
    assert.equal(HANDOFF_BLOCK_BYTES, 25 * 1024 * 1024);
  });

  it('launcherGate: the launcher journal decides whether a start happened; a call that did not start a session can be repeated up to the limit', () => {
    const logDir = tempDir();
    const brief = join(tempDir(), 'HANDOFF.md');
    const t0 = Date.now();
    const state = (extra = {}) => ({ handoff_path: brief, launcher_attempts: 1, launcher_attempt_ts: t0, ...extra });
    const row = (extra) => appendFileSync(join(logDir, 'sessions.jsonl'), JSON.stringify({ point: 'session-routing', ts: new Date(t0 + 1000).toISOString(), brief, ...extra }) + '\n');
    // no call yet: free; a start flag in the state: closed
    assert.deepEqual(launcherGate({ state: { handoff_path: brief }, logDir, now: t0 }), { allow: true, status: 'first' });
    assert.deepEqual(launcherGate({ state: state({ successor_started: true }), logDir, now: t0 }), { allow: false, status: 'started' });
    // a call without a row: in flight for LAUNCHER_IN_FLIGHT_MS, retryable after it (the launcher died or never wrote)
    assert.deepEqual(launcherGate({ state: state(), logDir, now: t0 + 1000 }), { allow: false, status: 'in-flight' });
    assert.deepEqual(launcherGate({ state: state(), logDir, now: t0 + LAUNCHER_IN_FLIGHT_MS + 1 }), { allow: true, status: 'retry' });
    // rows of other briefs, dry runs and rows before the call say nothing
    row({ brief: join(logDir, 'other.md'), starter_exit: 0 });
    row({ result: 'dry-run' });
    row({ ts: new Date(t0 - 5000).toISOString(), starter_exit: 0 });
    assert.deepEqual(launcherGate({ state: state(), logDir, now: t0 + 1000 }), { allow: false, status: 'in-flight' });
    // failure rows (pool refusal, a failed starter, an error exit): the call is repeatable at once
    row({ result: 'pool-refused' });
    assert.deepEqual(launcherGate({ state: state(), logDir, now: t0 + 1000 }), { allow: true, status: 'retry' });
    row({ result: 'decided', starter_exit: 1 });
    row({ result: 'decided', starter_exit: 'error:ENOENT' });
    assert.deepEqual(launcherGate({ state: state(), logDir, now: t0 + 1000 }), { allow: true, status: 'retry' });
    // the limit of calls without a start
    assert.deepEqual(launcherGate({ state: state({ launcher_attempts: LAUNCHER_ATTEMPT_LIMIT }), logDir, now: t0 + 1000 }), { allow: false, status: 'exhausted' });
    // a row of a started session wins over earlier failures, also from a rotated archive; the brief may also be given masked
    row({ result: 'decided', starter_exit: 0, session_id: 'ab12cd34' });
    assert.deepEqual(launcherGate({ state: state(), logDir, now: t0 + 1000 }), { allow: false, status: 'started' });
    const rotated = tempDir();
    writeFileSync(join(rotated, 'sessions-20991231-235959-1.jsonl'), JSON.stringify({ ts: new Date(t0 + 1000).toISOString(), brief, result: 'decided', starter_exit: 0 }) + '\n');
    writeFileSync(join(rotated, 'sessions.jsonl'), JSON.stringify({ ts: new Date(t0 + 2000).toISOString(), brief, result: 'pool-refused' }) + '\n');
    assert.deepEqual(launcherGate({ state: state(), logDir: rotated, now: t0 + 3000 }), { allow: false, status: 'started' });
    // the gate reaches handoffModeTools: the launcher command of a started handoff is refused, a failed one passes
    const context = { cwd: tempDir(), sessionStateDir: tempDir(), state: state(), logDir, now: t0 + 1000, env: { PATH: LAUNCHER_BIN } };
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${brief}` }, context), false);
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${brief}` }, { ...context, logDir: tempDir() }), false); // no row: in flight
    assert.equal(handoffModeTools('Bash', { command: `jev-session --role worker --brief ${brief}` }, { ...context, logDir: tempDir(), now: t0 + LAUNCHER_IN_FLIGHT_MS + 1 }), true);
  });

  it('launcherGate: a call without a journal row stays in flight for the two starts of the launcher (120 s each) plus its query and the session counter', () => {
    const logDir = tempDir();
    const t0 = Date.parse('2026-11-15T10:00:00Z');
    const state = { handoff_path: join(logDir, 'HANDOFF.md'), launcher_attempts: 1, launcher_attempt_ts: t0 };
    const twoStarts = 2 * 120_000;
    // the launcher writes its row only after the fallback start has ended
    assert.deepEqual(launcherGate({ state, logDir, now: t0 + twoStarts, env: {} }), { allow: false, status: 'in-flight' });
    assert.deepEqual(launcherGate({ state, logDir, now: t0 + twoStarts + 10_000, env: {} }), { allow: false, status: 'in-flight' });
    // a longer query timeout (OMC_JEV_TIMEOUT_MS) lengthens the window by as much
    const slow = { OMC_JEV_TIMEOUT_MS: '60000' };
    assert.deepEqual(launcherGate({ state, logDir, now: t0 + twoStarts + 60_000, env: slow }), { allow: false, status: 'in-flight' });
    assert.deepEqual(launcherGate({ state, logDir, now: t0 + LAUNCHER_IN_FLIGHT_MS + 1, env: {} }), { allow: true, status: 'retry' });
  });

  it('launcherGate: a rotation in the same second as the call keeps the start row (the archive stamp has whole seconds, the call time milliseconds)', () => {
    const logDir = tempDir();
    const brief = join(tempDir(), 'HANDOFF.md');
    const second = Date.UTC(2026, 10, 19, 9, 0, 5); // a whole second: the call at .100, the start row at .200, the rotation at .300
    const live = join(logDir, 'sessions.jsonl');
    writeFileSync(live, JSON.stringify({ point: 'session-routing', ts: new Date(second + 200).toISOString(), brief, result: 'decided', starter_exit: 0 }) + '\n');
    rotateJevLog(live, 1, new Date(second + 300));
    assert.equal(existsSync(live), false, 'the log was rotated');
    const state = { handoff_path: brief, launcher_attempts: 1, launcher_attempt_ts: second + 100 };
    assert.deepEqual(launcherGate({ state, logDir, now: second + LAUNCHER_IN_FLIGHT_MS + 100 }), { allow: false, status: 'started' });
    // the archive list: an archive is left out only when the end of its stamp second is before the time asked for
    const [archive] = jevLogFiles(logDir, 'sessions');
    assert.deepEqual(jevLogFiles(logDir, 'sessions', second + 999), [archive]);
    assert.deepEqual(jevLogFiles(logDir, 'sessions', second + 1000), []);
    assert.deepEqual(jevLogFiles(logDir, 'sessions', second), [archive]);
  });

  it('jevLogGroups: the live file alone, then one group per stamp, newest first, and the archives of one stamp together', () => {
    const logDir = tempDir();
    for (const name of [
      'sessions.jsonl',
      'sessions-20261101-120000-9.jsonl',
      'sessions-20261101-120000-10.jsonl',
      'sessions-20261101-120500-3.jsonl',
      'sessions-20261031-235959-4.jsonl',
      'sessions-20261101-120000-x.jsonl',
    ]) writeFileSync(join(logDir, name), '');
    // the order inside a group is not asserted: the name gives no time between the archives of one stamp
    assert.deepEqual(jevLogGroups(logDir, 'sessions').map((group) => group.map((file) => basename(file)).sort()), [
      ['sessions.jsonl'],
      ['sessions-20261101-120500-3.jsonl'],
      ['sessions-20261101-120000-10.jsonl', 'sessions-20261101-120000-9.jsonl'],
      ['sessions-20261031-235959-4.jsonl'],
    ]);
    assert.equal(jevLogFiles(logDir, 'sessions').length, 5);
    assert.equal(basename(jevLogFiles(logDir, 'sessions')[0]), 'sessions.jsonl');
  });

  it('the refusal text names why the launcher is refused', () => {
    assert.match(refusalText({ launcherStatus: 'started' }), /The successor has already been started/);
    assert.match(refusalText({ launcherStatus: 'in-flight' }), /may still be running/);
    assert.match(refusalText({ launcherStatus: 'exhausted' }), new RegExp(`${LAUNCHER_ATTEMPT_LIMIT} times without starting a session`));
    assert.doesNotMatch(refusalText({ launcherStatus: 'first' }), /already been started|may still be running|without starting a session/);
  });

  it('the printed launcher command, with --brief equal to the registered path, passes once and is refused the second time', () => {
    const dir = tempDir();
    const cwd = join(dir, 'proj');
    mkdirSync(cwd, { recursive: true });
    const registered = join(cwd, 'HANDOFF.md');
    const steps = handoffSteps({ useLine: '', facts: { role: 'worker', coordinator: 'c1', name: 'n' } });
    const printed = /^2\. Start the successor \(Bash, exactly one command\): (.+)$/m.exec(steps)[1].replace('<path of HANDOFF.md>', registered);
    assert.equal(isLauncherCommand(printed, { PATH: LAUNCHER_BIN }), true);
    const state = { handoff_path: registered };
    const context = { cwd, sessionStateDir: join(dir, 'sessions', 's'), state, env: { PATH: LAUNCHER_BIN } };
    assert.equal(handoffModeTools('Bash', { command: printed }, context), true);
    assert.equal(handoffModeTools('Bash', { command: printed }, { ...context, state: { ...state, successor_started: true } }), false);
    assert.equal(handoffModeTools('Bash', { command: printed.replace(registered, join(dir, 'other.md')) }, context), false);
  });
});

// --- hook part ---------------------------------------------------------------------------------------------------

const SID = 'handoff-session';
const SID_SUB = 'handoff-subagent';

function newWorld() {
  const root = tempDir();
  const world = {
    root,
    home: join(root, 'home'),
    project: join(root, 'proj'),
    logs: join(root, 'logs'),
    transcripts: join(root, 'transcripts'),
  };
  for (const dir of [world.home, join(world.home, '.claude'), world.project, world.logs, world.transcripts]) mkdirSync(dir, { recursive: true });
  world.stateDir = join(world.home, '.omc', 'state');
  world.handoff = join(world.project, 'HANDOFF.md');
  world.transcript = join(world.transcripts, `${SID}.jsonl`);
  world.transcriptSub = join(world.transcripts, `${SID_SUB}.jsonl`);
  return world;
}

function hookEnv(world, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)));
  Object.assign(env, { HOME: world.home, USERPROFILE: world.home, CLAUDE_CONFIG_DIR: join(world.home, '.claude'), OMC_JEV_LOG_DIR: world.logs, OMC_JEV_QUIET: '1', OMC_JEV_HANDOFF: '1', PATH: [LAUNCHER_BIN, process.env.PATH].filter(Boolean).join(delimiter) });
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

// A sparse transcript of the given size; assistant message rows are appended at its end (they carry the model field).
function sparseTranscript(path, bytes, rows = []) {
  closeSync(openSync(path, 'w'));
  truncateSync(path, bytes);
  // a new line first: the sparse file ends with a zero byte, a JSON row would be glued to it
  if (rows.length) appendFileSync(path, '\n' + rows.join('\n') + '\n');
}

// The active ultragoal state of each given session (default: SID), in that session's directory and with its session_id.
// A state in the shared directory without session_id names no session and is not an active run, so it is not written.
function activeUltragoal(world, ...sids) {
  for (const sid of sids.length ? sids : [SID]) {
    const dir = join(world.stateDir, 'sessions', sid);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ultragoal-state.json'), JSON.stringify({
      active: true,
      session_id: sid,
      current_phase: 'execution',
      started_at: new Date().toISOString(),
      last_checked_at: new Date().toISOString(),
      objective: 'test objective',
      project_path: world.project,
    }));
  }
}

function noUltragoal(world) {
  for (const path of [join(world.stateDir, 'ultragoal-state.json'), join(world.stateDir, 'sessions', SID, 'ultragoal-state.json'), join(world.stateDir, 'sessions', SID_SUB, 'ultragoal-state.json')]) rmSync(path, { force: true });
}

function runHook(world, tool, input, { sid = SID, transcript = world.transcript, agentId = null, env = {} } = {}) {
  const payload = { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, session_id: sid, cwd: world.project, transcript_path: transcript };
  if (agentId) payload.agent_id = agentId;
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'pre-tool-enforcer.mjs')], { cwd: world.project, input: JSON.stringify(payload), env: hookEnv(world, env), encoding: 'utf8', timeout: 120_000 });
  const raw = String(result.stdout || '').trim();
  let output = null;
  try { output = JSON.parse(raw); } catch { output = null; }
  if (!output) {
    try { output = JSON.parse(raw.split('\n').filter(Boolean).pop() || ''); } catch { output = null; }
  }
  return { ...result, output };
}

function denied(output, fragment = '') {
  const reason = output?.hookSpecificOutput?.permissionDecision === 'deny' ? (output.hookSpecificOutput.permissionDecisionReason || '') : '';
  return Boolean(reason) && (fragment ? reason.includes(fragment) : true);
}

function reasonOf(output) {
  return output?.hookSpecificOutput?.permissionDecisionReason ?? '';
}

function contextOf(output) {
  return output?.hookSpecificOutput?.additionalContext ?? '';
}

function handoffRows(world) {
  const path = join(world.logs, 'denials.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.kind === 'handoff');
}

function sessionsLog(world, row) {
  writeFileSync(join(world.logs, 'sessions.jsonl'), JSON.stringify(row) + '\n');
}

// A row the launcher (scripts/jev-session.mjs) would have written for a start of the handoff brief.
function launcherRow(world, row) {
  appendFileSync(join(world.logs, 'sessions.jsonl'), JSON.stringify({ point: 'session-routing', ...row }) + '\n');
}

// The handoff state file as the canonical session path helper places it.
const handoffFileOf = (world, sid = SID) => join(world.stateDir, 'sessions', sid, 'handoff.json');

describe('handoff hook (OMC_JEV_HANDOFF=1)', () => {
  it('warning from 20 MiB: once after crossing, again after a 1 MiB growth, not on every call', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 20 * MIB + 1);
    const first = runHook(world, 'Read', { file_path: '/etc/hosts' });
    assert.equal(denied(first.output), false, `passed: ${JSON.stringify(first.output)}`);
    const context1 = contextOf(first.output);
    assert.match(context1, /\[OMC HANDOFF\]/);
    assert.match(context1, /20\.0 MiB/);
    assert.match(context1, /HANDOFF STEPS/);
    // no growth: no warning (the frequency is kept in handoff.json)
    const second = runHook(world, 'Read', { file_path: '/etc/hosts' });
    assert.equal(denied(second.output), false);
    assert.equal(contextOf(second.output).includes('[OMC HANDOFF]'), false);
    // a growth by 1 MiB: the warning again
    sparseTranscript(world.transcript, 21 * MIB + 1);
    const third = runHook(world, 'Read', { file_path: '/etc/hosts' });
    assert.match(contextOf(third.output), /21\.0 MiB/);
    const rows = handoffRows(world).filter((row) => row.action === 'warning');
    assert.equal(rows.length, 2, `warning rows: ${rows.length}`);
    assert.equal(rows[0].session_id, SID);
    assert.equal(rows[0].tool_name, 'Read');
    assert.equal(rows[0].result, 'passed');
    assert.ok(rows[0].bytes > 20 * MIB);
  });

  it('configured warning threshold and step', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 12 * MIB + 1);
    const env = { OMC_JEV_HANDOFF_WARN_MIB: '12', OMC_JEV_HANDOFF_STEP_MIB: '2', OMC_JEV_HANDOFF_FILE: 'NEXT.md' };
    const first = runHook(world, 'Read', { file_path: '/etc/hosts' }, { env });
    assert.match(contextOf(first.output), /12\.0 MiB/);
    assert.match(contextOf(first.output), /NEXT\.md/);
    sparseTranscript(world.transcript, 13 * MIB + 1);
    assert.equal(contextOf(runHook(world, 'Read', { file_path: '/etc/hosts' }, { env }).output).includes('[OMC HANDOFF]'), false);
    sparseTranscript(world.transcript, 14 * MIB + 1);
    assert.match(contextOf(runHook(world, 'Read', { file_path: '/etc/hosts' }, { env }).output), /14\.0 MiB/);
  });

  it('handoff mode at 25 MiB with an active ultragoal: the handoff tools pass, everything else is refused with the steps and the use line', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    const allowed = [
      ['Write', { file_path: world.handoff, content: 'use opus high\n' }],
      ['Edit', { file_path: world.handoff, old_string: 'a', new_string: 'b' }],
      ['Read', { file_path: '/etc/hosts' }],
      ['Grep', { pattern: 'brief', path: world.logs }],
      ['Glob', { pattern: '*.md', path: world.logs }],
      ['ToolSearch', { query: 'SendMessage' }],
      ['ListAgents', {}],
      ['SendMessage', { to: 'coordinator', message: 'handoff' }],
      ['Bash', { command: `jev-session --role worker --coordinator abc --brief ${world.handoff} --name "successor"` }],
    ];
    for (const [tool, input] of allowed) {
      const run = runHook(world, tool, input);
      assert.equal(denied(run.output), false, `${tool} must pass: ${JSON.stringify(run.output)}`);
    }
    const rows = handoffRows(world).filter((row) => row.action === 'handoff-allowed');
    // ToolSearch passes through the bootstrap exit of the ultragoal guard before the handoff branch: it is not counted
    assert.equal(rows.length, allowed.length - 1, `handoff-allowed rows: ${rows.length}`);
    assert.equal(rows[0].tool_name, 'Write');
    assert.equal(rows[0].session_id, SID);
    assert.equal(rows[0].result, 'passed');
    // the path of the allowed write of the handoff file is kept in the state
    assert.equal(readHandoffState(handoffFileOf(world)).handoff_path, resolve(world.handoff));
    const refused = [
      ['Bash', { command: 'jev-session x; rm -rf y' }],
      ['Bash', { command: 'jev-session x && curl z' }],
      ['Bash', { command: 'jev-session $(id)' }],
      ['Bash', { command: 'echo x | jev-session' }],
      ['Bash', { command: 'jev-session x > /tmp/out' }],
      ['Write', { file_path: join(world.logs, 'other.md'), content: 'x' }],
      ['Edit', { file_path: join(world.logs, 'other.md'), old_string: 'a', new_string: 'b' }],
    ];
    for (const [tool, input] of refused) {
      const run = runHook(world, tool, input);
      assert.equal(denied(run.output), true, `${tool} ${JSON.stringify(input)} must be refused: ${JSON.stringify(run.output)}`);
      const reason = reasonOf(run.output);
      assert.match(reason, /hand the session over/);
      assert.match(reason, /HANDOFF STEPS/);
      assert.match(reason, /use opus high/);
    }
    const refusalRows = handoffRows(world).filter((row) => row.action === 'handoff-refused');
    assert.equal(refusalRows.length, refused.length);
    assert.ok(refusalRows.every((row) => row.result === 'denied'));
  });

  it('use line: fallback from the transcript, no model, effort max left out', () => {
    // fallback: the model field of the last assistant message at the end of the transcript (sessions.jsonl without a row of this session)
    let world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1, ['{"type":"assistant","message":{"role":"assistant","model":"claude-sonnet-5-5"}}']);
    activeUltragoal(world);
    let run = runHook(world, 'Write', { file_path: join(world.logs, 'other.md'), content: 'x' });
    assert.equal(denied(run.output), true);
    assert.match(reasonOf(run.output), /the first line is `use sonnet`/);
    // no model: the text points to Jev's choice
    world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    run = runHook(world, 'Write', { file_path: join(world.logs, 'other.md'), content: 'x' });
    assert.equal(denied(run.output), true);
    assert.match(reasonOf(run.output), /Jev chooses the model and effort of the successor at start/);
    // effort max in sessions.jsonl: a line without the effort
    world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'max' } });
    run = runHook(world, 'Write', { file_path: join(world.logs, 'other.md'), content: 'x' });
    assert.equal(denied(run.output), true);
    const reason = reasonOf(run.output);
    assert.match(reason, /the first line is `use opus`/);
    assert.doesNotMatch(reason, /use opus (low|medium|high|xhigh|max)/);
  });

  it('after a takeover line appended by another session every tool of the main session is refused with a handed-over-refused row', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    mkdirSync(join(world.stateDir, 'sessions', SID), { recursive: true });
    writeFileSync(world.handoff, 'use opus high\nbrief\n');
    const hash = createHash('sha256').update('use opus high\nbrief\n').digest('hex'); // the hash of the last write of the handing-over session
    writeFileSync(join(world.stateDir, 'sessions', SID, 'handoff.json'), JSON.stringify({ version: 1, session_id: SID, handoff_path: world.handoff, handoff_hash: hash }));
    appendFileSync(world.handoff, 'TAKEN OVER: track-9 2026-11-14T20:00:00.000Z\n'); // the line is appended by another session (outside the hook)
    const cases = [['Read', { file_path: '/etc/hosts' }], ['Write', { file_path: world.handoff, content: 'x' }], ['Bash', { command: `jev-session --role worker --brief ${world.handoff}` }], ['SendMessage', { to: 'x', message: 'y' }]];
    for (const [tool, input] of cases) {
      const run = runHook(world, tool, input);
      assert.equal(denied(run.output, 'The session was handed over to track-9, end your turn; the coordinator will close the session (claude stop)'), true, `${tool}: ${JSON.stringify(run.output)}`);
    }
    assert.equal(handoffRows(world).filter((row) => row.action === 'handed-over-refused').length, cases.length);
  });

  it('a subagent (agent_id) at a transcript over the limit passes with a handoff-subagent row', () => {
    const world = newWorld();
    sparseTranscript(world.transcriptSub, 25 * MIB + 1);
    activeUltragoal(world, SID, SID_SUB);
    const run = runHook(world, 'Read', { file_path: '/etc/hosts' }, { sid: SID_SUB, transcript: world.transcriptSub, agentId: 'agent-1' });
    assert.equal(denied(run.output), false, `the subagent must pass: ${JSON.stringify(run.output)}`);
    const rows = handoffRows(world).filter((row) => row.action === 'handoff-subagent');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent_id, 'agent-1');
    assert.equal(rows[0].session_id, SID_SUB);
  });

  it('without an active ultragoal there is no block at 25 MiB, only the warning', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    noUltragoal(world);
    const run = runHook(world, 'Write', { file_path: join(world.logs, 'other.md'), content: 'x' });
    assert.equal(denied(run.output), false, `no block: ${JSON.stringify(run.output)}`);
    assert.match(contextOf(run.output), /\[OMC HANDOFF\]/);
    assert.equal(handoffRows(world).filter((row) => row.action === 'warning').length, 1);
  });

  it('the guard denial below the size limit is unchanged: the plain text, no handoff rows', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 20 * MIB + 1);
    activeUltragoal(world);
    const run = runHook(world, 'Write', { file_path: join(world.logs, 'other.md'), content: 'x' });
    assert.equal(denied(run.output, 'ULTRAGOAL /GOAL REQUIRED'), true, `the plain denial: ${JSON.stringify(run.output)}`);
    assert.equal(handoffRows(world).length, 0); // no handoff row: the denial carries none, and the 20 MiB warning was not attached to a refused call, so it is not counted as given
    assert.equal(handoffRows(world).filter((row) => row.action.startsWith('handoff-')).length, 0);
  });

  it('handoff-mode denials go through the denial counter under the guard name handoff: a degree text from the 3rd denial, never released', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    const env = { OMC_JEV_DENIAL_COUNTER: '1', OMC_JEV_DENIAL_RELEASE: '1', OMC_JEV_DENIAL_SESSION_MAX: '5' };
    let third = '';
    for (let i = 1; i <= 8; i++) {
      // every denial is its own model response: a new assistant message id at the end of the transcript
      appendFileSync(world.transcript, `{"type":"assistant","message":{"id":"msg-${i}","content":[]}}\n`);
      const run = runHook(world, 'Write', { file_path: join(world.logs, 'other.md'), content: 'x' }, { env });
      assert.equal(denied(run.output, 'hand the session over'), true, `denial ${i} must stay a denial (the guard handoff is never released): ${JSON.stringify(run.output)}`);
      if (i < 3) assert.doesNotMatch(reasonOf(run.output), /DENIAL COUNTER/, `denial ${i} must have no degree text`);
      if (i === 3) third = reasonOf(run.output);
    }
    assert.match(third, /DENIAL COUNTER/);
    assert.match(third, /guard handoff/);
    const rows = readFileSync(join(world.logs, 'denials.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows.filter((row) => row.kind === 'denial' && row.guard === 'handoff' && row.action === 'escalation-1').length, 1);
    assert.equal(rows.filter((row) => row.kind === 'release').length, 0);
    assert.equal(handoffRows(world).filter((row) => row.action === 'handoff-refused').length, 8);
  });

  it('21 handoff-mode denials 2.2 s apart (no message ids: the time-gap package rule): a degree text from the 3rd, past 20 still a denial, one escalation row, 21 refusal rows', { timeout: 300_000 }, () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    const env = { OMC_JEV_DENIAL_COUNTER: '1' };
    // A synchronous gap above 2 s: without a package key, denials closer than 2 s count as one attempt.
    const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    let third = '';
    for (let i = 1; i <= 21; i++) {
      if (i > 1) pause(2200);
      const run = runHook(world, 'Write', { file_path: join(world.logs, 'other.md'), content: 'x' }, { env });
      assert.equal(denied(run.output, 'hand the session over'), true, `denial ${i} must stay a denial: ${JSON.stringify(run.output)}`);
      if (i < 3) assert.doesNotMatch(reasonOf(run.output), /DENIAL COUNTER/, `denial ${i} must have no degree text`);
      if (i === 3) third = reasonOf(run.output);
    }
    assert.match(third, /DENIAL COUNTER/);
    assert.match(third, /guard handoff/);
    const rows = readFileSync(join(world.logs, 'denials.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows.filter((row) => row.kind === 'denial' && row.guard === 'handoff' && row.action === 'escalation-1').length, 1);
    assert.equal(handoffRows(world).filter((row) => row.action === 'handoff-refused').length, 21);
  });

  it('a successor appends the takeover line through an allowed Edit and keeps working; a plain session editing an old handoff file with that line gets no denials', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 1); // a small transcript: a session without handoff mode (how a successor works)
    writeFileSync(world.handoff, 'use opus high\nbrief\n');
    const first = runHook(world, 'Edit', { file_path: world.handoff, old_string: 'brief', new_string: 'brief\nTAKEN OVER: successor 2026-11-15T00:00:00Z' });
    assert.equal(denied(first.output), false, `the successor's Edit must pass: ${JSON.stringify(first.output)}`);
    appendFileSync(world.handoff, 'TAKEN OVER: successor 2026-11-15T00:00:00Z\n'); // simulates the Edit
    for (const [tool, input] of [['Read', { file_path: '/etc/hosts' }], ['Bash', { command: 'ls' }], ['Edit', { file_path: world.handoff, old_string: 'brief', new_string: 'brief edited' }], ['Bash', { command: 'echo ok' }]]) {
      const run = runHook(world, tool, input);
      assert.equal(denied(run.output), false, `${tool} must pass: ${JSON.stringify(run.output)}`);
    }
    assert.equal(handoffRows(world).length, 0, 'no handoff rows');
  });

  it('the handing-over session: its own takeover line does not close it, a line appended by another session does', () => {
    // (1) the session appends the line itself through an allowed Edit: not closed
    let world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    const write = runHook(world, 'Write', { file_path: world.handoff, content: 'use opus high\nbrief\n' }); // a file that does not exist in the cwd: passes, the hash is registered
    assert.equal(denied(write.output), false, `the Write must pass: ${JSON.stringify(write.output)}`);
    writeFileSync(world.handoff, 'use opus high\nbrief\n'); // simulates the Write
    const edit = runHook(world, 'Edit', { file_path: world.handoff, old_string: 'brief', new_string: 'brief\nTAKEN OVER: mistake-session 2026-11-15T01:00:00Z' });
    assert.equal(denied(edit.output), false, `the Edit must pass: ${JSON.stringify(edit.output)}`);
    appendFileSync(world.handoff, 'TAKEN OVER: mistake-session 2026-11-15T01:00:00Z\n'); // exactly the content the hook predicted for this Edit
    const read = runHook(world, 'Read', { file_path: '/etc/hosts' });
    assert.equal(denied(read.output), false, `its own line must not close the session: ${JSON.stringify(read.output)}`);
    assert.equal(handoffRows(world).filter((row) => row.action === 'handed-over-refused').length, 0);
    // (2) another session appends the line (outside this session's hook): the handing-over session is closed
    world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    const write2 = runHook(world, 'Write', { file_path: world.handoff, content: 'use opus high\nbrief\n' });
    assert.equal(denied(write2.output), false);
    writeFileSync(world.handoff, 'use opus high\nbrief\n');
    appendFileSync(world.handoff, 'TAKEN OVER: track-9 2026-11-15T02:00:00Z\n'); // appended by the successor
    const closed = runHook(world, 'Read', { file_path: '/etc/hosts' });
    assert.equal(denied(closed.output, 'The session was handed over to track-9'), true, `a foreign line closes the session: ${JSON.stringify(closed.output)}`);
    assert.equal(handoffRows(world).filter((row) => row.action === 'handed-over-refused').length, 1);
  });

  it('a write the tool did not carry out is no takeover: the file is as it was before the call, so a takeover line the session wrote itself does not close the session', () => {
    // (1) handoff mode: the session wrote the line itself with an allowed Write; a later Edit passes the hook (the hash is
    // predicted) but fails (the file stays as the Write left it): the next calls still pass
    let world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    const own = 'use opus high\nbrief\nTAKEN OVER: mistake-session 2026-11-15T01:00:00Z\n';
    assert.equal(denied(runHook(world, 'Write', { file_path: world.handoff, content: own }).output), false);
    writeFileSync(world.handoff, own); // the Write landed
    const edit = runHook(world, 'Edit', { file_path: world.handoff, old_string: 'brief', new_string: 'brief 2' });
    assert.equal(denied(edit.output), false, `the Edit must pass the hook: ${JSON.stringify(edit.output)}`);
    // the Edit failed: the file was not changed
    for (const [tool, input] of [['Read', { file_path: '/etc/hosts' }], ['SendMessage', { to: 'x', message: 'y' }]]) {
      const run = runHook(world, tool, input);
      assert.equal(denied(run.output), false, `${tool} after a failed Edit must pass: ${JSON.stringify(run.output)}`);
    }
    assert.equal(handoffRows(world).filter((row) => row.action === 'handed-over-refused').length, 0);
    // a second Edit that landed leaves the content the hook predicted for it: still the session's own write
    const edit2 = runHook(world, 'Edit', { file_path: world.handoff, old_string: 'brief', new_string: 'brief 3' });
    assert.equal(denied(edit2.output), false);
    writeFileSync(world.handoff, own.replace('brief', 'brief 3'));
    assert.equal(denied(runHook(world, 'Read', { file_path: '/etc/hosts' }).output), false);
    // a line another session appends after the failed write still closes the session
    appendFileSync(world.handoff, 'TAKEN OVER: track-9 2026-11-15T02:00:00Z\n');
    assert.equal(denied(runHook(world, 'Read', { file_path: '/etc/hosts' }).output, 'The session was handed over'), true);
    // (2) warning mode: an old handoff file that holds a takeover line of an earlier session; a first Edit that fails leaves it as it
    // was, which is no takeover; a line appended afterwards is
    world = newWorld();
    sparseTranscript(world.transcript, 20 * MIB + 1);
    writeFileSync(world.handoff, 'use opus high\nbrief\nTAKEN OVER: earlier 2026-11-01T00:00:00Z\n');
    assert.equal(denied(runHook(world, 'Edit', { file_path: world.handoff, old_string: 'brief', new_string: 'brief 2' }).output), false);
    assert.equal(denied(runHook(world, 'Read', { file_path: '/etc/hosts' }).output), false, 'a failed first write leaves the old line where it was');
    appendFileSync(world.handoff, 'TAKEN OVER: track-9 2026-11-15T02:00:00Z\n');
    assert.equal(denied(runHook(world, 'Read', { file_path: '/etc/hosts' }).output, 'The session was handed over'), true);
  });

  it('an Edit whose new_string holds $& or $$ is predicted literally: the session\'s own takeover line in the edited file does not close the session', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    const own = 'use opus high\nbrief\nTAKEN OVER: mistake-session 2026-11-15T01:00:00Z\n';
    assert.equal(denied(runHook(world, 'Write', { file_path: world.handoff, content: own }).output), false);
    writeFileSync(world.handoff, own); // the Write landed
    const newString = "cost $& and $$ and $' and $` and $1";
    assert.equal(denied(runHook(world, 'Edit', { file_path: world.handoff, old_string: 'brief', new_string: newString }).output), false);
    // the Edit tool writes new_string as it is
    writeFileSync(world.handoff, own.split('brief').join(newString));
    for (const [tool, input] of [['Read', { file_path: '/etc/hosts' }], ['SendMessage', { to: 'x', message: 'y' }]]) {
      const run = runHook(world, tool, input);
      assert.equal(denied(run.output), false, `${tool} after a literal Edit must pass: ${JSON.stringify(run.output)}`);
    }
    assert.equal(handoffRows(world).filter((row) => row.action === 'handed-over-refused').length, 0);
  });

  it('the warning counts as given only when it is attached: a call that a later guard refuses keeps it for the next call', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 20 * MIB + 1);
    activeUltragoal(world); // below 25 MiB the /goal guard refuses the call after the handoff step has prepared the warning
    const refused = runHook(world, 'Write', { file_path: join(world.logs, 'other.md'), content: 'x' });
    assert.equal(denied(refused.output, 'ULTRAGOAL /GOAL REQUIRED'), true, `the /goal guard refuses: ${JSON.stringify(refused.output)}`);
    assert.equal(reasonOf(refused.output).includes('[OMC HANDOFF]'), false);
    assert.equal(handoffRows(world).filter((row) => row.action === 'warning').length, 0, 'no warning row for a refused call');
    assert.equal(readHandoffState(handoffFileOf(world)).last_warning_bytes, undefined, 'the frequency is not advanced');
    noUltragoal(world);
    const passed = runHook(world, 'Read', { file_path: '/etc/hosts' });
    assert.match(contextOf(passed.output), /\[OMC HANDOFF\]/);
    assert.equal(handoffRows(world).filter((row) => row.action === 'warning').length, 1);
    assert.ok(readHandoffState(handoffFileOf(world)).last_warning_bytes > 20 * MIB);
    const again = runHook(world, 'Read', { file_path: '/etc/hosts' });
    assert.equal(contextOf(again.output).includes('[OMC HANDOFF]'), false, 'given once, not again without growth');
  });

  it('handoff mode restrictions: Write/Edit only in the session cwd or state directory and only for a new file or one written by the session; Bash launcher only with --brief equal to the registered path and only once', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    // (a) Write to HANDOFF.md outside the cwd and the session state: refused
    const outside = runHook(world, 'Write', { file_path: join(world.home, '.claude', 'hooks', 'HANDOFF.md'), content: 'a' });
    assert.equal(denied(outside.output, 'hand the session over'), true, `Write outside the directories must be refused: ${JSON.stringify(outside.output)}`);
    assert.match(reasonOf(outside.output), /BLOCKED: <reason, at least 20 characters>/);
    // (b) Write to the session state directory (the file does not exist): passes
    const sessionStateDir = join(world.stateDir, 'sessions', SID);
    const inState = join(sessionStateDir, 'HANDOFF.md');
    const inStateRun = runHook(world, 'Write', { file_path: inState, content: 'use opus high\nstate\n' });
    assert.equal(denied(inStateRun.output), false, `Write to the session state directory must pass: ${JSON.stringify(inStateRun.output)}`);
    assert.equal(readHandoffState(handoffFileOf(world)).handoff_path, resolve(inState));
    // (c) Bash launcher with a foreign --brief: refused
    const foreign = runHook(world, 'Bash', { command: 'jev-session --role worker --brief /etc/hostname --name "x (successor)"' });
    assert.equal(denied(foreign.output, 'hand the session over'), true, `Bash with a foreign --brief must be refused: ${JSON.stringify(foreign.output)}`);
    // (d) Bash with --brief equal to the registered path: passes; the call is noted in the state, a start is not assumed
    const command = `jev-session --role worker --brief ${inState} --name "successor"`;
    const once = runHook(world, 'Bash', { command });
    assert.equal(denied(once.output), false, `Bash with --brief equal to the registered path must pass: ${JSON.stringify(once.output)}`);
    const afterCall = readHandoffState(handoffFileOf(world));
    assert.equal(afterCall.launcher_attempts, 1);
    assert.equal(afterCall.successor_started, undefined);
    // (e) a second call while the first has left no row in the launcher journal: refused, it may still be running
    const twice = runHook(world, 'Bash', { command });
    assert.equal(denied(twice.output, 'may still be running'), true, `the second call must wait: ${JSON.stringify(twice.output)}`);
    // (e2) the launcher refused the start (a pool refusal row for this brief): the call can be repeated, and the repeat is noted
    launcherRow(world, { ts: new Date(Date.now() + 1000).toISOString(), brief: inState, result: 'pool-refused' });
    const retry = runHook(world, 'Bash', { command });
    assert.equal(denied(retry.output), false, `a call that did not start a session can be repeated: ${JSON.stringify(retry.output)}`);
    assert.equal(readHandoffState(handoffFileOf(world)).launcher_attempts, 2);
    // (e3) the launcher started a session (starter_exit 0): the next call is refused for good, and the start is kept in the state
    launcherRow(world, { ts: new Date(Date.now() + 2000).toISOString(), brief: inState, result: 'decided', starter_exit: 0, session_id: 'ab12cd34' });
    const third = runHook(world, 'Bash', { command });
    assert.equal(denied(third.output, 'The successor has already been started'), true, `a confirmed start must not be repeated: ${JSON.stringify(third.output)}`);
    assert.equal(readHandoffState(handoffFileOf(world)).successor_started, true);
    const fourth = runHook(world, 'Bash', { command });
    assert.equal(denied(fourth.output, 'The successor has already been started'), true);
    // (f) Edit of the own file in the session state directory: passes (written earlier by this session)
    const own = runHook(world, 'Edit', { file_path: inState, old_string: 'state', new_string: 'state appended' });
    assert.equal(denied(own.output), false, `Edit of the own file must pass: ${JSON.stringify(own.output)}`);
    // (g) Write to an existing HANDOFF.md in the cwd that this session did not write: refused
    writeFileSync(world.handoff, 'an old file of another session\n');
    const foreignFile = runHook(world, 'Write', { file_path: world.handoff, content: 'x' });
    assert.equal(denied(foreignFile.output, 'hand the session over'), true, `Write over a foreign existing file must be refused: ${JSON.stringify(foreignFile.output)}`);
  });

  it('the launcher command, file name and marker from the configuration', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    const env = { OMC_JEV_HANDOFF_FILE: 'NEXT.md', OMC_JEV_HANDOFF_COMMAND: 'my-launcher', OMC_JEV_HANDOFF_MARKER: 'DONE:' };
    const next = join(world.project, 'NEXT.md');
    assert.equal(denied(runHook(world, 'Write', { file_path: next, content: 'x\n' }, { env }).output), false);
    assert.equal(denied(runHook(world, 'Write', { file_path: world.handoff, content: 'x\n' }, { env }).output), true);
    assert.equal(denied(runHook(world, 'Bash', { command: `my-launcher --role worker --brief ${next}` }, { env }).output), false);
    const refused = runHook(world, 'Bash', { command: `jev-session --role worker --brief ${next}` }, { env });
    assert.equal(denied(refused.output, 'NEXT.md'), true);
    assert.match(reasonOf(refused.output), /my-launcher --role worker --brief/);
    assert.match(reasonOf(refused.output), /DONE:/);
  });

  it('the cancel exits of the ultragoal guard stay as a deliberate valve, with no handoff row', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    const cases = [
      ['ToolSearch', { query: 'select:SendMessage' }],
      ['mcp__plugin_oh-my-claudecode_t__state_clear', { mode: 'ultragoal' }],
      ['Skill', { skill: 'oh-my-claudecode:cancel' }],
      ['Bash', { command: 'omc cancel --force' }],
      ['Bash', { command: 'omc ultragoal checkpoint' }],
    ];
    for (const [tool, input] of cases) {
      const run = runHook(world, tool, input);
      assert.equal(denied(run.output), false, `${tool} must pass as a deliberate valve: ${JSON.stringify(run.output)}`);
    }
    assert.equal(handoffRows(world).filter((row) => row.action === 'handoff-allowed').length, 0);
  });

  it('an Agent call of a subagent in handoff mode does not end the hook early: it gets the "Spawning agent" context as outside the mode', () => {
    const world = newWorld();
    sparseTranscript(world.transcriptSub, 25 * MIB + 1);
    activeUltragoal(world, SID, SID_SUB);
    const run = runHook(world, 'Agent', { subagent_type: 'oh-my-claudecode:executor', prompt: 'x' }, { sid: SID_SUB, transcript: world.transcriptSub, agentId: 'agent-9' });
    assert.equal(denied(run.output), false, `the subagent must pass: ${JSON.stringify(run.output)}`);
    assert.match(contextOf(run.output), /Spawning agent/, `the Spawning agent context in handoff mode: ${JSON.stringify(run.output).slice(0, 400)}`);
    assert.equal(handoffRows(world).filter((row) => row.action === 'handoff-subagent').length, 1);
    // control outside the mode: the same output form
    const control = newWorld();
    sparseTranscript(control.transcriptSub, 1);
    noUltragoal(control);
    const run2 = runHook(control, 'Agent', { subagent_type: 'oh-my-claudecode:executor', prompt: 'x' }, { sid: `${SID_SUB}-plain`, transcript: control.transcriptSub, agentId: 'agent-10' });
    assert.match(contextOf(run2.output), /Spawning agent/, `control outside the mode: ${JSON.stringify(run2.output).slice(0, 400)}`);
  });

  it('without OMC_JEV_HANDOFF the behavior is unchanged: no warning, no state, no rows, the plain ultragoal denial at 25 MiB', () => {
    const world = newWorld();
    sparseTranscript(world.transcript, 21 * MIB);
    noUltragoal(world);
    const warned = runHook(world, 'Read', { file_path: '/etc/hosts' }, { env: { OMC_JEV_HANDOFF: undefined } });
    assert.equal(denied(warned.output), false);
    assert.equal(contextOf(warned.output).includes('[OMC HANDOFF]'), false);
    sparseTranscript(world.transcript, 25 * MIB + 1);
    activeUltragoal(world);
    sessionsLog(world, { session_id: SID, started_with: { model: 'opus', effort: 'high' } });
    for (const [tool, input] of [['Write', { file_path: world.handoff, content: 'x' }], ['Read', { file_path: '/etc/hosts' }], ['Bash', { command: 'jev-session --role worker --brief x' }]]) {
      const run = runHook(world, tool, input, { env: { OMC_JEV_HANDOFF: undefined } });
      assert.equal(denied(run.output, 'ULTRAGOAL /GOAL REQUIRED'), true, `${tool}: ${JSON.stringify(run.output)}`);
      assert.equal(reasonOf(run.output).includes('hand the session over'), false);
    }
    assert.equal(existsSync(join(world.stateDir, 'sessions', SID, 'handoff.json')), false);
    assert.equal(handoffRows(world).length, 0);
    // a value other than exactly 1 leaves it off
    const other = runHook(world, 'Write', { file_path: world.handoff, content: 'x' }, { env: { OMC_JEV_HANDOFF: 'true' } });
    assert.equal(denied(other.output, 'ULTRAGOAL /GOAL REQUIRED'), true);
    assert.equal(existsSync(join(world.stateDir, 'sessions', SID, 'handoff.json')), false);
  });
});

// --- concurrent launcher calls -----------------------------------------------------------------------------------------

const HANDOFF_MODULE_URL = new URL('../../scripts/lib/jev-handoff.mjs', import.meta.url).href;

// Runs overrideUltragoalDenial for the same session in `count` child processes that start together. The read of the handoff
// state waits 40 ms in every child, so a check that is not held under a lock together with the update that follows it lets
// every child see the state as it was before any of them recorded its attempt.
// The state is read through its descriptor (readRegularFile), so the child keeps the path of each descriptor from its open, as the
// p2 and lock-race preloads do; a read of the descriptor is a read of handoff.json.
async function overrideInParallel(count, { handoffFile, stateDir, logs, sessionId, command }) {
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const openSync = fs.openSync;
    const closeSync = fs.closeSync;
    const read = fs.readFileSync;
    const pathOf = new Map();
    fs.openSync = function (file, ...rest) {
      const fd = openSync.call(this, file, ...rest);
      pathOf.set(fd, String(file));
      return fd;
    };
    fs.closeSync = function (fd) {
      pathOf.delete(fd);
      return closeSync.call(this, fd);
    };
    fs.readFileSync = function (path, ...rest) {
      const content = read.call(this, path, ...rest);
      const file = typeof path === 'number' ? pathOf.get(path) : String(path);
      if (file !== undefined && file.endsWith('handoff.json')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
      return content;
    };
    syncBuiltinESMExports();
    const handoff = await import(${JSON.stringify(HANDOFF_MODULE_URL)});
    process.once('message', () => {
      const out = handoff.overrideUltragoalDenial({
        stateDir: ${JSON.stringify(stateDir)}, handoffFile: ${JSON.stringify(handoffFile)}, sessionId: ${JSON.stringify(sessionId)},
        data: { tool_name: 'Bash', tool_input: { command: ${JSON.stringify(command)} }, cwd: '/' },
        sizeBytes: ${HANDOFF_BLOCK_BYTES + 1}, overLimit: true, env: { OMC_JEV_LOG_DIR: ${JSON.stringify(logs)}, PATH: ${JSON.stringify(LAUNCHER_BIN)} },
      });
      process.send({ allowed: out?.suppressOutput === true, reason: out?.hookSpecificOutput?.permissionDecisionReason ?? '' }, () => process.disconnect());
    });
    process.send('ready');
  `;
  const children = [];
  try {
    const workers = Array.from({ length: count }, () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      children.push(child);
      let stderr = '';
      let value;
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const ready = new Promise((resolveReady, reject) => {
        child.on('message', (message) => { if (message === 'ready') resolveReady(); else value = message; });
        child.on('error', reject);
        child.on('exit', (code) => { if (code !== 0) reject(new Error(stderr)); });
      });
      const done = new Promise((resolveDone, reject) => {
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolveDone(value) : reject(new Error(stderr))));
      });
      return { child, ready, done };
    });
    await Promise.all(workers.map((worker) => worker.ready));
    for (const worker of workers) worker.child.send('go');
    return await Promise.all(workers.map((worker) => worker.done));
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
  }
}

describe('handoff launcher admission under concurrency', () => {
  it('eight parallel launcher calls with one registered brief: exactly one is let through and the state records exactly that attempt', { timeout: 180_000 }, async () => {
    const world = newWorld();
    const handoffFile = handoffFileOf(world);
    const brief = join(world.project, 'HANDOFF.md');
    mkdirSync(join(world.stateDir, 'sessions', SID), { recursive: true });
    writeHandoffState(handoffFile, SID, { handoff_path: brief });
    const results = await overrideInParallel(8, { handoffFile, stateDir: world.stateDir, logs: world.logs, sessionId: SID, command: `jev-session --role worker --brief ${brief} --name "successor"` });
    assert.equal(results.filter((result) => result.allowed).length, 1, `exactly one launcher call may pass: ${JSON.stringify(results)}`);
    assert.equal(results.filter((result) => /may still be running/.test(result.reason)).length, 7, `the others wait for the first: ${JSON.stringify(results)}`);
    assert.equal(readHandoffState(handoffFile).launcher_attempts, 1);
  });

  it('a launcher call is refused as in flight when the session lock is held by another process; other tools still pass', { timeout: 180_000 }, async () => {
    const world = newWorld();
    const handoffFile = handoffFileOf(world);
    const brief = join(world.project, 'HANDOFF.md');
    mkdirSync(join(world.stateDir, 'sessions', SID), { recursive: true });
    writeHandoffState(handoffFile, SID, { handoff_path: brief });
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      const lockModule = await import(${JSON.stringify(new URL('../../scripts/lib/state-lock.mjs', import.meta.url).href)});
      const lock = lockModule.acquireStateFileLockAtPathSync(${JSON.stringify(`${handoffFile}.lock`)}, 5, true, false, 300, 300, 3000);
      process.once('message', () => { lockModule.releaseStateFileLockSync(lock); process.disconnect(); });
      process.send(lock ? 'held' : 'failed');
    `], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    try {
      await new Promise((resolveHeld, reject) => {
        holder.once('message', (message) => (message === 'held' ? resolveHeld() : reject(new Error('the holder did not get the lock'))));
        holder.once('error', reject);
      });
      const base = { stateDir: world.stateDir, handoffFile, sessionId: SID, sizeBytes: HANDOFF_BLOCK_BYTES + 1, overLimit: true, env: { OMC_JEV_LOG_DIR: world.logs, PATH: LAUNCHER_BIN } };
      const launcher = overrideUltragoalDenial({ ...base, data: { tool_name: 'Bash', tool_input: { command: `jev-session --role worker --brief ${brief} --name "successor"` }, cwd: '/' } });
      assert.equal(launcher.hookSpecificOutput.permissionDecision, 'deny');
      assert.match(launcher.hookSpecificOutput.permissionDecisionReason, /may still be running/);
      assert.equal(readHandoffState(handoffFile).launcher_attempts, undefined);
      const read = overrideUltragoalDenial({ ...base, data: { tool_name: 'Read', tool_input: { file_path: '/etc/hosts' }, cwd: '/' } });
      assert.equal(read.suppressOutput, true);
    } finally {
      if (holder.connected) holder.send('release');
      else if (holder.exitCode === null) holder.kill();
    }
  });
});
