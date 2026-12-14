#!/usr/bin/env node
import { realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import { readStdin } from './lib/stdin.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';

// The wiki index text for a session start, or null when there is none.
// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): the wiki index text is cleaned before it is injected. The page
// files named in the index (the model passes them to wiki_read) and the categories in its "## category" headings (the model
// passes them to wiki_list) are identifiers, so they are written exactly, and the text around them is cleaned (see
// cleanTextBlockKeeping). The module is loaded only when the switch is on; with the switch off the text is injected unchanged.
// session-start.mjs calls this in-process; the CLI entry below runs it as a standalone hook.
export async function wikiIndexContext(data, deadlineAt) {
  const { onSessionStart } = await import('../dist/hooks/wiki/session-hooks.js');
  const result = onSessionStart(data, deadlineAt);
  if (!result.additionalContext) return null;

  const sanitize = await loadContextText();
  if (!sanitize) return result.additionalContext;
  // The index writes every category as a line "## category", so those lines name the categories.
  const names = result.additionalContext.split('\n').filter((line) => line.startsWith('## ')).map((line) => line.slice('## '.length));
  try {
    names.push(...(await import('../dist/hooks/wiki/storage.js')).listPages(data.cwd || process.cwd()));
  } catch {
    // The page files are not known: they are cleaned with the rest of the text.
  }
  return sanitize.cleanTextBlockKeeping(result.additionalContext, names);
}

function isCliEntry() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

async function main() {
  const input = await readStdin(1000);
  try {
    const data = JSON.parse(input);
    const additionalContext = await wikiIndexContext(data);
    if (additionalContext) {
      console.log(JSON.stringify({
        continue: true,
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
      }));
    } else {
      console.log(JSON.stringify({ continue: true, suppressOutput: true }));
    }
  } catch (error) {
    console.error('[wiki-session-start] Error:', error.message);
    console.log(JSON.stringify({ continue: true, suppressOutput: true }));
  }
}

if (isCliEntry()) main();
