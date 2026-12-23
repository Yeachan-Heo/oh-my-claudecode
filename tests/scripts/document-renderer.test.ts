// Tests of skills/doc-delivery/scripts/document-renderer.mjs: it selects a renderer from the skills advertised in the
// session, a saved choice, or the omc docs export fallback. It never runs or installs a renderer, so each case runs the
// script in a child process inside a temporary directory and checks only its output and exit code (0 selected, 1 error,
// 2 a choice is needed).
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'skills', 'doc-delivery', 'scripts', 'document-renderer.mjs');
const SKILL_DIR = join(SCRIPT, '..', '..');
const PLUGIN_ROOT = join(SKILL_DIR, '..', '..');
const SKILL_MD = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'doc-renderer-'));
  dirs.push(dir);
  return dir;
}

function write(path: string, content: string): string {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function run(args: string[], cwd: string = tempDir(), extraEnv: Record<string, string> = {}) {
  // The .omc root depends on OMC_STATE_DIR, CLAUDE_PLUGIN_ROOT and HOME: each case sets what it needs, the host's values do not leak in.
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tempDir(), USERPROFILE: tempDir() };
  delete env.OMC_STATE_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd, env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function json(r: { stdout: string }): Record<string, unknown> {
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('document-renderer.mjs: selection of an advertised skill', () => {
  it('selects the only advertised <namespace>:<format> skill', () => {
    const r = run(['--format', 'pptx', '--available-skill', 'anthropic-skills:pptx', 'notes.md']);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ format: 'pptx', skill: 'anthropic-skills:pptx', selection: 'discovered' });
  });

  it('prefers document-skills:<format> over another advertised skill for the same format', () => {
    const r = run([
      '--format', 'pptx',
      '--available-skill', 'anthropic-skills:pptx',
      '--available-skill', 'document-skills:pptx',
      'notes.md',
    ]);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'document-skills:pptx', selection: 'default' });
  });

  it('several advertised renderers for one format need a choice: exit 2, both names listed', () => {
    const r = run(['--format', 'pptx', '--available-skill', 'a:pptx', '--available-skill', 'b:pptx', 'notes.md']);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('a:pptx');
    expect(r.stderr).toContain('b:pptx');
  });

  it('a skill name outside the allowed grammar is refused (exit 1)', () => {
    const r = run(['--format', 'pptx', '--available-skill', 'bad name', 'notes.md']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('bad name');
  });

  it('xlsx without an advertised skill has no renderer (exit 1)', () => {
    const r = run(['--format', 'xlsx', 'notes.md']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('No renderer for xlsx');
  });

  it('xlsx with an advertised skill is selected through that skill', () => {
    const r = run(['--format', 'xlsx', '--available-skill', 'sheets:xlsx', 'notes.md']);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ format: 'xlsx', skill: 'sheets:xlsx' });
  });
});

