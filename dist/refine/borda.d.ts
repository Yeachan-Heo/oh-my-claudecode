/**
 * Borda strategy for a panel that picks between the incumbent (A), the synthesis (AB) and the challenger (B).
 * Points, the incumbent tie rule, convergence and pass limits follow the autoreason methodology notes in hermes-agent
 * (MIT): optional-skills/research/research-paper-writing/references/autoreason-methodology.md.
 * Each ranking gives 3 points to its first label, 2 to the second and 1 to the third. The highest sum wins; a tie
 * that includes A goes to A (the incumbent), and any other tie goes to AB. A panel is 3 rankings, or 7 for the final
 * comparison. The run converges when A wins two rounds in a row, and it stops at 25 rounds.
 *
 * A round has two steps. openBordaRound draws the presentation order from a seed and writes it to borda.jsonl before
 * the panel judges, so the order the panel saw is on record. bordaRound records the rankings for that open round by its
 * number. A round is judged once; opening while a round is open returns that round, so a repeated command never makes a new one.
 */
export declare const BORDA_LABELS: readonly ["A", "AB", "B"];
export type BordaLabel = (typeof BORDA_LABELS)[number];
export declare const MAX_BORDA_RUNS = 25;
export declare const CONVERGE_AFTER = 2;
export type BordaSums = Record<BordaLabel, number>;
export declare function bordaSums(rankings: string[][]): BordaSums;
export declare function pickWinner(sums: BordaSums): BordaLabel;
export declare function presentationOrder(seed: number): BordaLabel[];
export interface BordaOpened {
    phase: 'open';
    run: number;
    seed: number;
    order: BordaLabel[];
    at: string;
}
export interface BordaJudged {
    phase: 'judged';
    run: number;
    seed: number;
    order: BordaLabel[];
    sums: BordaSums;
    winner: BordaLabel;
    streak: number;
    converged: boolean;
    at: string;
}
/**
 * Draws the presentation order of the next round and writes it to borda.jsonl before the panel is asked. Repeating the
 * call while a round is open returns that round unchanged; a seed that differs from the open round's is refused.
 */
export declare function openBordaRound(input: {
    runDir: string;
    seed?: number;
    now?: Date;
}): BordaOpened;
/**
 * Records the panel's rankings for the open round with this number. A round that is not open (never opened, or already
 * judged) is refused, and so is a ranking that is not valid: the round stays open for a corrected reply.
 */
export declare function bordaRound(input: {
    runDir: string;
    round: number;
    ranks: string[][];
    now?: Date;
}): BordaJudged;
