/** An MCP server entry as the Claude config, a plugin file or a project .mcp.json writes it. */
export interface ServerEntry {
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** The variables Claude Code gives a stdio server of a plugin, and substitutes in its entry. */
export interface PluginVariables {
  /** CLAUDE_PLUGIN_ROOT: the install path of the plugin. */
  root: string;
  /** CLAUDE_PLUGIN_DATA: <Claude config directory>/plugins/data/<id>, where <id> has every character outside [A-Za-z0-9_-] replaced by '-'. */
  data: string;
  /** CLAUDE_PROJECT_DIR: the working directory. */
  projectDir: string;
}

export interface ConfiguredServer {
  name: string;
  entry: ServerEntry;
  source: 'user' | 'project' | 'local' | 'plugin';
  /** Turned off for this project: listed in disabledMcpServers, rejected in disabledMcpjsonServers, a project server while a settings file cannot be read, or any server while the repository cannot be read. */
  disabled: boolean;
  /** Set for a plugin's server only. */
  pluginVariables?: PluginVariables;
}

export interface ConfiguredServersOptions {
  /** The working directory the project servers are read for. */
  projectDir: string;
  /** The Claude config directory: holds settings.json, plugins/installed_plugins.json and the plugin data. */
  configDir: string;
  /** The Claude config file (.claude.json) that holds the user and local scope servers. */
  claudeConfigPath: string;
  /** Prints a warning; it names the file or plugin that was skipped, never the content. */
  warn: (message: string) => void;
  /** Called with the same message as warn when a file or plugin cannot be read. Its servers are then missing from the list, unlike a skipped one. Optional: a caller that does not compare lists needs none. */
  onUnreadable?: (message: string) => void;
}

export function isRecord(value: unknown): value is Record<string, unknown>;

/** Servers by name from the Claude config (user scope, then this project's local scope), the project .mcp.json and the enabled plugins. Local overrides project, and project overrides user, as Claude Code resolves them. */
export function configuredServers(options: ConfiguredServersOptions): Map<string, ConfiguredServer>;
