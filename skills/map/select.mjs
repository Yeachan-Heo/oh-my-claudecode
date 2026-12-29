import { existsSync, readFileSync } from 'node:fs';

// The standalone installer marks every skill it copies; plugin copies have no marker.
const STANDALONE_MARKER = '.omc-managed';
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function countRun(text, index, character) {
  let end = index;
  while (text[end] === character) end += 1;
  return end - index;
}

// Mirror the built-in parser: quoted, escaped and backticked spans stay literal.
// Word-internal apostrophes are prose; other single quotes (including example='...') open a span.
function maskInvocationScope(args) {
  let result = '';
  let index = 0;
  while (index < args.length) {
    const start = index;
    const quote = args[index];
    if (quote === "'" && /\w/.test(args[index - 1] ?? '') && /\w/.test(args[index + 1] ?? '')) {
      result += args[index++];
      continue;
    }
    if (quote === '\\') {
      const backslashes = countRun(args, index, '\\');
      index += backslashes;
      if (index < args.length && backslashes % 2 === 1) {
        index += args[index] === '`' ? countRun(args, index, '`') : 1;
      }
    } else if (quote === '"' || quote === "'" || quote === '`') {
      const delimiterLength = quote === '`' ? countRun(args, index, '`') : 1;
      index += delimiterLength;
      let closed = false;
      while (index < args.length) {
        if (args[index] === '\\' && quote !== "'") {
          const backslashes = countRun(args, index, '\\');
          index += backslashes;
          if (index < args.length && backslashes % 2 === 1) {
            if (quote === '`' && args[index] === '`') index += countRun(args, index, '`');
            else index += 1;
          }
        } else if (args[index] === quote) {
          const runLength = quote === '`' ? countRun(args, index, '`') : 1;
          if (runLength === delimiterLength) {
            index += runLength;
            closed = true;
            break;
          }
          index += runLength;
        } else {
          index += 1;
        }
      }
      if (!closed) index = args.length;
    } else {
      result += args[index++];
      continue;
    }
    result += 'x'.repeat(index - start);
  }
  return result;
}

function playbookId(args) {
  const masked = maskInvocationScope(args);
  const end = /(?:^|\s)--(?=\s|$)/.exec(masked)?.index ?? args.length;
  const flags = [...masked.slice(0, end).matchAll(/(?:^|\s)--playbook(?==|\s|$)/g)];
  if (flags.length === 0) return null;
  const flag = flags[0];
  let offset = flag.index + flag[0].length;
  if (args[offset] === '=') offset += 1;
  else while (/\s/.test(args[offset] ?? '') && offset < end) offset += 1;
  const value = /^(?:"([^"]*)"|'([^']*)'|([^\s]+))(?=\s|$)/.exec(args.slice(offset, end));
  const id = value?.[1] ?? value?.[2] ?? value?.[3];
  if (!id || id.startsWith('--')) throw new Error('Missing playbook ID');
  if (flags.length > 1) throw new Error('Repeated --playbook');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(args)) {
    throw new Error('Control characters are not valid playbook arguments');
  }
  if (!SLUG.test(id)) throw new Error('Invalid playbook ID');
  return id;
}

// Accept the same scalar forms as skill discovery: a BOM, uniform indentation, quotes and trailing comments.
function readFrontmatter(source) {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1] ?? '';
  const lines = block.split(/\r?\n/);
  const indent = /^[ \t]*/.exec(lines.find(line => /^[ \t]*[^\s#]/.test(line)) ?? '')[0];
  return key => {
    const prefix = `${indent}${key}:`;
    const value = lines.find(line => line.startsWith(prefix))?.slice(prefix.length);
    const scalar = /^\s+(?:"([^"]*)"|'([^']*)'|([^\s"'#]\S*))\s*(?:\s#.*)?$/.exec(value ?? '');
    return (scalar?.[1] ?? scalar?.[2] ?? scalar?.[3])?.trim();
  };
}

function select({ invocation, intent = 'help', owner }) {
  const command = '/oh-my-claudecode:map';
  if (typeof invocation !== 'string' || !/^\/oh-my-claudecode:map(?:\s|$)/.test(invocation)) {
    throw new Error('Expected /oh-my-claudecode:map');
  }
  const args = invocation.slice(command.length).replace(/^\s/, '');
  const id = playbookId(args);
  if (!id) return null;
  const { recipes } = JSON.parse(readFileSync(new URL('./playbooks/index.json', import.meta.url), 'utf8'));
  if (!Object.hasOwn(recipes, id)) throw new Error('Unknown playbook');
  const recipe = recipes[id];
  if (owner !== undefined && owner !== recipe.owner) throw new Error('Incompatible owner');
  const resource = readFileSync(new URL(`./playbooks/${id}.md`, import.meta.url), 'utf8');
  if (recipe.resource !== `skills/map/playbooks/${id}.md` ||
      !resource.includes(`Native owner: [${recipe.owner}](../../${recipe.owner}/SKILL.md)`)) {
    throw new Error('Catalog and recipe disagree');
  }
  const standalone = existsSync(new URL(STANDALONE_MARKER, import.meta.url));
  // A standalone directory can be renamed (plan -> omc-plan). Skip unmarked ones: they are the user's own skills.
  const directory = standalone
    ? [`omc-${recipe.owner}`, recipe.owner].find(name =>
      existsSync(new URL(`../${name}/${STANDALONE_MARKER}`, import.meta.url)))
    : recipe.owner;
  if (!directory) throw new Error('Missing native owner skill');
  const skill = readFileSync(new URL(`../${directory}/SKILL.md`, import.meta.url), 'utf8');
  const frontmatter = readFrontmatter(skill);
  const skillName = frontmatter('name');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(skillName ?? '')) throw new Error('Missing registered skill name');
  const manual = frontmatter('disable-model-invocation')?.toLowerCase() === 'true';
  const onDemand = frontmatter('omc-on-demand')?.toLowerCase() === 'true';
  let dispatch = null;
  if (intent === 'work') {
    if (!manual) dispatch = { skill: standalone ? skillName : `oh-my-claudecode:${skillName}`, args };
    else if (onDemand) {
      const routerDir = standalone
        ? ['omc-skill-router', 'skill-router'].find(name =>
          existsSync(new URL(`../${name}/${STANDALONE_MARKER}`, import.meta.url)))
        : 'skill-router';
      if (!routerDir) throw new Error('Missing on-demand skill router');
      const router = readFrontmatter(readFileSync(new URL(`../${routerDir}/SKILL.md`, import.meta.url), 'utf8'));
      if (router('disable-model-invocation')?.toLowerCase() === 'true') throw new Error('On-demand skill router is manual-only');
      dispatch = {
        skill: standalone ? 'skill-router' : 'oh-my-claudecode:skill-router',
        args: `--load ${skillName} -- ${args}`,
      };
    }
  }
  return { id, owner: recipe.owner, resource: recipe.resource, dispatch };
}

try {
  console.log(JSON.stringify(select(JSON.parse(readFileSync(0, 'utf8')))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
