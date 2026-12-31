// `git status` writes a path with a space unquoted in the long format. A path with a space, in its name or in its directory,
// must stay whole on a line of its own; the paths without a space still group by directory.
import { describe, expect, it } from 'vitest';
import { filterFor } from '../../scripts/lib/command-filters/index.mjs';

const STATUS = [
  'On branch main',
  'Changes not staged for commit:',
  '  (use "git add <file>..." to update what will be committed)',
  '\tmodified:   docs dir/with space.ts',
  '\tmodified:   docs dir/plain.ts',
  '\tmodified:   src/a.ts',
  '\tmodified:   src/b.ts',
  '',
].join('\n');

describe('git status keeps a path with a space on its own line', () => {
  it('leaves a path with a space whole and groups the paths without one by directory', () => {
    const lines = filterFor('git status').apply(STATUS).split('\n');

    expect(lines).toContain('docs dir/with space.ts');
    expect(lines).toContain('docs dir/plain.ts');
    expect(lines).toContain('src/: a.ts b.ts');
  });

  it('does not join the name with a space into a directory group', () => {
    expect(filterFor('git status').apply(STATUS)).not.toContain('docs dir/: with space.ts');
  });
});
