import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const usage=`Usage: node scripts/test-retained-navigation-browser.mjs \\
  --dist <built dist with toolchain/runtime> --playwright-core <preinstalled package directory> \\
  --chromium <preinstalled Chromium headless executable> [--legacy-runtime]

Runs the built SDK in separate browser documents, with a simulated host bridge and
synthetic owner replies. Scratch profile and intercepted fixture requests only;
no network server, backend, app launch, pack installation, or native coverage.
Default checks retained navigation and link capabilities independently, including
older Shells and trusted source-link context menu requests.
With --legacy-runtime, pass an edf059fd build as --dist instead to test only
that runtime's local Back wire.`;
const {values}=parseArgs({options:{dist:{type:'string'},'playwright-core':{type:'string'},chromium:{type:'string'},'legacy-runtime':{type:'boolean'},help:{type:'boolean'}}});
const origin='https://commandcenter-fixture.invalid';
const fixtureUI=new URL('../tests/fixtures/retained-navigation-ui.mjs',import.meta.url);

async function fixtureAssets(dist){
  const runtime=await realpath(path.join(dist,'toolchain/runtime'));
  const browserRoot=await realpath(path.join(runtime,'browser'));
  const manifest=JSON.parse(await readFile(path.join(runtime,'runtime.json'),'utf8'));
  assert.equal(manifest.apiEpoch,1,'retained navigation is additive to epoch 1');
  assert.match(manifest.fingerprint,/^[a-f0-9]{64}$/);
  const prefix=`/runtime/${manifest.fingerprint}/`;
  const imports=Object.fromEntries(Object.entries(manifest.imports).map(([id,file])=>{
    assert.match(file,/^browser\/[\w-]+\.js$/);
    return [id,prefix+file];
  }));
  const fixture=await readFile(fixtureUI),nonce=randomUUID();
  const shell='<!doctype html><meta charset="utf-8"><title>Synthetic retained navigation</title><input id="command" aria-label="Simulated command">';
  const documentHTML=`<!doctype html><meta charset="utf-8"><title>Synthetic function document</title>
    <script type="importmap" nonce="${nonce}">${JSON.stringify({imports})}</script>
    <link rel="stylesheet" href="${prefix}browser/style.css">
    <div id="root"></div><script type="module" src="/fixture.mjs"></script>`;
  async function respond(route){
    const request=route.request(),url=new URL(request.url());
    assert.equal(url.origin,origin,'unexpected request outside the synthetic origin');
    assert.equal(request.method(),'GET');
    const {pathname}=url;
    const send=(body,type)=>route.fulfill({body,headers:{
      'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
      'Content-Security-Policy':`default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; frame-src 'self'; frame-ancestors 'self'`,
    }});
    if(pathname==='/')return send(shell,'text/html; charset=utf-8');
    if(pathname==='/function')return send(documentHTML,'text/html; charset=utf-8');
    if(pathname==='/fixture.mjs')return send(fixture,'text/javascript');
    if(pathname==='/favicon.ico')return route.fulfill({status:204});
    assert(pathname.startsWith(prefix+'browser/'));
    const file=await realpath(path.join(runtime,pathname.slice(prefix.length)));
    assert(file.startsWith(browserRoot+path.sep));
    const type={'.js':'text/javascript','.css':'text/css','.map':'application/json'}[path.extname(file)];
    assert(type);
    return send(await readFile(file),type);
  }
  return {respond,fingerprint:manifest.fingerprint};
}

