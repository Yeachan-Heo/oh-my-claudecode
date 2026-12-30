
const importMetaUrl = require("url").pathToFileURL(__filename);

// Resolve global npm modules for native package imports
try {
  var _cp = require('child_process');
  var _Module = require('module');
  var _globalRoot = _cp.execSync('npm root -g', { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
  if (_globalRoot) {
    var _sep = process.platform === 'win32' ? ';' : ':';
    process.env.NODE_PATH = _globalRoot + (process.env.NODE_PATH ? _sep + process.env.NODE_PATH : '');
    _Module._initPaths();
  }
} catch (_e) { /* npm not available - native modules will gracefully degrade */ }

"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// scripts/lib/global-node-modules.mjs
var init_global_node_modules = __esm({
  "scripts/lib/global-node-modules.mjs"() {
    "use strict";
  }
});

// scripts/lib/jev-mask.mjs
function maskSecrets(text2, { keepGitHashes = false, extraParts = null } = {}) {
  const rules = [
    // [pattern, what of a match stays (a length, or a function of the match; by default its first group), what replaces the rest].
    // URL credentials (a function rule: urlPasswordParts reads the password in one scan), headers, flags and the word rules that need a marker:
    [urlPasswordParts],
    [/((?:authorization|proxy-authorization)(?:["'][ \t]*:[ \t]*["']?|\s*:\s*(?:["']\s*(?=(?:bearer|basic|token)\s+))?)(?:(?:bearer|basic|token)\s*)?)[^\s"']+/gi],
    // Any other scheme (Bot, Digest, ...) goes with its credential: the scheme word is not kept. A credential that starts with `name=`
    // (Digest: `username="u", response="..."`) is masked to the end of the line, quotes included; any other is one raw value after the scheme.
    [/((?:authorization|proxy-authorization)(?:["'][ \t]*:[ \t]*["']?|\s*:\s*(?:["']\s*(?=[A-Za-z][A-Za-z0-9._-]*[ \t]+))?))(?!(?:bearer|basic|token)[ \t])(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+[A-Za-z][A-Za-z0-9_-]*=[^\r\n]*|[A-Za-z][A-Za-z0-9._-]*[ \t]+[^\s"']+)/gi],
    [/((?:set-)?cookie(?:["'][ \t]*:[ \t]*["']?|\s*:\s*))[^\r\n"']+/gi],
    [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi],
    [/((?:^|\s)(?:-u|--user)(?:\s+|=)["']?[^\s:"']+:)[^\s"']+/g],
    [/((?:^|\s)--(?:password|passwd|pass|token|secret|api-key|apikey|access-token|auth-token|client-secret)(?:\s+|=)["']?)[^\s"']+/gi],
    // At each step ` -p` and a value is tried before the segment end (\n | ; &); a word without a value keeps its segment
    // unchanged, as a later mysql word of the same segment cannot find a value the earlier one missed.
    [/(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n|;&]*?)(?:(\s-p)[^\s"']+|(?=[\n|;&]|$))/g, (m) => m[1].length + (m[2]?.length ?? Infinity)],
    [/(\bsshpass\s+-p\s*["']?)[^\s"']+/g],
    // Token prefixes:
    // A prefix behind an underscore (`env_<key>`) is read too: a word boundary sees no start there, so the prefixes read what no letter or digit precedes.
    [/(?<![A-Za-z0-9])(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{12,}/g],
    [/(?<![A-Za-z0-9])(gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{10,}/g],
    [/(?<![A-Za-z0-9])((?:sk|rk|pk)_(?:live|test)_|hf_|npm_)[A-Za-z0-9]{16,}/g],
    // `gsk_` also starts the functions of GTK's GSK library and `xai-` ordinary package names: a key has 20 letters and digits.
    [/(?<![A-Za-z0-9])(gsk_|xai-)[A-Za-z0-9]{20}[A-Za-z0-9_-]*/g],
    // A Google API key is `AIza` and 35 characters; a key of letters only is not a long mixed string.
    [/(?<![A-Za-z0-9])(AIza)[0-9A-Za-z_-]{35}/g],
    [/(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, 4],
    // AWS key ids: AKIA, temporary ASIA, and the ABIA and ACCA kinds
    // A JWT, or else the rest of the run kept unchanged; the run class has no dot, so a match with a dot is the JWT.
    [/\beyJ(?:[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]*)/g, (m) => m[0].includes(".") ? 3 : Infinity],
    // A whole word containing a keyword: the lookahead finds the keyword once, then the word is read to its end.
    [KEYWORD_ASSIGNMENT, void 0, (m) => m[2] || m[3] ? "*** ***" : "***"],
    [NAMED_VALUE]
  ];
  const lastRules = [
    // The long mixed letter-digit strings, read on what the rules above made: `sk-***` is not one.
    [/(^|[^A-Za-z0-9+_-])(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])([A-Za-z0-9+_-]{32,}={0,2})/g, (m) => keepGitHashes && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(m[2]) ? Infinity : m[1].length]
  ];
  const source = String(text2 ?? "");
  if (extraParts && extraParts.length > 0) return maskSecretsUnion(source, extraParts, rules, lastRules);
  return maskRules(maskSplitValues(maskPrivateKeys(source)), rules, lastRules);
}
function maskPrivateKeys(text2) {
  return String(text2 ?? "").replace(/(-{4,5} ?BEGIN [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5})[\s\S]*?(-{4,5} ?END [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5}|$)/g, "$1***$2");
}
function splitValueLineMasked(line) {
  const runs = [...line.matchAll(SPLIT_VALUE_RUN)];
  const words = runs.filter((run) => SPLIT_VALUE_WORD.test(run[0]));
  if (!words.length) return line;
  const kept = /* @__PURE__ */ new Set([words[0], words[words.length - 1]]);
  let out = "";
  let at = 0;
  for (const run of runs) {
    if (!kept.has(run) && !(run[0].length >= 4 && /[0-9]/.test(run[0]) && /[A-Za-z]/.test(run[0]))) continue;
    out += `${line.slice(at, run.index)}***`;
    at = run.index + run[0].length;
  }
  return out + line.slice(at);
}
function maskSplitValues(text2, name = SPLIT_NAME) {
  if (!/[=:]/.test(String(text2 ?? ""))) return text2;
  const lines = String(text2).split(SPLIT_BREAK);
  let changed = false;
  for (let i = 0; i + 2 < lines.length; i += 2) {
    if (!name.test(lines[i])) continue;
    let at = i + 2;
    while (at < lines.length && /^[ \t]*$/.test(lines[at])) at += 2;
    if (at >= lines.length) continue;
    const keyHead = SPLIT_KEY_HEAD.exec(lines[at])?.[0] ?? "";
    if (!keyHead && SPLIT_NOT_VALUE.test(lines[at])) continue;
    const masked = keyHead + splitValueLineMasked(lines[at].slice(keyHead.length));
    if (masked !== lines[at]) {
      lines[at] = masked;
      changed = true;
    }
  }
  return changed ? lines.join("") : text2;
}
function keyStartsAt(source, at) {
  if (at === 0) return true;
  const before = source[at - 1];
  if (before === "\\") return false;
  if (!KEY_CHAR_AT.test(before)) return true;
  return WS_ESCAPE_END.test(source.slice(Math.max(0, at - 8), at));
}
function keyRunAt(source, at) {
  let end = at;
  let escaped = false;
  while (end < source.length) {
    if (KEY_CHAR_AT.test(source[end])) {
      end++;
    } else if (source[end] === "\\") {
      KEY_ESCAPE_AT.lastIndex = end;
      if (!KEY_ESCAPE_AT.test(source)) break;
      end = KEY_ESCAPE_AT.lastIndex;
      escaped = true;
    } else {
      break;
    }
  }
  return { end, escaped };
}
function escapedKeys(source) {
  const keys = [];
  let at = 0;
  while (at < source.length) {
    const ch = source[at];
    if (ch === "\\") {
      KEY_ESCAPE_AT.lastIndex = at;
      if (!KEY_ESCAPE_AT.test(source)) {
        WS_ESCAPE_AT.lastIndex = at;
        if (WS_ESCAPE_AT.test(source)) at = WS_ESCAPE_AT.lastIndex;
        else while (source[at] === "\\") at++;
        continue;
      }
    } else if (!KEY_CHAR_AT.test(ch)) {
      at++;
      continue;
    }
    const { end, escaped } = keyRunAt(source, at);
    if (escaped && keyStartsAt(source, at)) {
      KEY_SEPARATOR_AT.lastIndex = end;
      const separator = KEY_SEPARATOR_AT.exec(source);
      if (separator) {
        keys.push({ index: at, key: source.slice(at, end), length: end - at + separator[0].length });
        at = end + separator[0].length;
        continue;
      }
    }
    at = end;
  }
  return keys;
}
function keyParts(source) {
  const parts = [];
  let masked = 0;
  for (const m of escapedKeys(source)) {
    if (m.index < masked || !secretPairName(m.key)) continue;
    FIELD_VALUE_AT.lastIndex = m.index + m.length;
    const value = FIELD_VALUE_AT.exec(source);
    if (!value) continue;
    masked = FIELD_VALUE_AT.lastIndex;
    parts.push([masked - value[0].length, masked, "***"]);
  }
  return parts;
}
function isNonWord(cp) {
  return cp < 128 ? !(cp >= 48 && cp <= 57 || cp >= 65 && cp <= 90 || cp >= 97 && cp <= 122 || cp === 95) : NON_WORD.test(String.fromCodePoint(cp));
}
function cutHead(text2) {
  const lower = text2.toLowerCase();
  let end = lower.length;
  for (; ; ) {
    while (end > 0) {
      const start = codePointStartBefore(lower, end);
      if (!isNonWord(lower.codePointAt(start))) break;
      end = start;
    }
    if (end === 0) break;
    const lastStart = codePointStartBefore(lower, end);
    if (lastStart === 0) break;
    const prevStart = codePointStartBefore(lower, lastStart);
    const last = lower.codePointAt(lastStart);
    if (lower.codePointAt(prevStart) !== 92 || !(last === 98 || last === 102 || last === 110 || last === 114 || last === 116)) break;
    end = lastStart;
  }
  return lower.slice(0, end);
}
function keyHeads(key, depth) {
  if (ASCII_WORD.test(key)) {
    const lower = key.toLowerCase();
    return [lower, lower];
  }
  const json = cutHead(decodeKey(key, depth));
  return [json, key.includes("\\") ? cutHead(decodeUnicode(key)) : json];
}
function pairPrefix(head, words) {
  const word = words.find((w) => head.endsWith(w));
  return word === void 0 ? null : head.slice(0, head.length - word.length);
}
function unescapeJson(text2) {
  let i = text2.indexOf("\\");
  if (i < 0) return text2;
  let out = "";
  let at = 0;
  while (i >= 0 && i + 1 < text2.length) {
    const code = text2.charCodeAt(i + 1);
    const replacement = JSON_ESCAPES[code] ?? (code === 34 || code === 92 || code === 47 ? text2[i + 1] : void 0);
    if (replacement === void 0) {
      i = text2.indexOf("\\", i + 1);
      continue;
    }
    out += text2.slice(at, i) + replacement;
    at = i + 2;
    i = text2.indexOf("\\", at);
  }
  return at === 0 ? text2 : out + text2.slice(at);
}
function decodeKey(key, depth = 0) {
  let text2 = key;
  for (let level = 0; level <= depth && text2.includes("\\"); level++) text2 = unescapeJson(text2);
  return decodeUnicode(text2);
}
function lastWord(head) {
  if (ASCII_WORD.test(head)) return head;
  let start = head.length;
  while (start > 0) {
    const from = codePointStartBefore(head, start);
    if (isNonWord(head.codePointAt(from))) break;
    start = from;
  }
  return head.slice(start);
}
function unquoted(value, quote) {
  let end = value.length;
  if (value.endsWith('"') && end > quote.length) {
    end--;
    while (end > quote.length && value[end - 1] === "\\") end--;
  }
  return value.slice(quote.length, end);
}
function urlPasswordParts(source) {
  const parts = [];
  let at = source.indexOf("//");
  while (at >= 0) {
    let j = at + 2;
    while (j < source.length && !URL_USER_STOP.test(source[j])) j++;
    let next = -1;
    if (source[j] === ":") {
      const from = j + 1;
      let end = from;
      while (end < source.length && !URL_SPACE.test(source[end]) && !(source[end] === "/" && source[end + 1] === "/")) end++;
      let last = end - 1;
      while (last >= from && source[last] !== "@") last--;
      if (last > from) {
        parts.push([from, last, "***"]);
        next = last;
      }
    }
    at = source.indexOf("//", next >= 0 ? next : at + 1);
  }
  return parts;
}
function maskRules(source, rules, lastRules) {
  const pass = (text2) => maskParts(maskParts(text2, rules, (t) => pairParts(t).concat(keyParts(t))), lastRules, () => []);
  const once = pass(source);
  return once === source ? once : pass(once);
}
function maskParts(source, rules, scan) {
  const parts = [];
  for (const [pattern, keep = (m) => m[1].length, replacement = "***"] of rules) {
    if (typeof pattern === "function") {
      for (const part of pattern(source)) parts.push(part);
      continue;
    }
    for (const m of source.matchAll(pattern)) {
      const from = m.index + (typeof keep === "function" ? keep(m) : keep);
      const to = m.index + m[0].length;
      if (from < to) parts.push([from, to, typeof replacement === "function" ? replacement(m) : replacement]);
    }
  }
  const all = parts.concat(scan(source));
  all.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = "";
  let at = 0;
  for (let i = 0; i < all.length; ) {
    const [from, , replacement] = all[i];
    let to = all[i][1];
    for (i++; i < all.length && all[i][0] <= to; i++) to = Math.max(to, all[i][1]);
    out += source.slice(at, from) + replacement;
    at = to;
  }
  return out + source.slice(at);
}
function pairParts(source) {
  const parts = [];
  if (!source.includes('"')) return parts;
  for (const [depth, field] of PAIR_FORMS.entries()) {
    if (depth && !source.includes("\\".repeat((1 << depth) - 1) + '"')) continue;
    const cuts = /* @__PURE__ */ new Set();
    let group = [];
    const read = (headOf) => {
      const names = /* @__PURE__ */ new Set();
      const secret = /* @__PURE__ */ new Set();
      for (const f of group) {
        const prefix = f.quote ? pairPrefix(headOf(f), PAIR_NAME_WORDS) : null;
        if (prefix === null) continue;
        names.add(prefix);
        if (secretPairName(unquoted(f.value, f.quote))) secret.add(prefix);
      }
      const paired = /* @__PURE__ */ new Set();
      for (const f of group) {
        const prefix = pairPrefix(headOf(f), PAIR_VALUE_WORDS);
        if (prefix === null) continue;
        const name = names.has(prefix) ? prefix : "";
        paired.add(name);
        if (secret.has(name)) cuts.add(f);
      }
      for (const f of group) {
        if (!keyNamesSecret(headOf(f))) continue;
        const prefix = f.quote ? pairPrefix(headOf(f), PAIR_NAME_WORDS) : null;
        if (prefix === null || !paired.has(prefix)) cuts.add(f);
      }
    };
    const flush = () => {
      read((f) => f.head);
      if (group.some((f) => f.plain !== f.head)) read((f) => f.plain);
      group = [];
    };
    field.lastIndex = 0;
    let end = 0;
    let m;
    while (m = field.exec(source)) {
      if (group.length && !PAIR_SEPARATOR.test(source.slice(end, m.index))) flush();
      end = m.index + m[0].length;
      const quote = /^\\*"/.exec(m[2])?.[0] ?? "";
      const [head, plain] = keyHeads(m[1], depth);
      group.push({ head, plain, value: m[2], quote, start: end - m[2].length, end });
    }
    flush();
    for (const f of cuts) {
      if (/^\s*\*[*\s]*$/.test(unquoted(f.value, f.quote))) continue;
      const closed = f.quote && f.value.length >= 2 * f.quote.length && f.value.endsWith(f.quote);
      parts.push([f.start + f.quote.length, closed ? f.end - f.quote.length : f.end, closed || !f.quote ? "***" : "***" + f.quote]);
    }
  }
  return parts;
}
function trackedMaskApply(state, edits) {
  if (edits.length === 0) return state;
  const text2 = state.text;
  const origins = state.origins;
  let out = "";
  const nextOrigins = [];
  let at = 0;
  for (const [from, to, replacement] of edits) {
    if (from > at) {
      out += text2.slice(at, from);
      for (let i = at; i < from; i++) nextOrigins.push(origins[i]);
    }
    out += replacement;
    for (let i = 0; i < replacement.length; i++) nextOrigins.push(-1);
    at = to;
  }
  if (at < text2.length) {
    out += text2.slice(at);
    for (let i = at; i < text2.length; i++) nextOrigins.push(origins[i]);
  }
  return { text: out, origins: nextOrigins };
}
function trackedPrivateKeyEdits(text2) {
  const edits = [];
  const keyBlock = /(-{4,5} ?BEGIN [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5})[\s\S]*?(-{4,5} ?END [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5}|$)/g;
  for (const match of text2.matchAll(keyBlock)) {
    const end = match.index + match[0].length - (match[2]?.length ?? 0);
    edits.push([match.index + match[1].length, end, "***"]);
  }
  return edits;
}
function trackedSplitEdits(state) {
  const text2 = state.text;
  if (!/[=:]/.test(text2)) return [];
  const lines = text2.split(SPLIT_BREAK);
  const starts = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length;
  }
  const edits = [];
  for (let i = 0; i + 2 < lines.length; i += 2) {
    if (!SPLIT_NAME.test(lines[i])) continue;
    let at = i + 2;
    while (at < lines.length && /^[ \t]*$/.test(lines[at])) at += 2;
    if (at >= lines.length) continue;
    const keyHead = SPLIT_KEY_HEAD.exec(lines[at])?.[0] ?? "";
    if (!keyHead && SPLIT_NOT_VALUE.test(lines[at])) continue;
    const line = lines[at];
    const rest = line.slice(keyHead.length);
    const runs = [...rest.matchAll(SPLIT_VALUE_RUN)];
    const words = runs.filter((run) => SPLIT_VALUE_WORD.test(run[0]));
    if (words.length) {
      const kept = /* @__PURE__ */ new Set([words[0], words[words.length - 1]]);
      const base = starts[at] + keyHead.length;
      for (const run of runs) {
        if (!kept.has(run) && !(run[0].length >= 4 && /[0-9]/.test(run[0]) && /[A-Za-z]/.test(run[0]))) continue;
        edits.push([base + run.index, base + run.index + run[0].length, "***"]);
      }
    }
    const masked = keyHead + splitValueLineMasked(rest);
    if (masked !== line) lines[at] = masked;
  }
  return edits;
}
function trackedMaskParts(state, rules, scan) {
  const source = state.text;
  const parts = [];
  for (const [pattern, keep = (m) => m[1].length, replacement = "***"] of rules) {
    if (typeof pattern === "function") {
      for (const part of pattern(source)) parts.push(part);
      continue;
    }
    for (const match of source.matchAll(pattern)) {
      const from = match.index + (typeof keep === "function" ? keep(match) : keep);
      const to = match.index + match[0].length;
      if (from < to) parts.push([from, to, typeof replacement === "function" ? replacement(match) : replacement]);
    }
  }
  const all = parts.concat(scan(source));
  if (all.length === 0) return state;
  all.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const edits = [];
  for (let i = 0; i < all.length; ) {
    const [from, , replacement] = all[i];
    let to = all[i][1];
    for (i++; i < all.length && all[i][0] <= to; i++) to = Math.max(to, all[i][1]);
    edits.push([from, to, replacement]);
  }
  return trackedMaskApply(state, edits);
}
function trackedMaskSecrets(text2, rules, lastRules) {
  let state = { text: text2, origins: Array.from({ length: text2.length }, (_, index) => index) };
  state = trackedMaskApply(state, trackedPrivateKeyEdits(text2));
  state = trackedMaskApply(state, trackedSplitEdits(state));
  const scan = (source) => pairParts(source).concat(keyParts(source));
  const pass = (current) => trackedMaskParts(trackedMaskParts(current, rules, scan), lastRules, () => []);
  const once = pass(state);
  return once.text === state.text ? once : pass(once);
}
function trackedPieces(text2, state) {
  const pieces = [];
  let at = 0;
  let origin = 0;
  while (at < state.text.length) {
    const mapped = state.origins[at];
    if (mapped >= 0) {
      const startAt = at;
      const startOrigin = mapped;
      while (at < state.text.length && state.origins[at] === startOrigin + (at - startAt)) at++;
      const length = at - startAt;
      pieces.push({ text: state.text.slice(startAt, at), origStart: startOrigin, origEnd: startOrigin + length, masked: false });
      origin = startOrigin + length;
    } else {
      const startAt = at;
      while (at < state.text.length && state.origins[at] < 0) at++;
      const nextOrigin = at < state.text.length ? state.origins[at] : text2.length;
      pieces.push({ text: state.text.slice(startAt, at), origStart: origin, origEnd: nextOrigin, masked: true });
      origin = nextOrigin;
    }
  }
  let outPos = 0;
  for (const piece of pieces) {
    piece.outStart = outPos;
    outPos += piece.text.length;
    piece.outEnd = outPos;
  }
  return pieces;
}
function mergeTrackedExtraParts(text2, state, extraParts) {
  const extras = extraParts.map((part) => Array.isArray(part) ? { from: part[0], to: part[1], replacement: part[2] ?? "***" } : { from: part.from, to: part.to, replacement: part.replacement ?? "***" }).filter((part) => Number.isInteger(part.from) && Number.isInteger(part.to) && part.from >= 0 && part.from < part.to && part.to <= text2.length).sort((a, b) => a.from - b.from || b.to - a.to);
  if (extras.length === 0) return state.text;
  const mergedExtras = [];
  for (const extra of extras) {
    const last = mergedExtras[mergedExtras.length - 1];
    if (last && extra.from <= last.to) last.to = Math.max(last.to, extra.to);
    else mergedExtras.push({ ...extra });
  }
  const pieces = trackedPieces(text2, state);
  const credPieces = pieces.filter((piece) => piece.masked && piece.origEnd > piece.origStart);
  const expanded = [];
  let credAt = 0;
  for (const extra of mergedExtras) {
    while (credAt < credPieces.length && credPieces[credAt].origEnd <= extra.from) credAt++;
    const range = { ...extra };
    let pieceAt2 = credAt;
    while (pieceAt2 < credPieces.length && credPieces[pieceAt2].origStart < range.to) {
      const piece = credPieces[pieceAt2++];
      if (piece.origEnd <= range.from) continue;
      range.from = Math.min(range.from, piece.origStart);
      range.to = Math.max(range.to, piece.origEnd);
    }
    credAt = pieceAt2;
    range.widened = range.from < extra.from || range.to > extra.to;
    expanded.push(range);
  }
  expanded.sort((a, b) => a.from - b.from || a.to - b.to);
  const intervals = [];
  for (const range of expanded) {
    const last = intervals[intervals.length - 1];
    if (last && range.from <= last.to) {
      last.to = Math.max(last.to, range.to);
      last.widened = true;
    } else intervals.push(range);
  }
  const replacements = [];
  let pieceAt = 0;
  for (const interval of intervals) {
    while (pieceAt < pieces.length && pieces[pieceAt].origEnd <= interval.from) pieceAt++;
    let outStart = Infinity;
    let outEnd = -1;
    let hasPreserved = false;
    for (let j = pieceAt; j < pieces.length; j++) {
      const piece = pieces[j];
      if (piece.origStart >= interval.to) break;
      if (piece.origEnd === piece.origStart) {
        if (interval.from < piece.origStart && piece.origStart < interval.to) {
          outStart = Math.min(outStart, piece.outStart);
          outEnd = Math.max(outEnd, piece.outEnd);
        }
        continue;
      }
      if (piece.origEnd <= interval.from) continue;
      if (piece.masked) {
        outStart = Math.min(outStart, piece.outStart);
        outEnd = Math.max(outEnd, piece.outEnd);
      } else {
        hasPreserved = true;
        const from = Math.max(interval.from, piece.origStart);
        const to = Math.min(interval.to, piece.origEnd);
        outStart = Math.min(outStart, piece.outStart + (from - piece.origStart));
        outEnd = Math.max(outEnd, piece.outStart + (to - piece.origStart));
      }
    }
    if (outEnd < 0 || !hasPreserved) continue;
    replacements.push({ from: outStart, to: outEnd, token: interval.widened ? "***" : interval.replacement });
  }
  let result = "";
  let at = 0;
  for (const replacement of replacements) {
    result += state.text.slice(at, replacement.from) + replacement.token;
    at = replacement.to;
  }
  return result + state.text.slice(at);
}
function maskSecretsUnion(text2, extraParts, rules, lastRules) {
  return mergeTrackedExtraParts(text2, trackedMaskSecrets(text2, rules, lastRules), extraParts);
}
var LOCAL_NAMES, BASE_LETTERS, ENGLISH_KEYWORDS, localNames, WORD, AFTER_QUOTE, QUOTED_WORD, VALUE_WORD, KEYWORD, NEXT_KEY, KEYWORD_ASSIGNMENT, WS_CODES, WS, VALUE, QUOTED_VALUE, FIELD_VALUE, NEXT_FIELD, NAMED_VALUE, SPLIT_BREAK, SPLIT_KEYWORD, SPLIT_NAME, SPLIT_NOT_VALUE, SPLIT_KEY_HEAD, SPLIT_VALUE_RUN, SPLIT_VALUE_WORD, KEY_ESCAPE, KEY_CHAR, KEY_CHAR_AT, KEY_ESCAPE_AT, KEY_SEPARATOR_AT, WS_ESCAPE_END, WS_ESCAPE_AT, FIELD_VALUE_AT, QUOTE_DEPTHS, stringBody, AFTER_CLOSE, PAIR_NAME_WORDS, PAIR_VALUE_WORDS, NON_WORD, ASCII_WORD, codePointStartBefore, PAIR_SEPARATOR, pairValue, PAIR_FORMS, decodeUnicode, JSON_ESCAPES, SECRET_PAIR_NAME, secretPairName, keyNamesSecret, URL_USER_STOP, URL_SPACE;
var init_jev_mask = __esm({
  "scripts/lib/jev-mask.mjs"() {
    "use strict";
    LOCAL_NAMES = ["has\u0142o", "klucz", "sekret", "passwort", "kennwort", "contrase\xF1a"];
    BASE_LETTERS = { "\u0142": "l", "\xF1": "n" };
    ENGLISH_KEYWORDS = String.raw`KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?`;
    localNames = (escapes) => {
      const marks = escapes ? String.raw`(?:[\u0300-\u036f]|\\+u03[0-6][0-9a-fA-F])*` : String.raw`[\u0300-\u036f]*`;
      const code = (letter2) => letter2.codePointAt(0).toString(16).padStart(4, "0");
      const letter = (ch) => {
        const base = BASE_LETTERS[ch];
        if (!base) return ch;
        const escaped = escapes ? String.raw`|\\+u(?:${code(ch)}|${code(ch.toUpperCase())})` : "";
        return `(?:${ch}${escaped}|${base}${marks})`;
      };
      return LOCAL_NAMES.map((name) => [...name.normalize("NFC")].map(letter).join("")).join("|");
    };
    WORD = String.raw`[^\s"'&;|)]`;
    AFTER_QUOTE = String.raw`(?<=["'])`;
    QUOTED_WORD = String.raw`[^\s"']+`;
    VALUE_WORD = String.raw`(?:${AFTER_QUOTE}${QUOTED_WORD}|${WORD}+)`;
    KEYWORD = String.raw`${ENGLISH_KEYWORDS}|${localNames(false)}|\\u[0-9a-fA-F]{4}`;
    NEXT_KEY = String.raw`(?:(?!${KEYWORD})${WORD})*(?:${KEYWORD})${WORD}*(?!${WORD})(?:(?<=[:=]\\*)|(?:\\*["']|\s)+[:=])`;
    KEYWORD_ASSIGNMENT = new RegExp(String.raw`(\b(?=[A-Za-z0-9_]*(?:${ENGLISH_KEYWORDS}))[A-Za-z0-9_]+\b["'\]]*\s*[=:]\s*(?:\\*["'])?)(?:${AFTER_QUOTE}(?:(bearer|basic)[ \t]+)?${QUOTED_WORD}|(?:(bearer|basic)[ \t]+)?${WORD}+)(?:(?:(?<=[:=])|[ \t]+[:=])[ \t]*(?:\\*["'])?(?!${NEXT_KEY})${VALUE_WORD})?`, "gi");
    WS_CODES = String.raw`000[9a-dA-D]|0020|00[aA]0|1680|200[0-9aA]|202[89fF]|205[fF]|3000|[fF][eE][fF][fF]`;
    WS = String.raw`(?:\s|\\+(?:[ntrf]|u(?:${WS_CODES})))`;
    VALUE = String.raw`(?:[^\s"'&;|,}\\]|\\+(?![\\"']))+`;
    QUOTED_VALUE = String.raw`(?:[^\s"'\\]|\\+(?![\\"']))+`;
    FIELD_VALUE = String.raw`(?:${AFTER_QUOTE}${QUOTED_VALUE}|${VALUE})`;
    NEXT_FIELD = String.raw`(?:(?:\\*["'])?${WS}*[:=]|(?<=[^=][:=]))${WS}*(?:\\*["'])?(?!(?=(?<word>${VALUE}))\k<word>(?:(?<=[:=])|(?:\\*["']|${WS})*[:=]))${VALUE}`;
    NAMED_VALUE = new RegExp(String.raw`((?:api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|token|secret|${localNames(true)})(?:\\*["'])?${WS}*[:=]${WS}*(?:\\*["'])?(?:(?:bearer|basic)[ \t]+)?)${FIELD_VALUE}(?:${NEXT_FIELD})?`, "gi");
    SPLIT_BREAK = /(\r\n?|[\n\u0085\u2028\u2029]|(?<!\\)\\+(?:(?:r\\+)?[nr]|u(?:00(?:0[a-dA-D]|85)|202[89])))/;
    SPLIT_KEYWORD = String.raw`(?=[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?))[A-Za-z0-9_]+`;
    SPLIT_NAME = new RegExp(String.raw`(?:^|[^\p{L}\p{N}_])(?=${SPLIT_KEYWORD}\b["'\]]*[^\S\n]*[:=])${SPLIT_KEYWORD}\b["'\]]*[^\S\n]*[:=](?![^\S\n]*(?:(?!\\+$)[^\s"'&;|)]|\\*["'][^\S\n]*\S))`, "iu");
    SPLIT_NOT_VALUE = /^[^\S\n]*(?:#{1,6}(?:\s|$)|-{3,}|[A-Za-z][A-Za-z0-9_.-]*:(?:\s|$))/;
    SPLIT_KEY_HEAD = /^[^\S\n]*(?:\\*["'`])?(?:-{4,5} ?BEGIN |\*\*\* )[A-Z0-9 -]*PRIVATE KEY(?: BLOCK)? ?-{4,5}(?:\*\*\*(?:-{4,5} ?END [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)? ?-{4,5})?)?/;
    SPLIT_VALUE_RUN = /[^\s"'&;|()]+/g;
    SPLIT_VALUE_WORD = /[\p{L}\p{N}]/u;
    KEY_ESCAPE = String.raw`\\+u(?!(?:${WS_CODES}))[0-9a-fA-F]{4}`;
    KEY_CHAR = String.raw`[^\s\x00-\x2c\x2e\x2f\x3a-\x40\x5b-\x5e\x60\x7b-\x7f]`;
    KEY_CHAR_AT = new RegExp(KEY_CHAR);
    KEY_ESCAPE_AT = new RegExp(KEY_ESCAPE, "y");
    KEY_SEPARATOR_AT = new RegExp(String.raw`(?:\\*["'])?${WS}*[:=]${WS}*(?:\\*["'])?`, "y");
    WS_ESCAPE_END = new RegExp(String.raw`\\+(?:[ntrf]|u(?:${WS_CODES}))$`);
    WS_ESCAPE_AT = new RegExp(String.raw`\\+(?:[ntrf]|u(?:${WS_CODES}))`, "y");
    FIELD_VALUE_AT = new RegExp(FIELD_VALUE, "y");
    QUOTE_DEPTHS = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((depth) => String.raw`(?<!\\)(?:\\{${2 << depth}})*\\{${(1 << depth) - 1}}"`);
    stringBody = (delim) => String.raw`(?:(?!${delim})[^\n])`;
    AFTER_CLOSE = String.raw`(?=[\s,}\])&;|"'\\]|$)`;
    PAIR_NAME_WORDS = ["name", "key", "type"];
    PAIR_VALUE_WORDS = ["value", "val"];
    NON_WORD = /[^\p{L}\p{N}\p{M}_]/u;
    ASCII_WORD = /^[A-Za-z0-9_]*$/;
    codePointStartBefore = (text2, end) => end >= 2 && text2.charCodeAt(end - 1) >= 56320 && text2.charCodeAt(end - 1) <= 57343 && text2.charCodeAt(end - 2) >= 55296 && text2.charCodeAt(end - 2) <= 56319 ? end - 2 : end - 1;
    PAIR_SEPARATOR = new RegExp(String.raw`^${WS}*,${WS}*$`);
    pairValue = (d) => {
      const nextField = String.raw`,${WS}*${d}${stringBody(d)}*${d}${WS}*:`;
      const objectEnd = String.raw`[}\]](?:(?<=${d}[}\]])|(?=(?:${WS}*[}\]])?${WS}*(?:,${WS}*(?:["{\[\\]|$)|$)))`;
      return String.raw`${d}${stringBody(d)}*${d}${AFTER_CLOSE}|${d}(?:${stringBody(d)}*?(?=${nextField}|\n|$)|${stringBody(d)}*${d}[^\n]*?(?=${nextField}|${objectEnd}|\n|$))|[^,{}\[\]\s"\\]+`;
    };
    PAIR_FORMS = QUOTE_DEPTHS.map((d) => new RegExp(String.raw`${d}(${stringBody(d)}*)${d}${WS}*:${WS}*(${pairValue(d)})`, "g"));
    decodeUnicode = (text2) => text2.replace(/(?<!\\)\\+u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    JSON_ESCAPES = { 98: "\b", 102: "\f", 110: "\n", 114: "\r", 116: "	" };
    SECRET_PAIR_NAME = new RegExp(String.raw`${ENGLISH_KEYWORDS}|${localNames(false)}|^securestring$`, "i");
    secretPairName = (name) => SECRET_PAIR_NAME.test(decodeUnicode(name));
    keyNamesSecret = (head) => SECRET_PAIR_NAME.test(lastWord(head));
    URL_USER_STOP = /[/\s:@]/;
    URL_SPACE = /\s/;
  }
});

// scripts/lib/repo-map-config.mjs
var BYTES_PER_TOKEN, CACHE_VERSION, DEFAULT_BUDGET_TOKENS, MAX_BUDGET_TOKENS;
var init_repo_map_config = __esm({
  "scripts/lib/repo-map-config.mjs"() {
    "use strict";
    BYTES_PER_TOKEN = 4;
    CACHE_VERSION = 2;
    DEFAULT_BUDGET_TOKENS = 1024;
    MAX_BUDGET_TOKENS = 4096;
  }
});

// scripts/lib/repo-map-core.mjs
function toPosix(path2) {
  return import_node_path.sep === "/" ? path2 : path2.split(import_node_path.sep).join("/");
}
function recentGitFiles(root) {
  let output;
  try {
    output = (0, import_node_child_process.execFileSync)(
      "git",
      ["-C", root, "log", "--relative", `-n${RECENT_COMMITS}`, "--name-only", "--format="],
      { encoding: "utf-8", timeout: 5e3, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
    );
  } catch {
    return [];
  }
  const seen = /* @__PURE__ */ new Set();
  for (const line of output.split("\n")) {
    if (line) seen.add(toPosix(line));
    if (seen.size >= RECENT_FILES) break;
  }
  return [...seen];
}
function rankFiles(files, personal) {
  const n = files.length;
  const definers = /* @__PURE__ */ new Map();
  files.forEach((file, i) => {
    for (const def of file.defs) {
      let set = definers.get(def.name);
      if (!set) {
        set = /* @__PURE__ */ new Set();
        definers.set(def.name, set);
      }
      set.add(i);
    }
  });
  const links = files.map(() => /* @__PURE__ */ new Map());
  files.forEach((file, i) => {
    const counts = /* @__PURE__ */ new Map();
    for (const ref of file.refs) counts.set(ref.name, (counts.get(ref.name) ?? 0) + 1);
    for (const [name, count] of counts) {
      const targets = definers.get(name);
      if (!targets || targets.size > MAX_DEFINERS) continue;
      for (const j of targets) {
        if (j === i) continue;
        links[i].set(j, (links[i].get(j) ?? 0) + Math.sqrt(count));
      }
    }
  });
  const linkTotal = links.map((map) => [...map.values()].reduce((sum, w) => sum + w, 0));
  const personalIndexes = files.map((file, i) => personal.has(file.rel) ? i : -1).filter((i) => i >= 0);
  const teleport = new Array(n).fill(personalIndexes.length === 0 ? 1 / n : 0);
  for (const i of personalIndexes) teleport[i] = 1 / personalIndexes.length;
  let rank = teleport.slice();
  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const next = new Array(n).fill(0);
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      if (linkTotal[i] === 0) {
        dangling += rank[i];
        continue;
      }
      for (const [j, weight] of links[i]) {
        next[j] += DAMPING * rank[i] * weight / linkTotal[i];
      }
    }
    for (let i = 0; i < n; i++) {
      next[i] += (1 - DAMPING) * teleport[i] + DAMPING * dangling * teleport[i];
    }
    rank = next;
  }
  return rank;
}
function orderByRank(files, personal) {
  const ranks = rankFiles(files, personal);
  return files.map((file, i) => ({ file, rank: ranks[i] })).filter((entry) => entry.file.defs.length > 0).sort((a, b) => b.rank - a.rank || (a.file.rel < b.file.rel ? -1 : a.file.rel > b.file.rel ? 1 : 0)).map((entry) => entry.file);
}
function lineCost(line) {
  return import_node_buffer.Buffer.byteLength(line) + 1;
}
function renderBody(ranked, budgetBytes) {
  const lines = [];
  let used = 0;
  for (const file of ranked) {
    const header = `${file.rel}:`;
    const defLines = file.defs.map((def) => `  L${def.line} ${def.signature}`);
    if (used + lineCost(header) + lineCost(defLines[0]) > budgetBytes) return lines;
    lines.push(header, defLines[0]);
    used += lineCost(header) + lineCost(defLines[0]);
    for (const line of defLines.slice(1)) {
      if (used + lineCost(line) > budgetBytes) return lines;
      lines.push(line);
      used += lineCost(line);
    }
  }
  return lines;
}
var import_node_child_process, import_node_buffer, import_node_path, RECENT_FILES, RECENT_COMMITS, MAX_DEFINERS, DAMPING, ITERATIONS;
var init_repo_map_core = __esm({
  "scripts/lib/repo-map-core.mjs"() {
    "use strict";
    import_node_child_process = require("node:child_process");
    import_node_buffer = require("node:buffer");
    import_node_path = require("node:path");
    RECENT_FILES = 20;
    RECENT_COMMITS = 50;
    MAX_DEFINERS = 5;
    DAMPING = 0.85;
    ITERATIONS = 30;
  }
});

// src/utils/windows-search.ts
function isVariable(key) {
  return key.toUpperCase() === VARIABLE.toUpperCase();
}
function hardenWindowsExeSearch() {
  if (process.platform !== "win32") return;
  for (const key of Object.keys(process.env)) {
    if (isVariable(key)) delete process.env[key];
  }
  process.env[VARIABLE] = "1";
}
var VARIABLE;
var init_windows_search = __esm({
  "src/utils/windows-search.ts"() {
    "use strict";
    VARIABLE = "NoDefaultCurrentDirectoryInExePath";
  }
});

// node_modules/zod/v3/helpers/util.js
var util, objectUtil, ZodParsedType, getParsedType;
var init_util = __esm({
  "node_modules/zod/v3/helpers/util.js"() {
    (function(util2) {
      util2.assertEqual = (_) => {
      };
      function assertIs(_arg) {
      }
      util2.assertIs = assertIs;
      function assertNever(_x) {
        throw new Error();
      }
      util2.assertNever = assertNever;
      util2.arrayToEnum = (items) => {
        const obj = {};
        for (const item of items) {
          obj[item] = item;
        }
        return obj;
      };
      util2.getValidEnumValues = (obj) => {
        const validKeys = util2.objectKeys(obj).filter((k) => typeof obj[obj[k]] !== "number");
        const filtered = {};
        for (const k of validKeys) {
          filtered[k] = obj[k];
        }
        return util2.objectValues(filtered);
      };
      util2.objectValues = (obj) => {
        return util2.objectKeys(obj).map(function(e) {
          return obj[e];
        });
      };
      util2.objectKeys = typeof Object.keys === "function" ? (obj) => Object.keys(obj) : (object) => {
        const keys = [];
        for (const key in object) {
          if (Object.prototype.hasOwnProperty.call(object, key)) {
            keys.push(key);
          }
        }
        return keys;
      };
      util2.find = (arr, checker) => {
        for (const item of arr) {
          if (checker(item))
            return item;
        }
        return void 0;
      };
      util2.isInteger = typeof Number.isInteger === "function" ? (val) => Number.isInteger(val) : (val) => typeof val === "number" && Number.isFinite(val) && Math.floor(val) === val;
      function joinValues(array, separator = " | ") {
        return array.map((val) => typeof val === "string" ? `'${val}'` : val).join(separator);
      }
      util2.joinValues = joinValues;
      util2.jsonStringifyReplacer = (_, value) => {
        if (typeof value === "bigint") {
          return value.toString();
        }
        return value;
      };
    })(util || (util = {}));
    (function(objectUtil2) {
      objectUtil2.mergeShapes = (first, second) => {
        return {
          ...first,
          ...second
          // second overwrites first
        };
      };
    })(objectUtil || (objectUtil = {}));
    ZodParsedType = util.arrayToEnum([
      "string",
      "nan",
      "number",
      "integer",
      "float",
      "boolean",
      "date",
      "bigint",
      "symbol",
      "function",
      "undefined",
      "null",
      "array",
      "object",
      "unknown",
      "promise",
      "void",
      "never",
      "map",
      "set"
    ]);
    getParsedType = (data) => {
      const t = typeof data;
      switch (t) {
        case "undefined":
          return ZodParsedType.undefined;
        case "string":
          return ZodParsedType.string;
        case "number":
          return Number.isNaN(data) ? ZodParsedType.nan : ZodParsedType.number;
        case "boolean":
          return ZodParsedType.boolean;
        case "function":
          return ZodParsedType.function;
        case "bigint":
          return ZodParsedType.bigint;
        case "symbol":
          return ZodParsedType.symbol;
        case "object":
          if (Array.isArray(data)) {
            return ZodParsedType.array;
          }
          if (data === null) {
            return ZodParsedType.null;
          }
          if (data.then && typeof data.then === "function" && data.catch && typeof data.catch === "function") {
            return ZodParsedType.promise;
          }
          if (typeof Map !== "undefined" && data instanceof Map) {
            return ZodParsedType.map;
          }
          if (typeof Set !== "undefined" && data instanceof Set) {
            return ZodParsedType.set;
          }
          if (typeof Date !== "undefined" && data instanceof Date) {
            return ZodParsedType.date;
          }
          return ZodParsedType.object;
        default:
          return ZodParsedType.unknown;
      }
    };
  }
});

// node_modules/zod/v3/ZodError.js
var ZodIssueCode, quotelessJson, ZodError;
var init_ZodError = __esm({
  "node_modules/zod/v3/ZodError.js"() {
    init_util();
    ZodIssueCode = util.arrayToEnum([
      "invalid_type",
      "invalid_literal",
      "custom",
      "invalid_union",
      "invalid_union_discriminator",
      "invalid_enum_value",
      "unrecognized_keys",
      "invalid_arguments",
      "invalid_return_type",
      "invalid_date",
      "invalid_string",
      "too_small",
      "too_big",
      "invalid_intersection_types",
      "not_multiple_of",
      "not_finite"
    ]);
    quotelessJson = (obj) => {
      const json = JSON.stringify(obj, null, 2);
      return json.replace(/"([^"]+)":/g, "$1:");
    };
    ZodError = class _ZodError extends Error {
      get errors() {
        return this.issues;
      }
      constructor(issues) {
        super();
        this.issues = [];
        this.addIssue = (sub) => {
          this.issues = [...this.issues, sub];
        };
        this.addIssues = (subs = []) => {
          this.issues = [...this.issues, ...subs];
        };
        const actualProto = new.target.prototype;
        if (Object.setPrototypeOf) {
          Object.setPrototypeOf(this, actualProto);
        } else {
          this.__proto__ = actualProto;
        }
        this.name = "ZodError";
        this.issues = issues;
      }
      format(_mapper) {
        const mapper = _mapper || function(issue) {
          return issue.message;
        };
        const fieldErrors = { _errors: [] };
        const processError = (error) => {
          for (const issue of error.issues) {
            if (issue.code === "invalid_union") {
              issue.unionErrors.map(processError);
            } else if (issue.code === "invalid_return_type") {
              processError(issue.returnTypeError);
            } else if (issue.code === "invalid_arguments") {
              processError(issue.argumentsError);
            } else if (issue.path.length === 0) {
              fieldErrors._errors.push(mapper(issue));
            } else {
              let curr = fieldErrors;
              let i = 0;
              while (i < issue.path.length) {
                const el = issue.path[i];
                const terminal = i === issue.path.length - 1;
                if (!terminal) {
                  curr[el] = curr[el] || { _errors: [] };
                } else {
                  curr[el] = curr[el] || { _errors: [] };
                  curr[el]._errors.push(mapper(issue));
                }
                curr = curr[el];
                i++;
              }
            }
          }
        };
        processError(this);
        return fieldErrors;
      }
      static assert(value) {
        if (!(value instanceof _ZodError)) {
          throw new Error(`Not a ZodError: ${value}`);
        }
      }
      toString() {
        return this.message;
      }
      get message() {
        return JSON.stringify(this.issues, util.jsonStringifyReplacer, 2);
      }
      get isEmpty() {
        return this.issues.length === 0;
      }
      flatten(mapper = (issue) => issue.message) {
        const fieldErrors = {};
        const formErrors = [];
        for (const sub of this.issues) {
          if (sub.path.length > 0) {
            const firstEl = sub.path[0];
            fieldErrors[firstEl] = fieldErrors[firstEl] || [];
            fieldErrors[firstEl].push(mapper(sub));
          } else {
            formErrors.push(mapper(sub));
          }
        }
        return { formErrors, fieldErrors };
      }
      get formErrors() {
        return this.flatten();
      }
    };
    ZodError.create = (issues) => {
      const error = new ZodError(issues);
      return error;
    };
  }
});

// node_modules/zod/v3/locales/en.js
var errorMap, en_default;
var init_en = __esm({
  "node_modules/zod/v3/locales/en.js"() {
    init_ZodError();
    init_util();
    errorMap = (issue, _ctx) => {
      let message;
      switch (issue.code) {
        case ZodIssueCode.invalid_type:
          if (issue.received === ZodParsedType.undefined) {
            message = "Required";
          } else {
            message = `Expected ${issue.expected}, received ${issue.received}`;
          }
          break;
        case ZodIssueCode.invalid_literal:
          message = `Invalid literal value, expected ${JSON.stringify(issue.expected, util.jsonStringifyReplacer)}`;
          break;
        case ZodIssueCode.unrecognized_keys:
          message = `Unrecognized key(s) in object: ${util.joinValues(issue.keys, ", ")}`;
          break;
        case ZodIssueCode.invalid_union:
          message = `Invalid input`;
          break;
        case ZodIssueCode.invalid_union_discriminator:
          message = `Invalid discriminator value. Expected ${util.joinValues(issue.options)}`;
          break;
        case ZodIssueCode.invalid_enum_value:
          message = `Invalid enum value. Expected ${util.joinValues(issue.options)}, received '${issue.received}'`;
          break;
        case ZodIssueCode.invalid_arguments:
          message = `Invalid function arguments`;
          break;
        case ZodIssueCode.invalid_return_type:
          message = `Invalid function return type`;
          break;
        case ZodIssueCode.invalid_date:
          message = `Invalid date`;
          break;
        case ZodIssueCode.invalid_string:
          if (typeof issue.validation === "object") {
            if ("includes" in issue.validation) {
              message = `Invalid input: must include "${issue.validation.includes}"`;
              if (typeof issue.validation.position === "number") {
                message = `${message} at one or more positions greater than or equal to ${issue.validation.position}`;
              }
            } else if ("startsWith" in issue.validation) {
              message = `Invalid input: must start with "${issue.validation.startsWith}"`;
            } else if ("endsWith" in issue.validation) {
              message = `Invalid input: must end with "${issue.validation.endsWith}"`;
            } else {
              util.assertNever(issue.validation);
            }
          } else if (issue.validation !== "regex") {
            message = `Invalid ${issue.validation}`;
          } else {
            message = "Invalid";
          }
          break;
        case ZodIssueCode.too_small:
          if (issue.type === "array")
            message = `Array must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `more than`} ${issue.minimum} element(s)`;
          else if (issue.type === "string")
            message = `String must contain ${issue.exact ? "exactly" : issue.inclusive ? `at least` : `over`} ${issue.minimum} character(s)`;
          else if (issue.type === "number")
            message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
          else if (issue.type === "bigint")
            message = `Number must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${issue.minimum}`;
          else if (issue.type === "date")
            message = `Date must be ${issue.exact ? `exactly equal to ` : issue.inclusive ? `greater than or equal to ` : `greater than `}${new Date(Number(issue.minimum))}`;
          else
            message = "Invalid input";
          break;
        case ZodIssueCode.too_big:
          if (issue.type === "array")
            message = `Array must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `less than`} ${issue.maximum} element(s)`;
          else if (issue.type === "string")
            message = `String must contain ${issue.exact ? `exactly` : issue.inclusive ? `at most` : `under`} ${issue.maximum} character(s)`;
          else if (issue.type === "number")
            message = `Number must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
          else if (issue.type === "bigint")
            message = `BigInt must be ${issue.exact ? `exactly` : issue.inclusive ? `less than or equal to` : `less than`} ${issue.maximum}`;
          else if (issue.type === "date")
            message = `Date must be ${issue.exact ? `exactly` : issue.inclusive ? `smaller than or equal to` : `smaller than`} ${new Date(Number(issue.maximum))}`;
          else
            message = "Invalid input";
          break;
        case ZodIssueCode.custom:
          message = `Invalid input`;
          break;
        case ZodIssueCode.invalid_intersection_types:
          message = `Intersection results could not be merged`;
          break;
        case ZodIssueCode.not_multiple_of:
          message = `Number must be a multiple of ${issue.multipleOf}`;
          break;
        case ZodIssueCode.not_finite:
          message = "Number must be finite";
          break;
        default:
          message = _ctx.defaultError;
          util.assertNever(issue);
      }
      return { message };
    };
    en_default = errorMap;
  }
});

// node_modules/zod/v3/errors.js
function setErrorMap(map) {
  overrideErrorMap = map;
}
function getErrorMap() {
  return overrideErrorMap;
}
var overrideErrorMap;
var init_errors = __esm({
  "node_modules/zod/v3/errors.js"() {
    init_en();
    overrideErrorMap = en_default;
  }
});

// node_modules/zod/v3/helpers/parseUtil.js
function addIssueToContext(ctx, issueData) {
  const overrideMap = getErrorMap();
  const issue = makeIssue({
    issueData,
    data: ctx.data,
    path: ctx.path,
    errorMaps: [
      ctx.common.contextualErrorMap,
      // contextual error map is first priority
      ctx.schemaErrorMap,
      // then schema-bound map if available
      overrideMap,
      // then global override map
      overrideMap === en_default ? void 0 : en_default
      // then global default map
    ].filter((x) => !!x)
  });
  ctx.common.issues.push(issue);
}
var makeIssue, EMPTY_PATH, ParseStatus, INVALID, DIRTY, OK, isAborted, isDirty, isValid, isAsync;
var init_parseUtil = __esm({
  "node_modules/zod/v3/helpers/parseUtil.js"() {
    init_errors();
    init_en();
    makeIssue = (params) => {
      const { data, path: path2, errorMaps, issueData } = params;
      const fullPath = [...path2, ...issueData.path || []];
      const fullIssue = {
        ...issueData,
        path: fullPath
      };
      if (issueData.message !== void 0) {
        return {
          ...issueData,
          path: fullPath,
          message: issueData.message
        };
      }
      let errorMessage = "";
      const maps = errorMaps.filter((m) => !!m).slice().reverse();
      for (const map of maps) {
        errorMessage = map(fullIssue, { data, defaultError: errorMessage }).message;
      }
      return {
        ...issueData,
        path: fullPath,
        message: errorMessage
      };
    };
    EMPTY_PATH = [];
    ParseStatus = class _ParseStatus {
      constructor() {
        this.value = "valid";
      }
      dirty() {
        if (this.value === "valid")
          this.value = "dirty";
      }
      abort() {
        if (this.value !== "aborted")
          this.value = "aborted";
      }
      static mergeArray(status, results) {
        const arrayValue = [];
        for (const s of results) {
          if (s.status === "aborted")
            return INVALID;
          if (s.status === "dirty")
            status.dirty();
          arrayValue.push(s.value);
        }
        return { status: status.value, value: arrayValue };
      }
      static async mergeObjectAsync(status, pairs) {
        const syncPairs = [];
        for (const pair of pairs) {
          const key = await pair.key;
          const value = await pair.value;
          syncPairs.push({
            key,
            value
          });
        }
        return _ParseStatus.mergeObjectSync(status, syncPairs);
      }
      static mergeObjectSync(status, pairs) {
        const finalObject = {};
        for (const pair of pairs) {
          const { key, value } = pair;
          if (key.status === "aborted")
            return INVALID;
          if (value.status === "aborted")
            return INVALID;
          if (key.status === "dirty")
            status.dirty();
          if (value.status === "dirty")
            status.dirty();
          if (key.value !== "__proto__" && (typeof value.value !== "undefined" || pair.alwaysSet)) {
            finalObject[key.value] = value.value;
          }
        }
        return { status: status.value, value: finalObject };
      }
    };
    INVALID = Object.freeze({
      status: "aborted"
    });
    DIRTY = (value) => ({ status: "dirty", value });
    OK = (value) => ({ status: "valid", value });
    isAborted = (x) => x.status === "aborted";
    isDirty = (x) => x.status === "dirty";
    isValid = (x) => x.status === "valid";
    isAsync = (x) => typeof Promise !== "undefined" && x instanceof Promise;
  }
});

// node_modules/zod/v3/helpers/typeAliases.js
var init_typeAliases = __esm({
  "node_modules/zod/v3/helpers/typeAliases.js"() {
  }
});

// node_modules/zod/v3/helpers/errorUtil.js
var errorUtil;
var init_errorUtil = __esm({
  "node_modules/zod/v3/helpers/errorUtil.js"() {
    (function(errorUtil2) {
      errorUtil2.errToObj = (message) => typeof message === "string" ? { message } : message || {};
      errorUtil2.toString = (message) => typeof message === "string" ? message : message?.message;
    })(errorUtil || (errorUtil = {}));
  }
});

// node_modules/zod/v3/types.js
function processCreateParams(params) {
  if (!params)
    return {};
  const { errorMap: errorMap2, invalid_type_error, required_error, description } = params;
  if (errorMap2 && (invalid_type_error || required_error)) {
    throw new Error(`Can't use "invalid_type_error" or "required_error" in conjunction with custom error map.`);
  }
  if (errorMap2)
    return { errorMap: errorMap2, description };
  const customMap = (iss, ctx) => {
    const { message } = params;
    if (iss.code === "invalid_enum_value") {
      return { message: message ?? ctx.defaultError };
    }
    if (typeof ctx.data === "undefined") {
      return { message: message ?? required_error ?? ctx.defaultError };
    }
    if (iss.code !== "invalid_type")
      return { message: ctx.defaultError };
    return { message: message ?? invalid_type_error ?? ctx.defaultError };
  };
  return { errorMap: customMap, description };
}
function timeRegexSource(args) {
  let secondsRegexSource = `[0-5]\\d`;
  if (args.precision) {
    secondsRegexSource = `${secondsRegexSource}\\.\\d{${args.precision}}`;
  } else if (args.precision == null) {
    secondsRegexSource = `${secondsRegexSource}(\\.\\d+)?`;
  }
  const secondsQuantifier = args.precision ? "+" : "?";
  return `([01]\\d|2[0-3]):[0-5]\\d(:${secondsRegexSource})${secondsQuantifier}`;
}
function timeRegex(args) {
  return new RegExp(`^${timeRegexSource(args)}$`);
}
function datetimeRegex(args) {
  let regex = `${dateRegexSource}T${timeRegexSource(args)}`;
  const opts = [];
  opts.push(args.local ? `Z?` : `Z`);
  if (args.offset)
    opts.push(`([+-]\\d{2}:?\\d{2})`);
  regex = `${regex}(${opts.join("|")})`;
  return new RegExp(`^${regex}$`);
}
function isValidIP(ip, version) {
  if ((version === "v4" || !version) && ipv4Regex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6Regex.test(ip)) {
    return true;
  }
  return false;
}
function isValidJWT(jwt, alg) {
  if (!jwtRegex.test(jwt))
    return false;
  try {
    const [header] = jwt.split(".");
    if (!header)
      return false;
    const base64 = header.replace(/-/g, "+").replace(/_/g, "/").padEnd(header.length + (4 - header.length % 4) % 4, "=");
    const decoded = JSON.parse(atob(base64));
    if (typeof decoded !== "object" || decoded === null)
      return false;
    if ("typ" in decoded && decoded?.typ !== "JWT")
      return false;
    if (!decoded.alg)
      return false;
    if (alg && decoded.alg !== alg)
      return false;
    return true;
  } catch {
    return false;
  }
}
function isValidCidr(ip, version) {
  if ((version === "v4" || !version) && ipv4CidrRegex.test(ip)) {
    return true;
  }
  if ((version === "v6" || !version) && ipv6CidrRegex.test(ip)) {
    return true;
  }
  return false;
}
function floatSafeRemainder(val, step) {
  const valDecCount = (val.toString().split(".")[1] || "").length;
  const stepDecCount = (step.toString().split(".")[1] || "").length;
  const decCount = valDecCount > stepDecCount ? valDecCount : stepDecCount;
  const valInt = Number.parseInt(val.toFixed(decCount).replace(".", ""));
  const stepInt = Number.parseInt(step.toFixed(decCount).replace(".", ""));
  return valInt % stepInt / 10 ** decCount;
}
function deepPartialify(schema) {
  if (schema instanceof ZodObject) {
    const newShape = {};
    for (const key in schema.shape) {
      const fieldSchema = schema.shape[key];
      newShape[key] = ZodOptional.create(deepPartialify(fieldSchema));
    }
    return new ZodObject({
      ...schema._def,
      shape: () => newShape
    });
  } else if (schema instanceof ZodArray) {
    return new ZodArray({
      ...schema._def,
      type: deepPartialify(schema.element)
    });
  } else if (schema instanceof ZodOptional) {
    return ZodOptional.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodNullable) {
    return ZodNullable.create(deepPartialify(schema.unwrap()));
  } else if (schema instanceof ZodTuple) {
    return ZodTuple.create(schema.items.map((item) => deepPartialify(item)));
  } else {
    return schema;
  }
}
function mergeValues(a, b) {
  const aType = getParsedType(a);
  const bType = getParsedType(b);
  if (a === b) {
    return { valid: true, data: a };
  } else if (aType === ZodParsedType.object && bType === ZodParsedType.object) {
    const bKeys = util.objectKeys(b);
    const sharedKeys = util.objectKeys(a).filter((key) => bKeys.indexOf(key) !== -1);
    const newObj = { ...a, ...b };
    for (const key of sharedKeys) {
      const sharedValue = mergeValues(a[key], b[key]);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newObj[key] = sharedValue.data;
    }
    return { valid: true, data: newObj };
  } else if (aType === ZodParsedType.array && bType === ZodParsedType.array) {
    if (a.length !== b.length) {
      return { valid: false };
    }
    const newArray = [];
    for (let index = 0; index < a.length; index++) {
      const itemA = a[index];
      const itemB = b[index];
      const sharedValue = mergeValues(itemA, itemB);
      if (!sharedValue.valid) {
        return { valid: false };
      }
      newArray.push(sharedValue.data);
    }
    return { valid: true, data: newArray };
  } else if (aType === ZodParsedType.date && bType === ZodParsedType.date && +a === +b) {
    return { valid: true, data: a };
  } else {
    return { valid: false };
  }
}
function createZodEnum(values, params) {
  return new ZodEnum({
    values,
    typeName: ZodFirstPartyTypeKind.ZodEnum,
    ...processCreateParams(params)
  });
}
function cleanParams(params, data) {
  const p = typeof params === "function" ? params(data) : typeof params === "string" ? { message: params } : params;
  const p2 = typeof p === "string" ? { message: p } : p;
  return p2;
}
function custom(check, _params = {}, fatal) {
  if (check)
    return ZodAny.create().superRefine((data, ctx) => {
      const r = check(data);
      if (r instanceof Promise) {
        return r.then((r2) => {
          if (!r2) {
            const params = cleanParams(_params, data);
            const _fatal = params.fatal ?? fatal ?? true;
            ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
          }
        });
      }
      if (!r) {
        const params = cleanParams(_params, data);
        const _fatal = params.fatal ?? fatal ?? true;
        ctx.addIssue({ code: "custom", ...params, fatal: _fatal });
      }
      return;
    });
  return ZodAny.create();
}
var ParseInputLazyPath, handleResult, ZodType, cuidRegex, cuid2Regex, ulidRegex, uuidRegex, nanoidRegex, jwtRegex, durationRegex, emailRegex, _emojiRegex, emojiRegex, ipv4Regex, ipv4CidrRegex, ipv6Regex, ipv6CidrRegex, base64Regex, base64urlRegex, dateRegexSource, dateRegex, ZodString, ZodNumber, ZodBigInt, ZodBoolean, ZodDate, ZodSymbol, ZodUndefined, ZodNull, ZodAny, ZodUnknown, ZodNever, ZodVoid, ZodArray, ZodObject, ZodUnion, getDiscriminator, ZodDiscriminatedUnion, ZodIntersection, ZodTuple, ZodRecord, ZodMap, ZodSet, ZodFunction, ZodLazy, ZodLiteral, ZodEnum, ZodNativeEnum, ZodPromise, ZodEffects, ZodOptional, ZodNullable, ZodDefault, ZodCatch, ZodNaN, BRAND, ZodBranded, ZodPipeline, ZodReadonly, late, ZodFirstPartyTypeKind, instanceOfType, stringType, numberType, nanType, bigIntType, booleanType, dateType, symbolType, undefinedType, nullType, anyType, unknownType, neverType, voidType, arrayType, objectType, strictObjectType, unionType, discriminatedUnionType, intersectionType, tupleType, recordType, mapType, setType, functionType, lazyType, literalType, enumType, nativeEnumType, promiseType, effectsType, optionalType, nullableType, preprocessType, pipelineType, ostring, onumber, oboolean, coerce, NEVER;
var init_types = __esm({
  "node_modules/zod/v3/types.js"() {
    init_ZodError();
    init_errors();
    init_errorUtil();
    init_parseUtil();
    init_util();
    ParseInputLazyPath = class {
      constructor(parent, value, path2, key) {
        this._cachedPath = [];
        this.parent = parent;
        this.data = value;
        this._path = path2;
        this._key = key;
      }
      get path() {
        if (!this._cachedPath.length) {
          if (Array.isArray(this._key)) {
            this._cachedPath.push(...this._path, ...this._key);
          } else {
            this._cachedPath.push(...this._path, this._key);
          }
        }
        return this._cachedPath;
      }
    };
    handleResult = (ctx, result) => {
      if (isValid(result)) {
        return { success: true, data: result.value };
      } else {
        if (!ctx.common.issues.length) {
          throw new Error("Validation failed but no issues detected.");
        }
        return {
          success: false,
          get error() {
            if (this._error)
              return this._error;
            const error = new ZodError(ctx.common.issues);
            this._error = error;
            return this._error;
          }
        };
      }
    };
    ZodType = class {
      get description() {
        return this._def.description;
      }
      _getType(input) {
        return getParsedType(input.data);
      }
      _getOrReturnCtx(input, ctx) {
        return ctx || {
          common: input.parent.common,
          data: input.data,
          parsedType: getParsedType(input.data),
          schemaErrorMap: this._def.errorMap,
          path: input.path,
          parent: input.parent
        };
      }
      _processInputParams(input) {
        return {
          status: new ParseStatus(),
          ctx: {
            common: input.parent.common,
            data: input.data,
            parsedType: getParsedType(input.data),
            schemaErrorMap: this._def.errorMap,
            path: input.path,
            parent: input.parent
          }
        };
      }
      _parseSync(input) {
        const result = this._parse(input);
        if (isAsync(result)) {
          throw new Error("Synchronous parse encountered promise.");
        }
        return result;
      }
      _parseAsync(input) {
        const result = this._parse(input);
        return Promise.resolve(result);
      }
      parse(data, params) {
        const result = this.safeParse(data, params);
        if (result.success)
          return result.data;
        throw result.error;
      }
      safeParse(data, params) {
        const ctx = {
          common: {
            issues: [],
            async: params?.async ?? false,
            contextualErrorMap: params?.errorMap
          },
          path: params?.path || [],
          schemaErrorMap: this._def.errorMap,
          parent: null,
          data,
          parsedType: getParsedType(data)
        };
        const result = this._parseSync({ data, path: ctx.path, parent: ctx });
        return handleResult(ctx, result);
      }
      "~validate"(data) {
        const ctx = {
          common: {
            issues: [],
            async: !!this["~standard"].async
          },
          path: [],
          schemaErrorMap: this._def.errorMap,
          parent: null,
          data,
          parsedType: getParsedType(data)
        };
        if (!this["~standard"].async) {
          try {
            const result = this._parseSync({ data, path: [], parent: ctx });
            return isValid(result) ? {
              value: result.value
            } : {
              issues: ctx.common.issues
            };
          } catch (err) {
            if (err?.message?.toLowerCase()?.includes("encountered")) {
              this["~standard"].async = true;
            }
            ctx.common = {
              issues: [],
              async: true
            };
          }
        }
        return this._parseAsync({ data, path: [], parent: ctx }).then((result) => isValid(result) ? {
          value: result.value
        } : {
          issues: ctx.common.issues
        });
      }
      async parseAsync(data, params) {
        const result = await this.safeParseAsync(data, params);
        if (result.success)
          return result.data;
        throw result.error;
      }
      async safeParseAsync(data, params) {
        const ctx = {
          common: {
            issues: [],
            contextualErrorMap: params?.errorMap,
            async: true
          },
          path: params?.path || [],
          schemaErrorMap: this._def.errorMap,
          parent: null,
          data,
          parsedType: getParsedType(data)
        };
        const maybeAsyncResult = this._parse({ data, path: ctx.path, parent: ctx });
        const result = await (isAsync(maybeAsyncResult) ? maybeAsyncResult : Promise.resolve(maybeAsyncResult));
        return handleResult(ctx, result);
      }
      refine(check, message) {
        const getIssueProperties = (val) => {
          if (typeof message === "string" || typeof message === "undefined") {
            return { message };
          } else if (typeof message === "function") {
            return message(val);
          } else {
            return message;
          }
        };
        return this._refinement((val, ctx) => {
          const result = check(val);
          const setError = () => ctx.addIssue({
            code: ZodIssueCode.custom,
            ...getIssueProperties(val)
          });
          if (typeof Promise !== "undefined" && result instanceof Promise) {
            return result.then((data) => {
              if (!data) {
                setError();
                return false;
              } else {
                return true;
              }
            });
          }
          if (!result) {
            setError();
            return false;
          } else {
            return true;
          }
        });
      }
      refinement(check, refinementData) {
        return this._refinement((val, ctx) => {
          if (!check(val)) {
            ctx.addIssue(typeof refinementData === "function" ? refinementData(val, ctx) : refinementData);
            return false;
          } else {
            return true;
          }
        });
      }
      _refinement(refinement) {
        return new ZodEffects({
          schema: this,
          typeName: ZodFirstPartyTypeKind.ZodEffects,
          effect: { type: "refinement", refinement }
        });
      }
      superRefine(refinement) {
        return this._refinement(refinement);
      }
      constructor(def) {
        this.spa = this.safeParseAsync;
        this._def = def;
        this.parse = this.parse.bind(this);
        this.safeParse = this.safeParse.bind(this);
        this.parseAsync = this.parseAsync.bind(this);
        this.safeParseAsync = this.safeParseAsync.bind(this);
        this.spa = this.spa.bind(this);
        this.refine = this.refine.bind(this);
        this.refinement = this.refinement.bind(this);
        this.superRefine = this.superRefine.bind(this);
        this.optional = this.optional.bind(this);
        this.nullable = this.nullable.bind(this);
        this.nullish = this.nullish.bind(this);
        this.array = this.array.bind(this);
        this.promise = this.promise.bind(this);
        this.or = this.or.bind(this);
        this.and = this.and.bind(this);
        this.transform = this.transform.bind(this);
        this.brand = this.brand.bind(this);
        this.default = this.default.bind(this);
        this.catch = this.catch.bind(this);
        this.describe = this.describe.bind(this);
        this.pipe = this.pipe.bind(this);
        this.readonly = this.readonly.bind(this);
        this.isNullable = this.isNullable.bind(this);
        this.isOptional = this.isOptional.bind(this);
        this["~standard"] = {
          version: 1,
          vendor: "zod",
          validate: (data) => this["~validate"](data)
        };
      }
      optional() {
        return ZodOptional.create(this, this._def);
      }
      nullable() {
        return ZodNullable.create(this, this._def);
      }
      nullish() {
        return this.nullable().optional();
      }
      array() {
        return ZodArray.create(this);
      }
      promise() {
        return ZodPromise.create(this, this._def);
      }
      or(option) {
        return ZodUnion.create([this, option], this._def);
      }
      and(incoming) {
        return ZodIntersection.create(this, incoming, this._def);
      }
      transform(transform) {
        return new ZodEffects({
          ...processCreateParams(this._def),
          schema: this,
          typeName: ZodFirstPartyTypeKind.ZodEffects,
          effect: { type: "transform", transform }
        });
      }
      default(def) {
        const defaultValueFunc = typeof def === "function" ? def : () => def;
        return new ZodDefault({
          ...processCreateParams(this._def),
          innerType: this,
          defaultValue: defaultValueFunc,
          typeName: ZodFirstPartyTypeKind.ZodDefault
        });
      }
      brand() {
        return new ZodBranded({
          typeName: ZodFirstPartyTypeKind.ZodBranded,
          type: this,
          ...processCreateParams(this._def)
        });
      }
      catch(def) {
        const catchValueFunc = typeof def === "function" ? def : () => def;
        return new ZodCatch({
          ...processCreateParams(this._def),
          innerType: this,
          catchValue: catchValueFunc,
          typeName: ZodFirstPartyTypeKind.ZodCatch
        });
      }
      describe(description) {
        const This = this.constructor;
        return new This({
          ...this._def,
          description
        });
      }
      pipe(target) {
        return ZodPipeline.create(this, target);
      }
      readonly() {
        return ZodReadonly.create(this);
      }
      isOptional() {
        return this.safeParse(void 0).success;
      }
      isNullable() {
        return this.safeParse(null).success;
      }
    };
    cuidRegex = /^c[^\s-]{8,}$/i;
    cuid2Regex = /^[0-9a-z]+$/;
    ulidRegex = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
    uuidRegex = /^[0-9a-fA-F]{8}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{12}$/i;
    nanoidRegex = /^[a-z0-9_-]{21}$/i;
    jwtRegex = /^[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]*$/;
    durationRegex = /^[-+]?P(?!$)(?:(?:[-+]?\d+Y)|(?:[-+]?\d+[.,]\d+Y$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:(?:[-+]?\d+W)|(?:[-+]?\d+[.,]\d+W$))?(?:(?:[-+]?\d+D)|(?:[-+]?\d+[.,]\d+D$))?(?:T(?=[\d+-])(?:(?:[-+]?\d+H)|(?:[-+]?\d+[.,]\d+H$))?(?:(?:[-+]?\d+M)|(?:[-+]?\d+[.,]\d+M$))?(?:[-+]?\d+(?:[.,]\d+)?S)?)??$/;
    emailRegex = /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$/i;
    _emojiRegex = `^(\\p{Extended_Pictographic}|\\p{Emoji_Component})+$`;
    ipv4Regex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])$/;
    ipv4CidrRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])\/(3[0-2]|[12]?[0-9])$/;
    ipv6Regex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))$/;
    ipv6CidrRegex = /^(([0-9a-fA-F]{1,4}:){7,7}[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,7}:|([0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|([0-9a-fA-F]{1,4}:){1,5}(:[0-9a-fA-F]{1,4}){1,2}|([0-9a-fA-F]{1,4}:){1,4}(:[0-9a-fA-F]{1,4}){1,3}|([0-9a-fA-F]{1,4}:){1,3}(:[0-9a-fA-F]{1,4}){1,4}|([0-9a-fA-F]{1,4}:){1,2}(:[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:((:[0-9a-fA-F]{1,4}){1,6})|:((:[0-9a-fA-F]{1,4}){1,7}|:)|fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}|::(ffff(:0{1,4}){0,1}:){0,1}((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])|([0-9a-fA-F]{1,4}:){1,4}:((25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])\.){3,3}(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9]))\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$/;
    base64Regex = /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/;
    base64urlRegex = /^([0-9a-zA-Z-_]{4})*(([0-9a-zA-Z-_]{2}(==)?)|([0-9a-zA-Z-_]{3}(=)?))?$/;
    dateRegexSource = `((\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\\d|3[01])|(0[469]|11)-(0[1-9]|[12]\\d|30)|(02)-(0[1-9]|1\\d|2[0-8])))`;
    dateRegex = new RegExp(`^${dateRegexSource}$`);
    ZodString = class _ZodString extends ZodType {
      _parse(input) {
        if (this._def.coerce) {
          input.data = String(input.data);
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.string) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.string,
            received: ctx2.parsedType
          });
          return INVALID;
        }
        const status = new ParseStatus();
        let ctx = void 0;
        for (const check of this._def.checks) {
          if (check.kind === "min") {
            if (input.data.length < check.value) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_small,
                minimum: check.value,
                type: "string",
                inclusive: true,
                exact: false,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "max") {
            if (input.data.length > check.value) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_big,
                maximum: check.value,
                type: "string",
                inclusive: true,
                exact: false,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "length") {
            const tooBig = input.data.length > check.value;
            const tooSmall = input.data.length < check.value;
            if (tooBig || tooSmall) {
              ctx = this._getOrReturnCtx(input, ctx);
              if (tooBig) {
                addIssueToContext(ctx, {
                  code: ZodIssueCode.too_big,
                  maximum: check.value,
                  type: "string",
                  inclusive: true,
                  exact: true,
                  message: check.message
                });
              } else if (tooSmall) {
                addIssueToContext(ctx, {
                  code: ZodIssueCode.too_small,
                  minimum: check.value,
                  type: "string",
                  inclusive: true,
                  exact: true,
                  message: check.message
                });
              }
              status.dirty();
            }
          } else if (check.kind === "email") {
            if (!emailRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "email",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "emoji") {
            if (!emojiRegex) {
              emojiRegex = new RegExp(_emojiRegex, "u");
            }
            if (!emojiRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "emoji",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "uuid") {
            if (!uuidRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "uuid",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "nanoid") {
            if (!nanoidRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "nanoid",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "cuid") {
            if (!cuidRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "cuid",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "cuid2") {
            if (!cuid2Regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "cuid2",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "ulid") {
            if (!ulidRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "ulid",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "url") {
            try {
              new URL(input.data);
            } catch {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "url",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "regex") {
            check.regex.lastIndex = 0;
            const testResult = check.regex.test(input.data);
            if (!testResult) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "regex",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "trim") {
            input.data = input.data.trim();
          } else if (check.kind === "includes") {
            if (!input.data.includes(check.value, check.position)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: { includes: check.value, position: check.position },
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "toLowerCase") {
            input.data = input.data.toLowerCase();
          } else if (check.kind === "toUpperCase") {
            input.data = input.data.toUpperCase();
          } else if (check.kind === "startsWith") {
            if (!input.data.startsWith(check.value)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: { startsWith: check.value },
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "endsWith") {
            if (!input.data.endsWith(check.value)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: { endsWith: check.value },
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "datetime") {
            const regex = datetimeRegex(check);
            if (!regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: "datetime",
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "date") {
            const regex = dateRegex;
            if (!regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: "date",
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "time") {
            const regex = timeRegex(check);
            if (!regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_string,
                validation: "time",
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "duration") {
            if (!durationRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "duration",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "ip") {
            if (!isValidIP(input.data, check.version)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "ip",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "jwt") {
            if (!isValidJWT(input.data, check.alg)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "jwt",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "cidr") {
            if (!isValidCidr(input.data, check.version)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "cidr",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "base64") {
            if (!base64Regex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "base64",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "base64url") {
            if (!base64urlRegex.test(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                validation: "base64url",
                code: ZodIssueCode.invalid_string,
                message: check.message
              });
              status.dirty();
            }
          } else {
            util.assertNever(check);
          }
        }
        return { status: status.value, value: input.data };
      }
      _regex(regex, validation, message) {
        return this.refinement((data) => regex.test(data), {
          validation,
          code: ZodIssueCode.invalid_string,
          ...errorUtil.errToObj(message)
        });
      }
      _addCheck(check) {
        return new _ZodString({
          ...this._def,
          checks: [...this._def.checks, check]
        });
      }
      email(message) {
        return this._addCheck({ kind: "email", ...errorUtil.errToObj(message) });
      }
      url(message) {
        return this._addCheck({ kind: "url", ...errorUtil.errToObj(message) });
      }
      emoji(message) {
        return this._addCheck({ kind: "emoji", ...errorUtil.errToObj(message) });
      }
      uuid(message) {
        return this._addCheck({ kind: "uuid", ...errorUtil.errToObj(message) });
      }
      nanoid(message) {
        return this._addCheck({ kind: "nanoid", ...errorUtil.errToObj(message) });
      }
      cuid(message) {
        return this._addCheck({ kind: "cuid", ...errorUtil.errToObj(message) });
      }
      cuid2(message) {
        return this._addCheck({ kind: "cuid2", ...errorUtil.errToObj(message) });
      }
      ulid(message) {
        return this._addCheck({ kind: "ulid", ...errorUtil.errToObj(message) });
      }
      base64(message) {
        return this._addCheck({ kind: "base64", ...errorUtil.errToObj(message) });
      }
      base64url(message) {
        return this._addCheck({
          kind: "base64url",
          ...errorUtil.errToObj(message)
        });
      }
      jwt(options) {
        return this._addCheck({ kind: "jwt", ...errorUtil.errToObj(options) });
      }
      ip(options) {
        return this._addCheck({ kind: "ip", ...errorUtil.errToObj(options) });
      }
      cidr(options) {
        return this._addCheck({ kind: "cidr", ...errorUtil.errToObj(options) });
      }
      datetime(options) {
        if (typeof options === "string") {
          return this._addCheck({
            kind: "datetime",
            precision: null,
            offset: false,
            local: false,
            message: options
          });
        }
        return this._addCheck({
          kind: "datetime",
          precision: typeof options?.precision === "undefined" ? null : options?.precision,
          offset: options?.offset ?? false,
          local: options?.local ?? false,
          ...errorUtil.errToObj(options?.message)
        });
      }
      date(message) {
        return this._addCheck({ kind: "date", message });
      }
      time(options) {
        if (typeof options === "string") {
          return this._addCheck({
            kind: "time",
            precision: null,
            message: options
          });
        }
        return this._addCheck({
          kind: "time",
          precision: typeof options?.precision === "undefined" ? null : options?.precision,
          ...errorUtil.errToObj(options?.message)
        });
      }
      duration(message) {
        return this._addCheck({ kind: "duration", ...errorUtil.errToObj(message) });
      }
      regex(regex, message) {
        return this._addCheck({
          kind: "regex",
          regex,
          ...errorUtil.errToObj(message)
        });
      }
      includes(value, options) {
        return this._addCheck({
          kind: "includes",
          value,
          position: options?.position,
          ...errorUtil.errToObj(options?.message)
        });
      }
      startsWith(value, message) {
        return this._addCheck({
          kind: "startsWith",
          value,
          ...errorUtil.errToObj(message)
        });
      }
      endsWith(value, message) {
        return this._addCheck({
          kind: "endsWith",
          value,
          ...errorUtil.errToObj(message)
        });
      }
      min(minLength, message) {
        return this._addCheck({
          kind: "min",
          value: minLength,
          ...errorUtil.errToObj(message)
        });
      }
      max(maxLength, message) {
        return this._addCheck({
          kind: "max",
          value: maxLength,
          ...errorUtil.errToObj(message)
        });
      }
      length(len, message) {
        return this._addCheck({
          kind: "length",
          value: len,
          ...errorUtil.errToObj(message)
        });
      }
      /**
       * Equivalent to `.min(1)`
       */
      nonempty(message) {
        return this.min(1, errorUtil.errToObj(message));
      }
      trim() {
        return new _ZodString({
          ...this._def,
          checks: [...this._def.checks, { kind: "trim" }]
        });
      }
      toLowerCase() {
        return new _ZodString({
          ...this._def,
          checks: [...this._def.checks, { kind: "toLowerCase" }]
        });
      }
      toUpperCase() {
        return new _ZodString({
          ...this._def,
          checks: [...this._def.checks, { kind: "toUpperCase" }]
        });
      }
      get isDatetime() {
        return !!this._def.checks.find((ch) => ch.kind === "datetime");
      }
      get isDate() {
        return !!this._def.checks.find((ch) => ch.kind === "date");
      }
      get isTime() {
        return !!this._def.checks.find((ch) => ch.kind === "time");
      }
      get isDuration() {
        return !!this._def.checks.find((ch) => ch.kind === "duration");
      }
      get isEmail() {
        return !!this._def.checks.find((ch) => ch.kind === "email");
      }
      get isURL() {
        return !!this._def.checks.find((ch) => ch.kind === "url");
      }
      get isEmoji() {
        return !!this._def.checks.find((ch) => ch.kind === "emoji");
      }
      get isUUID() {
        return !!this._def.checks.find((ch) => ch.kind === "uuid");
      }
      get isNANOID() {
        return !!this._def.checks.find((ch) => ch.kind === "nanoid");
      }
      get isCUID() {
        return !!this._def.checks.find((ch) => ch.kind === "cuid");
      }
      get isCUID2() {
        return !!this._def.checks.find((ch) => ch.kind === "cuid2");
      }
      get isULID() {
        return !!this._def.checks.find((ch) => ch.kind === "ulid");
      }
      get isIP() {
        return !!this._def.checks.find((ch) => ch.kind === "ip");
      }
      get isCIDR() {
        return !!this._def.checks.find((ch) => ch.kind === "cidr");
      }
      get isBase64() {
        return !!this._def.checks.find((ch) => ch.kind === "base64");
      }
      get isBase64url() {
        return !!this._def.checks.find((ch) => ch.kind === "base64url");
      }
      get minLength() {
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          }
        }
        return min;
      }
      get maxLength() {
        let max = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return max;
      }
    };
    ZodString.create = (params) => {
      return new ZodString({
        checks: [],
        typeName: ZodFirstPartyTypeKind.ZodString,
        coerce: params?.coerce ?? false,
        ...processCreateParams(params)
      });
    };
    ZodNumber = class _ZodNumber extends ZodType {
      constructor() {
        super(...arguments);
        this.min = this.gte;
        this.max = this.lte;
        this.step = this.multipleOf;
      }
      _parse(input) {
        if (this._def.coerce) {
          input.data = Number(input.data);
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.number) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.number,
            received: ctx2.parsedType
          });
          return INVALID;
        }
        let ctx = void 0;
        const status = new ParseStatus();
        for (const check of this._def.checks) {
          if (check.kind === "int") {
            if (!util.isInteger(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.invalid_type,
                expected: "integer",
                received: "float",
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "min") {
            const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
            if (tooSmall) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_small,
                minimum: check.value,
                type: "number",
                inclusive: check.inclusive,
                exact: false,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "max") {
            const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
            if (tooBig) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_big,
                maximum: check.value,
                type: "number",
                inclusive: check.inclusive,
                exact: false,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "multipleOf") {
            if (floatSafeRemainder(input.data, check.value) !== 0) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.not_multiple_of,
                multipleOf: check.value,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "finite") {
            if (!Number.isFinite(input.data)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.not_finite,
                message: check.message
              });
              status.dirty();
            }
          } else {
            util.assertNever(check);
          }
        }
        return { status: status.value, value: input.data };
      }
      gte(value, message) {
        return this.setLimit("min", value, true, errorUtil.toString(message));
      }
      gt(value, message) {
        return this.setLimit("min", value, false, errorUtil.toString(message));
      }
      lte(value, message) {
        return this.setLimit("max", value, true, errorUtil.toString(message));
      }
      lt(value, message) {
        return this.setLimit("max", value, false, errorUtil.toString(message));
      }
      setLimit(kind, value, inclusive, message) {
        return new _ZodNumber({
          ...this._def,
          checks: [
            ...this._def.checks,
            {
              kind,
              value,
              inclusive,
              message: errorUtil.toString(message)
            }
          ]
        });
      }
      _addCheck(check) {
        return new _ZodNumber({
          ...this._def,
          checks: [...this._def.checks, check]
        });
      }
      int(message) {
        return this._addCheck({
          kind: "int",
          message: errorUtil.toString(message)
        });
      }
      positive(message) {
        return this._addCheck({
          kind: "min",
          value: 0,
          inclusive: false,
          message: errorUtil.toString(message)
        });
      }
      negative(message) {
        return this._addCheck({
          kind: "max",
          value: 0,
          inclusive: false,
          message: errorUtil.toString(message)
        });
      }
      nonpositive(message) {
        return this._addCheck({
          kind: "max",
          value: 0,
          inclusive: true,
          message: errorUtil.toString(message)
        });
      }
      nonnegative(message) {
        return this._addCheck({
          kind: "min",
          value: 0,
          inclusive: true,
          message: errorUtil.toString(message)
        });
      }
      multipleOf(value, message) {
        return this._addCheck({
          kind: "multipleOf",
          value,
          message: errorUtil.toString(message)
        });
      }
      finite(message) {
        return this._addCheck({
          kind: "finite",
          message: errorUtil.toString(message)
        });
      }
      safe(message) {
        return this._addCheck({
          kind: "min",
          inclusive: true,
          value: Number.MIN_SAFE_INTEGER,
          message: errorUtil.toString(message)
        })._addCheck({
          kind: "max",
          inclusive: true,
          value: Number.MAX_SAFE_INTEGER,
          message: errorUtil.toString(message)
        });
      }
      get minValue() {
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          }
        }
        return min;
      }
      get maxValue() {
        let max = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return max;
      }
      get isInt() {
        return !!this._def.checks.find((ch) => ch.kind === "int" || ch.kind === "multipleOf" && util.isInteger(ch.value));
      }
      get isFinite() {
        let max = null;
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "finite" || ch.kind === "int" || ch.kind === "multipleOf") {
            return true;
          } else if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          } else if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return Number.isFinite(min) && Number.isFinite(max);
      }
    };
    ZodNumber.create = (params) => {
      return new ZodNumber({
        checks: [],
        typeName: ZodFirstPartyTypeKind.ZodNumber,
        coerce: params?.coerce || false,
        ...processCreateParams(params)
      });
    };
    ZodBigInt = class _ZodBigInt extends ZodType {
      constructor() {
        super(...arguments);
        this.min = this.gte;
        this.max = this.lte;
      }
      _parse(input) {
        if (this._def.coerce) {
          try {
            input.data = BigInt(input.data);
          } catch {
            return this._getInvalidInput(input);
          }
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.bigint) {
          return this._getInvalidInput(input);
        }
        let ctx = void 0;
        const status = new ParseStatus();
        for (const check of this._def.checks) {
          if (check.kind === "min") {
            const tooSmall = check.inclusive ? input.data < check.value : input.data <= check.value;
            if (tooSmall) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_small,
                type: "bigint",
                minimum: check.value,
                inclusive: check.inclusive,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "max") {
            const tooBig = check.inclusive ? input.data > check.value : input.data >= check.value;
            if (tooBig) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_big,
                type: "bigint",
                maximum: check.value,
                inclusive: check.inclusive,
                message: check.message
              });
              status.dirty();
            }
          } else if (check.kind === "multipleOf") {
            if (input.data % check.value !== BigInt(0)) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.not_multiple_of,
                multipleOf: check.value,
                message: check.message
              });
              status.dirty();
            }
          } else {
            util.assertNever(check);
          }
        }
        return { status: status.value, value: input.data };
      }
      _getInvalidInput(input) {
        const ctx = this._getOrReturnCtx(input);
        addIssueToContext(ctx, {
          code: ZodIssueCode.invalid_type,
          expected: ZodParsedType.bigint,
          received: ctx.parsedType
        });
        return INVALID;
      }
      gte(value, message) {
        return this.setLimit("min", value, true, errorUtil.toString(message));
      }
      gt(value, message) {
        return this.setLimit("min", value, false, errorUtil.toString(message));
      }
      lte(value, message) {
        return this.setLimit("max", value, true, errorUtil.toString(message));
      }
      lt(value, message) {
        return this.setLimit("max", value, false, errorUtil.toString(message));
      }
      setLimit(kind, value, inclusive, message) {
        return new _ZodBigInt({
          ...this._def,
          checks: [
            ...this._def.checks,
            {
              kind,
              value,
              inclusive,
              message: errorUtil.toString(message)
            }
          ]
        });
      }
      _addCheck(check) {
        return new _ZodBigInt({
          ...this._def,
          checks: [...this._def.checks, check]
        });
      }
      positive(message) {
        return this._addCheck({
          kind: "min",
          value: BigInt(0),
          inclusive: false,
          message: errorUtil.toString(message)
        });
      }
      negative(message) {
        return this._addCheck({
          kind: "max",
          value: BigInt(0),
          inclusive: false,
          message: errorUtil.toString(message)
        });
      }
      nonpositive(message) {
        return this._addCheck({
          kind: "max",
          value: BigInt(0),
          inclusive: true,
          message: errorUtil.toString(message)
        });
      }
      nonnegative(message) {
        return this._addCheck({
          kind: "min",
          value: BigInt(0),
          inclusive: true,
          message: errorUtil.toString(message)
        });
      }
      multipleOf(value, message) {
        return this._addCheck({
          kind: "multipleOf",
          value,
          message: errorUtil.toString(message)
        });
      }
      get minValue() {
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          }
        }
        return min;
      }
      get maxValue() {
        let max = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return max;
      }
    };
    ZodBigInt.create = (params) => {
      return new ZodBigInt({
        checks: [],
        typeName: ZodFirstPartyTypeKind.ZodBigInt,
        coerce: params?.coerce ?? false,
        ...processCreateParams(params)
      });
    };
    ZodBoolean = class extends ZodType {
      _parse(input) {
        if (this._def.coerce) {
          input.data = Boolean(input.data);
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.boolean) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.boolean,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodBoolean.create = (params) => {
      return new ZodBoolean({
        typeName: ZodFirstPartyTypeKind.ZodBoolean,
        coerce: params?.coerce || false,
        ...processCreateParams(params)
      });
    };
    ZodDate = class _ZodDate extends ZodType {
      _parse(input) {
        if (this._def.coerce) {
          input.data = new Date(input.data);
        }
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.date) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.date,
            received: ctx2.parsedType
          });
          return INVALID;
        }
        if (Number.isNaN(input.data.getTime())) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_date
          });
          return INVALID;
        }
        const status = new ParseStatus();
        let ctx = void 0;
        for (const check of this._def.checks) {
          if (check.kind === "min") {
            if (input.data.getTime() < check.value) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_small,
                message: check.message,
                inclusive: true,
                exact: false,
                minimum: check.value,
                type: "date"
              });
              status.dirty();
            }
          } else if (check.kind === "max") {
            if (input.data.getTime() > check.value) {
              ctx = this._getOrReturnCtx(input, ctx);
              addIssueToContext(ctx, {
                code: ZodIssueCode.too_big,
                message: check.message,
                inclusive: true,
                exact: false,
                maximum: check.value,
                type: "date"
              });
              status.dirty();
            }
          } else {
            util.assertNever(check);
          }
        }
        return {
          status: status.value,
          value: new Date(input.data.getTime())
        };
      }
      _addCheck(check) {
        return new _ZodDate({
          ...this._def,
          checks: [...this._def.checks, check]
        });
      }
      min(minDate, message) {
        return this._addCheck({
          kind: "min",
          value: minDate.getTime(),
          message: errorUtil.toString(message)
        });
      }
      max(maxDate, message) {
        return this._addCheck({
          kind: "max",
          value: maxDate.getTime(),
          message: errorUtil.toString(message)
        });
      }
      get minDate() {
        let min = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "min") {
            if (min === null || ch.value > min)
              min = ch.value;
          }
        }
        return min != null ? new Date(min) : null;
      }
      get maxDate() {
        let max = null;
        for (const ch of this._def.checks) {
          if (ch.kind === "max") {
            if (max === null || ch.value < max)
              max = ch.value;
          }
        }
        return max != null ? new Date(max) : null;
      }
    };
    ZodDate.create = (params) => {
      return new ZodDate({
        checks: [],
        coerce: params?.coerce || false,
        typeName: ZodFirstPartyTypeKind.ZodDate,
        ...processCreateParams(params)
      });
    };
    ZodSymbol = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.symbol) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.symbol,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodSymbol.create = (params) => {
      return new ZodSymbol({
        typeName: ZodFirstPartyTypeKind.ZodSymbol,
        ...processCreateParams(params)
      });
    };
    ZodUndefined = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.undefined) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.undefined,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodUndefined.create = (params) => {
      return new ZodUndefined({
        typeName: ZodFirstPartyTypeKind.ZodUndefined,
        ...processCreateParams(params)
      });
    };
    ZodNull = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.null) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.null,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodNull.create = (params) => {
      return new ZodNull({
        typeName: ZodFirstPartyTypeKind.ZodNull,
        ...processCreateParams(params)
      });
    };
    ZodAny = class extends ZodType {
      constructor() {
        super(...arguments);
        this._any = true;
      }
      _parse(input) {
        return OK(input.data);
      }
    };
    ZodAny.create = (params) => {
      return new ZodAny({
        typeName: ZodFirstPartyTypeKind.ZodAny,
        ...processCreateParams(params)
      });
    };
    ZodUnknown = class extends ZodType {
      constructor() {
        super(...arguments);
        this._unknown = true;
      }
      _parse(input) {
        return OK(input.data);
      }
    };
    ZodUnknown.create = (params) => {
      return new ZodUnknown({
        typeName: ZodFirstPartyTypeKind.ZodUnknown,
        ...processCreateParams(params)
      });
    };
    ZodNever = class extends ZodType {
      _parse(input) {
        const ctx = this._getOrReturnCtx(input);
        addIssueToContext(ctx, {
          code: ZodIssueCode.invalid_type,
          expected: ZodParsedType.never,
          received: ctx.parsedType
        });
        return INVALID;
      }
    };
    ZodNever.create = (params) => {
      return new ZodNever({
        typeName: ZodFirstPartyTypeKind.ZodNever,
        ...processCreateParams(params)
      });
    };
    ZodVoid = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.undefined) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.void,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return OK(input.data);
      }
    };
    ZodVoid.create = (params) => {
      return new ZodVoid({
        typeName: ZodFirstPartyTypeKind.ZodVoid,
        ...processCreateParams(params)
      });
    };
    ZodArray = class _ZodArray extends ZodType {
      _parse(input) {
        const { ctx, status } = this._processInputParams(input);
        const def = this._def;
        if (ctx.parsedType !== ZodParsedType.array) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.array,
            received: ctx.parsedType
          });
          return INVALID;
        }
        if (def.exactLength !== null) {
          const tooBig = ctx.data.length > def.exactLength.value;
          const tooSmall = ctx.data.length < def.exactLength.value;
          if (tooBig || tooSmall) {
            addIssueToContext(ctx, {
              code: tooBig ? ZodIssueCode.too_big : ZodIssueCode.too_small,
              minimum: tooSmall ? def.exactLength.value : void 0,
              maximum: tooBig ? def.exactLength.value : void 0,
              type: "array",
              inclusive: true,
              exact: true,
              message: def.exactLength.message
            });
            status.dirty();
          }
        }
        if (def.minLength !== null) {
          if (ctx.data.length < def.minLength.value) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_small,
              minimum: def.minLength.value,
              type: "array",
              inclusive: true,
              exact: false,
              message: def.minLength.message
            });
            status.dirty();
          }
        }
        if (def.maxLength !== null) {
          if (ctx.data.length > def.maxLength.value) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_big,
              maximum: def.maxLength.value,
              type: "array",
              inclusive: true,
              exact: false,
              message: def.maxLength.message
            });
            status.dirty();
          }
        }
        if (ctx.common.async) {
          return Promise.all([...ctx.data].map((item, i) => {
            return def.type._parseAsync(new ParseInputLazyPath(ctx, item, ctx.path, i));
          })).then((result2) => {
            return ParseStatus.mergeArray(status, result2);
          });
        }
        const result = [...ctx.data].map((item, i) => {
          return def.type._parseSync(new ParseInputLazyPath(ctx, item, ctx.path, i));
        });
        return ParseStatus.mergeArray(status, result);
      }
      get element() {
        return this._def.type;
      }
      min(minLength, message) {
        return new _ZodArray({
          ...this._def,
          minLength: { value: minLength, message: errorUtil.toString(message) }
        });
      }
      max(maxLength, message) {
        return new _ZodArray({
          ...this._def,
          maxLength: { value: maxLength, message: errorUtil.toString(message) }
        });
      }
      length(len, message) {
        return new _ZodArray({
          ...this._def,
          exactLength: { value: len, message: errorUtil.toString(message) }
        });
      }
      nonempty(message) {
        return this.min(1, message);
      }
    };
    ZodArray.create = (schema, params) => {
      return new ZodArray({
        type: schema,
        minLength: null,
        maxLength: null,
        exactLength: null,
        typeName: ZodFirstPartyTypeKind.ZodArray,
        ...processCreateParams(params)
      });
    };
    ZodObject = class _ZodObject extends ZodType {
      constructor() {
        super(...arguments);
        this._cached = null;
        this.nonstrict = this.passthrough;
        this.augment = this.extend;
      }
      _getCached() {
        if (this._cached !== null)
          return this._cached;
        const shape = this._def.shape();
        const keys = util.objectKeys(shape);
        this._cached = { shape, keys };
        return this._cached;
      }
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.object) {
          const ctx2 = this._getOrReturnCtx(input);
          addIssueToContext(ctx2, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.object,
            received: ctx2.parsedType
          });
          return INVALID;
        }
        const { status, ctx } = this._processInputParams(input);
        const { shape, keys: shapeKeys } = this._getCached();
        const extraKeys = [];
        if (!(this._def.catchall instanceof ZodNever && this._def.unknownKeys === "strip")) {
          for (const key in ctx.data) {
            if (!shapeKeys.includes(key)) {
              extraKeys.push(key);
            }
          }
        }
        const pairs = [];
        for (const key of shapeKeys) {
          const keyValidator = shape[key];
          const value = ctx.data[key];
          pairs.push({
            key: { status: "valid", value: key },
            value: keyValidator._parse(new ParseInputLazyPath(ctx, value, ctx.path, key)),
            alwaysSet: key in ctx.data
          });
        }
        if (this._def.catchall instanceof ZodNever) {
          const unknownKeys = this._def.unknownKeys;
          if (unknownKeys === "passthrough") {
            for (const key of extraKeys) {
              pairs.push({
                key: { status: "valid", value: key },
                value: { status: "valid", value: ctx.data[key] }
              });
            }
          } else if (unknownKeys === "strict") {
            if (extraKeys.length > 0) {
              addIssueToContext(ctx, {
                code: ZodIssueCode.unrecognized_keys,
                keys: extraKeys
              });
              status.dirty();
            }
          } else if (unknownKeys === "strip") {
          } else {
            throw new Error(`Internal ZodObject error: invalid unknownKeys value.`);
          }
        } else {
          const catchall = this._def.catchall;
          for (const key of extraKeys) {
            const value = ctx.data[key];
            pairs.push({
              key: { status: "valid", value: key },
              value: catchall._parse(
                new ParseInputLazyPath(ctx, value, ctx.path, key)
                //, ctx.child(key), value, getParsedType(value)
              ),
              alwaysSet: key in ctx.data
            });
          }
        }
        if (ctx.common.async) {
          return Promise.resolve().then(async () => {
            const syncPairs = [];
            for (const pair of pairs) {
              const key = await pair.key;
              const value = await pair.value;
              syncPairs.push({
                key,
                value,
                alwaysSet: pair.alwaysSet
              });
            }
            return syncPairs;
          }).then((syncPairs) => {
            return ParseStatus.mergeObjectSync(status, syncPairs);
          });
        } else {
          return ParseStatus.mergeObjectSync(status, pairs);
        }
      }
      get shape() {
        return this._def.shape();
      }
      strict(message) {
        errorUtil.errToObj;
        return new _ZodObject({
          ...this._def,
          unknownKeys: "strict",
          ...message !== void 0 ? {
            errorMap: (issue, ctx) => {
              const defaultError = this._def.errorMap?.(issue, ctx).message ?? ctx.defaultError;
              if (issue.code === "unrecognized_keys")
                return {
                  message: errorUtil.errToObj(message).message ?? defaultError
                };
              return {
                message: defaultError
              };
            }
          } : {}
        });
      }
      strip() {
        return new _ZodObject({
          ...this._def,
          unknownKeys: "strip"
        });
      }
      passthrough() {
        return new _ZodObject({
          ...this._def,
          unknownKeys: "passthrough"
        });
      }
      // const AugmentFactory =
      //   <Def extends ZodObjectDef>(def: Def) =>
      //   <Augmentation extends ZodRawShape>(
      //     augmentation: Augmentation
      //   ): ZodObject<
      //     extendShape<ReturnType<Def["shape"]>, Augmentation>,
      //     Def["unknownKeys"],
      //     Def["catchall"]
      //   > => {
      //     return new ZodObject({
      //       ...def,
      //       shape: () => ({
      //         ...def.shape(),
      //         ...augmentation,
      //       }),
      //     }) as any;
      //   };
      extend(augmentation) {
        return new _ZodObject({
          ...this._def,
          shape: () => ({
            ...this._def.shape(),
            ...augmentation
          })
        });
      }
      /**
       * Prior to zod@1.0.12 there was a bug in the
       * inferred type of merged objects. Please
       * upgrade if you are experiencing issues.
       */
      merge(merging) {
        const merged = new _ZodObject({
          unknownKeys: merging._def.unknownKeys,
          catchall: merging._def.catchall,
          shape: () => ({
            ...this._def.shape(),
            ...merging._def.shape()
          }),
          typeName: ZodFirstPartyTypeKind.ZodObject
        });
        return merged;
      }
      // merge<
      //   Incoming extends AnyZodObject,
      //   Augmentation extends Incoming["shape"],
      //   NewOutput extends {
      //     [k in keyof Augmentation | keyof Output]: k extends keyof Augmentation
      //       ? Augmentation[k]["_output"]
      //       : k extends keyof Output
      //       ? Output[k]
      //       : never;
      //   },
      //   NewInput extends {
      //     [k in keyof Augmentation | keyof Input]: k extends keyof Augmentation
      //       ? Augmentation[k]["_input"]
      //       : k extends keyof Input
      //       ? Input[k]
      //       : never;
      //   }
      // >(
      //   merging: Incoming
      // ): ZodObject<
      //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
      //   Incoming["_def"]["unknownKeys"],
      //   Incoming["_def"]["catchall"],
      //   NewOutput,
      //   NewInput
      // > {
      //   const merged: any = new ZodObject({
      //     unknownKeys: merging._def.unknownKeys,
      //     catchall: merging._def.catchall,
      //     shape: () =>
      //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
      //     typeName: ZodFirstPartyTypeKind.ZodObject,
      //   }) as any;
      //   return merged;
      // }
      setKey(key, schema) {
        return this.augment({ [key]: schema });
      }
      // merge<Incoming extends AnyZodObject>(
      //   merging: Incoming
      // ): //ZodObject<T & Incoming["_shape"], UnknownKeys, Catchall> = (merging) => {
      // ZodObject<
      //   extendShape<T, ReturnType<Incoming["_def"]["shape"]>>,
      //   Incoming["_def"]["unknownKeys"],
      //   Incoming["_def"]["catchall"]
      // > {
      //   // const mergedShape = objectUtil.mergeShapes(
      //   //   this._def.shape(),
      //   //   merging._def.shape()
      //   // );
      //   const merged: any = new ZodObject({
      //     unknownKeys: merging._def.unknownKeys,
      //     catchall: merging._def.catchall,
      //     shape: () =>
      //       objectUtil.mergeShapes(this._def.shape(), merging._def.shape()),
      //     typeName: ZodFirstPartyTypeKind.ZodObject,
      //   }) as any;
      //   return merged;
      // }
      catchall(index) {
        return new _ZodObject({
          ...this._def,
          catchall: index
        });
      }
      pick(mask) {
        const shape = {};
        for (const key of util.objectKeys(mask)) {
          if (mask[key] && this.shape[key]) {
            shape[key] = this.shape[key];
          }
        }
        return new _ZodObject({
          ...this._def,
          shape: () => shape
        });
      }
      omit(mask) {
        const shape = {};
        for (const key of util.objectKeys(this.shape)) {
          if (!mask[key]) {
            shape[key] = this.shape[key];
          }
        }
        return new _ZodObject({
          ...this._def,
          shape: () => shape
        });
      }
      /**
       * @deprecated
       */
      deepPartial() {
        return deepPartialify(this);
      }
      partial(mask) {
        const newShape = {};
        for (const key of util.objectKeys(this.shape)) {
          const fieldSchema = this.shape[key];
          if (mask && !mask[key]) {
            newShape[key] = fieldSchema;
          } else {
            newShape[key] = fieldSchema.optional();
          }
        }
        return new _ZodObject({
          ...this._def,
          shape: () => newShape
        });
      }
      required(mask) {
        const newShape = {};
        for (const key of util.objectKeys(this.shape)) {
          if (mask && !mask[key]) {
            newShape[key] = this.shape[key];
          } else {
            const fieldSchema = this.shape[key];
            let newField = fieldSchema;
            while (newField instanceof ZodOptional) {
              newField = newField._def.innerType;
            }
            newShape[key] = newField;
          }
        }
        return new _ZodObject({
          ...this._def,
          shape: () => newShape
        });
      }
      keyof() {
        return createZodEnum(util.objectKeys(this.shape));
      }
    };
    ZodObject.create = (shape, params) => {
      return new ZodObject({
        shape: () => shape,
        unknownKeys: "strip",
        catchall: ZodNever.create(),
        typeName: ZodFirstPartyTypeKind.ZodObject,
        ...processCreateParams(params)
      });
    };
    ZodObject.strictCreate = (shape, params) => {
      return new ZodObject({
        shape: () => shape,
        unknownKeys: "strict",
        catchall: ZodNever.create(),
        typeName: ZodFirstPartyTypeKind.ZodObject,
        ...processCreateParams(params)
      });
    };
    ZodObject.lazycreate = (shape, params) => {
      return new ZodObject({
        shape,
        unknownKeys: "strip",
        catchall: ZodNever.create(),
        typeName: ZodFirstPartyTypeKind.ZodObject,
        ...processCreateParams(params)
      });
    };
    ZodUnion = class extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        const options = this._def.options;
        function handleResults(results) {
          for (const result of results) {
            if (result.result.status === "valid") {
              return result.result;
            }
          }
          for (const result of results) {
            if (result.result.status === "dirty") {
              ctx.common.issues.push(...result.ctx.common.issues);
              return result.result;
            }
          }
          const unionErrors = results.map((result) => new ZodError(result.ctx.common.issues));
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_union,
            unionErrors
          });
          return INVALID;
        }
        if (ctx.common.async) {
          return Promise.all(options.map(async (option) => {
            const childCtx = {
              ...ctx,
              common: {
                ...ctx.common,
                issues: []
              },
              parent: null
            };
            return {
              result: await option._parseAsync({
                data: ctx.data,
                path: ctx.path,
                parent: childCtx
              }),
              ctx: childCtx
            };
          })).then(handleResults);
        } else {
          let dirty = void 0;
          const issues = [];
          for (const option of options) {
            const childCtx = {
              ...ctx,
              common: {
                ...ctx.common,
                issues: []
              },
              parent: null
            };
            const result = option._parseSync({
              data: ctx.data,
              path: ctx.path,
              parent: childCtx
            });
            if (result.status === "valid") {
              return result;
            } else if (result.status === "dirty" && !dirty) {
              dirty = { result, ctx: childCtx };
            }
            if (childCtx.common.issues.length) {
              issues.push(childCtx.common.issues);
            }
          }
          if (dirty) {
            ctx.common.issues.push(...dirty.ctx.common.issues);
            return dirty.result;
          }
          const unionErrors = issues.map((issues2) => new ZodError(issues2));
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_union,
            unionErrors
          });
          return INVALID;
        }
      }
      get options() {
        return this._def.options;
      }
    };
    ZodUnion.create = (types, params) => {
      return new ZodUnion({
        options: types,
        typeName: ZodFirstPartyTypeKind.ZodUnion,
        ...processCreateParams(params)
      });
    };
    getDiscriminator = (type) => {
      if (type instanceof ZodLazy) {
        return getDiscriminator(type.schema);
      } else if (type instanceof ZodEffects) {
        return getDiscriminator(type.innerType());
      } else if (type instanceof ZodLiteral) {
        return [type.value];
      } else if (type instanceof ZodEnum) {
        return type.options;
      } else if (type instanceof ZodNativeEnum) {
        return util.objectValues(type.enum);
      } else if (type instanceof ZodDefault) {
        return getDiscriminator(type._def.innerType);
      } else if (type instanceof ZodUndefined) {
        return [void 0];
      } else if (type instanceof ZodNull) {
        return [null];
      } else if (type instanceof ZodOptional) {
        return [void 0, ...getDiscriminator(type.unwrap())];
      } else if (type instanceof ZodNullable) {
        return [null, ...getDiscriminator(type.unwrap())];
      } else if (type instanceof ZodBranded) {
        return getDiscriminator(type.unwrap());
      } else if (type instanceof ZodReadonly) {
        return getDiscriminator(type.unwrap());
      } else if (type instanceof ZodCatch) {
        return getDiscriminator(type._def.innerType);
      } else {
        return [];
      }
    };
    ZodDiscriminatedUnion = class _ZodDiscriminatedUnion extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.object) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.object,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const discriminator = this.discriminator;
        const discriminatorValue = ctx.data[discriminator];
        const option = this.optionsMap.get(discriminatorValue);
        if (!option) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_union_discriminator,
            options: Array.from(this.optionsMap.keys()),
            path: [discriminator]
          });
          return INVALID;
        }
        if (ctx.common.async) {
          return option._parseAsync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          });
        } else {
          return option._parseSync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          });
        }
      }
      get discriminator() {
        return this._def.discriminator;
      }
      get options() {
        return this._def.options;
      }
      get optionsMap() {
        return this._def.optionsMap;
      }
      /**
       * The constructor of the discriminated union schema. Its behaviour is very similar to that of the normal z.union() constructor.
       * However, it only allows a union of objects, all of which need to share a discriminator property. This property must
       * have a different value for each object in the union.
       * @param discriminator the name of the discriminator property
       * @param types an array of object schemas
       * @param params
       */
      static create(discriminator, options, params) {
        const optionsMap = /* @__PURE__ */ new Map();
        for (const type of options) {
          const discriminatorValues = getDiscriminator(type.shape[discriminator]);
          if (!discriminatorValues.length) {
            throw new Error(`A discriminator value for key \`${discriminator}\` could not be extracted from all schema options`);
          }
          for (const value of discriminatorValues) {
            if (optionsMap.has(value)) {
              throw new Error(`Discriminator property ${String(discriminator)} has duplicate value ${String(value)}`);
            }
            optionsMap.set(value, type);
          }
        }
        return new _ZodDiscriminatedUnion({
          typeName: ZodFirstPartyTypeKind.ZodDiscriminatedUnion,
          discriminator,
          options,
          optionsMap,
          ...processCreateParams(params)
        });
      }
    };
    ZodIntersection = class extends ZodType {
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        const handleParsed = (parsedLeft, parsedRight) => {
          if (isAborted(parsedLeft) || isAborted(parsedRight)) {
            return INVALID;
          }
          const merged = mergeValues(parsedLeft.value, parsedRight.value);
          if (!merged.valid) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.invalid_intersection_types
            });
            return INVALID;
          }
          if (isDirty(parsedLeft) || isDirty(parsedRight)) {
            status.dirty();
          }
          return { status: status.value, value: merged.data };
        };
        if (ctx.common.async) {
          return Promise.all([
            this._def.left._parseAsync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            }),
            this._def.right._parseAsync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            })
          ]).then(([left, right]) => handleParsed(left, right));
        } else {
          return handleParsed(this._def.left._parseSync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          }), this._def.right._parseSync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          }));
        }
      }
    };
    ZodIntersection.create = (left, right, params) => {
      return new ZodIntersection({
        left,
        right,
        typeName: ZodFirstPartyTypeKind.ZodIntersection,
        ...processCreateParams(params)
      });
    };
    ZodTuple = class _ZodTuple extends ZodType {
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.array) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.array,
            received: ctx.parsedType
          });
          return INVALID;
        }
        if (ctx.data.length < this._def.items.length) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_small,
            minimum: this._def.items.length,
            inclusive: true,
            exact: false,
            type: "array"
          });
          return INVALID;
        }
        const rest = this._def.rest;
        if (!rest && ctx.data.length > this._def.items.length) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.too_big,
            maximum: this._def.items.length,
            inclusive: true,
            exact: false,
            type: "array"
          });
          status.dirty();
        }
        const items = [...ctx.data].map((item, itemIndex) => {
          const schema = this._def.items[itemIndex] || this._def.rest;
          if (!schema)
            return null;
          return schema._parse(new ParseInputLazyPath(ctx, item, ctx.path, itemIndex));
        }).filter((x) => !!x);
        if (ctx.common.async) {
          return Promise.all(items).then((results) => {
            return ParseStatus.mergeArray(status, results);
          });
        } else {
          return ParseStatus.mergeArray(status, items);
        }
      }
      get items() {
        return this._def.items;
      }
      rest(rest) {
        return new _ZodTuple({
          ...this._def,
          rest
        });
      }
    };
    ZodTuple.create = (schemas, params) => {
      if (!Array.isArray(schemas)) {
        throw new Error("You must pass an array of schemas to z.tuple([ ... ])");
      }
      return new ZodTuple({
        items: schemas,
        typeName: ZodFirstPartyTypeKind.ZodTuple,
        rest: null,
        ...processCreateParams(params)
      });
    };
    ZodRecord = class _ZodRecord extends ZodType {
      get keySchema() {
        return this._def.keyType;
      }
      get valueSchema() {
        return this._def.valueType;
      }
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.object) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.object,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const pairs = [];
        const keyType = this._def.keyType;
        const valueType = this._def.valueType;
        for (const key in ctx.data) {
          pairs.push({
            key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, key)),
            value: valueType._parse(new ParseInputLazyPath(ctx, ctx.data[key], ctx.path, key)),
            alwaysSet: key in ctx.data
          });
        }
        if (ctx.common.async) {
          return ParseStatus.mergeObjectAsync(status, pairs);
        } else {
          return ParseStatus.mergeObjectSync(status, pairs);
        }
      }
      get element() {
        return this._def.valueType;
      }
      static create(first, second, third) {
        if (second instanceof ZodType) {
          return new _ZodRecord({
            keyType: first,
            valueType: second,
            typeName: ZodFirstPartyTypeKind.ZodRecord,
            ...processCreateParams(third)
          });
        }
        return new _ZodRecord({
          keyType: ZodString.create(),
          valueType: first,
          typeName: ZodFirstPartyTypeKind.ZodRecord,
          ...processCreateParams(second)
        });
      }
    };
    ZodMap = class extends ZodType {
      get keySchema() {
        return this._def.keyType;
      }
      get valueSchema() {
        return this._def.valueType;
      }
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.map) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.map,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const keyType = this._def.keyType;
        const valueType = this._def.valueType;
        const pairs = [...ctx.data.entries()].map(([key, value], index) => {
          return {
            key: keyType._parse(new ParseInputLazyPath(ctx, key, ctx.path, [index, "key"])),
            value: valueType._parse(new ParseInputLazyPath(ctx, value, ctx.path, [index, "value"]))
          };
        });
        if (ctx.common.async) {
          const finalMap = /* @__PURE__ */ new Map();
          return Promise.resolve().then(async () => {
            for (const pair of pairs) {
              const key = await pair.key;
              const value = await pair.value;
              if (key.status === "aborted" || value.status === "aborted") {
                return INVALID;
              }
              if (key.status === "dirty" || value.status === "dirty") {
                status.dirty();
              }
              finalMap.set(key.value, value.value);
            }
            return { status: status.value, value: finalMap };
          });
        } else {
          const finalMap = /* @__PURE__ */ new Map();
          for (const pair of pairs) {
            const key = pair.key;
            const value = pair.value;
            if (key.status === "aborted" || value.status === "aborted") {
              return INVALID;
            }
            if (key.status === "dirty" || value.status === "dirty") {
              status.dirty();
            }
            finalMap.set(key.value, value.value);
          }
          return { status: status.value, value: finalMap };
        }
      }
    };
    ZodMap.create = (keyType, valueType, params) => {
      return new ZodMap({
        valueType,
        keyType,
        typeName: ZodFirstPartyTypeKind.ZodMap,
        ...processCreateParams(params)
      });
    };
    ZodSet = class _ZodSet extends ZodType {
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.set) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.set,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const def = this._def;
        if (def.minSize !== null) {
          if (ctx.data.size < def.minSize.value) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_small,
              minimum: def.minSize.value,
              type: "set",
              inclusive: true,
              exact: false,
              message: def.minSize.message
            });
            status.dirty();
          }
        }
        if (def.maxSize !== null) {
          if (ctx.data.size > def.maxSize.value) {
            addIssueToContext(ctx, {
              code: ZodIssueCode.too_big,
              maximum: def.maxSize.value,
              type: "set",
              inclusive: true,
              exact: false,
              message: def.maxSize.message
            });
            status.dirty();
          }
        }
        const valueType = this._def.valueType;
        function finalizeSet(elements2) {
          const parsedSet = /* @__PURE__ */ new Set();
          for (const element of elements2) {
            if (element.status === "aborted")
              return INVALID;
            if (element.status === "dirty")
              status.dirty();
            parsedSet.add(element.value);
          }
          return { status: status.value, value: parsedSet };
        }
        const elements = [...ctx.data.values()].map((item, i) => valueType._parse(new ParseInputLazyPath(ctx, item, ctx.path, i)));
        if (ctx.common.async) {
          return Promise.all(elements).then((elements2) => finalizeSet(elements2));
        } else {
          return finalizeSet(elements);
        }
      }
      min(minSize, message) {
        return new _ZodSet({
          ...this._def,
          minSize: { value: minSize, message: errorUtil.toString(message) }
        });
      }
      max(maxSize, message) {
        return new _ZodSet({
          ...this._def,
          maxSize: { value: maxSize, message: errorUtil.toString(message) }
        });
      }
      size(size, message) {
        return this.min(size, message).max(size, message);
      }
      nonempty(message) {
        return this.min(1, message);
      }
    };
    ZodSet.create = (valueType, params) => {
      return new ZodSet({
        valueType,
        minSize: null,
        maxSize: null,
        typeName: ZodFirstPartyTypeKind.ZodSet,
        ...processCreateParams(params)
      });
    };
    ZodFunction = class _ZodFunction extends ZodType {
      constructor() {
        super(...arguments);
        this.validate = this.implement;
      }
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.function) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.function,
            received: ctx.parsedType
          });
          return INVALID;
        }
        function makeArgsIssue(args, error) {
          return makeIssue({
            data: args,
            path: ctx.path,
            errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
            issueData: {
              code: ZodIssueCode.invalid_arguments,
              argumentsError: error
            }
          });
        }
        function makeReturnsIssue(returns, error) {
          return makeIssue({
            data: returns,
            path: ctx.path,
            errorMaps: [ctx.common.contextualErrorMap, ctx.schemaErrorMap, getErrorMap(), en_default].filter((x) => !!x),
            issueData: {
              code: ZodIssueCode.invalid_return_type,
              returnTypeError: error
            }
          });
        }
        const params = { errorMap: ctx.common.contextualErrorMap };
        const fn = ctx.data;
        if (this._def.returns instanceof ZodPromise) {
          const me = this;
          return OK(async function(...args) {
            const error = new ZodError([]);
            const parsedArgs = await me._def.args.parseAsync(args, params).catch((e) => {
              error.addIssue(makeArgsIssue(args, e));
              throw error;
            });
            const result = await Reflect.apply(fn, this, parsedArgs);
            const parsedReturns = await me._def.returns._def.type.parseAsync(result, params).catch((e) => {
              error.addIssue(makeReturnsIssue(result, e));
              throw error;
            });
            return parsedReturns;
          });
        } else {
          const me = this;
          return OK(function(...args) {
            const parsedArgs = me._def.args.safeParse(args, params);
            if (!parsedArgs.success) {
              throw new ZodError([makeArgsIssue(args, parsedArgs.error)]);
            }
            const result = Reflect.apply(fn, this, parsedArgs.data);
            const parsedReturns = me._def.returns.safeParse(result, params);
            if (!parsedReturns.success) {
              throw new ZodError([makeReturnsIssue(result, parsedReturns.error)]);
            }
            return parsedReturns.data;
          });
        }
      }
      parameters() {
        return this._def.args;
      }
      returnType() {
        return this._def.returns;
      }
      args(...items) {
        return new _ZodFunction({
          ...this._def,
          args: ZodTuple.create(items).rest(ZodUnknown.create())
        });
      }
      returns(returnType) {
        return new _ZodFunction({
          ...this._def,
          returns: returnType
        });
      }
      implement(func) {
        const validatedFunc = this.parse(func);
        return validatedFunc;
      }
      strictImplement(func) {
        const validatedFunc = this.parse(func);
        return validatedFunc;
      }
      static create(args, returns, params) {
        return new _ZodFunction({
          args: args ? args : ZodTuple.create([]).rest(ZodUnknown.create()),
          returns: returns || ZodUnknown.create(),
          typeName: ZodFirstPartyTypeKind.ZodFunction,
          ...processCreateParams(params)
        });
      }
    };
    ZodLazy = class extends ZodType {
      get schema() {
        return this._def.getter();
      }
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        const lazySchema = this._def.getter();
        return lazySchema._parse({ data: ctx.data, path: ctx.path, parent: ctx });
      }
    };
    ZodLazy.create = (getter, params) => {
      return new ZodLazy({
        getter,
        typeName: ZodFirstPartyTypeKind.ZodLazy,
        ...processCreateParams(params)
      });
    };
    ZodLiteral = class extends ZodType {
      _parse(input) {
        if (input.data !== this._def.value) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            received: ctx.data,
            code: ZodIssueCode.invalid_literal,
            expected: this._def.value
          });
          return INVALID;
        }
        return { status: "valid", value: input.data };
      }
      get value() {
        return this._def.value;
      }
    };
    ZodLiteral.create = (value, params) => {
      return new ZodLiteral({
        value,
        typeName: ZodFirstPartyTypeKind.ZodLiteral,
        ...processCreateParams(params)
      });
    };
    ZodEnum = class _ZodEnum extends ZodType {
      _parse(input) {
        if (typeof input.data !== "string") {
          const ctx = this._getOrReturnCtx(input);
          const expectedValues = this._def.values;
          addIssueToContext(ctx, {
            expected: util.joinValues(expectedValues),
            received: ctx.parsedType,
            code: ZodIssueCode.invalid_type
          });
          return INVALID;
        }
        if (!this._cache) {
          this._cache = new Set(this._def.values);
        }
        if (!this._cache.has(input.data)) {
          const ctx = this._getOrReturnCtx(input);
          const expectedValues = this._def.values;
          addIssueToContext(ctx, {
            received: ctx.data,
            code: ZodIssueCode.invalid_enum_value,
            options: expectedValues
          });
          return INVALID;
        }
        return OK(input.data);
      }
      get options() {
        return this._def.values;
      }
      get enum() {
        const enumValues = {};
        for (const val of this._def.values) {
          enumValues[val] = val;
        }
        return enumValues;
      }
      get Values() {
        const enumValues = {};
        for (const val of this._def.values) {
          enumValues[val] = val;
        }
        return enumValues;
      }
      get Enum() {
        const enumValues = {};
        for (const val of this._def.values) {
          enumValues[val] = val;
        }
        return enumValues;
      }
      extract(values, newDef = this._def) {
        return _ZodEnum.create(values, {
          ...this._def,
          ...newDef
        });
      }
      exclude(values, newDef = this._def) {
        return _ZodEnum.create(this.options.filter((opt) => !values.includes(opt)), {
          ...this._def,
          ...newDef
        });
      }
    };
    ZodEnum.create = createZodEnum;
    ZodNativeEnum = class extends ZodType {
      _parse(input) {
        const nativeEnumValues = util.getValidEnumValues(this._def.values);
        const ctx = this._getOrReturnCtx(input);
        if (ctx.parsedType !== ZodParsedType.string && ctx.parsedType !== ZodParsedType.number) {
          const expectedValues = util.objectValues(nativeEnumValues);
          addIssueToContext(ctx, {
            expected: util.joinValues(expectedValues),
            received: ctx.parsedType,
            code: ZodIssueCode.invalid_type
          });
          return INVALID;
        }
        if (!this._cache) {
          this._cache = new Set(util.getValidEnumValues(this._def.values));
        }
        if (!this._cache.has(input.data)) {
          const expectedValues = util.objectValues(nativeEnumValues);
          addIssueToContext(ctx, {
            received: ctx.data,
            code: ZodIssueCode.invalid_enum_value,
            options: expectedValues
          });
          return INVALID;
        }
        return OK(input.data);
      }
      get enum() {
        return this._def.values;
      }
    };
    ZodNativeEnum.create = (values, params) => {
      return new ZodNativeEnum({
        values,
        typeName: ZodFirstPartyTypeKind.ZodNativeEnum,
        ...processCreateParams(params)
      });
    };
    ZodPromise = class extends ZodType {
      unwrap() {
        return this._def.type;
      }
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        if (ctx.parsedType !== ZodParsedType.promise && ctx.common.async === false) {
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.promise,
            received: ctx.parsedType
          });
          return INVALID;
        }
        const promisified = ctx.parsedType === ZodParsedType.promise ? ctx.data : Promise.resolve(ctx.data);
        return OK(promisified.then((data) => {
          return this._def.type.parseAsync(data, {
            path: ctx.path,
            errorMap: ctx.common.contextualErrorMap
          });
        }));
      }
    };
    ZodPromise.create = (schema, params) => {
      return new ZodPromise({
        type: schema,
        typeName: ZodFirstPartyTypeKind.ZodPromise,
        ...processCreateParams(params)
      });
    };
    ZodEffects = class extends ZodType {
      innerType() {
        return this._def.schema;
      }
      sourceType() {
        return this._def.schema._def.typeName === ZodFirstPartyTypeKind.ZodEffects ? this._def.schema.sourceType() : this._def.schema;
      }
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        const effect = this._def.effect || null;
        const checkCtx = {
          addIssue: (arg) => {
            addIssueToContext(ctx, arg);
            if (arg.fatal) {
              status.abort();
            } else {
              status.dirty();
            }
          },
          get path() {
            return ctx.path;
          }
        };
        checkCtx.addIssue = checkCtx.addIssue.bind(checkCtx);
        if (effect.type === "preprocess") {
          const processed = effect.transform(ctx.data, checkCtx);
          if (ctx.common.async) {
            return Promise.resolve(processed).then(async (processed2) => {
              if (status.value === "aborted")
                return INVALID;
              const result = await this._def.schema._parseAsync({
                data: processed2,
                path: ctx.path,
                parent: ctx
              });
              if (result.status === "aborted")
                return INVALID;
              if (result.status === "dirty")
                return DIRTY(result.value);
              if (status.value === "dirty")
                return DIRTY(result.value);
              return result;
            });
          } else {
            if (status.value === "aborted")
              return INVALID;
            const result = this._def.schema._parseSync({
              data: processed,
              path: ctx.path,
              parent: ctx
            });
            if (result.status === "aborted")
              return INVALID;
            if (result.status === "dirty")
              return DIRTY(result.value);
            if (status.value === "dirty")
              return DIRTY(result.value);
            return result;
          }
        }
        if (effect.type === "refinement") {
          const executeRefinement = (acc) => {
            const result = effect.refinement(acc, checkCtx);
            if (ctx.common.async) {
              return Promise.resolve(result);
            }
            if (result instanceof Promise) {
              throw new Error("Async refinement encountered during synchronous parse operation. Use .parseAsync instead.");
            }
            return acc;
          };
          if (ctx.common.async === false) {
            const inner = this._def.schema._parseSync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            });
            if (inner.status === "aborted")
              return INVALID;
            if (inner.status === "dirty")
              status.dirty();
            executeRefinement(inner.value);
            return { status: status.value, value: inner.value };
          } else {
            return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((inner) => {
              if (inner.status === "aborted")
                return INVALID;
              if (inner.status === "dirty")
                status.dirty();
              return executeRefinement(inner.value).then(() => {
                return { status: status.value, value: inner.value };
              });
            });
          }
        }
        if (effect.type === "transform") {
          if (ctx.common.async === false) {
            const base = this._def.schema._parseSync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            });
            if (!isValid(base))
              return INVALID;
            const result = effect.transform(base.value, checkCtx);
            if (result instanceof Promise) {
              throw new Error(`Asynchronous transform encountered during synchronous parse operation. Use .parseAsync instead.`);
            }
            return { status: status.value, value: result };
          } else {
            return this._def.schema._parseAsync({ data: ctx.data, path: ctx.path, parent: ctx }).then((base) => {
              if (!isValid(base))
                return INVALID;
              return Promise.resolve(effect.transform(base.value, checkCtx)).then((result) => ({
                status: status.value,
                value: result
              }));
            });
          }
        }
        util.assertNever(effect);
      }
    };
    ZodEffects.create = (schema, effect, params) => {
      return new ZodEffects({
        schema,
        typeName: ZodFirstPartyTypeKind.ZodEffects,
        effect,
        ...processCreateParams(params)
      });
    };
    ZodEffects.createWithPreprocess = (preprocess, schema, params) => {
      return new ZodEffects({
        schema,
        effect: { type: "preprocess", transform: preprocess },
        typeName: ZodFirstPartyTypeKind.ZodEffects,
        ...processCreateParams(params)
      });
    };
    ZodOptional = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType === ZodParsedType.undefined) {
          return OK(void 0);
        }
        return this._def.innerType._parse(input);
      }
      unwrap() {
        return this._def.innerType;
      }
    };
    ZodOptional.create = (type, params) => {
      return new ZodOptional({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodOptional,
        ...processCreateParams(params)
      });
    };
    ZodNullable = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType === ZodParsedType.null) {
          return OK(null);
        }
        return this._def.innerType._parse(input);
      }
      unwrap() {
        return this._def.innerType;
      }
    };
    ZodNullable.create = (type, params) => {
      return new ZodNullable({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodNullable,
        ...processCreateParams(params)
      });
    };
    ZodDefault = class extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        let data = ctx.data;
        if (ctx.parsedType === ZodParsedType.undefined) {
          data = this._def.defaultValue();
        }
        return this._def.innerType._parse({
          data,
          path: ctx.path,
          parent: ctx
        });
      }
      removeDefault() {
        return this._def.innerType;
      }
    };
    ZodDefault.create = (type, params) => {
      return new ZodDefault({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodDefault,
        defaultValue: typeof params.default === "function" ? params.default : () => params.default,
        ...processCreateParams(params)
      });
    };
    ZodCatch = class extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        const newCtx = {
          ...ctx,
          common: {
            ...ctx.common,
            issues: []
          }
        };
        const result = this._def.innerType._parse({
          data: newCtx.data,
          path: newCtx.path,
          parent: {
            ...newCtx
          }
        });
        if (isAsync(result)) {
          return result.then((result2) => {
            return {
              status: "valid",
              value: result2.status === "valid" ? result2.value : this._def.catchValue({
                get error() {
                  return new ZodError(newCtx.common.issues);
                },
                input: newCtx.data
              })
            };
          });
        } else {
          return {
            status: "valid",
            value: result.status === "valid" ? result.value : this._def.catchValue({
              get error() {
                return new ZodError(newCtx.common.issues);
              },
              input: newCtx.data
            })
          };
        }
      }
      removeCatch() {
        return this._def.innerType;
      }
    };
    ZodCatch.create = (type, params) => {
      return new ZodCatch({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodCatch,
        catchValue: typeof params.catch === "function" ? params.catch : () => params.catch,
        ...processCreateParams(params)
      });
    };
    ZodNaN = class extends ZodType {
      _parse(input) {
        const parsedType = this._getType(input);
        if (parsedType !== ZodParsedType.nan) {
          const ctx = this._getOrReturnCtx(input);
          addIssueToContext(ctx, {
            code: ZodIssueCode.invalid_type,
            expected: ZodParsedType.nan,
            received: ctx.parsedType
          });
          return INVALID;
        }
        return { status: "valid", value: input.data };
      }
    };
    ZodNaN.create = (params) => {
      return new ZodNaN({
        typeName: ZodFirstPartyTypeKind.ZodNaN,
        ...processCreateParams(params)
      });
    };
    BRAND = /* @__PURE__ */ Symbol("zod_brand");
    ZodBranded = class extends ZodType {
      _parse(input) {
        const { ctx } = this._processInputParams(input);
        const data = ctx.data;
        return this._def.type._parse({
          data,
          path: ctx.path,
          parent: ctx
        });
      }
      unwrap() {
        return this._def.type;
      }
    };
    ZodPipeline = class _ZodPipeline extends ZodType {
      _parse(input) {
        const { status, ctx } = this._processInputParams(input);
        if (ctx.common.async) {
          const handleAsync = async () => {
            const inResult = await this._def.in._parseAsync({
              data: ctx.data,
              path: ctx.path,
              parent: ctx
            });
            if (inResult.status === "aborted")
              return INVALID;
            if (inResult.status === "dirty") {
              status.dirty();
              return DIRTY(inResult.value);
            } else {
              return this._def.out._parseAsync({
                data: inResult.value,
                path: ctx.path,
                parent: ctx
              });
            }
          };
          return handleAsync();
        } else {
          const inResult = this._def.in._parseSync({
            data: ctx.data,
            path: ctx.path,
            parent: ctx
          });
          if (inResult.status === "aborted")
            return INVALID;
          if (inResult.status === "dirty") {
            status.dirty();
            return {
              status: "dirty",
              value: inResult.value
            };
          } else {
            return this._def.out._parseSync({
              data: inResult.value,
              path: ctx.path,
              parent: ctx
            });
          }
        }
      }
      static create(a, b) {
        return new _ZodPipeline({
          in: a,
          out: b,
          typeName: ZodFirstPartyTypeKind.ZodPipeline
        });
      }
    };
    ZodReadonly = class extends ZodType {
      _parse(input) {
        const result = this._def.innerType._parse(input);
        const freeze = (data) => {
          if (isValid(data)) {
            data.value = Object.freeze(data.value);
          }
          return data;
        };
        return isAsync(result) ? result.then((data) => freeze(data)) : freeze(result);
      }
      unwrap() {
        return this._def.innerType;
      }
    };
    ZodReadonly.create = (type, params) => {
      return new ZodReadonly({
        innerType: type,
        typeName: ZodFirstPartyTypeKind.ZodReadonly,
        ...processCreateParams(params)
      });
    };
    late = {
      object: ZodObject.lazycreate
    };
    (function(ZodFirstPartyTypeKind2) {
      ZodFirstPartyTypeKind2["ZodString"] = "ZodString";
      ZodFirstPartyTypeKind2["ZodNumber"] = "ZodNumber";
      ZodFirstPartyTypeKind2["ZodNaN"] = "ZodNaN";
      ZodFirstPartyTypeKind2["ZodBigInt"] = "ZodBigInt";
      ZodFirstPartyTypeKind2["ZodBoolean"] = "ZodBoolean";
      ZodFirstPartyTypeKind2["ZodDate"] = "ZodDate";
      ZodFirstPartyTypeKind2["ZodSymbol"] = "ZodSymbol";
      ZodFirstPartyTypeKind2["ZodUndefined"] = "ZodUndefined";
      ZodFirstPartyTypeKind2["ZodNull"] = "ZodNull";
      ZodFirstPartyTypeKind2["ZodAny"] = "ZodAny";
      ZodFirstPartyTypeKind2["ZodUnknown"] = "ZodUnknown";
      ZodFirstPartyTypeKind2["ZodNever"] = "ZodNever";
      ZodFirstPartyTypeKind2["ZodVoid"] = "ZodVoid";
      ZodFirstPartyTypeKind2["ZodArray"] = "ZodArray";
      ZodFirstPartyTypeKind2["ZodObject"] = "ZodObject";
      ZodFirstPartyTypeKind2["ZodUnion"] = "ZodUnion";
      ZodFirstPartyTypeKind2["ZodDiscriminatedUnion"] = "ZodDiscriminatedUnion";
      ZodFirstPartyTypeKind2["ZodIntersection"] = "ZodIntersection";
      ZodFirstPartyTypeKind2["ZodTuple"] = "ZodTuple";
      ZodFirstPartyTypeKind2["ZodRecord"] = "ZodRecord";
      ZodFirstPartyTypeKind2["ZodMap"] = "ZodMap";
      ZodFirstPartyTypeKind2["ZodSet"] = "ZodSet";
      ZodFirstPartyTypeKind2["ZodFunction"] = "ZodFunction";
      ZodFirstPartyTypeKind2["ZodLazy"] = "ZodLazy";
      ZodFirstPartyTypeKind2["ZodLiteral"] = "ZodLiteral";
      ZodFirstPartyTypeKind2["ZodEnum"] = "ZodEnum";
      ZodFirstPartyTypeKind2["ZodEffects"] = "ZodEffects";
      ZodFirstPartyTypeKind2["ZodNativeEnum"] = "ZodNativeEnum";
      ZodFirstPartyTypeKind2["ZodOptional"] = "ZodOptional";
      ZodFirstPartyTypeKind2["ZodNullable"] = "ZodNullable";
      ZodFirstPartyTypeKind2["ZodDefault"] = "ZodDefault";
      ZodFirstPartyTypeKind2["ZodCatch"] = "ZodCatch";
      ZodFirstPartyTypeKind2["ZodPromise"] = "ZodPromise";
      ZodFirstPartyTypeKind2["ZodBranded"] = "ZodBranded";
      ZodFirstPartyTypeKind2["ZodPipeline"] = "ZodPipeline";
      ZodFirstPartyTypeKind2["ZodReadonly"] = "ZodReadonly";
    })(ZodFirstPartyTypeKind || (ZodFirstPartyTypeKind = {}));
    instanceOfType = (cls, params = {
      message: `Input not instance of ${cls.name}`
    }) => custom((data) => data instanceof cls, params);
    stringType = ZodString.create;
    numberType = ZodNumber.create;
    nanType = ZodNaN.create;
    bigIntType = ZodBigInt.create;
    booleanType = ZodBoolean.create;
    dateType = ZodDate.create;
    symbolType = ZodSymbol.create;
    undefinedType = ZodUndefined.create;
    nullType = ZodNull.create;
    anyType = ZodAny.create;
    unknownType = ZodUnknown.create;
    neverType = ZodNever.create;
    voidType = ZodVoid.create;
    arrayType = ZodArray.create;
    objectType = ZodObject.create;
    strictObjectType = ZodObject.strictCreate;
    unionType = ZodUnion.create;
    discriminatedUnionType = ZodDiscriminatedUnion.create;
    intersectionType = ZodIntersection.create;
    tupleType = ZodTuple.create;
    recordType = ZodRecord.create;
    mapType = ZodMap.create;
    setType = ZodSet.create;
    functionType = ZodFunction.create;
    lazyType = ZodLazy.create;
    literalType = ZodLiteral.create;
    enumType = ZodEnum.create;
    nativeEnumType = ZodNativeEnum.create;
    promiseType = ZodPromise.create;
    effectsType = ZodEffects.create;
    optionalType = ZodOptional.create;
    nullableType = ZodNullable.create;
    preprocessType = ZodEffects.createWithPreprocess;
    pipelineType = ZodPipeline.create;
    ostring = () => stringType().optional();
    onumber = () => numberType().optional();
    oboolean = () => booleanType().optional();
    coerce = {
      string: ((arg) => ZodString.create({ ...arg, coerce: true })),
      number: ((arg) => ZodNumber.create({ ...arg, coerce: true })),
      boolean: ((arg) => ZodBoolean.create({
        ...arg,
        coerce: true
      })),
      bigint: ((arg) => ZodBigInt.create({ ...arg, coerce: true })),
      date: ((arg) => ZodDate.create({ ...arg, coerce: true }))
    };
    NEVER = INVALID;
  }
});

