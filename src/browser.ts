import { chromium, BrowserContext, Page } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const home = 'https://muse.ai/';
export function allowed(url: string): boolean {
  try {
    return ['https://muse.ai', 'https://www.muse.ai'].includes(new URL(url).origin);
  } catch {
    return false;
  }
}

// Only visible chat UI is used. Never read account storage or private endpoints.
function uiBound({ action, prompt }: { action: string; prompt: string }) {
  if (!['https://muse.ai', 'https://www.muse.ai'].includes(location.origin))
    throw Error('Return to Muse.ai to continue.');
  const visible = (el: Element) =>
    !!el.getClientRects().length && !el.closest('[aria-hidden="true"]');
  const all = (selector: string) =>
    Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(visible);
  const editors = all('textarea, [contenteditable="true"], [role="textbox"]').filter(
    (el) =>
      el.matches('textarea,[contenteditable="true"]') &&
      /message|ask muse|chat with|send a prompt/i.test(
        [
          el.ariaLabel,
          el.getAttribute('placeholder'),
          el.getAttribute('data-placeholder'),
          el.getAttribute('aria-placeholder'),
        ].join(' '),
      ),
  );
  const buttons = all('button,[role="button"]');
  const name = (el: HTMLElement) => (el.ariaLabel || el.title || el.innerText || '').trim();
  const stopping = buttons.some((b) =>
    /^stop( generating| response| replying| generation| task)?$/i.test(name(b)),
  );
  if (action === 'ready')
    return {
      ready: editors.length === 1,
      stopping,
      messages: [],
      login:
        all('input[type=password]').length > 0 ||
        (!editors.length &&
          buttons.some((b) => /^(sign in|log in|continue with google)$/i.test(name(b)))),
    };
  if (action === 'insert') {
    // Resolve and use the same editor in a single DOM turn. Muse remounts it during startup.
    if (editors.length !== 1 || stopping) return { ready: false, stopping, messages: [] };
    const editor = editors[0];
    const value = editor instanceof HTMLTextAreaElement ? editor.value : editor.innerText;
    if (value.trim())
      throw Error('Existing draft detected. Use Sign in / inspect to send or clear it first.');
    editor.focus();
    if (!editor.isConnected || document.activeElement !== editor)
      return { ready: false, stopping, messages: [] };
    if (!document.execCommand('insertText', false, prompt))
      throw Error('Could not enter the message.');
    return { ready: true, stopping, messages: [] };
  }
  if (action === 'send') {
    if (editors.length !== 1 || stopping) throw Error('Wait until the Muse chat is ready.');
    const box = editors[0];
    const value = () => (box instanceof HTMLTextAreaElement ? box.value : box.innerText);
    if (value().trim().replace(/\r/g, '') !== prompt.trim().replace(/\r/g, ''))
      throw Error('Use Sign in / inspect to check the draft. It was not sent.');
    const send = buttons.filter(
      (b) =>
        /^send( message| prompt| to muse)?$/i.test(name(b)) &&
        !b.matches(':disabled,[aria-disabled="true"]'),
    );
    if (send.length !== 1)
      throw Error('Could not identify Send. Use Sign in / inspect to check the draft.');
    send[0].click();
  }
  const area =
    document.querySelector('[aria-label="Chat messages"]') ||
    document.querySelector('[role="log"]') ||
    document.querySelector('main') ||
    document.body;
  const role = Array.from(
    area.querySelectorAll<HTMLElement>(
      '[data-message-author-role], [data-role="assistant"],[data-role="user"],[aria-label^="Assistant message"],[aria-label^="User message"]',
    ),
  ).filter(visible);
  let messages = role.map((e) => e.innerText.trim() || e.ariaLabel || '');
  // Muse also renders plain message bubbles beside a More options control.
  const bubbles = buttons
    .filter((b) => area.contains(b) && /^more options$/i.test(name(b)))
    .map((b) => {
      let p = b.parentElement;
      for (let n = 0; p && p !== area && n < 5; n++, p = p.parentElement) {
        const text = p.innerText.trim();
        if (text && text !== 'More options') return text;
      }
      return '';
    })
    .filter(Boolean);
  if (
    bubbles.length &&
    !role.some((e) => e.dataset.messageAuthorRole === 'user' || e.dataset.role === 'user')
  )
    messages = bubbles;
  const candidates =
    action === 'read' && prompt
      ? [
          ...messages,
          ...bubbles,
          ...role.map((e) => e.innerText),
          ...Array.from(area.querySelectorAll<HTMLElement>('pre,code'))
            .filter(visible)
            .map((e) => e.innerText),
        ]
          .filter((t) => t.includes(prompt))
          .slice(-12)
      : [];
  return { ready: editors.length === 1, stopping, messages: messages.slice(-12), candidates };
}

