import {flushSync} from 'react-dom';
import {ReadingSurface} from '../../functions/shared/reading-surface.tsx';
import {mount} from '../../packages/sdk/src/framework.tsx';

const word='needle ',hiddenCount=240,visibleCount=10_200;
const foldedWord='folded token ',foldedCount=12_000;
const visibilityQuery='visibility needle';
function View(){
  return <>
    <input id="origin" data-initial-focus aria-label="Synthetic initial field"/>
    <input id="alternate" aria-label="Alternate editor"/>
    <details id="named-initial" name="reader-fixture" open><summary>Initially open peer outside the reader</summary></details>
    <ReadingSurface>
      <details id="folded"><summary>Folded group</summary><p id="folded-hits">{word.repeat(hiddenCount)}</p></details>
      <p id="invisible-hits" style={{visibility:'hidden'}}>{word.repeat(hiddenCount)}</p>
      <p id="visible-hits">{word.repeat(visibleCount)}</p>
      <details id="folded-dense"><summary>Dense folded group</summary><p id="folded-dense-hits">{foldedWord.repeat(foldedCount)}</p></details>
      <p style={{visibility:'hidden'}}>{visibilityQuery}<span id="visible-override" style={{visibility:'visible'}}>{visibilityQuery}</span>{visibilityQuery}</p>
      <p style={{visibility:'collapse'}}>{visibilityQuery}</p>
      <p>left<span style={{visibility:'hidden'}}>invisible gap</span>right</p>
      <details id="named-result" name="reader-fixture">
        <summary id="named-summary">Named group <button id="summary-button" type="button">Not a disclosure toggle</button></summary>
        <p id="cross-start">across <em id="cross-end">inline</em> formatting</p>
      </details>
      <div id="edits">
        <p id="first">final query</p><p id="second">final query</p><p id="third">final query</p>
        <p>superseded query</p>
      </div>
    </ReadingSurface>
  </>;
}

function check(condition:unknown,message:string):asserts condition{
  if(!condition)throw new Error(message);
}
function element<T extends Element=HTMLElement>(selector:string){
  const node=document.querySelector<T>(selector);
  check(node,`Missing fixture element: ${selector}`);
  return node;
}
const input=()=>element<HTMLInputElement>('[data-reading-find-input]');
const findInput=()=>document.querySelector('[data-reading-find-input]');
const trigger=()=>element<HTMLButtonElement>('[data-reading-find] > button');
const status=()=>document.querySelector('[data-reading-find-status]')?.textContent;
const ordinary=()=>Array.from(CSS.highlights.get('cc-find')??[]);
const active=()=>Array.from(CSS.highlights.get('cc-find-current')??[]);
const details=(id:string)=>element<HTMLDetailsElement>(`#${id}`);
const folded=()=>details('folded');
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
async function waitFor(condition:()=>boolean,label:string){
  const deadline=performance.now()+5_000;
  while(!condition()){
    check(performance.now()<deadline,`${label}: status was ${JSON.stringify(status())}`);
    await sleep(10);
  }
}
const waitStatus=(expected:string)=>waitFor(()=>status()===expected,`Expected ${JSON.stringify(expected)}`);
function query(text:string){
  const field=input();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,text);
  flushSync(()=>field.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:text})));
}
function key(key:string,shiftKey=false){
  flushSync(()=>input().dispatchEvent(new KeyboardEvent('keydown',{key,shiftKey,bubbles:true,cancelable:true})));
}
function expectPending(){
  check(status()==='Finding…',`Expected a pending search, got ${JSON.stringify(status())}`);
  check(!ordinary().length&&!active().length,'Old highlights must be cleared while a search is pending');
  check([...document.querySelectorAll<HTMLButtonElement>('[data-reading-find] > button')].slice(1).every(button=>button.disabled),
    'Match buttons must be disabled while a search is pending');
}
function expectActive(parent:string,offset=0){
  const ranges=active();
  check(ranges.length===1,`Expected one current highlight, got ${ranges.length}`);
  const [range]=ranges;
  check(range instanceof Range&&range.startContainer.parentElement?.id===parent&&range.startOffset===offset&&range.getClientRects().length,
    `Expected a laid-out current range in #${parent} at ${offset}, got #${range.startContainer.parentElement?.id} at ${range.startOffset}`);
  return range;
}