// node_modules/zod/v3/external.js
var external_exports = {};
__export(external_exports, {
  BRAND: () => BRAND,
  DIRTY: () => DIRTY,
  EMPTY_PATH: () => EMPTY_PATH,
  INVALID: () => INVALID,
  NEVER: () => NEVER,
  OK: () => OK,
  ParseStatus: () => ParseStatus,
  Schema: () => ZodType,
  ZodAny: () => ZodAny,
  ZodArray: () => ZodArray,
  ZodBigInt: () => ZodBigInt,
  ZodBoolean: () => ZodBoolean,
  ZodBranded: () => ZodBranded,
  ZodCatch: () => ZodCatch,
  ZodDate: () => ZodDate,
  ZodDefault: () => ZodDefault,
  ZodDiscriminatedUnion: () => ZodDiscriminatedUnion,
  ZodEffects: () => ZodEffects,
  ZodEnum: () => ZodEnum,
  ZodError: () => ZodError,
  ZodFirstPartyTypeKind: () => ZodFirstPartyTypeKind,
  ZodFunction: () => ZodFunction,
  ZodIntersection: () => ZodIntersection,
  ZodIssueCode: () => ZodIssueCode,
  ZodLazy: () => ZodLazy,
  ZodLiteral: () => ZodLiteral,
  ZodMap: () => ZodMap,
  ZodNaN: () => ZodNaN,
  ZodNativeEnum: () => ZodNativeEnum,
  ZodNever: () => ZodNever,
  ZodNull: () => ZodNull,
  ZodNullable: () => ZodNullable,
  ZodNumber: () => ZodNumber,
  ZodObject: () => ZodObject,
  ZodOptional: () => ZodOptional,
  ZodParsedType: () => ZodParsedType,
  ZodPipeline: () => ZodPipeline,
  ZodPromise: () => ZodPromise,
  ZodReadonly: () => ZodReadonly,
  ZodRecord: () => ZodRecord,
  ZodSchema: () => ZodType,
  ZodSet: () => ZodSet,
  ZodString: () => ZodString,
  ZodSymbol: () => ZodSymbol,
  ZodTransformer: () => ZodEffects,
  ZodTuple: () => ZodTuple,
  ZodType: () => ZodType,
  ZodUndefined: () => ZodUndefined,
  ZodUnion: () => ZodUnion,
  ZodUnknown: () => ZodUnknown,
  ZodVoid: () => ZodVoid,
  addIssueToContext: () => addIssueToContext,
  any: () => anyType,
  array: () => arrayType,
  bigint: () => bigIntType,
  boolean: () => booleanType,
  coerce: () => coerce,
  custom: () => custom,
  date: () => dateType,
  datetimeRegex: () => datetimeRegex,
  defaultErrorMap: () => en_default,
  discriminatedUnion: () => discriminatedUnionType,
  effect: () => effectsType,
  enum: () => enumType,
  function: () => functionType,
  getErrorMap: () => getErrorMap,
  getParsedType: () => getParsedType,
  instanceof: () => instanceOfType,
  intersection: () => intersectionType,
  isAborted: () => isAborted,
  isAsync: () => isAsync,
  isDirty: () => isDirty,
  isValid: () => isValid,
  late: () => late,
  lazy: () => lazyType,
  literal: () => literalType,
  makeIssue: () => makeIssue,
  map: () => mapType,
  nan: () => nanType,
  nativeEnum: () => nativeEnumType,
  never: () => neverType,
  null: () => nullType,
  nullable: () => nullableType,
  number: () => numberType,
  object: () => objectType,
  objectUtil: () => objectUtil,
  oboolean: () => oboolean,
  onumber: () => onumber,
  optional: () => optionalType,
  ostring: () => ostring,
  pipeline: () => pipelineType,
  preprocess: () => preprocessType,
  promise: () => promiseType,
  quotelessJson: () => quotelessJson,
  record: () => recordType,
  set: () => setType,
  setErrorMap: () => setErrorMap,
  strictObject: () => strictObjectType,
  string: () => stringType,
  symbol: () => symbolType,
  transformer: () => effectsType,
  tuple: () => tupleType,
  undefined: () => undefinedType,
  union: () => unionType,
  unknown: () => unknownType,
  util: () => util,
  void: () => voidType
});
var init_external = __esm({
  "node_modules/zod/v3/external.js"() {
    init_errors();
    init_parseUtil();
    init_typeAliases();
    init_util();
    init_types();
    init_ZodError();
  }
});

