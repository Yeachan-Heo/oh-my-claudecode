/**
 * Loads the custom tools of OMC_ENABLE_TOOLS=custom. A tool is a module (.mjs) whose default export is a factory:
 * `(api) => tool | tool[]`, with `api = { cwd, exec, logger, z }`. Schemas must be built from `api.z`, so that the
 * server's converter recognises them. A file that does not load, or a tool that fails a check, is skipped and logged.
 */

import { execFile } from 'child_process';
import { existsSync, readdirSync } from 'fs';
import { delimiter, join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { getGlobalOmcConfigPath } from '../../utils/paths.js';
import { capToolText, frameUntrusted } from '../tool-output.js';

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

/** A custom tool result, in bytes (UTF-8). */
export const CUSTOM_RESULT_LIMIT_BYTES = 64 * 1024;
/** A custom tool call that runs longer than this is answered with an error. */
export const CUSTOM_CALL_LIMIT_MS = 60_000;
const DESCRIPTION_LIMIT = 4096;
const NAME_PATTERN = /^[a-z][a-z0-9_]{2,40}$/;

/**
 * The directories read for custom tools: the global OMC tools directory, the directories named in
 * OMC_CUSTOM_TOOLS_PATHS (separated like PATH), and the project's .omc/tools only when OMC_TRUST_PROJECT_TOOLS=1.
 */
export function customToolDirs(env: CustomToolsEnv = process.env, cwd: string = process.cwd()): string[] {
  const dirs = [getGlobalOmcConfigPath('tools')];
  for (const entry of (env.OMC_CUSTOM_TOOLS_PATHS ?? '').split(delimiter)) {
    if (entry.trim()) dirs.push(resolve(cwd, entry.trim()));
  }
  if (env.OMC_TRUST_PROJECT_TOOLS === '1') dirs.push(join(cwd, '.omc', 'tools'));
  return dirs;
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
      { cwd, timeout: CUSTOM_CALL_LIMIT_MS, maxBuffer: CUSTOM_RESULT_LIMIT_BYTES, windowsHide: true },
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

type ToolSpec = {
  name: string;
  description: string;
  schema: z.ZodRawShape;
  annotations?: ToolDef['annotations'];
  handler: (args: unknown) => unknown;
};

/** The reason a module tool is refused, or the checked spec. */
function checkSpec(
  raw: unknown,
  taken: ReadonlySet<string>,
  reserved: ReadonlySet<string>,
): { ok: true; spec: ToolSpec } | { ok: false; reason: string } {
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

function errorResult(text: string): Awaited<ReturnType<ToolDef['handler']>> {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Caps and frames a result: the frame's own bytes count against the limit. */
export function frameCustomResult(text: string, tool: string): string {
  const meta = { tool, source: 'custom' };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, CUSTOM_RESULT_LIMIT_BYTES - overhead), meta);
}

/** Rejects a call that runs past the call limit. The handler's own work is not stopped. */
export async function withCallLimit<T>(name: string, run: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${name} timed out after ${CUSTOM_CALL_LIMIT_MS} ms`)),
      CUSTOM_CALL_LIMIT_MS,
    );
    timer.unref();
  });
  try {
    return await Promise.race([run(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

function moduleTool(spec: ToolSpec): ToolDef {
  const object = z.object(spec.schema);
  return {
    name: spec.name,
    description: spec.description,
    schema: spec.schema,
    ...(spec.annotations ? { annotations: spec.annotations } : {}),
    handler: async (args) => {
      const parsed = object.safeParse(args);
      if (!parsed.success) {
        return errorResult(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
      }
      try {
        const text = await withCallLimit(spec.name, async () => String(await spec.handler(parsed.data)));
        return { content: [{ type: 'text', text: frameCustomResult(text, spec.name) }] };
      } catch (error) {
        return errorResult(`Error: ${error instanceof Error ? error.message : String(error)}`);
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
  const mod = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>;
  if (typeof mod.default !== 'function') throw new Error('the module has no default export function');
  const made = await (mod.default as (api: unknown) => unknown)({
    cwd: source.cwd,
    exec: (program: string, args: readonly string[] = []) => execProgram(source.cwd, program, args),
    logger,
    z,
  });
  const tools: ToolDef[] = [];
  for (const raw of Array.isArray(made) ? made : [made]) {
    const checked = checkSpec(raw, taken, source.reserved);
    if (!checked.ok) {
      source.log(`${file}: rejected: ${checked.reason}`);
      continue;
    }
    taken.add(checked.spec.name);
    tools.push(moduleTool(checked.spec));
  }
  return tools;
}

/**
 * Loads the custom tools of every directory in customToolDirs. A file that fails is logged and skipped; the others
 * still load. Names are unique across all files.
 */
export async function loadCustomTools(source: CustomToolsSource): Promise<ToolDef[]> {
  const taken = new Set<string>();
  const tools: ToolDef[] = [];
  for (const dir of customToolDirs(source.env, source.cwd)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir).sort()) {
      const file = join(dir, entry);
      if (!entry.endsWith('.mjs')) continue;
      try {
        tools.push(...(await loadModuleFile(file, source, taken)));
      } catch (error) {
        source.log(`${file}: failed to load: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return tools;
}
