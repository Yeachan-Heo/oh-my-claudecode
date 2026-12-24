import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearSkillsCache,
  createBuiltinSkills,
  getBuiltinSkill,
  getBuiltinSkillPath,
  getSkillsDir,
} from '../../src/features/builtin-skills/skills.js';
import { hasInvocationFlag, selectSkillInvocationMode } from '../../src/features/builtin-skills/runtime-guidance.js';
import { detectSlashCommand, parseSlashCommand } from '../../src/hooks/auto-slash-command/detector.js';
import { getEntry, resolveCanonical } from '../../src/workflow/registry.js';

const originalCwd = process.cwd();
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalStateDir = process.env.OMC_STATE_DIR;
const originalDisableMultirepo = process.env.OMC_DISABLE_MULTIREPO;
const bundledSkillsDir = fileURLToPath(new URL('../../skills', import.meta.url));
const backtick = String.fromCharCode(96);
const routes = [
  ['ai-slop-cleaner', 'comments'],
  ['ai-slop-cleaner', 'agent-docs'],
  ['technical-writing', 'unslop'],
] as const;
let sandbox: string;
let configDir: string;
let projectDir: string;

before(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'omc-native-host-'));
  configDir = join(sandbox, 'config');
  projectDir = join(sandbox, 'project');
  mkdirSync(configDir);
  mkdirSync(projectDir);
  process.env.CLAUDE_CONFIG_DIR = configDir;
  process.env.OMC_STATE_DIR = join(sandbox, 'state');
  process.env.OMC_DISABLE_MULTIREPO = '1';
  // Prime runtime transforms before the removable cwd. Cold tsx imports under
  // projectDir retain a Windows cwd handle for the transform service lifetime.
  await import('../../src/hooks/auto-slash-command/executor.js');
  await import('../../src/hooks/auto-slash-command/index.js');
  process.chdir(projectDir);
  clearSkillsCache();
});