// node_modules/zod/index.js
var init_zod = __esm({
  "node_modules/zod/index.js"() {
    init_external();
    init_external();
  }
});

// scripts/lib/regular-file.mjs
function readFlags() {
  return import_node_fs2.constants.O_RDONLY | (import_node_fs2.constants.O_NONBLOCK ?? 0) | (import_node_fs2.constants.O_NOCTTY ?? 0);
}
function notRegular(path2) {
  const error = new Error(`${path2} is not a regular file`);
  error.code = "ENOTREG";
  return error;
}
function openRegularFile(path2) {
  let fd;
  try {
    fd = (0, import_node_fs2.openSync)(path2, readFlags());
  } catch (error) {
    if (error?.code !== "ENOENT" && namesOtherThanRegularFile(path2)) throw notRegular(path2);
    throw error;
  }
  try {
    if (!(0, import_node_fs2.fstatSync)(fd).isFile()) throw notRegular(path2);
    return fd;
  } catch (error) {
    (0, import_node_fs2.closeSync)(fd);
    throw error;
  }
}
function namesOtherThanRegularFile(path2) {
  try {
    return !(0, import_node_fs2.statSync)(path2).isFile();
  } catch {
    return false;
  }
}
function readRegularFile(path2) {
  const fd = openRegularFile(path2);
  try {
    return (0, import_node_fs2.readFileSync)(fd, "utf8");
  } finally {
    (0, import_node_fs2.closeSync)(fd);
  }
}
var import_node_fs2;
var init_regular_file = __esm({
  "scripts/lib/regular-file.mjs"() {
    "use strict";
    import_node_fs2 = require("node:fs");
  }
});

