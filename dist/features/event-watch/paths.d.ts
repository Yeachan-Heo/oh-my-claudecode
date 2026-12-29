export declare function eventWatchStateDir(): string;
/** The running daemon's record: its pid and start time. */
export declare function eventWatchDaemonFile(): string;
/** Last seen HEAD and branch of each watched git repository. */
export declare function gitStateFile(): string;
/** The state of each websocket subscription of the running daemon: written by the subscriptions, read by `status`. */
export declare function subscriptionStateFile(): string;
