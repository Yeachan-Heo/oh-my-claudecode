/**
 * The hub's one page: sessions with their state, the last finished turn, a message field, a form for a new session,
 * and the open questions and permission requests. The script builds every node with createElement and textContent,
 * so session text from the host is shown as text and never parsed as markup. The nonce admits this one script under
 * the page's Content-Security-Policy.
 */
export declare function hubPage(nonce: string): string;