// src/utils/config-dir.ts
function stripTrailingSep(p) {
  if (!p.endsWith(import_path.sep)) {
    return p;
  }
  return p === (0, import_path.parse)(p).root ? p : p.slice(0, -1);
}
function getDefaultClaudeConfigDir() {
  return stripTrailingSep((0, import_path.normalize)((0, import_path.join)((0, import_os.homedir)(), ".claude")));
}
function getClaudeConfigDir() {
  const home = (0, import_os.homedir)();
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim() || process.env.OMC_CLAUDE_CONFIG_DIR?.trim();
  if (!configured) {
    return getDefaultClaudeConfigDir();
  }
  if (configured === "~") {
    return stripTrailingSep((0, import_path.normalize)(home));
  }
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return stripTrailingSep((0, import_path.normalize)((0, import_path.join)(home, configured.slice(2))));
  }
  return stripTrailingSep((0, import_path.normalize)(configured));
}
var import_path, import_os;
var init_config_dir = __esm({
  "src/utils/config-dir.ts"() {
    "use strict";
    import_path = require("path");
    import_os = require("os");
  }
});

// src/utils/encode-project-path.ts
var init_encode_project_path = __esm({
  "src/utils/encode-project-path.ts"() {
    "use strict";
  }
});

// src/lib/worktree-paths.ts
function gitProbeEnvironmentSignature() {
  const fixedEntries = GIT_PROBE_ENVIRONMENT_KEYS.map((key) => JSON.stringify([key, process.env[key] !== void 0, process.env[key] ?? ""]));
  const dynamicEntries = Object.keys(process.env).filter((key) => /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)).sort().map((key) => JSON.stringify([key, process.env[key] !== void 0, process.env[key] ?? ""]));
  return [...fixedEntries, ...dynamicEntries].join("\0");
}
function findWorkspaceRoot(startDir, env = process.env) {
  if (env.OMC_DISABLE_MULTIREPO === "1") return null;
  const effectiveStart = startDir || process.cwd();
  let current;
  try {
    current = (0, import_path2.resolve)(effectiveStart);
  } catch {
    return null;
  }
  if (workspaceCacheMap.has(current)) {
    const cached = workspaceCacheMap.get(current) ?? null;
    workspaceCacheMap.delete(current);
    workspaceCacheMap.set(current, cached);
    return cached;
  }
  const home = (() => {
    try {
      const path2 = (0, import_path2.resolve)((0, import_os2.homedir)());
      try {
        return (0, import_fs.realpathSync)(path2);
      } catch {
        return path2;
      }
    } catch {
      return null;
    }
  })();
  let cursor = current;
  let result = null;
  while (true) {
    if (home && (cursor === home || sameCanonicalPath(cursor, home))) break;
    if ((0, import_fs.existsSync)((0, import_path2.join)(cursor, WORKSPACE_MARKER))) {
      result = cursor;
      break;
    }
    const parent = (0, import_path2.dirname)(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (workspaceCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = workspaceCacheMap.keys().next().value;
    if (oldest !== void 0) workspaceCacheMap.delete(oldest);
  }
  workspaceCacheMap.set(current, result);
  return result;
}
function readWorkspaceMarkerConfig(workspaceRoot) {
  try {
    const raw = readRegularFile((0, import_path2.join)(workspaceRoot, WORKSPACE_MARKER)).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    return {};
  } catch {
    return {};
  }
}
function isDefinitiveNonGitError(error) {
  if (!error || typeof error !== "object") return false;
  const { status, stderr } = error;
  if (status !== 128) return false;
  const output = typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString() : "";
  return /not a git repository/i.test(output);
}
function resolveSuperprojectRoot(cwd) {
  const cacheKey = (0, import_path2.resolve)(cwd);
  if (superprojectCacheMap.has(cacheKey)) {
    const cached = superprojectCacheMap.get(cacheKey);
    if (isStateRootCacheEntryValid(cacheKey, cached)) {
      superprojectCacheMap.delete(cacheKey);
      superprojectCacheMap.set(cacheKey, cached);
      return cached.root;
    }
    superprojectCacheMap.delete(cacheKey);
  }
  let anchor = null;
  let probeCwd = cacheKey;
  let completed = cannotHaveSuperproject(cacheKey);
  for (let depth = 0; !completed && depth < 32; depth++) {
    let superRoot;
    try {
      superRoot = (0, import_child_process.execFileSync)("git", ["rev-parse", "--show-superproject-working-tree"], {
        cwd: probeCwd,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        timeout: 5e3,
        // Force English error text so isDefinitiveNonGitError's stderr match is
        // locale-independent (localized git output otherwise fails to match
        // and mis-classifies a plain "not a repository" as a generic failure).
        env: { ...process.env, LC_ALL: "C" }
      }).trim();
    } catch (error) {
      completed = depth === 0 && isDefinitiveNonGitError(error);
      break;
    }
    if (!superRoot) {
      completed = true;
      break;
    }
    anchor = superRoot;
    probeCwd = superRoot;
  }
  if (completed) {
    if (superprojectCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
      const oldest = superprojectCacheMap.keys().next().value;
      if (oldest !== void 0) superprojectCacheMap.delete(oldest);
    }
    superprojectCacheMap.set(cacheKey, createStateRootCacheEntry(cacheKey, anchor));
  }
  return anchor;
}
function sensitiveAbsoluteRoots() {
  const roots = [];
  const temp = (() => {
    try {
      return (0, import_path2.resolve)((0, import_os2.tmpdir)());
    } catch {
      return null;
    }
  })();
  if (temp) roots.push(temp);
  if (process.platform === "win32") {
    const home = (() => {
      try {
        return (0, import_path2.resolve)((0, import_os2.homedir)());
      } catch {
        return null;
      }
    })();
    roots.push("C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData");
    const drive = (home && /^[a-zA-Z]:/.exec(home))?.[0];
    if (drive) roots.push(`${drive}\\Windows`, `${drive}\\Program Files`, `${drive}\\Program Files (x86)`, `${drive}\\ProgramData`);
  } else {
    if (process.env.OMC_STATE_TMP_ROOTS_SENSITIVE === "1") roots.push("/tmp", "/private/tmp");
    roots.push("/var", "/usr", "/etc", "/opt", "/private/var");
  }
  return roots;
}
function isFilesystemRoot(dir) {
  return (0, import_path2.dirname)(dir) === dir;
}
function isWithinPath(ancestor, candidate) {
  const rel = (0, import_path2.relative)(ancestor, candidate);
  return rel === "" || !rel.startsWith(`..${import_path2.sep}`) && rel !== ".." && !(0, import_path2.isAbsolute)(rel);
}
function isSensitiveStateLocation(dir) {
  let candidate;
  try {
    candidate = (0, import_path2.resolve)(dir);
    try {
      candidate = (0, import_fs.realpathSync)(candidate);
    } catch {
    }
  } catch {
    return true;
  }
  const home = (() => {
    try {
      const path2 = (0, import_path2.resolve)((0, import_os2.homedir)());
      try {
        return (0, import_fs.realpathSync)(path2);
      } catch {
        return path2;
      }
    } catch {
      return null;
    }
  })();
  let cursor = candidate;
  for (; ; ) {
    const name = (0, import_path2.basename)(cursor);
    const lowerName = name.toLowerCase();
    if (home && cursor === candidate && (cursor === home || process.platform === "win32" && cursor.toLowerCase() === home.toLowerCase())) return true;
    if (name.startsWith(".") && name !== OmcPaths.ROOT) return true;
    if (SENSITIVE_DIR_BASENAMES.has(lowerName)) return true;
    if (isFilesystemRoot(cursor)) break;
    cursor = (0, import_path2.dirname)(cursor);
  }
  if (candidate === "/tmp" || candidate === "/private/tmp") return true;
  if (isFilesystemRoot(candidate)) return true;
  return sensitiveAbsoluteRoots().some((root) => {
    const normalizedCandidate = process.platform === "win32" ? candidate.toLowerCase() : candidate;
    let canonicalRoot = root;
    try {
      canonicalRoot = (0, import_fs.realpathSync)(root);
    } catch {
    }
    const normalizedRoot = process.platform === "win32" ? canonicalRoot.toLowerCase() : canonicalRoot;
    return normalizedCandidate === normalizedRoot || isWithinPath(normalizedRoot, normalizedCandidate);
  });
}
function containerTeamOmcRoot(worktreeRoot, env) {
  if (env.OMC_TEAM_IN_CONTAINER !== "1") return null;
  const leaderCwd = env.OMC_TEAM_LEADER_CWD?.trim();
  if (!worktreeRoot || !leaderCwd || !(0, import_path2.isAbsolute)(leaderCwd)) return null;
  if (comparablePath(worktreeRoot) !== comparablePath(leaderCwd)) {
    if (env.OMC_STATE_DIR || findWorkspaceRoot(worktreeRoot, env)) return null;
    return (0, import_path2.join)((0, import_path2.resolve)(worktreeRoot), OmcPaths.ROOT);
  }
  const stateRoot = env.OMC_TEAM_STATE_ROOT?.trim();
  if (!stateRoot || !(0, import_path2.isAbsolute)(stateRoot)) return null;
  const teamRoot = (0, import_path2.resolve)(stateRoot);
  const stateDir = (0, import_path2.dirname)((0, import_path2.dirname)(teamRoot));
  if ((0, import_path2.basename)((0, import_path2.dirname)(teamRoot)) !== "team" || (0, import_path2.basename)(stateDir) !== "state") return null;
  return (0, import_path2.dirname)(stateDir);
}
function comparablePath(path2) {
  const resolved = (0, import_path2.resolve)(path2);
  let canonical = resolved;
  try {
    canonical = (0, import_fs.realpathSync)(resolved);
  } catch {
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}
function resolveNonGitFallbackRoot() {
  const home = (0, import_path2.resolve)((0, import_os2.homedir)());
  if (isFilesystemRoot(home)) {
    throw new Error("Cannot resolve a safe non-git OMC state root: home resolves to the filesystem root.");
  }
  return home;
}
function resolveNonGitStateAnchor(startDir, env = process.env) {
  try {
    const current = (0, import_path2.resolve)(startDir || process.cwd());
    const workspaceRoot = findWorkspaceRoot(current, env);
    if (workspaceRoot && !isSensitiveStateLocation(workspaceRoot)) return workspaceRoot;
    if (isSensitiveStateLocation(current)) return resolveNonGitFallbackRoot();
    return resolveNonGitFallbackRoot();
  } catch {
    return resolveNonGitFallbackRoot();
  }
}
function resolveStateAnchorRoot(worktreeRoot, env = process.env) {
  if (worktreeRoot) return resolveSuperprojectRoot(worktreeRoot) || worktreeRoot;
  return getWorktreeRoot() || resolveNonGitStateAnchor(void 0, env);
}
function gitErrorStderr(error) {
  if (!error || typeof error !== "object") {
    return "";
  }
  const err = error;
  if (Buffer.isBuffer(err.stderr)) {
    return err.stderr.toString("utf8");
  }
  if (typeof err.stderr === "string") {
    return err.stderr;
  }
  return typeof err.message === "string" ? err.message : "";
}
function isGitCommandPath(path2) {
  if (typeof path2 !== "string" || path2.length === 0) {
    return false;
  }
  const base = (0, import_path2.basename)(path2);
  return base === "git" || base === "git.exe" || base === "git.cmd" || base === "git.bat";
}
function isConfirmedGitExecutableNotFound(error) {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error;
  if (err.code !== "ENOENT") {
    return false;
  }
  if (err.killed === true) {
    return false;
  }
  if (typeof err.status === "number") {
    return false;
  }
  if (typeof err.signal === "string" && err.signal.length > 0) {
    return false;
  }
  const syscall = typeof err.syscall === "string" ? err.syscall.toLowerCase() : "";
  if (!syscall.includes("spawn")) {
    return false;
  }
  return syscall.includes("git") || isGitCommandPath(err.path);
}
function isNotAGitRepositoryError(error) {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error;
  if (err.code === "ENOENT" || err.code === "ETIMEDOUT" || err.code === "EACCES") {
    return false;
  }
  if (typeof err.signal === "string" && err.signal.length > 0) {
    return false;
  }
  const stderr = gitErrorStderr(error);
  return err.status === 128 && /(?:not a git repository|must be run in a work tree)/i.test(stderr);
}
function formatGitProbeDetail(error) {
  if (!error || typeof error !== "object") {
    return String(error);
  }
  const err = error;
  if (err.code === "ENOENT") {
    return "git executable not found";
  }
  if (err.code === "EACCES") {
    return "git executable not accessible";
  }
  if (err.code === "ETIMEDOUT" || err.killed === true) {
    return "git probe timed out";
  }
  if (typeof err.signal === "string" && err.signal.length > 0) {
    return `git killed by ${err.signal}`;
  }
  const stderr = gitErrorStderr(error).trim();
  if (stderr.length > 0) {
    return stderr.split("\n")[0] ?? stderr;
  }
  if (typeof err.message === "string" && err.message.length > 0) {
    return err.message;
  }
  if (typeof err.status === "number") {
    return `git exited ${err.status}`;
  }
  return "unknown git probe failure";
}
function findGitMetadataDir(start) {
  let current = start;
  for (; ; ) {
    if ((0, import_fs.existsSync)((0, import_path2.join)(current, ".git"))) {
      return current;
    }
    const parent = (0, import_path2.dirname)(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}
function expandPathForCompare(path2) {
  const normalized = (0, import_path2.resolve)(path2);
  try {
    return import_fs.realpathSync.native(normalized);
  } catch {
    try {
      return (0, import_fs.realpathSync)(normalized);
    } catch {
      return null;
    }
  }
}
function canonicalizeExistingPath(path2) {
  try {
    return (0, import_fs.realpathSync)((0, import_path2.resolve)(path2));
  } catch {
    return null;
  }
}
function gitRepositoryComesFromEnvironment() {
  return Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE);
}
function cannotHaveSuperproject(cwd) {
  if (gitRepositoryComesFromEnvironment()) return false;
  const cwdReal = canonicalizeExistingPath(cwd);
  if (cwdReal === null) return false;
  const metadataDir = findGitMetadataDir(cwdReal);
  if (metadataDir === null) return true;
  const parent = (0, import_path2.dirname)(metadataDir);
  return parent === metadataDir || findGitMetadataDir(parent) === null;
}
function sameCanonicalPath(left, right) {
  const a = expandPathForCompare(left);
  const b = expandPathForCompare(right);
  if (!a || !b) {
    return false;
  }
  if (a === b) {
    return true;
  }
  if (process.platform !== "win32") {
    return false;
  }
  const fold = (value) => value.replaceAll("/", "\\").toLowerCase();
  return fold(a) === fold(b);
}
function isCredibleGitWorktreeRoot(root) {
  try {
    if (!(0, import_fs.statSync)(root).isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }
  const rootReal = canonicalizeExistingPath(root);
  if (!rootReal) {
    return false;
  }
  const metadataDir = findGitMetadataDir(rootReal);
  return metadataDir !== null && sameCanonicalPath(metadataDir, rootReal);
}
function classifyGitShowToplevelStdout(stdout, cwd) {
  const root = stdout.trim();
  if (root.length === 0 || !(0, import_path2.isAbsolute)(root) || !isCredibleGitWorktreeRoot(root)) {
    return { status: "probe_failed", detail: "malformed git toplevel output" };
  }
  const cwdReal = canonicalizeExistingPath(cwd);
  if (!cwdReal) {
    return { status: "probe_failed", detail: "malformed git toplevel output" };
  }
  const metadataDir = findGitMetadataDir(cwdReal);
  if (!metadataDir || !sameCanonicalPath(metadataDir, root)) {
    return { status: "probe_failed", detail: "malformed git toplevel output" };
  }
  return { status: "ok", root: canonicalizeExistingPath(metadataDir) ?? metadataDir };
}
function classifyGitShowToplevelError(error) {
  if (isNotAGitRepositoryError(error)) {
    return { status: "not_a_repository" };
  }
  if (isConfirmedGitExecutableNotFound(error)) {
    return { status: "git_missing" };
  }
  return { status: "probe_failed", detail: formatGitProbeDetail(error) };
}
function runGitShowToplevel(cwd) {
  if (gitShowToplevelProbeForTests) {
    const result = gitShowToplevelProbeForTests(cwd);
    return Buffer.isBuffer(result) ? result.toString("utf8") : result;
  }
  return (0, import_child_process.execFileSync)("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    timeout: 5e3,
    // Force English error text so isNotAGitRepositoryError's stderr match is
    // locale-independent (localized git output otherwise fails to match and
    // mis-classifies a plain "not a repository" as probe_failed, which then
    // fails closed and breaks callers such as the HUD statusline).
    env: { ...process.env, LC_ALL: "C" }
  });
}
function probeGitTopLevel(cwd) {
  const scope = worktreePathRenderScope.getStore();
  const scopeKey = scope ? canonicalizeExistingPath(cwd) ?? (0, import_path2.resolve)(cwd) : null;
  if (scope && scopeKey) {
    const cached = scope.gitTopLevelProbes.get(scopeKey);
    if (cached) return cached;
  }
  let result;
  try {
    result = classifyGitShowToplevelStdout(runGitShowToplevel(cwd), cwd);
  } catch (error) {
    result = classifyGitShowToplevelError(error);
  }
  if (scope && scopeKey) {
    scope.gitTopLevelProbes.set(scopeKey, result);
  }
  return result;
}
function gitMetadataFileSignature(path2) {
  try {
    const metadata = (0, import_fs.statSync)(path2);
    return [
      path2,
      metadata.dev,
      metadata.ino,
      metadata.mode,
      metadata.size,
      metadata.mtimeMs,
      metadata.ctimeMs
    ].join(":");
  } catch {
    return `${path2}:missing`;
  }
}
function readGitMarker(path2) {
  let descriptor;
  try {
    if (!(0, import_fs.lstatSync)(path2).isFile()) return null;
    descriptor = openRegularFile(path2);
    const buffer = Buffer.alloc(MAX_GIT_MARKER_BYTES);
    const bytesRead = (0, import_fs.readSync)(descriptor, buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (descriptor !== void 0) (0, import_fs.closeSync)(descriptor);
  }
}
function commonGitDirectorySignature(linkedGitDir) {
  const commondirPath = (0, import_path2.join)(linkedGitDir, "commondir");
  try {
    if (!(0, import_fs.existsSync)(commondirPath)) return `${commondirPath}:absent`;
    const marker = readGitMarker(commondirPath);
    if (marker === null) return `${commondirPath}:unreadable`;
    const commonDir = canonicalizeExistingPath((0, import_path2.resolve)(linkedGitDir, marker.trim()));
    if (!commonDir || !(0, import_fs.statSync)(commonDir).isDirectory()) {
      return `${commondirPath}:invalid:${marker}`;
    }
    return [
      commonDir,
      gitMetadataFileSignature(commonDir),
      gitMetadataFileSignature((0, import_path2.join)(commonDir, "HEAD")),
      gitMetadataFileSignature((0, import_path2.join)(commonDir, "index")),
      gitMetadataFileSignature((0, import_path2.join)(commonDir, "config"))
    ].join(":");
  } catch {
    return `${commondirPath}:invalid`;
  }
}
function getGitMetadataSnapshot(cwd) {
  const metadataDir = findGitMetadataDir(canonicalizeExistingPath(cwd) ?? (0, import_path2.resolve)(cwd));
  if (!metadataDir) return null;
  const canonicalDirectory = canonicalizeExistingPath(metadataDir);
  if (!canonicalDirectory) return null;
  const gitPath = (0, import_path2.join)(canonicalDirectory, ".git");
  try {
    const metadata = (0, import_fs.statSync)(gitPath);
    const marker = metadata.isFile() ? readGitMarker(gitPath) : "";
    if (marker === null) return null;
    let metadataPath = gitPath;
    let linkedGitDirSignature = "";
    if (metadata.isFile()) {
      const gitDirMatch = /^\s*gitdir:\s*(.+?)\s*$/im.exec(marker);
      if (!gitDirMatch?.[1]) return null;
      const linkedGitDir = (0, import_path2.resolve)(canonicalDirectory, gitDirMatch[1].trim());
      const linkedGitDirReal = canonicalizeExistingPath(linkedGitDir);
      if (!linkedGitDirReal || !(0, import_fs.statSync)(linkedGitDirReal).isDirectory()) return null;
      metadataPath = linkedGitDirReal;
      linkedGitDirSignature = [
        linkedGitDirReal,
        gitMetadataFileSignature(linkedGitDirReal),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "HEAD")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "index")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "config")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "config.worktree")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "commondir")),
        gitMetadataFileSignature((0, import_path2.join)(linkedGitDirReal, "gitdir")),
        commonGitDirectorySignature(linkedGitDirReal)
      ].join(":");
    }
    const gitPathReal = canonicalizeExistingPath(gitPath) ?? (0, import_path2.resolve)(gitPath);
    const metadataPathReal = canonicalizeExistingPath(metadataPath) ?? (0, import_path2.resolve)(metadataPath);
    const signature = [
      gitPathReal,
      gitMetadataFileSignature(gitPath),
      marker,
      linkedGitDirSignature,
      metadataPathReal,
      gitMetadataFileSignature((0, import_path2.join)(metadataPathReal, "HEAD")),
      gitMetadataFileSignature((0, import_path2.join)(metadataPathReal, "index")),
      gitMetadataFileSignature((0, import_path2.join)(metadataPathReal, "config")),
      gitMetadataFileSignature((0, import_path2.join)(metadataPathReal, "config.worktree"))
    ].join(":");
    return { directory: canonicalDirectory, signature };
  } catch {
    return null;
  }
}
function getGitTopologySignature(cwd) {
  const start = canonicalizeExistingPath(cwd) ?? (0, import_path2.resolve)(cwd);
  const signatures = [];
  let cursor = start;
  for (; ; ) {
    const gitPath = (0, import_path2.join)(cursor, ".git");
    if ((0, import_fs.existsSync)(gitPath)) {
      let metadataPath = gitPath;
      let marker = "";
      try {
        if ((0, import_fs.statSync)(gitPath).isFile()) {
          marker = readGitMarker(gitPath) ?? "<unreadable>";
          const gitDirMatch = /^\s*gitdir:\s*(.+?)\s*$/im.exec(marker);
          if (gitDirMatch?.[1]) metadataPath = (0, import_path2.resolve)(cursor, gitDirMatch[1].trim());
        }
      } catch {
      }
      const metadataReal = canonicalizeExistingPath(metadataPath) ?? (0, import_path2.resolve)(metadataPath);
      signatures.push([
        cursor,
        gitMetadataFileSignature(gitPath),
        marker,
        gitMetadataFileSignature((0, import_path2.join)(metadataReal, "HEAD")),
        gitMetadataFileSignature((0, import_path2.join)(metadataReal, "index")),
        gitMetadataFileSignature((0, import_path2.join)(metadataReal, "config")),
        gitMetadataFileSignature((0, import_path2.join)(metadataReal, "config.worktree")),
        commonGitDirectorySignature(metadataReal)
      ].join(":"));
    }
    const parent = (0, import_path2.dirname)(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return signatures.join("|");
}
function createStateRootCacheEntry(cwd, root) {
  return {
    root,
    metadataSignature: getGitMetadataSnapshot(cwd)?.signature ?? null,
    topologySignature: getGitTopologySignature(cwd),
    environmentSignature: gitProbeEnvironmentSignature()
  };
}
function isStateRootCacheEntryValid(cwd, entry) {
  return entry.metadataSignature === (getGitMetadataSnapshot(cwd)?.signature ?? null) && entry.topologySignature === getGitTopologySignature(cwd) && entry.environmentSignature === gitProbeEnvironmentSignature();
}
function isGitTopLevelCacheEntryValid(cwd, cached) {
  const current = getGitMetadataSnapshot(cwd);
  if (!current || current.signature !== cached.metadataSignature) return false;
  if (cached.topologySignature !== getGitTopologySignature(cwd)) return false;
  if (cached.environmentSignature !== gitProbeEnvironmentSignature()) return false;
  if (!sameCanonicalPath(current.directory, cached.metadataDir)) return false;
  if (!sameCanonicalPath(current.directory, cached.root)) return false;
  return isCredibleGitWorktreeRoot(cached.root);
}
function cacheGitTopLevel(key, root, cwd) {
  const metadata = getGitMetadataSnapshot(cwd);
  if (!metadata || !sameCanonicalPath(metadata.directory, root)) return;
  if (gitTopLevelCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = gitTopLevelCacheMap.keys().next().value;
    if (oldest !== void 0) gitTopLevelCacheMap.delete(oldest);
  }
  gitTopLevelCacheMap.set(key, {
    root,
    metadataDir: metadata.directory,
    metadataSignature: metadata.signature,
    topologySignature: getGitTopologySignature(cwd),
    environmentSignature: gitProbeEnvironmentSignature()
  });
}
function getGitTopLevel(cwd) {
  const effectiveCwd = cwd || process.cwd();
  const cwdReal = canonicalizeExistingPath(effectiveCwd);
  const key = cwdReal ?? (0, import_path2.resolve)(effectiveCwd);
  const cached = gitTopLevelCacheMap.get(key);
  if (cached) {
    if (isGitTopLevelCacheEntryValid(effectiveCwd, cached)) {
      gitTopLevelCacheMap.delete(key);
      gitTopLevelCacheMap.set(key, cached);
      return cached.root;
    }
    gitTopLevelCacheMap.delete(key);
  }
  if (cwdReal !== null && findGitMetadataDir(cwdReal) === null) return null;
  const probe = probeGitTopLevel(effectiveCwd);
  if (probe.status !== "ok") return null;
  cacheGitTopLevel(key, probe.root, effectiveCwd);
  return probe.root;
}
function formatGitProbeFailedMessage(workingDirectory) {
  return `workingDirectory '${workingDirectory}' git probe failed and was not used. Cross-repository access is not permitted; pass a path inside the current repository or start the session there.`;
}
function getWorktreeRoot(cwd) {
  const effectiveCwd = cwd || process.cwd();
  if (worktreeCacheMap.has(effectiveCwd)) {
    const cached = worktreeCacheMap.get(effectiveCwd);
    if (isStateRootCacheEntryValid(effectiveCwd, cached) && cached.root !== null && isCredibleGitWorktreeRoot(cached.root)) {
      worktreeCacheMap.delete(effectiveCwd);
      worktreeCacheMap.set(effectiveCwd, cached);
      return cached.root;
    }
    worktreeCacheMap.delete(effectiveCwd);
  }
  const root = resolveSuperprojectRoot(effectiveCwd) || getGitTopLevel(effectiveCwd);
  if (!root) {
    return null;
  }
  if (worktreeCacheMap.size >= MAX_WORKTREE_CACHE_SIZE) {
    const oldest = worktreeCacheMap.keys().next().value;
    if (oldest !== void 0) {
      worktreeCacheMap.delete(oldest);
    }
  }
  worktreeCacheMap.set(effectiveCwd, createStateRootCacheEntry(effectiveCwd, root));
  return root;
}
function discoverCentralizedDirFromSettings() {
  const candidates = [];
  try {
    candidates.push((0, import_path2.join)(getClaudeConfigDir(), "settings.json"));
  } catch {
  }
  try {
    const cw = process.cwd();
    candidates.push((0, import_path2.join)(cw, ".claude", "settings.json"));
    candidates.push((0, import_path2.join)(cw, ".claude", "settings.local.json"));
  } catch {
  }
  for (const p of candidates) {
    try {
      const raw = readRegularFile(p);
      const parsed = JSON.parse(raw);
      const env = parsed?.env;
      const val = env?.OMC_STATE_DIR;
      if (typeof val === "string" && val.trim()) return val.trim();
    } catch {
    }
  }
  return null;
}
function getProjectIdentifier(worktreeRoot, env = process.env) {
  const root = worktreeRoot || getGitTopLevel() || process.cwd();
  const operationScope = projectIdentifierOperationScope.getStore();
  const operationScopeKey = operationScope ? canonicalizeExistingPath(root) ?? (0, import_path2.resolve)(root) : null;
  if (operationScope && operationScopeKey) {
    const cached = operationScope.get(operationScopeKey);
    if (cached !== void 0) return cached;
  }
  const scope = worktreePathRenderScope.getStore();
  const scopeKey = scope ? canonicalizeExistingPath(root) ?? (0, import_path2.resolve)(root) : null;
  if (scope && scopeKey) {
    const cached = scope.projectIdentifiers.get(scopeKey);
    if (cached !== void 0) return cached;
  }
  const workspaceRoot = findWorkspaceRoot(root, env);
  if (workspaceRoot) {
    const cfg = readWorkspaceMarkerConfig(workspaceRoot);
    if (cfg.id && typeof cfg.id === "string" && cfg.id.trim()) {
      const safeId = cfg.id.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
      const hash3 = (0, import_crypto.createHash)("sha256").update(safeId).digest("hex").slice(0, 16);
      const identifier3 = `${safeId}-${hash3}`;
      if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier3);
      if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier3);
      return identifier3;
    }
    const hash2 = (0, import_crypto.createHash)("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
    const dirName2 = (0, import_path2.basename)(workspaceRoot).replace(/[^a-zA-Z0-9_-]/g, "_");
    const identifier2 = `${dirName2}-${hash2}`;
    if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier2);
    if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier2);
    return identifier2;
  }
  let remoteUrl = "";
  try {
    remoteUrl = (0, import_child_process.execFileSync)("git", ["remote", "get-url", "origin"], {
      cwd: root,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: 5e3
    }).trim();
  } catch {
  }
  let primaryRoot = root;
  try {
    const commonDir = (0, import_child_process.execFileSync)("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: root,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: 5e3
    }).trim();
    const isGitDir = (0, import_path2.basename)(commonDir) === ".git";
    const isSubmodule = commonDir.includes(`${import_path2.sep}.git${import_path2.sep}modules`);
    if (isGitDir && !isSubmodule) {
      const resolved = (0, import_path2.dirname)(commonDir);
      if (resolved && resolved !== root) {
        primaryRoot = resolved;
      }
    }
  } catch {
  }
  const source = remoteUrl || primaryRoot;
  const hash = (0, import_crypto.createHash)("sha256").update(source).digest("hex").slice(0, 16);
  const dirName = (0, import_path2.basename)(primaryRoot).replace(/[^a-zA-Z0-9_-]/g, "_");
  const identifier = `${dirName}-${hash}`;
  if (operationScope && operationScopeKey) operationScope.set(operationScopeKey, identifier);
  if (scope && scopeKey) scope.projectIdentifiers.set(scopeKey, identifier);
  return identifier;
}
function getOmcRoot(worktreeRoot, env = process.env, warn = console.warn) {
  const containerRoot = containerTeamOmcRoot(worktreeRoot, env);
  if (containerRoot) return containerRoot;
  const customDir = env.OMC_STATE_DIR;
  if (customDir) {
    const root2 = worktreeRoot || getGitTopLevel() || process.cwd();
    const workspaceRoot = findWorkspaceRoot(root2, env);
    const gitTopLevel = getGitTopLevel(root2);
    const projectId = !gitTopLevel && !workspaceRoot ? "non-git" : getProjectIdentifier(root2, env);
    const centralizedPath = (0, import_path2.join)(customDir, projectId);
    const legacyPath = (0, import_path2.join)(root2, OmcPaths.ROOT);
    const warningKey = `${legacyPath}:${centralizedPath}`;
    if (!dualDirWarnings.has(warningKey) && (0, import_fs.existsSync)(legacyPath) && (0, import_fs.existsSync)(centralizedPath)) {
      dualDirWarnings.add(warningKey);
      warn(
        `[omc] Both legacy state dir (${legacyPath}) and centralized state dir (${centralizedPath}) exist. Using centralized dir. Consider migrating data from the legacy dir and removing it.`
      );
    }
    return centralizedPath;
  }
  const workspaceAnchor = findWorkspaceRoot(worktreeRoot, env);
  if (workspaceAnchor && !isSensitiveStateLocation(workspaceAnchor)) {
    try {
      const legacyPathW = (0, import_path2.join)(workspaceAnchor, OmcPaths.ROOT);
      const discoveredCentral = discoverCentralizedDirFromSettings();
      if (discoveredCentral) {
        const wsCfg = readWorkspaceMarkerConfig(workspaceAnchor);
        let projectIdW;
        if (wsCfg.id && typeof wsCfg.id === "string" && wsCfg.id.trim()) {
          const safeId = wsCfg.id.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
          projectIdW = `${safeId}-${(0, import_crypto.createHash)("sha256").update(safeId).digest("hex").slice(0, 16)}`;
        } else {
          projectIdW = `${(0, import_path2.basename)(workspaceAnchor).replace(/[^a-zA-Z0-9_-]/g, "_")}-${(0, import_crypto.createHash)("sha256").update(workspaceAnchor).digest("hex").slice(0, 16)}`;
        }
        const centralizedPathW = (0, import_path2.join)(discoveredCentral, projectIdW);
        const warningKeyW = `${legacyPathW}:${centralizedPathW}`;
        if (!dualDirWarnings.has(warningKeyW) && (0, import_fs.existsSync)(legacyPathW) && (0, import_fs.existsSync)(centralizedPathW)) {
          dualDirWarnings.add(warningKeyW);
          warn(
            `[omc] Both legacy state dir (${legacyPathW}) and centralized state dir (${centralizedPathW}) exist. Using legacy dir (OMC_STATE_DIR not set in this process). Set OMC_STATE_DIR via settings.json env to use centralized dir consistently.`
          );
        }
      }
    } catch {
    }
    return (0, import_path2.join)(workspaceAnchor, OmcPaths.ROOT);
  }
  const root = resolveStateAnchorRoot(worktreeRoot, env);
  if (!getGitTopLevel(root)) {
    return (0, import_path2.join)(resolveNonGitStateAnchor(root, env), OmcPaths.ROOT);
  }
  try {
    const legacyPath = (0, import_path2.join)(root, OmcPaths.ROOT);
    const discoveredCentral = discoverCentralizedDirFromSettings();
    if (discoveredCentral) {
      const projectId = getProjectIdentifier(root, env);
      const centralizedPath = (0, import_path2.join)(discoveredCentral, projectId);
      const warningKey = `${legacyPath}:${centralizedPath}`;
      if (!dualDirWarnings.has(warningKey) && (0, import_fs.existsSync)(legacyPath) && (0, import_fs.existsSync)(centralizedPath)) {
        dualDirWarnings.add(warningKey);
        warn(
          `[omc] Both legacy state dir (${legacyPath}) and centralized state dir (${centralizedPath}) exist. Using legacy dir (OMC_STATE_DIR not set in this process). Set OMC_STATE_DIR via settings.json env to use centralized dir consistently.`
        );
      }
    }
  } catch {
  }
  return (0, import_path2.join)(root, OmcPaths.ROOT);
}
function callerVisibleTrustedRootLabel(trustedRoot) {
  const label = (0, import_path2.basename)(trustedRoot);
  return label.length > 0 ? label : "current repository";
}
function formatOutsideTrustedRootMessage(workingDirectory, trustedRoot) {
  return `workingDirectory '${workingDirectory}' is outside the trusted worktree root '${callerVisibleTrustedRootLabel(trustedRoot)}'.`;
}
function attachCanonicalWorkingDirectoryRoots(target, providedRoot, trustedRoot) {
  canonicalWorkingDirectoryRoots.set(target, { providedRoot, trustedRoot });
}
function canonicalRootAliases(root) {
  if (root.length === 0) {
    return [];
  }
  const aliases = /* @__PURE__ */ new Set([root]);
  try {
    aliases.add((0, import_url.pathToFileURL)(root).href);
  } catch {
  }
  try {
    const real = (0, import_fs.realpathSync)(root);
    aliases.add(real);
    aliases.add((0, import_url.pathToFileURL)(real).href);
  } catch {
  }
  if (import_path2.sep === "\\") {
    aliases.add(root.replaceAll("\\", "/"));
  }
  return [...aliases].sort((a, b) => b.length - a.length);
}
function redactCanonicalRoots(text2, providedRoot, trustedRoot) {
  let redacted = text2;
  const roots = [...canonicalRootAliases(providedRoot), ...canonicalRootAliases(trustedRoot)].sort((a, b) => b.length - a.length);
  for (const root of roots) {
    redacted = redacted.split(root).join("<redacted>");
  }
  return redacted;
}
function redactErrorStack(stack, providedRoot, trustedRoot) {
  const newline = stack.includes("\r\n") ? "\r\n" : "\n";
  const lines = stack.split(/\r?\n/);
  if (lines.length <= 1) {
    return stack;
  }
  const [header, ...frames] = lines;
  return [header, ...frames.map((frame) => redactCanonicalRoots(frame, providedRoot, trustedRoot))].join(newline);
}
function validateWorkingDirectory(workingDirectory) {
  const trustedProbe = probeGitTopLevel(process.cwd());
  if (trustedProbe.status === "probe_failed" || trustedProbe.status === "git_missing") {
    throw new Error(formatGitProbeFailedMessage(process.cwd()));
  }
  const trustedRoot = trustedProbe.status === "ok" ? trustedProbe.root : process.cwd();
  if (!workingDirectory) {
    return trustedRoot;
  }
  const resolved = (0, import_path2.resolve)(workingDirectory);
  let trustedRootReal;
  try {
    trustedRootReal = (0, import_fs.realpathSync)(trustedRoot);
  } catch {
    trustedRootReal = trustedRoot;
  }
  const providedProbe = probeGitTopLevel(resolved);
  if (providedProbe.status === "ok") {
    const providedRoot = providedProbe.root;
    let providedRootReal;
    try {
      providedRootReal = (0, import_fs.realpathSync)(providedRoot);
    } catch {
      throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
    }
    if (!sameCanonicalPath(providedRootReal, trustedRootReal)) {
      console.error("[worktree] workingDirectory resolved to different git worktree root, using trusted root", {
        workingDirectory: resolved,
        providedRoot: providedRootReal,
        trustedRoot: trustedRootReal
      });
      return trustedRoot;
    }
    return providedRoot;
  }
  if (providedProbe.status === "probe_failed" || providedProbe.status === "git_missing") {
    throw new Error(formatGitProbeFailedMessage(workingDirectory));
  }
  let resolvedReal;
  try {
    resolvedReal = (0, import_fs.realpathSync)(resolved);
  } catch {
    throw new Error(`workingDirectory '${workingDirectory}' does not exist or is not accessible.`);
  }
  const rel = (0, import_path2.relative)(trustedRootReal, resolvedReal);
  if (rel.startsWith("..") || (0, import_path2.isAbsolute)(rel)) {
    throw new Error(formatOutsideTrustedRootMessage(workingDirectory, trustedRoot));
  }
  if (trustedRootReal === resolvedReal) {
    return trustedRoot;
  }
  if (trustedProbe.status === "ok") {
    return trustedRoot;
  }
  return resolvedReal;
}
var import_node_async_hooks, import_child_process, import_fs, import_crypto, import_os2, import_path2, import_url, WORKSPACE_MARKER, OmcPaths, MAX_WORKTREE_CACHE_SIZE, worktreeCacheMap, gitTopLevelCacheMap, superprojectCacheMap, canonicalWorkingDirectoryRoots, GIT_PROBE_ENVIRONMENT_KEYS, MAX_GIT_MARKER_BYTES, workspaceCacheMap, SENSITIVE_DIR_BASENAMES, worktreePathRenderScope, projectIdentifierOperationScope, gitShowToplevelProbeForTests, dualDirWarnings, ForeignWorkingDirectoryError;
var init_worktree_paths = __esm({
  "src/lib/worktree-paths.ts"() {
    "use strict";
    import_node_async_hooks = require("node:async_hooks");
    import_child_process = require("child_process");
    import_fs = require("fs");
    import_crypto = require("crypto");
    import_os2 = require("os");
    import_path2 = require("path");
    import_url = require("url");
    init_regular_file();
    init_config_dir();
    init_encode_project_path();
    WORKSPACE_MARKER = ".omc-workspace";
    OmcPaths = {
      ROOT: ".omc",
      STATE: ".omc/state",
      PLANS: ".omc/plans",
      LOGS: ".omc/logs",
      SKILLS: ".omc/skills"
    };
    MAX_WORKTREE_CACHE_SIZE = 8;
    worktreeCacheMap = /* @__PURE__ */ new Map();
    gitTopLevelCacheMap = /* @__PURE__ */ new Map();
    superprojectCacheMap = /* @__PURE__ */ new Map();
    canonicalWorkingDirectoryRoots = /* @__PURE__ */ new WeakMap();
    GIT_PROBE_ENVIRONMENT_KEYS = [
      "PATH",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_EXEC_PATH",
      "GIT_CEILING_DIRECTORIES",
      "GIT_DISCOVERY_ACROSS_FILESYSTEM",
      "GIT_CONFIG_SYSTEM",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_CONFIG_COUNT",
      "GIT_CONFIG_PARAMETERS",
      "GIT_INDEX_FILE",
      "HOME",
      "XDG_CONFIG_HOME"
    ];
    MAX_GIT_MARKER_BYTES = 4096;
    workspaceCacheMap = /* @__PURE__ */ new Map();
    SENSITIVE_DIR_BASENAMES = /* @__PURE__ */ new Set([
      ".ssh",
      ".gnupg",
      ".aws",
      ".azure",
      ".gcloud",
      ".kube",
      "ssh",
      ".pki",
      ".config",
      ".claude",
      ".claude.json",
      ".codex",
      ".gemini",
      ".cursor",
      ".vscode",
      ".ollama",
      ".docker",
      ".npm",
      ".cache",
      ".local",
      "desktop",
      "documents",
      "downloads",
      "pictures",
      "photos",
      "music",
      "movies",
      "videos",
      "public",
      "library"
    ]);
    worktreePathRenderScope = new import_node_async_hooks.AsyncLocalStorage();
    projectIdentifierOperationScope = new import_node_async_hooks.AsyncLocalStorage();
    dualDirWarnings = /* @__PURE__ */ new Set();
    ForeignWorkingDirectoryError = class extends Error {
      callerLabel;
      constructor(providedRoot, trustedRoot, callerLabel) {
        super(
          `workingDirectory '${callerLabel}' belongs to a different repository than '${callerVisibleTrustedRootLabel(trustedRoot)}' and was not used. Cross-repository access is not permitted; pass a path inside the current repository or start the session there.`
        );
        this.name = "ForeignWorkingDirectoryError";
        this.callerLabel = callerLabel;
        attachCanonicalWorkingDirectoryRoots(this, providedRoot, trustedRoot);
        Object.defineProperty(this, "stack", {
          value: redactErrorStack(this.stack ?? `${this.name}: ${this.message}`, providedRoot, trustedRoot),
          enumerable: false,
          configurable: true,
          writable: true
        });
      }
      toJSON() {
        return {
          name: this.name,
          message: this.message,
          callerLabel: this.callerLabel
        };
      }
      [/* @__PURE__ */ Symbol.for("nodejs.util.inspect.custom")]() {
        return this.stack ?? `${this.name}: ${this.message}`;
      }
    };
  }
});

