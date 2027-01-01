// Free-text form of `omc team api`: the text reaches the command through a quoted here-document, so the shell never expands it.
const MARKER = 'OMC_TEXT';
const HEREDOC = `<<'${MARKER}'`;

/** `prefix team api <operation> --input '<json>' --text-stdin <field>`, with ` --json` for JSON output, then the text as a here-document. */
export function renderTeamApiText({ prefix, operation, input, field, text, jsonOutput = false }) {
  if (text.split('\n').includes(MARKER)) throw new Error(`text must not contain a line equal to ${MARKER}`);
  // A NUL byte ends the script the shell reads, so the here-document would close early: no text with NUL is rendered.
  if (text.includes('\0')) throw new Error('text must not contain a NUL byte');
  // The JSON sits inside single quotes, so its apostrophes become the equivalent JSON escape.
  const json = JSON.stringify(input).replace(/'/g, '\\u0027');
  return `${prefix} team api ${operation} --input '${json}' --text-stdin ${field}${jsonOutput ? ' --json' : ''} ${HEREDOC}\n${text}\n${MARKER}`;
}

/** `prefix team api <operation> --input - --json`, with the whole JSON object as the here-document. */
export function renderTeamApiJsonStdin({ prefix, operation, json }) {
  return `${prefix} team api ${operation} --input - --json ${HEREDOC}\n${JSON.stringify(json)}\n${MARKER}`;
}

// The only prefixes OMC renders for a team API command: `omc`, or the plugin bridge when omc is not on PATH
// (formatOmcCliInvocation in src/utils/omc-cli-rendering.ts, omcPrefix in scripts/lib/team-mail.mjs).
const TEXT_FORM = /^(omc|node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs) team api ([a-z-]+) --input '([^']*)' --text-stdin ([a-z_]+)( --json)? <<'OMC_TEXT'$/;
const JSON_FORM = /^(omc|node "\$CLAUDE_PLUGIN_ROOT"\/bridge\/cli\.cjs) team api ([a-z-]+) --input - --json <<'OMC_TEXT'$/;

// Only a JSON object is a valid `omc team api` input, so a form that carries anything else is not a text form.
function objectOf(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
}

/**
 * The command line of a text-form command, without its here-document. Any other command comes back unchanged.
 * A command counts as a text form only when re-rendering its parts gives back the same text.
 */
export function teamApiCommandHead(command) {
  // Bash drops NUL bytes when it reads the script, so a command with NUL is never a text form: it comes back unchanged.
  if (command.includes('\0')) return command;
  const lines = command.split('\n');
  if (lines.length < 2 || lines.at(-1) !== MARKER) return command;
  const first = lines[0];
  const textMatch = TEXT_FORM.exec(first);
  const jsonMatch = textMatch ? null : JSON_FORM.exec(first);
  if (!textMatch && !jsonMatch) return command;
  const body = lines.slice(1, -1).join('\n');
  let rendered;
  try {
    if (textMatch) {
      const input = objectOf(JSON.parse(textMatch[3]));
      if (!input) return command;
      rendered = renderTeamApiText({ prefix: textMatch[1], operation: textMatch[2], input, field: textMatch[4], text: body, jsonOutput: textMatch[5] !== undefined });
    } else {
      const json = objectOf(JSON.parse(body));
      if (!json) return command;
      rendered = renderTeamApiJsonStdin({ prefix: jsonMatch[1], operation: jsonMatch[2], json });
    }
  } catch {
    return command;
  }
  return rendered === command ? first.slice(0, -` ${HEREDOC}`.length) : command;
}