describe('document-renderer.mjs: explicit and saved choices never change silently', () => {
  it('a saved choice naming a skill that is not advertised is unavailable (exit 1)', () => {
    const dir = tempDir();
    const config = write(join(dir, 'renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
    const r = run(['--format', 'pptx', '--available-skill', 'anthropic-skills:pptx', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unavailable');
    expect(r.stdout).toBe('');
  });

  it('an explicit renderer that is not advertised is unavailable and is not replaced by the fallback', () => {
    const r = run(['--format', 'docx', '--renderer', 'docx', '--available-skill', 'anthropic-skills:docx', 'notes.md']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unavailable');
  });

  it('an explicit renderer ignores a malformed config file', () => {
    const dir = tempDir();
    const config = write(join(dir, 'renderers.json'), '{ not json');
    const r = run(['--format', 'docx', '--renderer', 'docx', '--available-skill', 'docx', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'docx', selection: 'request' });
  });

  it('without an explicit renderer, a malformed config file is an error (exit 1)', () => {
    const dir = tempDir();
    const config = write(join(dir, 'renderers.json'), '{ not json');
    const r = run(['--format', 'docx', '--available-skill', 'docx', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not valid JSON');
  });

  it('a saved choice is used together with its template', () => {
    const dir = tempDir();
    const template = write(join(dir, 'Board template.pptx'), 'template');
    const config = write(join(dir, 'renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides', template } }));
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'house:slides', template: resolve(template), selection: 'config' });
  });

  it('the project config under the git root is read when --config is absent', () => {
    const root = tempDir();
    mkdirSync(join(root, '.git'));
    write(join(root, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
    const nested = join(root, 'a', 'b');
    mkdirSync(nested, { recursive: true });
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', 'notes.md'], nested);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'house:slides', selection: 'config' });
  });
});

describe('document-renderer.mjs: templates and the omc docs export fallback', () => {
  it('an explicit template that names no file is an error (exit 1)', () => {
    const r = run(['--format', 'pptx', '--available-skill', 'a:pptx', '--template', join(tempDir(), 'missing.pptx'), 'notes.md']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('existing file');
  });

  it('with no advertised docx skill and an existing template, docx falls back to omc docs export with the template', () => {
    const dir = tempDir();
    const template = write(join(dir, 'brand.docx'), 'template');
    const r = run(['--format', 'docx', '--template', template, 'notes.md'], dir);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({
      format: 'docx',
      renderer: 'omc-docs-export',
      selection: 'builtin',
      command: ['omc', 'docs', 'export', 'notes.md', '--to', 'docx', '--out', 'notes.docx', '--reference-doc', resolve(template)],
    });
  });

  it('the fallback command has no --reference-doc when no template is given', () => {
    const r = run(['--format', 'pdf', 'notes.md']);
    expect(r.status).toBe(0);
    expect(json(r).command).toEqual(['omc', 'docs', 'export', 'notes.md', '--to', 'pdf', '--out', 'notes.pdf']);
  });

  it('an explicit --out is passed through to the fallback command', () => {
    const r = run(['--format', 'pdf', '--out', 'out/notes.pdf', 'notes.md']);
    expect(r.status).toBe(0);
    expect(json(r).command).toEqual(['omc', 'docs', 'export', 'notes.md', '--to', 'pdf', '--out', 'out/notes.pdf']);
  });

  it('an advertised skill for another format does not block the fallback for pptx', () => {
    const r = run(['--format', 'pptx', '--available-skill', 'anthropic-skills:docx', 'notes.md']);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ format: 'pptx', renderer: 'omc-docs-export' });
  });
});

describe.skipIf(process.platform === 'win32')('document-renderer.mjs: shellCommand passes each name as one shell word', () => {
  const METACHARS = "Q4 $(touch pwned) ; it's.md";

  // Runs the fallback shellCommand through sh -c. The stub in place of omc writes its arguments NUL-separated to an absolute path.
  function runShellCommand(name: string) {
    const dir = tempDir();
    const bin = tempDir();
    write(join(dir, name), '# Notes\n');
    const stub = write(join(bin, 'omc'), `#!/bin/sh\nprintf '%s\\0' "$@" > '${join(dir, 'argv.bin')}'\n`);
    chmodSync(stub, 0o755);
    const r = run(['--format', 'pdf', '--', name], dir);
    expect(r.status).toBe(0);
    const { shellCommand } = json(r) as { shellCommand: string };
    const sh = spawnSync('sh', ['-c', shellCommand], {
      encoding: 'utf8',
      cwd: dir,
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
    });
    expect(sh.status).toBe(0);
    const argv = readFileSync(join(dir, 'argv.bin'), 'utf8').split('\0').slice(0, -1);
    return { argv, dir };
  }

  it.each(['Q4 Report.md', METACHARS])('sh -c passes %s to omc as one argument and runs no injected command', (name) => {
    const { argv, dir } = runShellCommand(name);
    expect(argv).toEqual(['docs', 'export', name, '--to', 'pdf', '--out', name.replace(/\.md$/, '.pdf')]);
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
  });
});

// The shell block of SKILL.md that locates the script and runs it: the only fenced block that names the script.
// The steps of SKILL.md are list items, so their fences and block lines are indented by three spaces: the indentation is removed.
function locatorBlock(): string {
  const block = [...SKILL_MD.matchAll(/```bash\n([\s\S]*?)\n\s*```/g)].map((m) => m[1]).find((b) => b.includes('document-renderer.mjs'));
  if (block === undefined) throw new Error('SKILL.md has no shell block for the script');
  return block.replace(/^ {3}/gm, '');
}

// Single-quotes a value for a POSIX shell, the way SKILL.md tells the agent to.
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// Runs the locator block the way the host gives it: `${CLAUDE_SKILL_DIR}` substituted with the skill directory (host), or left
// for bash to expand against an unset variable (the file read as a compacted install gives it). `npmCopy` installs a copy of
// the skill in the global npm package, under a private prefix.
function runLocator({
  host,
  plugin,
  omc,
  npmCopy,
  file,
  format = 'pdf',
  template,
}: {
  host: boolean;
  plugin?: string;
  omc?: string;
  npmCopy?: boolean;
  file?: string;
  format?: string;
  template?: string;
}) {
  const dir = tempDir();
  const name = file ?? 'notes.md';
  write(join(dir, name), '# Notes\n');
  const templatePath = template === undefined ? undefined : write(join(dir, template), 'template');
  const env: NodeJS.ProcessEnv = { ...process.env, npm_config_prefix: join(dir, 'npm prefix'), HOME: dir, USERPROFILE: dir };
  delete env.CLAUDE_SKILL_DIR;
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.OMC_PLUGIN_ROOT;
  if (plugin !== undefined) env.CLAUDE_PLUGIN_ROOT = plugin;
  if (omc !== undefined) env.OMC_PLUGIN_ROOT = omc;
  if (npmCopy) {
    const globalRoot = spawnSync('npm root -g', { encoding: 'utf8', cwd: dir, env, shell: true, timeout: 30_000 }).stdout.trim();
    const pkgRoot = join(globalRoot, 'oh-my-claude-sisyphus');
    cpSync(SKILL_DIR, join(pkgRoot, 'skills', 'doc-delivery'), { recursive: true });
    // The script imports ../../../scripts/lib/state-root.mjs: the package keeps scripts/lib at the same place relative to its root.
    cpSync(join(PLUGIN_ROOT, 'scripts', 'lib'), join(pkgRoot, 'scripts', 'lib'), { recursive: true });
  }
  const text = locatorBlock()
    .split("'<format>'").join(shellQuote(format))
    .split(" --available-skill '<name>'").join('')
    .split(" --renderer '<name>'").join('')
    .split(" --template '<template>'").join(templatePath === undefined ? '' : ` --template ${shellQuote(templatePath)}`)
    .split("'<file.md>'").join(shellQuote(name));
  const run = host ? text.split('${CLAUDE_SKILL_DIR}').join(SKILL_DIR) : text;
  const r = spawnSync('bash', ['-c', run], { encoding: 'utf8', cwd: dir, env, timeout: 60_000 });
  return { dir, status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('doc-delivery SKILL.md: the locator block reaches the script', () => {
  it('host-substituted skill directory: the script runs and selects the builtin export', () => {
    const r = runLocator({ host: true });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ renderer: 'omc-docs-export' });
  }, 60_000);

  it('a Markdown name with a space reaches the script as one argument', () => {
    const r = runLocator({ host: true, file: 'Q4 Report.md' });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).command).toEqual(['omc', 'docs', 'export', 'Q4 Report.md', '--to', 'pdf', '--out', 'Q4 Report.pdf']);
  }, 60_000);

  it('file read without substitution, plugin root set: the script runs', () => {
    const r = runLocator({ host: false, plugin: PLUGIN_ROOT });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ renderer: 'omc-docs-export' });
  }, 60_000);

  it('file read without substitution, only OMC_PLUGIN_ROOT set: the script runs', () => {
    const r = runLocator({ host: false, omc: PLUGIN_ROOT });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ renderer: 'omc-docs-export' });
  }, 60_000);

  it('a plugin root that holds no script and no OMC root: the script is found in the global npm package', () => {
    const r = runLocator({ host: false, plugin: '/nonexistent-omc-root', npmCopy: true });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ renderer: 'omc-docs-export' });
  }, 60_000);

  it('no root and no global package: the block says the script was not found and exits 0, so step 4 follows', () => {
    const r = runLocator({ host: false });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('script not found');
    expect(r.stderr).toBe('');
  }, 60_000);
});

