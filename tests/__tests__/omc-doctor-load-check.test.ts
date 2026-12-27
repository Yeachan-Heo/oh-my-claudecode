/**
 * omc-doctor load-check: reports whether a plugin's hook files, dist modules, HUD module and MCP server load, and stops at the first
 * failing stage. A hook is never run: the fixture hook is only parsed. Modules and servers run with a throwaway HOME.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT = join(import.meta.dirname, '../../scripts/omc-doctor.mjs');
const HEALTHY = 'load: hooks ok\nload: modules ok\nload: mcp ok\n';
const roots: string[] = [];

const SERVER = `import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: {}, serverInfo: { name: 'fixture', version: '0' } } }) + '\\n');
});
`;

const hooksWith = (file: string) => ({
  hooks: { UserPromptSubmit: [{ matcher: '*', hooks: [{ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/' + file] }] }] },
});

interface PluginOptions {
  hooks?: unknown;
  hook?: string;
  hud?: string | false;
  server?: string;
}

function plugin(options: PluginOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'omc-doctor-load-'));
  roots.push(root);
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'hooks'));
  mkdirSync(join(root, 'dist', 'hud'), { recursive: true });
  copyFileSync(SCRIPT, join(root, 'scripts', 'omc-doctor.mjs'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, 'scripts', 'hook.mjs'), options.hook ?? 'export {};\n');
  writeFileSync(join(root, 'hooks', 'hooks.json'), JSON.stringify(options.hooks ?? hooksWith('scripts/hook.mjs')));
  const hud = options.hud ?? 'export {};\n';
  if (hud !== false) writeFileSync(join(root, 'dist', 'hud', 'index.js'), hud);
  writeFileSync(join(root, 'server.mjs'), options.server ?? SERVER);
  writeFileSync(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { t: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.mjs'] } } }));
  return root;
}

function run(root: string, env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'omc-doctor.mjs'), 'load-check'], { cwd: tmpdir(), env, encoding: 'utf-8', timeout: 60_000 });
}

const listing = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort();

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('omc-doctor load-check', () => {
  it('reports every stage as ok for a plugin whose hook, module, HUD and server load', () => {
    const result = run(plugin());
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(HEALTHY);
  });

  it('runs the HUD import and the server with a throwaway HOME and working directory', () => {
    const home = mkdtempSync(join(tmpdir(), 'omc-doctor-home-'));
    roots.push(home);
    const root = plugin({
      hud: "import fs from 'node:fs';\nimport path from 'node:path';\nfs.writeFileSync(path.join(process.env.HOME, 'touched'), 'x');\nfs.writeFileSync(path.join(process.cwd(), 'touched'), 'x');\n",
    });
    const before = [listing(home), listing(root)];
    const result = run(root, { ...process.env, HOME: home, USERPROFILE: home });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(HEALTHY);
    expect([listing(home), listing(root)]).toEqual(before);
  });

  it('reports a missing HUD module as CRITICAL when the directory is not a git checkout', () => {
    const result = run(plugin({ hud: false }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(`load: hooks ok\nload: modules FAILED: CRITICAL missing ${join('dist', 'hud', 'index.js')}\n`);
  });

  it('names a file that hooks/hooks.json refers to and that does not exist', () => {
    const result = run(plugin({ hooks: hooksWith('scripts/gone.mjs') }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('load: hooks FAILED: hooks/hooks.json names scripts/gone.mjs, which does not exist\n');
  });

  it('reports a hook script that does not parse, without running it', () => {
    const result = run(plugin({ hook: 'export const x = ;\n' }));
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^load: hooks FAILED: scripts\/hook\.mjs does not parse: SyntaxError/);
  });

  it('reports a dynamically imported dist module that is missing', () => {
    const result = run(plugin({ hook: "export const load = () => import('../dist/missing.js');\n" }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(`load: hooks ok\nload: modules FAILED: CRITICAL missing ${join('dist', 'missing.js')}\n`);
  });

  it('reports a statically imported dist module that is missing when the import spans several lines', () => {
    const result = run(plugin({ hook: "import {\n  absent,\n} from '../dist/absent.js';\nexport default absent;\n" }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe(`load: hooks ok\nload: modules FAILED: CRITICAL missing ${join('dist', 'absent.js')}\n`);
  });

  it('reports a dist module that throws on import with the module and the message', () => {
    const result = run(plugin({ hud: "throw new Error('boom');\n" }));
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/^load: hooks ok\nload: modules FAILED: dist import failed: .*index\.js: boom\n$/);
  });

  it('reports a dist module that ends the process before every module loaded', () => {
    const result = run(plugin({ hud: 'process.exit(0);\n' }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('load: hooks ok\nload: modules FAILED: dist import ended before every module loaded\n');
  });

  it('reports an MCP server that exits without answering initialize', () => {
    const result = run(plugin({ server: "process.stdin.resume();\nprocess.stdin.on('data', () => process.exit(3));\n" }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('load: hooks ok\nload: modules ok\nload: mcp FAILED: MCP server t did not answer initialize: exit 3\n');
  });

  it('stops an MCP server that ignores SIGTERM and never answers, within the timeout', () => {
    const result = run(plugin({ server: "process.on('SIGTERM', () => {});\nprocess.stdin.resume();\nsetInterval(() => {}, 1000);\n" }));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('load: hooks ok\nload: modules ok\nload: mcp FAILED: MCP server t did not answer initialize: ETIMEDOUT\n');
  }, 45_000);
});