export async function chat(
  page: Page,
  text: string,
  signal: AbortSignal,
  emit: (kind: string, t: string) => void,
  requestId?: string,
) {
  const deadline = Date.now() + 25000;
  let before: { messages: string[] };
  let stableSince = 0;

  while (true) {
    signal.throwIfAborted();
    if (page.isClosed() || !allowed(page.url()))
      throw Error('Use Sign in / inspect to sign in to Muse first.');
    const status = await page.evaluate(uiBound, { action: 'ready', prompt: '' }).catch((e) => {
      if (/execution context was destroyed/i.test(String(e))) return undefined;
      throw e;
    });
    if (status?.login)
      throw Error('Sign in required. Choose Sign in / inspect and wait for the Message field.');
    if (status?.ready && !status.stopping) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= 500) {
        before = await page.evaluate(uiBound, { action: 'check', prompt: '' });
        signal.throwIfAborted();
        const inserted = await page.evaluate(uiBound, { action: 'insert', prompt: text });
        if (inserted.ready) break;
        stableSince = 0;
      }
    } else stableSince = 0;
    if (Date.now() > deadline + (requestId && status?.stopping ? 65000 : 0))
      throw Error(
        status?.stopping
          ? 'Muse is still replying. Wait for it to finish.'
          : 'Message field unavailable. Choose Sign in / inspect to check the Muse conversation.',
      );
    await sleep(150, undefined, { signal });
  }
  signal.throwIfAborted();
  await sleep(260, undefined, { signal });
  await page.evaluate(uiBound, { action: 'send', prompt: text });
  emit('user', text);
  const start = Date.now();
  let last = '',
    changed = 0;
  const norm = (s: string) =>
    s
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^(You|User message): /i, '');
  const marker = requestId ? 'IDE request ' + requestId + ' ' : undefined;
  let matched = false;
  while (Date.now() - start < 300000) {
    await sleep(550, undefined, { signal });
    if (page.isClosed() || !allowed(page.url()))
      throw Error('The Muse tab closed or navigated away.');
    const state = await page.evaluate(uiBound, { action: 'read', prompt: requestId || '' });
    signal.throwIfAborted();
    const normalized = state.messages.map(norm);
    const index = marker
      ? normalized.map((t) => t.startsWith(marker)).lastIndexOf(true)
      : normalized.lastIndexOf(norm(text));
    if (index >= 0) matched = true;
    let answer = '';
    let validAction = false;
    if (requestId) {
      // Long prompts can be collapsed or virtualized. Accept only a standalone
      // reply carrying the nonce of this turn, never a JSON example embedded in a prompt.
      for (const candidate of state.candidates ?? []) {
        const clean = candidate
          .trim()
          .replace(/^Assistant message:\s*/i, '')
          .replace(/^(?:json\s+)?copy(?: code)?\s+(?=\{)/i, '')
          .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
        if (
          !clean.startsWith('{') ||
          clean.includes('IDE request ' + requestId) ||
          text.includes(clean)
        )
          continue;
        try {
          const obj = JSON.parse(clean);
          if (obj.id === requestId && typeof obj.action === 'string') {
            validAction = true;
            answer = clean;
            break;
          }
        } catch {}
      }
    }
    if (!answer && index >= 0 && state.messages.join('\n') !== before.messages.join('\n')) {
      answer = state.messages
        .slice(index + 1)
        .join('\n\n')
        .replace(/^Assistant message:\s*/i, '')
        .trim();
    }
    if (requestId && !validAction && Date.now() - start > 90000) {
      throw Error(
        matched
          ? 'Muse did not return a readable action within 90 seconds. Resume to retry.'
          : 'Could not match the sent task to a Muse reply. Use Sign in / inspect to check the conversation.',
      );
    }
    if (!answer) continue;
    if (answer !== last) {
      last = answer;
      changed = Date.now();
      emit('reply', answer);
    }
    // A streamed code block can pause between chunks for longer than the normal debounce.
    const partial =
      /^(?:```json\s*|json\s+copy(?: code)?\s+)?\{/i.test(answer) && !/\}\s*(?:```)?$/.test(answer);
    // Muse sometimes leaves Stop visible after returning a complete action.
    // Never submit a follow-up until the next ready check confirms idle.
    if (validAction && Date.now() - changed > 4500) return;
    if (!state.stopping && Date.now() - changed > (partial ? 9000 : 2200)) return;
  }
  throw Error('No completed reply detected. Use Sign in / inspect before resending.');
}

export class BrowserSession {
  private context?: BrowserContext;
  private page?: Page;
  private visible = false;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly directory: string) {}
  open(visible = false): Promise<Page> {
    const op = this.pending.then(() => this.ensure(visible));
    this.pending = op.catch(() => {});
    return op;
  }
  private async ensure(visible: boolean) {
    if (this.context && this.visible !== visible) {
      await this.context.close();
      this.context = undefined;
      this.page = undefined;
    }
    if (!this.context) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const context = await chromium.launchPersistentContext(this.directory, {
        channel: 'chrome',
        headless: !visible,
        chromiumSandbox: true,
        viewport: null,
        acceptDownloads: false,
        timeout: 20000,
      });
      this.visible = visible;
      this.context = context;
      context.on('close', () => {
        if (this.context === context) {
          this.context = undefined;
          this.page = undefined;
        }
      });
    }
    if (!this.page || this.page.isClosed()) {
      const p =
        this.context.pages().find((p) => allowed(p.url())) ||
        this.context.pages().find((p) => p.url() === 'about:blank') ||
        (await this.context.newPage());
      if (!allowed(p.url())) await p.goto(home, { waitUntil: 'domcontentloaded', timeout: 30000 });
      this.page = p;
    }
    if (visible) await this.page.bringToFront();
    return this.page;
  }
  async dispose() {
    await this.pending;
    await this.context?.close().catch(() => {});
  }
}
