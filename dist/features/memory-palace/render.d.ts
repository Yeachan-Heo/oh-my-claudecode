/**
 * The memory palace as one local HTML file: style and script inline, the data in a JSON block. The page has no
 * external references; its Content-Security-Policy allows only the two inline blocks by hash. Memory text reaches the
 * DOM through textContent only.
 */
import type { PalaceData } from './collect.js';
/** JSON that is safe inside a script element: no `<`, `>`, `&` or line separators in the raw text. */
export declare function jsonForScript(value: unknown): string;
/** The complete page for one collected palace. */
export declare function renderPalaceHtml(data: PalaceData): string;
