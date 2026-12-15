import { readFileSync } from 'node:fs';

// Retain raw spelling: quoted and escaped words cannot become control tokens.
function* words(text) {
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === '`' || (c === "'" && i === start)) quote = c;
    else if (/\s/.test(c)) {
      if (start < i) yield text.slice(start, i);
      start = i + 1;
    }
  }
  if (quote) throw new Error('Unclosed quotation');
  if (start < text.length) yield text.slice(start);
}

function select({ invocation, intent = 'help', owner }) {
  if (typeof invocation !== 'string' || !/^\/oh-my-claudecode:map(?:\s|$)/.test(invocation)) {
    throw new Error('Expected /oh-my-claudecode:map');
  }
  const args = invocation.slice('/oh-my-claudecode:map'.length).trim();
  const tokens = words(args);
  let id;
  for (const token of tokens) {
    if (token === '--') break;
    if (token !== '--playbook') continue;
    if (id) throw new Error('Repeated --playbook');
    id = tokens.next().value;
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
  const manual = /^disable-model-invocation:\s*true\s*$/m.test(skill.split('---')[1]);
  const dispatch = intent === 'work' && !manual ? { skill: `oh-my-claudecode:${recipe.owner}`, args } : null;
  return { id, owner: recipe.owner, resource: recipe.resource, dispatch };
}

try {
  console.log(JSON.stringify(select(JSON.parse(readFileSync(0, 'utf8')))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
