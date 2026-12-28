/**
 * Text made safe to print in a terminal or to hand to a model: C0 and C1 controls and bidirectional marks show as
 * escapes instead of acting on the screen. Every command that prints text from GitHub or from a session uses it.
 */
export declare function terminalText(value: string): string;