describe('doc-delivery SKILL.md: step 4 runs the script command', () => {
  it('step 4 runs the command the script returns, which carries --reference-doc for a template', () => {
    const step4 = SKILL_MD.split('\n').find((line) => line.startsWith('4. '));
    expect(step4).toBeDefined();
    expect(step4).toContain('`shellCommand`');
    expect(step4).toContain('--reference-doc');
  });

  it('the locator quotes the skill name and the Markdown path as single-quoted words after --', () => {
    expect(SKILL_MD).toContain("-- '<file.md>'");
    expect(SKILL_MD).toContain("--available-skill '<name>'");
  });

  it('the format is a single-quoted word in the block and in the manual command, and the quoting rule names it', () => {
    expect(SKILL_MD).toContain("--format '<format>'");
    expect(SKILL_MD).toContain("--to '<format>'");
    expect(SKILL_MD).not.toMatch(/--(?:format|to) <format>/);
    expect(SKILL_MD).toContain('(`<name>`, `<template>`, `<format>`, `<file.md>`, `<file>`;');
  });

  it('the manual command writes a name that starts with - as ./<name>', () => {
    const step4 = SKILL_MD.split('\n').find((line) => line.startsWith('4. '));
    expect(step4).toContain('write a name that starts with `-` as `./<name>` in `<file.md>` and `<file>`');
  });
});

