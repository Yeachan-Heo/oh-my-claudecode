/* global process, console, fetch, AbortSignal */
/**
 * Owner probe for the memory publish sinks. It reads the same environment as the worker and makes read-only calls to the real
 * services: the Notion database (its property names), the gbrain command (one listing row), and the Obsidian vault (its marker
 * directory). It writes nothing and never prints the token or a page body.
 *
 * A switch is on only at exactly `1` (the Obsidian switch is a non-empty vault path), as in the worker. Publishing needs the main switch
 * `OMC_MEMORY_PUBLISH=1`; without it the probe reports `fail publish`. Under security.disableExternalLLM the gbrain check is skipped and its
 * line says why, as the worker starts no gbrain command then.
 *
 * Usage, with the variables of docs/MEMORY-PUBLISH.md set:
 *   node scripts/probe-memory-publish.mjs
 */
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { externalLlmDisabled } from './lib/external-llm.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { commandInvocation, findWindowsCommand } from './lib/windows-shim.mjs';

hardenWindowsExeSearch();

/**
 * The 32-character id of a Notion database, read as normalizeNotionDatabaseId reads it (src/features/memory-publish/notion.ts): the id ends
 * the last path segment, so a title may come before it. Null when there is none.
 */
export function notionDatabaseId(value) {
  const last = value.trim().split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop() ?? '';
  const match = last.replace(/-/g, '').match(/[0-9a-fA-F]{32}$/);
  return match ? match[0].toLowerCase() : null;
}

/** The worker's test for a switch that is on. */
const isOn = value => value === '1';

async function probeNotion(env, fetchImpl, report) {
  const token = (env.OMC_NOTION_TOKEN ?? '').trim();
  const database = notionDatabaseId(env.OMC_NOTION_DATABASE_ID ?? '');
  if (!isOn(env.OMC_MEMORY_PUBLISH_NOTION)) return report('notion', true, 'switched off');
  if (!/^(ntn_|secret_)/.test(token) || !database) return report('notion', false, 'OMC_NOTION_TOKEN or OMC_NOTION_DATABASE_ID is not set');
  const autoCreate = (env.OMC_NOTION_AUTO_CREATE_PROPERTIES ?? '').trim().toLowerCase() !== 'false';
  try {
    const response = await fetchImpl(`https://api.notion.com/v1/databases/${database.toLowerCase()}`, {
      headers: { authorization: `Bearer ${token}`, 'notion-version': '2022-06-28' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return report('notion', false, `database answered ${response.status}`);
    const body = await response.json();
    const names = Object.keys(body.properties ?? {});
    if (names.includes('Export Key')) {
      return report('notion', true, `database reachable; properties: ${names.join(', ')}`);
    }
    if (!autoCreate) {
      return report('notion', false, 'database has no Export Key property and OMC_NOTION_AUTO_CREATE_PROPERTIES=false: every write would stop the sink');
    }
    report('notion', true, `database reachable; properties: ${names.join(', ')} (Export Key is missing and is added on the first run)`);
  } catch (error) {
    report('notion', false, `request failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

// The program and arguments the worker starts gbrain with (gbrain.ts launchOf): on Windows a bare name is looked up on PATH only.
function gbrainLaunchOf(bin, args) {
  if (process.platform !== 'win32') return { file: bin, args, windowsVerbatimArguments: false };
  if (/[\\/]/.test(bin)) {
    // Only an absolute path is started, as the worker accepts it: a relative one would read a file of the working directory.
    if (!isAbsolute(bin)) throw new Error(`${bin} is not an absolute path`);
    return commandInvocation(bin, args);
  }
  const file = findWindowsCommand(bin.replace(/\.(?:com|exe|bat|cmd)$/i, ''));
  if (file === null) throw Object.assign(new Error(`${bin} is not on PATH`), { code: 'ENOENT' });
  return commandInvocation(file, args);
}

function probeGbrain(env, report) {
  if (!isOn(env.OMC_MEMORY_PUBLISH_GBRAIN)) return Promise.resolve(report('gbrain', true, 'switched off'));
  if (externalLlmDisabled(process.cwd(), env)) {
    return Promise.resolve(report('gbrain', true, 'skipped: security.disableExternalLLM is set, so no gbrain command is started'));
  }
  const bin = env.OMC_GBRAIN_BIN ?? 'gbrain';
  return new Promise(resolvePromise => {
    let start;
    try {
      start = gbrainLaunchOf(bin, ['list', '--json', '--limit', '1']);
    } catch (error) {
      report('gbrain', false, `${bin} list failed: ${error.code ?? error.message}`);
      resolvePromise();
      return;
    }
    execFile(start.file, start.args, { timeout: 30_000, windowsHide: true, windowsVerbatimArguments: start.windowsVerbatimArguments }, (error, stdout) => {
      if (error) {
        report('gbrain', false, `${bin} list failed: ${error.code ?? error.message}`);
      } else {
        let rows = -1;
        try {
          rows = JSON.parse(stdout).length;
        } catch {
          rows = -1;
        }
        report('gbrain', rows >= 0, rows >= 0 ? `${bin} list answered with ${rows} row(s)` : `${bin} list did not print JSON`);
      }
      resolvePromise();
    });
  });
}

function probeObsidian(env, report) {
  const vault = (env.OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT ?? '').trim();
  if (!vault) return report('obsidian', true, 'switched off');
  const marker = join(vault, '.obsidian');
  const isDirectory = existsSync(marker) && statSync(marker).isDirectory();
  report('obsidian', isDirectory, isDirectory ? 'vault has a .obsidian directory' : 'no .obsidian directory in the vault path');
}

/**
 * Runs every check and returns true when all pass. `log` receives one line per check; the probe prints nothing else.
 * `fetchImpl` is the HTTP client of the Notion check (the global fetch by default).
 */
export async function runProbes({ env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const results = [];
  const report = (name, ok, detail) => {
    results.push(ok);
    log(`${ok ? 'ok  ' : 'fail'} ${name}: ${detail}`);
  };
  if (isOn(env.OMC_MEMORY_PUBLISH)) {
    report('publish', true, 'OMC_MEMORY_PUBLISH=1: entries are queued for the sinks that are switched on');
  } else {
    report('publish', false, 'OMC_MEMORY_PUBLISH is not 1: nothing is queued, so no sink receives anything');
  }
  await probeNotion(env, fetchImpl, report);
  await probeGbrain(env, report);
  probeObsidian(env, report);
  return results.every(Boolean);
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) process.exitCode = (await runProbes()) ? 0 : 1;
