import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAtspiBackend, parseSnapshot } from '../atspi-backend.js';
import { DesktopError } from '../types.js';

const HELPER = fileURLToPath(new URL('../../../../scripts/desktop/atspi_dump.py', import.meta.url));

// A stand-in for the PyGObject Atspi module: a desktop with one application, one window and one push button. Like
// libatspi, its accessibles have no get_path and no get_bus_name.
const FAKE_ATSPI = `
class StateType:
    SHOWING = 1
    FOCUSABLE = 2
    FOCUSED = 3
    ENABLED = 4
    EDITABLE = 5

class CoordType:
    SCREEN = 0

class _States:
    def contains(self, flag):
        return False

class Accessible:
    def __init__(self, role, name, children=()):
        self._role = role
        self._name = name
        self._children = list(children)
    def get_name(self):
        return self._name
    def get_role_name(self):
        return self._role
    def get_child_count(self):
        return len(self._children)
    def get_child_at_index(self, index):
        return self._children[index]
    def get_state_set(self):
        return _States()
    def get_action_iface(self):
        return None
    def get_text_iface(self):
        return None

_desktop = Accessible('desktop frame', 'desktop', [
    Accessible('application', 'Notes', [
        Accessible('frame', 'Notes window', [Accessible('push button', 'Save')]),
    ]),
])

def init():
    return None

def get_desktop(index):
    return _desktop
`;

const root = { owner: ':1.1', path: '/window' };
const save = {
  identity: { owner: ':1.1', path: '/n1' },
  parent: { owner: ':1.1', path: '/window' },
  role: 'push button',
  name: 'Save',
  actions: ['click'],
  states: ['showing'],
};

describe('parseSnapshot', () => {
  it('keeps a well-formed dump as it is, with the text only when the helper sent one', () => {
    const parsed = parseSnapshot({ root, complete: true, nodes: [save, { ...save, text: 'abc' }] });
    expect(parsed.root).toEqual(root);
    expect(parsed.complete).toBe(true);
    expect(parsed.nodes[0]).not.toHaveProperty('text');
    expect(parsed.nodes[1]).toMatchObject({ text: 'abc' });
  });

  it('refuses a dump whose node lacks an identity, with backend_unavailable', () => {
    const broken = { ...save, identity: { owner: ':1.1' } };
    expect(() => parseSnapshot({ root, complete: true, nodes: [broken] })).toThrow(DesktopError);
    try {
      parseSnapshot({ root, complete: true, nodes: [broken] });
    } catch (error) {
      expect((error as DesktopError).code).toBe('backend_unavailable');
    }
  });

  // Needs a real session: an X display and the AT-SPI bindings. Skipped elsewhere. NOT CHECKED in CI unless the runner has both.
  // The message tells the missing-window answer apart from a helper that crashed (its message is the exception name).
  it.skipIf(!process.env.DISPLAY)('reports backend_unavailable for a window title that is not on the screen', async () => {
    await expect(createAtspiBackend().snapshot('omc-test-window-that-does-not-exist')).rejects.toMatchObject({
      code: 'backend_unavailable',
      message: 'No window has that title.',
    });
  });

  it('reports backend_unavailable when python3 cannot be started', async () => {
    const saved = process.env.PATH;
    process.env.PATH = '/nonexistent-omc-path';
    try {
      await expect(createAtspiBackend().snapshot('Notes window')).rejects.toMatchObject({ code: 'backend_unavailable' });
    } finally {
      process.env.PATH = saved;
    }
  });

  it('refuses a dump without a root identity', () => {
    expect(() => parseSnapshot({ complete: true, nodes: [] })).toThrow(DesktopError);
  });
});

describe('AT-SPI helper against a stand-in for the Atspi bindings', () => {
  let fakeRoot: string;

  beforeAll(() => {
    fakeRoot = mkdtempSync(join(tmpdir(), 'omc-atspi-fake-'));
    mkdirSync(join(fakeRoot, 'gi', 'repository'), { recursive: true });
    writeFileSync(join(fakeRoot, 'gi', '__init__.py'), 'def require_version(name, version):\n    return None\n');
    writeFileSync(join(fakeRoot, 'gi', 'repository', '__init__.py'), '');
    writeFileSync(join(fakeRoot, 'gi', 'repository', 'Atspi.py'), FAKE_ATSPI);
  });

  afterAll(() => {
    rmSync(fakeRoot, { recursive: true, force: true });
  });

  function runHelper(command: 'dump' | 'act', input: unknown): { status: number | null; body: Record<string, unknown> } {
    const result = spawnSync('python3', [HELPER, command], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: fakeRoot },
    });
    return { status: result.status, body: JSON.parse(result.stdout) as Record<string, unknown> };
  }

  it.skipIf(process.platform === 'win32')('dumps the window with an identity for every node and the parent of each node', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' });
    expect(status).toBe(0);
    expect(body.root).toEqual({ owner: 'Notes', path: '0/0' });
    expect(body.complete).toBe(true);
    const nodes = body.nodes as Array<{ role: string; name: string; identity: unknown; parent: unknown }>;
    expect(nodes.map((node) => [node.role, node.name, node.identity, node.parent])).toEqual([
      ['frame', 'Notes window', { owner: 'Notes', path: '0/0' }, null],
      ['push button', 'Save', { owner: 'Notes', path: '0/0/0' }, { owner: 'Notes', path: '0/0' }],
    ]);
  });

  it.skipIf(process.platform === 'win32')('finds the element of an identity, and reports element_stale for an identity that is gone', () => {
    const save = { owner: 'Notes', path: '0/0/0' };
    const reached = runHelper('act', { identity: save, role: 'push button', name: 'Save', action: { kind: 'invoke' } });
    // The fake button has no action, so the helper reaches the element and refuses only the action.
    expect(reached.body).toMatchObject({ error: 'write_not_applied' });

    const gone = runHelper('act', { identity: { owner: 'Notes', path: '0/0/7' }, role: 'push button', name: 'Save', action: { kind: 'invoke' } });
    expect(gone.body).toMatchObject({ error: 'element_stale' });
  });
});
