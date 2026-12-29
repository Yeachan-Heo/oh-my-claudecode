/**
 * The memory palace as one local HTML file: style and script inline, the data in a JSON block. The page has no
 * external references; its Content-Security-Policy allows only the two inline blocks by hash. Memory text reaches the
 * DOM through textContent only.
 */
import { createHash } from 'node:crypto';
const STYLE = `body{font:14px system-ui,sans-serif;margin:0;color:#1d1d1f;background:#fafafa}
header{padding:10px 16px;border-bottom:1px solid #ddd;background:#fff}
h1{font-size:18px;margin:0 0 6px}
#tabs button{margin-right:12px}
#search{width:100%;box-sizing:border-box;padding:4px;margin-top:6px}
.layout{display:flex;min-height:calc(100vh - 110px)}
nav{width:280px;border-right:1px solid #ddd;padding:8px;overflow:auto;background:#fff}
nav h3{font-size:13px;margin:12px 0 4px;color:#555}
ul{padding-left:18px}
main{flex:1;padding:16px;overflow:auto}
pre{white-space:pre-wrap;background:#fff;border:1px solid #e5e5e5;padding:8px;overflow:auto}
button{background:none;border:0;padding:2px 0;color:#0b57d0;cursor:pointer;text-align:left;font:inherit}
section{border-top:1px solid #e5e5e5;margin-top:12px}`;
const SCRIPT = `(function () {
  var data = JSON.parse(document.getElementById('palace-data').textContent);
  var nav = document.getElementById('nav');
  var main = document.getElementById('main');
  var tabs = document.getElementById('tabs');
  var search = document.getElementById('search');
  var pagesByFile = {};
  var claimsBySubject = {};
  data.pages.forEach(function (p) { pagesByFile[p.filename] = p; });
  data.claims.forEach(function (c) {
    (claimsBySubject[c.subject] = claimsBySubject[c.subject] || []).push(c);
  });

  function el(tag, text) {
    var node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }
  function button(label, action) {
    var b = el('button', label);
    b.type = 'button';
    b.addEventListener('click', action);
    return b;
  }
  function listOf(title, values) {
    var wrap = el('div');
    wrap.appendChild(el('strong', title));
    var ul = el('ul');
    (values || []).forEach(function (v) { ul.appendChild(el('li', v)); });
    wrap.appendChild(ul);
    return wrap;
  }
  function show(nodes) {
    clear(main);
    nodes.forEach(function (node) { main.appendChild(node); });
  }

  function renderTree() {
    clear(nav);
    var query = search.value.trim().toLowerCase();
    var groups = {};
    data.pages.forEach(function (p) {
      if (query && (p.title + ' ' + p.content).toLowerCase().indexOf(query) === -1) return;
      (groups[p.category] = groups[p.category] || []).push(p);
    });
    Object.keys(groups).sort().forEach(function (category) {
      nav.appendChild(el('h3', category));
      var ul = el('ul');
      groups[category].forEach(function (p) {
        var li = el('li');
        li.appendChild(button(p.title + ' [' + p.lifecycle + ']', function () { showPage(p); }));
        ul.appendChild(li);
      });
      nav.appendChild(ul);
    });
  }

  function showPage(p) {
    var claimList = el('ul');
    (claimsBySubject[p.filename] || []).forEach(function (c) {
      var li = el('li');
      li.appendChild(button(c.id + ': ' + c.text, function () { showClaim(c); }));
      claimList.appendChild(li);
    });
    show([
      el('h2', p.title),
      el('p', [p.filename, p.category, p.lifecycle, 'confidence ' + p.confidence, 'updated ' + p.updated].join(' | ')),
      listOf('Tags', p.tags),
      listOf('Sources', p.sources),
      listOf('Conflicts with', p.conflict_with),
      el('pre', p.content),
      el('h3', 'Claims'),
      claimList
    ]);
  }

  function showClaim(c) {
    var evidence = el('ul');
    c.evidence.forEach(function (id) {
      var li = el('li');
      li.appendChild(button(id, function () { showEvidence(id); }));
      evidence.appendChild(li);
    });
    var nodes = [
      el('h2', 'Claim ' + c.id),
      el('p', [c.claim_kind, c.lifecycle, 'recorded ' + c.recorded_at].join(' | ')),
      el('p', c.text),
      el('p', 'Attribution: ' + (c.attribution || 'none')),
      el('h3', 'Evidence'),
      evidence
    ];
    var page = pagesByFile[c.subject];
    if (page) nodes.push(button('Page: ' + page.title, function () { showPage(page); }));
    show(nodes);
  }

  function showEvidence(id) {
    var citing = data.claims.filter(function (c) { return c.evidence.indexOf(id) !== -1; });
    var list = el('ul');
    citing.forEach(function (c) {
      var li = el('li');
      li.appendChild(button(c.id + ': ' + c.text, function () { showClaim(c); }));
      list.appendChild(li);
    });
    show([el('h2', 'Evidence ' + id), el('p', citing.length + ' claims cite this evidence'), list]);
  }

  function showOverview() {
    var nodes = [
      el('h2', 'Overview'),
      el('p', [
        data.pages.length + ' wiki pages',
        data.claims.length + ' claims',
        data.history.commits.length + ' commits',
        data.conflicts.length + ' open conflicts'
      ].join(' | '))
    ];
    if (data.projectMemory) {
      nodes.push(listOf('Notes', data.projectMemory.notes.map(function (n) { return n.category + ': ' + n.content; })));
      nodes.push(listOf('Directives', data.projectMemory.directives.map(function (d) { return d.directive; })));
    }
    if (data.candidates) nodes.push(listOf('Inbox candidates', data.candidates.map(function (c) { return c.text; })));
    if (data.notepad !== null) {
      nodes.push(el('h3', 'Notepad'));
      nodes.push(el('pre', data.notepad));
    }
    show(nodes);
  }

  function showCommit(c) {
    var patch = data.history.diffs.filter(function (d) { return d.hash === c.hash; })[0];
    var nodes = [el('h2', c.subject), el('p', c.hash + ' | ' + c.date), listOf('Files', c.files)];
    if (c.author) nodes.push(el('p', 'Author: ' + c.author));
    if (patch) nodes.push(el('pre', patch.patch));
    else nodes.push(el('p', data.history.patchesAvailable ? 'No patch kept for this commit.' : 'The patches could not be read.'));
    show(nodes);
  }

  function showTimeline() {
    var rows = [];
    data.history.commits.forEach(function (c) {
      rows.push({ date: c.date, label: 'commit ' + c.hash.slice(0, 12) + ' ' + c.subject, commit: c });
    });
    data.pages.forEach(function (p) {
      rows.push({ date: p.updated, label: 'wiki ' + p.title + ' [' + p.lifecycle + ']', page: p });
    });
    rows.sort(function (a, b) { return Date.parse(b.date) - Date.parse(a.date); });
    var ul = el('ul');
    rows.forEach(function (r) {
      var li = el('li', r.date + '  ');
      li.appendChild(button(r.label, function () { if (r.commit) showCommit(r.commit); else showPage(r.page); }));
      ul.appendChild(li);
    });
    var nodes = [el('h2', 'Timeline')];
    if (!data.history.available) nodes.push(el('p', 'No git history in this directory.'));
    if (data.history.available && !data.history.patchesAvailable) {
      nodes.push(el('p', 'The patches could not be read: the commits are listed without them.'));
    }
    nodes.push(ul);
    show(nodes);
  }

  function showConflicts() {
    var nodes = [el('h2', 'Conflicts'), el('h3', 'Open conflicts')];
    if (data.conflicts.length === 0) nodes.push(el('p', 'None.'));
    data.conflicts.forEach(function (c) { nodes.push(el('p', c.a + ' and ' + c.b)); });
    nodes.push(el('h3', 'Weakened items'));
    var weak = data.utility.filter(function (s) { return s.attenuated || s.review_required; });
    if (weak.length === 0) nodes.push(el('p', 'None.'));
    weak.forEach(function (s) {
      nodes.push(el('p', [
        s.key,
        s.label,
        'utility ' + s.utility,
        'confidence ' + s.confidence,
        s.attenuated ? 'attenuated' : '',
        s.review_required ? 'review' : ''
      ].filter(Boolean).join(' | ')));
    });
    nodes.push(el('h3', 'Pages with conflicts'));
    var flagged = data.pages.filter(function (p) { return p.conflict_with.length > 0; });
    if (flagged.length === 0) nodes.push(el('p', 'None.'));
    flagged.forEach(function (p) {
      nodes.push(button(p.title + ' conflicts with ' + p.conflict_with.join(', '), function () { showPage(p); }));
    });
    show(nodes);
  }

  function showPeople() {
    var nodes = [el('h2', 'People')];
    data.people.persons.forEach(function (person) {
      nodes.push(el('h3', person.name + ' (' + person.commits + ' commits)'));
      nodes.push(listOf('Files', person.files.map(function (f) { return f.path + ' (' + f.commits + ')'; })));
      nodes.push(listOf('Claims', person.claims));
      nodes.push(listOf('Pages', person.pages));
    });
    nodes.push(el('h3', 'Files changed together'));
    data.people.cochanges.forEach(function (c) { nodes.push(el('p', c.a + ' with ' + c.b + ' (' + c.commits + ')')); });
    show(nodes);
  }

  tabs.appendChild(button('Overview', showOverview));
  tabs.appendChild(button('Timeline', showTimeline));
  tabs.appendChild(button('Conflicts', showConflicts));
  if (data.people) tabs.appendChild(button('People', showPeople));
  document.getElementById('meta').textContent = 'Generated ' + data.generatedAt;
  search.addEventListener('input', renderTree);
  renderTree();
  showOverview();
})();`;
function sha256Source(text) {
    return `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`;
}
/** JSON that is safe inside a script element: no `<`, `>`, `&` or line separators in the raw text. */
export function jsonForScript(value) {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}
/** The complete page for one collected palace. */
export function renderPalaceHtml(data) {
    const csp = `default-src 'none'; script-src '${sha256Source(SCRIPT)}'; style-src '${sha256Source(STYLE)}'`;
    return [
        '<!doctype html>',
        '<html lang="en">',
        '<head>',
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<title>Memory palace</title>',
        `<style>${STYLE}</style>`,
        '</head>',
        '<body>',
        '<header>',
        '<h1>Memory palace</h1>',
        '<p id="meta"></p>',
        '<div id="tabs"></div>',
        '<input id="search" type="search" placeholder="Search the pages">',
        '</header>',
        '<div class="layout">',
        '<nav id="nav"></nav>',
        '<main id="main"></main>',
        '</div>',
        `<script type="application/json" id="palace-data">${jsonForScript(data)}</script>`,
        `<script>${SCRIPT}</script>`,
        '</body>',
        '</html>',
        '',
    ].join('\n');
}
