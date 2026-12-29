/**
 * Splits a source file into the chunks the semantic index embeds. Functions, classes and methods are found with
 * ast-grep and start a new chunk once the current one has CHUNK_MIN_CHARS characters; the rest is cut into chunks of at
 * most CHUNK_MAX_CHARS characters at line breaks. Only a line longer than CHUNK_MAX_CHARS is cut inside. Languages
 * without a parser, and Markdown, are cut at line boundaries in the same way. The chunks cover the file exactly: their
 * texts joined give the file content.
 */
import { extname } from 'path';
import { getSgModule } from '../../tools/ast-tools.js';
export const CHUNK_MIN_CHARS = 100;
export const CHUNK_MAX_CHARS = 1000;
const JAVASCRIPT_DECLARATIONS = ['function_declaration', 'generator_function_declaration', 'class_declaration', 'method_definition'];
/** The ast-grep language of each extension, with the node kinds that are declarations in that grammar. */
const LANGUAGES = {
    '.js': { lang: 'JavaScript', kinds: JAVASCRIPT_DECLARATIONS },
    '.jsx': { lang: 'JavaScript', kinds: JAVASCRIPT_DECLARATIONS },
    '.mjs': { lang: 'JavaScript', kinds: JAVASCRIPT_DECLARATIONS },
    '.cjs': { lang: 'JavaScript', kinds: JAVASCRIPT_DECLARATIONS },
    '.ts': { lang: 'TypeScript', kinds: JAVASCRIPT_DECLARATIONS },
    '.mts': { lang: 'TypeScript', kinds: JAVASCRIPT_DECLARATIONS },
    '.cts': { lang: 'TypeScript', kinds: JAVASCRIPT_DECLARATIONS },
    '.tsx': { lang: 'Tsx', kinds: JAVASCRIPT_DECLARATIONS },
    '.py': { lang: 'Python', kinds: ['function_definition', 'class_definition'] },
    '.go': { lang: 'Go', kinds: ['function_declaration', 'method_declaration'] },
    '.rs': { lang: 'Rust', kinds: ['function_item', 'impl_item'] },
    '.java': { lang: 'Java', kinds: ['class_declaration', 'method_declaration'] },
};
/** 0-based line numbers where a declaration starts. Empty when the language has no parser or ast-grep is unavailable. */
async function declarationStarts(relPath, content) {
    const starts = new Set();
    const language = LANGUAGES[extname(relPath).toLowerCase()];
    if (!language)
        return starts;
    const sg = await getSgModule();
    // A grammar this ast-grep build does not have, or a file it cannot parse, is cut by lines like a language without a parser.
    if (!sg || sg.Lang[language.lang] === undefined)
        return starts;
    try {
        const root = sg.parse(sg.Lang[language.lang], content).root();
        for (const node of root.findAll({ rule: { any: language.kinds.map((kind) => ({ kind })) } })) {
            starts.add(node.range().start.line);
        }
    }
    catch {
        return new Set();
    }
    return starts;
}
export async function chunkSource(relPath, content) {
    if (content.length === 0)
        return [];
    const starts = await declarationStarts(relPath, content);
    const lines = content.split('\n');
    const chunks = [];
    let current = null;
    for (let index = 0; index < lines.length; index++) {
        if (starts.has(index) && current !== null && current.text.length >= CHUNK_MIN_CHARS) {
            chunks.push(current);
            current = null;
        }
        // The line break stays with its line, so the chunk texts rebuild the file.
        let rest = index < lines.length - 1 ? `${lines[index]}\n` : lines[index];
        while (rest.length > 0) {
            // A line that fits an empty chunk but not the rest of the current one starts the next chunk.
            if (current !== null && rest.length <= CHUNK_MAX_CHARS && rest.length > CHUNK_MAX_CHARS - current.text.length) {
                chunks.push(current);
                current = null;
            }
            if (current === null)
                current = { startLine: index + 1, endLine: index + 1, text: '' };
            const room = CHUNK_MAX_CHARS - current.text.length;
            current.endLine = index + 1;
            if (rest.length <= room) {
                current.text += rest;
                rest = '';
            }
            else {
                // A cut never splits a surrogate pair: a high surrogate at the cut goes to the next chunk.
                const last = rest.charCodeAt(room - 1);
                const highAtCut = last >= 0xd800 && last <= 0xdbff;
                // One unit of room left: the pair would end this chunk with a lone high surrogate, so the chunk closes and the pair
                // starts the next one. An empty chunk (a limit of one unit) has no such choice and takes the unit, so the loop advances.
                if (highAtCut && room === 1 && current.text.length > 0) {
                    chunks.push(current);
                    current = null;
                    continue;
                }
                const take = highAtCut && room > 1 ? room - 1 : room;
                current.text += rest.slice(0, take);
                rest = rest.slice(take);
                chunks.push(current);
                current = null;
            }
        }
    }
    if (current !== null)
        chunks.push(current);
    return chunks;
}