// src/tools/grouped-file-output.ts
function isGroupedOutputEnabled() {
  return process.env.OMC_GROUPED_OUTPUT === "1";
}
function groupedOutputRoot() {
  const probe = probeGitTopLevel(process.cwd());
  return probe.status === "ok" ? probe.root : process.cwd();
}
function formatGroupedFiles(entries, options) {
  const sections = /* @__PURE__ */ new Map();
  for (const { file, body } of entries) {
    const absolute = (0, import_node_path3.resolve)(file);
    const rel = (0, import_node_path3.relative)(options.root, absolute);
    let sectionKey;
    let heading;
    let name;
    if (rel === ".." || rel.startsWith(`..${import_node_path3.sep}`) || (0, import_node_path3.isAbsolute)(rel)) {
      sectionKey = `file:${absolute}`;
      heading = void 0;
      name = absolute;
    } else {
      const parts = rel.split(import_node_path3.sep);
      name = parts.pop() ?? rel;
      const dir = parts.length > 0 ? parts.join("/") : ".";
      sectionKey = `dir:${dir}`;
      heading = `# ${dir}/`;
    }
    let section = sections.get(sectionKey);
    if (!section) {
      section = { heading, files: /* @__PURE__ */ new Map() };
      sections.set(sectionKey, section);
    }
    const bodies = section.files.get(name);
    if (bodies) {
      bodies.push(body);
    } else {
      section.files.set(name, [body]);
    }
  }
  const blocks = [`Root: ${options.root}`];
  for (const section of sections.values()) {
    if (section.heading !== void 0) blocks.push(section.heading);
    for (const [name, bodies] of section.files) {
      blocks.push(`## ${name}
${bodies.join("\n\n")}`);
    }
  }
  return blocks.join("\n\n");
}
var import_node_path3;
var init_grouped_file_output = __esm({
  "src/tools/grouped-file-output.ts"() {
    "use strict";
    import_node_path3 = require("node:path");
    init_worktree_paths();
  }
});

