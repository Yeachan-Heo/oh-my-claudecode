// Team API commands read from an inbox, shared by the stand-in providers.
// A here-document command runs through its closing OMC_TEXT line; a one-line
// command is the line itself.
function commandAt(lines, index) {
  const first = lines[index].trim();
  if (!first.endsWith(`<<'OMC_TEXT'`)) return first;
  const end = lines.indexOf('OMC_TEXT', index + 1);
  if (end < 0) throw new Error('inbox_command_unterminated');
  return [first, ...lines.slice(index + 1, end + 1)].join('\n');
}

// Every team API command of an inbox, each read whole. The body of a
// here-document is data, so the lines inside it are skipped.
export function inboxCommands(lines) {
  const commands = [];
  for (let index = 0; index < lines.length; index++) {
    if (!/\bteam api \S/.test(lines[index])) continue;
    const command = commandAt(lines, index);
    commands.push(command);
    index += command.split('\n').length - 1;
  }
  return commands;
}