async function openDocument(page,id,role,tail,{retainedNavigation=true,openBrowser=true,sourceMenu=false}={}){
  await page.evaluate(({id,role,tail,retainedNavigation,openBrowser,sourceMenu})=>{
    const iframe=document.createElement('iframe');
    iframe.id=id;
    iframe.title=id;
    iframe.width='760';iframe.height='490';
    const query=new URLSearchParams({role,tail});
    if(retainedNavigation)query.set('retainedNavigation','1');
    if(openBrowser)query.set('openBrowser','1');
    if(sourceMenu)query.set('sourceMenu','1');
    iframe.src='/function?'+query;
    document.body.append(iframe);
  },{id,role,tail,retainedNavigation,openBrowser,sourceMenu});
  const element=await page.locator('#'+id).elementHandle();
  const frame=await element.contentFrame();
  assert(frame);
  await frame.waitForFunction(()=>window.fixture&&window.commandCenterHost);
  const bridge=(method,...args)=>frame.evaluate(({method,args})=>window.commandCenterHost[method](...args),{method,args});
  const probe=(method,...args)=>frame.evaluate(({method,args})=>window.fixture[method](...args),{method,args});
  const mark=()=>frame.evaluate(()=>window.fixture.messages.length);
  return {frame,bridge,probe,mark,
    entry:entryId=>frame.locator(`[data-entry-id=${JSON.stringify(entryId)}]`),
    visible:visible=>element.evaluate((iframe,visible)=>{iframe.hidden=!visible;iframe.inert=!visible;},visible),
    remove:()=>element.evaluate(iframe=>iframe.remove()),
    async message(start,expected){
      try{
        const found=await page.waitForFunction(({id,start,expected})=>{
          const messages=document.getElementById(id).contentWindow.fixture.messages;
          return messages.slice(start).find(message=>Object.entries(expected).every(([key,value])=>message[key]===value));
        },{id,start,expected});
        try{return await found.jsonValue();}finally{await found.dispose();}
      }catch(error){
        const recent=await frame.evaluate(()=>window.fixture.messages.slice(-8));
        throw new Error(`${id}: expected ${JSON.stringify(expected)} after message ${start}; recent bridge messages: ${JSON.stringify(recent)}`,{cause:error});
      }
    },
    async detached(entryId){
      await page.waitForFunction(({id,entryId})=>{
        const state=document.getElementById(id).contentWindow.fixture.inspect(entryId);
        return state&&state.attached===state.detached;
      },{id,entryId});
    },
    focusEvents:()=>frame.evaluate(()=>window.fixture.focus.length),
  };
}

async function expectText(locator,text){
  await locator.filter({hasText:new RegExp(`^${RegExp.escape(text)}$`)}).waitFor({state:'visible'});
}

function ready(doc,after,fields={}){
  return doc.message(after,{kind:'viewReady',renderOpportunity:'frame',visibility:'visible',...fields});
}

function frameCheckpoint(doc){
  return doc.frame.waitForFunction(()=>new Promise(resolve=>requestAnimationFrame(()=>setTimeout(()=>resolve(true),0))));
}

async function resume(doc,token,segments=[]){
  const args=token===undefined?[]:[token];
  await doc.bridge('handoff',segments,...args);
  await doc.bridge('activate',...args);
}

async function enter(doc,origin,tail){
  const start=await doc.mark();
  await doc.probe('act',origin,'local',tail);
  const request=await doc.message(start,{kind:'entryRequest',intent:'push',fromEntryId:origin});
  return admit(doc,start,request);
}

async function admit(doc,start,{entryId,transitionToken}){
  await doc.bridge('admitEntry',entryId);
  await ready(doc,start,{entryId,transitionToken});
  await resume(doc,transitionToken);
  return entryId;
}

async function localBack(doc,entryId){
  const start=await doc.mark();
  assert.equal(await doc.bridge('back'),true);
  assert.equal(await doc.bridge('back'),false,'Back acknowledges only one queued admission');
  return admit(doc,start,await doc.message(start,{kind:'entryRequest',intent:'back',entryId}));
}

async function draft(doc,id,value){
  await doc.entry(id).locator('[data-field=draft]').fill(value);
  await expectText(doc.entry(id).locator('[data-draft]'),value);
  assert.equal((await doc.probe('inspect',id)).focused,true);
}

async function ownerRead(doc,after,entryId){
  const request=await doc.message(after,{kind:'rpc',function:'SOURCE',operation:'snapshot',entryId});
  assert.deepEqual(request.input,{});
  assert.equal(request.transitionToken,undefined,'shared cache reads carry no UI grant');
  return request.id;
}

async function replyOwner(doc,entryId,requestId,value){
  await doc.bridge('reply',requestId,{ok:true,result:value});
  await expectText(doc.entry(entryId).locator('[data-owner]'),value);
}

async function assertNoTransition(doc,start,label){
  const transitions=await doc.frame.evaluate(start=>window.fixture.messages.slice(start).filter(message=>
    ['pushFunction','entryRequest','viewReady','rpc'].includes(message.kind)),start);
  assert.deepEqual(transitions,[],label);
}

