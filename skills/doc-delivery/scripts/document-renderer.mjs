// Selects the renderer for the doc-delivery skill from the skills advertised in the session, a saved choice, or the
// omc docs export fallback. The selection order and the refusal to switch renderers silently are ported from
// claude-octopus scripts/helpers/document-renderer.py (MIT). This script only selects: it never runs a renderer,
// installs a skill or writes the configuration file.
//
// Usage: node document-renderer.mjs --format pptx|docx|xlsx|pdf [--available-skill NAME]... [--renderer NAME]
//          [--template FILE] [--config FILE] [--out FILE] <file.md>
// Exit codes: 0 selected (JSON on stdout), 1 error, 2 several advertised renderers need a choice.
import { lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';

hardenWindowsExeSearch();

const FORMATS = ['pptx', 'docx', 'xlsx', 'pdf'];
// Formats that omc docs export renders when no skill is advertised for them.
const BUILTIN_FORMATS = ['pptx', 'docx', 'pdf'];
// Formats for which omc docs export takes --reference-doc.
const REFERENCE_FORMATS = ['pptx', 'docx'];
const BUILTIN_RENDERER = 'omc-docs-export';
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const VALUE_OPTIONS = new Set(['format', 'renderer', 'template', 'config', 'out']);
const CONFIG_MAX_BYTES = 64 * 1024;

// Control characters are shown escaped, so a message never carries raw terminal sequences or file content.
function printable(text) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

class RendererError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseArgs(argv) {
  const options = new Map();
  const available = [];
  const positional = [];
  let afterSeparator = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!afterSeparator && arg === '--') {
      afterSeparator = true;
      continue;
    }
    if (afterSeparator || !arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (name !== 'available-skill' && !VALUE_OPTIONS.has(name)) throw new RendererError(`unknown option ${printable(arg)}`);
    i += 1;
    if (i >= argv.length) throw new RendererError(`${printable(arg)} requires a value`);
    const value = argv[i];
    if (name === 'available-skill') {
      if (!SKILL_NAME.test(value)) throw new RendererError(`Invalid skill name: ${printable(value)}`);
      available.push(value);
    } else {
      if (options.has(name)) throw new RendererError(`duplicate option ${printable(arg)}`);
      options.set(name, value);
    }
  }
  const format = options.get('format');
  if (!FORMATS.includes(format)) throw new RendererError(`--format must be one of ${FORMATS.join(', ')}`);
  if (positional.length !== 1) throw new RendererError('Give exactly one Markdown file');
  return {
    format,
    available,
    renderer: options.get('renderer'),
    template: options.get('template'),
    config: options.get('config'),
    out: options.get('out'),
    markdown: positional[0],
  };
}

// The forms resolvePath expands to the home directory: '~', '~/' and, on Windows, '~\'.
function namesHome(value) {
  return value === '~' || value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'));
}

function resolvePath(value) {
  if (value === '~') return homedir();
  if (namesHome(value)) return resolve(homedir(), value.slice(2));
  return resolve(value);
}

// The .omc root comes from the shared resolver (scripts/lib/state-root.mjs), the one the other skill scripts use: OMC_STATE_DIR,
// the root of a .omc-workspace marker, the git root of the working directory (any subdirectory works), or the home directory
// outside git. references/renderers.md says to pass --config for a saved choice kept elsewhere.
async function defaultConfigPath() {
  return join(await resolveOmcStateRoot(process.cwd()), 'document-renderers.json');
}

