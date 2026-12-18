import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

/** The image id that the stand-in's `docker commit` returns. */
export const FAKE_IMAGE = 'ab'.repeat(32);

// A stand-in for the docker CLI: it appends its arguments to a log and prints what the provider reads back.
const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$OMC_FAKE_DOCKER_LOG"
case "$1" in
  inspect)
    case "$*" in
      *Config.Env*) echo '["PATH=/usr/bin","API_TOKEN=do-not-copy","HOME=/home/owner"]' ;;
      *State.Status*) echo running ;;
    esac ;;
  commit) echo "sha256:${FAKE_IMAGE}" ;;
  image) echo 2048 ;;
  run) echo started ;;
esac
exit 0
`;

export interface FakeDocker {
  /** The commands the provider ran so far, one per entry, as the arguments joined by spaces. */
  calls(): string[];
  /** Restores PATH and the log variable. The caller removes the directory. */
  restore(): void;
}

/** Puts a docker stand-in first on PATH. `root` is a directory the caller creates and removes. */
export function installFakeDocker(root: string): FakeDocker {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
  chmodSync(join(bin, 'docker'), 0o755);
  const logPath = join(root, 'docker.log');
  writeFileSync(logPath, '');

  const savedPath = process.env.PATH ?? '';
  const savedLog = process.env.OMC_FAKE_DOCKER_LOG;
  process.env.PATH = `${bin}:${savedPath}`;
  process.env.OMC_FAKE_DOCKER_LOG = logPath;

  return {
    calls: () => readFileSync(logPath, 'utf8').split('\n').filter(Boolean),
    restore: () => {
      process.env.PATH = savedPath;
      if (savedLog === undefined) delete process.env.OMC_FAKE_DOCKER_LOG;
      else process.env.OMC_FAKE_DOCKER_LOG = savedLog;
    },
  };
}