async function checkOldShell(page){
  const source=await openDocument(page,'old-shell-source','SOURCE','source tail',{retainedNavigation:false,openBrowser:false});
  const {entryId:root}=await ready(source,0);
  await resume(source);
  const localStart=await source.mark();
  const local=await enter(source,root,'source local');
  await replyOwner(source,local,await ownerRead(source,localStart,local),'owner before unsupported push');
  await draft(source,local,'still editable');

  // The old Shell recognizes `refused`, but silently drops `pushFunction`.
  // Give no cross-function admission or refusal reply, even if the SDK posts a request.
  const attempt=await source.mark();
  await source.probe('act',local,'child','CHILD','ignored on this host');
  const warning='Opening another function requires a newer CommandCenter app.';
  await expectText(source.entry(local).getByRole('status'),warning);
  await source.message(attempt,{kind:'refused',entryId:local,message:warning});
  await assertNoTransition(source,attempt,'unsupported push does not post a navigation request');

  const refresh=await source.mark();
  await source.probe('act',local,'refresh');
  await replyOwner(source,local,await ownerRead(source,refresh,local),'owner after unsupported push');
  const save=await source.mark();
  await source.probe('startWrite',local,'write after unsupported push');
  const write=await source.message(save,{kind:'rpc',function:'SOURCE',operation:'save',entryId:local});
  await source.bridge('reply',write.id,{ok:true,result:'saved'});
  assert.deepEqual(await source.probe('writeResult','write after unsupported push'),{value:'saved'});
  await draft(source,local,'updated draft');
  const next=await enter(source,local,'local push still works');
  await localBack(source,local);
  assert.equal(await source.entry(next).count(),0);
  await expectText(source.entry(local).locator('[data-draft]'),'updated draft');
  await source.bridge('dispose');
  await source.remove();
}

async function checkSourceMenus(page){
  for(const sourceMenu of [false,true]){
    const doc=await openDocument(page,`source-menu-${sourceMenu}`,'LINKS','',{sourceMenu,openBrowser:!sourceMenu});
    const {entryId,transitionToken}=await ready(doc,0);
    const entry=doc.entry(entryId),link=name=>entry.locator(`[data-link=${name}]`);
    const selected=link('selected').locator('[data-menu-target=nested]');
    const editing=link('editing').getByRole('textbox');
    await doc.frame.evaluate(()=>{
      const fixture=window.fixture;
      fixture.contextMenus=[];
      document.addEventListener('contextmenu',event=>fixture.contextMenus.push({
        trusted:event.isTrusted,canceled:event.defaultPrevented,x:event.clientX,y:event.clientY,
      }));
    });
    async function menu(target,{trusted=true,canceled=false,url}={}){
      const start=await doc.mark();
      if(trusted)await target.click({button:'right'});
      else await target.dispatchEvent('contextmenu',{button:2,bubbles:true,cancelable:true});
      const {events,requests}=await doc.frame.evaluate(start=>({
        events:window.fixture.contextMenus.splice(0),
        requests:window.fixture.messages.slice(start).filter(({kind})=>['sourceMenu','openBrowser','openExternal','copySelection'].includes(kind)),
      }),start);
      assert.equal(events.length,1);
      const [event]=events;
      assert.equal(event.trusted,trusted);
      assert.equal(event.canceled,canceled);
      assert.deepEqual(requests,url?[{kind:'sourceMenu',entryId,transitionToken,url,x:event.x,y:event.y}]:[]);
      if(url)assert(event.x>0&&event.y>0,'the native menu receives the pointer position');
    }
    await menu(selected); // A trusted right-click before handoff uses the default menu.
    await resume(doc,transitionToken);
    await menu(selected,{trusted:false});
    await menu(selected,sourceMenu?{canceled:true,url:'https://link.invalid/selected?name=a%2Bb&n=2#detail'}:{});
    await menu(editing);
    await editing.fill('Still editable');
    assert.equal(await editing.inputValue(),'Still editable');
    await menu(link('editable-content'));
    await menu(link('non-editable-content').getByText('Non-editable link text'),sourceMenu?{canceled:true,url:'https://link.invalid/synthetic'}:{});
    await menu(link('ordinary'));
    await menu(link('custom-menu'),{canceled:true});
    await doc.bridge('pause');
    await menu(selected);
    await doc.bridge('dispose');
    await doc.remove();
  }
}

