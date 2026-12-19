import { readFileSync } from 'node:fs';

// Retain raw spelling: quoted and escaped words cannot become control tokens.
function* words(text) {
  let quote = '';
  let backticks = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (backticks) {
      if (c === '`') {
        let end = i + 1;
        while (text[end] === '`') end++;
        if (end - i === backticks) backticks = 0;
        i = end - 1;
      }
    } else if (c === '\\' && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || (c === "'" && i === start)) quote = c;
    else if (c === '`') {
      let end = i + 1;
      while (text[end] === '`') end++;
      backticks = end - i;
      i = end - 1;
    } else if (/\s/.test(c)) {
      if (start < i) yield text.slice(start, i);
      start = i + 1;
    }
  }
  if (quote || backticks) throw new Error('Unclosed quotation');
  if (start < text.length) yield text.slice(start);
}

function select({ invocation, intent = 'help', owner }) {
  const command = '/oh-my-claudecode:map';
  if (typeof invocation !== 'string' || !/^\/oh-my-claudecode:map(?:\s|$)/.test(invocation)) {
    throw new Error('Expected /oh-my-claudecode:map');
  }
  const args = invocation.slice(command.length).replace(/^\s/, '');
  const tokens = words(args);
  let id;
  let selected = false;
  for (const token of tokens) {
    if (token === '--') break;
    if (token !== '--playbook' && !token.startsWith('--playbook=')) continue;
    if (selected) throw new Error('Repeated --playbook');
    selected = true;
    id = token === '--playbook' ? tokens.next().value : token.slice('--playbook='.length);
    if (!id || id.startsWith('--')) throw new Error('Missing playbook ID');
  }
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
  const skill = readFileSync(new URL(`../${recipe.owner}/SKILL.md`, import.meta.url), 'utf8');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skill)?.[1] ?? '';
  const skillName = /^name:\s*([a-z0-9][a-z0-9-]*)\s*$/m.exec(frontmatter)?.[1];
  if (!skillName) throw new Error('Missing registered skill name');
  const manual = /^disable-model-invocation:\s*true\s*$/m.test(frontmatter);
  const dispatch = intent === 'work' && !manual ? { skill: `oh-my-claudecode:${skillName}`, args } : null;
  return { id, owner: recipe.owner, resource: recipe.resource, dispatch };
}

try {
  console.log(JSON.stringify(select(JSON.parse(readFileSync(0, 'utf8')))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