// scripts/lib/utf8-bom.mjs
function stripLeadingUtf8Bom(content) {
  return content.startsWith("\uFEFF") ? content.slice(1) : content;
}
var init_utf8_bom = __esm({
  "scripts/lib/utf8-bom.mjs"() {
    "use strict";
  }
});

// src/utils/jsonc.ts
function parseJsonc(content) {
  const cleaned = stripJsoncComments(content);
  return JSON.parse(cleaned);
}
function stripJsoncComments(content) {
  return stripTrailingCommas(stripComments(stripLeadingUtf8Bom(content)));
}
function stripComments(content) {
  let result = "";
  let i = 0;
  while (i < content.length) {
    if (content[i] === "/" && content[i + 1] === "/") {
      while (i < content.length && content[i] !== "\n") {
        i++;
      }
      continue;
    }
    if (content[i] === "/" && content[i + 1] === "*") {
      i += 2;
      while (i < content.length && !(content[i] === "*" && content[i + 1] === "/")) {
        i++;
      }
      if (i >= content.length) throw new SyntaxError("Unterminated JSONC block comment");
      i += 2;
      result += " ";
      continue;
    }
    if (content[i] === '"') {
      result += content[i];
      i++;
      while (i < content.length && content[i] !== '"') {
        if (content[i] === "\\") {
          result += content[i];
          i++;
          if (i < content.length) {
            result += content[i];
            i++;
          }
          continue;
        }
        result += content[i];
        i++;
      }
      if (i < content.length) {
        result += content[i];
        i++;
      }
      continue;
    }
    result += content[i];
    i++;
  }
  return result;
}
function stripTrailingCommas(content) {
  let result = "";
  let i = 0;
  while (i < content.length) {
    if (content[i] === '"') {
      result += content[i];
      i++;
      while (i < content.length && content[i] !== '"') {
        if (content[i] === "\\") {
          result += content[i];
          i++;
          if (i < content.length) {
            result += content[i];
            i++;
          }
          continue;
        }
        result += content[i];
        i++;
      }
      if (i < content.length) {
        result += content[i];
        i++;
      }
      continue;
    }
    if (content[i] === ",") {
      let j = i + 1;
      while (j < content.length && /\s/.test(content[j])) {
        j++;
      }
      if (content[j] === "}" || content[j] === "]") {
        i++;
        continue;
      }
    }
    result += content[i];
    i++;
  }
  return result;
}
var init_jsonc = __esm({
  "src/utils/jsonc.ts"() {
    "use strict";
    init_utf8_bom();
  }
});

// src/utils/semver-compare.ts
var init_semver_compare = __esm({
  "src/utils/semver-compare.ts"() {
    "use strict";
  }
});

// src/utils/cache-occupancy.ts
var FOREIGN_RECORD_MAX_AGE_MS, RENEW_INTERVAL_MS;
var init_cache_occupancy = __esm({
  "src/utils/cache-occupancy.ts"() {
    "use strict";
    init_config_dir();
    FOREIGN_RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1e3;
    RENEW_INTERVAL_MS = 24 * 60 * 60 * 1e3;
  }
});

// src/utils/plugin-cache-validation.ts
var import_path3, PLUGIN_ROOT_REQUIREMENTS;
var init_plugin_cache_validation = __esm({
  "src/utils/plugin-cache-validation.ts"() {
    "use strict";
    import_path3 = require("path");
    PLUGIN_ROOT_REQUIREMENTS = [(0, import_path3.join)("hooks", "hooks.json"), (0, import_path3.join)("scripts", "run.cjs"), "scripts"];
  }
});

// src/utils/paths.ts
function getConfigDir() {
  if (process.platform === "win32") {
    return process.env.APPDATA || (0, import_path4.join)((0, import_os3.homedir)(), "AppData", "Roaming");
  }
  return process.env.XDG_CONFIG_HOME || (0, import_path4.join)((0, import_os3.homedir)(), ".config");
}
var import_path4, import_os3, OCCUPIED_CODES, STALE_THRESHOLD_MS;
var init_paths = __esm({
  "src/utils/paths.ts"() {
    "use strict";
    import_path4 = require("path");
    import_os3 = require("os");
    init_config_dir();
    init_semver_compare();
    init_cache_occupancy();
    init_plugin_cache_validation();
    OCCUPIED_CODES = new Set(
      process.platform === "win32" ? ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "EPERM", "EACCES"] : ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR"]
    );
    STALE_THRESHOLD_MS = 10 * 60 * 1e3;
  }
});

// src/lib/security-config.ts
function sanitizeSecurityOverrides(raw) {
  const result = {};
  if (typeof raw.restrictToolPaths === "boolean") result.restrictToolPaths = raw.restrictToolPaths;
  if (typeof raw.pythonSandbox === "boolean") result.pythonSandbox = raw.pythonSandbox;
  if (typeof raw.disableProjectSkills === "boolean") result.disableProjectSkills = raw.disableProjectSkills;
  if (typeof raw.disableAutoUpdate === "boolean") result.disableAutoUpdate = raw.disableAutoUpdate;
  if (typeof raw.disableRemoteMcp === "boolean") result.disableRemoteMcp = raw.disableRemoteMcp;
  if (typeof raw.disableExternalLLM === "boolean") result.disableExternalLLM = raw.disableExternalLLM;
  const hardMaxIterations = raw.hardMaxIterations;
  if (typeof hardMaxIterations === "number" && Number.isInteger(hardMaxIterations) && hardMaxIterations >= 0) {
    result.hardMaxIterations = hardMaxIterations;
  }
  return result;
}
function readSecurityOverrides(configPath) {
  if (!(0, import_fs2.existsSync)(configPath)) return {};
  try {
    const content = (0, import_fs2.readFileSync)(configPath, "utf-8");
    const parsed = parseJsonc(content);
    if (parsed?.security && typeof parsed.security === "object" && !Array.isArray(parsed.security)) {
      return sanitizeSecurityOverrides(parsed.security);
    }
  } catch {
  }
  return {};
}
function loadSecurityFromConfigFiles(projectDir = process.cwd()) {
  const user = readSecurityOverrides((0, import_path5.join)(getConfigDir(), "claude-omc", "config.jsonc"));
  const project = readSecurityOverrides((0, import_path5.join)(projectDir, ".claude", "omc.jsonc"));
  const merged = { ...user };
  for (const flag of TIGHTENING_FLAGS) {
    if (project[flag] === true) merged[flag] = true;
  }
  const projectCap = project.hardMaxIterations;
  if (projectCap !== void 0 && projectCap > 0) {
    const currentCap = merged.hardMaxIterations ?? DEFAULTS.hardMaxIterations;
    if (currentCap === 0 || projectCap < currentCap) merged.hardMaxIterations = projectCap;
  }
  return merged;
}
function getSecurityConfig(projectDir) {
  if (projectDir === void 0 && cachedConfig) return cachedConfig;
  const isStrict = process.env.OMC_SECURITY === "strict";
  const base = isStrict ? { ...STRICT_OVERRIDES } : { ...DEFAULTS };
  const fileOverrides = loadSecurityFromConfigFiles(projectDir);
  let resolved;
  if (isStrict) {
    resolved = {
      restrictToolPaths: base.restrictToolPaths || (fileOverrides.restrictToolPaths ?? false),
      pythonSandbox: base.pythonSandbox || (fileOverrides.pythonSandbox ?? false),
      disableProjectSkills: base.disableProjectSkills || (fileOverrides.disableProjectSkills ?? false),
      disableAutoUpdate: base.disableAutoUpdate || (fileOverrides.disableAutoUpdate ?? false),
      disableRemoteMcp: base.disableRemoteMcp || (fileOverrides.disableRemoteMcp ?? false),
      disableExternalLLM: base.disableExternalLLM || (fileOverrides.disableExternalLLM ?? false),
      hardMaxIterations: Math.min(base.hardMaxIterations, typeof fileOverrides.hardMaxIterations === "number" && fileOverrides.hardMaxIterations > 0 ? fileOverrides.hardMaxIterations : base.hardMaxIterations)
    };
  } else {
    resolved = {
      restrictToolPaths: fileOverrides.restrictToolPaths ?? base.restrictToolPaths,
      pythonSandbox: fileOverrides.pythonSandbox ?? base.pythonSandbox,
      disableProjectSkills: fileOverrides.disableProjectSkills ?? base.disableProjectSkills,
      disableAutoUpdate: fileOverrides.disableAutoUpdate ?? base.disableAutoUpdate,
      disableRemoteMcp: fileOverrides.disableRemoteMcp ?? base.disableRemoteMcp,
      disableExternalLLM: fileOverrides.disableExternalLLM ?? base.disableExternalLLM,
      hardMaxIterations: fileOverrides.hardMaxIterations ?? base.hardMaxIterations
    };
  }
  if (projectDir === void 0) cachedConfig = resolved;
  return resolved;
}
function isToolPathRestricted() {
  return getSecurityConfig().restrictToolPaths;
}
var import_fs2, import_path5, DEFAULTS, TIGHTENING_FLAGS, STRICT_OVERRIDES, cachedConfig;
var init_security_config = __esm({
  "src/lib/security-config.ts"() {
    "use strict";
    import_fs2 = require("fs");
    import_path5 = require("path");
    init_jsonc();
    init_paths();
    DEFAULTS = {
      restrictToolPaths: false,
      pythonSandbox: false,
      disableProjectSkills: false,
      disableAutoUpdate: false,
      hardMaxIterations: 500,
      disableRemoteMcp: false,
      disableExternalLLM: false
    };
    TIGHTENING_FLAGS = [
      "restrictToolPaths",
      "pythonSandbox",
      "disableProjectSkills",
      "disableAutoUpdate",
      "disableRemoteMcp",
      "disableExternalLLM"
    ];
    STRICT_OVERRIDES = {
      restrictToolPaths: true,
      pythonSandbox: true,
      disableProjectSkills: true,
      disableAutoUpdate: true,
      hardMaxIterations: 200,
      disableRemoteMcp: true,
      disableExternalLLM: true
    };
    cachedConfig = null;
  }
});

// src/lib/safe-realpath.ts
function safeRealpath(p, options = {}) {
  const strict = options.strict === true;
  const realpath = options.native === true ? import_fs3.realpathSync.native : import_fs3.realpathSync;
  try {
    return realpath(p);
  } catch (err) {
    if (strict && errorCode(err) !== "ENOENT") throw err;
    const segments = [];
    let current = (0, import_path6.resolve)(p);
    while (!(strict ? lexists(current) : (0, import_fs3.existsSync)(current))) {
      segments.unshift((0, import_path6.basename)(current));
      const parent = (0, import_path6.dirname)(current);
      if (parent === current) break;
      current = parent;
    }
    try {
      return (0, import_path6.join)(realpath(current), ...segments);
    } catch (fallbackErr) {
      if (strict) throw fallbackErr;
      return (0, import_path6.resolve)(p);
    }
  }
}
function errorCode(err) {
  return err.code;
}
function lexists(p) {
  try {
    (0, import_fs3.lstatSync)(p);
    return true;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return false;
    throw err;
  }
}
var import_fs3, import_path6;
var init_safe_realpath = __esm({
  "src/lib/safe-realpath.ts"() {
    "use strict";
    import_fs3 = require("fs");
    import_path6 = require("path");
  }
});

// src/lib/atomic-write.ts
function ensureDirSync(dir) {
  if (fsSync.existsSync(dir)) {
    return;
  }
  try {
    fsSync.mkdirSync(dir, { recursive: true });
  } catch (err) {
    if (err.code === "EEXIST") {
      return;
    }
    throw err;
  }
}
function shouldRetryRename(error) {
  if (process.platform !== "win32") {
    return false;
  }
  const err = error;
  return err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES";
}
function renameSyncWithRetry(tempPath, filePath, renameImpl, maxAttempts = 10, delayMs = 3) {
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameImpl(tempPath, filePath);
      return;
    } catch (error) {
      if (!shouldRetryRename(error)) {
        throw error;
      }
      lastError = error;
      if (attempt < maxAttempts - 1) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        } catch {
        }
      }
    }
  }
  if (lastError) {
    throw lastError;
  }
}
function writeAllSync(fd, content, label, position = null) {
  const bytes = typeof content === "string" ? Buffer.from(content, "utf-8") : Buffer.from(content);
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsSync.writeSync(
      fd,
      bytes,
      offset,
      bytes.length - offset,
      position === null ? null : position + offset
    );
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error(`${label} made no progress`);
    }
    offset += written;
  }
  if (fsSync.fstatSync(fd).size !== bytes.length) {
    throw new Error(`${label} size verification failed`);
  }
}
function privateModeEnforced(fd) {
  if (process.platform === "win32") return true;
  const before = Number(fsSync.fstatSync(fd).mode) & 511;
  if (before === 384) return true;
  try {
    fsSync.fchmodSync(fd, 384);
  } catch (error) {
    if (MODE_UNSUPPORTED_CODES.has(error.code ?? "")) return false;
    throw error;
  }
  const after = Number(fsSync.fstatSync(fd).mode) & 511;
  if (after === before) return false;
  fsSync.fchmodSync(fd, before);
  return true;
}
function verifyPrivateTempFile(fd, tempPath, label, operations, modeEnforced = true) {
  const fdStats = descriptorStats(fd, operations);
  let pathStats;
  try {
    pathStats = pathnameStats(tempPath, operations);
  } catch {
    throw new Error(`${label} temporary file was replaced before rename`);
  }
  const isWindows = process.platform === "win32";
  const isPrivateRegularSingleLink = (stats) => stats.isFile() && (isWindows ? Number(stats.nlink) <= 1 : Number(stats.nlink) === 1) && (isWindows || !modeEnforced || (Number(stats.mode) & 511) === 384);
  if (!isPrivateRegularSingleLink(fdStats) || !isPrivateRegularSingleLink(pathStats)) {
    throw new Error(
      `${label} temporary file must be a private regular single-link file`
    );
  }
  if (!sameFileIdentity(fileIdentityOf(fdStats), fileIdentityOf(pathStats))) {
    throw new Error(`${label} temporary file was replaced before rename`);
  }
}
function verifyPublishedFile(fd, filePath, label, operations) {
  const fdStats = descriptorStats(fd, operations);
  let pathStats;
  try {
    pathStats = pathnameStats(filePath, operations);
  } catch {
    throw new Error(`${label} target was replaced at publication`);
  }
  if (!pathStats.isFile() || !sameFileIdentity(fileIdentityOf(fdStats), fileIdentityOf(pathStats))) {
    throw new Error(`${label} target was replaced at publication`);
  }
}
function preservePriorTarget(filePath, operations) {
  const backupPath = `${filePath}.rollback.${crypto.randomUUID()}`;
  try {
    const stats = (operations?.lstat ?? fsSync.lstatSync)(filePath);
    const isWindows = process.platform === "win32";
    if (!stats.isFile() || (isWindows ? stats.nlink > 1 : stats.nlink !== 1)) {
      return null;
    }
    (operations?.link ?? fsSync.linkSync)(filePath, backupPath);
    return backupPath;
  } catch (error) {
    if (error.code !== "ENOENT") {
      try {
        (operations?.unlink ?? fsSync.unlinkSync)(backupPath);
      } catch {
      }
    }
    return null;
  }
}
function descriptorStats(fd, operations) {
  return operations ? fsSync.fstatSync(fd) : fsSync.fstatSync(fd, { bigint: true });
}
function pathnameStats(filePath, operations) {
  return operations ? operations.lstat(filePath) : fsSync.lstatSync(filePath, { bigint: true });
}
function fileIdentityOf(stats) {
  return { dev: BigInt(stats.dev), ino: BigInt(stats.ino) };
}
function sameFileIdentity(a, b) {
  if (a.ino !== b.ino) return false;
  const isWindows = process.platform === "win32";
  if (isWindows && (a.dev === 0n || b.dev === 0n)) {
    return true;
  }
  return a.dev === b.dev;
}
function currentFileIdentity(filePath, operations) {
  try {
    return fileIdentityOf(pathnameStats(filePath, operations));
  } catch {
    return null;
  }
}
function descriptorIdentity(fd, operations) {
  try {
    return fileIdentityOf(descriptorStats(fd, operations));
  } catch {
    return null;
  }
}
function rollbackPriorTarget(filePath, backupPath, expectedIdentity, operations) {
  if (expectedIdentity === null) return;
  const current = currentFileIdentity(filePath, operations);
  if (current === null) return;
  if (expectedIdentity !== null && !sameFileIdentity(current, expectedIdentity)) {
    return;
  }
  try {
    if (backupPath === null) {
      (operations?.unlink ?? fsSync.unlinkSync)(filePath);
    } else {
      (operations?.rename ?? fsSync.renameSync)(backupPath, filePath);
    }
  } catch {
  }
}
function removeBackup(backupPath, operations) {
  if (backupPath === null) return;
  try {
    (operations?.unlink ?? fsSync.unlinkSync)(backupPath);
  } catch {
  }
}
function atomicWriteFileSync(filePath, content, hooks, operations, requirePrivateMode = false) {
  if (operations && (!filePath || path.basename(filePath) !== filePath || filePath === "." || filePath === "..")) throw new RangeError("contained atomic write requires a basename");
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(dir, `.${base}.tmp.${crypto.randomUUID()}`);
  let fd = null;
  let success = false;
  let backupPath = null;
  try {
    if (!operations) ensureDirSync(dir);
    fd = operations ? operations.open(tempPath, fsSync.constants.O_CREAT | fsSync.constants.O_EXCL | fsSync.constants.O_WRONLY, 384) : fsSync.openSync(tempPath, "wx", 384);
    const modeEnforced = privateModeEnforced(fd);
    if (requirePrivateMode && !modeEnforced) {
      throw new Error("atomic write target requires a filesystem that enforces 0600 mode");
    }
    writeAllSync(fd, content, "atomic write");
    fsSync.fsyncSync(fd);
    verifyPrivateTempFile(fd, tempPath, "atomic write", operations, modeEnforced);
    backupPath = preservePriorTarget(filePath, operations);
    hooks?.beforeRename?.({ fd, tempPath });
    renameSyncWithRetry(tempPath, filePath, (src, dst) => {
      (operations?.rename ?? fsSync.renameSync)(src, dst);
    });
    let publishedIdentity = null;
    try {
      verifyPublishedFile(fd, filePath, "atomic write", operations);
      publishedIdentity = descriptorIdentity(fd, operations);
      hooks?.afterRename?.();
      verifyPublishedFile(fd, filePath, "atomic write", operations);
    } catch (error) {
      rollbackPriorTarget(
        filePath,
        backupPath,
        publishedIdentity,
        operations
      );
      throw error;
    }
    fsSync.closeSync(fd);
    fd = null;
    success = true;
    removeBackup(backupPath, operations);
    try {
      if (operations) {
        operations.sync();
      } else {
        const dirFd = fsSync.openSync(dir, "r");
        try {
          fsSync.fsyncSync(dirFd);
        } finally {
          fsSync.closeSync(dirFd);
        }
      }
    } catch {
    }
  } finally {
    if (fd !== null) {
      try {
        fsSync.closeSync(fd);
      } catch {
      }
    }
    if (!success) {
      try {
        (operations?.unlink ?? fsSync.unlinkSync)(tempPath);
      } catch {
      }
      removeBackup(backupPath, operations);
    }
  }
}
function userFileWriteTarget(filePath) {
  if (!isSymbolicLinkAt(filePath)) return filePath;
  try {
    return fsSync.realpathSync(filePath);
  } catch {
  }
  let link = filePath;
  for (let hops = 0; hops < MAX_DANGLING_LINK_HOPS; hops++) {
    const next = path.resolve(fsSync.realpathSync(path.dirname(link)), fsSync.readlinkSync(link));
    if (!isSymbolicLinkAt(next)) return next;
    link = next;
  }
  throw new Error(`too many levels of symbolic links: ${filePath}`);
}
function isSymbolicLinkAt(filePath) {
  try {
    return fsSync.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}
function canWriteInPlace(code, stage, allowInPlace) {
  if (stage.renameReached) {
    if (process.platform === "win32") return RENAME_REFUSAL_CODES.has(code);
    return allowInPlace && MOUNT_RENAME_REFUSAL_CODES.has(code);
  }
  return allowInPlace && !stage.tempFileReady && (code === "EACCES" || code === "EPERM");
}
function writeUserFileInPlaceSync(target, content, identity) {
  const fd = fsSync.openSync(target, "r+");
  try {
    const current = descriptorIdentity(fd);
    if (current === null || !sameFileIdentity(current, identity)) {
      throw new Error(`target was replaced: ${target}`);
    }
    const size = Number(fsSync.fstatSync(fd).size);
    const previous = Buffer.alloc(size);
    let read = 0;
    while (read < size) {
      const count = fsSync.readSync(fd, previous, read, size - read, read);
      if (count === 0) break;
      read += count;
    }
    if (read !== size) {
      throw new Error(`target changed while it was read: ${target}`);
    }
    try {
      fsSync.ftruncateSync(fd, 0);
      writeAllSync(fd, content, "in-place write", 0);
      fsSync.fsyncSync(fd);
    } catch (error) {
      try {
        fsSync.ftruncateSync(fd, 0);
        writeAllSync(fd, previous, "in-place restore", 0);
        fsSync.fsyncSync(fd);
      } catch (restoreError) {
        throw new Error(
          `in-place write failed (${error.message}) and the previous content could not be restored (${restoreError.message}): ${target}`
        );
      }
      throw error;
    }
  } finally {
    fsSync.closeSync(fd);
  }
}
function atomicReplaceUserFileSync(filePath, content, expected, testHooks, options) {
  const target = userFileWriteTarget(filePath);
  const stats = fsSync.lstatSync(target, { bigint: true });
  if (!stats.isFile()) {
    throw new Error(`target is not a regular file: ${target}`);
  }
  const dir = path.dirname(target);
  const dirStats = fsSync.lstatSync(dir, { bigint: true });
  try {
    fsSync.accessSync(target, fsSync.constants.W_OK);
  } catch {
    throw new Error(`target is not writable: ${target}`);
  }
  if (stats.nlink > 1n) {
    throw new Error(
      `target has ${stats.nlink} hard links; refusing to replace it because the rename would split them`
    );
  }
  if (!sameFileIdentity(fileIdentityOf(stats), fileIdentityOf(expected))) {
    throw new Error(`target was replaced: ${target}`);
  }
  if (stats.mtimeMs !== expected.mtimeMs) {
    throw new Error(`target was modified after it was read: ${target}`);
  }
  const mode = testHooks?.mode ?? Number(stats.mode) & 4095;
  const uid = Number(stats.uid);
  const gid = Number(stats.gid);
  const stage = { tempFileReady: false, renameReached: false };
  try {
    atomicWriteFileSync(target, content, {
      beforeRename: ({ fd }) => {
        stage.tempFileReady = true;
        testHooks?.beforeTargetRecheck?.();
        fsSync.fchmodSync(fd, mode);
        try {
          fsSync.fchownSync(fd, uid, gid);
        } catch (error) {
          if (error.code !== "EPERM") throw error;
        }
        const current = fsSync.lstatSync(target, { bigint: true });
        const currentDir = fsSync.lstatSync(dir, { bigint: true });
        if (!sameFileIdentity(fileIdentityOf(current), fileIdentityOf(stats)) || !sameFileIdentity(fileIdentityOf(currentDir), fileIdentityOf(dirStats))) {
          throw new Error(`target was replaced: ${target}`);
        }
        stage.renameReached = true;
      }
    });
  } catch (error) {
    const code = error.code ?? "";
    if (!canWriteInPlace(code, stage, options?.allowInPlace === true)) {
      throw error;
    }
    writeUserFileInPlaceSync(target, content, fileIdentityOf(stats));
    if (testHooks?.mode !== void 0) fsSync.chmodSync(target, testHooks.mode);
    return { fallback: true };
  }
  return { fallback: false };
}
var fsSync, path, crypto, MODE_UNSUPPORTED_CODES, MAX_DANGLING_LINK_HOPS, RENAME_REFUSAL_CODES, MOUNT_RENAME_REFUSAL_CODES, ATOMIC_BATCH_MAX_CONTENT_BYTES;
var init_atomic_write = __esm({
  "src/lib/atomic-write.ts"() {
    "use strict";
    fsSync = __toESM(require("fs"), 1);
    path = __toESM(require("path"), 1);
    crypto = __toESM(require("crypto"), 1);
    MODE_UNSUPPORTED_CODES = /* @__PURE__ */ new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);
    MAX_DANGLING_LINK_HOPS = 40;
    RENAME_REFUSAL_CODES = /* @__PURE__ */ new Set(["EPERM", "EBUSY", "EACCES"]);
    MOUNT_RENAME_REFUSAL_CODES = /* @__PURE__ */ new Set(["EBUSY", "EXDEV"]);
    ATOMIC_BATCH_MAX_CONTENT_BYTES = 1024 * 1024;
  }
});

