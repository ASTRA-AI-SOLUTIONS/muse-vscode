const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
test('extension reload restores task, resumes with approval and preserves undo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-reload-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Map();
  let provider, receive;
  const api = {
    workspace: {
      registerTextDocumentContentProvider() {},
      onDidCloseTextDocument() {},
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: dir, scheme: 'file' } }],
      textDocuments: [],
    },
    window: {
      registerWebviewViewProvider(_, p) {
        provider = p;
      },
      showWarningMessage: async () => 'Undo',
    },
    commands: { registerCommand() {}, executeCommand() {} },
    Uri: { joinPath: () => '', from: ({ path }) => path },
  };
  const browser = require('../out/browser');
  browser.BrowserSession = class {
    async open(visible) {
      assert.equal(visible, false);
    }
    async dispose() {}
  };
  const prompts = [];
  browser.chat = async (_, prompt, signal, emit) => {
    prompts.push(prompt);
    const id = prompt.match(/"id":"([a-f0-9]+)"/)[1];
    emit('user', prompt);
    emit(
      'reply',
      JSON.stringify({
        id,
        ...(prompts.length === 1
          ? { action: 'create', path: 'new.txt', content: 'abc' }
          : { action: 'done', summary: 'done' }),
      }),
    );
  };
  const mod = require('node:module'),
    load = mod._load;
  let ext;
  try {
    mod._load = function (name, ...rest) {
      return name === 'vscode' ? api : load.call(this, name, ...rest);
    };
    ext = require('../out/extension');
  } finally {
    mod._load = load;
  }
  const reviews = [];
  function open() {
    ext.activate({
      subscriptions: [],
      globalStorageUri: { fsPath: dir },
      workspaceState: {
        get: (k, d) => (db.has(k) ? JSON.parse(db.get(k)) : d),
        update: async (k, v) => db.set(k, JSON.stringify(v)),
      },
    });
    provider.resolveWebviewView({
      onDidDispose() {},
      webview: {
        asWebviewUri: () => '',
        onDidReceiveMessage(fn) {
          receive = fn;
        },
        async postMessage(m) {
          if (m.type === 'review') {
            reviews.push(m.button);
            queueMicrotask(() => receive({ type: 'approve', id: m.id }));
          }
          return true;
        },
      },
    });
  }
  open();
  await receive({ type: 'send', text: 'test', mode: 'agent', limit: 1 });
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'abc');
  await ext.deactivate();
  open();
  await receive({ type: 'ready' });
  await receive({ type: 'resume', limit: 0 });
  assert.match(prompts[1], /Applied create/);
  assert.deepEqual(reviews, ['Approve']);
  assert.equal(JSON.parse(db.get('task')).state.complete, true);
  await receive({ type: 'undo' });
  assert.equal(fs.existsSync(path.join(dir, 'new.txt')), false);
  prompts.length = 0;
  await receive({ type: 'send', text: 'turbo', mode: 'turbo', limit: 1 });
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'abc');
  await receive({ type: 'resume', mode: 'turbo', limit: 1 });
  assert.deepEqual(reviews, ['Approve']);
  assert.equal(JSON.parse(db.get('task')).state.complete, true);
  await ext.deactivate();
});
