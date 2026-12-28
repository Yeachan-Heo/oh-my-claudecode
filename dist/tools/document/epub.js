import { partLoader, requirePart, resolvePart } from './package.js';
import { addTable, addText, newDocument } from './units.js';
import { descendants, elements } from './xml.js';
/** The elements that make a block of text. An element that holds a block at any depth is entered rather than read as inline text. */
const BLOCK_NAMES = new Set([
    'p',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'li',
    'dt',
    'dd',
    'blockquote',
    'pre',
    'caption',
    'figcaption',
    'div',
    'section',
    'article',
    'header',
    'footer',
    'aside',
    'ul',
    'ol',
    'dl',
    'table',
    'tr',
    'td',
    'th',
]);
/** The elements left out of the text: scripts and styles, and the ruby annotations (rt, rp). */
const SKIPPED_NAMES = new Set(['script', 'style', 'rt', 'rp']);
/** The row groups of a table, whose rows are read as the rows of the table. */
const ROW_GROUPS = new Set(['thead', 'tbody', 'tfoot']);
/** The most characters of one text unit. A longer text is split, so that every part of it has an offset of its own. */
const MAX_UNIT_CHARS = 8192;
/**
 * The most columns of a table grid. A span that reaches past it is cut there, so that one cell takes at most this many fields
 * of its row.
 */
const MAX_GRID_COLUMNS = 1024;
/**
 * The most fields in the rows of all the tables of a document, the empty fields of spans included. A table that goes over it
 * is refused.
 */
const MAX_GRID_FIELDS = 1_000_000;
/** The units of an epub package. The package must be a zip, opened by the caller. */
export async function readEpub(archive) {
    const load = partLoader(archive);
    const container = await requirePart(load, 'META-INF/container.xml', 'epub');
    const packagePath = descendants(container, 'rootfile')[0]?.attrs.get('full-path');
    if (!packagePath)
        throw new Error('Not an epub file: META-INF/container.xml names no package document');
    const packageDocument = await requirePart(load, packagePath, 'epub');
    const manifest = manifestOf(packageDocument, packagePath);
    const out = newDocument();
    const grid = { fields: 0 };
    for (const [index, ref] of descendants(packageDocument, 'itemref').entries()) {
        const idref = ref.attrs.get('idref') ?? '';
        const chapterPath = manifest.get(idref);
        if (chapterPath === undefined)
            throw new Error(`Not an epub file: spine item ${idref} is not in the manifest`);
        addText(out, `## Chapter ${index + 1}`);
        await readChapter(load, chapterPath, out, grid);
    }
    return out;
}
/** The part of each manifest item, by its id. Hrefs are relative to the package document. */
function manifestOf(packageDocument, packagePath) {
    const manifest = new Map();
    for (const item of descendants(packageDocument, 'item')) {
        const id = item.attrs.get('id');
        const href = item.attrs.get('href');
        if (id === undefined || href === undefined)
            continue;
        manifest.set(id, resolvePart(packagePath, decodeHref(href, packagePath)));
    }
    return manifest;
}
/** An href is a URL: its escapes (%20) name the file. */
function decodeHref(href, packagePath) {
    try {
        return decodeURIComponent(href);
    }
    catch {
        throw new Error(`Not an epub file: malformed href in ${packagePath}: ${href.slice(0, 120)}`);
    }
}
async function readChapter(load, chapterPath, out, grid) {
    const root = await requirePart(load, chapterPath, 'epub');
    readBlocks(descendants(root, 'body')[0] ?? root, out, grid);
}
/**
 * The blocks of an element, in order. Text that is not in a block (text and inline elements between blocks) is one
 * text unit of its own.
 */
function readBlocks(el, out, grid) {
    let inline = '';
    for (const child of el.children) {
        if (typeof child === 'string') {
            inline += child.replace(/\s+/g, ' ');
            continue;
        }
        if (SKIPPED_NAMES.has(child.name))
            continue;
        if (!holdsBlock(child)) {
            inline += child.name === 'br' ? '\n' : inlineText(child);
            continue;
        }
        addInline(out, inline);
        inline = '';
        if (child.name === 'table' && !isLayoutTable(child))
            addDataTable(out, child, grid);
        else if (elements(child).some(holdsBlock))
            readBlocks(child, out, grid);
        else
            addBlock(out, child);
    }
    addInline(out, inline);
}
/** Whether an element is a block, or holds one at any depth. */
function holdsBlock(el) {
    return BLOCK_NAMES.has(el.name) || elements(el).some(holdsBlock);
}
/**
 * Whether a table is a layout table, a page built from a table: it is read block by block, so every paragraph and every line
 * of a preformatted block has an offset of its own. A table is a layout table when it holds a nested table, when a cell of
 * its own holds a preformatted block (pre), whose line breaks and indentation a data table would lose, or when no row has
 * more than one cell of its own. Any other table is a data table, whatever its cells hold.
 */
function isLayoutTable(table) {
    if (descendants(table, 'table').length > 0)
        return true;
    const rows = rowGroups(table).flat();
    if (rows.some((row) => cellsOf(row).some((cell) => descendants(cell, 'pre').length > 0)))
        return true;
    return rows.every((row) => cellsOf(row).length <= 1);
}
/** A table: its caption is a text unit before its rows, which are row units. The blocks of a cell make one text. */
function addDataTable(out, table, grid) {
    for (const caption of elements(table)) {
        if (caption.name === 'caption')
            addBlock(out, caption);
    }
    addTable(out, tableRows(table, grid));
}
/**
 * The rows of a table, in order, each as the text of its cells on the table grid. A cell takes the first column of its row
 * that no span of an earlier row covers, and a column that a span covers is empty. A rowspan stays in its row group, and a
 * span is cut at MAX_GRID_COLUMNS. A row ends at its last cell with text: the columns after it are not written. A row
 * without cells of its own adds no row.
 */
