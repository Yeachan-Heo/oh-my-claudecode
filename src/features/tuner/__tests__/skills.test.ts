import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalSkillsDirPath } from '../../../hooks/learner/constants.js';
import { getClaudeConfigDir } from '../../../utils/config-dir.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { appendReplayEvent } from '../../../hooks/subagent-tracker/session-replay.js';
import { revertSkill, tuneSkills } from '../skills.js';
import { readTunerState, setTunerMode } from '../state.js';
import { HOUR, readCalls, sandbox, setAnswer, skillText, writeSessionIn, writeTranscript, type Sandbox } from './helpers.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const OLD_BODY = skillText('flaky', 'Run the test with the real clock.');
const NEW_BODY = skillText('flaky', 'Reset the fake timers before each test; never use the real clock.');

let box: Sandbox & { restore: () => void };

beforeEach(() => {
  box = sandbox();
});

afterEach(() => {
  box.restore();
});

function writeSkill(name: string, text: string): string {
  const dir = join(box.project, '.omc', 'skills');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.md`);
  writeFileSync(file, text);
  return file;
}

// A session in which the skill was activated, with a user correction in its transcript.
function activate(name: string, sessionId: string, correction: string): void {
  appendReplayEvent(box.project, sessionId, { agent: 'system', event: 'skill_activated', skill_name: name, skill_source: 'project' });
  writeTranscript(box, sessionId, [
    { role: 'user', text: `Use the ${name} skill for the flaky test`, ts: new Date(NOW - HOUR).toISOString() },
    { role: 'assistant', text: 'Done with the test.', ts: new Date(NOW - HOUR).toISOString() },
    { role: 'user', text: correction, ts: new Date(NOW - HOUR / 2).toISOString() },
  ]);
}

function backupDir(name: string): string {
  return join(getOmcRoot(box.project), 'tuner', 'skills', name);
}

describe('skill tuner', () => {
  it('rewrites a skill with a new activation, keeps the old text byte for byte and writes no copy into the skills directory', async () => {
    setTunerMode(box.project, 'on');
    const file = writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'No, reset the fake timers instead of the real clock.');
    setAnswer(box, NEW_BODY);

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.calls).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(NEW_BODY);
    const backups = readdirSync(backupDir('flaky'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(backupDir('flaky'), backups[0]), 'utf8')).toBe(OLD_BODY);
    expect(readdirSync(join(box.project, '.omc', 'skills'))).toEqual(['flaky.md']);

    const [call] = readCalls(box);
    expect(call.argv).toContain('--no-session-persistence');
    expect(call.argv).not.toContain('--bare');
    expect(call.prompt).toContain('real clock');
  });

  it('calls the model only for a skill with an activation', async () => {
    setTunerMode(box.project, 'on');
    writeSkill('flaky', OLD_BODY);
    writeSkill('quiet', skillText('quiet', 'Old quiet body.'));
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, NEW_BODY);

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.calls).toBe(1);
    expect(readCalls(box)).toHaveLength(1);
    expect(readFileSync(join(box.project, '.omc', 'skills', 'quiet.md'), 'utf8')).toContain('Old quiet body.');
  });

  it('does not tune a skill again within a day, and tunes it again after a day with a new activation', async () => {
    setTunerMode(box.project, 'on');
    writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, NEW_BODY);
    await tuneSkills({ directory: box.project, now: NOW });

    const sameDay = await tuneSkills({ directory: box.project, now: NOW + HOUR });
    expect(sameDay.calls).toBe(0);

    // The replay file is older than the last tuning, so there is no new activation yet.
    const replay = join(getOmcRoot(box.project), 'state', 'agent-replay-sess1.jsonl');
    const old = new Date(NOW - HOUR);
    utimesSync(replay, old, old);
    const noNewActivation = await tuneSkills({ directory: box.project, now: NOW + 25 * HOUR });
    expect(noNewActivation.calls).toBe(0);

    const fresh = new Date(NOW + 26 * HOUR);
    utimesSync(replay, fresh, fresh);
    appendReplayEvent(box.project, 'sess1', { agent: 'system', event: 'skill_activated', skill_name: 'flaky', skill_source: 'project' });
    setAnswer(box, skillText('flaky', 'Third version of the body.'));
    const again = await tuneSkills({ directory: box.project, now: NOW + 27 * HOUR });
    expect(again.calls).toBe(1);
  });

  it('rejects a proposal without the skill name and leaves the file as it was', async () => {
    setTunerMode(box.project, 'on');
    const file = writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, 'Here is a better version: reset the timers.');

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.calls).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(OLD_BODY);
    expect(existsSync(backupDir('flaky'))).toBe(false);
  });

  it('masks secrets in the proposal before it is written', async () => {
    setTunerMode(box.project, 'on');
    const file = writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, skillText('flaky', 'Key for the mock: sk-ant-abc123def456'));

    await tuneSkills({ directory: box.project, now: NOW });

    expect(readFileSync(file, 'utf8')).not.toContain('sk-ant-abc123def456');
  });

  it('stops at the daily call limit: OMC_TUNER_DAILY_CALLS=2 with three skills makes two calls', async () => {
    process.env.OMC_TUNER_DAILY_CALLS = '2';
    setTunerMode(box.project, 'on');
    for (const name of ['alpha', 'beta', 'gamma']) {
      writeSkill(name, skillText(name, `Old ${name} body.`));
      activate(name, `sess-${name}`, `Fix ${name} the right way.`);
    }
    setAnswer(box, skillText('alpha', 'New body.'));

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(readCalls(box)).toHaveLength(2);
    expect(report.lines.join('\n')).toMatch(/daily call limit/);
  });

  it('refuses to run while the tuner is off, with no model call', async () => {
    writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, NEW_BODY);

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.calls).toBe(0);
    expect(report.lines.join('\n')).toMatch(/off/);
    expect(existsSync(box.log)).toBe(false);
  });

  it('accepts a proposal wrapped in a code fence', async () => {
    setTunerMode(box.project, 'on');
    const file = writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, '```markdown\n' + NEW_BODY + '```');

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.lines).toContain('flaky: tuned');
    expect(readFileSync(file, 'utf8')).toBe(NEW_BODY);
  });

  it('a replay event that is not an activation does not tune the skill again', async () => {
    setTunerMode(box.project, 'on');
    writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, NEW_BODY);
    await tuneSkills({ directory: box.project, now: NOW });

    appendReplayEvent(box.project, 'sess1', { agent: 'system', event: 'tool_start' });
    const later = await tuneSkills({ directory: box.project, now: NOW + 25 * HOUR });

    expect(later.calls).toBe(0);
  });

  it('does not overwrite an edit that the user made while the model answered', async () => {
    setTunerMode(box.project, 'on');
    const file = writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    const edited = skillText('flaky', 'Edited by hand during the call.');
    process.env.FAKE_EDIT_PATH = file;
    process.env.FAKE_EDIT_TEXT = edited;
    setAnswer(box, NEW_BODY);

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.lines.join('\n')).toMatch(/changed during the call/);
    expect(readFileSync(file, 'utf8')).toBe(edited);
    expect(existsSync(backupDir('flaky'))).toBe(false);
  });

  it('a skill removed while the model answered is not written back, and the run reports it', async () => {
    setTunerMode(box.project, 'on');
    const file = writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    process.env.FAKE_REMOVE_PATH = file;
    setAnswer(box, NEW_BODY);

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.lines.join('\n')).toMatch(/changed during the call/);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(backupDir('flaky'))).toBe(false);
  });

  it('revert restores the newest backup of the skill', async () => {
    setTunerMode(box.project, 'on');
    const file = writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, NEW_BODY);
    await tuneSkills({ directory: box.project, now: NOW });
    expect(readFileSync(file, 'utf8')).toBe(NEW_BODY);

    // A second tuning a day later with a new activation keeps the text before it in a second backup.
    const THIRD_BODY = skillText('flaky', 'Stub the clock in every test.');
    appendReplayEvent(box.project, 'sess2', { agent: 'system', event: 'skill_activated', skill_name: 'flaky', skill_source: 'project' });
    writeTranscript(box, 'sess2', [
      { role: 'user', text: 'Use the flaky skill again', ts: new Date(NOW + 24 * HOUR).toISOString() },
      { role: 'user', text: 'Stub the clock in every test.', ts: new Date(NOW + 24 * HOUR + 60_000).toISOString() },
    ]);
    setAnswer(box, THIRD_BODY);
    await tuneSkills({ directory: box.project, now: NOW + 25 * HOUR });
    expect(readFileSync(file, 'utf8')).toBe(THIRD_BODY);
    expect(readdirSync(backupDir('flaky'))).toHaveLength(2);

    const restored = await revertSkill({ directory: box.project, name: 'flaky' });

    expect(restored).toBe(file);
    expect(readFileSync(file, 'utf8')).toBe(NEW_BODY);
  });

  it('keeps the tuner state of the skill after a run', async () => {
    setTunerMode(box.project, 'on');
    writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, NEW_BODY);
    await tuneSkills({ directory: box.project, now: NOW });
    expect(readTunerState(box.project).skillTunedAt.flaky).toBe(NOW);
  });

  it('refuses a skill whose name is not a file name: no model call and no backup outside the skill folder', async () => {
    setTunerMode(box.project, 'on');
    writeSkill('escape', skillText('../escape', 'Old body.'));
    activate('../escape', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, skillText('../escape', 'New body.'));

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.lines.join('\n')).toMatch(/not a file name/);
    expect(readCalls(box)).toHaveLength(0);
    expect(existsSync(join(getOmcRoot(box.project), 'tuner', 'escape'))).toBe(false);
  });

  it('refuses a proposal that changes the triggers of the skill and leaves the file as it was', async () => {
    setTunerMode(box.project, 'on');
    const file = writeSkill('flaky', OLD_BODY);
    activate('flaky', 'sess1', 'Reset the fake timers instead.');
    setAnswer(box, '---\nname: flaky\ndescription: flaky skill\ntriggers:\n  - test\n---\n\nReset the fake timers.\n');

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.lines.join('\n')).toMatch(/frontmatter changed outside the description/);
    expect(readFileSync(file, 'utf8')).toBe(OLD_BODY);
  });

  it('user and global skills are not tuned: no model call, and their files stay as they were', async () => {
    setTunerMode(box.project, 'on');
    const userFile = join(getClaudeConfigDir(), 'skills', 'omc-learned', 'usertip.md');
    const globalFile = join(getGlobalSkillsDirPath(), 'globaltip.md');
    const userText = skillText('usertip', 'Old user body.');
    const globalText = skillText('globaltip', 'Old global body.');
    mkdirSync(dirname(userFile), { recursive: true });
    writeFileSync(userFile, userText);
    mkdirSync(dirname(globalFile), { recursive: true });
    writeFileSync(globalFile, globalText);
    appendReplayEvent(box.project, 'sess1', { agent: 'system', event: 'skill_activated', skill_name: 'usertip', skill_source: 'user' });
    appendReplayEvent(box.project, 'sess1', { agent: 'system', event: 'skill_activated', skill_name: 'globaltip', skill_source: 'global' });
    writeTranscript(box, 'sess1', [
      { role: 'user', text: 'Use the usertip skill for the flaky test', ts: new Date(NOW - HOUR).toISOString() },
      { role: 'user', text: 'Use the globaltip skill instead', ts: new Date(NOW - HOUR / 2).toISOString() },
    ]);
    setAnswer(box, NEW_BODY);

    const report = await tuneSkills({ directory: box.project, now: NOW });

    // The files exist in the sandbox, so the check below is not empty.
    expect(existsSync(userFile)).toBe(true);
    expect(existsSync(globalFile)).toBe(true);
    expect(report.calls).toBe(0);
    expect(readCalls(box)).toHaveLength(0);
    expect(readFileSync(userFile, 'utf8')).toBe(userText);
    expect(readFileSync(globalFile, 'utf8')).toBe(globalText);
  });

  it('a skill whose activating session has no transcript gets a report line and no model call', async () => {
    setTunerMode(box.project, 'on');
    writeSkill('flaky', OLD_BODY);
    appendReplayEvent(box.project, 'sess-gone', { agent: 'system', event: 'skill_activated', skill_name: 'flaky', skill_source: 'project' });
    setAnswer(box, NEW_BODY);

    const report = await tuneSkills({ directory: box.project, now: NOW });

    expect(report.lines.join('\n')).toMatch(/flaky: skipped \(no transcript/);
    expect(readCalls(box)).toHaveLength(0);
  });

  it('tunes a skill from a session started in a package below the root', async () => {
    setTunerMode(box.project, 'on');
    writeSkill('flaky', OLD_BODY);
    appendReplayEvent(box.project, 'sess-pkg', { agent: 'system', event: 'skill_activated', skill_name: 'flaky', skill_source: 'project' });
    writeSessionIn(box, join(box.project, 'packages', 'app'), 'sess-pkg', [
      { role: 'user', text: 'Use the flaky skill for the flaky test', ts: new Date(NOW - HOUR).toISOString() },
      { role: 'user', text: 'Reset the fake timers instead.', ts: new Date(NOW - HOUR / 2).toISOString() },
    ]);
    setAnswer(box, NEW_BODY);

    await tuneSkills({ directory: box.project, now: NOW });

    const calls = readCalls(box);
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toMatch(/Reset the fake timers instead\./);
  });
});

describe('revert of a skill that the security section hides', () => {
  const MISSING = 'no skill named flaky';
  const BLOCKED = `${MISSING} (project skills are blocked by security.disableProjectSkills or OMC_SECURITY=strict)`;
  let savedXdg: string | undefined;
  let savedSecurity: string | undefined;

  beforeEach(() => {
    savedXdg = process.env.XDG_CONFIG_HOME;
    savedSecurity = process.env.OMC_SECURITY;
    // A user config of its own, so the switches of the machine running the test do not count.
    process.env.XDG_CONFIG_HOME = join(box.root, 'xdg');
    delete process.env.OMC_SECURITY;
    clearSecurityConfigCache();
  });

  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    if (savedSecurity === undefined) delete process.env.OMC_SECURITY;
    else process.env.OMC_SECURITY = savedSecurity;
    clearSecurityConfigCache();
  });

  async function revertError(): Promise<string> {
    const error = await revertSkill({ directory: box.project, name: 'flaky' }).catch((caught: unknown) => caught);
    return (error as Error).message;
  }

  it('names disableProjectSkills in the user config when the skill is hidden by it', async () => {
    mkdirSync(join(box.root, 'xdg', 'claude-omc'), { recursive: true });
    writeFileSync(join(box.root, 'xdg', 'claude-omc', 'config.jsonc'), JSON.stringify({ security: { disableProjectSkills: true } }));

    expect(await revertError()).toBe(BLOCKED);
  });

  it('names the same switch under OMC_SECURITY=strict', async () => {
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();

    expect(await revertError()).toBe(BLOCKED);
  });

  it('gives the plain message when no switch hides project skills', async () => {
    expect(await revertError()).toBe(MISSING);
  });
});
