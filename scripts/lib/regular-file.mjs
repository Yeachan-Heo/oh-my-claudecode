/**
 * The one read of a local file that the Jev status and doctor commands make, and the Jev breaker files they read.
 *
 * A named pipe (FIFO), a device or a directory at the path is not read. Opening a FIFO for reading waits for a writer, so
 * a blocking open would hang the command. The file is opened without waiting (O_NONBLOCK, where the platform defines it),
 * and the descriptor is checked with fstat after the open: a symbolic link is followed and its target decides. A file that
 * is not regular is closed and the open throws with the code ENOTREG; a missing file throws ENOENT, as the open does.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

/**
 * The open flags: O_RDONLY, and O_NONBLOCK where the platform defines it (Windows does not). Read at each open, not when the
 * module loads, so that loading the module never reads a constant of node:fs (a node:fs mock may not provide it).
 */
function openFlags() {
  return constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
}

/** The descriptor of a regular file, opened for reading without waiting for a writer. The caller closes it. */
export function openRegularFile(path) {
  const fd = openSync(path, openFlags());
  try {
    if (!fstatSync(fd).isFile()) {
      const error = new Error(`${path} is not a regular file`);
      error.code = "ENOTREG";
      throw error;
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** The UTF-8 text of a regular file. Fails as openRegularFile does. */
export function readRegularFile(path) {
  const fd = openRegularFile(path);
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