function tableRows(table, grid) {
    const rows = [];
    for (const group of rowGroups(table)) {
        // coveredUntil[column]: the index in the group of the first row after which the column is free again.
        const coveredUntil = [];
        for (const [index, tr] of group.entries()) {
            const cells = cellsOf(tr);
            if (cells.length === 0)
                continue;
            const row = [];
            let column = 0;
            for (const cell of cells) {
                while (coveredUntil[column] > index)
                    column++;
                const colspan = wholeNumber(cell.attrs.get('colspan'));
                const rowspan = wholeNumber(cell.attrs.get('rowspan'));
                const width = column < MAX_GRID_COLUMNS ? Math.min(colspan >= 1 ? colspan : 1, MAX_GRID_COLUMNS - column) : 1;
                // A rowspan of 0 runs to the end of the row group.
                const span = rowspan === 0 ? group.length - index : rowspan >= 1 ? rowspan : 1;
                const until = Math.min(index + span, group.length);
                for (let covered = column; covered < column + width; covered++) {
                    coveredUntil[covered] = Math.max(coveredUntil[covered] ?? 0, until);
                }
                const text = finalLines(inlineText(cell));
                if (text !== '') {
                    while (row.length < column)
                        row.push('');
                    row.push(text);
                }
                column += width;
            }
            // A row of empty cells keeps one field, so that it stays a row.
            if (row.length === 0)
                row.push('');
            grid.fields += row.length;
            if (grid.fields > MAX_GRID_FIELDS)
                throw tooManyGridFields();
            rows.push(row);
        }
    }
    return rows;
}
function tooManyGridFields() {
    return new Error(`The tables of the document have more than ${MAX_GRID_FIELDS} fields. Extract a part of it with a dedicated tool.`);
}
/** A colspan or rowspan attribute as a whole number, or NaN when its value is not one. */
function wholeNumber(value) {
    return value !== undefined && /^\s*\d+\s*$/.test(value) ? Number(value) : NaN;
}
/**
 * The row groups of a table in document order: the rows of each thead, tbody and tfoot, and each run of rows that are direct
 * children of the table. Nested tables are not entered.
 */
function rowGroups(table) {
    const groups = [];
    let loose;
    for (const child of elements(table)) {
        if (child.name === 'tr') {
            if (loose === undefined) {
                loose = [];
                groups.push(loose);
            }
            loose.push(child);
        }
        else if (ROW_GROUPS.has(child.name)) {
            loose = undefined;
            groups.push(groupRows(child));
        }
    }
    return groups;
}
/** The tr elements of a row group, in order. Nested row groups are entered, nested tables are not. */
function groupRows(el, rows = []) {
    for (const child of elements(el)) {
        if (child.name === 'tr')
            rows.push(child);
        else if (ROW_GROUPS.has(child.name))
            groupRows(child, rows);
    }
    return rows;
}
/** The td and th elements of a row. */
function cellsOf(row) {
    return elements(row).filter((cell) => cell.name === 'td' || cell.name === 'th');
}
function addInline(out, text) {
    addUnits(out, finalLines(text));
}
/** Adds text as units, split at a line break or a space when it is longer than MAX_UNIT_CHARS. */
function addUnits(out, text) {
    let rest = text;
    while (rest.length > MAX_UNIT_CHARS) {
        let cut = rest.lastIndexOf('\n', MAX_UNIT_CHARS);
        if (cut <= 0)
            cut = rest.lastIndexOf(' ', MAX_UNIT_CHARS);
        const separated = cut > 0;
        if (!separated) {
            cut = MAX_UNIT_CHARS;
            if (/[\uD800-\uDBFF]/.test(rest[cut - 1]))
                cut--;
        }
        addText(out, rest.slice(0, cut));
        rest = rest.slice(separated ? cut + 1 : cut);
    }
    addText(out, rest);
}
/** A leaf block: its text, as a Markdown heading when it is one of h1 to h6. A preformatted block keeps its white space. */
function addBlock(out, el) {
    if (el.name === 'pre') {
        addUnits(out, inlineText(el, true).replace(/^\n+|\s+$/g, ''));
        return;
    }
    const text = finalLines(inlineText(el));
    const heading = /^h([1-6])$/.exec(el.name);
    addUnits(out, heading && text !== '' ? `${'#'.repeat(Number(heading[1]))} ${text}` : text);
}
/**
 * The text of inline content: a line break (br) as a new line, and the blocks inside it on lines of their own. White
 * space collapses to one space unless `keepSpace` is set.
 */
function inlineText(el, keepSpace = false) {
    let text = '';
    for (const child of el.children) {
        if (typeof child === 'string')
            text += keepSpace ? child : child.replace(/\s+/g, ' ');
        else if (SKIPPED_NAMES.has(child.name))
            continue;
        else if (child.name === 'br')
            text += '\n';
        else if (BLOCK_NAMES.has(child.name))
            text += `\n${inlineText(child, keepSpace)}\n`;
        else
            text += inlineText(child, keepSpace);
    }
    return text;
}
/** The text with each line trimmed, and empty lines left out. */
function finalLines(text) {
    return text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .join('\n');
}
