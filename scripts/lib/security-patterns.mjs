// Security patterns (OMC_SECURITY_PATTERNS=block, default off; used by pre-tool-enforcer.mjs). A Write, Edit or MultiEdit whose new
// text (or whose path) matches a rule is denied, with the rule name and a fix hint. The rules are ported from the
// security-guidance patterns of anthropics/claude-plugins-official (Apache-2.0, plugins/security-guidance/hooks/patterns.py, as
// forked in hermes-agent): the rule names, the path filters and the regular expressions, rewritten for JavaScript. The fix hints
// are written for this repository.

import process from 'node:process';

const JS_EXTENSIONS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte'];
const PY_EXTENSIONS = ['.py', '.pyi', '.ipynb'];
const DOC_EXTENSIONS = ['.md', '.mdx', '.txt', '.rst', '.json', '.yaml', '.yml'];

const isJs = (filePath) => JS_EXTENSIONS.some((extension) => filePath.endsWith(extension));
const isPy = (filePath) => PY_EXTENSIONS.some((extension) => filePath.endsWith(extension));
const isNotDoc = (filePath) => !DOC_EXTENSIONS.some((extension) => filePath.endsWith(extension));
// The browser sinks (innerHTML and the rest) are JavaScript or markup, not Markdown, JSON or Python.
const isWeb = (filePath) => isJs(filePath) || /\.html?$/i.test(filePath);

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);

