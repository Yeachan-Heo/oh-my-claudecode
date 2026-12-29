/** Control, C1 control and bidirectional characters: not allowed in a path the answer names (the list shows them before Enter). */
export const UNSAFE_PATH_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
/** A refusal or a failure of `omc webchat`. The message is shown to the user as it is. */
export class WebchatError extends Error {
    constructor(message) {
        super(message);
        this.name = 'WebchatError';
    }
}
