import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAtspiBackend, parseSnapshot } from '../atspi-backend.js';
import { DesktopError } from '../types.js';

const HELPER = fileURLToPath(new URL('../../../../scripts/desktop/atspi_dump.py', import.meta.url));

// The live check needs the bindings as well as a display: a machine without gir1.2-atspi-2.0 skips it.
const hasAtspi = process.platform !== 'win32' && spawnSync('python3', ['-c', "import gi; gi.require_version('Atspi', '2.0'); from gi.repository import Atspi"]).status === 0;

// A stand-in for the PyGObject Atspi module: a desktop with one application, one window, one push button and one
// editable text field ("Log"). The field's behaviour follows OMC_FAKE_FIELD: "" (takes focus and text), "no-focus"
// (does not take focus) or "rejects-text" (keeps its text when it is set). Like libatspi, its accessibles have no
// get_path and no get_bus_name.
const FAKE_ATSPI = `
import os
import sys
import types

# Test switches: noise before the answer, a stdout flood, and a helper that does not finish.
if os.environ.get('OMC_FAKE_NOISE'):
    print('noise before the answer')
if os.environ.get('OMC_FAKE_BIG'):
    sys.stdout.write('x' * (9 * 1024 * 1024))
if os.environ.get('OMC_FAKE_SLEEP'):
    import time
    time.sleep(60)

class StateType:
    SHOWING = 1
    FOCUSABLE = 2
    FOCUSED = 3
    ENABLED = 4
    EDITABLE = 5

class CoordType:
    SCREEN = 0

class _States:
    def __init__(self, flags):
        self._flags = flags
    def contains(self, flag):
        return flag in self._flags

class _Text:
    def __init__(self, acc):
        self._acc = acc
    def get_character_count(self):
        return len(self._acc.text)
    def get_text(self, start, end):
        return self._acc.text[start:end]

class _Editable:
    def __init__(self, acc):
        self._acc = acc
    def set_text_contents(self, text):
        if os.environ.get('OMC_FAKE_SET_TEXT_TIMEOUT'):
            raise RuntimeError('Timeout was reached')
        if self._acc.accepts_text:
            self._acc.text = text

class _Component:
    def __init__(self, acc):
        self._acc = acc
    def grab_focus(self):
        if os.environ.get('OMC_FAKE_FOCUS_TIMEOUT'):
            raise RuntimeError('Timeout was reached')
        log = os.environ.get('OMC_FAKE_FOCUS_LOG')
        if log:
            with open(log, 'a') as handle:
                handle.write(self._acc.get_name() + '\\n')
        if self._acc.takes_focus:
            self._acc.focused = True
        return self._acc.takes_focus
    def get_extents(self, coord_type):
        # x,y,width,height; the default is 10,20 and 100 by 40, so the centre is (60, 40).
        x, y, width, height = (int(part) for part in os.environ.get('OMC_FAKE_EXTENTS', '10,20,100,40').split(','))
        return types.SimpleNamespace(x=x, y=y, width=width, height=height)
    def get_accessible_at_point(self, x, y, coord_type):
        # The deepest accessible at the point: the field, or the button with OMC_FAKE_HIT=other. With OMC_FAKE_HIT=covered
        # the target window's own hit test still finds the field, while the screen-wide desktop hit test finds a cover.
        hit = os.environ.get('OMC_FAKE_HIT')
        if hit == 'other':
            return _SAVE
        if hit == 'covered' and self._acc is _desktop:
            return _COVER
        return _FIELD

class _Action:
    def __init__(self, acc):
        self._acc = acc
    def get_action_name(self, index):
        return 'click'
    def get_n_actions(self):
        return 1
    def do_action(self, index):
        if os.environ.get('OMC_FAKE_ACTION_TIMEOUT'):
            raise RuntimeError('Timeout was reached')
        log = os.environ.get('OMC_FAKE_ACTION_LOG')
        if log:
            with open(log, 'a') as handle:
                handle.write(self._acc.get_name() + '\\n')
        return self._acc.action_ok

class Accessible:
    def __init__(self, role, name, children=(), text=None, editable=False, component=False, takes_focus=False, accepts_text=True, broken=False, has_action=False, action_ok=True):
        self._role = role
        self.broken = broken
        self._name = name
        self._children = list(children)
        self.text = text
        self.editable = editable
        self.component = component
        self.takes_focus = takes_focus
        self.accepts_text = accepts_text
        self.has_action = has_action
        self.action_ok = action_ok
        self.focused = False
        self._parent = None
        for child in self._children:
            if child is not None:
                child._parent = self
    def get_name(self):
        return self._name
    def get_parent(self):
        return self._parent
    def get_role_name(self):
        return self._role
    def get_child_count(self):
        return len(self._children)
    def get_child_at_index(self, index):
        return self._children[index]
    def get_state_set(self):
        if self.broken and os.environ.get('OMC_FAKE_BROKEN_NODE'):
            raise RuntimeError('node frozen')
        flags = set() if os.environ.get('OMC_FAKE_HIDDEN') else {StateType.SHOWING}
        if self.focused:
            flags.add(StateType.FOCUSED)
        if self.editable:
            flags.add(StateType.EDITABLE)
        return _States(flags)
    def get_action_iface(self):
        return _Action(self) if self.has_action else None
    def get_text_iface(self):
        return None if self.text is None else _Text(self)
    def get_editable_text_iface(self):
        return _Editable(self) if self.editable else None
    def get_component_iface(self):
        return _Component(self) if self.component else None

def _field(variant):
    return Accessible('text', 'Log', [], 'x' * 1500, editable=True, component=True,
                      takes_focus=variant != 'no-focus', accepts_text=variant != 'rejects-text')

def _documents():
    # OMC_FAKE_TEXT_NODES text nodes of 1000 non-ASCII characters each, after the field. OMC_FAKE_NAME_NODES headings
    # whose name is 1000 characters long, after the text nodes.
    count = int(os.environ.get('OMC_FAKE_TEXT_NODES', '0') or '0')
    names = int(os.environ.get('OMC_FAKE_NAME_NODES', '0') or '0')
    return [Accessible('text', 'Doc', [], '\u017c' * 1000) for _ in range(count)] + [Accessible('heading', 'h' * 1000) for _ in range(names)]

class _FrozenApp(Accessible):
    # An application whose children cannot be counted: its reads raise, as a frozen process does.
    def get_child_count(self):
        raise RuntimeError('application frozen')

class _UnreadableTitle(Accessible):
    def get_name(self):
        raise RuntimeError('Timeout was reached')

def _plain():
    # OMC_FAKE_PLAIN_NODES labels without text, after the rest of the window.
    return [Accessible('label', 'p') for _ in range(int(os.environ.get('OMC_FAKE_PLAIN_NODES', '0') or '0'))]

def _deep():
    # OMC_FAKE_DEEP: a chain of three groups under the window, the last one holding a label, to test maxDepth.
    if not os.environ.get('OMC_FAKE_DEEP'):
        return []
    return [Accessible('group', 'g1', [Accessible('group', 'g2', [Accessible('group', 'g3', [Accessible('label', 'leaf')])])])]

_FIELD = _field(os.environ.get('OMC_FAKE_FIELD', ''))
_ACTION = os.environ.get('OMC_FAKE_ACTION')
_SAVE = Accessible('push button', 'Save', broken=True, has_action=_ACTION is not None, action_ok=_ACTION != 'false')
_COVER = Accessible('push button', 'Cover')
_WINDOW = [_SAVE, _FIELD] + _documents() + _plain() + ([None] if os.environ.get('OMC_FAKE_NULL_CHILD') else []) + _deep()
_desktop = Accessible('desktop frame', 'desktop', [
    Accessible('application', 'Notes', [
        Accessible('frame', 'Notes window', _WINDOW, component=True),
    ]),
] + ([Accessible('application', 'Other', [_UnreadableTitle('frame', 'Other window', component=True)])] if os.environ.get('OMC_FAKE_UNREADABLE_WINDOW') else []) + ([_FrozenApp('application', 'Broken')] if os.environ.get('OMC_FAKE_BROKEN_APP') else []), component=True)

def init():
    return None

def set_timeout(delay, timeout):
    log = os.environ.get('OMC_FAKE_TIMEOUT_LOG')
    if log:
        with open(log, 'w') as handle:
            handle.write('%d %d' % (delay, timeout))

def get_desktop(index):
    if os.environ.get('OMC_FAKE_PREFLIGHT_TIMEOUT'):
        raise RuntimeError('Timeout was reached')
    return _desktop
`;

