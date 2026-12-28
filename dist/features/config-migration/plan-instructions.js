import { existsSync, lstatSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { getCodexConfigPath } from '../../installer/mcp-registry.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { fileItem } from './plan-files.js';
const AGENTS_IMPORT = '@AGENTS.md';
const AGENTS_IMPORT_LINE = /^@AGENTS\.md\s*$/m;
/**
 * Instruction files. Project files come from the project scope, the Codex
 * user-level AGENTS.md from the user scope, as for commands and skills.
 */
export function planInstructionItems(options) {
    const { from, scope, projectRoot } = options;
    const base = { kind: 'instruction', origin: from, scope };
    const items = [];
    if (from === 'codex' && scope === 'project') {
        const agents = join(projectRoot, 'AGENTS.md');
        if (existsSync(agents)) {
            const claudeMd = join(projectRoot, 'CLAUDE.md');
            if (!existsSync(claudeMd)) {
                // Claude Code loads CLAUDE.md at session start and not AGENTS.md; AGENTS.md reaches the model only after a file access
                // in its directory (the OMC injector). The import is created so the instructions load from the first turn.
                items.push({
                    ...base,
                    action: 'add-import',
                    name: 'AGENTS.md',
                    source: agents,
                    target: claudeMd,
                    writes: [{ path: claudeMd, content: Buffer.from(`${AGENTS_IMPORT}\n`, 'utf-8') }],
                });
            }
            else if (lstatSync(claudeMd).isSymbolicLink()) {
                // Often CLAUDE.md -> AGENTS.md, which the host already reads. A rewrite would replace the link with a copy.
                items.push({ ...base, action: 'skip-symlink', name: 'AGENTS.md', source: agents, target: claudeMd, reason: 'CLAUDE.md is a symbolic link and is not rewritten' });
            }
            else {
                const text = readFileSync(claudeMd, 'utf-8');
                if (AGENTS_IMPORT_LINE.test(text)) {
                    items.push({ ...base, action: 'skip-identical', name: 'AGENTS.md', source: agents, target: claudeMd });
                }
                else {
                    items.push({
                        ...base,
                        action: 'add-import',
                        name: 'AGENTS.md',
                        source: agents,
                        target: claudeMd,
                        writes: [{ path: claudeMd, content: Buffer.from(`${AGENTS_IMPORT}\n${text}`, 'utf-8') }],
                    });
                }
            }
        }
    }
    if (from === 'codex' && scope === 'user') {
        const source = join(dirname(getCodexConfigPath()), 'AGENTS.md');
        if (existsSync(source)) {
            const target = join(getClaudeConfigDir(), 'rules', 'codex-agents.md');
            items.push(fileItem({ ...base, source }, 'AGENTS.md', target, [{ path: target, content: readFileSync(source) }]));
        }
    }
    if (from === 'cursor' && scope === 'project') {
        const cursorrules = join(projectRoot, '.cursorrules');
        if (existsSync(cursorrules)) {
            const target = join(projectRoot, '.claude', 'rules', 'cursorrules.md');
            items.push(fileItem({ ...base, source: cursorrules }, '.cursorrules', target, [{ path: target, content: readFileSync(cursorrules) }]));
        }
        const cursorRules = join(projectRoot, '.cursor', 'rules');
        if (existsSync(cursorRules)) {
            // Claude Code already reads .cursor/rules through the rules injector.
            items.push({ ...base, action: 'already-read', name: '.cursor/rules', source: cursorRules });
        }
    }
    return items;
}