async function testRequestCancellation(){
  const find=window.commandCenterHost.readingFind;
  const open=(id:string)=>find('root','root','open',id);
  const cancel=(id:string)=>find('root','root','cancelOpen',id);
  const dismiss=()=>find('root','root','dismiss');
  const origin=element('#origin'),alternate=element('#alternate');

  check(open('first')&&document.activeElement===input(),'Native open must focus the actual Find field');
  check(!find('root','wrong-token','cancelOpen','first')&&!cancel('other')&&document.activeElement===input(),
    'A stale transition or wrong request must not cancel Find');
  check(cancel('first')&&!findInput()&&document.activeElement===origin&&!cancel('first'),
    'The owning request cancels once and restores focus while Find still owns it');

  check(open('moved-focus'),'Find must open for a new request');
  alternate.focus();
  check(cancel('moved-focus')&&!findInput()&&document.activeElement===alternate,
    'Cancel must not steal focus from the editor the user moved to');

  check(open('superseded')&&open('refocus'),'A second request can refocus the existing Find');
  check(!cancel('superseded')&&!cancel('refocus')&&document.activeElement===input(),
    'Neither the older request nor a refocus may close the existing Find');
  check(dismiss()&&document.activeElement===alternate,'Normal dismissal restores the original editor');

  check(open('closed-inline'),'Find must open again');
  // Ownership changes immediately, even if React never commits the closed state.
  flushSync(()=>{trigger().click();trigger().click();});
  check(!cancel('closed-inline')&&findInput(),'An inline reopen is independent of the old native request');
  query('final query');
  await waitStatus('3 matches');
  // React can batch both clicks into a single commit without an intermediate closed panel.
  flushSync(()=>{trigger().click();trigger().click();});
  check(input().value===''&&document.activeElement===input()&&status()==='',
    'A batched close and reopen must clear the old query and focus the fresh Find field');
  query('final query');
  await waitStatus('3 matches');
  alternate.focus();
  input().disabled=true;
  check(!open('cannot-refocus')&&!cancel('cannot-refocus')&&input().value==='final query'&&document.activeElement===alternate,
    'A failed refocus must not close, clear or claim an existing reader');
  input().disabled=false;
  check(dismiss(),'Dismissal still works after a failed refocus');

  check(open('user-edit'),'Find must open for user input');
  query('final query');
  check(!cancel('user-edit')&&input().value==='final query','Cancellation must not discard a query the user has started');
  check(dismiss(),'The user can still close Find');
  origin.focus();
}