async function checkLinks(page){
  const unsupported='Opening links in the side panel requires a newer CommandCenter app.';
  const needsClick='not_ready: Open links with a fresh click once the function is interactive.';
  for(const [host,retainedNavigation,openBrowser,responds] of [
    ['pre-browser',false,false,false],
    ['legacy-browser',false,false,true],
    ['advertised-browser',false,true,true],
    ['retained-browser',true,true,true],
  ]){
    const source=await openDocument(page,host,'LINKS','',{retainedNavigation,openBrowser,sourceMenu:host==='retained-browser'});
    const {entryId,transitionToken}=await ready(source,0);
    await resume(source,transitionToken);
    const entry=source.entry(entryId),link=name=>entry.locator(`[data-link=${name}]`),error=entry.locator('[data-link-error]');
    const url='https://link.invalid/synthetic';
    const linkRequests=start=>source.frame.evaluate(start=>window.fixture.messages.slice(start)
      .filter(message=>message.kind==='openBrowser'||message.kind==='openExternal'),start);
    async function request(name,kind,token,options){
      const start=await source.mark();
      await link(name).click(options);
      const request=await source.message(start,{kind,entryId,url,transitionToken:token});
      assert.deepEqual(await linkRequests(start),[request]);
      return request.id;
    }

    // An untrusted DOM click must not substitute for a browser-generated click.
    const programmatic=await source.mark();
    await link('hook').evaluate(button=>button.click());
    await expectText(error,`hook: ${needsClick}`);
    assert.deepEqual(await linkRequests(programmatic),[]);

    const openStart=await source.mark(),notice=entry.locator('.entry-notice');
    const id=await request('default','openBrowser',transitionToken);
    if(responds){
      if(host==='advertised-browser'){
        // This late reply would miss the one-second deadline on an unadvertised host.
        await new Promise(resolve=>setTimeout(resolve,1250));
        assert.equal((await source.bridge('diagnostics')).deliveryWaiters,1);
      }
      await source.bridge('reply',id,{ok:true,result:null});
      assert.equal(await notice.count(),0,`${host} should open the side panel without a notice`);
    }else{
      // The pre-browser Shell ignores the request; the SDK must settle it without a fallback open.
      await expectText(notice,unsupported);
      assert.deepEqual((await linkRequests(openStart)).map(({kind})=>kind),['openBrowser']);
    }
    assert.equal((await source.bridge('diagnostics')).deliveryWaiters,0,`${host} must not leave a link waiter`);
    const meta=await request('default','openExternal',transitionToken,{modifiers:['Meta']});
    await source.bridge('reply',meta,{ok:true,result:null});
    const external=await request('external','openExternal',transitionToken);
    await source.bridge('reply',external,{ok:false,error:{code:'unavailable',message:'Synthetic opener refused'}});
    await expectText(error,'external: unavailable: Synthetic opener refused');
    assert.equal((await source.bridge('diagnostics')).deliveryWaiters,0);

    if(retainedNavigation&&openBrowser){
      const start=await source.mark();
      await source.probe('act',entryId,'child','CHILD');
      await source.message(start,{kind:'pushFunction',entryId,transitionToken});
      await source.bridge('cover');
      const token='link-return';
      await source.bridge('reveal',token);
      await ready(source,start,{entryId,transitionToken:token});
      await resume(source,token);
      const late=await source.mark();
      await link('old-hook').click();
      await expectText(error,`old hook: ${needsClick}`);
      assert.deepEqual(await linkRequests(late),[],'a fresh click cannot reactivate an old hook');
      const reopened=await request('hook','openBrowser',token);
      await source.bridge('reply',reopened,{ok:true,result:null});
    }
    await source.bridge('dispose');
    await source.remove();
  }
}

async function checkLegacyRuntime(page){
  const source=await openDocument(page,'legacy-source','SOURCE','source tail');
  const {entryId:root,transitionToken:rootToken}=await ready(source,0);
  assert.equal(await source.frame.evaluate(()=>typeof window.commandCenterHost.cover),'undefined','expected legacy runtime, not a current build');
  await resume(source,rootToken);
  await draft(source,root,'legacy root draft');
  const push=await source.mark();
  const local=await enter(source,root,'legacy local');
  assert.equal((await source.message(push,{kind:'entryRequest',entryId:local})).fromTransitionToken,undefined);
  const back=await source.mark();
  // Force callback-first delivery in the fake host: the actual old runtime returns
  // undefined even when it queued a valid tokenless-from entryRequest.
  const acknowledgement=await source.bridge('back');
  assert.equal(acknowledgement,undefined);
  const request=await source.message(back,{kind:'entryRequest',intent:'back',fromEntryId:local,entryId:root,depth:1});
  assert.equal(request.fromTransitionToken,undefined);
  assert.notEqual(request.transitionToken,rootToken);
  await admit(source,back,request);
  await expectText(source.entry(root).locator('[data-draft]'),'legacy root draft');
  assert.equal((await source.probe('inspect',root)).sameNode,true);
  assert.equal((await source.bridge('diagnostics')).depth,1);
  await source.bridge('dispose');
  await source.remove();
}