after(() => {
  clearSkillsCache();
  process.chdir(originalCwd);
  for (const [key, value] of [
    ['CLAUDE_CONFIG_DIR', originalConfigDir],
    ['OMC_STATE_DIR', originalStateDir],
    ['OMC_DISABLE_MULTIREPO', originalDisableMultirepo],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(sandbox, { recursive: true, force: true });
});

test('native host loads canonical bundled skills with no installed pstack', () => {
  assert.deepEqual(readdirSync(configDir), []);
  assert.equal(getSkillsDir(), bundledSkillsDir);
  const skills = createBuiltinSkills();
  assert.equal(new Set(skills.map((skill) => skill.name.toLowerCase())).size, skills.length);
  for (const name of ['ai-slop-cleaner', 'technical-writing']) {
    const skill = getBuiltinSkill(name);
    assert.ok(skill);
    assert.equal(skill.name, name);
    assert.equal(skill.aliasOf, undefined);
    assert.equal(getBuiltinSkillPath(name), join(bundledSkillsDir, name, 'SKILL.md'));
    assert.ok(skill.template.length > 0);
    assert.doesNotMatch(skill.template, /<selected-mode\b/);
  }
  for (const name of ['comments', 'agent-docs', 'unslop']) {
    assert.equal(getBuiltinSkill(name), undefined);
  }
});

test('native host classifies quality skills as canonical opt-in tools, not Tier0', () => {
  for (const name of ['ai-slop-cleaner', 'technical-writing']) {
    const entry = getEntry(name, 'skill');
    assert.ok(entry);
    assert.equal(entry.decision, 'keep');
    assert.equal(entry.tier, undefined);
    assert.equal(entry.canonicalTarget, undefined);
    assert.equal(entry.riskClass, 'advisory');
    assert.equal(resolveCanonical(name, 'skill'), entry);
  }
});

test('native host detector preserves flags, quoted scope, and review arguments', () => {
  for (const [skill, mode] of routes) {
    const args = `--${mode} "src/file with spaces.ts" --review`;
    const raw = `/${skill} ${args}`;
    assert.deepEqual(detectSlashCommand(raw), { command: skill, args, raw });
  }
  assert.equal(parseSlashCommand('/AI-SLOP-CLEANER --comments')?.command, 'ai-slop-cleaner');
});

test('native host detector ignores fenced invocations and leaves namespaces literal', () => {
  assert.equal(detectSlashCommand('```text\n/ai-slop-cleaner --comments\n```'), null);
  assert.equal(detectSlashCommand('Example /technical-writing --unslop'), null);
  assert.equal(detectSlashCommand('/oh-my-claudecode:execute --comments'), null);
  const parsed = detectSlashCommand('/oh-my-claudecode:ai-slop-cleaner --comments');
  assert.equal(parsed?.command, 'oh-my-claudecode:ai-slop-cleaner');
  assert.equal(parsed?.args, '--comments');
});

for (const [skill, mode] of routes) {
  test(`native host selects ${skill} --${mode} deterministically`, () => {
    assert.equal(selectSkillInvocationMode(skill, `--${mode} src/a.ts --review`), mode);
    assert.equal(selectSkillInvocationMode(skill.toUpperCase(), `src/a.ts\t--${mode}`), mode);
    assert.equal(selectSkillInvocationMode(skill, `--${mode} --${mode}`), mode);
    assert.equal(selectSkillInvocationMode(skill, `"src/ --wrong-mode more.ts" --${mode}`), mode);
    assert.equal(selectSkillInvocationMode(skill, 'src/a.ts --review'), undefined);
  });
}

test('native host preserves explicit modes between quoted spans and masks matching backtick runs', () => {
  for (const [skill, mode] of routes) {
    const flag = `--${mode}`;
    for (const length of [1, 2, 3, 4]) {
      const delimiter = backtick.repeat(length);
      const scopeA = `${delimiter}src/a.ts${delimiter}`;
      const scopeB = `${delimiter}src/b.ts${delimiter}`;
      const cases: Array<[string, typeof mode | undefined]> = [
        [`${scopeA} ${flag} ${scopeB}`, mode],
        [`${scopeA} ${scopeB} ${flag}`, mode],
        [`${delimiter}scope -- ignored${delimiter} ${flag}`, mode],
        [`${delimiter}scope ' " more${delimiter} ${flag} ${scopeB}`, mode],
        [`${scopeA} -- ${flag}`, undefined],
        [`${delimiter}scope ${flag} more${delimiter}`, undefined],
        [`${delimiter}scope \\${delimiter} ${flag} more${delimiter}`, undefined],
        [`${delimiter}scope ${flag}`, undefined],
      ];
      for (const embeddedLength of [1, 2, 3, 4, 5].filter((value) => value !== length)) {
        const embedded = backtick.repeat(embeddedLength);
        cases.push(
          [`${delimiter}scope${embedded} ${flag} more${delimiter}`, undefined],
          [`${delimiter}scope ${embedded} ${flag} more${delimiter}`, undefined],
          [`${delimiter}scope ${embedded} more${delimiter} ${flag} ${scopeB}`, mode],
          [`${delimiter}scope ${embedded} ${flag}`, undefined],
          [`${delimiter}scope \\${embedded} ${flag} more${delimiter}`, undefined],
        );
      }
      const escapedDelimiter = `${delimiter}scope \\${delimiter} still${delimiter} ${flag} ${scopeB}`;
      assert.equal(selectSkillInvocationMode(skill, escapedDelimiter), mode, escapedDelimiter);
      for (const [args, expected] of cases) {
        assert.equal(selectSkillInvocationMode(skill, args), expected, `${skill}: ${args}`);
      }
    }
    for (const quote of ['"', "'"]) {
      const scope = `${quote}src/ ${backtick} ${flag} more${quote}`;
      assert.equal(selectSkillInvocationMode(skill, scope), undefined);
      assert.equal(selectSkillInvocationMode(skill, `${scope} ${flag} ${scope}`), mode);
    }
  }
});

test('native host treats paired backslashes literally and escapes whole backtick runs', () => {
  for (const [skill, mode] of routes) {
    const flag = `--${mode}`;
    for (const length of [1, 2, 3, 4]) {
      const delimiter = backtick.repeat(length);
      for (const backslashCount of [1, 2, 3, 4]) {
        const backslashes = '\\'.repeat(backslashCount);
        for (const embeddedLength of [1, 2, 3, 4, 5]) {
          const embedded = backtick.repeat(embeddedLength);
          const closesScope = backslashCount % 2 === 0 && embeddedLength === length;
          const args = `${delimiter}scope ${backslashes}${embedded} ${flag} more${delimiter}`;
          assert.equal(selectSkillInvocationMode(skill, args), closesScope ? mode : undefined, `${skill}: ${args}`);
          if (!closesScope) {
            const afterClose = `${delimiter}scope ${backslashes}${embedded} more${delimiter} ${flag}`;
            assert.equal(selectSkillInvocationMode(skill, afterClose), mode, `${skill}: ${afterClose}`);
          }
        }
      }
    }
  }
});

test('native host honors end-of-options between backtick scope spans', () => {
  for (const [skill, mode] of routes) {
    for (const length of [1, 2, 3, 4]) {
      const delimiter = backtick.repeat(length);
      const args = `${delimiter}src/a.ts${delimiter} -- ${delimiter}src/b.ts${delimiter} --${mode}`;
      assert.equal(selectSkillInvocationMode(skill, args), undefined, args);
    }
  }
});

test('native host rejects conflicting modes between backtick scope spans', () => {
  for (const length of [1, 2, 3, 4]) {
    const delimiter = backtick.repeat(length);
    const args = `--comments ${delimiter}src/a.ts${delimiter} --agent-docs ${delimiter}src/b.ts${delimiter}`;
    assert.throws(
      () => selectSkillInvocationMode('ai-slop-cleaner', args),
      /Conflicting modes.*--comments.*--agent-docs/,
      args,
    );
  }
});

test('native host does not select partial tokens, wrong skills, or namespaces', () => {
  for (const [skill, mode] of routes) {
    for (const args of [
      `--${mode}-extra`, `--${mode}=true`, `prefix--${mode}`, `"--${mode}"`, `\`--${mode}\``,
      `"src/ --${mode} more.ts"`, `'src/ --${mode} more.ts'`, `-- --${mode}`,
      `\\--${mode}`, `"unterminated --${mode}`, `src/\\ --${mode}`, `"src/"--${mode}`,
      `${backtick.repeat(2)}src/ --${mode} more.ts${backtick.repeat(2)}`,
      `${backtick}src/\\${backtick} --${mode} more.ts${backtick}`,
      `${backtick.repeat(2)}scope ${backtick} --${mode} more${backtick.repeat(2)}`,
      `${backtick.repeat(2)}scope${backtick} --${mode} more${backtick.repeat(2)}`,
    ]) {
      assert.equal(selectSkillInvocationMode(skill, args), undefined, args);
    }
    assert.equal(selectSkillInvocationMode(`oh-my-claudecode:${skill}`, `--${mode}`), undefined);
  }
  assert.equal(selectSkillInvocationMode('ai-slop-cleaner', '--unslop'), undefined);
  assert.equal(selectSkillInvocationMode('technical-writing', '--comments --agent-docs'), undefined);
  assert.equal(selectSkillInvocationMode('execute', '--comments --agent-docs --unslop'), undefined);
  assert.equal(hasInvocationFlag('--autoresearch mission', '--autoresearch'), true);
  assert.equal(hasInvocationFlag('--autoresearch-extra mission', '--autoresearch'), false);
});

test('native host rejects conflicting supported modes without expanding or executing arguments', () => {
  for (const args of ['--comments --agent-docs', '--agent-docs src/a.ts --comments --review']) {
    assert.throws(
      () => selectSkillInvocationMode('ai-slop-cleaner', args),
      /Conflicting modes.*--(?:comments|agent-docs).*--(?:comments|agent-docs).*Select only one/,
    );
  }
  const sentinel = join(sandbox, 'selector-command-executed');
  const payload = `--comments !node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'bad')"`;
  assert.equal(selectSkillInvocationMode('ai-slop-cleaner', payload), 'comments');
  assert.equal(existsSync(sentinel), false);
  assert.equal(existsSync(join(sandbox, 'state')), false);
  assert.equal(existsSync(join(projectDir, '.omc')), false);
  assert.deepEqual(readdirSync(configDir), []);
});

test('native components to quality script runs real positive and negative fixtures without a scheduler', () => {
  const script = fileURLToPath(new URL('../../scripts/quality-audit.mjs', import.meta.url));
  const fixtures = fileURLToPath(new URL('./fixtures', import.meta.url));
  const run = (mode: string, file: string, input?: string) => {
    const child = spawnSync('node', [script, `--${mode}`, file], {
      cwd: projectDir,
      env: process.env,
      encoding: 'utf-8',
      input,
      timeout: 10_000,
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.stderr, '');
    const output = JSON.parse(child.stdout);
    assert.equal(output.mode, mode);
    assert.equal(output.semanticAuditComplete, false);
    return { status: child.status, output };
  };

  for (const [skill, expectedMode] of routes) {
    const parsed = detectSlashCommand(`/${skill} --${expectedMode} requested-scope`);
    assert.ok(parsed);
    assert.equal(getBuiltinSkillPath(parsed.command), join(bundledSkillsDir, skill, 'SKILL.md'));
    assert.equal(getEntry(parsed.command, 'skill')?.decision, 'keep');
    assert.equal(getEntry(parsed.command, 'skill')?.tier, undefined);
    assert.ok(getBuiltinSkill(parsed.command)?.template);
    const mode = selectSkillInvocationMode(parsed.command, parsed.args);
    assert.equal(mode, expectedMode);

    if (mode === 'unslop') {
      const clean = run(mode, join(fixtures, 'unslop-compliant.txt'));
      assert.equal(clean.status, 0);
      assert.deepEqual(clean.output.findings, []);
      const flagged = run(mode, join(fixtures, 'unslop-flagged.txt'));
      assert.equal(flagged.status, 1);
      assert.deepEqual(flagged.output.findings.map((finding: { ruleId: number }) => finding.ruleId), [5, 7, 7, 8, 9, 20, 22, 23, 31]);
      continue;
    }

    const fixture = join(fixtures, `${mode}-valid.json`);
    const valid = run(mode!, fixture);
    assert.equal(valid.status, 0);
    assert.equal(valid.output.ok, true);
    const invalid = JSON.parse(readFileSync(fixture, 'utf-8'));
    if (mode === 'agent-docs') delete invalid.claims[0].enforcement;
    else invalid.files[0].after += '\nconst changedApplicationBehavior = true;\n';
    const rejected = run(mode!, '-', JSON.stringify(invalid));
    assert.equal(rejected.status, 1);
    assert.equal(rejected.output.ok, false);
    assert.ok(rejected.output.issues.some((issue: { id: string }) => issue.id === (
      mode === 'agent-docs' ? 'agent-docs.enforcement-required' : 'comments.comment-only'
    )));
  }
  assert.equal(existsSync(join(sandbox, 'state')), false);
  assert.equal(existsSync(join(projectDir, '.omc')), false);
});

test('executor integration through actual discovery, formatting, and hook', async () => {
  // Keep this import inside the integration lane so missing production dependencies
  // fail this lane without hiding the independently runnable native host checks.
  const { discoverAllCommands, executeSlashCommand, findCommand } = await import('../../src/hooks/auto-slash-command/executor.js');
  const { createAutoSlashCommandHook } = await import('../../src/hooks/auto-slash-command/index.js');
  const expand = (input: string) => {
    const parsed = detectSlashCommand(input);
    assert.ok(parsed);
    return executeSlashCommand(parsed);
  };

  // discovers actual bundled canonical files without aliases or external plugins
  {
    const commands = discoverAllCommands();
    assert.equal(new Set(commands.map((command) => command.name.toLowerCase())).size, commands.length);
    for (const skill of ['ai-slop-cleaner', 'technical-writing']) {
      assert.equal(findCommand(skill)?.path, join(bundledSkillsDir, skill, 'SKILL.md'));
      assert.equal(findCommand(skill)?.metadata.aliasOf, undefined);
    }
  }

  // expands every explicit mode and retains scope, arguments, and review restrictions
  {
    for (const [skill, mode] of routes) {
      const args = `--${mode} "src/file with spaces.ts" --review`;
      const result = expand(`/${skill} ${args}`);
      assert.equal(result.success, true, result.error);
      const text = result.replacementText!;
      assert.ok(text.includes(`<selected-mode skill="${skill}" mode="${mode}" />`));
      assert.ok(text.includes(`Follow the \`${mode}\` mode defined in this skill body`));
      assert.ok(text.includes(`**Arguments**: ${args}`));
      assert.ok(text.includes('**Scope**: skill'));
      assert.ok(text.includes('any --review restriction'));
      assert.ok(text.includes('does not activate a stateful workflow'));
    }
  }

  // keeps ordinary invocations and --review unchanged without selecting modes
  {
    for (const skill of ['ai-slop-cleaner', 'technical-writing']) {
      const args = 'src/a.ts --review';
      const result = expand(`/${skill} ${args}`);
      assert.equal(result.success, true, result.error);
      assert.doesNotMatch(result.replacementText!, /<selected-mode\b/);
      assert.ok(result.replacementText!.includes(`**Arguments**: ${args}`));
      assert.ok(result.replacementText!.includes(findCommand(skill)!.content!.trim()));
    }
  }

  // ignores partial tokens and flags for the wrong skill
  {
    for (const [skill, mode] of routes) {
      for (const args of [`--${mode}-extra`, `--${mode}=true`]) {
        const result = expand(`/${skill} ${args}`);
        assert.equal(result.success, true, result.error);
        assert.doesNotMatch(result.replacementText!, /<selected-mode\b/);
      }
    }
    for (const input of ['/ai-slop-cleaner --unslop', '/technical-writing --comments --agent-docs']) {
      const result = expand(input);
      assert.equal(result.success, true, result.error);
      assert.doesNotMatch(result.replacementText!, /<selected-mode\b/);
    }
  }

  // reports a conflicting-mode error instead of returning an expansion
  {
    const result = expand('/ai-slop-cleaner --comments --agent-docs src/a.ts');
    assert.equal(result.success, false);
    assert.match(result.error!, /Conflicting modes.*--comments.*--agent-docs/);
    assert.equal(result.replacementText, undefined);
  }

  // does not execute user-supplied commands from mode arguments
  {
    const sentinel = join(sandbox, 'executor-command-executed');
    const args = `--comments !node -e "require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'bad')"`;
    const result = expand(`/ai-slop-cleaner ${args}`);
    assert.equal(result.success, true, result.error);
    assert.ok(result.replacementText!.includes(args));
    assert.equal(existsSync(sentinel), false);
  }

  // preserves project command precedence and does not apply skill modes to commands
  {
    const commandsDir = join(projectDir, '.claude', 'commands');
    mkdirSync(commandsDir, { recursive: true });
    const commandPath = join(commandsDir, 'ai-slop-cleaner.md');
    writeFileSync(commandPath, '---\ndescription: Local command\n---\nLocal command body');
    try {
      assert.equal(findCommand('ai-slop-cleaner')?.path, commandPath);
      const result = expand('/ai-slop-cleaner --comments --agent-docs src/a.ts');
      assert.equal(result.success, true, result.error);
      assert.ok(result.replacementText!.includes('**Scope**: project'));
      assert.ok(result.replacementText!.includes('Local command body'));
      assert.doesNotMatch(result.replacementText!, /<selected-mode\b/);
    } finally {
      rmSync(join(projectDir, '.claude'), { recursive: true, force: true });
    }
  }

  // keeps namespace handling unchanged instead of claiming parser support is execution support
  {
    assert.equal(findCommand('oh-my-claudecode:ai-slop-cleaner'), null);
    const result = expand('/oh-my-claudecode:ai-slop-cleaner --comments');
    assert.equal(result.success, false);
    assert.match(result.error!, /not found/);
  }

  // deduplicates hook expansion, ignores fences and injected tags, and writes no state
  {
    const hook = createAutoSlashCommandHook();
    const input = { sessionId: 'native-host', messageId: 'quality-pass' };
    const parts = [{ type: 'text', text: '/ai-slop-cleaner --comments src/a.ts' }];
    const result = hook.processMessage(input, parts);
    assert.equal(result.detected, true);
    assert.match(result.injectedMessage!, /<selected-mode skill="ai-slop-cleaner" mode="comments" \/>/);
    assert.equal(hook.processMessage(input, parts).detected, false);
    assert.equal(hook.processMessage({ messageId: 'injected' }, [{ type: 'text', text: result.injectedMessage! }]).detected, false);
    assert.equal(hook.processMessage({ messageId: 'fenced' }, [{ type: 'text', text: '```\n/ai-slop-cleaner --comments\n```' }]).detected, false);
    hook.clearSession('native-host');
    assert.equal(hook.processMessage(input, parts).detected, true);
    hook.clearSession('native-host');
    assert.equal(existsSync(join(sandbox, 'state')), false);
    assert.equal(existsSync(join(projectDir, '.omc')), false);
    assert.deepEqual(readdirSync(configDir), []);
  }
});