Object.assign(window,{async runReadingSurfaceRegression(){
  check(CSS.highlights&&typeof Highlight==='function','WebKit CSS highlights are required; this test does not skip');
  let ready=false;
  Object.defineProperty(window,'webkit',{value:{messageHandlers:{commandCenter:{postMessage(message:{kind:string}){
    if(message.kind==='viewReady')ready=true;
    if(message.kind==='error')throw new Error(JSON.stringify(message));
  }}}}});
  // The detached WKWebView doesn't get a display frame. Substitute one scheduling
  // callback so the actual framework can admit the fixture entry.
  const frame=requestAnimationFrame;
  window.requestAnimationFrame=callback=>window.setTimeout(()=>callback(performance.now()),0);
  try{
    flushSync(()=>mount({mnemonic:'READTEST',title:'Reader fixture',prepare:()=>({}),View},''));
    await waitFor(()=>ready,'Expected framework readiness');
  }finally{window.requestAnimationFrame=frame;}
  window.commandCenterHost.handoff([],'root');
  window.commandCenterHost.activate('root');
  await testRequestCancellation();
  flushSync(()=>trigger().click());
  check(document.activeElement===input(),'Find must focus its input');
  check(input().getAttribute('autocorrect')==='off'&&input().getAttribute('autocapitalize')==='off',
    'Find must not autocorrect or capitalize literal search terms');

  // More than a full paint budget of each hidden kind precedes the visible text.
  // Closed details remain searchable; invisible hits must not consume highlight slots.
  query(word.trim());
  expectPending();
  await waitStatus('10,000+ matches');
  const ranges=ordinary();
  check(!folded().open&&!active().length,'Counting must not reveal or select a match');
  check(ranges.length===200&&ranges.every((range,i)=>range.startContainer.parentElement?.id==='visible-hits'&&
    range.startOffset===i*word.length&&range.toString()===word.trim()),'Expected the first 200 visible ranges, not any folded or invisible range');
  key('Enter',true);
  await waitStatus('10000 of 10,000+');
  const last=expectActive('visible-hits',(10_000-hiddenCount-1)*word.length);
  check(ordinary().length===200&&ordinary().every(range=>range.startOffset!==last.startOffset),
    'The current range outside the ordinary paint cap must paint separately');
  key('Enter');
  await waitStatus('1 of 10,000+');
  check(folded().open,'Stepping to a folded match must reveal it');
  expectActive('folded-hits');

  // Count 12,000 folded hits without revealing them, then step to the cap.
  query(foldedWord.trim());
  await waitStatus('10,000+ matches');
  check(!details('folded-dense').open&&!ordinary().length&&!active().length,'Folded-only matches must not paint before reveal');
  key('Enter',true);
  await waitStatus('10000 of 10,000+');
  expectActive('folded-dense-hits',(10_000-1)*foldedWord.length);

  // Invisible text is excluded, but an explicitly visible child can still match.
  query(visibilityQuery);
  await waitStatus('1 match');
  check(ordinary().length===1&&ordinary()[0].startContainer.parentElement?.id==='visible-override',
    'Only the child overriding inherited visibility should paint');
  key('Enter');
  await waitStatus('1 of 1');
  expectActive('visible-override');
  query('leftright');
  await waitStatus('0 matches');

  // Replacement discards an old queued step, but replays both steps for the final query.
  query('superseded query');
  expectPending();
  key('Enter');
  query('final query');
  expectPending();
  key('Enter');
  key('Enter');
  expectPending();
  await waitStatus('2 of 3');
  expectActive('second');

  // Step in the same task as a DOM mutation, before MutationObserver delivery.
  // The corrected index should retain the selected range and step from its new position.
  const added=document.createElement('p');
  added.textContent='final query';
  element('#edits').prepend(added);
  key('Enter');
  expectPending();
  await waitStatus('4 of 4');
  expectActive('third');

  query(word.trim());
  key('Enter');
  expectPending();
  key('Escape');
  check(!findInput()&&!folded().open&&!details('folded-dense').open&&document.activeElement===element('#origin'),
    'Dismissal must restore the folded group and prior focus');
  flushSync(()=>trigger().click());
  // Let a pending search run if dismissal failed to cancel it. Reopening must start empty.
  await sleep(400);
  check(input().value===''&&status()===''&&!ordinary().length&&!active().length&&!folded().open,
    'Dismissed work must not leak into a fresh Find');

  // A closed match can span inline elements. Revealing it closes the named peer,
  // even outside the reader, and a summary's button must not take over that state.
  async function revealNamedMatch(){
    query('across inline');
    await waitStatus('1 match');
    check(details('named-initial').open&&!details('named-result').open&&!ordinary().length&&!active().length,
      'Counting an inline-spanning match must not open or paint the named disclosure');
    key('Enter');
    await waitStatus('1 of 1');
    check(!details('named-initial').open&&details('named-result').open,'Reveal must open the matching disclosure and close its named peer');
    const range=expectActive('cross-start');
    check(range.endContainer.parentElement?.id==='cross-end'&&range.endOffset===6&&range.toString()==='across inline',
      'Current range must span both inline text nodes');
  }
  await revealNamedMatch();
  flushSync(()=>element('#summary-button').click());
  check(details('named-result').open,'The button inside the summary must not toggle the disclosure');
  key('Escape');
  check(details('named-initial').open&&!details('named-result').open,'Dismissal must restore both named disclosures');

  flushSync(()=>trigger().click());
  await revealNamedMatch();
  // Close and reopen before observer delivery; neither the final state nor a
  // coalesced toggle event alone tells us ownership changed.
  element('#named-summary').click();
  check(!details('named-result').open,'Activating the summary must close the disclosure');
  element('#named-summary').click();
  check(details('named-result').open,'Activating the summary again must reopen the disclosure');
  key('Escape');
  check(!details('named-initial').open&&details('named-result').open,'Dismissal must preserve deliberate changes to the named group');
  window.commandCenterHost.dispose();
  return true;
}});
