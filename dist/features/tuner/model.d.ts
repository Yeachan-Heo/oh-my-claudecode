/**
 * The one way the tuners call a model: scripts/provider/lib/claude-child.cjs (no tools, no hooks, no session on disk,
 * no --bare). Every call is checked against the switch, the pause, the daily limit and the call lock first, and it is
 * counted before it starts. The answer is masked before anyone writes it.
 */
import { type TunerName } from './state.js';
export type TunerRefusal = 'off' | 'paused' | 'limit' | 'busy' | 'failed' | 'quota';
export type TunerCall = {
    ok: true;
    text: string;
} | {
    ok: false;
    reason: TunerRefusal;
};
export declare function describeRefusal(reason: TunerRefusal): string;
/**
 * One model call of a tuner. `directory` is the working directory of the project.
 * A provider limit error pauses all tuners for five hours.
 */
export declare function askTunerModel({ directory, tuner, role, prompt, now, }: {
    directory: string;
    tuner: TunerName;
    role: string;
    prompt: string;
    now?: number;
}): Promise<TunerCall>;
