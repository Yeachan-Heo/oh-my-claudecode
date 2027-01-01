/**
 * Reads the MCP servers that apply to a project: the Claude config (user scope and this project's local scope), the
 * project .mcp.json and the enabled plugins. It reads files only and starts nothing. The config paths and the warning and
 * unreadable sinks are arguments, so the module needs only Node (mcp-config.d.mts).
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a JSON file; a missing file is undefined. A UTF-8 byte order mark, which Windows editors write, is dropped. With blankIsMissing, a file that holds only whitespace is undefined too. The parser's message is left out: it can quote a fragment of the file, and the file holds secrets. */
function readJsonFile(path, options = {}) {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  if (options.blankIsMissing && text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Cannot read MCP config ${path}: the file is not valid JSON`);
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Reads a file other than the Claude config: a broken one is reported as unreadable and counts as missing, so the command goes on without it. */
function readOptionalJson(path, sink) {
  try {
    return readJsonFile(path);
  } catch (error) {
    sink.unreadable(errorMessage(error));
    return undefined;
  }
}

function mcpServersOf(parsed) {
  return isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
}

/** The servers of a plugin file: its mcpServers map, or the whole file as a flat map of name to entry, which plugin .mcp.json files often are. */
function serversInFile(parsed) {
  if (!isRecord(parsed)) return {};
  return 'mcpServers' in parsed ? mcpServersOf(parsed) : parsed;
}

/** Project keys are compared with forward slashes, so a Windows path matches a key written with either separator. */
function normalizeKey(path) {
  return path.replace(/\\/g, '/');
}

/** The checkout that holds a directory, and the key under which Claude Code keeps the config of that directory. The root is the directory whose .git is a directory, or for a linked worktree (whose .git is a file) its main checkout; a worktree of a bare repository and a submodule stay their own root. The key is the root, except for a worktree of a bare repository, whose key is the bare repository's directory, as Claude Code keys the config of its worktrees. Undefined outside a repository. Throws when a file that names the root cannot be read. */
function repositoryOf(projectDir) {
  let root = projectDir;
  while (!existsSync(join(root, '.git'))) {
    const parent = dirname(root);
    if (parent === root) return undefined;
    root = parent;
  }
  const marker = join(root, '.git');
  if (statSync(marker).isDirectory()) return { root, key: root };
  const shared = sharedDirOf(root, marker);
  if (shared === undefined) return { root, key: root };
  return basename(shared) === '.git' ? { root: dirname(shared), key: dirname(shared) } : { root, key: shared };
}

/** A linked worktree's .git file reads "gitdir: <dir>"; that dir's commondir names the shared directory. Undefined when there is no commondir, as for a submodule, which is its own repository. Only a missing commondir (ENOENT) means that: any other read error is thrown, so the repository is reported as unreadable rather than taken for a submodule. */
function sharedDirOf(worktreeRoot, marker) {
  const gitdir = /^gitdir:[ \t]*(.+?)\s*$/m.exec(readFileSync(marker, 'utf8'))?.[1];
  if (gitdir === undefined) return undefined;
  const linkedDir = resolve(worktreeRoot, gitdir);
  let commondir;
  try {
    commondir = readFileSync(join(linkedDir, 'commondir'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  return resolve(linkedDir, commondir.trim());
}

/** Where Claude Code keeps the config of a directory. root is the root of its checkout, where the local settings file lives (undefined outside a repository). keys are the keys that config is stored under: the repository's key, then the directory itself. pluginKeys are the projectPath values of a plugin install that apply here: the checkout root, then the directory itself. Undefined when the repository cannot be read: it is reported as unreadable, since what the repository holds is then unknown. */
function projectScopeOf(projectDir, sink) {
  let repository;
  try {
    repository = repositoryOf(projectDir);
  } catch (error) {
    sink.unreadable(`cannot read the repository of ${projectDir}: ${errorMessage(error)}`);
    return undefined;
  }
  if (repository === undefined) return { root: undefined, keys: [projectDir], pluginKeys: [projectDir] };
  const { root, key } = repository;
  return {
    root,
    keys: key === projectDir ? [projectDir] : [key, projectDir],
    pluginKeys: root === projectDir ? [projectDir] : [root, projectDir],
  };
}

/** A field of this project's entry in the Claude config (projects[<key>]), from the first of the project's keys that stores it. */
function projectSettingOf(parsed, keys, field) {
  const projects = isRecord(parsed) && isRecord(parsed.projects) ? parsed.projects : {};
  for (const key of keys) {
    const stored = Object.entries(projects).find(([path]) => normalizeKey(path) === normalizeKey(key))?.[1];
    if (isRecord(stored) && stored[field] !== undefined) return stored[field];
  }
  return undefined;
}

/** Local-scope servers: the mcpServers of this project in the Claude config. */
function localServersOf(parsed, keys) {
  const stored = projectSettingOf(parsed, keys, 'mcpServers');
  return isRecord(stored) ? stored : {};
}

/** The servers the user turned off with /mcp for this project (disabledMcpServers). */
function disabledServersOf(parsed, keys) {
  const stored = projectSettingOf(parsed, keys, 'disabledMcpServers');
  return new Set(Array.isArray(stored) ? stored.filter((name) => typeof name === 'string') : []);
}

/** The scope order of an install record: a local install wins over a project one, which wins over a user one, as Claude Code resolves them. */
function scopeRankOf(record) {
  if (record.scope === 'local') return 0;
  return record.scope === 'project' ? 1 : 2;
}

/** A user install applies in every directory; a project or local install only in the project it names. */
function appliesHere(record, keys) {
  if (record.scope !== 'project' && record.scope !== 'local') return true;
  return typeof record.projectPath === 'string' && keys.includes(normalizeKey(record.projectPath));
}

/** Whether the root of a repository holds this project's local settings. Claude Code uses the root unless the repository is the home directory, the platform is Windows, or the root, its .git or its .claude is owned by another user. */
function rootLocalApplies(root) {
  if (process.platform === 'win32' || root === homedir()) return false;
  const owned = (path) => statSync(path).uid === process.getuid?.();
  try {
    return owned(root) && owned(join(root, '.git')) && (!existsSync(join(root, '.claude')) || owned(join(root, '.claude')));
  } catch {
    // A root whose files cannot be stat'ed is not this user's: the working directory's file is then the only one read.
    return false;
  }
}

/** The files that hold this project's local settings. Claude Code keeps them at the repository root when it started in a subdirectory of one. A file that an earlier version left in the working directory is read too, and the root file wins over it. */
function localSettingsPaths(projectDir, root) {
  const paths = [join(projectDir, '.claude', 'settings.local.json')];
  if (root !== undefined && root !== projectDir && rootLocalApplies(root)) paths.push(join(root, '.claude', 'settings.local.json'));
  return paths;
}

/** The settings files that decide which plugins start and which project servers run, parsed, in the order they override each other: user, project shared, then local. Undefined when one of them cannot be read; its warning names it. */
function readSettings(configDir, projectDir, root, sink) {
  const settings = [];
  for (const path of [join(configDir, 'settings.json'), join(projectDir, '.claude', 'settings.json'), ...localSettingsPaths(projectDir, root)]) {
    let parsed;
    try {
      // A blank settings file holds nothing, the same as a missing one.
      parsed = readJsonFile(path, { blankIsMissing: true });
    } catch (error) {
      sink.unreadable(errorMessage(error));
      return undefined;
    }
    if (isRecord(parsed)) settings.push(parsed);
  }
  return settings;
}

/** The enabledPlugins flags; each settings file overrides the ones before it. */
function enabledFlags(settings) {
  const flags = new Map();
  for (const file of settings) {
    const enabled = isRecord(file.enabledPlugins) ? file.enabledPlugins : {};
    for (const [id, flag] of Object.entries(enabled)) {
      if (typeof flag === 'boolean') flags.set(id, flag);
    }
  }
  return flags;
}

/** The project .mcp.json servers the user rejected: disabledMcpjsonServers in the settings files and in this project's entry of the Claude config. */
function rejectedProjectServers(settings, claudeConfig, keys) {
  const names = [];
  const add = (value) => {
    if (Array.isArray(value)) for (const name of value) if (typeof name === 'string') names.push(name);
  };
  for (const file of settings) add(file.disabledMcpjsonServers);
  add(projectSettingOf(claudeConfig, keys, 'disabledMcpjsonServers'));
  return names;
}

/** Claude Code's name match for a rejected server: a name that starts with plugin: must equal the other one exactly; any other pair is compared once every character outside [a-zA-Z0-9_-] is read as '_'. */
function sameServerName(a, b) {
  if (a.startsWith('plugin:') || b.startsWith('plugin:')) return a === b;
  return serverNameKey(a) === serverNameKey(b);
}

function serverNameKey(name) {
  const key = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  return name.startsWith('claude.ai ') ? key.replace(/_+/g, '_').replace(/^_|_$/g, '') : key;
}

/** A plugin with no enabledPlugins flag starts enabled, unless its manifest sets defaultEnabled to false. The marketplace entry's override is not read. A manifest that cannot be read leaves the plugin off: its state is unknown, so it is skipped with a warning. */
function defaultEnabledOf(id, installPath, sink) {
  try {
    const manifest = readJsonFile(join(installPath, '.claude-plugin', 'plugin.json'));
    return !(isRecord(manifest) && manifest.defaultEnabled === false);
  } catch (error) {
    sink.unreadable(`skipped plugin ${id}: ${errorMessage(error)}`);
    return false;
  }
}

/** A URL in a warning is shown as its scheme and host only: its path, query or userinfo can hold a token. */
function shownOf(item) {
  if (!/^[a-z]+:\/\//i.test(item)) return item;
  try {
    const url = new URL(item);
    return `${url.protocol}//${url.host}`;
  } catch {
    return 'a URL';
  }
}

