/**
 * Shared layout for the `omc features` screen: the line and colour primitives, the scrolling Page, the words and signs of a
 * switch, and the description and effect helpers that the pages and the frame share.
 */
import { Chalk } from 'chalk';
import { padToWidth, sliceByWidth, stringWidth, stripAnsi, truncateToWidth } from '../../utils/string-width.js';
import { EFFECT_TEXT, needsCheck, stateWord, } from './state.js';
/** Below this many columns there are no descriptions and the states use short words. */
export const WIDE = 60;
/** One line of plain text: no escape sequence, control character or bidirectional mark reaches the terminal. */
export function clean(text) {
    return stripAnsi(text).replace(/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gu, ' ');
}
function textOf(span) {
    return clean(typeof span === 'string' ? span : span[0]);
}
export function widthOf(line) {
    return line.reduce((sum, span) => sum + stringWidth(textOf(span)), 0);
}
/** The line in at most `width` columns. A cut line always ends with `…`, also when the cut falls between two spans. */
function cut(line, width) {
    if (stringWidth(line.map(textOf).join('').trimEnd()) <= width)
        return line;
    const spans = [];
    let left = width - 1;
    for (const span of line) {
        const full = textOf(span);
        const text = truncateToWidth(full, left, '');
        const tones = typeof span === 'string' ? [] : span.slice(1);
        left -= stringWidth(text);
        spans.push([text === full ? text : `${text}…`, ...tones]);
        if (text !== full)
            break;
    }
    return spans;
}
/** The line cut or filled to exactly `width` columns. */
export function fit(line, width) {
    const short = cut(line, width);
    return [...short, ' '.repeat(Math.max(0, width - widthOf(short)))];
}
/** Turns a line into text of at most `width` columns. The text is cut first and coloured after, so a cut never leaves a colour open. */
export function painter(color) {
    const chalk = new Chalk({ level: color ? 1 : 0 });
    const tones = {
        dim: chalk.dim,
        strong: chalk.bold,
        good: chalk.green,
        warn: chalk.yellow,
        bad: chalk.red,
        accent: chalk.cyan,
    };
    return (line, width) => {
        let left = width;
        let out = '';
        for (const span of cut(line, width)) {
            // Only blanks can still be too long here.
            const text = truncateToWidth(textOf(span), left, '');
            left -= stringWidth(text);
            const spanTones = typeof span === 'string' ? [] : span.slice(1);
            out += spanTones.reduce((painted, tone) => tones[tone](painted), text);
        }
        return out;
    };
}
export function wrap(text, width) {
    const lines = [];
    let line = '';
    for (const word of clean(text).split(' ').filter((part) => part !== '')) {
        const joined = line === '' ? word : `${line} ${word}`;
        if (stringWidth(joined) <= width) {
            line = joined;
            continue;
        }
        if (line !== '')
            lines.push(line);
        line = word;
        while (stringWidth(line) > width) {
            const head = sliceByWidth(line, 0, width);
            if (head === '')
                break;
            lines.push(head);
            line = line.slice(head.length);
        }
    }
    if (line !== '' || lines.length === 0)
        lines.push(line);
    return lines;
}
/** A line with something at its right edge. The left part is cut when both do not fit. */
export function bar(left, right, width) {
    const rightWidth = widthOf(right);
    if (rightWidth === 0)
        return left;
    return [...fit(left, Math.max(0, width - rightWidth - 2)), '  ', ...right];
}
/** The first `count` lines of a wrapped text. The last one ends with `…` when something is left out. */
export function clip(wrapped, count, width) {
    if (wrapped.length <= count)
        return wrapped;
    if (count <= 0)
        return [];
    return [...wrapped.slice(0, count - 1), truncateToWidth(wrapped.slice(count - 1).join(' '), width, '…')];
}
/** The body of a view starts one column in, so it stands two columns narrower than the terminal. */
export function isWide(width) {
    return width >= WIDE - 2;
}
/** The lines of a view that scrolls. */
export class Page {
    width;
    lines = [];
    anchors = [];
    constructor(width) {
        this.width = width;
    }
    get wide() {
        return isWide(this.width);
    }
    /** The next line is a switch or a menu option. */
    anchor() {
        this.anchors.push(this.lines.length);
    }
    line(...spans) {
        this.lines.push(spans);
    }
    blank() {
        if (this.lines.length > 0)
            this.lines.push([]);
    }
    /** Wrapped text at `indent`. `lead` stands in front of the first line, or above it when it is too wide. */
    text(text, indent, lead = [], ...tones) {
        const wrapped = wrap(text, Math.max(8, this.width - indent));
        const leadWidth = widthOf(lead);
        if (leadWidth > indent) {
            this.lines.push(lead);
            for (const part of wrapped)
                this.lines.push([' '.repeat(indent), [part, ...tones]]);
            return;
        }
        wrapped.forEach((part, index) => {
            const front = index === 0 ? [...lead, ' '.repeat(indent - leadWidth)] : [' '.repeat(indent)];
            this.lines.push([...front, [part, ...tones]]);
        });
    }
}
export const LOOKS = {
    on: { sign: '●', word: 'on', short: 'on', tones: ['good'] },
    check: { sign: '!', word: 'check setup', short: 'check', tones: ['warn'] },
    off: { sign: '○', word: 'off', short: 'off', tones: ['dim'] },
    depends: { sign: '◐', word: 'depends', short: 'depends', tones: [] },
    custom: { sign: '◆', word: 'set, custom', short: 'set', tones: ['accent'] },
};
/** How a switch looks. A feature that is on but lacks something never gets the look of one that works. */
export function lookOf(control) {
    const { view } = control;
    if (view.state === 'on' && !control.isOption && needsCheck(control.feature))
        return LOOKS.check;
    return { ...LOOKS[view.state], word: stateWord(view) };
}
const PENDING_WORD = { on: 'turn on', off: 'turn off', reset: 'to default' };
function pendingLook(change) {
    return { sign: '*', word: PENDING_WORD[change.to], short: change.to, tones: ['accent', 'strong'] };
}
export const STATE_WIDTH = 15;
export const SHORT_STATE_WIDTH = 10;
/** The sign and the word of a switch, or of the change that waits for it. */
export function stateCell(state, control, wide) {
    const change = state.pending.get(control.key);
    const look = change === undefined ? lookOf(control) : pendingLook(change);
    const width = wide ? STATE_WIDTH : SHORT_STATE_WIDTH;
    const text = truncateToWidth(`${look.sign} ${wide ? look.word : look.short}`, width - 1, '…');
    return [padToWidth(text, width), ...look.tones];
}
const EFFECT_TONES = {
    'costs-money': ['warn'],
    'sends-data': ['warn'],
    'removes-protection': ['warn'],
    blocks: ['warn'],
    'git-or-github': ['warn'],
    'writes-files': [],
    'runs-program': [],
    'less-context': [],
};
export const APPLIES_TEXT = {
    restart: 'after you restart Claude Code',
    'next-command': 'with the next omc command',
    now: 'at once',
};
export function pointer(selected) {
    return selected ? ['› ', 'accent', 'strong'] : '  ';
}
export function titleSpan(text, selected) {
    return selected ? [text, 'strong'] : text;
}
/** The longest title of a feature, and of a group plus one space. */
export const TITLE_WIDTH = 40;
/** A note next to a title needs this many columns to say anything. */
export const NOTE_WIDTH = 28;
/** Side by side: each part has a heading of its own, except the ones that say what they are. */
const PART_LABELS = {
    body: 'What it does',
    when: 'When it helps',
    example: 'For example',
    after: 'After it is on',
    need: 'You need',
    home: 'In the bundle',
};
const PARTS = ['lead', 'reason', 'body', 'when', 'example', 'after', 'need', 'home', 'note', 'last'];
/** These go as a whole when there is no room. The others get shorter, one line at a time. */
const DROPPED = ['after', 'example', 'when', 'home'];
/**
 * How a description gets shorter until it fits, step by step: each part shrinks to the number of lines given here before the next
 * step starts. What it does keeps its first lines, and the last line stays: it says what a change does or what is missing.
 */