// A step can span several lines (step 3 has a bash block and a paragraph after it), so take every line from "N. " up to the next step.
function skillStep(n: number): string {
  const lines = SKILL_MD.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`${n}. `));
  if (start === -1) return '';
  const next = lines.findIndex((line, i) => i > start && line.startsWith(`${n + 1}. `));
  return lines.slice(start, next === -1 ? undefined : next).join('\n');
}

describe('doc-delivery SKILL.md: --template and --renderer sit before -- in the block', () => {
  const blockLine = SKILL_MD.split('\n').find((line) => line.includes('document-renderer.mjs" --format')) ?? '';

  it('the block shows --template and --renderer, each with a single-quoted value, before the Markdown file', () => {
    expect(blockLine).toContain(" --template '<template>'");
    expect(blockLine).toContain(" --renderer '<name>'");
    expect(blockLine.indexOf(' --template ')).toBeLessThan(blockLine.indexOf(" -- '<file.md>'"));
  });

  it('steps 3 and 4 both run the shellCommand', () => {
    expect(skillStep(3)).toContain('run its `shellCommand`');
    expect(skillStep(4)).toContain('Run the `shellCommand`');
  });

  it.skipIf(process.platform === 'win32')('a template named with a space, an apostrophe and $(...) reaches the shellCommand as one argument and runs nothing', () => {
    const template = "Board $(touch PWNED) it's.docx";
    const r = runLocator({ host: true, format: 'docx', template });
    expect(r.status).toBe(0);
    const selected = JSON.parse(r.stdout) as { template: string; shellCommand: string };
    expect(selected.template).toBe(join(r.dir, template));
    // A stand-in omc records its arguments one per line; the real export is never run.
    const bin = join(r.dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'omc'), ['#!/bin/sh', ': > args.txt', 'for a in "$@"; do printf \'%s\\n\' "$a" >> args.txt; done', ''].join('\n'));
    chmodSync(join(bin, 'omc'), 0o755);
    const exec = spawnSync('bash', ['-c', selected.shellCommand], {
      encoding: 'utf8',
      cwd: r.dir,
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
      timeout: 60_000,
    });
    expect(exec.status).toBe(0);
    expect(existsSync(join(r.dir, 'PWNED'))).toBe(false);
    expect(readFileSync(join(r.dir, 'args.txt'), 'utf8').split('\n').slice(0, -1)).toEqual([
      'docs', 'export', 'notes.md', '--to', 'docx', '--out', 'notes.docx', '--reference-doc', join(r.dir, template),
    ]);
  }, 60_000);
});

