/* global process, URL */
// Model alias of a model group (routing.modelAliases, OMC_MODEL_ALIAS_*) in the pre-tool hook: a call with no model
// and no agents.<name>.model takes the alias of its group. Explicit models and agent models win, forceInherit keeps
// its own behaviour, and on Bedrock and Vertex the alias never skips the provider denials.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './_helpers.mjs';

const HOOK = fileURLToPath(new URL('../../../scripts/pre-tool-enforcer.mjs', import.meta.url));

describe.skipIf(process.platform === 'win32')('model alias of a model group in the pre-tool hook', () => {
  let tmp;
  let pluginRoot;
  let userConfig;
  let projectConfig;
  let claudeConfigFile;
  let workingConfigFile;

  beforeAll(() => {
    tmp = makeTmp('agent-model-alias-');
    pluginRoot = join(tmp.dir, 'plugin');
    userConfig = join(tmp.dir, 'xdg', 'claude-omc', 'config.jsonc');
    projectConfig = join(tmp.dir, '.claude', 'omc.jsonc');
    claudeConfigFile = join(tmp.home, '.claude', '.omc-config.json');
    workingConfigFile = join(tmp.dir, '.omc', 'config.json');
    // Agent definitions: the group of each call comes from the `model:` line here (plugin root is searched first).
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    writeFileSync(join(pluginRoot, 'agents', 'executor.md'), '---\nname: executor\nmodel: opus\n---\n\nTest agent body.\n');
    writeFileSync(join(pluginRoot, 'agents', 'sonnet-helper.md'), '---\nname: sonnet-helper\nmodel: sonnet\n---\n\nTest agent body.\n');
    writeFileSync(join(pluginRoot, 'agents', 'inherit-helper.md'), '---\nname: inherit-helper\nmodel: inherit\n---\n\nTest agent body.\n');
  });
  afterAll(() => tmp.cleanup());

  // Both config files start empty for every test; a test writes the ones it needs.
  const setConfig = (file, doc) => {
    rmSync(file, { force: true });
    if (doc === undefined) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(doc));
  };
  beforeEach(() => {
    setConfig(userConfig, undefined);
    setConfig(projectConfig, undefined);
    setConfig(claudeConfigFile, undefined);
    setConfig(workingConfigFile, undefined);
    rmSync(join(tmp.dir, '.claude', 'agents'), { recursive: true, force: true });
  });

  // The hook runs on its own: the environment is built from scratch, so no provider or OMC variable leaks in.
  // Output: `denied` for a deny decision, `model` for the model the hook writes into updatedInput (null when none).
  const run = (toolInput, extraEnv = {}) => {
    const env = {
      PATH: process.env.PATH,
      HOME: tmp.home,
      USERPROFILE: tmp.home,
      XDG_CONFIG_HOME: join(tmp.dir, 'xdg'),
      CLAUDE_CONFIG_DIR: join(tmp.home, '.claude'),
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      NODE_ENV: 'test',
      ...extraEnv,
    };
    for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
    const result = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Agent', tool_input: toolInput, session_id: 'agent-model-alias-test', cwd: tmp.dir }),
      encoding: 'utf8',
      env,
      cwd: tmp.dir,
      timeout: 20000,
    });
    expect(result.error, 'hook did not start').toBeUndefined();
    let output = null;
    try { output = JSON.parse(result.stdout); } catch { /* no output: the call is allowed unchanged */ }
    const hook = output?.hookSpecificOutput ?? {};
    return {
      denied: hook.permissionDecision === 'deny',
      model: hook.updatedInput?.model ?? null,
      stdout: result.stdout.slice(0, 200),
    };
  };
  const executor = { subagent_type: 'executor', description: 'alias test' };

  it('(1) OMC_MODEL_ALIAS_OPUS=fable: a call of an opus agent with no model gets fable', () => {
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBe('fable');
  });
  it('(2) an explicit model on the call wins over the alias', () => {
    expect(run({ ...executor, model: 'sonnet' }, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBeNull();
  });
  it('(3) agents.executor.model in the user config wins over the alias', () => {
    setConfig(userConfig, { agents: { executor: { model: 'haiku' } } });
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBe('haiku');
  });
  it('(4) a group without an alias is unchanged', () => {
    expect(run({ ...executor, subagent_type: 'sonnet-helper' }, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBeNull();
  });
  it('(5) an agent whose definition inherits the session model has no group and gets no alias', () => {
    expect(run({ ...executor, subagent_type: 'inherit-helper' }, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBeNull();
  });
  it('(6) without any alias the call is unchanged', () => {
    expect(run(executor).model).toBeNull();
  });
  it('(7) an unknown alias value sets nothing and denies nothing', () => {
    const r = run(executor, { OMC_MODEL_ALIAS_OPUS: 'gpt-9' });
    expect(r.model).toBeNull();
    expect(r.denied).toBe(false);
  });
  it('(8) inherit sets no model: the call keeps the model of its agent definition', () => {
    const r = run(executor, { OMC_MODEL_ALIAS_OPUS: 'inherit', CLAUDE_MODEL: 'claude-sonnet-5' });
    expect(r.model).toBeNull();
    expect(r.denied).toBe(false);
  });
  it('(9) inherit with a session model that has no tier sets nothing', () => {
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'inherit', CLAUDE_MODEL: 'gpt-5' }).model).toBeNull();
  });
  it('(10) the project file wins over the user file', () => {
    setConfig(userConfig, { routing: { modelAliases: { opus: 'haiku' } } });
    setConfig(projectConfig, { routing: { modelAliases: { opus: 'sonnet' } } });
    expect(run(executor).model).toBe('sonnet');
  });
  it('(11) the environment wins over the project file', () => {
    setConfig(projectConfig, { routing: { modelAliases: { opus: 'sonnet' } } });
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBe('fable');
  });
  it('(12) the user file is used when the project file has no alias for the group', () => {
    setConfig(userConfig, { routing: { modelAliases: { opus: 'haiku' } } });
    expect(run(executor).model).toBe('haiku');
  });
  it('(13) forceInherit leaves the call alone: no alias is written', () => {
    const r = run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable', OMC_ROUTING_FORCE_INHERIT: 'true' });
    expect(r.model).toBeNull();
    expect(r.denied).toBe(false);
  });
  it('(14) Bedrock: an alias to a tier the provider cannot resolve sets nothing', () => {
    const r = run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable', CLAUDE_CODE_USE_BEDROCK: '1' });
    expect(r.model).toBeNull();
    expect(r.denied).toBe(false);
  });
  it('(15) Bedrock: an alias to a tier with a provider model sets it', () => {
    expect(run(executor, {
      OMC_MODEL_ALIAS_OPUS: 'fable',
      CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'us.anthropic.claude-fable-5',
    }).model).toBe('fable');
  });
  it('(16) Vertex: an alias to a tier the provider cannot resolve sets nothing', () => {
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable', CLAUDE_CODE_USE_VERTEX: '1' }).model).toBeNull();
  });
  it('(17) Vertex: an alias to a tier with a provider model sets it', () => {
    expect(run(executor, {
      OMC_MODEL_ALIAS_OPUS: 'fable',
      CLAUDE_CODE_USE_VERTEX: '1',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'vertex_ai/claude-fable-5',
    }).model).toBe('fable');
  });
  it('(19) routing.forceInherit in the project omc.jsonc keeps the call on its definition model (no alias)', () => {
    setConfig(projectConfig, { routing: { forceInherit: true, modelAliases: { opus: 'fable' } } });
    const r = run(executor);
    expect(r.model).toBeNull();
    expect(r.denied).toBe(false);
  });
  it('(20) routing.forceInherit in the user omc.jsonc keeps the call on its definition model (no alias)', () => {
    setConfig(userConfig, { routing: { forceInherit: true } });
    setConfig(projectConfig, { routing: { modelAliases: { opus: 'fable' } } });
    expect(run(executor).model).toBeNull();
  });
  it('(21) a project omc.jsonc with forceInherit false wins over a user file with true', () => {
    setConfig(userConfig, { routing: { forceInherit: true } });
    setConfig(projectConfig, { routing: { forceInherit: false } });
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBe('fable');
  });
  it('(22) a custom ANTHROPIC_BASE_URL keeps the call on its definition model (no alias)', () => {
    const r = run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable', ANTHROPIC_BASE_URL: 'https://llm-proxy.example.net/v1' });
    expect(r.model).toBeNull();
    expect(r.denied).toBe(false);
  });
  it('(23) an Anthropic base URL does not stop the alias', () => {
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable', ANTHROPIC_BASE_URL: 'https://api.anthropic.com' }).model).toBe('fable');
  });
  it('(24) a bare agent name with its own definition in the project agents directory gets no alias', () => {
    mkdirSync(join(tmp.dir, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(tmp.dir, '.claude', 'agents', 'executor.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBeNull();
  });
  it('(25) the namespaced plugin agent still gets the alias next to a same-named own definition', () => {
    mkdirSync(join(tmp.dir, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(tmp.dir, '.claude', 'agents', 'executor.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    expect(run({ ...executor, subagent_type: 'oh-my-claudecode:executor' }, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBe('fable');
  });
  it('(26) routing.forceInherit true in the project .omc/config.json counts when the user file has no routing', () => {
    setConfig(claudeConfigFile, {});
    setConfig(workingConfigFile, { routing: { forceInherit: true } });
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBeNull();
  });
  it('(27) routing.forceInherit true in the user .omc-config.json counts when the project file has no routing', () => {
    setConfig(claudeConfigFile, { routing: { forceInherit: true } });
    setConfig(workingConfigFile, {});
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBeNull();
  });
  it('(28) without forceInherit in either config.json the alias applies', () => {
    setConfig(claudeConfigFile, {});
    setConfig(workingConfigFile, { routing: { forceInherit: false } });
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBe('fable');
  });
  it('(18) forceInherit on Bedrock: the [1m] session denial still applies with an alias set', () => {
    const r = run(executor, {
      OMC_MODEL_ALIAS_OPUS: 'fable',
      CLAUDE_CODE_USE_BEDROCK: '1',
      OMC_ROUTING_FORCE_INHERIT: 'true',
      ANTHROPIC_MODEL: 'global.anthropic.claude-sonnet-4-6[1m]',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'us.anthropic.claude-fable-5',
    });
    expect(r.denied, r.stdout).toBe(true);
    expect(r.model).toBeNull();
  });
  it.each([
    ['the project omc.jsonc', () => projectConfig],
    ['the user config.jsonc', () => userConfig],
    ['the project .omc/config.json', () => workingConfigFile],
    ['the user .omc-config.json', () => claudeConfigFile],
  ])('(29) OMC_ROUTING_FORCE_INHERIT=false wins over forceInherit true in %s', (_name, file) => {
    setConfig(file(), { routing: { forceInherit: true } });
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable' }).model).toBeNull();
    expect(run(executor, { OMC_MODEL_ALIAS_OPUS: 'fable', OMC_ROUTING_FORCE_INHERIT: 'false' }).model).toBe('fable');
  });
});

// Not skipped on Windows: there a linked directory is a junction, so the link test runs on every platform.
describe('own agent definitions in linked subdirectories of .claude/agents', () => {
  let tmp;
  let pluginRoot;
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const agentsDir = () => join(tmp.dir, '.claude', 'agents');

  beforeAll(() => {
    tmp = makeTmp('agent-definition-link-');
    pluginRoot = join(tmp.dir, 'plugin');
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    writeFileSync(join(pluginRoot, 'agents', 'executor.md'), '---\nname: executor\nmodel: opus\n---\n\nTest agent body.\n');
  });
  afterAll(() => tmp.cleanup());
  beforeEach(() => {
    rmSync(join(tmp.dir, '.claude'), { recursive: true, force: true });
    rmSync(join(tmp.home, '.claude', 'agents'), { recursive: true, force: true });
  });

  // The model the hook writes for an executor call (null when the call keeps its own definition's model).
  const modelOf = () => {
    const result = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: 'Agent', tool_input: { subagent_type: 'executor', description: 'alias test' }, session_id: 'agent-definition-link', cwd: tmp.dir }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: tmp.home,
        USERPROFILE: tmp.home,
        XDG_CONFIG_HOME: join(tmp.dir, 'xdg'),
        CLAUDE_CONFIG_DIR: join(tmp.home, '.claude'),
        CLAUDE_PLUGIN_ROOT: pluginRoot,
        NODE_ENV: 'test',
        OMC_MODEL_ALIAS_OPUS: 'fable',
      },
      cwd: tmp.dir,
      timeout: 20000,
    });
    expect(result.error, 'hook did not finish').toBeUndefined();
    let output = null;
    try { output = JSON.parse(result.stdout); } catch { /* no output: the call is allowed unchanged */ }
    return output?.hookSpecificOutput?.updatedInput?.model ?? null;
  };

  it('a definition that is reachable only through a linked subdirectory counts: the alias is not set', () => {
    const shared = join(tmp.dir, 'shared-agents');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'executor.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    mkdirSync(agentsDir(), { recursive: true });
    symlinkSync(shared, join(agentsDir(), 'linked'), linkType);
    expect(modelOf()).toBeNull();
  });

  it('a plain nested subdirectory with the definition counts too', () => {
    mkdirSync(join(agentsDir(), 'group'), { recursive: true });
    writeFileSync(join(agentsDir(), 'group', 'executor.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    expect(modelOf()).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('a FIFO named *.md in the agents directory is skipped: the alias applies when nothing else declares the name', () => {
    mkdirSync(agentsDir(), { recursive: true });
    execFileSync('mkfifo', [join(agentsDir(), 'other.md')]);
    expect(modelOf()).toBe('fable');
  });

  it.skipIf(process.platform === 'win32')('a FIFO named <name>.md directly in the agents directory is skipped without blocking, and the alias applies', () => {
    mkdirSync(agentsDir(), { recursive: true });
    execFileSync('mkfifo', [join(agentsDir(), 'executor.md')]);
    expect(modelOf()).toBe('fable');
  });

  it.skipIf(process.platform === 'win32')('a symlink to a FIFO named <name>.md directly in the agents directory is skipped without blocking, and the alias applies', () => {
    mkdirSync(agentsDir(), { recursive: true });
    const fifo = join(tmp.dir, 'fifo-target.md');
    execFileSync('mkfifo', [fifo]);
    symlinkSync(fifo, join(agentsDir(), 'executor.md'), 'file');
    expect(modelOf()).toBe('fable');
  });

  it('a link back to an agents directory already searched ends the search: the alias applies when nothing declares the name', () => {
    mkdirSync(agentsDir(), { recursive: true });
    symlinkSync(agentsDir(), join(agentsDir(), 'self'), linkType);
    expect(modelOf()).toBe('fable');
  });

  it('a link to an ancestor of the agents directory is not entered: a definition only reachable through it does not count', () => {
    // The link goes to the parent of the agents directory, not to tmp.dir: tmp.dir lies above the test home, so a link to it
    // is refused as a broad directory, which is another rule.
    mkdirSync(join(tmp.dir, '.claude', 'ancestor-defs'), { recursive: true });
    writeFileSync(join(tmp.dir, '.claude', 'ancestor-defs', 'executor.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    mkdirSync(agentsDir(), { recursive: true });
    symlinkSync(join(tmp.dir, '.claude'), join(agentsDir(), 'up'), linkType);
    try {
      expect(modelOf()).toBe('fable');
    } finally {
      rmSync(join(tmp.dir, '.claude', 'ancestor-defs'), { recursive: true, force: true });
    }
  });

  it('a link to a directory beside the agents directory is entered: the same definition counts there', () => {
    // The control for the ancestor case above: this target is not an ancestor of the agents directory, so the definition in it is found.
    mkdirSync(join(tmp.dir, '.claude', 'sibling-defs'), { recursive: true });
    writeFileSync(join(tmp.dir, '.claude', 'sibling-defs', 'executor.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    mkdirSync(agentsDir(), { recursive: true });
    symlinkSync(join(tmp.dir, '.claude', 'sibling-defs'), join(agentsDir(), 'sibling'), linkType);
    try {
      expect(modelOf()).toBeNull();
    } finally {
      rmSync(join(tmp.dir, '.claude', 'sibling-defs'), { recursive: true, force: true });
    }
  });

  it('a link to the home directory is not entered: a definition only reachable through it does not count', () => {
    mkdirSync(join(tmp.home, 'home-defs'), { recursive: true });
    writeFileSync(join(tmp.home, 'home-defs', 'executor.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    mkdirSync(agentsDir(), { recursive: true });
    symlinkSync(tmp.home, join(agentsDir(), 'home'), linkType);
    try {
      expect(modelOf()).toBe('fable');
    } finally {
      rmSync(join(tmp.home, 'home-defs'), { recursive: true, force: true });
    }
  });

  // The project agents directory holds AGENT_DEFINITION_ENTRY_LIMIT (2000, scripts/pre-tool-enforcer.mjs) entries that are not .md files,
  // so the walk reads them all and then has no budget left for the user agents directory, whose one file declares executor under another name.
  it('a search that reads more directory entries than the limit ends and declares nothing', () => {
    mkdirSync(agentsDir(), { recursive: true });
    for (let i = 0; i < 2000; i++) writeFileSync(join(agentsDir(), `filler-${i}.txt`), '');
    const userAgents = join(tmp.home, '.claude', 'agents');
    mkdirSync(userAgents, { recursive: true });
    writeFileSync(join(userAgents, 'other.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    expect(modelOf()).toBe('fable');
  });

  // The same full project agents directory, and executor.md directly in the user agents directory: that file is found without the walk.
  it('a file named <name>.md directly in an agents directory is found after the entry limit is reached', () => {
    mkdirSync(agentsDir(), { recursive: true });
    for (let i = 0; i < 2000; i++) writeFileSync(join(agentsDir(), `filler-${i}.txt`), '');
    const userAgents = join(tmp.home, '.claude', 'agents');
    mkdirSync(userAgents, { recursive: true });
    writeFileSync(join(userAgents, 'executor.md'), '---\nname: executor\nmodel: haiku\n---\n\nOwn agent body.\n');
    expect(modelOf()).toBeNull();
  });
});
