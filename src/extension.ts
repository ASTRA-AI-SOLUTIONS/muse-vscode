import { Progress, start } from './progress';
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { BrowserSession, chat } from './browser';

import { agent, Mode } from './agent';
import { Change, Workspace } from './workspace';

class MuseChat implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private run?: AbortController;
  private session: BrowserSession;
  private pauseRequested = false;
  private get history() {
    return this.context.workspaceState
      .get<{ root: string; change: Change }[]>('history', [])
      .slice();
  }
  private get saved() {
    const item = this.context.workspaceState.get<{ root: string; state: Progress }>('task');
    if (
      item &&
      vscode.workspace.isTrusted &&
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath === item.root
    )
      return item.state;
  }
  private display(state = this.saved) {
    this.view?.webview.postMessage({ type: 'progress', state: state && { ...state, result: '' } });
  }
  private async forget() {
    if (this.run || this.undoing) return;
    this.undoing = true;
    try {
      if (
        (await vscode.window.showWarningMessage(
          'Forget the local task and all Muse undo checkpoints?',
          { modal: true },
          'Forget',
        )) === 'Forget'
      ) {
        await this.context.workspaceState.update('task', undefined);
        await this.context.workspaceState.update('history', undefined);
        this.display();
      }
    } finally {
      this.undoing = false;
    }
  }
  private previews = new Map<string, string>();
  private pending?: { id: string; respond: (yes: boolean) => void; change?: Change };
  private undoing = false;
  constructor(private readonly context: vscode.ExtensionContext) {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider('muse-review', {
        provideTextDocumentContent: (uri) => this.previews.get(uri.toString()) ?? '',
      }),
      vscode.workspace.onDidCloseTextDocument((d) => this.previews.delete(d.uri.toString())),
    );
    this.session = new BrowserSession(join(context.globalStorageUri.fsPath, 'muse-browser'));
  }
  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = randomBytes(16).toString('hex');
    const uri = (name: string) => view.webview.asWebviewUri(vscode.Uri.joinPath(media, name));
    view.webview.onDidReceiveMessage(async (m) => {
      if (m?.type === 'ready') this.post('status', 'Background mode · Sign in once if prompted.');
      if (m?.type === 'ready') this.display();
      if (m?.type === 'pause' && this.run) {
        this.pauseRequested = true;
        this.post('status', 'Pausing after this step…');
      }
      if (m?.type === 'forget') await this.forget();
      if (m?.type === 'resume') {
        const state = this.saved;
        if (state && !state.complete)
          await this.send(state.task, m.mode === 'turbo' ? 'turbo' : state.mode, m.limit, state);
      }
      if (m?.type === 'open') await this.open();
      if (m?.type === 'stop') this.stop();
      if (m?.type === 'selection') this.selection();
      if (m?.type === 'send' && typeof m.text === 'string')
        await this.send(m.text, m.mode, m.limit);
      if (m?.type === 'undo') await this.undo();
      if (this.pending && m?.id === this.pending.id) {
        if (m.type === 'approve' || m.type === 'decline')
          this.pending.respond(m.type === 'approve');
        if (m.type === 'diff' && this.pending.change) await this.preview(this.pending.change);
      }
    });
    view.onDidDispose(() => {
      if (this.view === view) {
        this.stop();
        this.view = undefined;
      }
    });
    view.webview.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${uri('chat.css')}"></head><body>