// src/features/enclosing-symbol/index.ts
var MAX_FILE_BYTES, AST_GREP_INSTALL_COMMAND, JS_RULE, LANGUAGE_BY_EXTENSION;
var init_enclosing_symbol = __esm({
  "src/features/enclosing-symbol/index.ts"() {
    "use strict";
    init_global_node_modules();
    MAX_FILE_BYTES = 512 * 1024;
    AST_GREP_INSTALL_COMMAND = "npm install -g @ast-grep/napi@0.31";
    JS_RULE = {
      functions: ["function_declaration", "generator_function_declaration", "method_definition"],
      classes: ["class_declaration"],
      boundFunctions: ["arrow_function", "function_expression"]
    };
    LANGUAGE_BY_EXTENSION = {
      ".js": { lang: "JavaScript", ...JS_RULE },
      ".mjs": { lang: "JavaScript", ...JS_RULE },
      ".cjs": { lang: "JavaScript", ...JS_RULE },
      ".jsx": { lang: "JavaScript", ...JS_RULE },
      ".ts": { lang: "TypeScript", ...JS_RULE },
      ".mts": { lang: "TypeScript", ...JS_RULE },
      ".cts": { lang: "TypeScript", ...JS_RULE },
      ".tsx": { lang: "Tsx", ...JS_RULE },
      ".py": {
        lang: "Python",
        functions: ["function_definition"],
        classes: ["class_definition"],
        boundFunctions: []
      },
      ".go": {
        lang: "Go",
        functions: ["function_declaration", "method_declaration"],
        classes: [],
        boundFunctions: []
      },
      ".rs": { lang: "Rust", functions: ["function_item"], classes: [], boundFunctions: [] },
      ".java": {
        lang: "Java",
        functions: ["method_declaration", "constructor_declaration"],
        classes: ["class_declaration"],
        boundFunctions: []
      }
    };
  }
});

// src/utils/frontmatter.ts
var init_frontmatter = __esm({
  "src/utils/frontmatter.ts"() {
    "use strict";
    init_utf8_bom();
  }
});

// src/agents/standing-principles.ts
var init_standing_principles = __esm({
  "src/agents/standing-principles.ts"() {
    "use strict";
    init_frontmatter();
  }
});

// src/agents/utils.ts
var init_utils = __esm({
  "src/agents/utils.ts"() {
    "use strict";
    init_frontmatter();
    init_standing_principles();
  }
});

// src/utils/skininthegamebros-user.ts
var init_skininthegamebros_user = __esm({
  "src/utils/skininthegamebros-user.ts"() {
    "use strict";
  }
});

// src/agents/skininthegamebros-guidance.ts
var init_skininthegamebros_guidance = __esm({
  "src/agents/skininthegamebros-guidance.ts"() {
    "use strict";
    init_skininthegamebros_user();
  }
});

// src/agents/prompt-helpers.ts
function getPackageDir() {
  if (typeof __dirname !== "undefined" && __dirname) {
    const currentDirName = (0, import_path7.basename)(__dirname);
    const parentDirName = (0, import_path7.basename)((0, import_path7.dirname)(__dirname));
    if (currentDirName === "bridge") {
      return (0, import_path7.join)(__dirname, "..");
    }
    if (currentDirName === "agents" && (parentDirName === "src" || parentDirName === "dist")) {
      return (0, import_path7.join)(__dirname, "..", "..");
    }
  }
  try {
    const __filename2 = (0, import_url2.fileURLToPath)(importMetaUrl);
    const __dirname2 = (0, import_path7.dirname)(__filename2);
    const currentDirName = (0, import_path7.basename)(__dirname2);
    if (currentDirName === "bridge") {
      return (0, import_path7.join)(__dirname2, "..");
    }
    return (0, import_path7.join)(__dirname2, "..", "..");
  } catch {
  }
  return process.cwd();
}
function getValidAgentRoles() {
  if (_cachedRoles) return _cachedRoles;
  try {
    if (typeof __AGENT_ROLES__ !== "undefined" && Array.isArray(__AGENT_ROLES__) && __AGENT_ROLES__.length > 0) {
      _cachedRoles = __AGENT_ROLES__;
      return _cachedRoles;
    }
  } catch {
  }
  try {
    const agentsDir = (0, import_path7.join)(getPackageDir(), "agents");
    const files = (0, import_fs4.readdirSync)(agentsDir);
    _cachedRoles = files.filter((f) => f.endsWith(".md")).map((f) => (0, import_path7.basename)(f, ".md")).sort();
  } catch (err) {
    console.error("[prompt-injection] CRITICAL: Could not scan agents/ directory for role discovery:", err);
    _cachedRoles = [];
  }
  return _cachedRoles;
}
function wrapUntrustedCliResponse(content, metadata) {
  return `
--- UNTRUSTED CLI RESPONSE (${metadata.tool}:${metadata.source}) ---
${content}
--- END UNTRUSTED CLI RESPONSE ---
`;
}
var import_fs4, import_path7, import_url2, _cachedRoles, VALID_AGENT_ROLES;
var init_prompt_helpers = __esm({
  "src/agents/prompt-helpers.ts"() {
    "use strict";
    import_fs4 = require("fs");
    import_path7 = require("path");
    import_url2 = require("url");
    init_utils();
    init_skininthegamebros_guidance();
    _cachedRoles = null;
    VALID_AGENT_ROLES = getValidAgentRoles();
  }
});

// src/tools/tool-output.ts
function capToolText(text2, maxBytes, dropped = 0) {
  if (!Number.isInteger(maxBytes) || maxBytes < 64) {
    throw new RangeError(`maxBytes must be an integer of at least 64, got ${maxBytes}`);
  }
  const bytes = Buffer.from(text2, "utf8");
  if (dropped === 0 && bytes.length <= maxBytes) return text2;
  const total = bytes.length + dropped;
  let keep = Math.min(bytes.length, maxBytes - Buffer.byteLength(cutNote(total)));
  while (keep > 0 && (bytes[keep] & 192) === 128) keep--;
  return bytes.subarray(0, keep).toString("utf8") + cutNote(total - keep);
}
function frameUntrusted(text2, meta) {
  return wrapUntrustedCliResponse(text2.split(CLI_END).join(CLI_END_ESCAPED), meta);
}
var CLI_END, CLI_END_ESCAPED, cutNote;
var init_tool_output = __esm({
  "src/tools/tool-output.ts"() {
    "use strict";
    init_prompt_helpers();
    init_security_config();
    init_worktree_paths();
    CLI_END = "--- END UNTRUSTED CLI RESPONSE ---";
    CLI_END_ESCAPED = "--- END UNTRUSTED CLI RESPONSE ~~~";
    cutNote = (cut) => `
[${cut} bytes cut]`;
  }
});

