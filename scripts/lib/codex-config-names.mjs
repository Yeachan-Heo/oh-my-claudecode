// Parsers for the TOML subset of the Codex MCP config: table headers, keys and string values.
// The restricted surface of read-only turns (scripts/lib/restricted-surface.mjs) and the Codex MCP registry
// sync (src/installer/mcp-registry.ts) read the server names with the same code.

export const CODEX_MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export function unescapeTomlString(value) {
  // Handle escape sequences in a single pass to avoid round-trip bugs:
  // - \uXXXX and \UXXXXXXXX (Unicode escapes)
  // - \" (quote), \\ (backslash), \n (newline), \r (carriage return), \t (tab), \b (backspace), \f (form feed)
  // Single pass prevents issues like C:\\users\\u0041dir being incorrectly decoded.
  return value.replace(/\\(U[0-9a-fA-F]{8}|u[0-9a-fA-F]{4}|["\\nrtbf])/g, (_, escaped) => {
    if (escaped[0] === 'U') {
      const codePoint = parseInt(escaped.slice(1), 16);
      return codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint)
        : `\\${escaped}`;
    }
    if (escaped[0] === 'u') {
      // \uXXXX: decode unicode escape
      return String.fromCharCode(parseInt(escaped.slice(1), 16));
    }
    // Single-character escapes
    switch (escaped) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case '"':
        return '"';
      case '\\':
        return '\\';
      default:
        return escaped;
    }
  });
}

export function isValidTomlLiteralContent(content, allowNewlines = false) {
  // TOML literal strings permit only tab (U+0009) among control characters.
  // Multiline strings additionally permit line feed (U+000A).
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (
      code <= 0x08
      || (code >= 0x0A && code <= 0x1F && !(allowNewlines && code === 0x0A))
      || code === 0x7F
    ) {
      return false;
    }
  }
  return true;
}

function foldTomlMultilineBasicString(value) {
  let result = '';
  for (let index = 0; index < value.length;) {
    if (value[index] !== '\\') {
      result += value[index++];
      continue;
    }

    let backslashEnd = index;
    while (value[backslashEnd] === '\\') backslashEnd++;
    let whitespaceEnd = backslashEnd;
    while (value[whitespaceEnd] === ' ' || value[whitespaceEnd] === '\t') whitespaceEnd++;

    const backslashCount = backslashEnd - index;
    if (backslashCount % 2 === 1 && value[whitespaceEnd] === '\n') {
      result += '\\'.repeat(backslashCount - 1);
      index = whitespaceEnd + 1;
      while (value[index] === ' ' || value[index] === '\t' || value[index] === '\n') index++;
      continue;
    }

    result += '\\'.repeat(backslashCount) + value.slice(backslashEnd, whitespaceEnd);
    index = whitespaceEnd;
  }
  return result;
}

