const { test, after, before } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
const { allowed, chat } = require('../out/browser');
let browser;
before(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true, chromiumSandbox: true });
});
after(async () => browser?.close());
async function fixture(t, editor = '<textarea aria-label="Message"></textarea>') {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<main aria-label="Chat messages">
 <div data-message-author-role="assistant">Old reply</div></main>${editor}
 <button aria-label="Send message" onclick="send()">Send</button>
 <script>function send(){
 const box=document.querySelector('textarea,[contenteditable]');
 const value=box.value||box.innerText;
 const add=(role,text)=>{let e=document.createElement('div');e.dataset.messageAuthorRole=role;e.innerText=text;document.querySelector('main').append(e);return e};
 add('user',value); const msg=add('assistant','First');setTimeout(()=>msg.innerText='Final',800)
 }</script>`,
    }),
  );
  await page.goto('https://muse.ai/');
  return page;
}
test('only HTTPS Muse destinations', () => {
  assert(allowed('https://muse.ai/chat'));
  for (const url of [
    'https://muse.ai.fake.com',
    'http://muse.ai',
    'https://muse.ai:123',
    'https://muse.ai@fake.com',
    'file:///a',
  ])
    assert(!allowed(url));
});
test('receives only the new reply including updates', async (t) => {
  const p = await fixture(t);
  const events = [];
  await chat(p, 'a\nb', new AbortController().signal, (...event) => events.push(event));
  assert.deepEqual(events, [
    ['user', 'a\nb'],
    ['reply', 'First'],
    ['reply', 'Final'],
  ]);
});
test('stops waiting in a contenteditable chat', async (t) => {
  const p = await fixture(t, '<div contenteditable="true" aria-label="Message"></div>');
  const ac = new AbortController();
  await assert.rejects(
    chat(p, 'ping', ac.signal, () => ac.abort()),
    { name: 'AbortError' },
  );
  assert.equal(await p.locator('[data-message-author-role=user]').innerText(), 'ping');
});
test('protect existing draft', async (t) => {
  const p = await fixture(t, '<textarea aria-label="Message">draft</textarea>');
  await assert.rejects(
    chat(p, 'ping', new AbortController().signal, () => {}),
    /draft/,
  );
  assert.equal(await p.locator('textarea').inputValue(), 'draft');
});
test('no automatic submission on sign-in page', async (t) => {
  const p = await fixture(t, '<input type="password">');
  await assert.rejects(
    chat(p, 'ping', new AbortController().signal, () => {}),
    /Message field/,
  );
});

test('browser agent creates and tests a file, then returns a summary', async (t) => {
  const fs = require('node:fs'),
    path = require('node:path'),
    os = require('node:os');
  const { Workspace } = require('../out/workspace');
  const { agent } = require('../out/agent');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-loop-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const p = await fixture(t);
  await p.evaluate((exe) => {
    let index = 0;
    window.send = () => {
      const box = document.querySelector('textarea');
      const value = box.value;
      box.value = '';
      const id = value.match(/"id":"([a-f0-9]+)"/)[1];
      const action = [
        { action: 'create', path: 'hello.js', content: 'console.log("hello")' },
        { action: 'run', args: [exe, 'hello.js'] },
        { action: 'done', summary: value.includes('hello') ? 'verified' : 'missing' },
      ][index++];
      for (const [role, text] of [
        ['user', value],
        ['assistant', JSON.stringify({ id, ...action })],
      ]) {
        const el = document.createElement('div');
        el.dataset.messageAuthorRole = role;
        el.innerText = text;
        document.querySelector('main').append(el);
      }
    };
  }, process.execPath);
  const signal = AbortSignal.timeout(25000);
  const reviews = [];
  const result = await agent(
    new Workspace(root),
    'agent',
    'Make hello.js and run it',
    {
      check() {},
      changed() {},
      note() {},
      diagnostics() {
        return '';
      },
      review: async (label, body, button) => {
        reviews.push(button);
        return true;
      },
      turn: async (prompt, step, id) => {
        let reply = '';
        await chat(
          p,
          prompt,
          signal,
          (kind, value) => {
            if (kind === 'reply') reply = value;
          },
          id,
        );
        return reply;
      },
    },
    signal,
  );
  assert.equal(result, 'verified');
  assert.deepEqual(reviews, ['Approve', 'Run once']);
  assert.equal(fs.readFileSync(path.join(root, 'hello.js'), 'utf8'), 'console.log("hello")');
});
test('sidebar defaults to Chat and holds approvals for explicit clicks', async (t) => {
  const fs = require('node:fs');
  const html = fs
    .readFileSync('src/extension.ts', 'utf8')
    .split('<body>')[1]
    .split('<script nonce=')[0];
  const p = await browser.newPage();
  t.after(() => p.close());
  await p.setContent(html);
  await p.evaluate(() => {
    window.events = [];
    window.acquireVsCodeApi = () => ({
      getState() {},
      setState() {},
      postMessage: (m) => window.events.push(m),
    });
  });
  await p.addScriptTag({ path: 'media/chat.js' });
  assert.equal(await p.locator('#mode').inputValue(), 'chat');
  await p.selectOption('#mode', 'turbo');
  assert.match(await p.locator('#hint').innerText(), /No prompts/);
  await p.fill('#input', 'turbo test');
  await p.click('#send');
  assert.equal(await p.evaluate(() => events.pop().mode), 'turbo');
  await p.selectOption('#mode', 'agent');
  assert.equal(await p.locator('#limit').inputValue(), '0');
  await p.selectOption('#limit', 'custom');
  await p.fill('#count', '37');
  await p.fill('#input', 'test');
  await p.click('#send');
  assert.deepEqual(await p.evaluate(() => events.at(-1)), {
    type: 'send',
    text: 'test',
    mode: 'agent',
    limit: 37,
  });
  await p.evaluate(() => {
    window.postMessage({ type: 'busy', busy: true }, '*');
    window.postMessage(
      { type: 'review', label: 'test', id: 'one', body: '<b>debug</b>', button: 'Approve' },
      '*',
    );
  });
  await p.waitForSelector('#review button');
  await p.evaluate(() =>
    window.postMessage(
      {
        type: 'progress',
        state: {
          steps: 1,
          chars: 400,
          task: 'build',
          mode: 'agent',
          plan: ['Compile', 'Check'],
          current: 1,
          complete: false,
        },
      },
      '*',
    ),
  );
  await p.waitForSelector('#stats');
  assert.match(await p.locator('#stats').innerText(), /~100 tokens/);
  assert.match(await p.locator('#checklist').innerText(), /✓ Compile/);
  assert.equal(await p.locator('#review pre').innerText(), '<b>debug</b>');
  assert.equal(await p.locator('#mode').isDisabled(), true);
  assert.equal(await p.evaluate(() => events.length), 2);
  await p.getByText('Approve', { exact: true }).click();
  assert.deepEqual(await p.evaluate(() => events.at(-1)), { type: 'approve', id: 'one' });
});
test('waits for a delayed Muse composer and sends once', async (t) => {
  const p = await fixture(t, '<section></section>');
  await p.evaluate(() =>
    setTimeout(
      () =>
        (document.querySelector('section').innerHTML =
          '<textarea aria-label="Message"></textarea>'),
      650,
    ),
  );
  await chat(p, 'delayed', new AbortController().signal, () => {});
  assert.equal(await p.locator('[data-message-author-role=user]').count(), 1);
});
test('can stop while the composer is loading', async (t) => {
  const p = await fixture(t, '<section></section>');
  await assert.rejects(
    chat(p, 'test', AbortSignal.timeout(375), () => {}),
    { name: 'AbortError' },
  );
  assert.equal(await p.locator('[data-message-author-role=user]').count(), 0);
});
test('background profile runs in real headless Chrome and reopens after disposal', async (t) => {
  const fs = require('node:fs'),
    path = require('node:path'),
    os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-bg-'));
  const { BrowserSession } = require('../out/browser');
  const session = new BrowserSession(dir);
  const launch = chromium.launchPersistentContext.bind(chromium);
  const flags = [];
  t.mock.method(chromium, 'launchPersistentContext', async (dir, opts) => {
    flags.push(opts.headless);
    const ctx = await launch(dir, opts);
    await ctx.route('**/*', (r) =>
      r.fulfill({ contentType: 'text/html', body: '<textarea aria-label="Message"></textarea>' }),
    );
    return ctx;
  });
  t.after(async () => {
    await session.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const first = await session.open();
  assert.equal(first.url(), 'https://muse.ai/');
  assert.equal(await session.open(false), first);
  await session.dispose();
  assert.ok(first.isClosed());
  const second = await session.open(false);
  assert.equal(second.url(), 'https://muse.ai/');
  assert.deepEqual(flags, [true, true]);
});
test('works with aria-placeholder Ask Muse and ignores a hidden duplicate editor', async (t) => {
  const p = await fixture(
    t,
    '<textarea aria-placeholder="Ask Muse"></textarea><div contenteditable="true" aria-label="Message" aria-hidden="true">untouched</div>',
  );
  await chat(p, 'unique', new AbortController().signal, () => {});
  assert.equal(await p.locator('[data-message-author-role=user]').innerText(), 'unique');
  assert.equal(await p.locator('[aria-hidden=true]').innerText(), 'untouched');
});
test('waits through editor replacement on startup without sending twice', async (t) => {
  const p = await fixture(t);
  await p.evaluate(() => {
    setTimeout(() => document.querySelector('textarea').remove(), 120);
    setTimeout(
      () =>
        document.body.insertAdjacentHTML('beforeend', '<textarea aria-label="Message"></textarea>'),
      400,
    );
  });
  await chat(p, 'remount', new AbortController().signal, () => {});
  assert.equal(
    await p
      .locator('[data-message-author-role=user]')
      .allInnerTexts()
      .then((a) => a.join()),
    'remount',
  );
});
test('ignores duplicate Message covered by aria-hidden', async (t) => {
  const p = await fixture(
    t,
    '<textarea aria-label="Message"></textarea><div aria-hidden="true"><textarea aria-label="Message"></textarea></div>',
  );
  await chat(p, 'test', new AbortController().signal, () => {});
  assert.equal(await p.locator('[data-message-author-role=user]').innerText(), 'test');
});
test('allows a pause between JSON chunks', async (t) => {
  const p = await fixture(t);
  await p.evaluate(() => {
    window.send = () => {
      const main = document.querySelector('main');
      main.innerHTML =
        '<div data-message-author-role="user">test</div><div data-message-author-role="assistant"></div>';
      main.lastElementChild.innerText = '{"id":"1",';
      setTimeout(() => (main.lastElementChild.innerText += '"action":"done"}'), 3500);
    };
  });
  let reply;
  await chat(p, 'test', new AbortController().signal, (kind, value) => {
    if (kind === 'reply') reply = value;
  });
  assert.equal(JSON.parse(reply).action, 'done');
});
test('matches a tool reply when Muse collapses the prompt and adds button labels', async (t) => {
  const p = await fixture(t);
  await p.evaluate(() => {
    window.send = () => {
      const main = document.querySelector('main');
      main.innerHTML =
        '<div data-message-author-role="user">IDE request 1234567890abcdef more…</div><div data-message-author-role="assistant"><pre></pre><button>Copy</button></div>';
      main.querySelector('pre').innerText = JSON.stringify({
        id: '1234567890abcdef',
        action: 'list',
        path: '.',
      });
    };
  });
  let reply;
  await chat(
    p,
    'IDE request 1234567890abcdef\n' + 'long prompt '.repeat(400),
    AbortSignal.timeout(7000),
    (kind, value) => {
      if (kind === 'reply') reply = value;
    },
    '1234567890abcdef',
  );
  assert.equal(JSON.parse(reply).action, 'list');
});
test('matches the current turn when Muse removes the user bubble', async (t) => {
  const p = await fixture(t);
  await p.evaluate(() => {
    window.send = () => {
      const main = document.querySelector('main');
      main.innerHTML = '<div data-message-author-role="assistant"></div>';
      main.lastElementChild.innerText = JSON.stringify({
        id: '1234567890abcdef',
        action: 'done',
        summary: 'ok',
      });
    };
  });
  let reply;
  await chat(
    p,
    'IDE request 1234567890abcdef\ntask',
    AbortSignal.timeout(7000),
    (kind, value) => {
      if (kind === 'reply') reply = value;
    },
    '1234567890abcdef',
  );
  assert.equal(JSON.parse(reply).summary, 'ok');
});
test('stable complete action resolves even if Stop lingers', async (t) => {
  const p = await fixture(t);
  await p.evaluate(() => {
    window.send = () => {
      document.querySelector('main').innerHTML =
        '<button>Stop</button><div data-message-author-role="assistant"></div>';
      document.querySelector('main').lastElementChild.innerText = JSON.stringify({
        id: '1234567890abcdef',
        action: 'done',
        summary: 'ok',
      });
    };
  });
  let reply;
  await chat(
    p,
    'IDE request 1234567890abcdef\ntask',
    AbortSignal.timeout(8500),
    (kind, value) => {
      if (kind === 'reply') reply = value;
    },
    '1234567890abcdef',
  );
  assert.equal(JSON.parse(reply).summary, 'ok');
});
