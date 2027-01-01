// The command that starts on a line of an inbox, shared by the stand-in providers.
// A here-document command runs through its closing OMC_TEXT line; a one-line
// command is the line itself.
export function commandAt(lines, index) {
  const first = lines[index].trim();
  if (!first.endsWith(`<<'OMC_TEXT'`)) return first;
  const end = lines.indexOf('OMC_TEXT', index + 1);
  if (end < 0) throw new Error('inbox_command_unterminated');
  return [first, ...lines.slice(index + 1, end + 1)].join('\n');
}
