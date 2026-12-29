/** Control, C1 control and bidirectional characters: not allowed in a path the answer names (the list shows them before Enter). */
export declare const UNSAFE_PATH_CHARS: RegExp;
/** A refusal or a failure of `omc webchat`. The message is shown to the user as it is. */
export declare class WebchatError extends Error {
    constructor(message: string);
}