// src/tools/codegraph-tools.ts
function killChildTree(child, platform = process.platform) {
  const pid = child.pid;
  if (pid === void 0) return;
  if (platform === "win32") {
    let failed = false;
    try {
      const result = (0, import_child_process2.spawnSync)("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 2e3 });
      failed = Boolean(result.error) || result.status !== 0;
    } catch {
      failed = true;
    }
    if (failed) {
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
    }
  }
}
function killActiveChildrenSync() {
  for (const child of activeChildren) killChildTree(child, process.platform);
  activeChildren.clear();
}
function unregisterLifecycleHooks() {
  if (!lifecycleHooksRegistered) return;
  lifecycleHooksRegistered = false;
  process.off("exit", onProcessExit);
  for (const signal of HANDLED_SIGNALS) process.off(signal, signalHandlers[signal]);
}
function registerLifecycleHooks() {
  if (lifecycleHooksRegistered) return;
  lifecycleHooksRegistered = true;
  process.on("exit", onProcessExit);
  for (const signal of HANDLED_SIGNALS) process.prependListener(signal, signalHandlers[signal]);
}
function onProcessExit() {
  killActiveChildrenSync();
  lifecycleHooksRegistered = false;
}
function onSignal(signal) {
  const soleHandler = process.listenerCount(signal) <= 1;
  killActiveChildrenSync();
  unregisterLifecycleHooks();
  if (soleHandler) {
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(signal === "SIGINT" ? 130 : 143);
    }
  }
}
function trackChild(child) {
  activeChildren.add(child);
  registerLifecycleHooks();
}
function untrackChild(child) {
  activeChildren.delete(child);
  if (activeChildren.size === 0) unregisterLifecycleHooks();
}
function codegraphExecutable() {
  const configured = process.env.OMC_CODEGRAPH_BIN?.trim();
  if (!configured) return "codegraph";
  if (!(0, import_path8.isAbsolute)(configured) || !(0, import_fs5.statSync)(configured, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("OMC_CODEGRAPH_BIN must be the absolute path of an existing codegraph executable file.");
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(configured)) {
    throw new Error("OMC_CODEGRAPH_BIN must be a native codegraph.exe: a .cmd or .bat shim cannot be started without a shell.");
  }
  return configured;
}
function runCodegraphCli(file, args, cwd, timeoutMs = CODEGRAPH_TIMEOUT_MS) {
  hardenWindowsExeSearch();
  return new Promise((resolve10, reject) => {
    let settled = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const child = (0, import_child_process2.spawn)(file, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32"
    });
    const settle = (finish) => {
      if (settled) return;
      settled = true;
      untrackChild(child);
      clearTimeout(deadline);
      finish();
    };
    const outputTooLarge = () => settle(() => {
      killChildTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(new Error("codegraph output is too large."));
    });
    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > CLI_STDOUT_MAX_BYTES) outputTooLarge();
      else stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      if (settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > CLI_STDOUT_MAX_BYTES) outputTooLarge();
      else stderrChunks.push(chunk);
    });
    child.on("error", (error) => settle(() => reject(error)));
    child.on("close", (code, signal) => {
      killChildTree(child);
      settle(() => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        if (signal) {
          const signalNote = `codegraph was terminated by signal ${signal}.`;
          resolve10({ code: 1, stdout, stderr: [signalNote, stderr.trim()].filter(Boolean).join("\n") });
          return;
        }
        resolve10({ code: code ?? 1, stdout, stderr });
      });
    });
    trackChild(child);
    const deadline = setTimeout(() => {
      settle(() => {
        killChildTree(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        reject(new Error(`codegraph timed out after ${Math.round(timeoutMs / 1e3)} s.`));
      });
    }, timeoutMs);
  });
}
function buildArgs(op, target, input, cwd) {
  if (op === "status") return ["status", cwd, "--json"];
  if (op === "search") {
    return ["query", target, "--json", "--limit", String(input.limit ?? SEARCH_LIMIT_DEFAULT), "--path", cwd];
  }
  if (op === "explore") {
    const args2 = ["explore", target, "--path", cwd];
    if (input.maxFiles !== void 0) args2.push("--max-files", String(input.maxFiles));
    return args2;
  }
  const args = [op, target, "--json"];
  if ((op === "callers" || op === "callees") && input.limit !== void 0) args.push("--limit", String(input.limit));
  return [...args, "--path", cwd];
}
function refLine(ref) {
  const file = ref.filePath ?? ref.file;
  const line = ref.startLine ?? ref.line;
  return `  - ${String(ref.name)} (${String(ref.kind)}), ${String(file)}:${String(line)}`;
}
function listOf(data, key) {
  const list = data[key];
  if (!Array.isArray(list)) throw new Error(`codegraph output has no list "${key}".`);
  return list;
}
function staleNote(data) {
  const changed = data.changedOnDisk;
  if (!Array.isArray(changed) || changed.length === 0) return "";
  const files = changed.map((entry) => {
    if (typeof entry === "string") return entry;
    const ref = entry;
    return String(ref?.filePath ?? ref?.file ?? JSON.stringify(entry));
  });
  return `These files changed after the last index, so lines may be off and new callers may be missing: ${files.join(", ")}. Run codegraph sync before trusting these lines.`;
}
function render(op, target, stdout, limit) {
  if (op === "explore") return stdout.trim() || `No exploration results for "${target}".`;
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const text2 = stdout.trim();
    if (text2 === "") throw new Error(`codegraph ${op} returned no output.`);
    return text2;
  }
  if (op === "search") {
    if (!Array.isArray(parsed)) throw new Error("codegraph search returned no list of symbols.");
    const hits = parsed;
    if (hits.length === 0) return `No symbols matched "${target}".`;
    return [
      `${hits.length} symbol(s) matching "${target}":`,
      ...hits.map(({ node }) => {
        const exported = node.isExported ? " [exported]" : "";
        const signature = node.signature ? ` ${String(node.signature)}` : "";
        return `  - ${String(node.name)} (${String(node.kind)})${signature}${exported}, ${String(node.filePath ?? node.file)}:${String(node.startLine ?? node.line)}`;
      })
    ].join("\n");
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error(`codegraph ${op} returned no object.`);
  const data = parsed;
  if (op === "callers" || op === "callees") {
    const symbol = String(data.symbol ?? target);
    const list = listOf(data, op);
    const stale = staleNote(data);
    if (list.length === 0) {
      const none = op === "callers" ? `No callers found for "${symbol}".` : `"${symbol}" has no recorded callees.`;
      return [none, stale].filter(Boolean).join("\n");
    }
    const heading = op === "callers" ? "caller(s) of" : "callee(s) of";
    const total = typeof data.total === "number" ? data.total : list.length;
    const partial = data.truncated === true || total > list.length;
    const count = partial ? `${list.length} of ${total}` : String(list.length);
    let note = "";
    if (partial) {
      note = (limit ?? CALLERS_LIMIT_DEFAULT) < 100 ? " The list is cut at the limit; pass a larger limit (max 100) to see more." : " The list is cut at the maximum limit (100); narrow the target or use impact.";
    }
    return [`${count} ${heading} "${symbol}":${note}`, stale, ...list.map(refLine)].filter(Boolean).join("\n");
  }
  if (op === "impact") {
    const cut = data.truncated === true ? " The result is truncated at the CLI safety budget, so these counts are partial." : "";
    const header = `Impact of changing "${String(data.symbol ?? target)}" (depth ${String(data.depth)}): ${String(data.nodeCount)} node(s), ${String(data.edgeCount)} edge(s) affected.${cut}`;
    const affected = Array.isArray(data.affected) ? data.affected : [];
    const top = [header, staleNote(data)].filter(Boolean);
    return affected.length === 0 ? top.join("\n") : [...top, "Affected:", ...affected.map(refLine)].join("\n");
  }
  if (!data.initialized) return `CodeGraph is not initialized for ${String(data.projectPath)}. Run \`codegraph init\`.`;
  const lines = [
    `CodeGraph index for ${String(data.projectPath)}:`,
    `  files: ${String(data.fileCount)}, nodes: ${String(data.nodeCount)}, edges: ${String(data.edgeCount)}`
  ];
  if (Array.isArray(data.languages) && data.languages.length > 0) lines.push(`  languages: ${data.languages.join(", ")}`);
  const pending = data.pendingChanges;
  if (pending && (pending.added || pending.modified || pending.removed)) {
    lines.push(`  pending sync: +${pending.added} ~${pending.modified} -${pending.removed}`);
  }
  return lines.join("\n");
}
function framed(text2, op) {
  const meta = { tool: "codegraph", source: op };
  const overhead = Buffer.byteLength(frameUntrusted("", meta));
  return frameUntrusted(capToolText(text2, OUTPUT_MAX_BYTES - overhead), meta);
}
function fail(text2) {
  return { content: [{ type: "text", text: text2 }], isError: true };
}
function sessionProjectRoot(projectRoot) {
  const resolved = (0, import_path8.resolve)(projectRoot);
  if (!(0, import_fs5.statSync)(resolved, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`workingDirectory '${projectRoot}' does not exist or is not accessible.`);
  }
  return getGitTopLevel(resolved) ?? resolved;
}
function createCodegraphHandler(boundProjectRoot) {
  return async (args) => {
    hardenWindowsExeSearch();
    const parsed = inputSchema.safeParse(args ?? {});
    if (!parsed.success) {
      return fail(`Invalid input: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
    }
    const input = parsed.data;
    const op = input.op;
    const target = input.target?.trim() ?? "";
    if (op !== "status" && target === "") return fail(`${op} needs a non-empty target.`);
    if (target.startsWith("-")) return fail('target cannot start with "-".');
    try {
      const executable = codegraphExecutable();
      const cwd = boundProjectRoot === void 0 ? validateWorkingDirectory() : sessionProjectRoot(boundProjectRoot);
      const run = await runCodegraphCli(executable, buildArgs(op, target, input, cwd), cwd);
      if (run.code !== 0) {
        const stderr = run.stderr.toLowerCase();
        if (stderr.includes("not initialized") || stderr.includes("no index")) {
          return fail(INIT_ADVICE);
        }
        const diagnostic = run.stderr.trim() || "no diagnostic output";
        return fail(framed(`codegraph ${op} exited with code ${run.code}.
${diagnostic}`, op));
      }
      return { content: [{ type: "text", text: framed(render(op, target, run.stdout, input.limit), op) }] };
    } catch (error) {
      if (error.code === "ENOENT") return fail(INSTALL_ADVICE);
      return fail(error instanceof Error ? error.message : String(error));
    }
  };
}
var import_child_process2, import_fs5, import_path8, CODEGRAPH_TIMEOUT_MS, OUTPUT_MAX_BYTES, CLI_STDOUT_MAX_BYTES, SEARCH_LIMIT_DEFAULT, CALLERS_LIMIT_DEFAULT, INSTALL_ADVICE, INIT_ADVICE, OPERATIONS, codegraphSchema, inputSchema, activeChildren, lifecycleHooksRegistered, HANDLED_SIGNALS, signalHandlers, codegraphTool;
var init_codegraph_tools = __esm({
  "src/tools/codegraph-tools.ts"() {
    "use strict";
    import_child_process2 = require("child_process");
    import_fs5 = require("fs");
    import_path8 = require("path");
    init_zod();
    init_worktree_paths();
    init_windows_search();
    init_tool_output();
    CODEGRAPH_TIMEOUT_MS = 6e4;
    OUTPUT_MAX_BYTES = 24 * 1024;
    CLI_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
    SEARCH_LIMIT_DEFAULT = 10;
    CALLERS_LIMIT_DEFAULT = 20;
    INSTALL_ADVICE = "The codegraph CLI is not installed. Install it with: npm i -g @colbymchenry/codegraph, then run codegraph init in the project." + (process.platform === "win32" ? " On Windows the CLI must be a native codegraph.exe: an npm .cmd shim cannot be started without a shell." : "");
    INIT_ADVICE = "CodeGraph is not initialized for this project. Run `codegraph init` in the project root.";
    OPERATIONS = ["explore", "search", "callers", "callees", "impact", "status"];
    codegraphSchema = {
      op: external_exports.enum(OPERATIONS).describe("explore: context for a question; search: symbol search; callers, callees, impact: need target; status: index health"),
      target: external_exports.string().optional().describe("Question (explore), query (search) or symbol (callers, callees, impact). Unused by status."),
      limit: external_exports.number().int().min(1).max(100).optional().describe("results, 1 to 100 (search default 10; callers, callees 20)"),
      maxFiles: external_exports.number().int().min(1).max(100).optional().describe("explore: source files, 1 to 100")
    };
    inputSchema = external_exports.object(codegraphSchema);
    activeChildren = /* @__PURE__ */ new Set();
    lifecycleHooksRegistered = false;
    HANDLED_SIGNALS = ["SIGINT", "SIGTERM"];
    signalHandlers = {
      SIGINT: () => onSignal("SIGINT"),
      SIGTERM: () => onSignal("SIGTERM")
    };
    codegraphTool = {
      name: "codegraph",
      description: "Project code graph via the local CodeGraph CLI: explore context for a question, search symbols, callers, callees, impact of a symbol, index status. Read-only; needs codegraph init.",
      annotations: { readOnlyHint: true },
      schema: codegraphSchema,
      handler: createCodegraphHandler()
    };
  }
});

// src/tools/ast-tools.ts
async function getSgModule() {
  if (sgLoadFailed) {
    return null;
  }
  if (!sgModule) {
    try {
      const require2 = (0, import_module.createRequire)(
        importMetaUrl || __filename || process.cwd() + "/"
      );
      sgModule = require2("@ast-grep/napi");
    } catch {
      try {
        sgModule = await import("@ast-grep/napi");
      } catch (error) {
        sgLoadFailed = true;
        sgLoadError = error instanceof Error ? error.message : String(error);
        return null;
      }
    }
  }
  return sgModule;
}
function validateToolPath(inputPath) {
  const resolved = (0, import_path9.resolve)(inputPath);
  if (!isToolPathRestricted()) {
    return resolved;
  }
  const projectProbe = probeGitTopLevel(process.cwd());
  if (projectProbe.status !== "ok") {
    throw new Error(
      `Path restricted: unable to verify the project root because the Git probe failed. Disable via security.restrictToolPaths in .claude/omc.jsonc or unset OMC_SECURITY.`
    );
  }
  const projectRoot = projectProbe.root;
  const normalizedRoot = (0, import_path9.normalize)(projectRoot);
  const normalizedPath = (0, import_path9.normalize)(resolved);
  const rel = (0, import_path9.relative)(normalizedRoot, normalizedPath);
  if (rel.startsWith("..") || (0, import_path9.isAbsolute)(rel)) {
    throw new Error(
      `Path restricted: '${inputPath}' is outside the project root '${projectRoot}'. Disable via security.restrictToolPaths in .claude/omc.jsonc or unset OMC_SECURITY.`
    );
  }
  let realRoot;
  let realPath;
  try {
    realRoot = safeRealpath(normalizedRoot, { strict: true });
    realPath = safeRealpath(normalizedPath, { strict: true });
  } catch (error) {
    throw new Error(
      `Path restricted: '${inputPath}' cannot be resolved (${error.message}). Disable via security.restrictToolPaths in .claude/omc.jsonc or unset OMC_SECURITY.`
    );
  }
  const realRel = (0, import_path9.relative)(realRoot, realPath);
  if (realRel.startsWith("..") || (0, import_path9.isAbsolute)(realRel)) {
    throw new Error(
      `Path restricted: '${inputPath}' resolves outside the project root '${projectRoot}'. Disable via security.restrictToolPaths in .claude/omc.jsonc or unset OMC_SECURITY.`
    );
  }
  return resolved;
}
function toLangEnum(sg, language) {
  const langMap = {
    javascript: sg.Lang.JavaScript,
    typescript: sg.Lang.TypeScript,
    tsx: sg.Lang.Tsx,
    python: sg.Lang.Python,
    ruby: sg.Lang.Ruby,
    go: sg.Lang.Go,
    rust: sg.Lang.Rust,
    java: sg.Lang.Java,
    kotlin: sg.Lang.Kotlin,
    swift: sg.Lang.Swift,
    c: sg.Lang.C,
    cpp: sg.Lang.Cpp,
    csharp: sg.Lang.CSharp,
    html: sg.Lang.Html,
    css: sg.Lang.Css,
    json: sg.Lang.Json,
    yaml: sg.Lang.Yaml
  };
  const lang = langMap[language];
  if (!lang) {
    throw new Error(
      `Unsupported language: ${language}. The loaded @ast-grep/napi runtime does not provide this language.
${AST_GREP_RECOVERY_GUIDANCE}`
    );
  }
  return lang;
}
function preProcessAstPattern(language, pattern) {
  const expando = PATTERN_EXPANDO_CHAR[language];
  if (!expando) return pattern;
  let processed = "";
  let dollarCount = 0;
  for (const char of pattern) {
    if (char === "$") {
      dollarCount++;
      continue;
    }
    const codePoint = char.codePointAt(0) ?? 0;
    const needsExpando = codePoint >= 65 && codePoint <= 90 || char === "_" || dollarCount === 3;
    processed += (needsExpando ? expando : "$").repeat(dollarCount);
    dollarCount = 0;
    processed += char;
  }
  const trailing = dollarCount === 3 ? expando : "$";
  return processed + trailing.repeat(dollarCount);
}
function hasParseError(node) {
  if (node.kind() === "ERROR") return true;
  const children = node.children();
  if (children.length === 0) return node.kind() !== "" && node.text() === "";
  return children.some(hasParseError);
}
function patternProbeText(pattern) {
  return pattern.replace(/\$\$\$[A-Z_0-9]*/g, "a").replace(/\$[A-Z_][A-Z_0-9]*/g, "x");
}
function patternRunsInChild(sg, lang, pattern) {
  const langName = Object.entries(sg.Lang).find(([, value]) => value === lang)?.[0];
  if (langName === void 0) return "rejected";
  let napiPath;
  try {
    napiPath = (0, import_module.createRequire)(importMetaUrl || __filename || process.cwd() + "/").resolve("@ast-grep/napi");
  } catch {
    return "rejected";
  }
  const probe = (0, import_node_child_process2.spawnSync)(process.execPath, ["-e", PATTERN_PROBE_SCRIPT, napiPath], {
    input: JSON.stringify({ lang: langName, pattern, text: patternProbeText(pattern) }),
    stdio: ["pipe", "ignore", "ignore"],
    timeout: PATTERN_PROBE_TIMEOUT_MS,
    windowsHide: true
  });
  if (probe.error !== void 0) return "inconclusive";
  if (probe.status === 0) return "accepted";
  if (probe.status === null && probe.signal !== "SIGABRT") return "inconclusive";
  return "rejected";
}
function assertValidAstPattern(sg, lang, language, pattern) {
  const root = sg.parse(lang, preProcessAstPattern(language, pattern)).root();
  const topLevel = root.children().filter((node) => node.text() !== "");
  if (!hasParseError(root) && topLevel.length === 1) return;
  const key = `${language}
${pattern}`;
  let verdict = patternVerdicts.get(key);
  if (verdict === void 0) {
    verdict = patternRunsInChild(sg, lang, pattern);
    if (verdict !== "inconclusive") patternVerdicts.set(key, verdict);
  }
  if (verdict === "inconclusive") {
    throw new Error("Pattern check did not finish: the validation process could not start or timed out. Try again.");
  }
  if (verdict === "rejected") {
    throw new Error("Patterns must be valid AST nodes for the language");
  }
}
function getFilesForLanguage(dirPath, language, limit) {
  const listing = listFilesForLanguages(dirPath, [language], limit);
  return { files: listing.files.get(language) ?? [], truncated: listing.stopped };
}
function getFilesForLanguages(dirPath, languages, limit) {
  return listFilesForLanguages(dirPath, languages, limit).files;
}
function listFilesForLanguages(dirPath, languages, limit) {
  const files = new Map(languages.map((lang) => [lang, []]));
  const langOf = /* @__PURE__ */ new Map();
  for (const [ext, lang] of Object.entries(EXT_TO_LANG)) {
    if (files.has(lang)) langOf.set(ext, lang);
  }
  const limitReached = () => {
    if (limit && (limit.seen > limit.maxEntries || (limit.now?.() ?? Date.now()) > limit.deadline)) {
      limit.stopped = true;
      return true;
    }
    return false;
  };
  function walk(dir) {
    if (limitReached()) return;
    try {
      const entries = (0, import_fs6.readdirSync)(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (limit) limit.seen += 1;
        if (limitReached()) return;
        const fullPath = (0, import_path9.join)(dir, entry.name);
        if (entry.isDirectory()) {
          if (![
            "node_modules",
            ".git",
            "dist",
            "build",
            "__pycache__",
            ".venv",
            "venv"
          ].includes(entry.name)) {
            walk(fullPath);
          }
        } else if (entry.isFile()) {
          const lang = langOf.get((0, import_path9.extname)(entry.name).toLowerCase());
          if (lang !== void 0) files.get(lang)?.push(fullPath);
        }
      }
    } catch {
    }
  }
  const resolvedPath = (0, import_path9.resolve)(dirPath);
  let stat;
  try {
    stat = (0, import_fs6.statSync)(resolvedPath);
  } catch (err) {
    throw new Error(
      `Cannot access path "${resolvedPath}": ${err.message}`
    );
  }
  if (stat.isFile()) {
    for (const lang of languages) files.set(lang, [resolvedPath]);
    return { files, stopped: false };
  }
  walk(resolvedPath);
  return { files, stopped: limit?.stopped === true };
}
function searchedFilesLine(scope, searchedFiles, timeLimited, language, path2) {
  if (!timeLimited) {
    return `Searched ${searchedFiles} ${language} file(s) in ${path2}`;
  }
  const count = scope.truncated ? `${searchedFiles}` : `${searchedFiles} of ${scope.files.length}`;
  return `Searched ${count} ${language} file(s) in ${path2} (time limit reached; results may be incomplete)
Narrow "path" to search the rest.`;
}
function checkoutOf(dir, cache) {
  const known = cache.get(dir);
  if (known !== void 0) return known;
  const parent = (0, import_path9.dirname)(dir);
  const found = (0, import_fs6.existsSync)((0, import_path9.join)(dir, ".git")) ? dir : parent === dir ? null : checkoutOf(parent, cache);
  cache.set(dir, found);
  return found;
}
function rewriteExcludedFiles(searchRoot, files) {
  const excluded = /* @__PURE__ */ new Map();
  const root = (0, import_path9.resolve)(searchRoot);
  if ((0, import_fs6.statSync)(root).isFile()) return excluded;
  const checkouts = /* @__PURE__ */ new Map();
  const inNestedCheckout = (dir) => dir !== root && dir.startsWith(root + import_path9.sep) && ((0, import_fs6.existsSync)((0, import_path9.join)(dir, ".git")) || inNestedCheckout((0, import_path9.dirname)(dir)));
  const rootInGit = checkoutOf(root, checkouts) !== null;
  const candidates = [];
  for (const file of files) {
    if (rootInGit && inNestedCheckout((0, import_path9.dirname)(file))) {
      excluded.set(file, "inside a nested checkout");
    } else {
      candidates.push(file);
    }
  }
  const byCheckout = /* @__PURE__ */ new Map();
  for (const file of candidates) {
    const repo = checkoutOf((0, import_path9.dirname)(file), checkouts);
    if (repo === null) continue;
    const group = byCheckout.get(repo);
    if (group) group.push(file);
    else byCheckout.set(repo, [file]);
  }
  for (const [repo, group] of byCheckout) {
    const relToFile = new Map(group.map((file) => [(0, import_path9.relative)(repo, file), file]));
    let ignored = "";
    try {
      ignored = (0, import_child_process3.execFileSync)("git", ["check-ignore", "-z", "--stdin"], {
        cwd: repo,
        input: [...relToFile.keys()].join("\0"),
        encoding: "utf-8",
        maxBuffer: CHECK_IGNORE_MAX_BUFFER,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      const { status, stderr } = error;
      if (status !== 1) {
        throw new Error(
          `git check-ignore failed in ${repo} (exit ${status ?? "unknown"}): ${String(stderr ?? "").trim()}`
        );
      }
    }
    for (const path2 of ignored.split("\0")) {
      const file = relToFile.get(path2);
      if (file !== void 0) excluded.set(file, "ignored by git");
    }
  }
  return excluded;
}
function formatMatchLines(startLine, endLine, context, fileContent) {
  const lines = fileContent.split("\n");
  const contextStart = Math.max(0, startLine - context - 1);
  const contextEnd = Math.min(lines.length, endLine + context);
  const contextLines = lines.slice(contextStart, contextEnd);
  const numberedLines = contextLines.map((line, i) => {
    const lineNum = contextStart + i + 1;
    const isMatch = lineNum >= startLine && lineNum <= endLine;
    const prefix = isMatch ? ">" : " ";
    return `${prefix} ${lineNum.toString().padStart(4)}: ${line}`;
  });
  return numberedLines.join("\n");
}
var import_fs6, import_child_process3, import_path9, import_module, import_node_child_process2, sgModule, sgLoadFailed, sgLoadError, AST_GREP_RECOVERY_GUIDANCE, AST_GREP_TIME_BUDGET_MS, MAX_SHOWN_CHANGES, PATTERN_EXPANDO_CHAR, patternVerdicts, PATTERN_PROBE_TIMEOUT_MS, PATTERN_PROBE_SCRIPT, SUPPORTED_LANGUAGES, EXT_TO_LANG, CHECK_IGNORE_MAX_BUFFER, astGrepSearchTool, astGrepReplaceTool;
var init_ast_tools = __esm({
  "src/tools/ast-tools.ts"() {
    "use strict";
    init_zod();
    import_fs6 = require("fs");
    import_child_process3 = require("child_process");
    import_path9 = require("path");
    import_module = require("module");
    import_node_child_process2 = require("node:child_process");
    init_worktree_paths();
    init_grouped_file_output();
    init_security_config();
    init_safe_realpath();
    init_atomic_write();
    init_enclosing_symbol();
    init_enclosing_symbol();
    init_codegraph_tools();
    sgModule = null;
    sgLoadFailed = false;
    sgLoadError = "";
    AST_GREP_RECOVERY_GUIDANCE = `Install the supported runtime with: ${AST_GREP_INSTALL_COMMAND}
Then restart Claude Code (or the MCP server) so @ast-grep/napi is reloaded.`;
    AST_GREP_TIME_BUDGET_MS = 2e4;
    MAX_SHOWN_CHANGES = 50;
    PATTERN_EXPANDO_CHAR = {
      c: "_",
      cpp: "_",
      css: "_",
      csharp: "\xB5",
      go: "\xB5",
      html: "z",
      kotlin: "\xB5",
      python: "\xB5",
      ruby: "\xB5",
      rust: "\xB5",
      swift: "\xB5"
    };
    patternVerdicts = /* @__PURE__ */ new Map();
    PATTERN_PROBE_TIMEOUT_MS = 5e3;
    PATTERN_PROBE_SCRIPT = `const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  const { lang, pattern, text } = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  const sg = require(process.argv[1]);
  sg.parse(sg.Lang[lang], text).root().findAll(pattern);
});`;
    SUPPORTED_LANGUAGES = [
      "javascript",
      "typescript",
      "tsx",
      "python",
      "ruby",
      "go",
      "rust",
      "java",
      "kotlin",
      "swift",
      "c",
      "cpp",
      "csharp",
      "html",
      "css",
      "json",
      "yaml"
    ];
    EXT_TO_LANG = {
      ".js": "javascript",
      ".mjs": "javascript",
      ".cjs": "javascript",
      ".jsx": "javascript",
      ".ts": "typescript",
      ".mts": "typescript",
      ".cts": "typescript",
      ".tsx": "tsx",
      ".py": "python",
      ".rb": "ruby",
      ".go": "go",
      ".rs": "rust",
      ".java": "java",
      ".kt": "kotlin",
      ".kts": "kotlin",
      ".swift": "swift",
      ".c": "c",
      ".h": "c",
      ".cpp": "cpp",
      ".cc": "cpp",
      ".cxx": "cpp",
      ".hpp": "cpp",
      ".cs": "csharp",
      ".html": "html",
      ".htm": "html",
      ".css": "css",
      ".json": "json",
      ".yaml": "yaml",
      ".yml": "yaml"
    };
    CHECK_IGNORE_MAX_BUFFER = 256 * 1024 * 1024;
    astGrepSearchTool = {
      name: "ast_grep_search",
      description: `Search for code patterns using AST matching. More precise than text search.

Use meta-variables in patterns:
- $NAME - matches any single AST node (identifier, expression, etc.)
- $$$ARGS - matches multiple nodes (for function arguments, list items, etc.)

Examples:
- "function $NAME($$$ARGS)" - find all function declarations
- "console.log($MSG)" - find all console.log calls
- "if ($COND) { $$$BODY }" - find all if statements
- "$X === null" - find null equality checks
- "import $$$IMPORTS from '$MODULE'" - find imports

Stops after about 20 seconds and says so in the result.

Note: Patterns must be valid AST nodes for the language.`,
      schema: {
        pattern: external_exports.string().describe("AST pattern with meta-variables ($VAR, $$$VARS)"),
        language: external_exports.enum(SUPPORTED_LANGUAGES).describe("Programming language"),
        path: external_exports.string().optional().describe("Directory or file to search (default: current directory)"),
        context: external_exports.number().int().min(0).max(10).optional().describe("Lines of context around matches (default: 2)"),
        maxResults: external_exports.number().int().min(1).max(100).optional().describe("Maximum results to return (default: 20)")
      },
      handler: async (args, options = {}) => {
        const {
          pattern,
          language,
          path: path2 = ".",
          context = 2,
          maxResults = 20
        } = args;
        try {
          const validatedPath = validateToolPath(path2);
          const sg = await getSgModule();
          if (!sg) {
            return {
              content: [
                {
                  type: "text",
                  text: `@ast-grep/napi is not available.
${AST_GREP_RECOVERY_GUIDANCE}
Error: ${sgLoadError}`
                }
              ]
            };
          }
          const now = options.now ?? Date.now;
          const budget = options.timeBudgetMs ?? AST_GREP_TIME_BUDGET_MS;
          const start = now();
          const deadline = start + budget;
          const limit = { deadline: start + budget / 2, maxEntries: Number.POSITIVE_INFINITY, seen: 0, now };
          const scope = getFilesForLanguage(validatedPath, language, limit);
          const { files } = scope;
          if (files.length === 0) {
            const text2 = scope.truncated ? `No ${language} files found in ${path2}

${searchedFilesLine(scope, 0, true, language, path2)}` : `No ${language} files found in ${path2}`;
            return {
              content: [
                {
                  type: "text",
                  text: text2
                }
              ]
            };
          }
          const lang = toLangEnum(sg, language);
          assertValidAstPattern(sg, lang, language, pattern);
          const hits = [];
          let searchedFiles = 0;
          let timeLimited = false;
          for (const filePath of files) {
            if (hits.length >= maxResults) break;
            if (now() > deadline) {
              timeLimited = true;
              break;
            }
            searchedFiles += 1;
            let content;
            let root;
            try {
              content = (0, import_fs6.readFileSync)(filePath, "utf-8");
              root = sg.parse(lang, content).root();
            } catch {
              continue;
            }
            const matches = root.findAll(pattern);
            for (const match of matches) {
              if (hits.length >= maxResults) break;
              const range = match.range();
              const startLine = range.start.line + 1;
              const endLine = range.end.line + 1;
              hits.push({
                file: filePath,
                startLine,
                body: formatMatchLines(startLine, endLine, context, content)
              });
            }
          }
          const timeLimitReached = scope.truncated || timeLimited;
          if (hits.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `No matches found for pattern: ${pattern}

${searchedFilesLine(scope, searchedFiles, timeLimitReached, language, path2)}

Tip: Ensure the pattern is a valid AST node. For example:
- Use "function $NAME" not just "$NAME"
- Use "console.log($X)" not "console.log"`
                }
              ]
            };
          }
          const header = `Found ${hits.length} match(es) in ${searchedFiles} file(s)
Pattern: ${pattern}

`;
          const body = isGroupedOutputEnabled() ? formatGroupedFiles(hits, { root: groupedOutputRoot() }) : hits.map((hit) => `${hit.file}:${hit.startLine}
${hit.body}`).join("\n\n---\n\n");
          const notices = [
            ...timeLimitReached ? [searchedFilesLine(scope, searchedFiles, true, language, path2)] : [],
            ...hits.length >= maxResults ? [
              `Showing the first ${hits.length} match(es) (result limit reached; more matches may exist \u2014 raise maxResults or narrow "path")`
            ] : []
          ].join("\n\n");
          return {
            content: [
              {
                type: "text",
                text: header + body + (notices ? `

${notices}` : "")
              }
            ]
          };
        } catch (error) {
          return {
            content: [
              {
                type: "text",
                text: `Error in AST search: ${error instanceof Error ? error.message : String(error)}

Common issues:
- Pattern must be a complete AST node
- Language must match file type
- Check that @ast-grep/napi is installed`
              }
            ]
          };
        }
      }
    };
    astGrepReplaceTool = {
      name: "ast_grep_replace",
      description: `Replace code patterns using AST matching. Preserves matched content via meta-variables.

Use meta-variables in both pattern and replacement:
- $NAME in pattern captures a node, use $NAME in replacement to insert it
- $$$ARGS captures multiple nodes

Examples:
- Pattern: "console.log($MSG)" \u2192 Replacement: "logger.info($MSG)"
- Pattern: "var $NAME = $VALUE" \u2192 Replacement: "const $NAME = $VALUE"
- Pattern: "$OBJ.forEach(($ITEM) => { $$$BODY })" \u2192 Replacement: "for (const $ITEM of $OBJ) { $$$BODY }"

Stops after about 20 seconds. A stopped apply (dryRun=false) that found at least one match reports PARTIALLY APPLIED and how many files it left unchanged.

IMPORTANT: dryRun=true (default) only previews changes. Set dryRun=false to apply.`,
      schema: {
        pattern: external_exports.string().describe("Pattern to match"),
        replacement: external_exports.string().describe("Replacement pattern (use same meta-variables)"),
        language: external_exports.enum(SUPPORTED_LANGUAGES).describe("Programming language"),
        path: external_exports.string().optional().describe("Directory or file to search (default: current directory)"),
        dryRun: external_exports.boolean().optional().describe("Preview only, don't apply changes (default: true)")
      },
      handler: async (args, options = {}) => {
        const { pattern, replacement, language, path: path2 = ".", dryRun = true } = args;
        try {
          const validatedPath = validateToolPath(path2);
          const sg = await getSgModule();
          if (!sg) {
            return {
              content: [
                {
                  type: "text",
                  text: `@ast-grep/napi is not available.
${AST_GREP_RECOVERY_GUIDANCE}
Error: ${sgLoadError}`
                }
              ]
            };
          }
          const now = options.now ?? Date.now;
          const budget = options.timeBudgetMs ?? AST_GREP_TIME_BUDGET_MS;
          const start = now();
          const deadline = start + budget;
          const limit = { deadline: start + budget / 2, maxEntries: Number.POSITIVE_INFINITY, seen: 0, now };
          const scope = getFilesForLanguage(validatedPath, language, limit);
          const { files } = scope;
          if (files.length === 0) {
            const text2 = scope.truncated ? `No ${language} files found in ${path2}

${searchedFilesLine(scope, 0, true, language, path2)}` : `No ${language} files found in ${path2}`;
            return {
              content: [
                {
                  type: "text",
                  text: text2
                }
              ]
            };
          }
          const lang = toLangEnum(sg, language);
          assertValidAstPattern(sg, lang, language, pattern);
          const multiCaptureNames = new Set(
            Array.from(
              pattern.matchAll(/(?<![\w$])\$\$\$([A-Z_][A-Z0-9_]*)(?![\w$])/g),
              (m) => m[1]
            )
          );
          const changes = [];
          let totalReplacements = 0;
          let searchedFiles = 0;
          let timeLimited = false;
          const failed = [];
          const unchanged = [];
          const fallbackFiles = [];
          const excluded = rewriteExcludedFiles(validatedPath, files);
          const searched = files.filter((file) => !excluded.has(file));
          for (const filePath of searched) {
            if (now() > deadline) {
              timeLimited = true;
              break;
            }
            searchedFiles += 1;
            try {
              const fd = (0, import_fs6.openSync)(filePath, "r");
              let bytes;
              let snapshot;
              try {
                const stats = (0, import_fs6.fstatSync)(fd, { bigint: true });
                snapshot = { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
                bytes = (0, import_fs6.readFileSync)(fd);
              } finally {
                (0, import_fs6.closeSync)(fd);
              }
              let utf8 = true;
              let content;
              try {
                content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
              } catch {
                utf8 = false;
                content = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
              }
              const root = sg.parse(lang, content).root();
              const matches = root.findAll(pattern);
              if (matches.length === 0) continue;
              if (!utf8) {
                unchanged.push({ file: filePath, message: "not valid UTF-8" });
                continue;
              }
              const edits = [];
              for (const match of matches) {
                const range = match.range();
                const startOffset = range.start.index;
                const endOffset = range.end.index;
                let finalReplacement = replacement;
                const matchedText = match.text();
                try {
                  finalReplacement = replacement.replace(
                    /\$\$\$([A-Z_][A-Z0-9_]*)|\$\$?([A-Z_][A-Z0-9_]*)/g,
                    (metaVar, multiName, singleName) => {
                      if (multiName !== void 0 && multiCaptureNames.has(multiName)) {
                        const nodes = match.getMultipleMatches(multiName);
                        if (nodes.length === 0) return "";
                        return content.slice(
                          nodes[0].range().start.index,
                          nodes[nodes.length - 1].range().end.index
                        );
                      }
                      return match.getMatch(multiName ?? singleName)?.text() ?? metaVar;
                    }
                  );
                } catch {
                }
                edits.push({
                  start: startOffset,
                  end: endOffset,
                  replacement: finalReplacement,
                  line: range.start.line + 1,
                  before: matchedText
                });
              }
              edits.sort((a, b) => a.start - b.start);
              let keptEnd = 0;
              const keptEdits = edits.filter((edit) => {
                if (edit.start < keptEnd) return false;
                keptEnd = edit.end;
                return true;
              });
              let newContent = content;
              const fileChanges = [];
              for (const edit of keptEdits.reverse()) {
                const before = newContent.slice(edit.start, edit.end);
                newContent = newContent.slice(0, edit.start) + edit.replacement + newContent.slice(edit.end);
                fileChanges.push({
                  file: filePath,
                  before,
                  after: edit.replacement,
                  line: edit.line
                });
              }
              if (!dryRun && edits.length > 0) {
                try {
                  validateToolPath(safeRealpath(filePath, { strict: true }));
                  if (atomicReplaceUserFileSync(filePath, newContent, snapshot).fallback) {
                    fallbackFiles.push(filePath);
                  }
                } catch (error) {
                  failed.push({
                    file: filePath,
                    message: error instanceof Error ? error.message : String(error)
                  });
                  continue;
                }
              }
              changes.push(...fileChanges.slice(0, MAX_SHOWN_CHANGES - changes.length));
              totalReplacements += fileChanges.length;
            } catch {
            }
          }
          const skippedNotes = [...excluded].map(([file, reason]) => `Skipped ${file}: ${reason}`);
          const timeLimitReached = scope.truncated || timeLimited;
          if (changes.length === 0 && failed.length === 0 && unchanged.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `No matches found for pattern: ${pattern}

${searchedFilesLine(scope, searchedFiles, timeLimitReached, language, path2)}` + (skippedNotes.length > 0 ? `
${skippedNotes.join("\n")}` : "")
                }
              ]
            };
          }
          const appliedMode = timeLimitReached ? "PARTIALLY APPLIED" : "CHANGES APPLIED";
          const mode = dryRun ? "DRY RUN (no changes applied)" : appliedMode;
          const header = `${mode}

Found ${totalReplacements} replacement(s) in ${searchedFiles} file(s)
Pattern: ${pattern}
Replacement: ${replacement}

`;
          const shownChanges = changes;
          const changeList = isGroupedOutputEnabled() ? formatGroupedFiles(
            shownChanges.map((c) => ({
              file: c.file,
              body: `${c.line}:
  - ${c.before}
  + ${c.after}`
            })),
            { root: groupedOutputRoot() }
          ) : shownChanges.map((c) => `${c.file}:${c.line}
  - ${c.before}
  + ${c.after}`).join("\n\n");
          const footer = totalReplacements > changes.length ? `

... and ${totalReplacements - changes.length} more changes` : "";
          const unreached = [];
          if (!dryRun && timeLimitReached) {
            const notReached = searched.length - searchedFiles;
            if (notReached > 0) {
              unreached.push(
                scope.truncated ? `Left unchanged ${notReached} listed file(s) the time limit did not reach.` : `Left unchanged ${notReached} of ${searched.length} file(s) in ${path2}: the time limit did not reach them.`
              );
            }
            if (scope.truncated) {
              unreached.push("The listing was cut short, so the files it did not list were left unchanged too; their number is unknown.");
            }
          }
          const notices = [
            ...timeLimitReached ? [searchedFilesLine(scope, searchedFiles, true, language, path2)] : [],
            ...unreached,
            ...fallbackFiles.map((file) => `Written in place (rename refused): ${file}`),
            ...failed.map((f) => `Failed to write ${f.file}: ${f.message}`),
            ...unchanged.map((f) => `Left unchanged ${f.file}: ${f.message}`),
            ...skippedNotes
          ].join("\n");
          return {
            content: [
              {
                type: "text",
                text: header + changeList + footer + (notices ? `

${notices}` : "") + (dryRun ? "\n\nTo apply changes, run with dryRun: false" : "")
              }
            ]
          };
        } catch (error) {
          return {
            content: [
              {
                type: "text",
                text: `Error in AST replace: ${error instanceof Error ? error.message : String(error)}`
              }
            ]
          };
        }
      }
    };
  }
});

// src/lib/symbol-extract.ts
function goReceiverType(node) {
  const receiver = node.field("receiver")?.text();
  return receiver?.match(/([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*$/)?.[1];
}
function rustImplType(node) {
  const type = node.field("type")?.text().trim();
  return type?.match(/([A-Za-z_]\w*)(?:<.*>)?$/)?.[1];
}
function makeDef(node, name, kind, parent) {
  const range = node.range();
  const firstLine = node.text().split("\n", 1)[0].trim().replace(/\s*\{$/, "");
  const def = {
    name,
    kind,
    line: range.start.line + 1,
    endLine: range.end.line + 1,
    // Masked before the cut, so a secret cut by the length limit is not left as a fragment that the masker cannot read.
    signature: maskSecrets(firstLine).slice(0, SIGNATURE_MAX)
  };
  if (parent !== void 0) def.parent = parent;
  return def;
}
function declarationNode(node) {
  const parent = node.parent();
  return parent?.kind() === "export_statement" ? parent : node;
}
function boundNames(pattern) {
  switch (pattern?.kind()) {
    case "identifier":
    case "shorthand_property_identifier_pattern":
      return [pattern.text()];
    case "object_pattern":
    case "array_pattern":
    case "rest_pattern":
      return pattern.children().flatMap(boundNames);
    case "pair_pattern":
      return boundNames(pattern.field("value"));
    case "assignment_pattern":
    case "object_assignment_pattern":
      return boundNames(pattern.field("left"));
    default:
      return [];
  }
}
function collectConsts(declaration, out) {
  if (declaration.children()[0]?.text() !== "const") return;
  for (const declarator of declaration.children()) {
    if (declarator.kind() !== "variable_declarator") continue;
    const id = declarator.field("name");
    if (id?.kind() !== "identifier") {
      if (declaration.parent()?.kind() === "export_statement") {
        for (const bound of boundNames(id)) out.push(makeDef(declarationNode(declaration), bound, "const", void 0));
      }
      continue;
    }
    const name = id.text();
    const valueKind = declarator.field("value")?.kind();
    const isFunction = valueKind === "arrow_function" || valueKind === "function_expression" || valueKind === "function";
    out.push(makeDef(declarationNode(declaration), name, isFunction ? "function" : "const", void 0));
  }
}
function collectDefs(node, rules, owner, out) {
  for (const child of node.children()) {
    const kind = child.kind();
    if (rules.containers.has(kind)) {
      collectDefs(child, rules, owner, out);
      continue;
    }
    if (kind === "lexical_declaration") {
      if (owner === void 0) collectConsts(child, out);
      continue;
    }
    const declare = rules.decls[kind];
    if (declare) {
      const name = child.field("name")?.text();
      const declaredOwner = rules.ownerName?.(child) ?? owner;
      const symbolKind = declare(child, declaredOwner);
      if (name !== void 0 && symbolKind !== void 0) {
        out.push(makeDef(declarationNode(child), name, symbolKind, declaredOwner));
      }
    }
    if (rules.members.has(kind)) {
      const memberOwner = rules.ownerName?.(child) ?? child.field("name")?.text();
      collectDefs(child, rules, memberOwner, out);
    }
  }
}
function collectRefs(root, identifiers, out) {
  let end;
  for (const node of root.findAll({ rule: { any: identifiers.map((kind) => ({ kind })) } })) {
    const range = node.range();
    if (end !== void 0 && comparePosition(range.start, end) < 0) continue;
    end = range.end;
    const name = node.text();
    if (name.length >= REF_MIN_LENGTH) out.push({ name, line: range.start.line + 1 });
  }
}
function comparePosition(a, b) {
  return a.line - b.line || a.column - b.column;
}
async function extractSymbols(filePath, opts = {}) {
  const lang = opts.lang ?? EXT_TO_LANG[(0, import_path10.extname)(filePath).toLowerCase()];
  const rules = lang === void 0 ? void 0 : RULES_BY_LANG[lang];
  if (lang === void 0 || rules === void 0) return null;
  const sg = await getSgModule();
  if (!sg) return null;
  const stats = (0, import_fs7.statSync)(filePath);
  const content = opts.source ?? (0, import_fs7.readFileSync)(filePath, "utf-8");
  const root = sg.parse(toLangEnum(sg, lang), content).root();
  const defs = [];
  collectDefs(root, rules, void 0, defs);
  const refs = [];
  collectRefs(root, IDENTIFIER_KINDS[lang], refs);
  return {
    path: filePath,
    lang,
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    sha256: (0, import_crypto2.createHash)("sha256").update(content).digest("hex"),
    defs,
    refs
  };
}
var import_crypto2, import_fs7, import_path10, SIGNATURE_MAX, REF_MIN_LENGTH, fixed, functionOrMethod, TS_RULES, PY_RULES, GO_RULES, RUST_RULES, RULES_BY_LANG, SYMBOL_LANGUAGES, IDENTIFIER_KINDS;
var init_symbol_extract = __esm({
  "src/lib/symbol-extract.ts"() {
    "use strict";
    import_crypto2 = require("crypto");
    import_fs7 = require("fs");
    import_path10 = require("path");
    init_ast_tools();
    init_jev_mask();
    SIGNATURE_MAX = 120;
    REF_MIN_LENGTH = 3;
    fixed = (kind) => () => kind;
    functionOrMethod = (_node, parent) => parent === void 0 ? "function" : "method";
    TS_RULES = {
      decls: {
        function_declaration: fixed("function"),
        generator_function_declaration: fixed("function"),
        class_declaration: fixed("class"),
        abstract_class_declaration: fixed("class"),
        interface_declaration: fixed("interface"),
        type_alias_declaration: fixed("type"),
        enum_declaration: fixed("enum"),
        // A method outside a class body is an object literal member, not a symbol.
        method_definition: (_node, parent) => parent === void 0 ? void 0 : "method"
      },
      containers: /* @__PURE__ */ new Set(["program", "export_statement", "class_body"]),
      members: /* @__PURE__ */ new Set(["class_declaration", "abstract_class_declaration"])
    };
    PY_RULES = {
      decls: {
        function_definition: functionOrMethod,
        class_definition: fixed("class")
      },
      containers: /* @__PURE__ */ new Set(["module", "block", "decorated_definition"]),
      members: /* @__PURE__ */ new Set(["class_definition"])
    };
    GO_RULES = {
      decls: {
        function_declaration: fixed("function"),
        method_declaration: fixed("method"),
        type_spec: (node) => {
          const kind = node.field("type")?.kind();
          if (kind === "struct_type") return "struct";
          if (kind === "interface_type") return "interface";
          return "type";
        }
      },
      containers: /* @__PURE__ */ new Set(["source_file", "type_declaration"]),
      members: /* @__PURE__ */ new Set(),
      ownerName: (node) => node.kind() === "method_declaration" ? goReceiverType(node) : void 0
    };
    RUST_RULES = {
      decls: {
        function_item: functionOrMethod,
        struct_item: fixed("struct"),
        enum_item: fixed("enum"),
        trait_item: fixed("interface"),
        type_item: fixed("type"),
        const_item: fixed("const")
      },
      containers: /* @__PURE__ */ new Set(["source_file", "declaration_list"]),
      members: /* @__PURE__ */ new Set(["trait_item", "impl_item"]),
      ownerName: (node) => node.kind() === "impl_item" ? rustImplType(node) : void 0
    };
    RULES_BY_LANG = {
      javascript: TS_RULES,
      typescript: TS_RULES,
      tsx: TS_RULES,
      python: PY_RULES,
      go: GO_RULES,
      rust: RUST_RULES
    };
    SYMBOL_LANGUAGES = Object.keys(RULES_BY_LANG);
    IDENTIFIER_KINDS = {
      javascript: ["identifier", "private_property_identifier", "property_identifier", "shorthand_property_identifier", "statement_identifier"],
      typescript: [
        "identifier",
        "nested_identifier",
        "nested_type_identifier",
        "private_property_identifier",
        "property_identifier",
        "shorthand_property_identifier",
        "statement_identifier",
        "type_identifier"
      ],
      tsx: [
        "identifier",
        "nested_identifier",
        "nested_type_identifier",
        "private_property_identifier",
        "property_identifier",
        "shorthand_property_identifier",
        "statement_identifier",
        "type_identifier"
      ],
      python: ["identifier"],
      go: ["blank_identifier", "field_identifier", "identifier", "package_identifier", "type_identifier"],
      rust: ["field_identifier", "identifier", "scoped_identifier", "scoped_type_identifier", "shorthand_field_identifier", "type_identifier"]
    };
  }
});

// src/tools/repo-map-tools.ts
var repo_map_tools_exports = {};
__export(repo_map_tools_exports, {
  refreshRepoMap: () => refreshRepoMap,
  repoMapTool: () => repoMapTool
});
function text(message) {
  return { content: [{ type: "text", text: message }] };
}
function keepExisting(root, files) {
  return Object.fromEntries(Object.entries(files).filter(([rel]) => (0, import_fs8.existsSync)((0, import_path11.join)(root, rel))));
}
function cachePath(root) {
  const key = (0, import_crypto3.createHash)("sha256").update(root).digest("hex").slice(0, 16);
  return (0, import_path11.join)(getOmcRoot(root), "state", "repo-map", `${key}.json`);
}
function readCache(path2) {
  try {
    const parsed = JSON.parse((0, import_fs8.readFileSync)(path2, "utf-8"));
    return parsed.version === CACHE_VERSION && parsed.files ? parsed.files : {};
  } catch {
    return {};
  }
}
function writeCache(path2, files) {
  (0, import_fs8.mkdirSync)((0, import_path11.dirname)(path2), { recursive: true });
  const tmp = `${path2}.${process.pid}.tmp`;
  (0, import_fs8.writeFileSync)(tmp, JSON.stringify({ version: CACHE_VERSION, files }));
  (0, import_fs8.renameSync)(tmp, path2);
}
function selectSourceFiles(root, priority, limit) {
  const listed = getFilesForLanguages(root, SYMBOL_LANGUAGES, limit);
  const perLanguage = SYMBOL_LANGUAGES.map((lang) => (listed.get(lang) ?? []).sort());
  const available = perLanguage.reduce((total, files) => total + files.length, 0);
  const selected = /* @__PURE__ */ new Set();
  for (const files of perLanguage) {
    for (const abs of files) {
      if (selected.size < MAX_FILES && priority.has(toPosix((0, import_path11.relative)(root, abs)))) selected.add(abs);
    }
  }
  const next = perLanguage.map(() => 0);
  let took = true;
  while (took && selected.size < MAX_FILES) {
    took = false;
    for (let i = 0; i < perLanguage.length && selected.size < MAX_FILES; i++) {
      const files = perLanguage[i];
      while (next[i] < files.length && selected.has(files[next[i]])) next[i] += 1;
      if (next[i] < files.length) {
        selected.add(files[next[i]]);
        next[i] += 1;
        took = true;
      }
    }
  }
  const counts = SYMBOL_LANGUAGES.map((lang, i) => [
    lang,
    perLanguage[i].filter((abs) => selected.has(abs)).length
  ]).filter(([, count]) => count > 0);
  return { selected: [...selected].sort(), available, counts };
}
async function scanFolder(root, paths, cache) {
  const deadline = Date.now() + FIRST_PASS_MS;
  const scanned = [];
  const next = {};
  let partial = false;
  let changed = false;
  for (const abs of paths) {
    const rel = toPosix((0, import_path11.relative)(root, abs));
    let mtimeMs;
    let size;
    try {
      const stats = (0, import_fs8.statSync)(abs);
      mtimeMs = stats.mtimeMs;
      size = stats.size;
    } catch {
      continue;
    }
    const hit = cache[rel];
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
      next[rel] = hit;
      scanned.push({ rel, defs: hit.defs, refs: hit.refs });
      continue;
    }
    if (Date.now() > deadline) {
      partial = true;
      continue;
    }
    await new Promise((resolve10) => setImmediate(resolve10));
    let symbols;
    try {
      symbols = await extractSymbols(abs);
    } catch {
      continue;
    }
    changed = true;
    if (!symbols) continue;
    const entry = {
      mtimeMs: symbols.mtimeMs,
      size: symbols.size,
      lang: symbols.lang,
      defs: symbols.defs,
      refs: symbols.refs
    };
    next[rel] = entry;
    scanned.push({ rel, defs: entry.defs, refs: entry.refs });
  }
  return { scanned, cache: next, total: paths.length, partial, changed };
}
async function mapFolder(args, limit) {
  const { focus = [], budget_tokens = DEFAULT_BUDGET_TOKENS, path: path2 = "." } = args;
  try {
    const sg = await getSgModule();
    if (!sg) {
      return text(`@ast-grep/napi is not available.
${AST_GREP_RECOVERY_GUIDANCE}`);
    }
    const root = (0, import_path11.resolve)(validateToolPath(path2));
    if (!(0, import_fs8.statSync)(root).isDirectory()) {
      return text(`repo_map maps a folder; ${path2} is not a folder.`);
    }
    const cacheFile = cachePath(root);
    const personal = /* @__PURE__ */ new Set([
      ...focus.map((file) => toPosix((0, import_path11.relative)(root, (0, import_path11.resolve)(root, file)))),
      ...recentGitFiles(root)
    ]);
    const { selected, available, counts } = selectSourceFiles(root, personal, limit);
    const previous = readCache(cacheFile);
    const scan = await scanFolder(root, selected, previous);
    if (scan.changed) writeCache(cacheFile, limit?.stopped ? { ...keepExisting(root, previous), ...scan.cache } : scan.cache);
    const ranked = orderByRank(scan.scanned, personal);
    const notes = [`# Repo map: ${ranked.length} files with definitions, budget ${budget_tokens} tokens`];
    if (available > selected.length) {
      const perLanguage = counts.map(([lang, count]) => `${lang} ${count}`).join(", ");
      notes.push(
        `Capped at ${MAX_FILES} source files: ${selected.length} of ${available} read (${perLanguage}). Files are taken round-robin across languages in path order; focus and recently changed files come first.`
      );
    }
    if (scan.partial) {
      notes.push(
        `Partial map: the first pass stopped after ${FIRST_PASS_MS / 1e3} s; ${scan.scanned.length} of ${scan.total} files read.`
      );
    }
    if (ranked.length === 0) {
      notes.push(`No definitions found in ${path2}.`);
      return text(notes.join("\n"));
    }
    const body = renderBody(ranked, budget_tokens * BYTES_PER_TOKEN);
    return text([...notes, ...body].join("\n"));
  } catch (error) {
    return text(`Error in repo map: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function refreshRepoMap(directory2, maxEntries = REFRESH_MAX_ENTRIES) {
  return mapFolder({ path: directory2 }, { deadline: Date.now() + REFRESH_LIST_MS, maxEntries, seen: 0 });
}
var import_crypto3, import_fs8, import_path11, MAX_FILES, FIRST_PASS_MS, REFRESH_LIST_MS, REFRESH_MAX_ENTRIES, repoMapTool;
var init_repo_map_tools = __esm({
  "src/tools/repo-map-tools.ts"() {
    "use strict";
    import_crypto3 = require("crypto");
    import_fs8 = require("fs");
    import_path11 = require("path");
    init_zod();
    init_worktree_paths();
    init_symbol_extract();
    init_repo_map_core();
    init_repo_map_config();
    init_ast_tools();
    MAX_FILES = 1e3;
    FIRST_PASS_MS = 2e4;
    REFRESH_LIST_MS = 3e4;
    REFRESH_MAX_ENTRIES = 2e5;
    repoMapTool = {
      name: "repo_map",
      description: `Ranked map of the definitions in a folder, cut to a token budget. Files whose names other files use rank first. Focus files and recently changed git files pull the ranking toward them. Each definition is printed as its line number and signature. At most ${MAX_FILES} source files are read; when there are more, the header says how many were read per language. The map is cached per file (path, mtime, size); the first pass over a large tree stops after 20 seconds and says so in its header.`,
      schema: {
        focus: external_exports.array(external_exports.string()).optional().describe("Files to rank first, relative to the folder or absolute"),
        budget_tokens: external_exports.number().int().min(1).max(MAX_BUDGET_TOKENS).optional().describe(`Size of the map in tokens, about 4 bytes each (default: ${DEFAULT_BUDGET_TOKENS}, max: ${MAX_BUDGET_TOKENS})`),
        path: external_exports.string().optional().describe("Folder to map (default: current directory)")
      },
      handler: (args) => mapFolder(args)
    };
  }
});

// src/tools/repo-map-refresh.ts
var import_node_fs3 = require("node:fs");

// scripts/lib/repo-map-start.mjs
var import_node_os = require("node:os");
var import_node_fs = require("node:fs");
var import_node_path2 = require("node:path");

// scripts/lib/context-text-sanitize.mjs
var CHARACTER_RANGES = [
  [0, 31],
  [127, 159],
  [173, 173],
  [847, 847],
  [1564, 1564],
  [4447, 4448],
  [6068, 6069],
  [6155, 6158],
  [8203, 8207],
  [8232, 8238],
  [8288, 8303],
  [10240, 10240],
  [12644, 12644],
  [65024, 65039],
  [65279, 65279],
  [65440, 65440],
  [65532, 65532],
  [917504, 917631],
  [917760, 917999]
];
var REMOVED_CHARACTERS = new RegExp(
  `[${CHARACTER_RANGES.map(([first, last]) => `\\u{${first.toString(16)}}-\\u{${last.toString(16)}}`).join("")}\\p{Cf}]`,
  "gu"
);
var STRUCTURE_MARKER = /<(?=\/(?:notepad-context|session-restore|project-memory-context|auto-memory-context|mnemosyne|skill-metadata|project-registers|top-of-mind)\b|\/?system-reminder\b)/gi;
var ESCAPED_CHARACTERS = new RegExp(`${REMOVED_CHARACTERS.source}|${STRUCTURE_MARKER.source}`, "giu");

// scripts/lib/repo-map-start.mjs
init_global_node_modules();
init_jev_mask();
init_repo_map_config();
init_repo_map_core();
var REFRESH_LOCK_MS = 10 * 6e4;
function refreshableFolder(directory2) {
  if (!directory2) return false;
  const folder = (0, import_node_path2.resolve)(directory2);
  if (folder === (0, import_node_path2.resolve)((0, import_node_os.homedir)()) || (0, import_node_path2.dirname)(folder) === folder) return false;
  for (let dir = folder; ; dir = (0, import_node_path2.dirname)(dir)) {
    if ((0, import_node_fs.existsSync)((0, import_node_path2.join)(dir, ".git"))) return true;
    if ((0, import_node_path2.dirname)(dir) === dir) return false;
  }
}

// src/tools/repo-map-refresh.ts
init_windows_search();
hardenWindowsExeSearch();
var REFRESH_TIMEOUT_MS = 2 * 6e4;
var [directory = "", lock = ""] = process.argv.slice(2);
process.on("exit", () => {
  try {
    if ((0, import_node_fs3.readFileSync)(lock, "utf-8").trim() === String(process.pid)) (0, import_node_fs3.unlinkSync)(lock);
  } catch {
  }
});
if (!refreshableFolder(directory)) process.exit(0);
var stop = setTimeout(() => process.exit(0), REFRESH_TIMEOUT_MS);
stop.unref();
Promise.resolve().then(() => (init_repo_map_tools(), repo_map_tools_exports)).then(({ refreshRepoMap: refreshRepoMap2 }) => refreshRepoMap2(directory)).catch(() => {
}).finally(() => clearTimeout(stop));
