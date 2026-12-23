import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { encodeProjectPath } from '../../../utils/encode-project-path.js';
import { projectTranscriptFiles } from '../transcripts.js';
import { HOUR, sandbox, writeSessionIn, writeTranscript, type Message, type Sandbox } from './helpers.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const messages = (text: string): Message[] => [{ role: 'user', text, ts: new Date(NOW - HOUR).toISOString() }];

let box: Sandbox & { restore: () => void };

beforeEach(() => {
  box = sandbox();
});

afterEach(() => {
  box.restore();
});

function sessionIdsOf(root: string): string[] {
  return projectTranscriptFiles(root).map((file) => file.sessionId).sort();
}

describe('projectTranscriptFiles', () => {
  it('finds the sessions of the root and the sessions started in a package and in a submodule below it', () => {
    const pkg = join(box.project, 'packages', 'app');
    const submodule = join(box.project, 'vendor', 'lib');
    writeTranscript(box, 'in-root', messages('root'));
    writeSessionIn(box, pkg, 'in-package', messages('package'));
    writeSessionIn(box, submodule, 'in-submodule', messages('submodule'));

    expect(sessionIdsOf(box.project)).toEqual(['in-package', 'in-root', 'in-submodule']);
  });

  it('leaves out a sibling project whose name begins with the name of the root', () => {
    writeSessionIn(box, `${box.project}-extra`, 'sibling', messages('other project'));

    expect(sessionIdsOf(box.project)).toEqual([]);
  });

  it('keeps a session below the root while leaving out the sibling project with the same prefix', () => {
    writeSessionIn(box, `${box.project}-extra`, 'sibling', messages('other project'));
    writeSessionIn(box, join(box.project, 'packages', 'app'), 'in-package', messages('package'));

    expect(sessionIdsOf(box.project)).toEqual(['in-package']);
  });

  it('leaves out a transcript below the root that records no working directory', () => {
    const dir = join(box.config, 'projects', encodeProjectPath(join(box.project, 'packages', 'app')));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'no-cwd.jsonl'), JSON.stringify({ type: 'user', message: { content: 'hello' } }) + '\n');

    expect(sessionIdsOf(box.project)).toEqual([]);
  });

  it('finds the sessions below a project whose path is longer than an encoded directory name keeps', () => {
    const long = join(box.root, 'l'.repeat(120), 'm'.repeat(120));
    const pkg = join(long, 'packages', 'app');
    expect(encodeProjectPath(long)).toMatch(/^[A-Za-z0-9-]{200}-[0-9a-z]+$/);
    writeSessionIn(box, long, 'in-root', messages('root'));
    writeSessionIn(box, pkg, 'in-package', messages('package'));
    writeSessionIn(box, `${long}-extra`, 'sibling', messages('other project'));

    expect(sessionIdsOf(long)).toEqual(['in-package', 'in-root']);
  });
});

describe('projectTranscriptFiles and the off-record switch', () => {
  const jevLogDir = () => join(box.root, 'jev');

  beforeEach(() => {
    writeTranscript(box, 'on-record', messages('on'));
    writeTranscript(box, 'off-record', messages('off'));
    setOffRecord({ sessionId: 'off-record', offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: jevLogDir() });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('leaves out the transcript of a marked session while the switch is on', () => {
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('OMC_JEV_LOG_DIR', jevLogDir());

    expect(sessionIdsOf(box.project)).toEqual(['on-record']);
  });

  it('keeps the transcript of a marked session while the switch is off', () => {
    vi.stubEnv('OMC_OFF_RECORD', '');
    vi.stubEnv('OMC_JEV_LOG_DIR', jevLogDir());

    expect(sessionIdsOf(box.project)).toEqual(['off-record', 'on-record']);
  });
});
