/**
 * Classes of a session process, from its evidence. Pure: no I/O and no signals.
 * The proposals are text for the operator; nothing here acts on a process.
 */
import { type ProcessEvidence } from './collect.js';
export declare const CPU_LOOP_PERCENT = 90;
/** 4 GiB resident. */
export declare const HIGH_RSS_KB = 4194304;
export type StuckClass = 'uninterruptible' | 'stopped' | 'zombie' | 'cpu-loop' | 'network-wait-suspect' | 'high-rss';
export interface Diagnosis {
    classes: StuckClass[];
    proposals: string[];
}
export declare function classifyProcess(evidence: Pick<ProcessEvidence, 'samples' | 'connections'>): Diagnosis;
