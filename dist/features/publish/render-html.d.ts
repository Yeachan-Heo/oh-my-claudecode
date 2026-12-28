/**
 * Renders one session as a static page for `omc publish`: one `index.html` and one `_headers` file. The page has no
 * script and no external resource, and the headers keep it out of search engines and away from referrers. The
 * `_headers` idea comes from claude-code-router packages/electron/bundled-plugins/claude-ship/README.md (MIT);
 * the page layout is written for OMC.
 */
export interface PublishMessage {
    readonly role: string;
    readonly text: string;
}
export interface PublishSession {
    readonly id: string;
    readonly title: string;
    readonly messages: readonly PublishMessage[];
}
/**
 * Masks every text the page prints (roles and messages) on the raw text, with the strict key-shape rules, before
 * anything is escaped for HTML. Escaping first would hide quotes and separators from the scan (`API_KEY=&quot;x&quot;`).
 * The artifact core scans the finished page again and refuses a folder that still holds a credential. `masks` counts
 * the texts that changed.
 */
export declare function redactSession(session: PublishSession): {
    session: PublishSession;
    masks: number;
};
/** The files of the static site: the page and its headers, keyed by file name. */
export declare function renderSessionPage(session: PublishSession): Record<string, string>;