<header><div><strong>Muse.ai <small>v${this.context.extension?.packageJSON.version}</small></strong><button id="open">Sign in / inspect</button></div><div id="state" role="status"></div></header>
<div id="tools"><select aria-label="Mode" id="mode"><option value="chat">Chat</option><option value="edit">Edit</option><option value="agent">Agent</option><option value="turbo">⚡ Turbo</option></select><button id="undo">Undo last edit</button></div>
<div id="budget" hidden><select id="limit" aria-label="Step budget"><option value="0">Unlimited steps</option><option value="20">Quick · 20</option><option value="100">Standard · 100</option><option value="500">Extended · 500</option><option value="custom">Custom</option></select><input id="count" type="number" min="1" value="50" aria-label="Custom steps" hidden></div>
<div id="task" hidden><details open><summary id="stats"></summary><div id="goal"></div><div id="checklist"></div></details><button id="resume">Resume</button><button id="forget">Forget task &amp; undo</button></div>
<div id="hint"></div><div id="log" role="log"></div><section id="review" hidden></section>
<form id="form"><textarea id="input" aria-label="Ask Muse" rows="4" placeholder="Ask Muse… Shift+Enter for a new line"></textarea>
<div id="bar"><button id="selection" type="button">Add selection</button>
<button id="pause" type="button" hidden>Pause</button><button id="stop" type="button" hidden>Stop</button><button id="send">Send</button></div></form>
<script nonce="${nonce}" src="${uri('chat.js')}"></script></body></html>`;
  }
  private post(type: string, text = '') {
    this.view?.webview.postMessage({ type, text });
  }
  selection() {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty)
      return this.post('note', 'Select code in the editor first.');
    this.post(
      'selection',
      '```' +
        editor.document.languageId +
        '\n' +
        editor.document.getText(editor.selection) +
        '\n```',
    );
  }
  async open() {
    if (this.run) return;
    try {
      await this.session.open(true);
      this.post(
        'status',
        'Sign in, then send from the sidebar. The next run closes this dedicated window.',
      );
    } catch (e) {
      vscode.window.showErrorMessage('Muse browser: ' + String(e).split('\n')[0]);
    }
  }
  clear() {
    this.stop();
    this.post('clear');
    this.post('status', 'Panel cleared. Switch conversations in the Muse window.');
  }
  stop() {
    this.run?.abort();
  }
  private folder() {
    const roots = vscode.workspace.workspaceFolders;
    if (!vscode.workspace.isTrusted || roots?.length !== 1 || roots[0].uri.scheme !== 'file')
      throw Error('Open one trusted local project folder for Edit or Agent mode.');
    return roots[0].uri.fsPath;
  }
  private workspace() {
    return new Workspace(this.folder(), (file) =>
      vscode.workspace.textDocuments.some(
        (d) =>
          d.isDirty &&
          d.uri.scheme === 'file' &&
          resolve(d.uri.fsPath).toLowerCase() === file.toLowerCase(),
      ),
    );
  }
  private async preview(c: Change) {
    const id = randomBytes(10).toString('hex');
    const uri = (side: string, text: string | null) => {
      const u = vscode.Uri.from({
        scheme: 'muse-review',
        path: '/' + id + '/' + side + '/' + c.file,
      });
      this.previews.set(u.toString(), text ?? '');
      return u;
    };
    await vscode.commands.executeCommand(
      'vscode.diff',
      uri('before', c.before),
      uri('after', c.after),
      'Muse · ' + c.file,
      { preview: true, preserveFocus: true },
    );
  }
  private review(label: string, body: string, button: string, change?: Change): Promise<boolean> {
    const id = randomBytes(12).toString('hex');
    if (!this.view || this.run?.signal.aborted) return Promise.resolve(false);
    return new Promise((done) => {
      const respond = (yes: boolean) => {
        if (this.pending?.id !== id) return;
        this.pending = undefined;
        this.run?.signal.removeEventListener('abort', cancel);
        this.post('dismiss');
        done(yes);
      };
      const cancel = () => respond(false);
      this.pending = { id, respond, change };
      this.run?.signal.addEventListener('abort', cancel, { once: true });
      this.post('status', 'Waiting for your review');
      this.view!.webview.postMessage({ type: 'review', label, body, button, id, change }).then(
        (ok) => {
          if (!ok) cancel();
        },
        cancel,
      );
      if (change)
        this.preview(change).catch(() =>
          this.post('note', 'Use the inline preview to review this edit.'),
        );
    });
  }
  async undo() {
    if (this.run || this.undoing) return;
    const item = this.history.at(-1);
    if (!item) return this.post('note', 'No file changes to undo in this window.');
    this.undoing = true;
    try {
      const { change: c, root } = item;
      if (
        (await vscode.window.showWarningMessage(
          'Undo Muse edit to ' + c.file + '?',
          { modal: true, detail: root },
          'Undo',
        )) !== 'Undo'
      )
        return;
      const ws = this.workspace();
      if (root !== ws.root) throw Error('Reopen the original workspace first.');
      ws.apply({ ...c, before: c.after, after: c.before });
      await this.context.workspaceState.update('history', this.history.slice(0, -1));
      this.post('note', 'Undid ' + c.file);
    } catch (e) {
      this.post('error', String(e));
    } finally {
      this.undoing = false;
    }
  }
  async send(
    text: string,
    selected: Mode | 'chat' | 'turbo' = 'chat',
    limit = 0,
    resume?: Progress,
  ) {
    const turbo = selected === 'turbo';
    const mode = selected === 'turbo' ? 'agent' : selected;
    if (this.run || this.undoing || !text.trim()) return;
    if (
      !resume &&
      mode !== 'chat' &&
      this.saved &&
      !this.saved.complete &&
      this.saved.mode === mode &&
      this.saved.task === text &&
      this.saved.steps === 0
    )
      resume = this.saved;
    const controller = new AbortController();
    this.run = controller;
    this.pauseRequested = false;
    this.view?.webview.postMessage({ type: 'busy', busy: true, mode });
    this.post('status', 'Connecting in the background…');
    let launched = false;
    try {
      if (mode !== 'chat') {
        this.folder();
        if (!Number.isSafeInteger(limit) || limit < 0) throw Error('Invalid step budget');
        if (!turbo && !resume && this.saved && !this.saved.complete) {
          if (!(await this.review('Replace unfinished task?', this.saved.task, 'Replace'))) return;
        }
      }
      controller.signal.throwIfAborted();
      launched = true;
      const page = await this.session.open(false).catch((e) => {
        if (
          /SingletonLock|ProcessSingleton|profile.*in use|user data directory is already in use/i.test(
            String(e),
          )
        )
          throw Error(
            'Another IDE window is using Muse. Close its dedicated sign-in window or reload that IDE window, then retry.',
          );
        throw e;
      });
      controller.signal.throwIfAborted();
      if (mode === 'chat') {
        await chat(page, text, controller.signal, (kind, value) => {
          if (controller.signal.aborted) return;
          this.post(kind, value);
          if (kind === 'user') this.post('status', 'Waiting for Muse…');
        });
      } else if (mode === 'edit' || mode === 'agent') {
        const folder = this.folder(),
          ws = this.workspace();
        const check = () => {
          if (this.folder() !== folder) throw Error('Workspace changed. Task stopped.');
        };
        const state = resume ? { ...resume, mode, limit } : start(text, mode, limit);
        const save = async (state: Progress) => {
          check();
          await this.context.workspaceState.update('task', {
            root: folder,
            state: structuredClone(state),
          });
          this.display(state);
        };
        await save(state);
        const result = await agent(
          ws,
          mode,
          text,
          {
            check,
            turbo,
            save,
            paused: () => this.pauseRequested,
            note: (message) => this.post('note', message),
            changed: async (change) => {
              await this.context.workspaceState.update(
                'history',
                [...this.history, { root: ws.root, change }].slice(-50),
              );
            },
            diagnostics: () =>
              vscode.languages
                .getDiagnostics()
                .flatMap(([uri, issues]) => {
                  if (uri.scheme !== 'file') return [];
                  const file = relative(folder, uri.fsPath).split('\\').join('/');
                  try {
                    ws.resolve(file);
                  } catch {
                    return [];
                  }
                  return issues
                    .slice(0, 30)
                    .map((d) => file + ':' + (d.range.start.line + 1) + ' ' + d.message);
                })
                .slice(0, 100)
                .join('\n') || 'No diagnostics reported.',
            review: (...args) => this.review(...args),
            turn: async (prompt, step, id) => {
              this.post('status', 'Muse · step ' + step + ' / ' + (limit || '∞'));
              let answer = '';
              let status = 'Connecting';
              const since = Date.now();
              const update = () =>
                this.post(
                  'status',
                  'Step ' +
                    step +
                    ' · ' +
                    status +
                    ' · ' +
                    Math.floor((Date.now() - since) / 1000) +
                    's',
                );
              const timer = setInterval(update, 1000);
              try {
                await chat(
                  page,
                  prompt,
                  controller.signal,
                  (kind, value) => {
                    if (kind === 'user' && step === 1) {
                      this.post('user', text);
                      this.post(
                        'note',
                        (turbo ? 'Turbo' : mode === 'agent' ? 'Agent' : 'Edit') +
                          ' · Waiting for first workspace action',
                      );
                    }
                    if (kind === 'user') status = 'Waiting for Muse';
                    if (kind === 'reply') {
                      answer = value;
                      status = 'Receiving reply';
                    }
                    update();
                  },
                  id,
                );
              } finally {
                clearInterval(timer);
              }
              return answer;
            },
          },
          controller.signal,
          state,
        );
        this.post('reply', result);
      }
    } catch (e) {
      if (controller.signal.aborted)
        this.post('note', 'Stopped waiting. Muse may still be replying online.');
      else
        this.post(
          'error',
          e instanceof Error ? e.message.split('\n')[0] : 'Check the Muse window.',
        );
    } finally {
      if (launched) await this.session.dispose().catch(() => {});
      this.run = undefined;
      this.display();
      this.post('status', 'Muse.ai · Background mode');
      this.view?.webview.postMessage({ type: 'busy', busy: false });
    }
  }
  async close() {
    this.stop();
    await this.session.dispose();
  }
}
let panel: MuseChat | undefined;
export function activate(context: vscode.ExtensionContext) {
  const chatPanel = (panel = new MuseChat(context));
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('muse.chat', chatPanel, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('muse.newChat', () => chatPanel.clear()),
    vscode.commands.registerCommand('muse.signIn', () => chatPanel.open()),
    vscode.commands.registerCommand('muse.undo', () => chatPanel.undo()),
    vscode.commands.registerCommand('muse.stop', () => chatPanel.stop()),
  );
}
export function deactivate() {
  return panel?.close();
}
