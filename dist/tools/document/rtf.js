/**
 * Text of RTF files, for document_read. An RTF file is 7-bit text with control words (\par, \u322), control symbols
 * (\'hh is a byte of the code page, \{ is a brace) and groups in braces. The text is what remains when the control
 * words are taken out. Groups that hold no text (the font and colour tables, the generator, pictures, field
 * instructions) are skipped. The result is one text unit per line.
 */
import { newDocument, addText } from './units.js';
/** The code page of a file that names none in \ansicpg: Windows-1250, the code page of the files this reads. */
const DEFAULT_CODEPAGE = 1250;
/** Decoders of the code pages that the browser text decoder knows, by their \ansicpg number. */
const CODEPAGE_LABELS = new Map([
    [1250, 'windows-1250'],
    [1251, 'windows-1251'],
    [1252, 'windows-1252'],
    [1253, 'windows-1253'],
    [1254, 'windows-1254'],
    [1255, 'windows-1255'],
    [1256, 'windows-1256'],
    [1257, 'windows-1257'],
    [1258, 'windows-1258'],
    [932, 'shift_jis'],
    [936, 'gbk'],
    [949, 'euc-kr'],
    [950, 'big5'],
    [65001, 'utf-8'],
]);
/** The control words that stand for a character or a line break. */
const TEXT_WORDS = new Map([
    ['par', '\n'],
    ['line', '\n'],
    ['cell', '\t'],
    ['nestcell', '\t'],
    ['row', '\n'],
    ['nestrow', '\n'],
    ['page', '\n'],
    ['sect', '\n'],
    ['tab', '\t'],
    ['emdash', '\u2014'],
    ['endash', '\u2013'],
    ['lquote', '\u2018'],
    ['rquote', '\u2019'],
    ['ldblquote', '\u201c'],
    ['rdblquote', '\u201d'],
    ['bullet', '\u2022'],
]);
/** A group that starts with one of these holds no text: it is skipped with everything under it. */
const SKIPPED_GROUP = /\{(\\\*|\\(?:fonttbl|colortbl|stylesheet|info|pict|object|fldinst)(?![a-zA-Z]))/y;
const CONTROL_WORD = /\\([a-zA-Z]+)(-?\d+)? ?/y;
/** The units of an RTF file: its lines of text. */
export function readRtf(bytes) {
    const src = bytes.toString('latin1');
    let text = '';
    let pending = [];
    let codepage;
    let fallbackUnits = 1;
    // \uc and the font are scoped to their group, as in the RTF specification: each open group saves them.
    const saved = [];
    let fontCodepage;
    const fontCodepages = new Map();
    const flush = () => {
        if (pending.length === 0)
            return;
        text += decodeBytes(pending, fontCodepage ?? codepage ?? DEFAULT_CODEPAGE);
        pending = [];
    };
    let i = 0;
    while (i < src.length) {
        const c = src[i];
        if (c === '{') {
            SKIPPED_GROUP.lastIndex = i;
            if (SKIPPED_GROUP.test(src)) {
                flush();
                const end = endOfGroup(src, i);
                if (src.startsWith('{\\fonttbl', i))
                    fontCodepagesOf(src.slice(i, end), fontCodepages);
                i = end;
            }
            else {
                flush();
                saved.push({ fallbackUnits, fontCodepage });
                i++;
            }
            continue;
        }
        if (c === '}') {
            flush();
            const outer = saved.pop();
            if (outer !== undefined) {
                fallbackUnits = outer.fallbackUnits;
                fontCodepage = outer.fontCodepage;
            }
            i++;
            continue;
        }
        if (c === '\\') {
            const next = src[i + 1];
            if (next === "'") {
                const code = Number.parseInt(src.slice(i + 2, i + 4), 16);
                if (!Number.isNaN(code))
                    pending.push(code);
                i += 4;
                continue;
            }
            if (next === '\\' || next === '{' || next === '}') {
                flush();
                text += next;
                i += 2;
                continue;
            }
            if (next === '\r' || next === '\n') {
                flush();
                text += '\n';
                i += 2;
                continue;
            }
            if (next === '~' || next === '_') {
                flush();
                text += next === '~' ? '\u00a0' : '-';
                i += 2;
                continue;
            }
            if (next === '-' || next === '*') {
                i += 2;
                continue;
            }
            CONTROL_WORD.lastIndex = i;
            const match = CONTROL_WORD.exec(src);
            if (!match) {
                i += 2;
                continue;
            }
            i = CONTROL_WORD.lastIndex;
            const name = match[1];
            const value = match[2] === undefined ? undefined : Number(match[2]);
            if (name === 'ansicpg' && value !== undefined) {
                codepage = value;
            }
            else if (name === 'f' && value !== undefined) {
                flush();
                fontCodepage = fontCodepages.get(value);
            }
            else if (name === 'uc' && value !== undefined) {
                fallbackUnits = Math.max(0, value);
            }
            else if (name === 'u' && value !== undefined) {
                flush();
                text += String.fromCharCode(value < 0 ? value + 0x10000 : value);
                i = skipFallback(src, i, fallbackUnits);
            }
            else if (name === 'bin' && value !== undefined) {
                i += Math.max(0, value);
            }
            else if (TEXT_WORDS.has(name)) {
                flush();
                text += TEXT_WORDS.get(name) ?? '';
            }
            continue;
        }
        if (c === '\r' || c === '\n') {
            i++;
            continue;
        }
        if (c.charCodeAt(0) < 0x80) {
            flush();
            text += c;
        }
        else {
            pending.push(c.charCodeAt(0));
        }
        i++;
    }
    flush();
    const out = newDocument();
    for (const line of text.split('\n'))
        addText(out, line.trim());
    return out;
}
/** The index just after the group that starts at `start` (a brace). A group that is not closed runs to the end. */
function endOfGroup(src, start) {
    let level = 0;
    for (let i = start; i < src.length; i++) {
        const c = src[i];
        if (c === '\\')
            i++;
        else if (c === '{')
            level++;
        else if (c === '}' && --level === 0)
            return i + 1;
    }
    return src.length;
}
/**
 * The index after the `count` characters that a \u escape replaces: each is one character or one \'hh escape. Line
 * breaks are not text in RTF, so a generator may put one between the escape and its fallback; they are skipped uncounted.
 */
function skipFallback(src, start, count) {
    let i = start;
    let units = 0;
    while (units < count && i < src.length) {
        const c = src[i];
        if (c === '\r' || c === '\n')
            i++;
        else if (c === '\\' && src[i + 1] === "'") {
            i += 4;
            units++;
        }
        else if (c === '\\' || c === '{' || c === '}')
            break;
        else {
            i++;
            units++;
        }
    }
    return i;
}
/** The code page of each charset number of a font, for the charsets that have one in CODEPAGE_LABELS. */
const CHARSET_CODEPAGES = new Map([
    [128, 932],
    [129, 949],
    [134, 936],
    [136, 950],
    [161, 1253],
    [162, 1254],
    [177, 1255],
    [178, 1256],
    [186, 1257],
    [204, 1251],
    [238, 1250],
]);
/** One entry of a font table: a font number, then its charset number in the same entry. */
const FONT_ENTRY = /\{\\f(\d+)[^{}]*?\\fcharset(\d+)/g;
/** Adds the code page of each font of a font table whose charset has one. */
function fontCodepagesOf(table, into) {
    for (const entry of table.matchAll(FONT_ENTRY)) {
        const codepage = CHARSET_CODEPAGES.get(Number(entry[2]));
        if (codepage !== undefined)
            into.set(Number(entry[1]), codepage);
    }
}
/** A code page that is not in CODEPAGE_LABELS is read as Windows-1252, so the rest of the text is still shown. */
function decodeBytes(bytes, codepage) {
    const label = CODEPAGE_LABELS.get(codepage) ?? 'windows-1252';
    return new TextDecoder(label).decode(Uint8Array.from(bytes));
}