// A default configuration path that is a symbolic link to a missing file: the link exists, so the file is broken, not absent.
function isDanglingLink(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Returns the saved entry for the format, or null. A malformed file is an error; the caller skips it for an explicit renderer.
// A missing default file is no configuration, unless the default path is a broken symbolic link. A file named by --config that is missing, and any other read error, is an error.
// The file is a regular file of at most 64 KB; its message never quotes the content.
function readEntry(configPath, format, explicit) {
  let text;
  try {
    if (statSync(configPath).size > CONFIG_MAX_BYTES) throw new RendererError(`Renderer config ${printable(configPath)} is larger than 64 KB`);
    text = readRegularFile(configPath);
  } catch (error) {
    if (error instanceof RendererError) throw error;
    if (error.code === 'ENOENT' && !explicit && !isDanglingLink(configPath)) return null;
    throw new RendererError(`Renderer config ${printable(configPath)} cannot be read (${error.code ?? 'error'})`);
  }
  let config;
  try {
    config = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new RendererError(`Renderer config ${printable(configPath)} is not valid JSON`);
  }
  if (!isObject(config)) throw new RendererError('Renderer config must be a JSON object');
  if (!Object.hasOwn(config, format)) return null;
  const entry = config[format];
  if (!isObject(entry)) throw new RendererError(`Renderer entry for ${format} must be an object`);
  if (typeof entry.skill !== 'string') throw new RendererError(`Renderer entry for ${format} needs a skill name`);
  return entry;
}

// Explicit choices win; then the saved choice; then document-skills:<format>; then the only advertised candidate.
// Returns null when no advertised skill renders the format.
function chooseSkill(format, available, renderer, entry) {
  if (renderer !== undefined) return { skill: renderer, selection: 'request' };
  if (entry) return { skill: entry.skill, selection: 'config' };
  if (available.includes(`document-skills:${format}`)) return { skill: `document-skills:${format}`, selection: 'default' };
  const candidates = [...new Set(available)]
    .filter((name) => name === format || name.endsWith(`:${format}`))
    .sort();
  if (candidates.length > 1) {
    throw new RendererError(
      `Multiple advertised ${format} renderers: ${candidates.join(', ')}. Choose one with --renderer.`,
      2,
    );
  }
  if (candidates.length === 1) return { skill: candidates[0], selection: 'discovered' };
  return null;
}

// A template from the saved choice must be absolute or start with ~: a relative one would be read from the working directory.
function resolveTemplate(value, fromConfig) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.trim() === '') throw new RendererError('Template must be a nonempty file path');
  if (fromConfig && !isAbsolute(value) && !namesHome(value)) {
    throw new RendererError(`Template in the saved choice must be an absolute path: ${printable(value)}`);
  }
  const path = resolvePath(value);
  if (!isFile(path)) throw new RendererError(`Template must name an existing file: ${printable(path)}`);
  return path;
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// One POSIX shell word: the argument in single quotes, each ' written as '\'' so the shell expands nothing inside it.
function shellQuote(arg) {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function selectRenderer({ format, available, renderer, template, entry, markdown, out }) {
  const choice = chooseSkill(format, available, renderer, entry);
  const fromConfig = choice?.selection === 'config' && template === undefined;
  const templatePath = resolveTemplate(fromConfig ? entry.template : template, fromConfig);

  if (choice === null) {
    if (!BUILTIN_FORMATS.includes(format)) {
      throw new RendererError(`No renderer for ${format}: no advertised skill renders it, and omc docs export does not`);
    }
    if (templatePath !== null && !REFERENCE_FORMATS.includes(format)) {
      throw new RendererError(`--template applies only to pptx and docx in omc docs export (${format} given)`);
    }
    // omc would read a name that starts with '-' as an option, so such a name gets a ./ prefix.
    const dashSafe = (path) => (path.startsWith('-') ? `./${path}` : path);
    const outPath = out ?? dashSafe(join(dirname(markdown), `${basename(markdown, extname(markdown))}.${format}`));
    const command = ['omc', 'docs', 'export', dashSafe(markdown), '--to', format, '--out', outPath];
    if (templatePath !== null) command.push('--reference-doc', templatePath);
    const shellCommand = command.map(shellQuote).join(' ');
    return { format, renderer: BUILTIN_RENDERER, template: templatePath, selection: 'builtin', command, shellCommand };
  }

  // An explicit or saved choice that is not advertised is an error: the renderer is never replaced silently.
  if (!SKILL_NAME.test(choice.skill)) throw new RendererError('Renderer skill name is invalid');
  if (!available.includes(choice.skill)) {
    throw new RendererError(`Renderer ${choice.skill} is unavailable: it is not advertised in this session (${choice.selection} choice)`);
  }
  return { format, skill: choice.skill, template: templatePath, selection: choice.selection };
}

async function main(argv) {
  const args = parseArgs(argv);
  // An explicit renderer ignores the saved configuration, including a malformed file.
  const configPath = args.config === undefined ? await defaultConfigPath() : resolvePath(args.config);
  const entry = args.renderer === undefined ? readEntry(configPath, args.format, args.config !== undefined) : null;
  return selectRenderer({ ...args, entry });
}

try {
  process.stdout.write(`${JSON.stringify(await main(process.argv.slice(2)))}\n`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`document-renderer: ${message}\n`);
  process.exitCode = error instanceof RendererError ? error.exitCode : 1;
}
