/**
 * Loads the custom tools of OMC_ENABLE_TOOLS=custom, from two kinds of file:
 * - a module (.mjs) whose default export is a factory `(api) => tool | tool[]`, with `api = { cwd, exec, logger, z }`.
 *   Schemas must be built from `api.z`, so that the server's converter recognises them;
 * - a command file (.json), see command-tool.ts.
 * A file that does not load, and a tool that fails a check, is skipped and logged.
 */

import { execFile } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { delimiter, join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
import {
  findWorkspaceRoot,
  getGitTopLevel,
  getOmcRoot,
  getProjectOmcDir,
  getWorktreeRoot,
} from '../../lib/worktree-paths.js';
import { getGlobalOmcConfigPath } from '../../utils/paths.js';
import { commandTool } from './command-tool.js';
import {
  API_EXEC_MAX_BUFFER_BYTES,
  CUSTOM_CALL_LIMIT_MS,
  CUSTOM_LOAD_LIMIT_MS,
  DESCRIPTION_LIMIT,
  NAME_PATTERN,
  frameCustomResult,
  framedErrorResult,
  withCallLimit,
  withLimit,
} from './shared.js';

/** The environment the loader reads: passed in, so tests do not change process.env. */
export type CustomToolsEnv = Record<string, string | undefined>;

export interface CustomToolsSource {
  env: CustomToolsEnv;
  cwd: string;
  /** Names of the built-in tools, which a custom tool may not take. */
  reserved: ReadonlySet<string>;
  log: (line: string) => void;
  /** Changes on every reload, so a changed module file is imported again (ESM caches by URL). */
  version: number;
}

/** The directories named in OMC_CUSTOM_TOOLS_PATHS, separated like PATH, resolved from cwd. */
export function configuredToolDirs(env: CustomToolsEnv = process.env, cwd: string = process.cwd()): string[] {
  return (env.OMC_CUSTOM_TOOLS_PATHS ?? '')
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => resolve(cwd, entry));
}

/**
 * The directories read for custom tools, each once: the global OMC tools directory, the directories of OMC_CUSTOM_TOOLS_PATHS,
 * and the project's tools directory, only when OMC_TRUST_PROJECT_TOOLS=1.
 */
export function customToolDirs(env: CustomToolsEnv = process.env, cwd: string = process.cwd()): string[] {
  const dirs = [getGlobalOmcConfigPath('tools'), ...configuredToolDirs(env, cwd)];
  if (env.OMC_TRUST_PROJECT_TOOLS === '1') dirs.push(projectToolsDir(cwd, env));
  return [...new Set(dirs)];
}

/**
 * The tools directory of the project that holds cwd: `tools/` under the OMC root of its worktree (the git top level, or the
 * workspace marker, or the directory that OMC_STATE_DIR selects). A directory outside git with none of those is its own root,
 * so its own `.omc/tools` is read: never its parent, and never the global directory unless cwd is that directory.
 */
function projectToolsDir(cwd: string, env: CustomToolsEnv): string {
  const absolute = resolve(cwd);
  const worktree = env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd);
  if (worktree || env.OMC_STATE_DIR || findWorkspaceRoot(absolute, env)) {
    return join(getOmcRoot(worktree ?? absolute, env), 'tools');
  }
  return join(getProjectOmcDir(absolute), 'tools');
}

/** Runs a program without a shell, for a custom tool's module (api.exec). */
function execProgram(
  cwd: string,
  file: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      file,
      [...args],
      { cwd, timeout: CUSTOM_CALL_LIMIT_MS, maxBuffer: API_EXEC_MAX_BUFFER_BYTES, windowsHide: true },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          reject(error);
          return;
        }
        resolvePromise({ stdout: String(stdout), stderr: String(stderr), code: error ? (error.code as number) : 0 });
      },
    );
  });
}

type ModuleSpec = {
  name: string;
  description: string;
  schema: z.ZodRawShape;
  annotations?: ToolDef['annotations'];
  handler: (args: unknown) => unknown;
};

