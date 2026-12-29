export type ControlRequest = {
    op: 'steer';
    text: string;
} | {
    op: 'cancel';
};
export interface ControlHandlers {
    steer(text: string): {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
    cancel(): {
        ok: true;
    } | {
        ok: false;
        error: string;
    };
}
export interface ControlServer {
    close(): Promise<void>;
}
/**
 * Listens on the socket path for one turn; the path is removed when the server closes. A socket file that a live server still answers
 * on is not taken over: the session has a running turn (ACP_SESSION_BUSY). Close destroys the connections still open, so a client that
 * sends nothing cannot hold the close.
 */
export declare function listenControl(path: string, handlers: ControlHandlers): Promise<ControlServer>;
/**
 * Sends one request to the control endpoint that a session turn saved in its record. A record without an endpoint has no running turn,
 * and neither does an endpoint nobody listens on.
 */
export declare function sendControl(endpoint: string | undefined, request: ControlRequest, sessionId: string): Promise<void>;
