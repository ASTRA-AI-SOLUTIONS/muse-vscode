const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { Workspace, runCommand } = require('../out/workspace');
const { agent, parse } = require('../out/agent');
function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Workspace(dir);
}
function host(actions, review = async () => true) {
  const changes = [],
    turns = [];
  return {
    turns,
    changes,
    review,
    check() {},
    note() {},
    diagnostics: () => 'a.ts:4 missing name',
    changed: (c) => changes.push(c),
    turn: async (prompt, i) => {
      turns.push(prompt);
      const id = (
        i === 1 ? prompt.match(/"id":"([a-f0-9]+)"/) : prompt.match(/NEW id "([a-f0-9]+)"/)
      )[1];
      return JSON.stringify({ id, ...actions[i - 1] });
    },
  };
}
const done = { action: 'done', summary: 'Finished' };
test('multi-step editing, inspection, diagnostics, command and recovery', async (t) => {
  const ws = project(t);
  const h = host([
    { action: 'create', path: 'src/a.js', content: 'console.log(1)' },
    { action: 'list', path: 'src' },
    { action: 'read', path: 'src/a.js' },
    { action: 'search', path: '.', query: 'console' },
    { action: 'diagnostics' },
    { action: 'replace', path: 'src/a.js', find: '1', content: '2' },
    { action: 'run', args: [process.execPath, 'src/a.js'] },
    { action: 'move', path: 'src/a.js', to: 'src/b.js' },
    { action: 'delete', path: 'src/b.js' },
    done,
  ]);
  assert.equal(await agent(ws, 'agent', 'build', h, new AbortController().signal), 'Finished');
  assert.match(h.turns[2], /src\/a.js/);
  assert.match(h.turns[3], /console.log\(1\)/);
  assert.match(h.turns[4], /a.js:1/);
  assert.match(h.turns[5], /missing name/);
  assert.match(h.turns[7], /Exit 0\\n2/);
  assert.equal(h.changes.length, 5);
  assert.equal(ws.snapshot('src/b.js'), null);
  for (const c of h.changes.reverse()) ws.apply({ ...c, before: c.after, after: c.before });
  assert.equal(ws.snapshot('src/a.js'), null);
});
test('requires approval, stops after denial and never sends declined data', async (t) => {
  const ws = project(t);
  for (const request of [
    { action: 'create', path: 'file', content: 'test' },
    { action: 'run', args: [process.execPath, '-e', 'require("fs").writeFileSync("file","oops")'] },
    { action: 'list', path: '.' },
  ]) {
    const h = host([request, done], async () => false);
    await assert.rejects(agent(ws, 'agent', 'x', h, new AbortController().signal), /Declined/);
    assert.equal(h.turns.length, 1);
    assert.equal(ws.snapshot('file'), null);
  }
});
test('rejects stale, nested, malformed and chatty tool output', () => {
  const data = { id: 'abc', action: 'run', args: ['node', '-v'] };
  assert.throws(() => parse(JSON.stringify(data), 'wrong', 'agent'));
  assert.throws(() => parse(JSON.stringify(data), 'abc', 'edit'));
  assert.throws(() => parse(JSON.stringify({ ...data, extra: true }), 'abc', 'agent'));
  assert.throws(() => parse('{', 'abc', 'agent'));
  assert.equal(parse('Example ' + JSON.stringify(data), 'abc', 'agent'), undefined);
  assert.deepEqual(parse('```json\n' + JSON.stringify(data) + '\n```', 'abc', 'agent'), data);
});
test('blocks traversal, symlinks, hard links, binary files and secrets', (t) => {
  const ws = project(t);
  fs.symlinkSync(os.tmpdir(), path.join(ws.root, 'link'));
  fs.writeFileSync(path.join(ws.root, 'x'), 'test');
  fs.linkSync(path.join(ws.root, 'x'), path.join(ws.root, 'y'));
  fs.writeFileSync(path.join(ws.root, 'bin'), Buffer.from([0]));
  for (const f of [
    '../a',
    '/tmp/a',
    'foo/../../a',
    'link/a',
    'x',
    'bin',
    '.git/config',
    'a/.env.local',
    'id_rsa',
    'keys.pem',
    'node_modules/a',
  ])
    assert.throws(() => ws.snapshot(f), f);
});
test('edits and undo respect unsaved buffers and concurrent changes', (t) => {
  const ws = project(t);
  const c = ws.prepare('create', 'a', 'one');
  ws.apply(c);
  assert.throws(() => new Workspace(ws.root, () => true).snapshot('a'), /unsaved/);
  const edit = ws.prepare('write', 'a', 'two');
  fs.writeFileSync(path.join(ws.root, 'a'), 'manual');
  assert.throws(() => ws.apply(edit), /changed/);
  assert.throws(() => ws.apply({ ...c, after: null, before: 'one' }), /changed/);
  assert.equal(ws.snapshot('a'), 'manual');
});
test('stop during review prevents changes', async (t) => {
  const ws = project(t),
    ac = new AbortController();
  const h = host([{ action: 'create', path: 'a', content: 'demo' }], async () => {
    ac.abort();
    return true;
  });
  await assert.rejects(agent(ws, 'edit', 'x', h, ac.signal), { name: 'AbortError' });
  assert.equal(ws.snapshot('a'), null);
});
test('commands stop and time out', async (t) => {
  const ws = project(t),
    ac = new AbortController();
  const args = [process.execPath, '-e', 'setTimeout(()=>{},10000)'];
  const p = runCommand(ws.root, args, ac.signal);
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(p, { name: 'AbortError' });
  assert.match(await runCommand(ws.root, args, new AbortController().signal, 100), /Timed out/);
});
const { start } = require('../out/progress');
test('unlimited continues past 20 and 40 with bounded summaries and usage', async (t) => {
  const ws = project(t),
    s = start('build', 'agent');
  const h = host([
    ...Array.from({ length: 42 }, (_, i) => ({
      action: 'create',
      path: 'f' + i,
      content: 'ok',
      plan: ['Build', 'Test'],
      completed: 1,
    })),
    done,
  ]);
  assert.equal(await agent(ws, s.mode, s.task, h, new AbortController().signal, s), 'Finished');
  assert.equal(s.steps, 43);
  assert.equal(s.current, 2);
  assert.ok(s.chars > 0);
  assert.match(h.turns[20], /Finished create f19/);
  assert.match(h.turns[40], /Finished create f39/);
  assert.doesNotMatch(h.turns[40], /Finished create f19/);
});
test('custom limit and pause resume from persisted results', async (t) => {
  const ws = project(t);
  for (const limit of [1, 0]) {
    const s = start('read', 'edit', limit);
    const h = host([{ action: 'diagnostics' }, done]);
    h.paused = () => !limit && s.steps === 1;
    let saved;
    h.save = async (p) => {
      saved = JSON.stringify(p);
    };
    assert.match(
      await agent(ws, s.mode, s.task, h, new AbortController().signal, s),
      limit ? /Reached 1/ : /Paused/,
    );
    const next = host([done]);
    assert.equal(
      await agent(ws, s.mode, s.task, next, new AbortController().signal, JSON.parse(saved)),
      'Finished',
    );
    assert.match(next.turns[0], /missing name/);
  }
  assert.throws(() => start('task', 'edit', -1));
});
test('cycles and persistent errors pause before another action', async (t) => {
  const ws = project(t);
  const h = host(
    Array.from({ length: 6 }, (_, i) =>
      i % 2 ? { action: 'diagnostics' } : { action: 'list', path: '.' },
    ),
  );
  assert.match(await agent(ws, 'agent', 'loop', h, new AbortController().signal), /third time/);
  const errors = host(
    Array.from({ length: 4 }, (_, i) => ({ action: 'read', path: 'missing' + i })),
  );
  assert.match(
    await agent(ws, 'edit', 'loop', errors, new AbortController().signal),
    /four consecutive/,
  );
});