async function check(page){
  const source=await openDocument(page,'source','SOURCE','source tail');
  const {entryId:root,transitionToken:rootToken}=await ready(source,0);
  assert.equal(rootToken,'root');
  await resume(source); // Epoch 1 handoff and activation without a token still work.
  await draft(source,root,'root draft');

  const collection=await source.mark();
  await source.probe('act',root,'sequence');
  const first=await admit(source,collection,await source.message(collection,{kind:'entryRequest',intent:'push',fromEntryId:root,fromTransitionToken:rootToken}));
  await draft(source,first,'first draft is not a sibling draft');
  const step=await source.mark();
  await source.bridge('step',1);
  await source.bridge('step',1);
  const secondRequest=await source.message(step,{kind:'entryRequest',intent:'replace',transitionKind:'sibling',fromEntryId:first});
  assert.equal(secondRequest.depth,2);
  const second=await admit(source,step,secondRequest);
  assert.equal(await source.entry(first).count(),0);
  await expectText(source.entry(second).locator('[data-draft]'),'second');
  const end=await source.mark();
  await source.bridge('step',1);
  await assertNoTransition(source,end,'sibling movement cannot wrap');
  await localBack(source,root);
  await expectText(source.entry(root).locator('[data-draft]'),'root draft');

  const localStart=await source.mark();
  const local=await enter(source,root,'source local');
  assert.notEqual(local,root);
  let {transitionToken:localToken}=await ready(source,localStart,{entryId:local});
  await replyOwner(source,local,await ownerRead(source,localStart,local),'owner v1');
  await draft(source,local,'retained local draft');
  const scroll=await source.entry(local).evaluate(viewport=>{viewport.scrollTop=235;return viewport.scrollTop;});
  assert.equal(scroll,235);

  const denied='Synthetic admission refused: target unavailable.';
  await assert.rejects(source.bridge('cover'),/No pending function navigation/);
  const refusalStart=await source.mark();
  assert.deepEqual(await source.probe('act',local,'writeThenPush'),{code:'not_ready'},'a write not yet dispatched loses UI authority when navigation starts');
  assert.deepEqual(await source.message(refusalStart,{kind:'pushFunction'}),{kind:'pushFunction',entryId:local,transitionToken:localToken,functionId:'MISSING',tail:''});
  const pending=await source.mark();
  await source.probe('act',local,'child','CHILD','second request');
  await source.probe('act',local,'local','second request');
  assert.equal(await source.bridge('back'),false);
  await source.bridge('admitEntry','entry-999');
  assert.deepEqual(await source.probe('act',local,'write','second request'),{code:'not_ready'});
  await source.bridge('pause');
  // A pause/resume can cross a refusal. It neither focuses a field nor releases admission.
  await source.bridge('activate');
  await assertNoTransition(source,pending,'a pending admission gates further navigation and writes');
  assert.equal(await page.locator('iframe').count(),1,'admission must precede creating the child');
  await source.bridge('refuseEntry',denied);
  await expectText(source.entry(local).getByRole('status'),denied);
  assert.deepEqual(await source.probe('inspect',local),{attached:1,detached:0,sameNode:true,connected:true,focused:true,value:'retained local draft'});
  assert.equal((await source.bridge('diagnostics')).depth,2);

  async function cover(tail,id){
    const start=await source.mark(),before=await source.probe('inspect',local),focusBefore=await source.focusEvents();
    await source.probe('act',local,'child','CHILD',tail);
    assert.deepEqual(await source.message(start,{kind:'pushFunction'}),{kind:'pushFunction',entryId:local,transitionToken:localToken,functionId:'CHILD',tail});
    assert.deepEqual(await source.probe('inspect',local),before,'push request leaves the source effects mounted');
    assert.equal(await source.focusEvents(),focusBefore,'push request does not refocus the source');
    await source.bridge('cover');
    await source.detached(local);
    assert.equal((await source.probe('inspect',local)).connected,true,'cover leaves the source draft in its document');
    await source.visible(false);
    return openDocument(page,id,'CHILD',tail);
  }
  const readStart=await source.mark();
  await source.probe('act',local,'refresh');
  const obsolete=await ownerRead(source,readStart,local);
  const writeStart=await source.mark();
  await source.probe('startWrite',local,'already dispatched');
  const write=await source.message(writeStart,{kind:'rpc',function:'SOURCE',operation:'save',entryId:local,transitionToken:localToken});
  assert.deepEqual(write.input,{label:'already dispatched'});
  await source.probe('queue',local,'covered source');
  await source.probe('queue',local,'previous presentation');
  const child=await cover('child tail','child');
  assert.equal(await page.locator('iframe').count(),2);
  const {entryId:childRoot,transitionToken:childToken}=await ready(child,0);
  await resume(child,childToken,['buffered initial',' + buffered draft']);
  assert.equal(await child.entry(childRoot).locator('[data-field=initial]').inputValue(),'buffered initial');
  await expectText(child.entry(childRoot).locator('[data-draft]'),'child tail + buffered draft');
  assert.equal((await child.probe('inspect',childRoot)).focused,true);
  await expectText(child.entry(childRoot).locator('h1'),'CHILD: child tail');
  await draft(child,childRoot,'child draft');
  const covered=await source.mark();
  assert.deepEqual(await source.probe('deliver','covered source'),{code:'not_ready'});
  await source.bridge('reply',write.id,{ok:true,result:'write confirmed'});
  assert.deepEqual(await source.probe('writeResult','already dispatched'),{value:'write confirmed'});
  await source.bridge('reply',obsolete,{ok:true,result:'obsolete owner data'});
  await assertNoTransition(source,covered,'covered write settles but covered read/UI work cannot restart');

  const childLocal=await enter(child,childRoot,'child local');
  const depth=(await source.bridge('diagnostics')).depth+(await child.bridge('diagnostics')).depth;
  assert.equal(depth,4);
  // The SDK can request depth 3 in this document. The simulated host refuses because
  // the source's two resident entries would bring the combined depth to five.
  for(let attempt=0;attempt<2;attempt++){
    const start=await child.mark();
    await child.probe('act',childLocal,'local','too deep');
    const request=await child.message(start,{kind:'entryRequest',intent:'push',fromEntryId:childLocal});
    assert.equal(request.depth,3);
    assert.equal((await source.bridge('diagnostics')).depth+request.depth,5);
    const reason=`Synthetic combined depth limit (4), attempt ${attempt+1}.`;
    await child.bridge('refuseEntry',reason);
    await expectText(child.entry(childLocal).getByRole('status'),reason);
    await child.bridge('admitEntry',request.entryId);
    assert.equal((await child.bridge('diagnostics')).activeEntry,childLocal);
    assert.equal(await child.entry(request.entryId).count(),0);
  }
  await localBack(child,childRoot);
  await expectText(child.entry(childRoot).locator('[data-draft]'),'child draft');
  await child.probe('queue',childRoot,'disposed child');

  const command=page.locator('#command');
  await child.bridge('pause');
  await command.fill('command text stays');
  // Simulate a commit reported by the child while the source observer is covered.
  await source.bridge('ownerCommitted');
  async function backToSource(departing,token){
    const start=await source.mark(),focusBefore=await source.focusEvents();
    await departing.bridge('dispose');
    await departing.visible(false);
    await source.visible(true);
    await source.bridge('reveal',token);
    await ready(source,start,{entryId:local,transitionToken:token});
    assert.equal(await page.evaluate(()=>document.activeElement.id),'command');
    assert.equal(await command.inputValue(),'command text stays');
    assert.equal(await source.focusEvents(),focusBefore,'source did not receive focus on prepared Back');
    const {activeEntry,entries}=await source.bridge('diagnostics');
    assert.equal(activeEntry,local);
    assert.equal(entries.at(-1).phase,'prepared','command-focused Back stops before handoff');
    await expectText(source.entry(local).locator('[data-draft]'),'retained local draft');
    return start;
  }
  const backToken='browser-back-child';
  const reveal=await backToSource(child,backToken);
  const staleToken=localToken;
  localToken=backToken;
  assert.deepEqual(await source.probe('inspect',local),{attached:2,detached:1,sameNode:true,connected:true,focused:false,value:'retained local draft'});
  const parked=await source.mark();
  await source.probe('act',local,'child','CHILD','before resume');
  await assertNoTransition(source,parked,'prepared source cannot navigate until resumed');

  // Hold the child document open after disposal so this tests SDK authority, not
  // Chromium destroying its JavaScript context when the iframe is removed.
  const disposed=await child.mark();
  assert.deepEqual(await child.probe('deliver','disposed child'),{code:'not_ready'});
  await assertNoTransition(child,disposed,'disposed child cannot navigate from saved hooks');
  assert.equal((await child.bridge('diagnostics')).depth,0);
  assert.equal((await child.probe('inspect',childRoot)).connected,false);
  await child.remove();

  const refreshed=await ownerRead(source,reveal,local),focusBeforeRefresh=await source.focusEvents();
  await expectText(source.entry(local).locator('[data-owner]'),'owner v1');
  await replyOwner(source,local,refreshed,'owner v2');
  await frameCheckpoint(source);
  assert.equal(await source.entry(local).evaluate(viewport=>viewport.scrollTop),scroll,'retained scroll is restored across documents');
  await expectText(source.entry(local).locator('[data-write]'),'success');
  assert.equal(await source.focusEvents(),focusBeforeRefresh,'owner refresh cannot claim function focus');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'command');
  await assert.rejects(source.bridge('handoff',[],staleToken),/No current prepared entry/);
  await assert.rejects(source.bridge('activate',staleToken),/No current prepared entry/);
  await resume(source,backToken);
  assert.equal(await page.evaluate(()=>document.activeElement.id),'source');
  assert.equal((await source.probe('inspect',local)).focused,true,'handoff resumes the retained non-initial draft field');
  const previous=await source.mark();
  assert.deepEqual(await source.probe('deliver','previous presentation'),{code:'not_ready'});
  await assertNoTransition(source,previous,'a saved hook from before cover cannot act after resume');
  const commit=await source.mark();
  await source.bridge('ownerCommitted');
  await replyOwner(source,local,await ownerRead(source,commit,local),'owner v3');
  assert.equal((await source.probe('inspect',local)).focused,true);

  const row=source.entry(local).locator('[data-field=row-25]');
  await row.focus();
  const secondWriteStart=await source.mark();
  await source.probe('startWrite',local,'uncertain write');
  const secondWrite=await source.message(secondWriteStart,{kind:'rpc',function:'SOURCE',operation:'save',entryId:local,transitionToken:localToken});
  const failed=await cover('fail to prepare','failed-child');
  await source.bridge('reply',secondWrite.id,{ok:false,error:{code:'outcome_unknown',message:'Synthetic uncertainty'}});
  assert.deepEqual(await source.probe('writeResult','uncertain write'),{code:'outcome_unknown'});
  const failure=await failed.message(0,{kind:'error',message:'Synthetic child prepare failure'});
  assert.equal((await failed.bridge('diagnostics')).activeEntry,failure.entryId);
  assert.equal((await failed.bridge('diagnostics')).entries.at(-1).phase,'error');
  // Give the visible failed child the same frame/task opportunity used by SDK readiness.
  await frameCheckpoint(failed);
  await assertNoTransition(failed,0,'failed child does not prepare or take handoff');
  await command.focus();
  const failedToken='browser-back-failed-child';
  const failedReveal=await backToSource(failed,failedToken);
  await failed.remove();
  await replyOwner(source,local,await ownerRead(source,failedReveal,local),'owner v4');
  await expectText(source.entry(local).getByRole('status'),'The previous item is no longer in this list. Position restored to a nearby item.');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'command');
  await resume(source,failedToken);
  assert.equal(await source.frame.evaluate(()=>document.activeElement.dataset.field),'row-26');
  await expectText(source.entry(local).locator('[data-write]'),'unknown');
  const unknown=await source.mark();
  assert.deepEqual(await source.probe('act',local,'write','must not retry'),{code:'outcome_unknown'});
  await assertNoTransition(source,unknown,'an uncertain write stays blocked after reveal');
  await localBack(source,root);
  await expectText(source.entry(root).locator('[data-draft]'),'root draft');
  assert.equal((await source.probe('inspect',root)).focused,true);
  assert.equal((await source.probe('inspect',root)).sameNode,true);
  assert.equal((await source.bridge('diagnostics')).depth,1);
  const rapid=await source.mark(),beforeBack=await source.probe('inspect',root);
  // Ship both admission replies in the same turn, before the child can report ready.
  const loadingChild=await source.frame.evaluate(root=>{
    const {fixture,commandCenterHost:host}=window;
    fixture.act(root,'local','Back before paint');
    const child=fixture.messages.at(-1).entryId;
    host.admitEntry(child);
    if(!host.back())throw new Error('Back must be available before readiness');
    host.admitEntry(root);
    return child;
  },root);
  const {transitionToken:returnToken}=await ready(source,rapid,{entryId:root});
  await resume(source,returnToken);
  await frameCheckpoint(source);
  const afterBack=await source.probe('inspect',root);
  assert.equal(afterBack.detached,beforeBack.detached+1,'even a one-turn cover disconnects Effects');
  assert.equal(afterBack.attached,beforeBack.attached+1);
  assert.equal(afterBack.sameNode,true);
  assert.equal(afterBack.value,'root draft');
  const readyDuringBack=await source.frame.evaluate(start=>window.fixture.messages.slice(start)
    .filter(message=>message.kind==='viewReady').map(message=>message.entryId),rapid);
  assert.deepEqual(readyDuringBack,[root],`obsolete child ${loadingChild} cannot report readiness`);
  assert.equal(await source.entry(loadingChild).count(),0);

  const failDuringBack=await source.mark();
  // The SDK has accepted Back, but the host hasn't admitted it. Break the child's
  // initial field before its frame checkpoint, so the still-live child reports failure.
  const {child:failingChild,back}=await source.frame.evaluate(root=>{
    const {fixture,commandCenterHost:host}=window;
    fixture.act(root,'local','Fail with Back pending');
    const child=fixture.messages.at(-1);
    host.admitEntry(child.entryId);
    if(!host.back())throw new Error('Back must be available before readiness');
    const back=fixture.messages.at(-1);
    document.querySelector(`[data-entry-id="${child.entryId}"] [data-initial-focus]`).disabled=true;
    return {child,back};
  },root);
  assert.equal(back.intent,'back');
  assert.equal(back.fromTransitionToken,failingChild.transitionToken);
  const lateFailure=await source.message(failDuringBack,{kind:'error',entryId:failingChild.entryId,transitionToken:failingChild.transitionToken});
  assert.match(lateFailure.message,/Initial focus destination/);
  assert.equal((await source.bridge('diagnostics')).entries.at(-1).phase,'error');
  assert.equal(await source.bridge('back'),false,'failure must not unlock Back admission');
  await admit(source,failDuringBack,back);
  await expectText(source.entry(root).locator('[data-draft]'),'root draft');
  assert.equal(await source.entry(failingChild.entryId).count(),0);
  await source.bridge('dispose');
}

