/**
 * gh's hosts.yml reader: gh's default host and the canonical names of the hosts configured in hosts.yml.
 */

import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';

function ghConfigDir(cwd: string): string {
  if (process.env.GH_CONFIG_DIR) return resolve(cwd, process.env.GH_CONFIG_DIR);
  if (process.env.XDG_CONFIG_HOME) return join(resolve(cwd, process.env.XDG_CONFIG_HOME), 'gh');
  const appData = process.env.AppData ?? process.env.APPDATA;
  if (process.platform === 'win32' && appData) return join(resolve(cwd, appData), 'GitHub CLI');
  return join(homedir(), '.config', 'gh');
}

function readHostsFile(cwd: string, strict = false): string | undefined {
  try {
    return readFileSync(join(ghConfigDir(cwd), 'hosts.yml'), 'utf8');
  } catch (error) {
    // A missing file is an empty configuration; other read errors surface only to a caller that asked for strictness.
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

/**
 * gh's canonical host: subdomains of github.com and github.localhost use the base host, and a ghe.com tenant keeps
 * its first tenant label (the last three labels). Ports, trailing dots and other hosts are left as they are.
 */
export function normalizeGhHost(host: string): string {
  const lower = host.toLowerCase();
  if (lower === 'github.com' || lower.endsWith('.github.com')) return 'github.com';
  if (lower === 'github.localhost' || lower.endsWith('.github.localhost')) return 'github.localhost';
  if (lower.endsWith('.ghe.com')) {
    const labels = lower.split('.');
    return labels.slice(-3).join('.');
  }
  return lower;
}

/** The host key of a top-level YAML mapping line, with comments and quoted keys handled. */
function yamlTopLevelKey(line: string): string | undefined {
  if (!line || /^\s/.test(line) || line.startsWith('#') || line === '---' || line === '...') return undefined;
  let key = '';
  let index = 0;
  const quote = line[0];
  if (quote === '"') {
    index = 1;
    let closed = false;
    while (index < line.length) {
      if (line[index] === '\\') {
        index += 2;
        continue;
      }
      if (line[index] === '"') {
        closed = true;
        break;
      }
      index += 1;
    }
    if (!closed) return undefined;
    const raw = line.slice(0, index + 1);
    try {
      const decoded: unknown = JSON.parse(raw);
      if (typeof decoded !== 'string') return undefined;
      key = decoded;
    } catch {
      // YAML-only escape in a double-quoted key: treat as unsupported and disable reuse
      return undefined;
    }
    index += 1;
    while (line[index] === ' ' || line[index] === '\t') index += 1;
    if (line[index] !== ':') return undefined;
    index += 1;
  } else if (quote === "'") {
    index = 1;
    let closed = false;
    while (index < line.length) {
      const ch = line[index];
      if (ch === "'") {
        if (line[index + 1] === "'") {
          key += "'";
          index += 2;
          continue;
        }
        index += 1;
        closed = true;
        break;
      }
      key += ch;
      index += 1;
    }
    if (!closed) return undefined;
    while (line[index] === ' ' || line[index] === '\t') index += 1;
    if (line[index] !== ':') return undefined;
    index += 1;
  } else {
    const separator = line.search(/:(?:[ \t]|$)/);
    if (separator <= 0) return undefined;
    key = line.slice(0, separator).trimEnd();
    index = separator + 1;
  }
  if (!key || key.startsWith('#') || !/^[\w.-]+(?::\d+)?$/.test(key)) return undefined;
  return key;
}

function jsonTopLevelKeys(text: string): string[] | undefined {
  let index = 0;
  const skipSpace = (): void => {
    while (/\s/.test(text[index] ?? '')) index += 1;
  };
  const scanString = (): string | undefined => {
    const start = index;
    if (text[index] !== '"') return undefined;
    index += 1;
    while (index < text.length) {
      if (text[index] === '\\') {
        index += 2;
        continue;
      }
      if (text[index] === '"') {
        index += 1;
        try {
          const value: unknown = JSON.parse(text.slice(start, index));
          return typeof value === 'string' ? value : undefined;
        } catch {
          return undefined;
        }
      }
      index += 1;
    }
    return undefined;
  };
  skipSpace();
  if (text[index] !== '{') return undefined;
  index += 1;
  const keys: string[] = [];
  skipSpace();
  if (text[index] === '}') return keys;
  for (;;) {
    skipSpace();
    const key = scanString();
    if (key === undefined) return undefined;
    keys.push(key);
    skipSpace();
    if (text[index] !== ':') return undefined;
    index += 1;
    let depth = 0;
    for (;;) {
      skipSpace();
      const ch = text[index];
      if (ch === undefined) return undefined;
      if (ch === '"') {
        if (scanString() === undefined) return undefined;
        continue;
      }
      if (ch === '{' || ch === '[') {
        depth += 1;
        index += 1;
        continue;
      }
      if (ch === '}' || ch === ']') {
        if (depth === 0) {
          if (ch === '}') return keys;
          return undefined;
        }
        depth -= 1;
        index += 1;
        continue;
      }
      if (ch === ',' && depth === 0) {
        index += 1;
        break;
      }
      index += 1;
    }
  }
}

/**
 * The top-level host names of a gh hosts.yml document. A compact JSON root mapping is supported; any other
 * unsupported YAML form returns undefined so that credential reuse is disabled rather than guessed.
 */
function configuredHosts(hosts: string): string[] | undefined {
  const text = hosts.replace(/^\uFEFF/, '');
  const trimmed = text.trim();
  if (!trimmed) return [];
  let flowText = trimmed;
  while (/^---(\s|$)/.test(flowText)) flowText = flowText.slice(3).trimStart();
  if (flowText.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(flowText);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const keys = jsonTopLevelKeys(flowText);
        if (keys === undefined || new Set(keys).size !== keys.length) return undefined;
        return keys.map(normalizeGhHost);
      }
    } catch {
      // unsupported flow-style YAML: fall through to disable reuse
    }
    return undefined;
  }
  if (flowText.startsWith('[')) return undefined;
  const lines = text.split(/\r?\n/);
  const entries: Array<{ indent: number; text: string }> = [];
  let hasContent = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmedStart = line.trimStart();
    if (!trimmedStart || trimmedStart.startsWith('#')) continue;
    const marker = /^(---|\.\.\.)(?=\s|$)/.exec(trimmedStart);
    if (marker) {
      const rest = trimmedStart.slice(3).trim();
      if (rest && !rest.startsWith('#')) return undefined;
      if (hasContent) {
        if (marker[1] === '---') return undefined;
        const hasMore = lines.slice(index + 1).some((next) => {
          const trimmedNext = next.trimStart();
          return trimmedNext && !trimmedNext.startsWith('#');
        });
        if (hasMore) return undefined;
      }
      continue;
    }
    hasContent = true;
    entries.push({ indent: line.length - trimmedStart.length, text: trimmedStart });
  }
  if (entries.length === 0) return [];
  const rootIndent = Math.min(...entries.map((entry) => entry.indent));
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.indent > rootIndent) continue;
    const key = yamlTopLevelKey(entry.text);
    if (key === undefined) return undefined;
    names.push(normalizeGhHost(key));
  }
  return names;
}

/** GH_HOST as a host: surrounding white space is not part of it, and a value that is blank after trimming is unset. */
function envGhHost(): string | undefined {
  const host = process.env.GH_HOST?.trim();
  return host ? normalizeGhHost(host) : undefined;
}

/** gh's default host: GH_HOST, else the only configured host in hosts.yml, else github.com. */
function defaultGhHost(hosts: string[]): string {
  const fromEnv = envGhHost();
  if (fromEnv !== undefined) return fromEnv;
  return hosts.length === 1 ? hosts[0] : 'github.com';
}

/**
 * gh's default host from GH_HOST and hosts.yml under cwd. Undefined when hosts.yml has a form this reader does not
 * support, so the caller refuses to guess a host. With strictRead, a hosts.yml that exists but cannot be read throws
 * instead of counting as absent.
 */
export function resolveDefaultGhHost(cwd = process.cwd(), strictRead = false): string | undefined {
  const fromEnv = envGhHost();
  if (fromEnv !== undefined) return fromEnv;
  const hostsFile = readHostsFile(cwd, strictRead);
  const configured = hostsFile === undefined ? [] : configuredHosts(hostsFile);
  return configured === undefined ? undefined : defaultGhHost(configured);
}
