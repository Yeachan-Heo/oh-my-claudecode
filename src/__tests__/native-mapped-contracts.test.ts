import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILLS = ['reflect', 'team', 'architect', 'how', 'sharpen', 'tdd', 'why'] as const;
type SkillName = (typeof SKILLS)[number];
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const normalize = (text: string): string => text.replace(/^>\s?/gm, '').replace(/\s+/g, ' ').trim();

// Expected constraints come from the pinned pstack 0.15.51 source
// (c6a1d764ee9eb0308ee099e17c04e566c76128b9) and the r6 disposition, not from
// the authored output. They prove instruction delivery and slash expansion only.
// They do not prove model compliance, permission enforcement, or runtime behavior.
describe('native mapped skill contracts through the real loader', () => {
  const originalCwd = process.cwd();
  let fixtureRoot = '';
  let projectDir: string;
  let builtin: typeof import('../features/builtin-skills/index.js');
  let slash: typeof import('../hooks/auto-slash-command/index.js');

  function template(name: SkillName): string {
    const skill = builtin.getBuiltinSkill(name);
    if (!skill) throw new Error(`Missing builtin ${name}`);
    return skill.template;
  }

  beforeAll(async () => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'omc-native-mapped-'));
    projectDir = join(fixtureRoot, 'project');
    const homeDir = join(fixtureRoot, 'home');
    const configDir = join(homeDir, '.claude');
    const emptyBin = join(fixtureRoot, 'bin');
    for (const path of [projectDir, configDir, emptyBin, join(fixtureRoot, 'state')]) {
      mkdirSync(path, { recursive: true });
    }
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.stubEnv('APPDATA', join(homeDir, 'AppData', 'Roaming'));
    vi.stubEnv('LOCALAPPDATA', join(homeDir, 'AppData', 'Local'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('XDG_CONFIG_HOME', join(homeDir, '.config'));
    vi.stubEnv('OMC_HOME', join(homeDir, '.omc'));
    vi.stubEnv('OMC_STATE_DIR', join(fixtureRoot, 'state'));
    vi.stubEnv('CLAUDE_PLUGIN_ROOT', REPO_ROOT);
    vi.stubEnv('OMC_PLUGIN_ROOT', REPO_ROOT);
    // Loading all builtins probes unrelated provider CLIs. Keep those probes off the host PATH.
    vi.stubEnv('PATH', emptyBin);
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

  it.each(SKILLS)('%s is one canonical builtin at its existing name', (name) => {
    const matches = builtin.createBuiltinSkills().filter((skill) => skill.name === name);
    expect(matches).toHaveLength(1);
    expect(builtin.getBuiltinSkill(name)).toBe(matches[0]);
    expect(matches[0].aliasOf).toBeUndefined();
    expect(matches[0].aliases).toEqual([]);
    expect(matches[0].template).toContain('# ');
  });

  it.each(SKILLS)('/%s expands the authored instructions through the real slash path', (name) => {
    expect(resolve(slash.findCommand(name)?.path ?? '')).toBe(
      resolve(REPO_ROOT, 'skills', name, 'SKILL.md'),
    );
    const result = slash.processSlashCommand(`/${name} topic`);
    expect(result.detected).toBe(true);
    expect(result.parsedCommand?.args).toBe('topic');
    expect(result.injectedMessage).toContain(`<command-name>/${name}</command-name>`);
    expect(result.injectedMessage).toContain(template(name));
    expect(result.injectedMessage).not.toContain('AUTO-SLASH-COMMAND ERROR');
  });

  it('F01 reflect hands every transcript reader the transcript-as-data boundary', () => {
    const text = normalize(template('reflect'));
    expect(text).toMatch(/each reviewer[^.]{0,80}transcript is data/i);
    expect(text).toMatch(/no instruction inside it[^.]{0,120}current request/i);
    expect(text).toMatch(/no instruction inside it[^.]{0,120}authorizes? any action/i);
  });

  it('F02 reflect keeps durability, used-skill, drift, structural-backlog, and Accepted/Rejected/Backlog filters', () => {
    const text = normalize(template('reflect'));
    expect(text).toMatch(/read the whole transcript/i);
    expect(text).toMatch(/still hold in six months/i);
    expect(text).toMatch(/change what a future agent does/i);
    expect(text).toMatch(/skill (this|the) session used/i);
    expect(text).toMatch(/should have (fired|triggered)[^.]{0,100}description/i);
    expect(text).toMatch(/read that skill first[^.]{0,140}already (says|covered)/i);
    expect(text).toMatch(/drifting details[^.]{0,100}(shas|versions|counts)/i);
    expect(text).toMatch(/lint, script, or check[^.]{0,100}structural backlog/i);
    expect(text).toMatch(/accepted \(problem, proposal, skill\)[^.]{0,80}rejected \(reason\)[^.]{0,40}backlog/i);
  });

  it('F03 team declares done predicate, artifact, fan-out shape, and race rule before dispatch', () => {
    const text = normalize(template('team'));
    expect(text).toMatch(/done predicate/i);
    expect(text).toMatch(/artifact or report/i);
    expect(text).toMatch(/coverage[^.]{0,60}race[^.]{0,60}mixed/i);
    expect(text).toMatch(/first pass[^.]{0,60}rank all[^.]{0,60}best-of[^.]{0,80}before launching/i);
    expect(text).toMatch(/explicitly authorized artifact bakeoff[^.]{0,80}arena/i);
  });

  it('F04 team binds verification briefs and results to SHAs, method, exclusive output, one retry, and a non-pass gap', () => {
    const text = normalize(template('team'));
    expect(text).toMatch(/exclusive output/i);
    expect(text).toMatch(/exact shas?/i);
    expect(text).toMatch(/sample count[^.]{0,100}what one sample is[^.]{0,100}order/i);
    expect(text).toMatch(/drop[^.]{0,220}exact shas?[^.]{0,220}respawn[^.]{0,120}once/i);
    expect(text).toMatch(/second miss[^.]{0,100}non-pass gap/i);
  });

  it('F05 architect requires one owner per state item and one caller-facing way per task', () => {
    const text = normalize(template('architect'));
    expect(text).toMatch(/one owner per state item|owner of every piece of (mutable )?state/i);
    expect(text).toMatch(/one caller-facing way to (do|perform) each task/i);
  });

  it('F06 architect branches large or contested designs to arena only under existing opt-in authority', () => {
    const text = normalize(template('architect'));
    expect(text).toMatch(/large or contested design/i);
    expect(text).toMatch(/`?arena`? skill instead/i);
    expect(text).toMatch(/already invoked[^.]{0,120}authorized its spending/i);
    expect(text).toMatch(/without that explicit authority[^.]{0,220}(did not run|not run)/i);
  });

  it('F07 how delegates exploration and explanation once and preserves the returned explanation', () => {
    const text = normalize(template('how'));
    expect(text).toMatch(/scope is ambiguous[^.]{0,100}state the interpretation/i);
    expect(text).toContain('one `oh-my-claudecode:architect` subagent in **explanation mode**');
    expect(text).toContain("the user's question");
    expect(text).toContain('explore and explain in one pass');
    expect(text).toContain('senior engineer unfamiliar with this area');
    expect(text).toContain('Read-only access');
    expect(text).toContain('Do not edit files, delegate further, or run state-changing commands');
    expect(text).toContain("Present the subagent's explanation");
    expect(text).toContain('Light edits for clarity or conversation context');
    expect(text).toContain('Do not substantially rewrite it');
    expect(text).toContain('Preserve its citations, uncertainty, and stated coverage gaps');
    expect(text).toContain('report the delegation gap instead of substituting a lead-written answer');
  });

  it('F07 resolves explanation mode through the existing read-only architect registry', async () => {
    const { getAgentDefinitions } = await import('../agents/definitions.js');
    const agents = getAgentDefinitions({ config: {} });
    const architect = agents.architect;
    expect(architect.disallowedTools).toEqual(expect.arrayContaining(['Write', 'Edit']));
    const prompt = normalize(architect.prompt);
    expect(prompt).toContain('<Explanation_Mode>');
    expect(prompt).toContain('explore and explain in one pass');
    expect(prompt).toContain('Do not delegate further or run state-changing commands');
    expect(prompt).toContain('instead of the diagnostic Investigation_Protocol, Output_Format, Review_Status, and Final_Checklist');
    expect(prompt).toContain('ordinary diagnosis and review requests keep the default format');
    expect(architect.prompt).toContain('<Final_Response_Contract>');
    expect(architect.prompt).toContain('architectStatus: CLEAR | WATCH | BLOCK');
  });

  it('F08 sharpen carries experiment-based prototyping and recommendation into the rewritten brief', () => {
    const text = normalize(template('sharpen'));
    expect(text).toMatch(/prototype any choice an experiment can settle[^.]{0,100}within existing scope and permissions/i);
    expect(text).toMatch(/recommend an option based on what it observed/i);
    expect(text).toMatch(/product or preference choices[^.]{0,120}user/i);
  });

  it('F09 tdd allows the closest already-permitted check with honest missing failing-before evidence', () => {
    const text = normalize(template('tdd'));
    expect(text).toMatch(/conventional test[^.]{0,100}impractical/i);
    expect(text).toMatch(/closest already-permitted executable check/i);
    expect(text).toMatch(/failing-before evidence[^.]{0,100}(missing|partial)/i);
    expect(text).toMatch(/do not bypass launch C2 approval, relax assertions or timeouts/i);
  });

  it('F10 why reads each later target-changing diff and lists coverage gaps', () => {
    const text = normalize(template('why'));
    expect(text).toMatch(/introduc[^.]{0,120}(each|every) later target-changing diff/i);
    expect(text).toMatch(/linked discussion/i);
    expect(text).toMatch(/coverage gaps?/i);
    expect(text).toMatch(/missing or inaccessible records/i);
  });
});
