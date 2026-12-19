/**
 * `omc doctor jev` - diagnose the Jev configuration: the API key, the endpoint and the model.
 *
 * The only Jev command that sends a request: one probe to the configured endpoint. The probe
 * is sent only when a key is set or the endpoint is a literal loopback address (which needs no
 * key), Jev is not switched off and at least one point is enabled, because a key alone sends
 * nothing. The key is sent only to a remote endpoint. The probe carries a fixed question and no
 * user data. Its output
 * never shows the key, a part of it, or the body of a response. The name of the model that a 2xx
 * answer names is shown as the log shows it (servedModelForLog), or withheld when it holds the key
 * or is not a plain name; it is compared with the calibration version of the enabled points
 * (scripts/lib/jev-points.mjs). Every check passes withholdKeyFragments before it is returned, so its id, status and message
 * are checked whatever the field. The JSON output prints the literal null when a property name holds part of the key (shownJson).
 * Every line of the text, the heading and the error line pass shownLine, so no line shows a
 * part of the key. Each check line is checked whole as it is printed, its mark included. A notice that the state
 * directories both exist passes keyCheckedWarning before it is printed.
 */
import { type JevSettingsFile } from '../../hooks/jev/live-state.js';
import { type JevRegistry } from './jev-status.js';
export type JevCheckId = 'key' | 'points' | 'endpoint' | 'probe' | 'model';
export interface JevCheck {
    id: JevCheckId;
    /**
     * info: a fact that needs no action (an unrecorded calibration version); warn: a problem; skip: the probe was not sent.
     * When the API key equals one of these words, this holds the withheld placeholder instead (withholdKeyFragments).
     */
    status: 'ok' | 'info' | 'warn' | 'skip';
    message: string;
}
/**
 * The checks of the Jev configuration. The probe runs only when every
 * condition holds: a key or a literal loopback endpoint (which takes no key),
 * Jev not switched off, one enabled point, and an endpoint that may receive
 * the key when there is one. Otherwise the probe and model checks are skipped
 * and say why. A settings file that is unreadable (settingsFile.state) leaves
 * the configuration unknown: the diagnosis throws with the file named, and
 * makes no check.
 */
export declare function diagnoseJev(env: NodeJS.ProcessEnv, fetchFn: typeof fetch, registry?: JevRegistry, settingsFile?: JevSettingsFile | null): Promise<JevCheck[]>;
/**
 * `omc doctor jev`. A problem found is a warning, as in `doctor team-routing`: the exit code is 0. The exit code is 1
 * only when the configuration cannot be read: an unreadable settings file (see diagnoseJev), or a configuration that
 * cannot be loaded. Without `env` the variables are read as the hooks read them (jevEnvironment: the process environment,
 * then the env block of settings.json), and the state of that settings file is carried into the diagnosis. A given `env`
 * is used as it is, and no settings file is read.
 */
export declare function doctorJevCommand(options: {
    json?: boolean;
}, env?: NodeJS.ProcessEnv, fetchFn?: typeof fetch): Promise<number>;
