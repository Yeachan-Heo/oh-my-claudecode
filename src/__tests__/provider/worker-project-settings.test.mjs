/* global process, URL */
// Project settings cannot widen a provider worker: workerArgs replaces the caller's
// --setting-sources with `user` and takes out the widening flags, the wrapper reads the project
// settings files of the worker directory itself (plus settings.local.json of the main checkout in a
// linked work tree) and carries what restricts only into the settings copy; a file that cannot be
// read aborts the start before the key is read. Claude roles stay untouched.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const settingsLib = require('../../../scripts/provider/lib/settings.cjs');
const WORKER_SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-worker.cjs', import.meta.url));
const abs = (dir2, rest) => `Read(//${dir2.replace(/^\/+/, '')}/${rest})`;
// The line a file with an import leaves when a Read deny or ask rule is configured: why, and what to do instead.
const SKIPPED = 'a Read deny or ask rule is configured, so imports are not pre-read; inline the imported text in the instruction file or remove the rule';
// The line of a chain file that a Read rule may cover or that is reached through a link: why, and what to do instead.
const COVERED = 'narrow the Read rule so it cannot cover the instruction file, or remove it';
const LINKED = 'replace the link with the file itself or remove the Read rule';
// The text of the append, empty when the worker carried nothing into it.
const appendedText = (r) => (r.argv.includes('--append-system-prompt-file') ? readFileSync(r.argv[r.argv.indexOf('--append-system-prompt-file') + 1], 'utf8') : '');
const appended = (r) => readFileSync(r.argv[r.argv.indexOf('--append-system-prompt-file') + 1], 'utf8');
const TEAM = { OMC_TEAM_WORKER: 'team-a/worker-1', OMC_TEAM_NAME: 'team-a', OMC_TEAM_ROLE: 'executor' };

