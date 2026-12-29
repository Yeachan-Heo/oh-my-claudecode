/**
 * `omc computer doctor`: checks that this host can run computer use (opt-in: OMC_COMPUTER=1). Computer use on Linux needs an
 * X11 display. A Wayland session is usable when DISPLAY points at XWayland; without DISPLAY there is no X11 display to drive.
 * On Linux the check reads only the DISPLAY variable: it does not connect to the X server.
 */
export interface ComputerDoctorOptions {
    platform?: NodeJS.Platform;
    processEnv?: NodeJS.ProcessEnv;
}
export interface ComputerResult {
    code: number;
    stdout: string;
}
export declare function computerDoctorCommand(options?: ComputerDoctorOptions): ComputerResult;
