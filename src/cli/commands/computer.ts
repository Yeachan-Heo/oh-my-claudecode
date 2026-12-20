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

/** The switch: OMC_COMPUTER=1 turns computer use on; any other value leaves it off. */
function computerUseEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_COMPUTER === '1';
}

export function computerDoctorCommand(options: ComputerDoctorOptions = {}): ComputerResult {
  const env = options.processEnv ?? process.env;
  const platform = options.platform ?? process.platform;

  if (!computerUseEnabled(env)) {
    return { code: 0, stdout: 'computer use is off (set OMC_COMPUTER=1 to enable it)' };
  }
  if (platform !== 'linux') {
    return { code: 0, stdout: `X11 check: skipped on ${platform}` };
  }

  const display = (env.DISPLAY ?? '').trim();
  if (display === '') {
    const session = env.XDG_SESSION_TYPE ? ` (session type: ${env.XDG_SESSION_TYPE})` : '';
    return {
      code: 1,
      stdout:
        `X11 required: DISPLAY is not set${session}. Only X11 is supported on Linux; ` +
        'X11 applications under XWayland work once DISPLAY is set, native Wayland applications cannot be targeted.',
    };
  }
  return { code: 0, stdout: `DISPLAY=${display} is set; the X server is not probed.` };
}
