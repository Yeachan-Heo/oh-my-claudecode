import { describe, test, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ageVersions, backupDir, codeOf, commands, digitVersions, makeCache, movedAside, PLUGIN_ID, runCommand, scriptSection, scriptText, writeRegistry } from './helpers/omc-doctor-cache-fixture.js';
import { step1 } from './helpers/omc-doctor-step1.js';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { publishCacheOccupancy } from '../../scripts/lib/cache-occupancy.mjs';
import { ownHost } from './helpers/omc-doctor-occupancy-fixture.js';
// A path that goes through a link and then `..` names the parent of the link's target: the file system reads the
// components of a path in order. The commands resolve such a path the same way (one `linkChain` function in the script,
// used by Step 1 and by both cache commands) instead of folding `..` as text first. On win32, Windows folds `..` before it
// follows a junction, so the results below differ there and the cases that need a link followed by `..` run on POSIX only.
const POSIX = process.platform !== 'win32';
describe('omc-doctor: one path resolver in Step 1 and in both cache commands', () => {
    test('the resolver is defined once, and Step 1 and the cache commands read every path from the registry, the records and the root variables through it', () => {
        const resolver = scriptSection('path resolver');
        expect(resolver).toContain('const resolveFrom = ');
        expect(resolver).toContain('const linkChain = ');
        expect(scriptText.split('const linkChain = ')).toHaveLength(2);
        expect(scriptText.split('const resolveFrom = ')).toHaveLength(2);
        // Step 1 (realPath) and the protection of the cache commands (chainOf) both go through linkChain.
        expect(scriptSection('Step 1: helpers')).toContain('linkChain(target)');
        expect(scriptSection('protection')).toContain('linkChain(target)');
    });
    test('no command folds `..` as text before it follows a link or resolves a path with the JavaScript realpath', () => {
        const code = codeOf();
        expect(code).not.toContain('realpathSync');
        expect(code).not.toMatch(/path\.resolve\(start\)/);
    });
});
describe.skipIf(!POSIX)('omc-doctor: a protecting path that has `..` after a link is read as the file system reads it', { timeout: 120_000 }, () => {
    // `protects` says whether the path ends in the cache version 5.9.0 or goes through it; `folded` says whether the same text
    // folded as text lands in it (the runtime folds an occupancy record that way, so every carrier is read by both readings).
    const layouts = [
        {
            label: 'a link to a directory inside the version, then ..',
            protects: true,
            build: (c) => {
                symlinkSync(path.join(c.cache, '5.9.0', 'nested'), c.at('shortcut'));
                return `${c.at('shortcut')}${path.sep}..`;
            },
        },
        {
            label: 'a relative link, then ..',
            protects: true,
            build: (c) => {
                symlinkSync(path.join('plugins', 'cache', 'omc', 'oh-my-claudecode', '5.9.0', 'nested'), c.at('shortcut'));
                return `${c.at('shortcut')}${path.sep}..`;
            },
        },
        {
            label: 'two .. in a row after a link',
            protects: true,
            build: (c) => {
                mkdirSync(path.join(c.cache, '5.9.0', 'nested', 'deeper'), { recursive: true });
                symlinkSync(path.join(c.cache, '5.9.0', 'nested', 'deeper'), c.at('shortcut'));
                return `${c.at('shortcut')}${path.sep}..${path.sep}..`;
            },
        },
        {
            label: 'a .. in the target of a link that follows another link',
            protects: true,
            build: (c) => {
                symlinkSync(path.join(c.cache, '5.9.0', 'nested'), c.at('hop'));
                symlinkSync(`hop${path.sep}..`, c.at('shortcut'));
                return c.at('shortcut');
            },
        },
        {
            label: 'a trailing separator after the ..',
            protects: true,
            build: (c) => {
                symlinkSync(path.join(c.cache, '5.9.0', 'nested'), c.at('shortcut'));
                return `${c.at('shortcut')}${path.sep}..${path.sep}`;
            },
        },
        {
            label: 'a link inside the version to a directory outside the cache, then ..',
            protects: true,
            build: (c) => {
                mkdirSync(c.at(path.join('outside', 'a', 'b')), { recursive: true });
                symlinkSync(c.at(path.join('outside', 'a', 'b')), path.join(c.cache, '5.9.0', 'ext'));
                // Read by the file system this is <dir>/outside/a, no part of the cache; read as text it is <cache>/5.9.0.
                return `${path.join(c.cache, '5.9.0', 'ext')}${path.sep}..`;
            },
        },
        {
            label: 'a link in the cache to a directory outside it, then .. and the version name',
            protects: false,
            folded: true,
            build: (c) => {
                mkdirSync(c.at(path.join('outside', 'a', 'b')), { recursive: true });
                symlinkSync(c.at(path.join('outside', 'a', 'b')), path.join(c.cache, 'ext'));
                // Read as text this is <cache>/5.9.0; read by the file system it is <dir>/outside/a/5.9.0, which does not exist.
                return `${path.join(c.cache, 'ext')}${path.sep}..${path.sep}5.9.0`;
            },
        },
        {
            label: 'a link to a directory outside the cache, then ..',
            protects: false,
            build: (c) => {
                mkdirSync(c.at(path.join('outside', 'a', 'b')), { recursive: true });
                symlinkSync(c.at(path.join('outside', 'a', 'b')), c.at('shortcut'));
                return `${c.at('shortcut')}${path.sep}..`;
            },
        },
    ];
    // Where the path comes from: another entry of the registry, one of the two root variables, or a record of a running session.
    const carriers = ['installPath of a registry entry', 'OMC_PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT', 'occupancy record'];
    let identity = '';
    function ownIdentity() {
        if (identity)
            return identity;
        const probe = mkdtempSync(path.join(tmpdir(), 'omc-doctor-skill-'));
        try {
            expect(publishCacheOccupancy(probe, probe, process.pid)).toBe(true);
            const directory = path.join(probe, '.omc', 'cache-occupancy');
            identity = JSON.parse(readFileSync(path.join(directory, readdirSync(directory)[0]), 'utf8')).processStartIdentity;
            return identity;
        }
        finally {
            rmSync(probe, { recursive: true, force: true });
        }
    }
    // The publisher folds a plugin root as text before it stores it, so a record that still has `..` is written by hand.
    function writeRecord(dir, root) {
        const record = { version: 1, pid: process.pid, processStartIdentity: ownIdentity(), pluginRoot: root, host: ownHost(), updatedAt: new Date().toISOString() };
        const directory = path.join(dir, '.omc', 'cache-occupancy');
        mkdirSync(directory, { recursive: true });
        writeFileSync(path.join(directory, `${createHash('sha256').update(JSON.stringify(record)).digest('hex')}.json`), JSON.stringify(record));
    }
    function setup(layout) {
        const made = makeCache(['5.7.0', '5.8.1', '5.9.0']);
        mkdirSync(path.join(made.cache, '5.9.0', 'nested'), { recursive: true });
        const ctx = { ...made, at: (name) => path.join(made.dir, name) };
        const target = layout.build(ctx);
        ageVersions(made.cache);
        return { ...made, target };
    }
    for (const command of ['the outdated plugin command', 'the stale cache command']) {
        const which = command === 'the outdated plugin command' ? 0 : 1;
        describe(command, () => {
            for (const layout of layouts) {
                for (const carrier of carriers) {
                    test(`${layout.label}, from ${carrier}`, () => {
                        const { dir, cache, target } = setup(layout);
                        try {
                            const pinned = { scope: 'user', version: '5.8.1', installPath: path.join(cache, '5.8.1') };
                            const env = {};
                            writeRegistry(dir, { [PLUGIN_ID]: carrier === 'installPath of a registry entry' ? [pinned, { scope: 'project', installPath: target }] : [pinned] });
                            if (carrier === 'OMC_PLUGIN_ROOT' || carrier === 'CLAUDE_PLUGIN_ROOT')
                                env[carrier] = target;
                            if (carrier === 'occupancy record')
                                writeRecord(dir, target);
                            const result = runCommand(commands[which], dir, { env, timeout: 20_000 });
                            expect(result.error).toBeUndefined();
                            expect(result.status).toBe(0);
                            // 5.8.1 is pinned and stays; 5.7.0 is free and moves; 5.9.0 stays only when the path protects it.
                            const keeps = layout.protects || layout.folded === true;
                            expect({ left: digitVersions(cache), moved: movedAside(dir) }).toEqual(keeps ? { left: '5.8.1,5.9.0', moved: 1 } : { left: '5.8.1', moved: 2 });
                            if (layout.protects && carrier === 'installPath of a registry entry')
                                expect(existsSync(target)).toBe(true);
                            if (!keeps)
                                expect(readdirSync(backupDir(dir)).map((n) => n.slice(0, 5)).sort()).toEqual(['5.7.0', '5.9.0']);
                        }
                        finally {
                            rmSync(dir, { recursive: true, force: true });
                        }
                    });
                }
            }
        });
    }
    describe('Step 1', () => {
        const cacheOf = (dir) => path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode');
        const link = (dir, version) => {
            mkdirSync(path.join(cacheOf(dir), version, 'nested'), { recursive: true });
            writeFileSync(path.join(cacheOf(dir), version, 'package.json'), JSON.stringify({ version }));
            symlinkSync(path.join(cacheOf(dir), version, 'nested'), path.join(dir, 'shortcut'));
            return `${path.join(dir, 'shortcut')}${path.sep}..`;
        };
        // The config directory carries a package.json of another version: reading it would be reading the text-folded path.
        const decoy = (dir) => writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.0.1' }));
        const registry = (dir) => ({ 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.8.1', installPath: path.join(cacheOf(dir), '5.8.1') }, { scope: 'user', version: '5.9.0', installPath: path.join(cacheOf(dir), '5.9.0') }] });
        test('a plugin-dir root with .. after a link reports the checkout the file system names', () => {
            for (const variable of ['OMC_PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT']) {
                const out = step1({
                    cache: { omc: ['5.8.1', '5.9.0'] },
                    plugins: variable === 'OMC_PLUGIN_ROOT' ? registry : {},
                    setup: (dir) => decoy(dir),
                    env: (dir) => ({ [variable]: link(dir, '5.9.0') }),
                });
                expect({ variable, channel: out.Channel, installed: out.Installed }).toEqual(variable === 'OMC_PLUGIN_ROOT' ? { variable, channel: 'marketplace omc', installed: '5.9.0' } : { variable, channel: 'plugin-dir', installed: '5.9.0' });
            }
        });
        test('the entry whose install is the root named with .. after a link is the active entry', () => {
            for (const variable of ['OMC_PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT']) {
                const out = step1({
                    cache: { omc: ['5.8.1', '5.9.0'] },
                    plugins: registry,
                    clone: { omc: '5.9.0' },
                    env: (dir) => ({ [variable]: link(dir, '5.8.1') }),
                });
                // The root is the 5.8.1 checkout, so Installed is that entry and not the highest.
                expect({ variable, installed: out.Installed }).toEqual({ variable, installed: '5.8.1' });
            }
        });
        test('a root that is the folder holding the link is not the install the link leads to', () => {
            // `<dir>/shortcut/..` is 5.9.0 for the file system and `<dir>` for the text, so an entry that names `<dir>` is another install.
            const out = step1({
                cache: { omc: ['5.9.0'] },
                plugins: (dir) => ({ 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.8.1', installPath: dir }] }),
                setup: (dir) => decoy(dir),
                env: (dir) => ({ OMC_PLUGIN_ROOT: link(dir, '5.9.0') }),
            });
            expect(out).toMatchObject({ Channel: 'plugin-dir', Installed: '5.9.0' });
        });
        test('an entry with .. in its installPath reads the package.json of the directory the file system names', () => {
            const out = step1({
                cache: { omc: ['5.8.1', '5.9.0'] },
                plugins: (dir) => ({ 'oh-my-claudecode@omc': [{ scope: 'user', version: '5.8.1', installPath: path.join(cacheOf(dir), '5.8.1') }, { scope: 'project', installPath: `${path.join(dir, 'shortcut')}${path.sep}..` }] }),
                setup: (dir) => {
                    decoy(dir);
                    link(dir, '5.9.0');
                },
                env: (dir) => ({ OMC_PLUGIN_ROOT: path.join(cacheOf(dir), '5.9.0') }),
            });
            expect(out.Installed).toBe('5.9.0');
        });
        test('a root inside the cache named with .. after a link cannot be told from the pinned install when the registry is unreadable', () => {
            const out = step1({
                cache: { omc: ['5.9.0'] },
                raw: 'not json',
                setup: (dir) => decoy(dir),
                env: (dir) => ({ OMC_PLUGIN_ROOT: link(dir, '5.9.0') }),
            });
            expect(out.Channel).toMatch(/^unknown/);
        });
    });
});
//# sourceMappingURL=omc-doctor-cache-dotdot-links.test.js.map