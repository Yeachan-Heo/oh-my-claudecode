export declare function ownIdentity(): string;
export declare function ownHost(): string;
export declare function publishOwn(root: string, dir: string): boolean;
export declare function writeRecord(dir: string, root: string, overrides?: Record<string, unknown>): string;
export declare function deadPid(): number;
export declare const minutes: (n: number) => string;
export declare const epermPreload = "const real = process.kill;\nprocess.kill = function (pid, signal) {\nif (signal === 0 && pid === Number(process.env.EPERM_PID)) { const e = new Error('operation not permitted'); e.code = 'EPERM'; throw e; }\nreturn real.call(process, pid, signal);\n};\n";
//# sourceMappingURL=omc-doctor-occupancy-fixture.d.ts.map