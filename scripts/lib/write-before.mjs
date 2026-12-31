// The text of a file before a write, read from the tool response of a PostToolUse hook (the Edit and Write tools, which carry
// `originalFile`). A string is the text before the write; an empty string is an empty file. null is a file that did not exist
// (type create). undefined is a response that does not say.
export function textBeforeWrite(toolResponse) {
  if (!toolResponse || typeof toolResponse !== 'object' || Array.isArray(toolResponse)) return undefined;
  if (typeof toolResponse.originalFile === 'string') return toolResponse.originalFile;
  if (toolResponse.type === 'create') return null;
  return undefined;
}
