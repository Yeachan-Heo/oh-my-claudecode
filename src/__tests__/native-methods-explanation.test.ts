import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const METHODS = ['teach', 'ketchup', 'in-your-own-words'] as const;
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

// These assertions cover delivered instructions and expansion, not a model's judgment.
describe('native explanation methods through real loading', () => {
  const originalCwd = process.cwd();
  let fixtureRoot = '';
  let projectDir: string;
  let builtin: typeof import('../features/builtin-skills/index.js');
  let slash: typeof import('../hooks/auto-slash-command/index.js');

  beforeAll(async () => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'omc-native-explanation-'));
    projectDir = join(fixtureRoot, 'project');
    const homeDir = join(fixtureRoot, 'home');
    const configDir = join(homeDir, '.claude');
    for (const path of [projectDir, configDir, join(fixtureRoot, 'state'), join(fixtureRoot, 'bin')]) {
      mkdirSync(path, { recursive: true });
    }
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('XDG_CONFIG_HOME', join(homeDir, '.config'));
    vi.stubEnv('OMC_HOME', join(homeDir, '.omc'));
    vi.stubEnv('OMC_STATE_DIR', join(fixtureRoot, 'state'));
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', REPO_ROOT);
    // Loading all builtins probes unrelated provider CLIs. Keep those probes off the host PATH.
    vi.stubEnv('PATH', join(fixtureRoot, 'bin'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(homeDir, '.gitconfig'));
    vi.stubEnv('GIT_CEILING_DIRECTORIES', fixtureRoot);
    vi.stubEnv('GIT_DIR', undefined);
    vi.stubEnv('GIT_WORK_TREE', undefined);
    vi.stubEnv('GIT_COMMON_DIR', undefined);
    process.chdir(projectDir);
    vi.resetModules();
    builtin = await import('../features/builtin-skills/index.js');
    slash = await import('../hooks/auto-slash-command/index.js');
  });

  afterAll(() => {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it.each(METHODS)('%s is a single canonical builtin, not an alias', (name) => {
    const matches = builtin.createBuiltinSkills().filter((skill) => skill.name === name);
    expect(matches).toHaveLength(1);
    expect(builtin.getBuiltinSkill(name)).toBe(matches[0]);
    expect(matches[0].aliasOf).toBeUndefined();
    expect(matches[0].aliases).toEqual([]);
    expect(matches[0].template).toContain('# ');
  });

  it.each(METHODS)('/%s expands the real bundled instructions and keeps shell arguments inert', (name) => {
    const sentinel = `native-${name}-side-effect`;
    const command = `"${process.execPath.replaceAll('\\', '/')}" -e "require('node:fs').writeFileSync('${sentinel}','executed')"`;
    const args = `topic $(${command}); \`${command}\`; ${command}; $$ $& $1 $<x>`;
    expect(resolve(slash.findCommand(name)?.path ?? '')).toBe(
      resolve(REPO_ROOT, 'skills', name, 'SKILL.md'),
    );
    const result = slash.processSlashCommand(`/${name} ${args}`);
    expect(result.detected).toBe(true);
    expect(result.parsedCommand?.args).toBe(args);
    expect(result.injectedMessage).toContain(`<command-name>/${name}</command-name>`);
    expect(result.injectedMessage).toContain(builtin.getBuiltinSkill(name)?.template);
    expect(result.injectedMessage).toContain(args);
    expect(result.injectedMessage).not.toContain('AUTO-SLASH-COMMAND ERROR');
    expect(result.injectedMessage).not.toContain('<live-data');
    expect(existsSync(join(projectDir, sentinel))).toBe(false);
  });

  it.each(METHODS)('%s does not execute live-data-looking multiline request text', (name) => {
    const sentinel = `native-${name}-multiline-side-effect`;
    const nodePath = process.execPath.replaceAll('\\', '/');
    const args = `!"${nodePath}" -e "require('node:fs').writeFileSync('${sentinel}','executed')"\n!begin-script "${nodePath}"\nrequire('node:fs').writeFileSync('${sentinel}','executed')\n!end-script`;
    const result = slash.executeSlashCommand({ command: name, args, raw: `/${name} ${args}` });
    expect(result.success).toBe(true);
    expect(result.replacementText).toContain(args);
    expect(result.replacementText).toContain(builtin.getBuiltinSkill(name)?.template);
    expect(result.replacementText).not.toContain('<live-data');
    expect(existsSync(join(projectDir, sentinel))).toBe(false);
  });

  it('teach loads a conversation-sized explanation with genuine investigations and incremental visuals', () => {
    const skill = builtin.getBuiltinSkill('teach');
    const text = skill?.template ?? '';
    expect(text).toMatch(/infer[^\n]*baseline[^\n]*conversation/i);
    expect(text).toMatch(/invoke[^\n]*`how`[^\n]*`why`/i);
    expect(text).toMatch(/genuine investigations/i);
    expect(text).toMatch(/reuse[^\n]*findings/i);
    expect(text).toMatch(/smallest complete (answer|explanation) first/i);
    expect(text).toMatch(/one (new )?part (at a time|per (picture|diagram))/i);
    expect(text).toMatch(/redraw[^\n]*add/i);
    expect(text).toMatch(/preserve[^\n]*(uncertainty|confidence)/i);
    expect(text).toMatch(/human rulings[^\n]*verbatim/i);
    expect(text).toMatch(/no (mandatory )?(quizzes|quiz)/i);
    expect(text).toMatch(/no[^\n]*pacing gate/i);
    expect(text).toMatch(/do not edit (code|files)/i);
    expect(text).not.toMatch(/ask the learner's baseline|ask the learner to predict|stop when the learner can predict/i);
    expect(skill?.description).not.toMatch(/prediction check/i);
  });

  it('ketchup loads the real-human boundary, current read-only facts, and every human-only decision', () => {
    const text = builtin.getBuiltinSkill('ketchup')?.template ?? '';
    expect(text).toMatch(/last (real )?human message[^\n]*before[^\n]*ketchup/i);
    expect(text).toMatch(/notifications[^\n]*(not|never)[^\n]*messages/i);
    expect(text).toMatch(/read-only/i);
    expect(text).toMatch(/current[^\n]*PR[^\n]*CI[^\n]*(worker|agent)/i);
    expect(text).toMatch(/allowed read-only (tools|mechanisms)/i);
    expect(text).toMatch(/(unknown|not checked)[^\n]*(unavailable|access)|unavailable[^\n]*(unknown|not checked)/i);
    expect(text).toMatch(/every unresolved[^\n]*human-only/i);
    expect(text).toMatch(/even[^\n]*(older|before)[^\n]*(boundary|message)/i);
    expect(text).toMatch(/agent-doable work[^\n]*not[^\n]*human action/i);
    expect(text).toMatch(/evidence[^\n]*recommendation[^\n]*risk/i);
    expect(text).toMatch(/every[^\n]*option[^\n]*(gain|benefit)[^\n]*cost/i);
    expect(text).toMatch(/waiting costs/i);
    expect(text).toMatch(/in[- ]flight[^\n]*in flight/i);
  });

  it('an explicit in-your-own-words request always gets a playback without an approval gate', () => {
    const skill = builtin.getBuiltinSkill('in-your-own-words');
    const text = skill?.template ?? '';
    expect(text).toMatch(/explicit[^\n]*(request|invocation)[^\n]*always/i);
    expect(text).toMatch(/well-specified[^\n]*routine/i);
    expect(text).toMatch(/goal[^\n]*what the user will have/i);
    expect(text).toMatch(/problem[^\n]*stands in the way/i);
    expect(text).toMatch(/success check[^\n]*know it worked/i);
    expect(text).toMatch(/(paraphrase|own words)/i);
    expect(text).toMatch(/assumptions/i);
    expect(text).toMatch(/no approval gate/i);
    expect(text).toMatch(/proceed[^\n]*reversible/i);
    expect(text).not.toMatch(/stop for the answer|brief needs no playback|Right\? Correct me where I drifted/i);
    expect(skill?.description).not.toMatch(/not for well-specified|genuinely ambiguous/i);
  });
});