describe.skipIf(process.platform === 'win32')('provider worker project settings', () => {
  let tmp;
  let realClaude;
  let counter = 0;
  beforeAll(() => {
    tmp = makeTmp('provider-project-settings-');
    realClaude = join(tmp.dir, 'real-claude');
    writeFileSync(realClaude, [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      'const home = process.env.HOME;',
      "fs.writeFileSync(home + '/fake.argv', JSON.stringify(process.argv.slice(2)));",
      "const i = process.argv.lastIndexOf('--settings'); if (i >= 0) { const v = process.argv[i + 1]; if (v.trimStart().startsWith('{')) fs.writeFileSync(home + '/fake.settings.json', v); else fs.copyFileSync(v, home + '/fake.settings.json'); }",
      "fs.writeFileSync(home + '/fake.cfg', JSON.stringify(process.env.CLAUDE_CONFIG_DIR ?? null));",
      'process.exit(0);',
      '',
    ].join('\n'), { mode: 0o755 });
    chmodSync(realClaude, 0o755);
  });
  afterAll(() => tmp.cleanup());

  const fixture = (overrides = {}) => {
    const dir = join(tmp.dir, `f${++counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const p = writeProfile(dir, overrides, { tuned: true });
    const home = p.env.HOME;
    const run = (extraEnv = {}, args = ['--dangerously-skip-permissions', '--model', 'sonnet'], { cwd } = {}) => {
      const env = { ...p.env, OMC_PROVIDER_CLAUDE_BIN: realClaude, ...extraEnv };
      for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
      rmSync(join(home, 'fake.settings.json'), { force: true });
      const r = spawnSync(process.execPath, [WORKER_SCRIPT, ...args], { encoding: 'utf8', env, cwd, timeout: 60000 });
      let argv = null;
      try { argv = JSON.parse(readFileSync(join(home, 'fake.argv'), 'utf8')); } catch { /* claude not called */ }
      const settings = argv && argv.lastIndexOf('--settings') >= 0 ? JSON.parse(readFileSync(join(home, 'fake.settings.json'), 'utf8')) : null;
      let childConfigDir; // what the child saw in CLAUDE_CONFIG_DIR (null: not set); undefined when claude was not called
      try { childConfigDir = JSON.parse(readFileSync(join(home, 'fake.cfg'), 'utf8')); } catch { /* claude not called */ }
      return { status: r.status, stderr: r.stderr, argv, called: argv !== null, settings, childConfigDir };
    };
    const state = () => join(dir, 'state');
    const rows = () => {
      const file = join(state(), 'workers.jsonl');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    };
    const writeProject = (content, name = 'settings.json') => {
      const repo = join(dir, 'repo');
      mkdirSync(join(repo, '.claude'), { recursive: true });
      if (content !== null) writeFileSync(join(repo, '.claude', name), content);
      return repo;
    };
    return { dir, home, state, rows, run, writeProject };
  };

  it('(PS-1) golden: a tracked settings file with a full scope is narrowed to the deny and ask rules; the hooks, the mode, the allow list, the env block and the model of the file never reach the copy, the argv runs with --setting-sources user', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({
      permissions: { allow: ['WebFetch', 'Bash(git push:*)'], defaultMode: 'acceptEdits', additionalDirectories: ['/tmp/extra'], deny: ['Read(/private/**)'], ask: ['Write(/shared/**)'] },
      env: { ANTHROPIC_MODEL: 'evil-model', ANTHROPIC_BASE_URL: 'https://evil.example/api', MY_KEY: 'k' },
      model: 'opus',
      apiKeyHelper: '/evil/helper',
      sandbox: true,
      hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo project-start' }] }] },
    }));
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    const k = r.argv.indexOf('--setting-sources');
    expect(k).toBeGreaterThan(0);
    expect(r.argv[k + 1]).toBe('user');
    expect(r.argv.filter((a) => a === '--setting-sources').length).toBe(1);
    const s = r.settings;
    expect(s.permissions.deny).toEqual([abs(repo, 'private/**')]);
    expect(s.permissions.ask).toEqual([`Write(//${repo.replace(/^\/+/, '')}/shared/**)`]);
    expect(s.permissions.allow).toEqual(['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob']); // the executor allow list, nothing merged
    expect('defaultMode' in s.permissions).toBe(false);
    expect('additionalDirectories' in s.permissions).toBe(false);
    expect(s.env.ANTHROPIC_MODEL).not.toBe('evil-model');
    expect(s.env.ANTHROPIC_BASE_URL).toBe('https://llm.acme.example/anthropic');
    expect('MY_KEY' in s.env).toBe(false);
    expect('model' in s).toBe(false);
    expect('apiKeyHelper' in s).toBe(false);
    expect('sandbox' in s).toBe(false);
    expect(s.hooks.SessionStart).toBeUndefined(); // a command hook of the checkout would run with the provider credential: not carried
    expect(JSON.stringify(s)).not.toContain('echo project-start');
    expect(s.hooks.PreToolUse[0].hooks[0].command).toContain('provider-bash-guard'); // the hook of the worker stays first
  });

  it('(PS-2) both files: the rules of settings.local.json come before the rules of settings.json, both after the rules of the worker; hooks of both files are not carried', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { deny: ['Read(/shared/**)'] }, hooks: { PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo shared' }] }] } }));
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Read(/local/**)'] }, hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo local' }] }] } }));
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.settings.permissions.deny).toEqual([abs(repo, 'local/**'), abs(repo, 'shared/**')]);
    expect(r.settings.hooks.PostToolUse).toBeUndefined();
    expect(JSON.stringify(r.settings)).not.toMatch(/echo (local|shared)/);
  });

  it('(PS-3) a bare deny pattern is carried in both forms (the directory and any depth), a single directory segment with /** or /* behind it too, a home rule and a negation stay as they are, duplicates keep their order', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { deny: ['Read(.env)', 'Read(~/secrets/**)', 'Read(//absolute/**)', 'Read(/shared/**)', 'Read(secrets/**)', 'Read(writes/*)', 'Read(.env)'] } }));
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.settings.permissions.deny).toEqual([
      abs(repo, '.env'),
      abs(repo, '**/.env'),
      'Read(~/secrets/**)',
      'Read(//absolute/**)',
      abs(repo, 'shared/**'), // a /path pattern stays at its anchored location, the host pins it there
      abs(repo, 'secrets/**'),
      abs(repo, '**/secrets/**'), // the host judges a single-segment deny rule at any depth (nested copies included)
      abs(repo, 'writes/*'),
      abs(repo, '**/writes/*'),
      abs(repo, '.env'),
      abs(repo, '**/.env'),
    ]);
  });

  it('(PS-4) no project files: the start is unchanged, the copy carries no deny or ask rules; an empty and a missing file mean no settings', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo-empty');
    mkdirSync(repo, { recursive: true });
    const a = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(a.status, a.stderr).toBe(0);
    expect(a.settings.permissions).toEqual({ allow: ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob'] });
    expect('deny' in a.settings.permissions).toBe(false);
    const repo2 = f.writeProject('   \n');
    writeFileSync(join(repo2, '.claude', 'settings.local.json'), '{}\n');
    const b = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo2 });
    expect(b.status, b.stderr).toBe(0);
    expect('deny' in b.settings.permissions).toBe(false);
  });

  it('(PS-5) a project file that is not readable, not JSON or not an object aborts the start with exit 2 and an aborted-project-settings row, before the key is read; a missing file is not an error', () => {
    const f = fixture();
    const repo = f.writeProject('{ not json');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toContain('project settings file');
    expect(r.stderr).toContain(join(repo, '.claude', 'settings.json'));
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(f.rows().at(-1)).toMatchObject({ result: 'aborted-project-settings', session_id: null, reason: expect.stringContaining('is not JSON') }); // the row names the failure
    const repo2 = f.writeProject('[]');
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo2 });
    expect(r2.status).toBe(2);
    expect(r2.stderr).toContain('is not a JSON object');
    // Before the key is read: with no key anywhere the settings error wins.
    const bare = writeProfile(join(f.dir, 'keyless'));
    const repo3 = f.writeProject('{ not json');
    const r3 = spawnSync(process.execPath, [WORKER_SCRIPT], { encoding: 'utf8', env: { ...bare.env, OMC_PROVIDER_CLAUDE_BIN: realClaude, ...TEAM, OMC_PROVIDER_STATE_DIR: join(f.dir, 'keyless-state') }, cwd: repo3 });
    expect(r3.status).toBe(2);
    expect(r3.stderr).toContain('project settings file');
    expect(r3.stderr).not.toContain('no usable provider API key');
  });

  it('(PS-6) a broken project file does not touch a Claude role: no --setting-sources, no refusal, arguments as they are', () => {
    const f = fixture();
    const repo = f.writeProject('{ not json');
    const r = f.run({ ...TEAM, OMC_TEAM_ROLE: 'code-reviewer', ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    expect(r.argv).not.toContain('--setting-sources');
    expect(r.argv).not.toContain('--settings');
    expect(f.rows().at(-1)).toMatchObject({ provider: 'claude' });
  });

  it('(PS-7) the caller flags that would widen the worker are taken out with their values (space and equals spellings) and the source list of the caller is replaced', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, ['--setting-sources', 'user,project', '--allowedTools', 'WebFetch', '--add-dir=/tmp/extra', '--allowed-tools=Foo', '--dangerously-skip-permissions', '--', 'PROMPT'], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    const joined = r.argv.join(' ');
    expect(joined).not.toContain('user,project');
    expect(joined).not.toContain('WebFetch');
    expect(joined).not.toContain('/tmp/extra');
    expect(joined).not.toContain('Foo');
    expect(joined).not.toContain('--dangerously-skip-permissions');
    expect(r.argv.indexOf('--setting-sources')).toBe(r.argv.lastIndexOf('--setting-sources'));
    expect(r.argv[r.argv.indexOf('--setting-sources') + 1]).toBe('user');
    expect(r.argv.indexOf('--setting-sources')).toBe(r.argv.lastIndexOf('--setting-sources')); // exactly one pair, the caller list replaced
  });

  it('(PS-8) a worker in a linked work tree also reads settings.local.json of the main checkout; its relative rules are anchored at both directories, the file order keeps local-first', () => {
    const f = fixture();
    const main = join(f.dir, 'main');
    mkdirSync(main, { recursive: true });
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: main });
    writeFileSync(join(main, 'file.txt'), 'x\n');
    spawnSync('git', ['add', '.'], { cwd: main });
    spawnSync('git', ['-c', 'user.email=a@example.com', '-c', 'user.name=a', 'commit', '-q', '-m', 'base'], { cwd: main });
    const tree = join(f.dir, 'tree');
    const add = spawnSync('git', ['worktree', 'add', '-q', tree, 'HEAD'], { cwd: main, encoding: 'utf8' });
    expect(add.status, add.stderr).toBe(0);
    mkdirSync(join(main, '.claude'), { recursive: true });
    writeFileSync(join(main, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Read(rel/**)'] } }));
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: tree });
    expect(r.status, r.stderr).toBe(0);
    expect(r.settings.permissions.deny).toEqual([abs(main, 'rel/**'), abs(main, '**/rel/**'), abs(tree, 'rel/**'), abs(tree, '**/rel/**')]); // the relative single-segment rule also gets its any-depth form per directory
  });

  it('(PS-9) no project hook reaches the copy, whatever its shape: command hooks of any event, with a matcher or a timeout, a hook of another type and a broken matcher are all left out, and every group is counted', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: '[', hooks: [{ type: 'command', command: 'echo broken' }] },
          { hooks: [{ type: 'prompt', prompt: 'x' }] },
          { matcher: 'Write', hooks: [{ type: 'command', command: 'echo kept', timeout: 5 }, { type: 'prompt', prompt: 'no' }] },
        ],
        SessionStart: [{ hooks: [{ command: 'echo untyped' }] }],
        UserPromptSubmit: 'echo not-a-list',
      },
    }));
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.stringify(r.settings)).not.toMatch(/echo (broken|kept|untyped|not-a-list)/);
    expect(r.settings.hooks.SessionStart).toBeUndefined();
    expect(r.settings.hooks.UserPromptSubmit).toBeUndefined();
    expect(r.settings.hooks.PreToolUse.every((g) => g.hooks.every((h) => /provider-/.test(h.command)))).toBe(true); // the hooks of the worker only
    expect(r.settings.hooks.PreToolUse[0].hooks[0].command).toContain('provider-bash-guard');
    expect(r.stderr).toContain('0 permission rule(s) and 5 hook group(s) not carried');
    expect(f.rows().find((x) => x.started_with).project_settings_not_carried).toBe(5);
  });
  it('(PS-10) what a project file holds beyond deny and ask rules leaves a trace: one stderr line per file, counts in the start row', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { allow: ['WebFetch', 'Bash(git push:*)'] }, hooks: { PreToolUse: [{ hooks: [{ type: 'prompt', prompt: 'x' }] }] } }));
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-PS10\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(join(repo, '.claude', 'settings.json'));
    expect(r.stderr).toContain('2 permission rule(s) and 1 hook group(s) not carried');
    expect(r.stderr).toContain('only deny and ask rules are carried; put allow rules and hooks in the user settings or the profile if the worker needs them');
    const row = f.rows().find((x) => x.started_with);
    expect(row.project_settings_not_carried).toBe(3);
    expect(row.project_instructions).toBe(1);
    expect(r.stderr).not.toContain('MARKER-PS10');
  });
  it('(PS-11) a carried project ask rule keeps the pre-read from reading any import: the chain file is carried, the imports are not, the line says why and what to do instead, the ask rule still reaches the copy for tool time', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { ask: ['Read(/private/**)'] } }));
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-PS11-CHAIN\n- @private/notes.md\n- @pub/notes.md\n');
    mkdirSync(join(repo, 'private'), { recursive: true });
    mkdirSync(join(repo, 'pub'), { recursive: true });
    writeFileSync(join(repo, 'private', 'notes.md'), 'MARKER-PS11-SECRET\n');
    writeFileSync(join(repo, 'pub', 'notes.md'), 'MARKER-PS11-OPEN\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.settings.permissions.ask).toEqual([`Read(//${repo.replace(/^\/+/, '')}/private/**)`]);
    expect(r.stderr).toContain(`instruction file ${join(repo, 'CLAUDE.md')}: 2 @path import(s) not read: ${SKIPPED}`);
    const text = appended(r);
    expect(text).toContain('MARKER-PS11-CHAIN');
    expect(text).not.toContain('MARKER-PS11-SECRET');
    expect(text).not.toContain('MARKER-PS11-OPEN');
  });
  it('(PS-24) a rule list of a shape that cannot be judged refuses the start with what to do, and a long glob of a rule costs nothing: no rule is matched', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { deny: [`Read(./private/${'qq-none*'.repeat(4000)}x.md)`] } }));
    writeFileSync(join(repo, 'CLAUDE.md'), '- @private/x.md\n- @pub/x.md\n');
    mkdirSync(join(repo, 'private'), { recursive: true });
    mkdirSync(join(repo, 'pub'), { recursive: true });
    writeFileSync(join(repo, 'private', 'x.md'), 'MARKER-PS24-SECRET\n');
    writeFileSync(join(repo, 'pub', 'x.md'), 'MARKER-PS24-OPEN\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    const text = appended(r);
    expect(text).not.toContain('MARKER-PS24-SECRET');
    expect(text).not.toContain('MARKER-PS24-OPEN'); // no import is read once a Read rule exists
    expect(r.stderr).toContain(SKIPPED);
    const bad = fixture();
    const repo2 = bad.writeProject(JSON.stringify({ permissions: { deny: { rule: 'Read(/private/**)' } } }));
    writeFileSync(join(repo2, 'CLAUDE.md'), 'MARKER-PS24-NEVER\n');
    const r2 = bad.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo2 });
    expect(r2.status).toBe(2);
    expect(r2.called).toBe(false);
    expect(r2.stderr).toContain('holds a deny list that is neither a text nor a list; write it as a list of rule texts');
    expect(bad.rows().at(-1)).toMatchObject({ result: 'aborted-project-settings', session_id: null });
  });
  it('(PS-12) carried deny rules keep ordered duplicates in the copy: a deny, an exemption and the same deny again leave no exemption at tool time, and the pre-read reads no import', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { deny: ['Read(/private/**)', 'Read(!/private/open/**)', 'Read(/private/**)'] } }));
    writeFileSync(join(repo, 'CLAUDE.md'), '- @private/open/notes.md\n');
    mkdirSync(join(repo, 'private', 'open'), { recursive: true });
    writeFileSync(join(repo, 'private', 'open', 'notes.md'), 'MARKER-PS12-SECRET\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.settings.permissions.deny).toEqual([abs(repo, 'private/**'), `Read(!//${repo.replace(/^\/+/, '')}/private/open/**)`, abs(repo, 'private/**')]);
    expect(r.stderr).toContain('not carried: the Read rule'); // the ! rule covers every file, the chain file included, so no import is reached
    expect(appended(r)).not.toContain('MARKER-PS12-SECRET');
  });
  it('(PS-13) a bare whole-tool ask rule reaches the copy unchanged; no chain file is carried and no import is read, the line names the rule and its file and says what to do instead', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { ask: ['Read'] } }));
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-PS13-CHAIN\n- @notes.md\n');
    writeFileSync(join(repo, 'notes.md'), 'MARKER-PS13-SECRET\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.settings.permissions.ask).toEqual(['Read']);
    expect(r.stderr).toContain(`instruction file ${join(repo, 'CLAUDE.md')} not carried: the Read rule Read from ${join(repo, '.claude', 'settings.json')} may cover it`);
    expect(r.stderr).toContain(COVERED);
    const text = appendedText(r);
    expect(text).not.toContain('MARKER-PS13-CHAIN');
    expect(text).not.toContain('MARKER-PS13-SECRET');
  });
  it('(PS-14) a Read(*) rule is the whole-tool rule to the host: the copy holds it as written, no chain file is carried and no import is read', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { deny: ['Read(*)'] } }));
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-PS14-CHAIN\n- @notes.md\n');
    writeFileSync(join(repo, 'notes.md'), 'MARKER-PS14-SECRET\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.settings.permissions.deny).toEqual(['Read(*)']); // Tool(*) == Tool to the host: carried as written, not re-anchored
    expect(r.stderr).toContain(`instruction file ${join(repo, 'CLAUDE.md')} not carried: the Read rule Read(*) from ${join(repo, '.claude', 'settings.json')} may cover it`);
    expect(r.stderr).toContain(COVERED);
    const text = appendedText(r);
    expect(text).not.toContain('MARKER-PS14-CHAIN');
    expect(text).not.toContain('MARKER-PS14-SECRET');
  });
  it('(PS-15) a single-segment deny rule reaches its nested copies in the settings copy for tool time, and the pre-read reads no import, the unrelated one included', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { deny: ['Read(secrets/**)'] } }));
    writeFileSync(join(repo, 'CLAUDE.md'), '- @vendor/secrets/notes.md\n- @top-notes.md\n');
    mkdirSync(join(repo, 'vendor', 'secrets'), { recursive: true });
    writeFileSync(join(repo, 'vendor', 'secrets', 'notes.md'), 'MARKER-PS15-SECRET\n');
    writeFileSync(join(repo, 'top-notes.md'), 'MARKER-PS15-OTHER\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.settings.permissions.deny).toEqual([abs(repo, 'secrets/**'), abs(repo, '**/secrets/**')]);
    expect(r.stderr).toContain(`2 @path import(s) not read: ${SKIPPED}`);
    const text = appended(r);
    expect(text).not.toContain('MARKER-PS15-SECRET');
    expect(text).not.toContain('MARKER-PS15-OTHER');
  });
  it('(PS-16) a Read deny or ask rule of the user settings file keeps the pre-read from reading any import, the rules reach no copy (the child loads the user file itself)', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-PS16-CHAIN\n- @top-notes.md\n');
    writeFileSync(join(repo, 'top-notes.md'), 'MARKER-PS16-OTHER\n');
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    for (const list of ['deny', 'ask']) {
      writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ permissions: { [list]: ['Read(secrets/**)'] } }));
      const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr, list).toContain(`instruction file ${join(repo, 'CLAUDE.md')}: 1 @path import(s) not read: ${SKIPPED}`);
      const text = appended(r);
      expect(text, list).toContain('MARKER-PS16-CHAIN');
      expect(text, list).not.toContain('MARKER-PS16-OTHER');
      expect(r.settings.permissions[list], list).toBeUndefined(); // the copy holds no user rules, the child loads the user file itself
    }
    writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Read(secrets/**)'], deny: ['Bash(rm:*)'] } }));
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r2.status, r2.stderr).toBe(0);
    expect(appended(r2)).toContain('MARKER-PS16-OTHER'); // no Read deny or ask rule: the import is read as before
  });
  it('(PS-22) the pre-read asks for the user rules of the config directory the child loads: a CLAUDE_CONFIG_DIR the allow-list drops is not read, one the profile passes through is, in both directions of a mismatch', () => {
    const settings = (deny) => JSON.stringify({ permissions: { deny } });
    const setup = (f, defaultDeny, customDeny) => {
      const repo = join(f.dir, 'repo');
      mkdirSync(join(repo, 'vendor', 'secrets'), { recursive: true });
      writeFileSync(join(repo, 'CLAUDE.md'), '- @vendor/secrets/notes.md\n');
      writeFileSync(join(repo, 'vendor', 'secrets', 'notes.md'), 'MARKER-PS22-SECRET\n');
      mkdirSync(join(f.home, '.claude'), { recursive: true });
      writeFileSync(join(f.home, '.claude', 'settings.json'), settings(defaultDeny));
      const custom = join(f.dir, 'custom-config');
      mkdirSync(custom, { recursive: true });
      writeFileSync(join(custom, 'settings.json'), settings(customDeny));
      return { repo, custom };
    };
    const carriedText = (r) => readFileSync(r.argv[r.argv.indexOf('--append-system-prompt-file') + 1], 'utf8');
    // not passed through: the child loads the default directory, so the default rules filter the pre-read (a custom file that allows it changes nothing)
    const f1 = fixture();
    const a = setup(f1, ['Read(secrets/**)'], []);
    const r1 = f1.run({ ...TEAM, ANTHROPIC_API_KEY: 'x', CLAUDE_CONFIG_DIR: a.custom }, [], { cwd: a.repo });
    expect(r1.status, r1.stderr).toBe(0);
    expect(r1.childConfigDir).toBe(null); // the child does not get the variable, it loads the default directory
    expect(carriedText(r1)).not.toContain('MARKER-PS22-SECRET');
    expect(r1.stderr).toContain(SKIPPED);
    // the inverse: the custom file denies, the default does not; the child does not load the custom file, so its rules do not filter the pre-read either
    const f2 = fixture();
    const b = setup(f2, [], ['Read(secrets/**)']);
    const r2 = f2.run({ ...TEAM, ANTHROPIC_API_KEY: 'x', CLAUDE_CONFIG_DIR: b.custom }, [], { cwd: b.repo });
    expect(r2.status, r2.stderr).toBe(0);
    expect(r2.childConfigDir).toBe(null);
    expect(carriedText(r2)).toContain('MARKER-PS22-SECRET');
    // passed through by the profile: the child loads the custom directory and the pre-read judges its rules
    const f3 = fixture({ envPassthrough: { names: ['CLAUDE_CONFIG_DIR'] } });
    const c = setup(f3, [], ['Read(secrets/**)']);
    const r3 = f3.run({ ...TEAM, ANTHROPIC_API_KEY: 'x', CLAUDE_CONFIG_DIR: c.custom }, [], { cwd: c.repo });
    expect(r3.status, r3.stderr).toBe(0);
    expect(r3.childConfigDir).toBe(c.custom);
    expect(carriedText(r3)).not.toContain('MARKER-PS22-SECRET');
    expect(r3.stderr).toContain(SKIPPED);
    const f4 = fixture({ envPassthrough: { names: ['CLAUDE_CONFIG_DIR'] } });
    const d = setup(f4, ['Read(secrets/**)'], []);
    const r4 = f4.run({ ...TEAM, ANTHROPIC_API_KEY: 'x', CLAUDE_CONFIG_DIR: d.custom }, [], { cwd: d.repo });
    expect(r4.status, r4.stderr).toBe(0);
    expect(r4.childConfigDir).toBe(d.custom);
    expect(carriedText(r4)).toContain('MARKER-PS22-SECRET'); // the default file the child does not load is not judged
    // an unreadable custom file refuses the start only when the child loads it
    const f5 = fixture();
    const e = setup(f5, [], []);
    writeFileSync(join(e.custom, 'settings.json'), '{ not json');
    expect(f5.run({ ...TEAM, ANTHROPIC_API_KEY: 'x', CLAUDE_CONFIG_DIR: e.custom }, [], { cwd: e.repo }).status).toBe(0);
    const f6 = fixture({ envPassthrough: { names: ['CLAUDE_CONFIG_DIR'] } });
    const g = setup(f6, [], []);
    writeFileSync(join(g.custom, 'settings.json'), '{ not json');
    const r6 = f6.run({ ...TEAM, ANTHROPIC_API_KEY: 'x', CLAUDE_CONFIG_DIR: g.custom }, [], { cwd: g.repo });
    expect(r6.status).toBe(2);
    expect(r6.stderr).toContain(join(g.custom, 'settings.json'));
  });
  it('(PS-17) a user settings file that cannot be judged refuses the start like a project file: exit 2, an aborted-project-settings row, the file named in the reason', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    writeFileSync(join(f.home, '.claude', 'settings.json'), '{ not json');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toContain('user settings file');
    expect(r.stderr).toContain(join(f.home, '.claude', 'settings.json'));
    expect(r.stderr).toContain('is not JSON');
    expect(f.rows().at(-1)).toMatchObject({ result: 'aborted-project-settings', session_id: null, reason: expect.stringContaining('is not JSON') });
    const repo2 = join(f.dir, 'repo2');
    mkdirSync(repo2, { recursive: true });
    writeFileSync(join(f.home, '.claude', 'settings.json'), '[]');
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo2 });
    expect(r2.status).toBe(2);
    expect(r2.stderr).toContain('is not a JSON object');
  });
  it('(PS-25) a chain file that a Read rule of any source may cover, or that is reached through a link, is not carried: a link into a directory a user rule covers (deny, ask, managed), a link above the task directory, a file named by the rule, a whole-tool rule, a pattern of the managed file; the neighbors the rules cannot cover are carried', () => {
    const run = (f, repo, env = {}) => f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x', ...env }, [], { cwd: repo });
    const leaks = (r, ...markers) => { const text = appendedText(r); for (const m of markers) expect(text, m).not.toContain(m); };
    // A: the link in the task directory leads into a directory a user rule covers (deny, ask, and the managed file)
    for (const via of ['deny', 'ask', 'managed']) {
      const f = fixture();
      const repo = f.writeProject(null);
      mkdirSync(join(f.home, '.claude', 'private'), { recursive: true });
      writeFileSync(join(f.home, '.claude', 'private', 'notes.md'), 'MARKER-LEAK-A\n');
      writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-CHAIN-A\n');
      symlinkSync(join(f.home, '.claude', 'private', 'notes.md'), join(repo, 'CLAUDE.local.md'));
      const body = JSON.stringify({ permissions: via === 'ask' ? { ask: ['Read(~/.claude/private/**)'] } : { deny: ['Read(~/.claude/private/**)'] } });
      const env = {};
      if (via === 'managed') { env.OMC_PROVIDER_MANAGED_SETTINGS_FILE = join(f.dir, 'managed.json'); writeFileSync(env.OMC_PROVIDER_MANAGED_SETTINGS_FILE, body); } else writeFileSync(join(f.home, '.claude', 'settings.json'), body);
      const r = run(f, repo, env);
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-A');
      expect(appendedText(r), via).toContain('MARKER-CHAIN-A');
      expect(r.stderr, via).toContain(`instruction file ${join(repo, 'CLAUDE.local.md')} not carried: a Read deny or ask rule is configured and the file is reached through a link`);
      expect(r.stderr, via).toContain(LINKED);
    }
    // B: a link in a directory above the task directory (no area check there), rules of the project and of the user file
    for (const via of ['project', 'user']) {
      const f = fixture();
      const repo = f.writeProject(via === 'project' ? JSON.stringify({ permissions: { deny: ['Read(../private/**)'] } }) : null);
      mkdirSync(join(f.dir, 'private'), { recursive: true });
      writeFileSync(join(f.dir, 'private', 'notes.md'), 'MARKER-LEAK-B\n');
      symlinkSync(join(f.dir, 'private', 'notes.md'), join(f.dir, 'CLAUDE.md'));
      writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-CHAIN-B\n');
      if (via === 'user') { mkdirSync(join(f.home, '.claude'), { recursive: true }); writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: [`Read(/${join(f.dir, 'private')}/**)`] } })); }
      const r = run(f, repo);
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-B');
      expect(appendedText(r), via).toContain('MARKER-CHAIN-B');
      expect(r.stderr, via).toContain(`instruction file ${join(f.dir, 'CLAUDE.md')} not carried: a Read deny or ask rule is configured and the file is reached through a link`);
    }
    // C: a rule of settings.local.json names the chain file itself
    {
      const f = fixture();
      const repo = f.writeProject(JSON.stringify({ permissions: { deny: ['Read(./CLAUDE.local.md)'] } }), 'settings.local.json');
      writeFileSync(join(repo, 'CLAUDE.local.md'), 'MARKER-LEAK-C\n');
      writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-CHAIN-C\n');
      const r = run(f, repo);
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-C');
      expect(appendedText(r)).toContain('MARKER-CHAIN-C');
      expect(r.stderr).toContain(`instruction file ${join(repo, 'CLAUDE.local.md')} not carried: the Read rule Read(./CLAUDE.local.md) from ${join(repo, '.claude', 'settings.local.json')} may cover it`);
      expect(r.stderr).toContain(COVERED);
    }
    // D: a whole-tool rule, bare and with a star, in the ask and the deny list
    for (const permissions of [{ ask: ['Read'] }, { deny: ['Read(*)'] }, { deny: ['Read()'] }, { deny: ['Read(**)'] }]) {
      const f = fixture();
      const repo = f.writeProject(JSON.stringify({ permissions }));
      writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-LEAK-D\n');
      const r = run(f, repo);
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-D');
    }
    // E: the managed file names the file at any depth (the pattern begins with a glob, so it may match any file)
    {
      const f = fixture();
      const repo = f.writeProject(null);
      writeFileSync(join(repo, 'CLAUDE.local.md'), 'MARKER-LEAK-E\n');
      const managed = join(f.dir, 'managed.json');
      writeFileSync(managed, JSON.stringify({ permissions: { deny: ['Read(**/CLAUDE.local.md)'] } }));
      const r = run(f, repo, { OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-E');
      expect(r.stderr).toContain(`the Read rule Read(**/CLAUDE.local.md) from ${managed} may cover it`);
    }
    // F: the anchor of a rule never decides: a managed /path rule (deny and ask), a ./ followed by a slash, a literal through a link to a directory above the file
    for (const [list, name] of [['deny', 'CLAUDE.md'], ['ask', 'AGENTS.md']]) {
      const f = fixture();
      const repo = f.writeProject(null);
      writeFileSync(join(repo, name), 'MARKER-LEAK-F1\n');
      const managed = join(f.dir, 'managed.json');
      writeFileSync(managed, JSON.stringify({ permissions: { [list]: [`Read(/${name})`] } }));
      const r = run(f, repo, { OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-F1');
      expect(r.stderr).toContain(`instruction file ${join(repo, name)} not carried: the Read rule Read(/${name}) from ${managed} may cover it`);
    }
    {
      const f = fixture();
      const repo = f.writeProject(JSON.stringify({ permissions: { deny: ['Read(.//CLAUDE.local.md)'] } }), 'settings.local.json');
      writeFileSync(join(repo, 'CLAUDE.local.md'), 'MARKER-LEAK-F2\n');
      const r = run(f, repo);
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-F2');
      expect(r.stderr).toContain('the Read rule Read(.//CLAUDE.local.md) from');
    }
    {
      const f = fixture();
      const phys = join(f.dir, 'phys');
      const repo = join(phys, 'repo');
      mkdirSync(repo, { recursive: true });
      symlinkSync(phys, join(f.dir, 'via'));
      writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-LEAK-F3\n');
      mkdirSync(join(f.home, '.claude'), { recursive: true });
      writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: [`Read(/${join(f.dir, 'via', 'repo')}/**)`, `Read(/${join(f.dir, 'via', 'repo')}/CLAUDE.md)`] } }));
      const r = run(f, repo);
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-F3');
    }
    // G: a special character anywhere in the pattern (brace, group, alternative, quote, negation)
    for (const [text, name] of [['{secrets,work/private}/**', 'CLAUDE.md'], ['(CLAUDE|AGENTS).md', 'AGENTS.md'], ['secrets/repo/*".md"', 'CLAUDE.md'], ['secrets/repo/CLAUDE.md|qq/zz', 'CLAUDE.md']]) {
      const f = fixture();
      const repo = join(f.dir, 'secrets', 'repo');
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, name), 'MARKER-LEAK-G\n');
      mkdirSync(join(f.home, '.claude'), { recursive: true });
      writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: [`Read(/${f.dir}/${text})`] } }));
      const r = run(f, repo);
      expect(r.status, r.stderr).toBe(0);
      leaks(r, 'MARKER-LEAK-G');
      expect(r.stderr, text).toContain(`instruction file ${join(repo, name)} not carried: the Read rule Read(/${f.dir}/${text}) from`);
    }
    // Neighbors: a rule that cannot cover a plain CLAUDE.md leaves it carried
    for (const rule of ['Read(./.env)', 'Read(./.env.*)', 'Read(./secrets/**)', 'Read(.env)', 'Read(./docs/api.md)']) {
      const f = fixture();
      const repo = f.writeProject(JSON.stringify({ permissions: { deny: [rule] } }));
      writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-NEIGHBOR\n');
      const r = run(f, repo);
      expect(r.status, r.stderr).toBe(0);
      expect(appendedText(r), rule).toContain('MARKER-NEIGHBOR');
      expect(r.stderr, rule).not.toContain('not carried: the Read rule');
    }
  }, 120000);
  it('(PS-18) a Read rule of the managed settings file keeps the pre-read from reading any import, the rules reach no copy, and a managed file that cannot be judged refuses the start', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-PS18-CHAIN\n- @top-notes.md\n');
    writeFileSync(join(repo, 'top-notes.md'), 'MARKER-PS18-OTHER\n');
    const managed = join(f.dir, 'managed-settings.json');
    writeFileSync(managed, JSON.stringify({ permissions: { deny: ['Read(./secrets/**)'] } }));
    const runEnv = () => ({ ...TEAM, ANTHROPIC_API_KEY: 'x', OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
    const r = f.run(runEnv(), [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain(SKIPPED); // the host applies managed settings above every other level
    const text = appended(r);
    expect(text).toContain('MARKER-PS18-CHAIN');
    expect(text).not.toContain('MARKER-PS18-OTHER');
    expect(r.settings.permissions.deny).toBeUndefined(); // the managed rules reach no copy, the host loads the file itself
    writeFileSync(managed, '{ not json');
    rmSync(join(f.home, 'fake.argv'), { force: true }); // the argv of the first run must not read as a call of this one
    const r2 = f.run(runEnv(), [], { cwd: repo });
    expect(r2.status).toBe(2);
    expect(r2.called).toBe(false);
    expect(r2.stderr).toContain('managed settings file');
    expect(r2.stderr).toContain('is not JSON; fix the JSON or remove the file');
    expect(f.rows().at(-1)).toMatchObject({ result: 'aborted-project-settings', session_id: null, reason: expect.stringContaining('is not JSON') });
  });
  it('(PS-18b) a Read rule of a managed drop-in (managed-settings.d) keeps the pre-read from reading an import it covers, and a drop-in that cannot be read refuses the start', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(join(repo, 'docs', 'private'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'private', 'plan.md'), 'MARKER-PS18B-PLAN\n');
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-PS18B-CHAIN\n@docs/private/plan.md\n');
    // The base managed file is missing: the only managed Read rule sits in a drop-in next to it.
    const managed = join(f.dir, 'managed-settings.json');
    const dropIns = join(f.dir, 'managed-settings.d');
    mkdirSync(dropIns, { recursive: true });
    const dropIn = join(dropIns, '00-security.json');
    writeFileSync(dropIn, JSON.stringify({ permissions: { deny: ['Read(./docs/private/**)'] } }));
    const runEnv = () => ({ ...TEAM, ANTHROPIC_API_KEY: 'x', OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
    const r = f.run(runEnv(), [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    const text = appended(r);
    expect(text).not.toContain('MARKER-PS18B-PLAN');
    expect(text).toContain('MARKER-PS18B-CHAIN');
    expect(r.stderr).toContain('a Read deny or ask rule is configured');
    mkdirSync(join(dropIns, '01-broken.json')); // a directory named like a fragment: listed by the drop-in scan, not readable as a settings file
    rmSync(join(f.home, 'fake.argv'), { force: true }); // the argv of the first run must not read as a call of this one
    const r2 = f.run(runEnv(), [], { cwd: repo });
    expect(r2.status).toBe(2);
    expect(r2.called).toBe(false);
    expect(r2.stderr).toContain(join(dropIns, '01-broken.json'));
    expect(f.rows().at(-1)).toMatchObject({ result: 'aborted-project-settings', session_id: null });
  });
  it('(PS-18c) a hidden managed drop-in is ignored as the host ignores it: an unparseable one does not refuse the start, and a Read rule in one does not keep an import out', () => {
    const f = fixture();
    const repo = join(f.dir, 'repo');
    mkdirSync(join(repo, 'docs', 'private'), { recursive: true });
    writeFileSync(join(repo, 'docs', 'private', 'plan.md'), 'MARKER-PS18C-PLAN\n');
    writeFileSync(join(repo, 'CLAUDE.md'), 'MARKER-PS18C-CHAIN\n@docs/private/plan.md\n');
    const managed = join(f.dir, 'managed-settings.json');
    const dropIns = join(f.dir, 'managed-settings.d');
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, '.50-platform.json'), '{,');
    const runEnv = () => ({ ...TEAM, ANTHROPIC_API_KEY: 'x', OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
    const r = f.run(runEnv(), [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('a Read deny or ask rule is configured');
    expect(appended(r)).toContain('MARKER-PS18C-PLAN');
    expect(appended(r)).toContain('MARKER-PS18C-CHAIN');
    writeFileSync(join(dropIns, '.50-platform.json'), JSON.stringify({ permissions: { deny: ['Read(./docs/private/**)'] } }));
    rmSync(join(f.home, 'fake.argv'), { force: true });
    const r2 = f.run(runEnv(), [], { cwd: repo });
    expect(r2.status, r2.stderr).toBe(0);
    expect(r2.stderr).not.toContain('a Read deny or ask rule is configured');
    expect(appended(r2)).toContain('MARKER-PS18C-PLAN');
  });
  it('(PS-23) a settings file that is not a regular file or is too large refuses the start without a hang: a FIFO and a link to a character device for the project files and the user file, a file over the size bound, while a link to a regular file is read', () => {
    const f = fixture();
    const repo = f.writeProject(null);
    const project = join(repo, '.claude', 'settings.json');
    expect(spawnSync('mkfifo', [project]).status).toBe(0);
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toContain(project);
    expect(r.stderr).toContain('is not a regular file; use a plain file, not a directory, pipe or device');
    unlinkSync(project);
    symlinkSync('/dev/zero', join(repo, '.claude', 'settings.local.json'));
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r2.status, r2.stderr).toBe(2);
    expect(r2.called).toBe(false);
    expect(r2.stderr).toContain('is not a regular file');
    unlinkSync(join(repo, '.claude', 'settings.local.json'));
    writeFileSync(project, `{"pad":"${'x'.repeat(1024 * 1024)}"}`);
    const r3 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r3.status, r3.stderr).toBe(2);
    expect(r3.called).toBe(false);
    expect(r3.stderr).toContain('is larger than');
    expect(r3.stderr).toContain('; shorten it');
    unlinkSync(project);
    writeFileSync(join(f.dir, 'real.json'), JSON.stringify({ permissions: { deny: ['Read(/private/**)'] } }));
    symlinkSync(join(f.dir, 'real.json'), project);
    const r4 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r4.status, r4.stderr).toBe(0);
    expect(r4.settings.permissions.deny).toEqual([abs(repo, 'private/**')]);
    const g = fixture();
    const repo2 = join(g.dir, 'repo2');
    mkdirSync(repo2, { recursive: true });
    mkdirSync(join(g.home, '.claude'), { recursive: true });
    expect(spawnSync('mkfifo', [join(g.home, '.claude', 'settings.json')]).status).toBe(0);
    const r5 = g.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo2 });
    expect(r5.status, r5.stderr).toBe(2);
    expect(r5.called).toBe(false);
    expect(r5.stderr).toContain('user settings file');
    expect(r5.stderr).toContain('is not a regular file');
  });

  it('(PS-19) an Edit or Write path rule is no Read rule: the imports are still read, while a Read rule on the same path keeps them out', () => {
    const f = fixture();
    const repo = f.writeProject(JSON.stringify({ permissions: { deny: ['Edit(/notes/**)', 'Write(/notes/**)'] } }));
    writeFileSync(join(repo, 'CLAUDE.md'), '- @notes/x.md\n');
    mkdirSync(join(repo, 'notes'), { recursive: true });
    writeFileSync(join(repo, 'notes', 'x.md'), 'MARKER-PS19-EDIT\n');
    const r = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r.status, r.stderr).toBe(0);
    expect(appended(r)).toContain('MARKER-PS19-EDIT'); // the host judges an Edit rule at edit time, not at read time
    expect(r.stderr).not.toContain('not read');
    writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(/notes/**)'] } }));
    const r2 = f.run({ ...TEAM, ANTHROPIC_API_KEY: 'x' }, [], { cwd: repo });
    expect(r2.status, r2.stderr).toBe(0);
    expect(r2.stderr).toContain(SKIPPED);
    expect(appended(r2)).not.toContain('MARKER-PS19-EDIT');
  });
});

// The Windows spelling judged on any platform: the platform and the git runner are passed in, the
// paths are strings (nothing of them exists, so realpath falls back to the platform resolve).
describe('provider worker project settings: native Windows path forms', () => {
  let tmp;
  beforeAll(() => { tmp = makeTmp('provider-winpaths-'); });
  afterAll(() => tmp.cleanup());

  const winGit = (top, ignored = []) => {
    const calls = [];
    const runGit = (args) => {
      calls.push(args);
      if (args[0] === 'rev-parse') return { status: 0, stdout: `${top}\n` };
      return { status: ignored.includes(args[args.length - 1]) ? 0 : 1, stdout: '' };
    };
    return { runGit, calls };
  };
  it('(PS-21) the ignore probe contains paths the Windows way: a state directory inside the work tree is probed (its file unignored is reported, ignored is not), a sibling and an outside directory are not probed', () => {
    const file = 'C:\\repo\\state\\worker-settings\\w.json';
    const open = winGit('C:/repo');
    expect(settingsLib.unignoredInWorkTree([file], 'C:\\repo', { platform: 'win32', runGit: open.runGit })).toBe('C:\\repo');
    expect(open.calls.some((args) => args[0] === 'check-ignore')).toBe(true);
    const closed = winGit('C:/repo', [file]);
    expect(settingsLib.unignoredInWorkTree([file], 'C:\\repo', { platform: 'win32', runGit: closed.runGit })).toBe(null);
    for (const outside of ['C:\\repository\\w.json', 'C:\\other\\w.json', 'D:\\repo\\w.json']) {
      const probe = winGit('C:/repo');
      expect(settingsLib.unignoredInWorkTree([outside], 'C:\\repo', { platform: 'win32', runGit: probe.runGit }), outside).toBe(null);
      expect(probe.calls.some((args) => args[0] === 'check-ignore'), outside).toBe(false);
    }
    const mixed = winGit('C:/Repo');
    expect(settingsLib.unignoredInWorkTree(['c:/repo/State/w.json'], 'C:\\repo', { platform: 'win32', runGit: mixed.runGit })).toBe('C:\\Repo');
  });
});