async function run(){
  const [playwrightEntry,executablePath]=await Promise.all([realpath(path.join(values['playwright-core'],'index.mjs')),realpath(values.chromium)]);
  const {chromium}=await import(pathToFileURL(playwrightEntry).href);
  const scratch=await mkdtemp(path.join(tmpdir(),'cc-retained-browser-'));
  const home=path.join(scratch,'home'),tmp=path.join(scratch,'tmp'),errors=[];
  let context;
  try{
    await Promise.all([mkdir(home),mkdir(tmp)]);
    const assets=await fixtureAssets(values.dist);
    context=await chromium.launchPersistentContext(path.join(scratch,'profile'),{
      executablePath,headless:true,serviceWorkers:'block',viewport:{width:920,height:700},
      env:{HOME:home,TMPDIR:tmp,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,PATH:'/usr/bin:/bin'},
      args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND'],
    });
    context.setDefaultTimeout(5000);
    await context.route('**/*',async route=>{
      try{await assets.respond(route);}catch(error){
        errors.push(`${route.request().url()}: ${error.message}`);
        await route.abort();
      }
    });
    const [page]=context.pages();
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
    const browser=await page.evaluate(()=>navigator.userAgent.match(/HeadlessChrome\/[\d.]+/)?.[0]);
    assert(browser,'Expected Chromium headless');
    await page.goto(origin);
    if(values['legacy-runtime'])await checkLegacyRuntime(page);
    else {await checkOldShell(page);await checkLinks(page);await checkSourceMenus(page);await check(page);}
    assert.deepEqual(errors,[]);
    const mode=values['legacy-runtime']?'legacy runtime Back wire':'retained navigation and link capability gates';
    console.log(`PASS ${mode}: ${browser}, SDK ${assets.fingerprint} (simulated bridge; no native Shell or responder coverage)`);
  }catch(error){
    if(errors.length)console.error(errors.join('\n'));
    throw error;
  }finally{
    try{await context?.close();}finally{await rm(scratch,{recursive:true,force:true});}
  }
}

if(values.help)console.log(usage);
else if(!values.dist||!values['playwright-core']||!values.chromium){console.error(usage);process.exitCode=1;}
else await run();