export function parseTomlQuotedString(value) {
  const trimmed = value.trim();

  const multilineBasicMatch = trimmed.match(/^"""([\s\S]*?)"""\s*(?:#.*)?$/);
  if (multilineBasicMatch) {
    return unescapeTomlString(foldTomlMultilineBasicString(multilineBasicMatch[1].replace(/^\r?\n/, '')));
  }

  const multilineLiteralMatch = trimmed.match(/^'''([\s\S]*?)'''\s*(?:#.*)?$/);
  if (multilineLiteralMatch) {
    const content = multilineLiteralMatch[1].replace(/^\r?\n/, '');
    return isValidTomlLiteralContent(content, true) ? content : undefined;
  }

  const basicMatch = trimmed.match(/^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/);
  if (basicMatch) {
    return unescapeTomlString(basicMatch[1]);
  }

  // TOML literal string ('...'): single-line, no escape processing.
  // Reject raw CR/LF and multi-line; preserve every interior character verbatim.
  if (trimmed.startsWith("'") && !trimmed.includes('\n') && !trimmed.includes('\r')) {
    const literalMatch = trimmed.match(/^'([^']*)'\s*(?:#.*)?$/);
    if (literalMatch && isValidTomlLiteralContent(literalMatch[1])) {
      return literalMatch[1];
    }
  }

  return undefined;
}

export function parseTomlKey(value) {
  const trimmed = value.trim();
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }

  const parsed = parseTomlQuotedString(trimmed);
  return parsed && parsed.trim().length > 0 ? parsed : undefined;
}

function parseTomlDottedKey(value) {
  const keys = [];
  let index = 0;

  const skipWhitespace = () => {
    while (value[index] === ' ' || value[index] === '\t') {
      index++;
    }
  };

  skipWhitespace();
  while (index < value.length) {
    const start = index;
    const quote = value[index];

    if (quote === '"') {
      index++;
      let closed = false;
      while (index < value.length) {
        if (value[index] === '\\') {
          index += 2;
        } else if (value[index++] === '"') {
          closed = true;
          break;
        }
      }
      if (!closed) {
        return undefined;
      }
    } else if (quote === "'") {
      index++;
      while (index < value.length && value[index] !== "'") {
        index++;
      }
      if (index >= value.length) {
        return undefined;
      }
      index++;
    } else {
      while (index < value.length && value[index] !== '.' && value[index] !== ' ' && value[index] !== '\t') {
        index++;
      }
    }

    const key = parseTomlKey(value.slice(start, index));
    if (!key) {
      return undefined;
    }
    keys.push(key);

    skipWhitespace();
    if (index === value.length) {
      return keys;
    }
    if (value[index] !== '.') {
      return undefined;
    }
    index++;
    skipWhitespace();
    if (index === value.length) {
      return undefined;
    }
  }

  return undefined;
}

export function parseTomlTableHeader(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) {
    return undefined;
  }

  let quote;
  let escaped = false;
  let closingBracket = -1;
  for (let index = 1; index < trimmed.length; index++) {
    const character = trimmed[index];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (character === "'") {
        quote = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ']') {
      closingBracket = index;
      break;
    }
  }

  if (closingBracket < 0 || (trimmed.slice(closingBracket + 1).trim() && !trimmed.slice(closingBracket + 1).trimStart().startsWith('#'))) {
    return undefined;
  }

  return parseTomlDottedKey(trimmed.slice(1, closingBracket));
}

// The delimiter of a multiline string that the line leaves open (`key = """`, `[ '''` or `, """`), or undefined.
// Only a delimiter in value position (after `=`, `[` or `,`) opens a string. The scan skips single-line strings and
// stops at a comment, so a delimiter inside either one does not open a string.
function openMultilineDelimiter(line) {
  let quote;
  let previous = '';
  for (let index = 0; index < line.length;) {
    const character = line[index];
    if (quote !== undefined) {
      if (quote === '"' && character === '\\') {
        index += 2;
        continue;
      }
      if (character === quote) {
        quote = undefined;
        previous = character;
      }
      index++;
      continue;
    }
    if (character === '#') {
      return undefined;
    }
    const delimiter = line.slice(index, index + 3);
    if ((delimiter === '"""' || delimiter === "'''") && ['=', '[', ','].includes(previous)) {
      const close = line.indexOf(delimiter, index + 3);
      if (close < 0) {
        return delimiter;
      }
      index = close + 3;
      previous = delimiter[2];
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character !== ' ' && character !== '\t') {
      previous = character;
    }
    index++;
  }
  return undefined;
}

/**
 * Server names of the `[mcp_servers.<name>]` tables, plus a note for each table that names no server this module can
 * switch off (a name outside the simple form), each `mcp_servers` header it cannot parse, and each other form of
 * `mcp_servers` (a bare table, an inline table, a dotted key, a profile table) that the restriction does not switch
 * off. The notes never carry the text of a header: they name the line number. The body of a multiline string is data,
 * not a table or a key, so a header-like line inside it is skipped.
 */
export function scanCodexMcpServers(content) {
  const names = new Set();
  const skipped = [];
  let multilineDelimiter;

  content.split(/\r?\n/).forEach((rawLine, index) => {
    if (multilineDelimiter !== undefined) {
      if (rawLine.includes(multilineDelimiter)) {
        multilineDelimiter = undefined;
      }
      return;
    }
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      return;
    }

    const tableKeys = parseTomlTableHeader(line);
    if (tableKeys === undefined) {
      if (/^\[\s*mcp_servers\s*[.\]]/.test(line)) {
        skipped.push(`line ${index + 1} is an mcp_servers header that cannot be parsed`);
      } else if (/^mcp_servers\s*[.=]/.test(line)) {
        skipped.push(`line ${index + 1} sets mcp_servers in a form that is not switched off`);
      }
      multilineDelimiter = openMultilineDelimiter(line);
      return;
    }
    if (tableKeys[0] === 'mcp_servers' && tableKeys.length >= 2) {
      const name = tableKeys[1];
      if (CODEX_MCP_SERVER_NAME_PATTERN.test(name)) {
        names.add(name);
      } else {
        skipped.push(`server "${name}" is not switched off (name outside letters, digits, _ and -)`);
      }
    } else if (tableKeys.includes('mcp_servers')) {
      skipped.push(`line ${index + 1} sets mcp_servers in a form that is not switched off`);
    }
  });

  return { names, skipped };
}

export function parseCodexMcpServerNames(content) {
  return scanCodexMcpServers(content).names;
}

