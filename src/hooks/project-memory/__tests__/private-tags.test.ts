/**
 * Private tags: stripPrivate / hasPrivate (scripts/lib/private-tags.mjs) and the
 * OMC_PRIVATE_TAGS=1 switch in project memory learning.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { learnFromToolOutput } from '../learner.js';
import { saveProjectMemory, loadProjectMemory } from '../storage.js';
import { ProjectMemory } from '../types.js';
import { SCHEMA_VERSION } from '../constants.js';
import { hasPrivate, stripPrivate } from '../../../../scripts/lib/private-tags.mjs';

const createBaseMemory = (projectRoot: string): ProjectMemory => ({
  version: SCHEMA_VERSION,
  lastScanned: Date.now(),
  projectRoot,
  techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
  build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
  conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
  structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
  customNotes: [],
  directoryMap: {},
  hotPaths: [],
  userDirectives: [],
});

describe('stripPrivate', () => {
  it.each([
    ['a <private>x\ny</private> b', 'a  b'],
    ['<private>1<private>2</private>3</private>z', 'z'],
    ['a <private>sekret', 'a '],
    ['a </private> b', 'a </private> b'],
    ['A <PRIVATE>x</Private> b', 'A  b'],
    ['no tags here', 'no tags here'],
  ])('strips %j to %j', (input, expected) => {
    expect(stripPrivate(input)).toBe(expected);
  });

  it('returns input that is not text unchanged', () => {
    const value = { a: 1 };
    expect(stripPrivate(value)).toBe(value);
    expect(stripPrivate(42)).toBe(42);
    expect(stripPrivate(undefined)).toBeUndefined();
  });
});

describe('hasPrivate', () => {
  it('finds an open tag in text and in serialized objects', () => {
    expect(hasPrivate('x <private>y</private>')).toBe(true);
    expect(hasPrivate({ file_path: '/p/<private>x</private>.ts' })).toBe(true);
    expect(hasPrivate({ file_path: '/p/x.ts' })).toBe(false);
    expect(hasPrivate(undefined)).toBe(false);
  });

  it('treats a value that cannot be serialized as private', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(hasPrivate(circular)).toBe(true);
  });
});

describe('OMC_PRIVATE_TAGS in project memory learning', () => {
  let tempDir: string;
  let previousSwitch: string | undefined;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'private-tags-test-'));
    previousSwitch = process.env.OMC_PRIVATE_TAGS;
  });

  afterEach(async () => {
    if (previousSwitch === undefined) {
      delete process.env.OMC_PRIVATE_TAGS;
    } else {
      process.env.OMC_PRIVATE_TAGS = previousSwitch;
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('removes a private block from Bash output before environment hints are read', async () => {
    process.env.OMC_PRIVATE_TAGS = '1';
    await saveProjectMemory(tempDir, createBaseMemory(tempDir));

    await learnFromToolOutput('Bash', {}, '<private>Python 3.99.1</private>', tempDir);

    const memory = await loadProjectMemory(tempDir);
    expect(memory?.customNotes.some((note) => note.content.includes('Python 3.99.1'))).toBe(false);
  });

  it('omits the environment hint from a Bash output with a private block, with or without the switch', async () => {
    delete process.env.OMC_PRIVATE_TAGS;
    await saveProjectMemory(tempDir, createBaseMemory(tempDir));

    await learnFromToolOutput('Bash', {}, '<private>Python 3.99.1</private>', tempDir);

    const memory = await loadProjectMemory(tempDir);
    expect(memory?.customNotes).toEqual([]);
  });

  it('omits the environment hint from a Bash result object whose stdout holds a private block', async () => {
    delete process.env.OMC_PRIVATE_TAGS;
    await saveProjectMemory(tempDir, createBaseMemory(tempDir));

    await learnFromToolOutput('Bash', {}, { stdout: '<private>Python 3.99.1</private>', stderr: '' }, tempDir);

    const memory = await loadProjectMemory(tempDir);
    expect(memory?.customNotes).toEqual([]);
  });

  it('does not record a path whose tool input holds a private tag', async () => {
    process.env.OMC_PRIVATE_TAGS = '1';
    await saveProjectMemory(tempDir, createBaseMemory(tempDir));

    await learnFromToolOutput('Read', { file_path: 'src/<private>x</private>.ts' }, '', tempDir);

    const memory = await loadProjectMemory(tempDir);
    expect(memory?.hotPaths).toEqual([]);
  });

  it('records the same path without the switch', async () => {
    delete process.env.OMC_PRIVATE_TAGS;
    await saveProjectMemory(tempDir, createBaseMemory(tempDir));

    await learnFromToolOutput('Read', { file_path: 'src/<private>x</private>.ts' }, '', tempDir);

    const memory = await loadProjectMemory(tempDir);
    expect(memory?.hotPaths).toHaveLength(1);
  });

  it('drops a private block from a user message before directives are detected', async () => {
    process.env.OMC_PRIVATE_TAGS = '1';
    await saveProjectMemory(tempDir, createBaseMemory(tempDir));

    await learnFromToolOutput('Read', { file_path: 'src/a.ts' }, '', tempDir, 'always use <private>secret-vault-token</private>');

    const memory = await loadProjectMemory(tempDir);
    expect(JSON.stringify(memory?.userDirectives ?? [])).not.toContain('secret-vault-token');
  });
});
