(() => {
  const vscode = acquireVsCodeApi();
  const get = (id) => document.getElementById(id);
  const input = get('input'),
    log = get('log');
  const post = (type, text) => vscode.postMessage({ type, text });
  const mode = get('mode'),
    panel = get('review');
  let savedMode = 'agent';
  const describe = () => {
    get('budget').hidden = mode.value === 'chat' && get('task').hidden;
    get('resume').textContent = 'Resume ' + (mode.value === 'turbo' ? 'Turbo' : savedMode);
    get('hint').classList.toggle('turbo', mode.value === 'turbo');
    get('hint').textContent = {
      chat: 'Chat only · No workspace tools',
      edit: 'Review edits. File contents and results go to Muse automatically.',
      agent: 'Review edits and commands. Results go to Muse automatically.',
      turbo:
        'No prompts. Edits and unsandboxed commands run automatically. Files and output go to Muse. Use only in trusted projects.',
    }[mode.value];
  };
  const limit = get('limit'),
    count = get('count');
  limit.onchange = () => {
    count.hidden = limit.value !== 'custom';
    save();
  };
  function submit(type) {
    const n = limit.value === 'custom' ? Number(count.value) : Number(limit.value);
    if (type === 'send' && mode.value === 'chat')
      return vscode.postMessage({ type, text: input.value, mode: 'chat' });
    if (!Number.isSafeInteger(n) || n < 0 || (limit.value === 'custom' && !n)) {
      get('state').textContent = 'Enter a positive whole number.';
      return;
    }
    vscode.postMessage(
      type === 'resume'
        ? { type, mode: mode.value, limit: n }
        : { type, text: input.value, mode: mode.value, limit: n },
    );
  }
  get('resume').onclick = () => submit('resume');
  get('pause').onclick = () => {
    post('pause');
    get('pause').disabled = true;
  };
  get('forget').onclick = () => post('forget');
  mode.onchange = describe;
  describe();
  function review(m) {
    panel.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = m.label;
    const body = document.createElement('pre');
    body.textContent = m.change
      ? (m.change.after === null
          ? 'Delete file'
          : m.change.before === null
            ? 'Create file'
            : 'Edit file') +
        '\n' +
        m.body +
        '\n\n' +
        (m.change.after ?? m.change.before)
      : m.body;
    panel.append(title, body);
    const option = (type, label) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.onclick = () => vscode.postMessage({ type, id: m.id });
      panel.append(b);
    };
    if (m.change) option('diff', 'Diff');
    option('decline', 'Decline');
    option('approve', m.button);
    panel.hidden = false;
  }
  let reply;
  function add(kind, text = '') {
    const el = document.createElement('div');
    el.className = 'msg ' + kind;
    el.textContent = text;
    log.append(el);
    return el;
  }
  function render(el, text) {
    el.replaceChildren();
    text.split('```').forEach((part, i) => {
      if (!(i % 2)) return el.append(document.createTextNode(part));
      const code = document.createElement('pre');
      code.textContent = part.replace(/^[^\n]*\n/, '');
      el.append(code);
    });
  }
  input.value = vscode.getState()?.draft || '';
  const save = () =>
    vscode.setState({ draft: input.value, limit: limit.value, count: count.value });
  count.oninput = save;
  const pref = vscode.getState();
  if (pref?.limit) {
    limit.value = pref.limit;
    count.value = pref.count;
    count.hidden = limit.value !== 'custom';
  }
  let restored = false;
  input.oninput = save;
  window.addEventListener('message', ({ data: m }) => {
    const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
    switch (m.type) {
      case 'progress': {
        const s = m.state;
        get('task').hidden = !s;
        describe();
        if (!s) break;
        if (!restored && !s.complete && !mode.disabled) {
          limit.value = [0, 20, 100, 500].includes(s.limit) ? String(s.limit) : 'custom';
          count.hidden = limit.value !== 'custom';
          if (!count.hidden) count.value = s.limit;
        }
        restored = true;
        get('resume').hidden = s.complete;
        savedMode = s.mode;
        describe();
        get('stats').textContent =
          (s.complete ? 'Finished' : 'Task') +
          ' · ' +
          s.steps +
          ' steps · ~' +
          Math.ceil(s.chars / 4).toLocaleString() +
          ' tokens';
        get('goal').textContent = s.task.slice(0, 130);
        get('checklist').textContent = s.plan.length
          ? s.plan
              .map((x, i) => (i < s.current ? '✓ ' : i === s.current ? '› ' : '○ ') + x)
              .join('\n')
          : s.recent.slice(-4).join('\n') || 'Waiting for first action';
        break;
      }
      case 'review':
        review(m);
        break;
      case 'dismiss':
        panel.hidden = true;
        panel.replaceChildren();
        break;
      case 'status':
        get('state').textContent = m.text;
        break;
      case 'selection':
        input.value += (input.value ? '\n\n' : '') + m.text;
        save();
        input.focus();
        break;
      case 'clear':
        log.replaceChildren();
        reply = null;
        break;
      case 'user':
        reply = null;
        add('user', m.text);
        if (input.value === m.text) {
          input.value = '';
          save();
        }
        break;
      case 'reply':
        if (!reply) reply = add('assistant');
        render(reply, m.text);
        break;
      case 'error':
      case 'note':
        add(m.type, m.text);
        break;
      case 'busy':
        get('pause').hidden = !m.busy || m.mode === 'chat';
        get('pause').disabled = false;
        limit.disabled = count.disabled = get('resume').disabled = get('forget').disabled = m.busy;
        get('send').hidden = m.busy;
        get('stop').hidden = !m.busy;
        get('open').disabled = mode.disabled = get('undo').disabled = m.busy;
        break;
    }
    if (follow || m.type === 'user') log.scrollTop = log.scrollHeight;
  });
  get('form').onsubmit = (e) => {
    e.preventDefault();
    if (!input.value.trim() || get('send').hidden) return;
    submit('send');
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      get('form').requestSubmit();
    }
  };
  for (const id of ['open', 'stop', 'selection', 'undo']) get(id).onclick = () => post(id);
  post('ready');
})();