describe('document-renderer.mjs: a template the builtin export cannot apply', () => {
  it('--template with pdf and no advertised skill is refused (exit 1), not a command that export rejects', () => {
    const dir = tempDir();
    const template = write(join(dir, 'brand.pdf'), 'template');
    const r = run(['--format', 'pdf', '--template', template, 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('applies only to pptx and docx');
  });

  it('--template with pdf and an advertised pdf skill is passed to that skill (exit 0), not refused', () => {
    const dir = tempDir();
    const template = write(join(dir, 'brand.pdf'), 'template');
    const r = run(['--format', 'pdf', '--available-skill', 'pdfkit:pdf', '--template', template, 'notes.md'], dir);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'pdfkit:pdf', template: resolve(template), selection: 'discovered' });
  });
});

// The workspace marker is refused under the temp directory (a system root of isSensitiveStateLocation), and the test temp
// directory is the parent of every workspace here. The child process gets a temp directory of its own, next to the workspace.
function childTempEnv(): Record<string, string> {
  const temp = join(tempDir(), 'child-tmp');
  return { TMPDIR: temp, TMP: temp, TEMP: temp };
}

describe('document-renderer.mjs: the saved choice comes from the .omc root of a workspace marker or of the git root', () => {
  // house:slides is advertised, so a saved choice selects it (selection config). A read that ignores the marker falls back to
  // the builtin export, because no pptx candidate is advertised beyond house:slides.
  // Skipped on darwin: mkdtemp puts the workspace under /var/folders, a system root the resolver refuses (sensitiveAbsoluteRoots
  // lists /var and /private/var), so the saved choice is not read there. The macOS CI job does not run this file.
  it.skipIf(process.platform === 'darwin')('a .omc-workspace marker above a sub-repo supplies its saved choice', () => {
    const ws = tempDir();
    write(join(ws, '.omc-workspace'), '{}');
    write(join(ws, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
    const repo = join(ws, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', 'notes.md'], repo, childTempEnv());
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'house:slides', selection: 'config' });
  });

  // Skipped on darwin for the reason given above.
  it.skipIf(process.platform === 'darwin')('the marker supplies the saved choice the same way when CLAUDE_PLUGIN_ROOT is set', () => {
    const ws = tempDir();
    write(join(ws, '.omc-workspace'), '{}');
    write(join(ws, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
    const repo = join(ws, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', 'notes.md'], repo, { ...childTempEnv(), CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT });
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'house:slides', selection: 'config' });
  });

  it('a marker under a dot directory or a sensitive directory name supplies nothing', () => {
    const base = tempDir();
    for (const parts of [['.hidden', 'ws'], ['Documents', 'ws']]) {
      const ws = join(base, ...parts);
      write(join(ws, '.omc-workspace'), '{}');
      write(join(ws, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
      const r = run(['--format', 'pptx', '--available-skill', 'house:slides', 'notes.md'], ws, childTempEnv());
      expect(r.status).toBe(0);
      expect(json(r)).toMatchObject({ renderer: 'omc-docs-export', selection: 'builtin' });
    }
  });

  it('a linked worktree (a .git file) does not read the saved choice of its main checkout', () => {
    const main = tempDir();
    mkdirSync(join(main, '.git'));
    write(join(main, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
    const worktree = join(tempDir(), 'wt');
    write(join(worktree, '.git'), `gitdir: ${join(main, '.git')}\n`);
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', 'notes.md'], worktree);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ renderer: 'omc-docs-export', selection: 'builtin' });
  });
});

describe('document-renderer.mjs: the .omc root comes from the shared state-root resolver', () => {
  it('a saved choice in the git root is found from a subdirectory', () => {
    const repo = tempDir();
    mkdirSync(join(repo, '.git'));
    write(join(repo, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
    const sub = join(repo, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', 'notes.md'], sub);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'house:slides', selection: 'config' });
  });

  it('OMC_STATE_DIR outside git holds the saved choice, and the project .omc is not read', () => {
    const stateDir = tempDir();
    const project = tempDir();
    write(join(project, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
    write(join(stateDir, 'non-git', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'team:slides' } }));
    const r = run(
      ['--format', 'pptx', '--available-skill', 'house:slides', '--available-skill', 'team:slides', 'notes.md'],
      project,
      { OMC_STATE_DIR: stateDir },
    );
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'team:slides', selection: 'config' });
  });

  it('outside git and without OMC_STATE_DIR the saved choice is read from the home directory, not the project', () => {
    const home = tempDir();
    const project = tempDir();
    write(join(home, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'house:slides' } }));
    write(join(project, '.omc', 'document-renderers.json'), JSON.stringify({ pptx: { skill: 'other:slides' } }));
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', 'notes.md'], project, { HOME: home, USERPROFILE: home });
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'house:slides', selection: 'config' });
  });
});

describe('document-renderer.mjs: a configuration that cannot be read', () => {
  it('a --config file that is missing is an error (exit 1), not the fallback', () => {
    const dir = tempDir();
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', '--config', join(dir, 'missing.json'), 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('cannot be read (ENOENT)');
  });

  it('a default configuration path that is missing is no configuration (exit 0, fallback)', () => {
    const repo = tempDir();
    mkdirSync(join(repo, '.git'));
    const r = run(['--format', 'pptx', 'notes.md'], repo);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ renderer: 'omc-docs-export', selection: 'builtin' });
  });

  it('a default configuration path that is not a readable file is an error (exit 1), not the fallback', () => {
    const repo = tempDir();
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, '.omc', 'document-renderers.json'), { recursive: true });
    const r = run(['--format', 'pptx', 'notes.md'], repo);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('cannot be read');
  });
});