/** The servers of a plugin: its .mcp.json, then the mcpServers of its manifest, which is a path to a file, an inline map, or an array of both. A later entry overrides an earlier one of the same name. An MCP bundle (.mcpb, .dxt) or a URL is not read; it is skipped with a warning. */
function pluginMcpServers(installPath, sink) {
  const manifest = readJsonFile(join(installPath, '.claude-plugin', 'plugin.json'));
  const declared = isRecord(manifest) ? manifest.mcpServers : undefined;
  let servers = serversInFile(readJsonFile(join(installPath, '.mcp.json')));
  for (const item of Array.isArray(declared) ? declared : [declared]) {
    if (typeof item === 'string') {
      if (item.endsWith('.json') && !/^[a-z]+:\/\//i.test(item)) {
        const parsed = readJsonFile(join(installPath, item));
        if (parsed === undefined) sink.unreadable(`skipped ${item} in ${installPath}: the file does not exist`);
        servers = { ...servers, ...serversInFile(parsed) };
      } else {
        sink.warn(`skipped ${shownOf(item)} in ${installPath}: only .json server files are read`);
      }
    } else if (isRecord(item)) {
      servers = { ...servers, ...item };
    } else if (item !== undefined) {
      sink.warn(`skipped an mcpServers entry in ${installPath}: it is neither a path nor a map`);
    }
  }
  return servers;
}

