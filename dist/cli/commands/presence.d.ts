/**
 * `omc presence`: show the user presence this machine reads (active, away or unknown) and its source.
 */
export interface PresenceCommandOptions {
    json: boolean;
}
export declare function presenceCommand(options: PresenceCommandOptions): Promise<number>;
