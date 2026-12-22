import { chromium, BrowserContext, Page } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const home = 'https://muse.ai/';
export function allowed(url:string): boolean {
  try { return ['https://muse.ai','https://www.muse.ai'].includes(new URL(url).origin); }
  catch { return false; }
}

// Only visible chat UI is used. Never read account storage or private endpoints.
function uiBound({action,prompt}: {action:string,prompt:string}) {
  if (!['https://muse.ai','https://www.muse.ai'].includes(location.origin))
    throw Error('Return to Muse.ai to continue.');
  const visible = (el:Element) => !!el.getClientRects().length && !el.closest('[aria-hidden="true"]');
  const all = (selector:string) => Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(visible);
  const editors = all('textarea, [contenteditable="true"], [role="textbox"]').filter(el =>
    el.matches('textarea,[contenteditable="true"]') &&
    /message|ask muse|chat with|send a prompt/i.test([el.ariaLabel,el.getAttribute('placeholder'),el.getAttribute('data-placeholder'),el.getAttribute('aria-placeholder')].join(' ')));
  const buttons = all('button,[role="button"]');
  const name = (el:HTMLElement) => (el.ariaLabel || el.title || el.innerText || '').trim();
  const stopping = buttons.some(b=>/^stop( generating| response| replying| generation| task)?$/i.test(name(b)));
  if(action==='send'){
    if(editors.length!==1 || stopping)throw Error('Wait until the Muse chat is ready.');
    const box=editors[0];
    const value=()=>box instanceof HTMLTextAreaElement?box.value:box.innerText;
    if(value().trim().replace(/\r/g,'')!==prompt.trim().replace(/\r/g,''))throw Error('Check the draft in Chrome. It was not sent.');
    const send=buttons.filter(b=>/^send( message| prompt| to muse)?$/i.test(name(b)) && !b.matches(':disabled,[aria-disabled="true"]'));
    if(send.length!==1)throw Error('Could not identify Send. Your draft is in Chrome.');
    send[0].click();
  }
  const area = document.querySelector('[aria-label="Chat messages"]') || document.querySelector('[role="log"]') || document.querySelector('main') || document.body;
  const role = Array.from(area.querySelectorAll<HTMLElement>('[data-message-author-role], [data-role="assistant"],[data-role="user"],[aria-label^="Assistant message"],[aria-label^="User message"]')).filter(visible);
  let messages = role.map(e=>e.innerText.trim() || e.ariaLabel || '');
  // Muse also renders plain message bubbles beside a More options control.
  const bubbles = buttons.filter(b=>area.contains(b)&&/^more options$/i.test(name(b))).map(b=>{
    let p=b.parentElement;
    for(let n=0;p && p!==area && n<5;n++,p=p.parentElement){
      const text=p.innerText.trim();
      if(text && text!=='More options')return text;
    }
    return '';
  }).filter(Boolean);
  if(bubbles.length)messages=bubbles;
  return {ready:editors.length===1, stopping, messages:messages.slice(-12)};
}

export async function chat(page:Page,text:string,signal:AbortSignal,emit:(kind:string,t:string)=>void){
  if(!allowed(page.url()))throw Error('Sign in on Muse.ai in the browser window first.');
  const before=await page.evaluate(uiBound,{action:'check',prompt:''});
  if(!before.ready || before.stopping)throw Error('Open the Muse chat in Chrome and wait for the Message field.');
  const box=page.locator('textarea:visible, [contenteditable="true"]:visible').and(page.locator(
    '[aria-label*="message" i],[placeholder*="message" i],[data-placeholder*="message" i],[aria-placeholder*="message" i],[placeholder*="ask muse" i],[aria-label*="ask muse" i],[aria-label*="chat with" i],[aria-label*="send a prompt" i]'));
  if(await box.count()!==1)throw Error('Select one chat in the Muse window.');
  signal.throwIfAborted();
  await box.evaluate((el,content)=>{
    if(!['https://muse.ai','https://www.muse.ai'].includes(location.origin))throw Error('Return to Muse.ai.');
    const editor=el as HTMLElement;
    const value=el instanceof HTMLTextAreaElement?el.value:editor.innerText;
    if(value.trim())throw Error('The browser already contains a draft. Send or clear it first.');
    editor.focus();
    if(!document.execCommand('insertText',false,content))throw Error('Could not enter the message.');
  },text,{timeout:3000});
  await sleep(260,undefined,{signal});
  await page.evaluate(uiBound,{action:'send',prompt:text});
  emit('user',text);
  const start=Date.now();
  let last='',changed=0;
  const norm=(s:string)=>s.replace(/\s+/g,' ').trim().replace(/^(You|User message): /i,'');
  while(Date.now()-start<300000){
    await sleep(550,undefined,{signal});
    if(page.isClosed()||!allowed(page.url()))throw Error('The Muse tab closed or navigated away.');
    const state=await page.evaluate(uiBound,{action:'read',prompt:''});
    signal.throwIfAborted();
    const index=state.messages.map(norm).lastIndexOf(norm(text));
    if(index<0||state.messages.join('\n')===before.messages.join('\n'))continue;
    const answer=state.messages.slice(index+1).join('\n\n').replace(/^Assistant message:\s*/i,'').trim();
    if(!answer)continue;
    if(answer!==last){last=answer;changed=Date.now();emit('reply',answer);}
    if(!state.stopping && Date.now()-changed>2200)return;
  }
  throw Error('No completed reply detected. Check the browser before resending.');
}

export class BrowserSession {
  private context?:BrowserContext;
  private page?:Page;
  private opening?:Promise<Page>;
  constructor(private readonly directory:string){}
  async open(focus=true):Promise<Page>{
    if(!this.opening)this.opening=this.ensure().finally(()=>{this.opening=undefined;});
    const p=await this.opening;
    if(focus)await p.bringToFront();
    return p;
  }
  private async ensure(){
    if(!this.context){
      await mkdir(this.directory,{recursive:true,mode:0o700});
      const context=await chromium.launchPersistentContext(this.directory,{
        channel:'chrome',headless:false,chromiumSandbox:true,viewport:null,acceptDownloads:false,
        timeout:20000
      });
      this.context=context;
      context.on('close',()=>{if(this.context===context){this.context=undefined;this.page=undefined;}});
    }
    if(!this.page || this.page.isClosed()){
      const p=this.context.pages().find(p=>allowed(p.url())) || this.context.pages().find(p=>p.url()==='about:blank') || await this.context.newPage();
      if(!allowed(p.url()))await p.goto(home,{waitUntil:'domcontentloaded',timeout:30000});
      this.page=p;
    }
    return this.page;
  }
  async dispose(){
    await this.opening?.catch(()=>{});
    await this.context?.close().catch(()=>{});
  }
}