/** The servers of one plugin. A plugin whose directory is missing or whose files cannot be read is skipped with a warning, so the other plugins and the config still load. */
function pluginMcpServersOrWarn(id, installPath, sink) {
  if (!existsSync(installPath)) {
    sink.unreadable(`skipped plugin ${id}: its directory does not exist`);
    return {};
  }
  try {
    return pluginMcpServers(installPath, sink);
  } catch (error) {
    sink.unreadable(`skipped plugin ${id}: ${errorMessage(error)}`);
    return {};
  }
}

/** The servers of the enabled plugins that apply here, named plugin:<plugin>:<server> as Claude Code names them, so they never share a name with a config entry. */
function pluginServers(configDir, projectDir, keys, settings, sink) {
  const installed = readOptionalJson(join(configDir, 'plugins', 'installed_plugins.json'), sink);
  const plugins = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : {};
  const flags = enabledFlags(settings);
  const normalizedKeys = keys.map(normalizeKey);
  const found = [];
  for (const [id, records] of Object.entries(plugins)) {
    if (!Array.isArray(records)) continue;
    const applying = records.filter((item) => isRecord(item) && typeof item.installPath === 'string' && appliesHere(item, normalizedKeys));
    const record = applying.sort((a, b) => scopeRankOf(a) - scopeRankOf(b))[0];
    if (record === undefined) continue;
    const installPath = record.installPath;
    if (!(flags.get(id) ?? defaultEnabledOf(id, installPath, sink))) continue;
    const pluginName = id.split('@')[0] ?? id;
    const variables = {
      root: installPath,
      data: join(configDir, 'plugins', 'data', id.replace(/[^A-Za-z0-9_-]/g, '-')),
      projectDir,
    };
    for (const [server, entry] of Object.entries(pluginMcpServersOrWarn(id, installPath, sink))) {
      found.push([`plugin:${pluginName}:${server}`, entry, variables]);
    }
  }
  return found;
}

