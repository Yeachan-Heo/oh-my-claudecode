/**
 * `omc computer doctor` (src/cli/commands/computer.ts). The checks take the platform and the environment as arguments, so no
 * case depends on the host it runs on.
 */
import { describe, expect, it } from 'vitest';
import { computerDoctorCommand } from '../computer.js';

const ON = { OMC_COMPUTER: '1' };

describe('computerDoctorCommand', () => {
  it('exits 1 with "X11 required" on Linux without DISPLAY, also under a Wayland session', () => {
    const result = computerDoctorCommand({
      platform: 'linux',
      processEnv: { ...ON, XDG_SESSION_TYPE: 'wayland' },
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('X11 required');
  });

  it('treats an empty DISPLAY as unset', () => {
    const result = computerDoctorCommand({ platform: 'linux', processEnv: { ...ON, DISPLAY: '' } });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('X11 required');
  });

  it('passes on Linux with DISPLAY under a Wayland session, because XWayland serves the display', () => {
    const result = computerDoctorCommand({
      platform: 'linux',
      processEnv: { ...ON, DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' },
    });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('X11 required');
    expect(result.stdout).toContain('DISPLAY=:0');
  });

  it('says that the X server is not probed: the check only reads the DISPLAY variable', () => {
    const result = computerDoctorCommand({ platform: 'linux', processEnv: { ...ON, DISPLAY: ':99' } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('DISPLAY=:99 is set');
    expect(result.stdout).toContain('the X server is not probed');
  });

  it('skips the X11 check on win32', () => {
    const result = computerDoctorCommand({ platform: 'win32', processEnv: { ...ON } });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('X11 required');
    expect(result.stdout).toContain('skipped on win32');
  });

  it('runs no check while OMC_COMPUTER is not 1, even on Linux without DISPLAY', () => {
    const result = computerDoctorCommand({ platform: 'linux', processEnv: { OMC_COMPUTER: '0' } });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain('X11 required');
    expect(result.stdout).toContain('OMC_COMPUTER=1');
  });
});
