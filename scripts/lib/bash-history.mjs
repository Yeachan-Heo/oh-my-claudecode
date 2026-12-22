/**
 * Bash calls of the session transcripts, read for `omc compress stats --discover`. A call is a `tool_use` entry of the Bash
 * tool; its result is the `tool_result` entry with the same tool_use_id. `resultBytes` is null when the result is not in the
 * transcript.
 *
 * Probe: `node scripts/lib/bash-history.mjs --list <transcript.jsonl>...` prints the calls and whether every call paired with
 * its result. The discover mode relies on the pairing; without it the command counts the savings log instead.
 */

import { Buffer } from 'node:buffer';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { getClaudeConfigDir } from './config-dir.mjs';
import { encodeProjectPath } from './encode-project-path.mjs';
import { forEachTranscriptEntry } from './transcript-reader.mjs';

/** The directory where Claude Code keeps the transcripts of a project: `<config dir>/projects/<encoded project path>`. */
export function claudeProjectDir(cwd, configDir = getClaudeConfigDir()) {
  return join(configDir, 'projects', encodeProjectPath(cwd));
}

/**
 * The transcript files of a project directory, sorted: `<session>.jsonl` and the subagent transcripts
 * `<session>/subagents/agent-*.jsonl`. A missing directory has none.
 */
export function transcriptFilesOf(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const name of readdirSync(dir)) {
    if (name.endsWith('.jsonl')) {
      files.push(join(dir, name));
      continue;
    }
    const subagents = join(dir, name, 'subagents');
    if (!existsSync(subagents)) continue;
    for (const agent of readdirSync(subagents)) {
      if (agent.startsWith('agent-') && agent.endsWith('.jsonl')) files.push(join(subagents, agent));
    }
  }
  return files.sort();
}

/**
 * The Bash calls of the transcript files, in file order: `[{ts, session, command, resultBytes}]`. A file is streamed entry by
 * entry: only the calls and the byte counts of the results are kept, not the text of the results.
 */
export async function listBashCalls(transcriptPaths) {
  const calls = [];
  for (const file of transcriptPaths) {
    const resultBytes = new Map();
    const bashCalls = [];
    await forEachTranscriptEntry(file, (entry) => {
      if (entry.kind === 'tool_result' && entry.toolUseId !== null) {
        resultBytes.set(entry.toolUseId, Buffer.byteLength(entry.text, 'utf8'));
      } else if (entry.kind === 'tool_use' && entry.tool === 'Bash' && entry.command !== null) {
        bashCalls.push({ ts: entry.ts, command: entry.command, toolUseId: entry.toolUseId });
      }
    });
    const session = basename(file, '.jsonl');
    for (const call of bashCalls) {
      calls.push({
        ts: call.ts,
        session,
        command: call.command,
        resultBytes: resultBytes.get(call.toolUseId) ?? null,
      });
    }
  }
  return calls;
}

/**
 * The calls that no rule or filter cuts (`isCut(command)` is false) and whose result is at least `minBytes`, grouped by the first
 * two words of the command, largest first. Returns at most `limit` groups: `[{command, calls, bytes}]`.
 */
export function groupUncutCalls(calls, isCut, { minBytes = 1024, limit = 20 } = {}) {
  const groups = new Map();
  for (const call of calls) {
    if (call.resultBytes === null || call.resultBytes < minBytes || isCut(call.command)) continue;
    const key = call.command.trim().split(/\s+/).slice(0, 2).join(' ');
    const group = groups.get(key) ?? { command: key, calls: 0, bytes: 0 };
    group.calls += 1;
    group.bytes += call.resultBytes;
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort((a, b) => b.bytes - a.bytes || (a.command < b.command ? -1 : a.command > b.command ? 1 : 0))
    .slice(0, limit);
}

async function probe(args) {
  if (args[0] !== '--list' || args.length < 2) {
    console.error('usage: node scripts/lib/bash-history.mjs --list <transcript.jsonl>...');
    process.exit(2);
  }
  const calls = await listBashCalls(args.slice(1));
  const paired = calls.every((call) => call.resultBytes !== null);
  console.log(JSON.stringify({ paired, calls }, null, 2));
}

// bridge/cli.cjs bundles this module as CommonJS, where a top-level await does not build and import.meta.url is the URL of the
// bundle itself, so the probe also checks the file name it was started as.
if (process.argv[1] && basename(process.argv[1]) === 'bash-history.mjs' && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void probe(process.argv.slice(2));
}
