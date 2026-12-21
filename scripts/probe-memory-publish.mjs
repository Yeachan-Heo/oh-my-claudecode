/* global process, console, fetch, AbortSignal */
/**
 * Owner probe for the memory publish sinks. It reads the same environment as the worker and makes read-only calls to the real
 * services: the Notion database (its property names), the gbrain command (one listing row), and the Obsidian vault (its marker
 * directory). It writes nothing and never prints the token or a page body.
 *
 * Usage, with the variables of docs/MEMORY-PUBLISH.md set:
 *   node scripts/probe-memory-publish.mjs
 */
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const results = [];

function report(name, ok, detail) {
  results.push(ok);
  console.log(`${ok ? 'ok  ' : 'fail'} ${name}: ${detail}`);
}

async function probeNotion() {
  const token = (process.env.OMC_NOTION_TOKEN ?? '').trim();
  const database = (process.env.OMC_NOTION_DATABASE_ID ?? '').replace(/-/g, '').match(/[0-9a-fA-F]{32}/)?.[0];
  if (!process.env.OMC_MEMORY_PUBLISH_NOTION) return report('notion', true, 'switched off');
  if (!/^(ntn_|secret_)/.test(token) || !database) return report('notion', false, 'OMC_NOTION_TOKEN or OMC_NOTION_DATABASE_ID is not set');
  try {
    const response = await fetch(`https://api.notion.com/v1/databases/${database.toLowerCase()}`, {
      headers: { authorization: `Bearer ${token}`, 'notion-version': '2022-06-28' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return report('notion', false, `database answered ${response.status}`);
    const body = await response.json();
    const names = Object.keys(body.properties ?? {});
    const missing = ['Export Key'].filter(name => !names.includes(name));
    report('notion', true, `database reachable; properties: ${names.join(', ')}${missing.length ? ` (missing: ${missing.join(', ')}, added on the first run unless OMC_NOTION_AUTO_CREATE_PROPERTIES=false)` : ''}`);
  } catch (error) {
    report('notion', false, `request failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

function probeGbrain() {
  if (!process.env.OMC_MEMORY_PUBLISH_GBRAIN) return Promise.resolve(report('gbrain', true, 'switched off'));
  const bin = process.env.OMC_GBRAIN_BIN ?? 'gbrain';
  return new Promise(resolve => {
    execFile(bin, ['list', '--json', '--limit', '1'], { timeout: 30_000, windowsHide: true }, (error, stdout) => {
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
      resolve();
    });
  });
}

function probeObsidian() {
  const vault = (process.env.OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT ?? '').trim();
  if (!vault) return report('obsidian', true, 'switched off');
  const marker = join(vault, '.obsidian');
  const isDirectory = existsSync(marker) && statSync(marker).isDirectory();
  report('obsidian', isDirectory, isDirectory ? 'vault has a .obsidian directory' : 'no .obsidian directory in the vault path');
}

await probeNotion();
await probeGbrain();
probeObsidian();
process.exitCode = results.every(Boolean) ? 0 : 1;