export const SECURITY_PATTERNS = [
  {
    name: 'github_actions_workflow',
    hint: 'Pass untrusted event fields through env instead of interpolating them into run steps, and validate ref inputs.',
    pathCheck: (filePath) => {
      const path = filePath.replace(/\\/g, '/');
      return path.includes('.github/workflows/') && (path.endsWith('.yml') || path.endsWith('.yaml'));
    },
    regex: /\$\{\{\s*github\.(event\.|head_ref)/,
  },
  {
    name: 'child_process_exec',
    hint: 'Use execFile or spawn with an argument array instead of exec with a shell string.',
    pathFilter: isJs,
    substrings: ['child_process.exec(', 'execSync('],
    regex: /(?<![a-zA-Z0-9_.])exec\(/,
  },
  {
    name: 'new_function_injection',
    hint: 'Do not build new Function() bodies from strings; use a safe parser or a property lookup.',
    pathFilter: isJs,
    substrings: ['new Function'],
  },
  {
    name: 'eval_injection',
    hint: 'Use JSON.parse or a safe expression parser instead of eval().',
    pathFilter: isNotDoc,
    regex: /(?<![a-zA-Z0-9_.])eval\(/,
  },
  {
    name: 'react_dangerously_set_html',
    hint: 'Sanitize the HTML with a sanitizer library before it reaches dangerouslySetInnerHTML.',
    pathFilter: isWeb,
    substrings: ['dangerouslySetInnerHTML'],
  },
  {
    name: 'document_write_xss',
    hint: 'Use createElement and appendChild instead of document.write().',
    pathFilter: isWeb,
    substrings: ['document.write'],
  },
  {
    name: 'innerHTML_xss',
    hint: 'Use textContent, or sanitize the HTML before assigning innerHTML.',
    pathFilter: isWeb,
    substrings: ['.innerHTML =', '.innerHTML='],
  },
  {
    name: 'pickle_deserialization',
    hint: 'Do not unpickle data from untrusted sources; use a format such as JSON.',
    pathFilter: isPy,
    regex: /(?<![a-zA-Z0-9_])pickle\.(loads?|Unpickler)\b|(?<![a-zA-Z0-9_])pkl_load\(/,
  },
  {
    name: 'os_system_injection',
    hint: 'Use subprocess.run with an argument list instead of os.system().',
    pathFilter: isPy,
    substrings: ['from os import system'],
    regex: /\bos\.system\s*\(/,
  },
  {
    name: 'python_subprocess_shell',
    hint: 'Pass an argument list to subprocess without shell=True.',
    regex: /subprocess\.(?:run|call|Popen|check_output|check_call)\(.*shell\s*=\s*True/,
  },
  {
    name: 'go_exec_shell_injection',
    hint: 'Run the program directly with exec.Command instead of through sh or bash.',
    regex: /exec\.Command\(\s*"(?:sh|bash|\/bin\/sh|\/bin\/bash)"/,
  },
  {
    name: 'unsafe_yaml_load',
    hint: 'Use yaml.safe_load for data files.',
    regex: /\byaml\.load\s*\((?![^)\n]{0,80}\bSafe)/,
  },
  {
    name: 'node_createcipher_no_iv',
    hint: 'Use crypto.createCipheriv with a random IV; createCipher was removed and derives the key without one.',
    regex: /\bcrypto\.(createCipher|createDecipher)\b/,
  },
  {
    name: 'aes_ecb_mode',
    hint: 'Use AES-GCM, or AES-CBC with an HMAC; ECB leaks the structure of the plaintext.',
    regex: /\bAES\.MODE_ECB\b|\bmodes\.ECB\s*\(|["']aes-\d+-ecb["']/,
  },
  {
    name: 'tls_verification_disabled',
    hint: 'Do not disable TLS verification; trust the CA that issued the certificate instead.',
    regex: /\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|ssl\._create_unverified_context|check_hostname\s*=\s*False/,
  },
  {
    name: 'marshal_loads',
    hint: 'Do not unmarshal data from untrusted sources; use a format such as JSON.',
    regex: /\bmarshal\.loads?\s*\(/,
  },
  {
    name: 'shelve_open',
    hint: 'Do not open shelve files from untrusted sources; use a format such as JSON.',
    regex: /\bshelve\.open\s*\(/,
  },
  {
    name: 'xml_unsafe_parse',
    hint: 'Parse XML with defusedxml, which blocks external entities and entity expansion.',
    regex: /\b(xml\.etree\.ElementTree|ElementTree|ET)\.(parse|fromstring|XML)\s*\(|\bminidom\.(parse|parseString)\s*\(|\bxml\.sax\.(parse|make_parser)\b/,
  },
  {
    name: 'pickle_variants_load',
    hint: 'Do not unpickle data from untrusted sources; use a format such as JSON.',
    regex: /\b(cPickle|cloudpickle|dill)\.(load|loads)\s*\(/,
  },
  {
    name: 'outerHTML_xss',
    hint: 'Use textContent, or sanitize the HTML first; outerHTML is an XSS sink like innerHTML.',
    pathFilter: isWeb,
    substrings: ['.outerHTML =', '.outerHTML='],
  },
  {
    name: 'insertAdjacentHTML_xss',
    hint: 'Use insertAdjacentText, or sanitize the HTML first; insertAdjacentHTML is an XSS sink.',
    pathFilter: isWeb,
    substrings: ['.insertAdjacentHTML('],
  },
  {
    name: 'script_src_without_sri',
    hint: 'Add integrity and crossorigin attributes to external script tags.',
    regex: /<script\s+(?![^>]{0,400}integrity\s*=)[^>]{0,200}src\s*=\s*["'](?:https?:)?\/\/[^"']{1,300}["'][^>]{0,100}>/,
  },
  {
    name: 'torch_unsafe_load',
    hint: 'Pass weights_only=True to torch.load when the file holds only tensors and plain data.',
    regex: /(?:\btorch\.load|\.torch_load)\s*\((?![^)\n]{0,200}weights_only\s*=\s*True)/,
  },
  {
    name: 'yaml_unsafe_load_variants',
    hint: 'Do not use yaml.unsafe_load; use yaml.safe_load.',
    regex: /(?:\byaml\.unsafe_load|\.yaml_unsafe_load)\s*\(/,
  },
  {
    name: 'pickle_wrapper_load',
    hint: 'Do not load pickled data from untrusted sources (joblib, pandas, numpy with allow_pickle).',
    regex: /\bjoblib\.load\s*\(|\b(?:pd|pandas)\.read_pickle\s*\(|\.cloudpickle_load\s*\(|\b(?:np|numpy)\.load\s*\([^)\n]{0,200}allow_pickle\s*=\s*True/,
  },
];

export const securityPatternsBlocking = (env = process.env) => env.OMC_SECURITY_PATTERNS === 'block';

function newTextOf(toolName, input) {
  if (toolName === 'Write') return typeof input.content === 'string' ? input.content : '';
  if (toolName === 'Edit') return typeof input.new_string === 'string' ? input.new_string : '';
  const edits = Array.isArray(input.edits) ? input.edits : [];
  return edits.map((edit) => (edit && typeof edit.new_string === 'string' ? edit.new_string : '')).join('\n');
}

function ruleFires(rule, filePath, text) {
  if (rule.pathCheck && !rule.pathCheck(filePath)) return false;
  if (rule.pathFilter && !rule.pathFilter(filePath)) return false;
  if (rule.substrings && rule.substrings.some((substring) => text.includes(substring))) return true;
  return rule.regex !== undefined && rule.regex.test(text);
}

/** The first rule that a write call trips, as { name, hint }, or null. Only Write, Edit and MultiEdit are judged. */
export function securityPatternDenial(toolName, toolInput) {
  if (!WRITE_TOOLS.has(toolName)) return null;
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const filePath = typeof input.file_path === 'string' ? input.file_path : '';
  const text = newTextOf(toolName, input);
  for (const rule of SECURITY_PATTERNS) {
    if (ruleFires(rule, filePath, text)) return { name: rule.name, hint: rule.hint };
  }
  return null;
}
