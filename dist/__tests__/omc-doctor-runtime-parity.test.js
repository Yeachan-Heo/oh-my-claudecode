import { describe, test, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { CLAUDE_MD_VERSION, ROOT, runCommand, writeRegistry } from './helpers/omc-doctor-cache-fixture.js';
// Step 4 of the doctor names the plugin version that SessionStart (getPluginVersion in scripts/session-start.mjs) would compare with the
// CLAUDE.md marker. This test loads the runtime functions from the source text, runs them in a vm on the same cache directory, in the same
// listing order, and requires the doctor to print the very same version. Any difference is a defect of the doctor: the runtime is the model.
const RUNTIME = readFileSync(path.join(ROOT, 'scripts', 'session-start.mjs'), 'utf8');
const source = (name) => {
    const start = RUNTIME.indexOf(`function ${name}(`);
    if (start < 0)
        throw new Error(`${name} not found in scripts/session-start.mjs`);
    return RUNTIME.slice(start, RUNTIME.indexOf('\n}\n', start) + 3);
};
const FUNCTIONS = ['readJsonFile', 'parseSemver', 'semverCompare', 'getPluginCacheBase', 'isPathInsideOrEqual', 'isManagedPluginCacheRoot', 'getLatestPluginCacheVersion', 'getPluginVersion'];
// getClaudeMdVersion() of the runtime for a configuration directory: the marker its drift check compares ('unknown' where none is readable).
const markerOf = (configDir) => vm.runInNewContext(`${['readJsonFile', 'extractOmcVersion', 'getClaudeMdVersion'].map(source).join('\n')}\ngetClaudeMdVersion()`, { existsSync, readFileSync, readdirSync, statSync, join: path.join, configDir });
const reorder = (names, order) => [...order.filter((name) => names.includes(name)), ...names.filter((name) => !order.includes(name))];
// getPluginVersion() of the runtime for a configuration directory, the root the session loaded and the listing order of the cache.
function runtimeVersion(configDir, root, order) {
    const cacheBase = path.join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
    const sandbox = {
        existsSync,
        readFileSync,
        readdirSync: (dir, ...rest) => {
            const names = readdirSync(dir, ...rest);
            return dir === cacheBase ? reorder(names, order) : names;
        },
        join: path.join,
        relative: path.relative,
        resolve: path.resolve,
        isAbsolute: path.isAbsolute,
        configDir,
        process: { env: { CLAUDE_PLUGIN_ROOT: root } },
    };
    return vm.runInNewContext(`${FUNCTIONS.map(source).join('\n')}\ngetPluginVersion()`, sandbox);
}
// Names of cache directories, among them one with a letter outside ASCII (written as an escape) and ones with trailing characters.
const NAMES = [
    '5.9.0', '5.9.1', '5.10.0', '6.0.0-beta.1', '6.0.0-beta.2', '6.0.0-rc.1', '5.9.0+build', '5.9.0-beta.1+exp', '5.10.0-..', '5.10.0-',
    '5.10.0-a..b', '5.10.0-.a', '01.2.3', '5.09.0', '5.9.00', 'v5.9.0', '5.9', '5.9.0.0', '5.9.0-beta..1', '7.0.0-0', '7.0.0-alpha', '7.0.0-alpha.1',
    '7.0.0-1', '99999999999999999999.0.0', '5.99999999999999999999.0', '5.9.0.omc-stale-1', '5.9.0-beta.1.omc-stale-1', '1e3', '5.9.0 ', '5.9.0-Beta',
    '5.9.0-b_1', '5.9.0-\u00e9', '0.0.1', '0.0.0', '10.0.0-0.3.7', '6.0.0-x.7.z.92', '6.0.0-x-y-z.--', '6.1.0+0.build', '6.2.0-alpha+001', '8.0.0--',
    '8.0.0-.', '5.8.0-rc.1', '5.8.1', '5.9.0-', '5.9.0+',
];
const LOADED = '5.8.0';
const reversed = [...NAMES].reverse();
const rotated = [...NAMES.slice(17), ...NAMES.slice(0, 17)];
// A fixed shuffle (a multiplicative step through the indexes), so that the run does not depend on a random source.
const shuffled = NAMES.map((_, i) => NAMES[(i * 7) % NAMES.length]);
const allComplete = () => true;
const oddIncomplete = (_name, index) => index % 2 === 0;
const scenarios = [
    ...[['listed forward', NAMES], ['listed backwards', reversed], ['listed rotated', rotated], ['listed shuffled', shuffled]].flatMap(([order, listing]) => [
        { label: `all names, ${order}, every manifest complete`, names: NAMES, complete: allComplete, order: listing },
        { label: `all names, ${order}, every other manifest incomplete`, names: NAMES, complete: oddIncomplete, order: listing },
    ]),
    // Groups of a few names each, so that a name that decides alone is seen next to its neighbours in both orders.
    ...Array.from({ length: Math.ceil(NAMES.length / 5) }, (_, g) => NAMES.slice(g * 5, g * 5 + 5)).flatMap((group, g) => [
        { label: `group ${g} ${JSON.stringify(group)} forward`, names: group, complete: allComplete, order: group },
        { label: `group ${g} backwards`, names: group, complete: allComplete, order: [...group].reverse() },
    ]),
    // The example of the review: a name its parser rejects (5.10.0-..) beside valid ones; the runtime's sort says 0 for it, so the result depends on the listing.
    ...[['5.10.0-..', '5.9.0'], ['5.9.0', '5.10.0-..'], ['5.10.0-..', '5.9.0', '5.8.1'], ['5.8.1', '5.9.0', '5.10.0-..']].map((order) => ({ label: `the review example listed ${JSON.stringify(order)}`, names: order, complete: allComplete, order })),
    // The package of the loaded root: newer, older, equal with metadata, written with a v, not a string, falsy, and missing.
    ...[['99.0.0'], ['5.7.0'], ['5.8.0+meta'], ['v5.8.0'], [580], [{ a: 1 }], [''], [null], [0], ['  ']].map(([rootPackage]) => ({ label: `the loaded package says ${JSON.stringify(rootPackage)}`, names: NAMES, complete: allComplete, order: NAMES, rootPackage })),
    // The runtime scans the omc cache for a root that is spelled inside it, whichever registry key records the root.
    { label: 'a registry key of another marketplace records the root', names: ['5.9.0'], complete: allComplete, order: ['5.9.0'], registryKey: 'oh-my-claudecode@oh-my-claudecode', alternate: ['6.0.0'] },
    { label: 'the bare registry key records the root, another cache holds a newer version', names: ['5.9.0', '5.10.0-..'], complete: allComplete, order: ['5.10.0-..', '5.9.0'], registryKey: 'oh-my-claudecode', alternate: ['6.0.0'] },
];
function makeVersion(cache, name, version) {
    mkdirSync(path.join(cache, name), { recursive: true });
    writeFileSync(path.join(cache, name, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version }));
}
describe.skipIf(process.platform === 'win32')('omc-doctor: Step 4 names the version that the runtime compares with the marker', { timeout: 300_000 }, () => {
    test('the names of the cache directories and the order of the listing are judged as the runtime judges them', () => {
        expect(NAMES.length).toBeGreaterThanOrEqual(40);
        const differences = [];
        for (const scenario of scenarios) {
            const dir = mkdtempSync(path.join(tmpdir(), 'omc-doctor-parity-'));
            try {
                mkdirSync(path.join(dir, 'plugins'), { recursive: true });
                const cache = path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
                const root = path.join(cache, LOADED);
                makeVersion(cache, LOADED, 'rootPackage' in scenario ? scenario.rootPackage : LOADED);
                scenario.names.forEach((name, index) => makeVersion(cache, name, scenario.complete(name, index) ? name : name + '.x'));
                for (const name of scenario.alternate ?? [])
                    makeVersion(path.join(dir, 'plugins', 'cache', 'oh-my-claudecode', 'oh-my-claudecode'), name, name);
                writeRegistry(dir, { [scenario.registryKey ?? 'oh-my-claudecode@omc']: [{ scope: 'user', version: LOADED, installPath: root }] });
                writeFileSync(path.join(dir, 'CLAUDE.md'), `<!-- OMC:VERSION:${LOADED} -->\n`);
                const preload = path.join(dir, 'order.cjs');
                writeFileSync(preload, `const fs = require('fs'); const real = fs.readdirSync;\nfs.readdirSync = function (target, ...rest) {\n  const names = real.call(this, target, ...rest);\n  if (String(target) !== process.env.PARITY_DIR) return names;\n  const order = JSON.parse(process.env.PARITY_ORDER);\n  return [...order.filter((name) => names.includes(name)), ...names.filter((name) => !order.includes(name))];\n};\n`);
                const order = [LOADED, ...scenario.order];
                const run = runCommand(CLAUDE_MD_VERSION, dir, { env: { CLAUDE_PLUGIN_ROOT: root, PARITY_DIR: cache, PARITY_ORDER: JSON.stringify(order) }, preloads: [preload], timeout: 30_000 });
                expect(run.error).toBeUndefined();
                const printed = (run.stdout.match(/^Latest cached plugin version: (.*)$/m) ?? [])[1] ?? '(no line)';
                const expected = runtimeVersion(dir, root, order);
                const shown = expected === null || expected === undefined ? '(none)' : typeof expected === 'string' ? expected : JSON.stringify(expected);
                if (printed !== shown)
                    differences.push({ label: scenario.label, doctor: printed, runtime: shown });
            }
            finally {
                rmSync(dir, { recursive: true, force: true });
            }
        }
        expect(differences).toEqual([]);
    });
    const compareWithRuntime = (cases) => {
        const differences = [];
        for (const { label, build, none, doctor } of cases) {
            const dir = mkdtempSync(path.join(tmpdir(), 'omc-doctor-parity-'));
            try {
                mkdirSync(path.join(dir, 'plugins'), { recursive: true });
                const { root, registry, env } = build(dir);
                writeRegistry(dir, registry);
                writeFileSync(path.join(dir, 'CLAUDE.md'), '<!-- OMC:VERSION:5.8.0 -->\n');
                const run = runCommand(CLAUDE_MD_VERSION, dir, { env: { CLAUDE_PLUGIN_ROOT: root, ...env }, timeout: 30_000 });
                expect(run.error).toBeUndefined();
                const printed = (run.stdout.match(/^Latest cached plugin version: (.*)$/m) ?? [])[1] ?? '(no line)';
                const expected = runtimeVersion(dir, root, []);
                const shown = expected === null || expected === undefined ? '(none)' : typeof expected === 'string' ? expected : JSON.stringify(expected);
                // `none`: the runtime names no version and the doctor says it cannot name one; `doctor`: a known difference, the version the doctor names instead.
                if (printed !== (none ? '(unknown)' : doctor ?? shown) || (none && shown !== '(none)') || (doctor !== undefined && shown !== '(none)'))
                    differences.push({ label, doctor: printed, runtime: shown });
            }
            finally {
                rmSync(dir, { recursive: true, force: true });
            }
        }
        expect(differences).toEqual([]);
    };
    // The runtime joins the root and the file name as text (join folds a `..` after a link away), so a root spelled so names the manifest of that directory.
    test('the loaded root with a .. after a link is read as the runtime reads it', () => {
        compareWithRuntime([
            {
                label: 'a root with a .. after a link: the manifest of the text-folded directory',
                build: (dir) => {
                    const checkout = path.join(dir, 'checkout');
                    mkdirSync(path.join(dir, 'other', 'nested'), { recursive: true });
                    makeVersion(path.join(dir), 'checkout', '5.9.0');
                    makeVersion(path.join(dir), 'other', '5.8.0');
                    symlinkSync(path.join(dir, 'other', 'nested'), path.join(checkout, 'link'));
                    const root = `${checkout}/link/..`;
                    return { root, registry: { 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.9.0', installPath: root }] } };
                },
            },
        ]);
    });
    // Outside the omc cache the runtime reads the package of the loaded root whatever the registry says; a root that no entry holds is classified so too.
    test('a loaded root outside omc is read through its own package, with or without a matching registry entry', () => {
        compareWithRuntime([
            {
                label: 'a root outside omc whose registry entry moved on to a newer version',
                build: (dir) => {
                    const cache = path.join(dir, 'plugins', 'cache', 'oh-my-claudecode', 'oh-my-claudecode');
                    makeVersion(cache, '5.8.0', '5.8.0');
                    makeVersion(cache, '5.9.0', '5.9.0');
                    return { root: path.join(cache, '5.8.0'), registry: { 'oh-my-claudecode@oh-my-claudecode': [{ scope: 'user', version: '5.9.0', installPath: path.join(cache, '5.9.0') }] } };
                },
            },
            {
                label: 'a root in the omc cache, a newer version cached',
                build: (dir) => {
                    const cache = path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
                    makeVersion(cache, '5.8.0', '5.8.0');
                    makeVersion(cache, '5.9.0', '5.9.0');
                    return { root: path.join(cache, '5.8.0'), registry: { 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.8.0', installPath: path.join(cache, '5.8.0') }] } };
                },
            },
        ]);
    });
    // The class "doctor against hook" in one table: the root of the session by where it lies and what it holds, with a valid registration beside it.
    test('a loaded root outside every cache is read through its own package, and without a manifest it names no version, as the runtime', () => {
        const registered = (dir) => {
            const cache = path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
            makeVersion(cache, '5.9.0', '5.9.0');
            return { 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.9.0', installPath: path.join(cache, '5.9.0') }] };
        };
        compareWithRuntime([
            { label: 'a checkout outside every cache with its own package, a newer version registered and cached', build: (dir) => { makeVersion(dir, 'checkout', '5.8.0'); return { root: path.join(dir, 'checkout'), registry: registered(dir) }; } },
            { label: 'a checkout outside every cache that holds no package.json', none: true, build: (dir) => { mkdirSync(path.join(dir, 'checkout')); return { root: path.join(dir, 'checkout'), registry: registered(dir) }; } },
            { label: 'a root in the omc cache that holds no package.json', build: (dir) => { const registry = registered(dir); mkdirSync(path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.8.0')); return { root: path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.8.0'), registry }; } },
        ]);
    });
    // A root spelled inside the omc cache is managed whatever the registry holds: the runtime names the omc cache for it also where no entry holds the root
    // (the entry moved on to a cache of its own, another entry holds another install). With no entry of a supported ID at all the doctor keeps the reading of Step 1,
    // where a root variable alone is a plugin-dir checkout and names no cache.
    test('a loaded root in the omc cache that no entry holds, or whose directory is gone, is compared with the omc cache, as the runtime does', () => {
        const omc = (dir) => {
            const cache = path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
            makeVersion(cache, '5.8.0', '5.8.0');
            makeVersion(cache, '5.9.0', '5.9.0');
            return cache;
        };
        const own = (dir) => {
            const cache = path.join(dir, 'plugins', 'cache', 'oh-my-claudecode', 'oh-my-claudecode');
            makeVersion(cache, '6.0.0', '6.0.0');
            return cache;
        };
        compareWithRuntime([
            { label: 'the entry of the supported ID moved on to its own newer cache', build: (dir) => { const cache = omc(dir); const mine = own(dir); return { root: path.join(cache, '5.8.0'), registry: { 'oh-my-claudecode@oh-my-claudecode': [{ scope: 'user', version: '6.0.0', installPath: path.join(mine, '6.0.0') }] } }; } },
            { label: 'the entry of the omc marketplace holds another install of the omc cache', build: (dir) => { const cache = omc(dir); return { root: path.join(cache, '5.8.0'), registry: { 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.9.0', installPath: path.join(cache, '5.9.0') }] } }; } },
            { label: 'the entry holds this very install', build: (dir) => { const cache = omc(dir); return { root: path.join(cache, '5.8.0'), registry: { 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.8.0', installPath: path.join(cache, '5.8.0') }] } }; } },
            { label: 'the root names a version of the omc cache whose directory is gone, and another marketplace is registered with a newer cache', build: (dir) => { const cache = path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode'); makeVersion(cache, '5.9.0', '5.9.0'); const mine = own(dir); return { root: path.join(cache, '5.8.0'), registry: { 'oh-my-claudecode@oh-my-claudecode': [{ scope: 'user', version: '6.0.0', installPath: path.join(mine, '6.0.0') }] } }; } },
        ]);
    });
    // The differences that stay, each with the version the doctor names instead of the runtime's none: it has no session root to read (none set, one that
    // does not exist, two that differ), so it names the newest cached version of the registered marketplace, or none where it cannot tell which one.
    test('the doctor names the registered cache where the session has no readable root, which the runtime does not compare at all', () => {
        const registered = (dir) => {
            const cache = path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
            makeVersion(cache, '5.9.0', '5.9.0');
            return { 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.9.0', installPath: path.join(cache, '5.9.0') }] };
        };
        compareWithRuntime([
            { label: 'no root', doctor: '5.9.0', build: (dir) => ({ root: '', registry: registered(dir) }) },
            { label: 'a root that does not exist', doctor: '5.9.0', build: (dir) => ({ root: path.join(dir, 'nowhere'), registry: registered(dir) }) },
        ]);
    });
    // The marker of the CLAUDE sources as the doctor prints it against the marker SessionStart compares. A variant spelling (one the runtime cannot read) is shown by the
    // doctor only where the runtime finds no exact marker anywhere in the candidates; an exact marker in any candidate decides for both, in the runtime's order.
    test('the marker of the CLAUDE sources is the one the runtime compares, a variant spelling counts only where no candidate holds an exact marker', () => {
        const VARIANT = '<!-- omc:version:5.7.0 -->';
        const exact = (version) => `<!-- OMC:VERSION:${version} -->`;
        // runtime: what getClaudeMdVersion() returns; doctor: the version the doctor prints (a variant is its diagnostic reading where the runtime has none).
        const cases = [
            { label: 'a variant in CLAUDE.md that references a companion with the exact marker', files: { 'CLAUDE.md': `${VARIANT}\nsee CLAUDE-omc.md\n`, 'CLAUDE-omc.md': exact('5.8.0') }, runtime: '5.8.0', doctor: '5.8.0' },
            { label: 'a variant in CLAUDE.md, the exact marker in a companion that is not referenced', files: { 'CLAUDE.md': VARIANT, 'CLAUDE-omc.md': exact('5.8.0') }, runtime: '5.8.0', doctor: '5.8.0' },
            { label: 'a variant in the first companion, the exact marker in the next one', files: { 'CLAUDE.md': 'nothing\n', 'CLAUDE-a.md': VARIANT, 'CLAUDE-b.md': exact('5.8.0') }, runtime: '5.8.0', doctor: '5.8.0' },
            { label: 'two exact markers in two files: the first file decides', files: { 'CLAUDE.md': `${exact('5.7.0')}\nsee CLAUDE-omc.md\n`, 'CLAUDE-omc.md': exact('5.8.0') }, runtime: '5.7.0', doctor: '5.7.0' },
            { label: 'two exact markers in two companions: the first in name order decides', files: { 'CLAUDE.md': 'nothing\n', 'CLAUDE-a.md': exact('5.7.0'), 'CLAUDE-b.md': exact('5.8.0') }, runtime: '5.7.0', doctor: '5.7.0' },
            { label: 'a variant before the exact marker in one file', files: { 'CLAUDE.md': `${VARIANT}\n${exact('5.8.0')}\n` }, runtime: '5.8.0', doctor: '5.8.0' },
            // Every reference of CLAUDE.md to a companion is read in order, a name ends at white space or a closing parenthesis (never at a line break inside it), and the first marker decides.
            { label: 'two references: the first to a companion with no marker, the second to the one with the exact marker', files: { 'CLAUDE.md': 'see CLAUDE-notes.md and CLAUDE-omc.md\n', 'CLAUDE-notes.md': 'nothing\n', 'CLAUDE-omc.md': exact('5.8.0') }, runtime: '5.8.0', doctor: '5.8.0' },
            { label: 'two references on lines next to each other are two names: the first is not there, the second holds the marker', files: { 'CLAUDE.md': '@CLAUDE-notes.md\n@CLAUDE-omc.md\n', 'CLAUDE-omc.md': exact('5.8.0') }, runtime: '5.8.0', doctor: '5.8.0' },
            { label: 'two references, both with an exact marker: the first reference decides', files: { 'CLAUDE.md': 'see CLAUDE-b.md and CLAUDE-a.md\n', 'CLAUDE-a.md': exact('5.7.0'), 'CLAUDE-b.md': exact('5.8.0') }, runtime: '5.8.0', doctor: '5.8.0' },
            // A name ends at white space, a closing parenthesis or the end of the text: a longer name that only starts like a companion is no reference to it.
            { label: 'a name that goes on after .md is no reference: the companion that is not referenced is not read, the default one is', files: { 'CLAUDE.md': '@CLAUDE-old.md.bak\n', 'CLAUDE-old.md': exact('5.7.0'), 'CLAUDE-omc.md': exact('5.8.0') }, runtime: '5.8.0', doctor: '5.8.0' },
            { label: 'a name followed by a closing parenthesis is a reference', files: { 'CLAUDE.md': 'see (CLAUDE-old.md)\n', 'CLAUDE-old.md': exact('5.7.0'), 'CLAUDE-omc.md': exact('5.8.0') }, runtime: '5.7.0', doctor: '5.7.0' },
            { label: 'a name at the end of the text is a reference', files: { 'CLAUDE.md': '@CLAUDE-old.md', 'CLAUDE-old.md': exact('5.7.0'), 'CLAUDE-omc.md': exact('5.8.0') }, runtime: '5.7.0', doctor: '5.7.0' },
            { label: 'a reference to a companion that is not there: the other companions are not scanned', files: { 'CLAUDE.md': 'see CLAUDE-gone.md\n', 'CLAUDE-omc.md': exact('5.8.0') }, runtime: 'unknown', doctor: '(missing marker)' },
            { label: 'a variant in CLAUDE.md and no companion: the runtime has no marker, the doctor shows the variant it cannot read as drift', files: { 'CLAUDE.md': VARIANT }, runtime: 'unknown', doctor: '5.7.0' },
            { label: 'a variant in the only companion: the runtime has no marker, the doctor shows the variant', files: { 'CLAUDE.md': 'nothing\n', 'CLAUDE-omc.md': VARIANT }, runtime: 'unknown', doctor: '5.7.0' },
        ];
        const differences = [];
        for (const { label, files, runtime, doctor } of cases) {
            const dir = mkdtempSync(path.join(tmpdir(), 'omc-doctor-parity-'));
            try {
                for (const [name, text] of Object.entries(files))
                    writeFileSync(path.join(dir, name), text);
                const run = runCommand(CLAUDE_MD_VERSION, dir, { timeout: 30_000 });
                expect(run.error).toBeUndefined();
                const printed = (run.stdout.match(/^CLAUDE\.md OMC version: (.*)$/m) ?? [])[1] ?? '(no line)';
                const seen = markerOf(dir);
                if (seen !== runtime || printed !== doctor)
                    differences.push({ label, runtime: seen, doctor: printed });
            }
            finally {
                rmSync(dir, { recursive: true, force: true });
            }
        }
        expect(differences).toEqual([]);
    });
});
//# sourceMappingURL=omc-doctor-runtime-parity.test.js.map