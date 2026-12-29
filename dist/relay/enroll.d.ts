export interface EnrollResult {
    enrolled: boolean;
    status: number;
}
export declare function enrollRelay(options: {
    url: string;
    token: string;
    secretFile: string;
    fetchImpl?: typeof fetch;
}): Promise<EnrollResult>;
