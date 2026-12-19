export interface IdleNotificationRepoState {
    signature: string;
    backlogZero: boolean;
}
export declare function getIdleNotificationRepoState(directory: string): IdleNotificationRepoState | null;