/** The reason a module tool is refused, or the checked spec. */
function checkModuleSpec(
  raw: unknown,
  taken: ReadonlySet<string>,
  reserved: ReadonlySet<string>,
): { ok: true; spec: ModuleSpec } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'the factory returned no tool object' };
  const tool = raw as Record<string, unknown>;
  if (typeof tool.name !== 'string' || !NAME_PATTERN.test(tool.name)) {
    return { ok: false, reason: 'name must match ^[a-z][a-z0-9_]{2,40}$' };
  }
  const name = tool.name;
  if (reserved.has(name)) return { ok: false, reason: 'name collides with built-in' };
  if (taken.has(name)) return { ok: false, reason: 'name is already taken by another custom tool' };
  if (typeof tool.description !== 'string' || tool.description.length > DESCRIPTION_LIMIT) {
    return { ok: false, reason: `description must be a string of at most ${DESCRIPTION_LIMIT} characters` };
  }
  if (!tool.schema || typeof tool.schema !== 'object') return { ok: false, reason: 'schema must be an object' };
  const schema = tool.schema as z.ZodRawShape;
  if (!Object.values(schema).every((field) => field instanceof z.ZodType)) {
    return { ok: false, reason: 'schema must use api.z' };
  }
  if (typeof tool.handler !== 'function') return { ok: false, reason: 'handler must be a function' };
  return {
    ok: true,
    spec: {
      name,
      description: tool.description,
      schema,
      annotations: tool.annotations as ToolDef['annotations'],
      handler: tool.handler as (args: unknown) => unknown,
    },
  };
}

function moduleTool(spec: ModuleSpec): ToolDef {
  const object = z.object(spec.schema);
  return {
    name: spec.name,
    description: spec.description,
    schema: spec.schema,
    ...(spec.annotations ? { annotations: spec.annotations } : {}),
    handler: async (args) => {
      const parsed = object.safeParse(args);
      if (!parsed.success) {
        return framedErrorResult(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '), spec.name);
      }
      try {
        const text = await withCallLimit(spec.name, async () => String(await spec.handler(parsed.data)));
        return { content: [{ type: 'text', text: frameCustomResult(text, spec.name) }] };
      } catch (error) {
        return framedErrorResult(`Error: ${error instanceof Error ? error.message : String(error)}`, spec.name);
      }
    },
  };
}

async function loadModuleFile(file: string, source: CustomToolsSource, taken: Set<string>): Promise<ToolDef[]> {
  const logger = {
    info: (message: string) => source.log(`${file}: ${message}`),
    warn: (message: string) => source.log(`${file}: ${message}`),
  };
  // A variable specifier stays a runtime import when the server is bundled to CJS: the bundler cannot resolve it.
  const specifier = `${pathToFileURL(file).href}?v=${source.version}`;
  // The import and the factory share one limit: a module that never settles is skipped, and startup does not wait for it.
  const made = await withLimit('module factory', CUSTOM_LOAD_LIMIT_MS, async () => {
    const mod = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
    if (typeof mod.default !== 'function') throw new Error('the module has no default export function');
    return (mod.default as (api: unknown) => unknown)({
      cwd: source.cwd,
      exec: (program: string, args: readonly string[] = []) => execProgram(source.cwd, program, args),
      logger,
      z,
    });
  });
  const tools: ToolDef[] = [];
  for (const raw of Array.isArray(made) ? made : [made]) {
    const checked = checkModuleSpec(raw, taken, source.reserved);
    if (!checked.ok) {
      source.log(`${file}: rejected: ${checked.reason}`);
      continue;
    }
    taken.add(checked.spec.name);
    tools.push(moduleTool(checked.spec));
  }
  return tools;
}

function loadCommandFile(file: string, source: CustomToolsSource, taken: Set<string>): ToolDef[] {
  const checked = commandTool(JSON.parse(readFileSync(file, 'utf8')) as unknown, source.env);
  if (!checked.ok) {
    source.log(`${file}: rejected: ${checked.reason}`);
    return [];
  }
  if (source.reserved.has(checked.tool.name)) {
    source.log(`${file}: rejected: name collides with built-in`);
    return [];
  }
  if (taken.has(checked.tool.name)) {
    source.log(`${file}: rejected: name is already taken by another custom tool`);
    return [];
  }
  taken.add(checked.tool.name);
  return [checked.tool];
}

/**
 * Loads the custom tools of every directory in customToolDirs. A directory that cannot be read, and a file that fails,
 * is logged and skipped; the others still load. Names are unique across all files.
 */
export async function loadCustomTools(source: CustomToolsSource): Promise<ToolDef[]> {
  const taken = new Set<string>();
  const tools: ToolDef[] = [];
  const configured = new Set(configuredToolDirs(source.env, source.cwd));
  for (const dir of customToolDirs(source.env, source.cwd)) {
    if (!existsSync(dir)) {
      // A default directory may be absent; a configured one that is absent is a mistake the user should see.
      if (configured.has(dir)) source.log(`${dir}: configured in OMC_CUSTOM_TOOLS_PATHS, but the directory does not exist`);
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch (error) {
      source.log(`${dir}: cannot be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const entry of entries) {
      const file = join(dir, entry);
      try {
        if (entry.endsWith('.mjs')) tools.push(...(await loadModuleFile(file, source, taken)));
        else if (entry.endsWith('.json')) tools.push(...loadCommandFile(file, source, taken));
      } catch (error) {
        source.log(`${file}: failed to load: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return tools;
}