const SHRINK = [
    ['after', 0],
    ['example', 0],
    ['when', 0],
    ['home', 0],
    ['need', 1],
    ['air', 0],
    ['note', 1],
    ['body', 2],
    ['last', 1],
    ['reason', 1],
    ['lead', 1],
    ['note', 0],
    ['need', 0],
    ['body', 1],
    ['reason', 0],
    ['lead', 0],
];
function lastTones(about) {
    if (about.last.startsWith('*'))
        return ['accent'];
    return [about.lastTone];
}
/** Draws the description with as much of each part as fits into `height` lines. `draw` gets the lines each part may take. */
function shrunk(about, width, height, draw, labelled) {
    const texts = new Map(PARTS.map((name) => {
        const label = labelled && name !== 'body' ? PART_LABELS[name] : undefined;
        const text = about[name] ?? '';
        const wrapped = text === '' ? [] : wrap(label === undefined ? text : `${label}: ${text}`, width);
        return [name, wrapped];
    }));
    const sizes = new Map([['air', 1], ...PARTS.map((name) => [name, texts.get(name)?.length ?? 0])]);
    const part = (name) => clip(texts.get(name) ?? [], sizes.get(name) ?? 0, width);
    const drawn = () => draw(part, sizes.get('air') === 1);
    let lines = drawn();
    for (const [name, least] of SHRINK) {
        while (lines.length > height && (sizes.get(name) ?? 0) > least) {
            sizes.set(name, DROPPED.includes(name) ? 0 : (sizes.get(name) ?? 0) - 1);
            lines = drawn();
        }
    }
    return lines.slice(0, height);
}
/** The description under a list: `height` lines without blank ones. */
export function aboutBelow(about, width, height) {
    const draw = (part) => PARTS.flatMap((name) => part(name).map((text, index) => {
        const label = name === 'body' || index > 0 ? undefined : PART_LABELS[name];
        if (label !== undefined && text.startsWith(`${label}:`))
            return ['  ', [`${label}:`, 'dim'], text.slice(label.length + 1)];
        return ['  ', name === 'last' ? [text, ...lastTones(about)] : name === 'note' ? [text, 'warn'] : text];
    }));
    return shrunk(about, width - 2, height, draw, true);
}
/** The description next to a list: the title, then each part under its heading. */
export function aboutBeside(about, width, height) {
    const draw = (part, air) => {
        const lines = wrap(about.title, width).map((text) => [[text, 'strong', 'accent']]);
        const group = (...added) => {
            const block = added.flat();
            if (block.length > 0)
                lines.push(...(air ? [[]] : []), ...block);
        };
        const plain = (name, ...tones) => part(name).map((text) => [[text, ...tones]]);
        group(plain('lead'), plain('reason'));
        for (const name of ['body', 'when', 'example', 'after', 'need', 'home']) {
            const text = plain(name);
            if (text.length > 0)
                group([[[PART_LABELS[name] ?? '', 'strong']]], text);
        }
        group(plain('note', 'warn'), plain('last', ...lastTones(about)), about.enter === undefined ? [] : [[['Enter', 'accent'], [`: ${about.enter}`, 'dim']]]);
        return lines;
    };
    return shrunk(about, width, height, draw, false);
}
export function effectLines(page, effects, indent) {
    for (const effect of effects) {
        const text = effect.mode === undefined ? effect.text : `Mode ${effect.mode}: ${effect.text}`;
        const label = [' '.repeat(indent), [EFFECT_TEXT[effect.kind], ...EFFECT_TONES[effect.kind]]];
        page.text(text, page.wide ? indent + 20 : indent + 2, label);
    }
}