/** Servers by name from the Claude config (user scope, then this project's local scope), the project .mcp.json and the enabled plugins. Local overrides project, and project overrides user, as Claude Code resolves them. configDir is the Claude config directory, claudeConfigPath the Claude config file (.claude.json). */
export function configuredServers({ projectDir, configDir, claudeConfigPath, warn, onUnreadable = () => {} }) {
  // A file or plugin that cannot be read goes to warn and to onUnreadable: the servers it held are missing from the list, which a skip does not cause.
  const sink = {
    warn,
    unreadable(message) {
      warn(message);
      onUnreadable(message);
    },
  };
  const claudeConfig = readJsonFile(claudeConfigPath);
  // Without the repository, the servers the user turned off here are unknown: every server of this project is off, and no plugin starts.
  const scope = projectScopeOf(projectDir, sink);
  const settings = scope === undefined ? undefined : readSettings(configDir, projectDir, scope.root, sink);
  // Without every settings file the enabled flags and the project servers the user rejected are unknown, so nothing that depends on them starts.
  if (scope !== undefined && settings === undefined) {
    sink.warn('no plugin server starts, and no project server runs, until the settings file named above can be read');
  }
  const keys = scope?.keys ?? [];
  const disabled = scope === undefined ? new Set() : disabledServersOf(claudeConfig, keys);
  const rejected = settings === undefined ? undefined : rejectedProjectServers(settings, claudeConfig, keys);
  const servers = new Map();
  const add = (source, found, isDisabled) => {
    for (const [name, entry, pluginVariables] of found) {
      servers.set(name, { name, entry, source, disabled: isDisabled(name), pluginVariables });
    }
  };
  const turnedOff = (name) => scope === undefined || disabled.has(name);
  add('user', Object.entries(mcpServersOf(claudeConfig)), turnedOff);
  add(
    'project',
    Object.entries(mcpServersOf(readOptionalJson(join(projectDir, '.mcp.json'), sink))),
    (name) => turnedOff(name) || rejected === undefined || rejected.some((item) => sameServerName(item, name)),
  );
  add('local', Object.entries(localServersOf(claudeConfig, keys)), turnedOff);
  add(
    'plugin',
    scope === undefined || settings === undefined ? [] : pluginServers(configDir, projectDir, scope.pluginKeys, settings, sink),
    turnedOff,
  );
  return servers;
}