describe('document-renderer.mjs: input hardening', () => {
  const SAVED = (extra: Record<string, unknown> = {}) => JSON.stringify({ pptx: { skill: 'house:slides', ...extra } });

  it('a relative template in the saved choice is refused (exit 1), not read from the working directory', () => {
    const dir = tempDir();
    write(join(dir, 'brand.pptx'), 'template');
    const config = write(join(dir, 'renderers.json'), SAVED({ template: 'brand.pptx' }));
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('absolute path');
  });

  it('a configuration larger than 64 KB is refused (exit 1)', () => {
    const dir = tempDir();
    const config = write(join(dir, 'renderers.json'), SAVED({ pad: 'x'.repeat(70 * 1024) }));
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('larger than 64 KB');
  });

  it('a configuration that starts with a byte order mark is read', () => {
    const dir = tempDir();
    const config = write(join(dir, 'renderers.json'), `\uFEFF${SAVED()}`);
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'house:slides', selection: 'config' });
  });

  it('a malformed configuration is reported without quoting its content', () => {
    const dir = tempDir();
    const config = write(join(dir, 'renderers.json'), '{ "pptx": SECRET-TOKEN-1234 ');
    const r = run(['--format', 'pptx', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('not valid JSON');
    expect(r.stderr).not.toContain('SECRET-TOKEN');
  });

  it('after -- a Markdown name that starts with a dash gets a ./ prefix in the command', () => {
    const dir = tempDir();
    const r = run(['--format', 'pptx', '--', '-draft.md'], dir);
    expect(r.status).toBe(0);
    expect(json(r).command).toEqual(['omc', 'docs', 'export', './-draft.md', '--to', 'pptx', '--out', './-draft.pptx']);
  });

  it('a saved template written as ~/ is read from the home directory', () => {
    const dir = tempDir();
    const home = tempDir();
    write(join(home, 'brand.pptx'), 'template');
    const config = write(join(dir, 'renderers.json'), SAVED({ template: '~/brand.pptx' }));
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', '--config', config, 'notes.md'], dir, { HOME: home, USERPROFILE: home });
    expect(r.status).toBe(0);
    expect(json(r)).toMatchObject({ skill: 'house:slides', template: join(home, 'brand.pptx') });
  });

  it('a saved template that starts with ~ but names no home directory is refused (exit 1)', () => {
    const dir = tempDir();
    write(join(dir, '~brand', 'board.pptx'), 'template');
    const config = write(join(dir, 'renderers.json'), SAVED({ template: '~brand/board.pptx' }));
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('absolute path');
  });

  it('control characters in the C1 range are shown escaped in a refused path', () => {
    const dir = tempDir();
    const config = write(join(dir, 'renderers.json'), SAVED({ template: '\u009b2Jbrand.pptx' }));
    const r = run(['--format', 'pptx', '--available-skill', 'house:slides', '--config', config, 'notes.md'], dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('\\u009b2Jbrand.pptx');
    expect(r.stderr).not.toContain('\u009b');
  });

  it.skipIf(process.platform === 'win32')('a default configuration path that is a broken symbolic link is an error (exit 1), not the fallback', () => {
    const repo = tempDir();
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, '.omc'));
    symlinkSync(join(repo, 'gone.json'), join(repo, '.omc', 'document-renderers.json'));
    const r = run(['--format', 'pptx', 'notes.md'], repo);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('cannot be read');
  });

  it.skipIf(process.platform !== 'win32')('on Windows a template written as ~\\ is read from the home directory', () => {
    const home = tempDir();
    write(join(home, 'brand.pptx'), 'template');
    const r = run(['--format', 'pptx', '--template', '~\\brand.pptx', 'notes.md'], tempDir(), { HOME: home, USERPROFILE: home });
    expect(r.status).toBe(0);
    expect(json(r).template).toBe(join(home, 'brand.pptx'));
  });

  it('SKILL.md names xlsx in the argument hint and the description, and the locator clears NoDefaultCurrentDirectoryInExePath', () => {
    expect(SKILL_MD).toContain('argument-hint: "<file.md> [pptx|docx|pdf|xlsx|md]"');
    expect(SKILL_MD).toContain('XLSX');
    expect(SKILL_MD).toContain('NoDefaultCurrentDirectoryInExePath');
  });
});

describe('document-renderer.mjs: command line', () => {
  it('an unknown option is refused (exit 1)', () => {
    const r = run(['--format', 'pptx', '--bogus', 'x', 'notes.md']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('unknown option --bogus');
  });

  it('a value option without a value is refused (exit 1)', () => {
    const r = run(['--format', 'pptx', '--renderer']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--renderer requires a value');
  });

  it('a missing --format or Markdown file is refused (exit 1)', () => {
    expect(run(['notes.md']).status).toBe(1);
    expect(run(['--format', 'pptx']).status).toBe(1);
  });

  it('the script creates nothing in the working directory', () => {
    const dir = tempDir();
    run(['--format', 'pdf', 'notes.md'], dir);
    expect(existsSync(join(dir, 'notes.pdf'))).toBe(false);
    expect(existsSync(join(dir, '.omc'))).toBe(false);
  });
});
