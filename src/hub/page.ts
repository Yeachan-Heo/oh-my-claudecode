/**
 * The hub's one page: sessions with their state, the last finished turn, a message field, a form for a new session,
 * and the open questions and permission requests. The script builds every node with createElement and textContent,
 * so session text from the host is shown as text and never parsed as markup. The nonce admits this one script under
 * the page's Content-Security-Policy.
 */

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OMC hub</title>
<style nonce="__NONCE__">
body { font: 14px/1.4 system-ui, sans-serif; margin: 0; padding: 12px; background: #fafafa; color: #111; }
main { display: grid; grid-template-columns: minmax(220px, 1fr) minmax(320px, 2fr); gap: 16px; }
section { background: #fff; border: 1px solid #ddd; border-radius: 6px; padding: 12px; }
h1 { font-size: 18px; margin: 0 0 8px; }
h2 { font-size: 15px; margin: 12px 0 8px; }
ul { list-style: none; padding: 0; margin: 0; }
li { margin: 4px 0; }
input, textarea, select { width: 100%; box-sizing: border-box; margin: 4px 0; }
label { display: block; margin-top: 6px; }
pre { white-space: pre-wrap; background: #f4f4f4; padding: 8px; max-height: 40vh; overflow: auto; }
.card { border: 1px solid #ccc; border-radius: 4px; padding: 8px; margin-bottom: 8px; }
#statusline { color: #555; font-size: 12px; font-weight: normal; margin-left: 8px; }
</style>
</head>
<body>
<header><h1>OMC hub <span id="statusline"></span></h1></header>
<main>
<section>
<h2>Sessions</h2>
<ul id="sessions"></ul>
<h2>New session</h2>
<form id="new-session">
<label>Directory <input id="new-cwd" required></label>
<label>Name <input id="new-name"></label>
<label>Permission mode <select id="new-permission"><option>default</option><option>acceptEdits</option><option>plan</option><option>auto</option><option>dontAsk</option></select></label>
<label>First prompt <textarea id="new-prompt" rows="3" required></textarea></label>
<button type="submit" id="start-button">Start</button>
</form>
</section>
<section>
<h2 id="selected">No session selected</h2>
<pre id="tail"></pre>
<p id="actionline"></p>
<form id="send">
<textarea id="send-prompt" rows="3" placeholder="Message to the selected session"></textarea>
<button type="submit" id="send-button">Send</button>
<button type="button" id="stop">Stop session</button>
</form>
</section>
<section>
<h2>Questions</h2>
<div id="questions"></div>
<h2>Permissions</h2>
<div id="permissions"></div>
</section>
</main>
<script nonce="__NONCE__">
(function () {
  'use strict';
  var selected = null;
  var source = null;
  var lastSessions = [];
  var chosen = {};
  var lastQuestions = '';
  var startAttempt = null;
  var lastPermissions = '';

  function $(id) { return document.getElementById(id); }
  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function button(label, onClick) {
    var node = el('button', label);
    node.addEventListener('click', onClick);
    return node;
  }
  function say(text) { $('statusline').textContent = text; }
  function api(method, path, body) {
    var init = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data.error && data.error.code) || ('HTTP ' + res.status));
        return data;
      });
    });
  }
  function newKey() { return 'hub-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2); }
  /** A failed action stays in #actionline until the next action; the periodic refresh only writes #statusline. */
  function fail(text) { $('actionline').textContent = text; }
  function run(action, done) {
    fail('');
    return action().then(function (data) {
      if (done) done(data);
      return refresh();
    }).catch(function (error) { fail(error.message || String(error)); });
  }
  /** One press at a time: the button is disabled until the action settles. */
  function locked(button, action, done) {
    if (button.disabled) return;
    button.disabled = true;
    return run(action, done).then(function () { button.disabled = false; });
  }

  function renderSessions(data) {
    var list = $('sessions');
    list.textContent = '';
    lastSessions = data.sessions || [];
    lastSessions.forEach(function (row) {
      var item = el('li');
      item.appendChild(button(row.name || row.id || '?', function () { select(row.id); }));
      item.appendChild(el('span', ' ' + (row.state || 'unknown')));
      list.appendChild(item);
    });
  }

  /** The values of the options that are selected, in the order they are listed. */
  function picked(nodes) {
    return nodes.filter(function (node) { return node.selected; }).map(function (node) { return node.value; });
  }

  function renderQuestions(data) {
    var box = $('questions');
    // The refresh runs every 3 s: an unchanged list is left alone, so an open dropdown and the focus survive it.
    var content = JSON.stringify(data.questions || []);
    if (content === lastQuestions) return;
    lastQuestions = content;
    var before = chosen;
    chosen = {};
    box.textContent = '';
    if (!(data.questions || []).length) box.appendChild(el('p', 'No open questions.'));
    (data.questions || []).forEach(function (item) {
      var card = el('div', undefined, 'card');
      card.appendChild(el('p', 'Session ' + item.session));
      var fields = [];
      (item.questions || []).forEach(function (question) {
        card.appendChild(el('p', question.question));
        var multi = question.multiSelect === true;
        var choice = el('select');
        choice.multiple = multi;
        var key = item.question_id + '\\n' + question.question;
        // A refresh every 3 s rebuilds this box: keep what the person picked, for the options that still exist.
        var kept = before[key] ? picked(before[key].nodes) : [];
        var nodes = [];
        (question.options || []).forEach(function (option) {
          var node = el('option', option.label);
          node.value = option.label;
          node.selected = kept.indexOf(option.label) >= 0;
          choice.appendChild(node);
          nodes.push(node);
        });
        chosen[key] = { nodes: nodes };
        card.appendChild(choice);
        fields.push({ question: question.question, multi: multi, nodes: nodes });
      });
      card.appendChild(button('Answer', function () {
        var answers = {};
        fields.forEach(function (field) {
          var values = picked(field.nodes);
          answers[field.question] = field.multi ? values : values[0];
        });
        run(function () { return api('POST', '/api/questions/' + encodeURIComponent(item.question_id) + '/answer', { answers: answers }); });
      }));
      box.appendChild(card);
    });
  }

  function renderPermissions(data) {
    // As for questions: a refresh with the same requests leaves the cards alone, so a long tool_input keeps its scroll and the buttons keep their place.
    var content = JSON.stringify(data.requests || []);
    if (content === lastPermissions) return;
    lastPermissions = content;
    var box = $('permissions');
    box.textContent = '';
    if (!(data.requests || []).length) box.appendChild(el('p', 'No open permission requests.'));
    (data.requests || []).forEach(function (item) {
      var card = el('div', undefined, 'card');
      card.appendChild(el('p', 'Session ' + item.session + ' asks to use ' + item.tool_name));
      card.appendChild(el('pre', JSON.stringify(item.tool_input || {}, null, 2)));
      var path = '/api/permissions/' + encodeURIComponent(item.request_id) + '/decision';
      card.appendChild(button('Allow', function () { run(function () { return api('POST', path, { decision: 'allow' }); }); }));
      card.appendChild(button('Deny', function () { run(function () { return api('POST', path, { decision: 'deny' }); }); }));
      box.appendChild(card);
    });
  }

  function select(id) {
    selected = id;
    var row = lastSessions.filter(function (item) { return item.id === id; })[0];
    $('selected').textContent = row ? (row.name || row.id) : id;
    $('tail').textContent = '';
    if (source) source.close();
    source = new EventSource('/api/sessions/' + encodeURIComponent(id) + '/events?after_seq=0');
    source.onmessage = function (message) {
      var event = JSON.parse(message.data);
      if (event.type === 'turn_completed') $('tail').textContent = String(event.last_assistant_message || '').slice(-4000);
    };
  }

  function refresh() {
    return Promise.all([api('GET', '/api/sessions'), api('GET', '/api/questions'), api('GET', '/api/permissions')]).then(function (all) {
      renderSessions(all[0]);
      renderQuestions(all[1]);
      renderPermissions(all[2]);
      var refused = (all[1].errors || []).length + (all[2].errors || []).length;
      say(refused ? refused + ' session(s) refused the list' : 'Updated ' + new Date().toLocaleTimeString());
    }).catch(function (error) { say(error.message || String(error)); });
  }

  $('new-session').addEventListener('submit', function (event) {
    event.preventDefault();
    var body = { cwd: $('new-cwd').value, prompt: $('new-prompt').value, permission_mode: $('new-permission').value };
    if ($('new-name').value) body.name = $('new-name').value;
    // The same form keeps one idempotency key until a start succeeds, so a repeated start cannot make a second session.
    var content = JSON.stringify(body);
    if (!startAttempt || startAttempt.content !== content) startAttempt = { content: content, key: newKey() };
    body.idempotency_key = startAttempt.key;
    var sent = { cwd: body.cwd, name: body.name || '', prompt: body.prompt };
    locked($('start-button'), function () { return api('POST', '/api/sessions', body); }, function () {
      startAttempt = null;
      // Clear only the fields that still hold what was sent: text typed while the start was pending stays.
      if ($('new-cwd').value === sent.cwd) $('new-cwd').value = '';
      if ($('new-name').value === sent.name) $('new-name').value = '';
      if ($('new-prompt').value === sent.prompt) $('new-prompt').value = '';
    });
  });
  $('send').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!selected) return fail('Select a session first.');
    var prompt = $('send-prompt').value;
    locked($('send-button'), function () { return api('POST', '/api/sessions/' + encodeURIComponent(selected) + '/prompt', { prompt: prompt }); }, function () {
      // Clear only the message that was sent: text typed while the send was pending stays.
      if ($('send-prompt').value === prompt) $('send-prompt').value = '';
      fail('Message sent.');
    });
  });
  $('stop').addEventListener('click', function () {
    if (!selected) return fail('Select a session first.');
    locked($('stop'), function () { return api('POST', '/api/sessions/' + encodeURIComponent(selected) + '/stop', {}); });
  });

  // The next refresh is armed once this one settles, so a slow host call never queues another behind it.
  function loop() {
    refresh().then(function () { setTimeout(loop, 3000); });
  }
  loop();
})();
</script>
</body>
</html>
`;

export function hubPage(nonce: string): string {
  return PAGE.split('__NONCE__').join(nonce);
}