const root = { owner: ':1.1', path: '/window' };
const save = {
  identity: { owner: ':1.1', path: '/n1' },
  parent: '/window',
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
    expect(parsed.nodes[0].parent).toEqual({ owner: ':1.1', path: '/window' });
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
  it.skipIf(!process.env.DISPLAY || !hasAtspi || process.platform === 'win32')('reports backend_unavailable for a window title that is not on the screen', async () => {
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
  const field = { owner: 'Notes', path: '0/0/1' };
  const xdotoolLog = (): string => join(fakeRoot, 'xdotool.log');

  beforeAll(() => {
    fakeRoot = mkdtempSync(join(tmpdir(), 'omc-atspi-fake-'));
    mkdirSync(join(fakeRoot, 'gi', 'repository'), { recursive: true });
    mkdirSync(join(fakeRoot, 'bin'));
    writeFileSync(join(fakeRoot, 'gi', '__init__.py'), 'def require_version(name, version):\n    return None\n');
    writeFileSync(join(fakeRoot, 'gi', 'repository', '__init__.py'), '');
    writeFileSync(join(fakeRoot, 'gi', 'repository', 'Atspi.py'), FAKE_ATSPI);
    // Stands for xdotool: records its arguments, so a test can check what the helper would have sent.
    writeFileSync(join(fakeRoot, 'bin', 'xdotool'), '#!/bin/sh\necho "$@" >> "$OMC_FAKE_XDOTOOL_LOG"\n', { mode: 0o755 });
  });

  afterAll(() => {
    rmSync(fakeRoot, { recursive: true, force: true });
  });

  /** Runs the helper; `fieldVariant` picks the behaviour of the text field of the stand-in (see FAKE_ATSPI). */
  function runHelper(
    command: 'dump' | 'act',
    input: unknown,
    fieldVariant = '',
    extraEnv: Record<string, string> = {},
  ): { status: number | null; stdout: string; body: Record<string, unknown> } {
    const result = spawnSync('python3', [HELPER, command], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: {
        ...process.env,
        PYTHONPATH: fakeRoot,
        OMC_FAKE_FIELD: fieldVariant,
        OMC_FAKE_XDOTOOL_LOG: xdotoolLog(),
        PATH: `${join(fakeRoot, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
        ...extraEnv,
      },
    });
    return { status: result.status, stdout: result.stdout, body: JSON.parse(result.stdout) as Record<string, unknown> };
  }

  /** Runs fn with the stand-in on the path of the backend, which starts python3 with this process's environment. */
  async function withStandIn<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    const values: Record<string, string> = {
      PYTHONPATH: fakeRoot,
      PATH: `${join(fakeRoot, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      OMC_FAKE_XDOTOOL_LOG: xdotoolLog(),
      OMC_FAKE_FIELD: '',
      ...env,
    };
    const saved = Object.keys(values).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, values);
    try {
      return await fn();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  it.skipIf(process.platform === 'win32')('dumps the window with an identity for every node and the parent of each node', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' });
    expect(status).toBe(0);
    expect(body.root).toEqual({ owner: 'Notes', path: '0/0' });
    expect(body.complete).toBe(true);
    const nodes = body.nodes as Array<{ role: string; name: string; identity: unknown; parent: unknown }>;
    // A node names its parent by path: the owner is the one of the window.
    expect(nodes.map((node) => [node.role, node.name, node.identity, node.parent])).toEqual([
      ['frame', 'Notes window', { owner: 'Notes', path: '0/0' }, null],
      ['push button', 'Save', { owner: 'Notes', path: '0/0/0' }, '0/0'],
      ['text', 'Log', { owner: 'Notes', path: '0/0/1' }, '0/0'],
    ]);
    // The push button has no text interface, so the helper omits the field; the long text is cut to 1000 characters.
    expect(nodes[1]).not.toHaveProperty('text');
    expect(nodes[2]).toMatchObject({ text: 'x'.repeat(1000), text_truncated: true });
  });

  it.skipIf(process.platform === 'win32')('feeds the helper output of a window with a node that has no text interface into parseSnapshot', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' });
    expect(status).toBe(0);
    const parsed = parseSnapshot(body);
    expect(parsed.nodes.map((node) => node.text)).toEqual([undefined, undefined, 'x'.repeat(1000)]);
    expect(parsed.nodes[2].textTruncated).toBe(true);
    expect(parsed.nodes[1].parent).toEqual({ owner: 'Notes', path: '0/0' });
  });

  it.skipIf(process.platform === 'win32')('finds the element of an identity, and reports element_stale for an identity that is gone', () => {
    const save = { owner: 'Notes', path: '0/0/0' };
    const reached = runHelper('act', { identity: save, role: 'push button', name: 'Save', action: { kind: 'invoke' } });
    // The fake button has no action, so the helper reaches the element and refuses only the action.
    expect(reached.body).toMatchObject({ error: 'write_not_applied' });

    const gone = runHelper('act', { identity: { owner: 'Notes', path: '0/0/7' }, role: 'push button', name: 'Save', action: { kind: 'invoke' } });
    expect(gone.body).toMatchObject({ error: 'element_stale' });
  });

  it.skipIf(process.platform === 'win32')('sets the text of a field and reads back the whole text, past the dump limit of 1000 characters', () => {
    const done = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'set_text', text: 'y'.repeat(1500) } });
    expect(done.status).toBe(0);
    expect(done.body).toEqual({ ok: true });
  });

  it.skipIf(process.platform === 'win32')('refuses set_text with write_not_applied when the field does not hold the new text', () => {
    const refused = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'set_text', text: 'hello' } }, 'rejects-text');
    expect(refused.status).toBe(1);
    expect(refused.body).toMatchObject({ error: 'write_not_applied' });
  });

  it.skipIf(process.platform === 'win32')('refuses set_text with no_focused_text_input when the field does not take focus', () => {
    const refused = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'set_text', text: 'hello' } }, 'no-focus');
    expect(refused.status).toBe(1);
    expect(refused.body).toMatchObject({ error: 'no_focused_text_input' });
  });

  it.skipIf(process.platform === 'win32')('gives a field keyboard focus, and refuses focus when the field does not take it', () => {
    const focused = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'focus' } });
    expect(focused.body).toEqual({ ok: true });
    const refused = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'focus' } }, 'no-focus');
    expect(refused.body).toMatchObject({ error: 'write_not_applied' });
  });

  it.skipIf(process.platform === 'win32')('cuts a name at 200 characters and gives the digest of the whole name', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_NAME_NODES: '1' });
    expect(status).toBe(0);
    const nodes = body.nodes as Array<Record<string, unknown>>;
    expect(nodes.find((node) => node.role === 'heading')).toMatchObject({
      name: 'h'.repeat(200),
      name_truncated: true,
      name_digest: createHash('sha256').update('h'.repeat(1000), 'utf8').digest('hex').slice(0, 16),
    });
    expect(nodes[1]).not.toHaveProperty('name_truncated');
  });

  it.skipIf(process.platform === 'win32')('compares a cut name in act through the digest of the whole name', () => {
    const heading = { owner: 'Notes', path: '0/0/2' };
    const digest = createHash('sha256').update('h'.repeat(1000), 'utf8').digest('hex').slice(0, 16);
    const env = { OMC_FAKE_NAME_NODES: '1' };
    const same = runHelper('act', { identity: heading, role: 'heading', name: 'h'.repeat(200), nameDigest: digest, action: { kind: 'invoke' }, foreground: false }, '', env);
    // The heading has no action, so the helper gets past the name check and refuses the invoke.
    expect(same.body).toMatchObject({ error: 'write_not_applied' });
    const changed = runHelper('act', { identity: heading, role: 'heading', name: 'h'.repeat(200), nameDigest: '0'.repeat(16), action: { kind: 'invoke' }, foreground: false }, '', env);
    expect(changed.body).toMatchObject({ error: 'element_stale', message: 'The element changed.' });
  });

  it.skipIf(process.platform === 'win32')('refuses a click on an element with no size, or a centre off the screen, before xdotool runs', () => {
    rmSync(xdotoolLog(), { force: true });
    const empty = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'click' } }, '', { OMC_FAKE_EXTENTS: '0,0,0,0' });
    expect(empty.body).toMatchObject({ error: 'write_not_applied' });
    const offScreen = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'click' } }, '', { OMC_FAKE_EXTENTS: '-200,20,100,40' });
    expect(offScreen.body).toMatchObject({ error: 'write_not_applied' });
    expect(existsSync(xdotoolLog())).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('clicks the centre of the element through xdotool', () => {
    rmSync(xdotoolLog(), { force: true });
    const clicked = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'click' } });
    expect(clicked.body).toEqual({ ok: true });
    // The stand-in's extents are x 10, y 20, 100 by 40: the centre is (60, 40).
    expect(readFileSync(xdotoolLog(), 'utf8')).toBe('mousemove --sync 60 40 click 1\n');
  });

  it.skipIf(process.platform === 'win32')('sends keys through xdotool after a separator', () => {
    rmSync(xdotoolLog(), { force: true });
    const sent = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'key', keys: 'ctrl+s' } });
    expect(sent.body).toEqual({ ok: true });
    expect(readFileSync(xdotoolLog(), 'utf8')).toBe('key -- ctrl+s\n');
  });

  it.skipIf(process.platform === 'win32')('bounds the text of one window at a total budget, and writes the text as UTF-8 without escapes', () => {
    const { status, stdout, body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_TEXT_NODES: '150' });
    expect(status).toBe(0);
    expect(stdout).toContain('\u017c');
    expect(stdout).not.toContain('\\u017c');
    const nodes = body.nodes as Array<{ text?: string; text_truncated?: boolean }>;
    const total = nodes.reduce((sum, node) => sum + (node.text?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(100_000);
    expect(total).toBeGreaterThanOrEqual(99_000);
    // The budget ends inside the text nodes: the nodes after it carry an empty text, flagged as cut.
    expect(nodes.some((node) => node.text === '' && node.text_truncated === true)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('gives a cut text the digest of the whole text, so a change past the cut shows', () => {
    const { body } = runHelper('dump', { window: 'Notes window' });
    const nodes = body.nodes as Array<{ text_digest?: string }>;
    expect(nodes[2].text_digest).toBe(createHash('sha256').update('x'.repeat(1500), 'utf8').digest('hex').slice(0, 16));
    expect(nodes[1]).not.toHaveProperty('text_digest');
  });

  it.skipIf(process.platform === 'win32')('raises the window of the element first when foreground is set, and not otherwise', () => {
    const log = join(fakeRoot, 'focus.log');
    rmSync(log, { force: true });
    const raised = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'focus' }, foreground: true }, '', { OMC_FAKE_FOCUS_LOG: log });
    expect(raised.body).toEqual({ ok: true });
    expect(readFileSync(log, 'utf8')).toBe('Notes window\nLog\n');

    rmSync(log, { force: true });
    runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'focus' }, foreground: false }, '', { OMC_FAKE_FOCUS_LOG: log });
    expect(readFileSync(log, 'utf8')).toBe('Log\n');
  });

  it.skipIf(process.platform === 'win32')('dump() lists the action names of a node through get_action_name', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_ACTION: 'true' });
    expect(status).toBe(0);
    expect(body.complete).toBe(true);
    expect((body.nodes as Array<{ role: string; actions: string[] }>).find((node) => node.role === 'push button')?.actions).toEqual(['click']);
  });

  it.skipIf(process.platform === 'win32')('snapshot() returns the stand-in tree as a WindowSnapshot', async () => {
    const snapshot = await withStandIn({}, () => createAtspiBackend().snapshot('Notes window'));
    expect(snapshot.root).toEqual({ owner: 'Notes', path: '0/0' });
    expect(snapshot.complete).toBe(true);
    expect(snapshot.nodes.map((node) => node.parent)).toEqual([null, { owner: 'Notes', path: '0/0' }, { owner: 'Notes', path: '0/0' }]);
    expect(snapshot.nodes.map((node) => [node.role, node.name])).toEqual([
      ['frame', 'Notes window'],
      ['push button', 'Save'],
      ['text', 'Log'],
    ]);
    expect(snapshot.nodes[2]).toMatchObject({ textTruncated: true, text: 'x'.repeat(1000) });
  });

  it.skipIf(process.platform === 'win32')('act() resolves when the helper answers ok, and rejects with the code the helper names', async () => {
    const backend = createAtspiBackend();
    await expect(
      withStandIn({}, () => backend.act({ identity: field, role: 'text', name: 'Log', action: { kind: 'focus' }, foreground: false })),
    ).resolves.toBeUndefined();
    await expect(
      withStandIn({}, () => backend.act({ identity: { owner: 'Notes', path: '0/0/0' }, role: 'push button', name: 'Save', action: { kind: 'invoke' }, foreground: false })),
    ).rejects.toMatchObject({ code: 'write_not_applied' });
    await expect(
      withStandIn({ OMC_FAKE_ACTION: 'false' }, () => backend.act({ identity: { owner: 'Notes', path: '0/0/0' }, role: 'push button', name: 'Save', action: { kind: 'invoke' }, foreground: false })),
    ).rejects.toMatchObject({ code: 'write_not_applied' });
    await expect(
      withStandIn({ OMC_FAKE_ACTION: 'true', OMC_FAKE_ACTION_TIMEOUT: '1' }, () => backend.act({ identity: { owner: 'Notes', path: '0/0/0' }, role: 'push button', name: 'Save', action: { kind: 'invoke' }, foreground: false })),
    ).rejects.toMatchObject({ code: 'action_unknown' });
    await expect(
      withStandIn({}, () => backend.act({ identity: { owner: 'Notes', path: '0/0/7' }, role: 'push button', name: 'Save', action: { kind: 'invoke' }, foreground: false })),
    ).rejects.toMatchObject({ code: 'element_stale' });
    await expect(
      withStandIn({ OMC_FAKE_FIELD: 'no-focus' }, () => backend.act({ identity: field, role: 'text', name: 'Log', action: { kind: 'set_text', text: 'hello' }, foreground: false })),
    ).rejects.toMatchObject({ code: 'no_focused_text_input' });
  });

  it.skipIf(process.platform === 'win32')('refuses helper output that is not JSON, with backend_unavailable', async () => {
    await expect(withStandIn({ OMC_FAKE_NOISE: '1' }, () => createAtspiBackend().snapshot('Notes window'))).rejects.toMatchObject({
      code: 'backend_unavailable',
      message: 'The AT-SPI helper returned output that is not JSON.',
    });
  });

  it.skipIf(process.platform === 'win32')('reports an action that outlives its limit as action_unknown, which says it may have been applied', async () => {
    await expect(
      withStandIn({ OMC_FAKE_SLEEP: '1' }, () =>
        createAtspiBackend({ actTimeoutMs: 300 }).act({ identity: field, role: 'text', name: 'Log', action: { kind: 'focus' }, foreground: false }),
      ),
    ).rejects.toMatchObject({ code: 'action_unknown', message: expect.stringContaining('may have been applied') });
  }, 30_000);

  it.skipIf(process.platform === 'win32')('kills a helper that writes more than 8 MiB, with backend_unavailable', async () => {
    await expect(withStandIn({ OMC_FAKE_BIG: '1' }, () => createAtspiBackend().snapshot('Notes window'))).rejects.toMatchObject({
      code: 'backend_unavailable',
      message: 'The AT-SPI helper wrote too much output.',
    });
  }, 30_000);

  it.skipIf(process.platform === 'win32')('says that a helper which did not finish in time was too slow, not broken', async () => {
    await expect(
      withStandIn({ OMC_FAKE_SLEEP: '1' }, () => createAtspiBackend({ snapshotTimeoutMs: 300 }).snapshot('Notes window')),
    ).rejects.toMatchObject({ code: 'backend_unavailable', message: expect.stringContaining('did not finish') });
  }, 30_000);

  it.skipIf(process.platform === 'win32')('sets a short limit on the AT-SPI calls, so a frozen application cannot hold the dump', () => {
    const log = join(fakeRoot, 'timeout.log');
    rmSync(log, { force: true });
    runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_TIMEOUT_LOG: log });
    expect(readFileSync(log, 'utf8')).toBe('2000 2000');
  });

  it.skipIf(process.platform === 'win32')('skips an unrelated window whose title cannot be read, and still dumps the healthy window', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_UNREADABLE_WINDOW: '1' });
    expect(status).toBe(0);
    expect(body.root).toEqual({ owner: 'Notes', path: '0/0' });
    expect(body.complete).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('skips an application whose children cannot be read, and still dumps the window', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_BROKEN_APP: '1' });
    expect(status).toBe(0);
    expect(body.root).toEqual({ owner: 'Notes', path: '0/0' });
    expect(body.complete).toBe(true);
    expect((body.nodes as unknown[]).length).toBe(3);
  });

  it.skipIf(process.platform === 'win32')('reports a node whose reads raise as an incomplete tree, and keeps the other nodes', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_BROKEN_NODE: '1' });
    expect(status).toBe(0);
    expect(body.complete).toBe(false);
    expect((body.nodes as Array<{ role: string }>).map((node) => node.role)).toEqual(['frame', 'text']);
  });

  it.skipIf(process.platform === 'win32')('reports action_unknown for a timeout after a write is dispatched, and backend_unavailable before it', () => {
    const save = { identity: { owner: 'Notes', path: '0/0/0' }, role: 'push button', name: 'Save', action: { kind: 'invoke' } };
    const timedOut = runHelper('act', save, '', { OMC_FAKE_ACTION: 'true', OMC_FAKE_ACTION_TIMEOUT: '1' });
    expect(timedOut.status).toBe(1);
    expect(timedOut.body).toMatchObject({ error: 'action_unknown', message: expect.stringContaining('may have been applied') });
    const setText = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'set_text', text: 'hello' }, foreground: false }, '', { OMC_FAKE_SET_TEXT_TIMEOUT: '1' });
    expect(setText.body).toMatchObject({ error: 'action_unknown' });
    const focus = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'focus' }, foreground: false }, '', { OMC_FAKE_FOCUS_TIMEOUT: '1' });
    expect(focus.body).toMatchObject({ error: 'action_unknown' });
    const preflight = runHelper('act', save, '', { OMC_FAKE_ACTION: 'true', OMC_FAKE_PREFLIGHT_TIMEOUT: '1' });
    expect(preflight.body).toMatchObject({ error: 'backend_unavailable' });
  });

  it.skipIf(process.platform === 'win32')('refuses an invoke when do_action returns false, and accepts one that returns true', () => {
    const save = { identity: { owner: 'Notes', path: '0/0/0' }, role: 'push button', name: 'Save', action: { kind: 'invoke' } };
    const refused = runHelper('act', save, '', { OMC_FAKE_ACTION: 'false' });
    expect(refused.status).toBe(1);
    expect(refused.body).toMatchObject({ error: 'write_not_applied', message: 'The element did not perform the action.' });
    const done = runHelper('act', save, '', { OMC_FAKE_ACTION: 'true' });
    expect(done.status).toBe(0);
    expect(done.body).toEqual({ ok: true });
  });

  it.skipIf(process.platform === 'win32')('refuses a click when another window covers its point on the screen, even when the target window hit test finds the element', () => {
    rmSync(xdotoolLog(), { force: true });
    const covered = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'click' }, foreground: true }, '', { OMC_FAKE_HIT: 'covered' });
    expect(covered.body).toMatchObject({ error: 'write_not_applied', message: 'The element is not at the top at that point.' });
    expect(existsSync(xdotoolLog())).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('clicks an element at the top of the screen through the desktop hit test', () => {
    rmSync(xdotoolLog(), { force: true });
    const clicked = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'click' }, foreground: false });
    expect(clicked.status).toBe(0);
    expect(clicked.body).toEqual({ ok: true });
    expect(readFileSync(xdotoolLog(), 'utf8')).toBe('mousemove --sync 60 40 click 1\n');
  });

  it.skipIf(process.platform === 'win32')('refuses a click when another element is on top at its point, before xdotool runs', () => {
    rmSync(xdotoolLog(), { force: true });
    const covered = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'click' }, foreground: true }, '', { OMC_FAKE_HIT: 'other' });
    expect(covered.body).toMatchObject({ error: 'write_not_applied', message: 'The element is not at the top at that point.' });
    expect(existsSync(xdotoolLog())).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a click on an element that is not showing, or whose centre is above the screen, before xdotool runs', () => {
    rmSync(xdotoolLog(), { force: true });
    const hidden = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'click' } }, '', { OMC_FAKE_HIDDEN: '1' });
    expect(hidden.body).toMatchObject({ error: 'write_not_applied', message: 'The element is not showing, so it has no place to click.' });
    const above = runHelper('act', { identity: field, role: 'text', name: 'Log', action: { kind: 'click' } }, '', { OMC_FAKE_EXTENTS: '10,-200,100,40' });
    expect(above.body).toMatchObject({ error: 'write_not_applied', message: 'The element is off the screen.' });
    expect(existsSync(xdotoolLog())).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('stops at 2000 nodes with complete false, and a window of 2000 nodes stays under the 512 KiB size gate', () => {
    const { stdout, body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_PLAIN_NODES: '2100' });
    expect((body.nodes as unknown[]).length).toBe(2000);
    expect(body.complete).toBe(false);
    expect(Buffer.byteLength(stdout, 'utf8')).toBeLessThan(512 * 1024);
  });

  it.skipIf(process.platform === 'win32')('marks the tree incomplete when a child cannot be read, and keeps the other nodes', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_NULL_CHILD: '1' });
    expect(status).toBe(0);
    expect(body.complete).toBe(false);
    expect((body.nodes as unknown[]).length).toBe(3);
  });

  it.skipIf(process.platform === 'win32')('charges the names against the same budget as the texts', () => {
    const { body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_NAME_NODES: '600' });
    const nodes = body.nodes as Array<{ name: string; text?: string }>;
    const kept = nodes.reduce((sum, node) => sum + node.name.length + (node.text?.length ?? 0), 0);
    expect(kept).toBeLessThanOrEqual(100_000);
    expect(nodes[nodes.length - 1]).toMatchObject({ name: '', name_truncated: true });
  });

  it.skipIf(process.platform === 'win32')('reads only maxDepth levels, the window counting as level 1: 2 gives the window and its children', () => {
    const { status, body } = runHelper('dump', { window: 'Notes window', maxDepth: 2 }, '', { OMC_FAKE_DEEP: '1' });
    const names = (body.nodes as Array<{ name: string }>).map((node) => node.name);
    expect(status).toBe(0);
    expect(names).toContain('g1');
    expect(names).not.toContain('g2');
    expect(names).not.toContain('leaf');
    expect(body.complete).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('reads the whole tree when maxDepth is not given', () => {
    const { body } = runHelper('dump', { window: 'Notes window' }, '', { OMC_FAKE_DEEP: '1' });
    expect((body.nodes as Array<{ name: string }>).map((node) => node.name)).toContain('leaf');
  });
});
