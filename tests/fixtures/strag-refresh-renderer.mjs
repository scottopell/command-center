import assert from 'node:assert/strict';
import {until} from './query-views-driver.mjs';

export function stragRefreshScenario(){
  const record={id:'probe',mnemonic:'PROBE',packId:'cc.fixture',functionId:'probe',revision:'synthetic',
    command:'PROBE synthetic command',kind:'launch',startedAt:new Date().toISOString(),elapsedMs:700,
    straggler:true,sloEligible:true,outcome:'ready',phases:{},operations:[],context:{}};
  let announceNew=false,failDetail=false;
  const stragRead=(operation,input)=>{
    if(operation==='list')return {ok:true,result:{items:[{...record}],total:1,truncated:false,
      summary:{transitions:1,excludedTransitions:0,stragglers:1,byFunction:[]}}};
    if(operation==='functions')return {ok:true,result:{mnemonics:announceNew?['NEW','PROBE']:['PROBE']}};
    assert.equal(operation,'get');assert.deepEqual(input,{id:'probe'});
    return failDetail?{ok:false,error:{code:'unavailable',message:'Synthetic detail unavailable'}}:{ok:true,result:{...record}};
  };

  async function check({launch,hold,messages,requests}){
    const read=operation=>hold(r=>r.operation===operation);
    const initialCatalog=read('functions');
    const invocation=await launch('',{screenRefresh:true}),{page,host}=invocation;
    const root=page.locator('[data-entry-id="root"]'),row=root.locator('[data-nav-item="probe"] button');
    const fn=root.locator('select[data-initial-focus]'),range=root.getByLabel('Time range');
    const state=()=>messages.findLast(m=>m.kind==='refreshState');
    const waitState=(entryId,match)=>until(()=>{
      const latest=state();return latest?.entryId===entryId&&match(latest)?latest:null;
    },`STRAG Refresh state for ${entryId}`);
    const available=(id='root',after=0)=>waitState(id,s=>Number.isSafeInteger(s.requestToken)&&s.requestToken>after);
    const action=({entryId,transitionToken,requestToken})=>host('refresh',entryId,transitionToken,requestToken);
    const operations=(index,expected)=>assert.deepEqual(requests.slice(index).map(r=>[r.entryId,r.operation]).sort(),expected.sort());
    const noNavigation=index=>assert.deepEqual(messages.slice(index).filter(m=>['entryRequest','viewReady','pushFunction'].includes(m.kind)),[]);

    await initialCatalog.received();
    await row.waitFor();
    const loading=await waitState('root',s=>s.available&&s.busy);
    assert.equal(loading.requestToken,null,'the held catalog blocks the whole entry');
    assert.equal(await action(loading),false);
    assert.equal(await root.getByRole('button',{name:'Refresh'}).count(),0,'advertised host replaces the web button');
    initialCatalog.release();
    const first=await available();
    assert.deepEqual(requests.map(r=>r.operation).sort(),['functions','list']);
    const firstInput=requests.find(r=>r.operation==='list').input;
    await fn.evaluate(node=>{window.originalControl=node;window.focusEvents=0;document.addEventListener('focusin',()=>window.focusEvents++);});

    const list=read('list'),catalog=read('functions'),from=requests.length,before=messages.length;
    announceNew=true;record.elapsedMs=800;
    const duplicate=await page.evaluate(({entryId,transitionToken,requestToken})=>{
      const fire=()=>window.commandCenterHost.refresh(entryId,transitionToken,requestToken);
      return [fire(),fire()];
    },first);
    assert.deepEqual(duplicate,[true,false]);
    assert.deepEqual((await list.received()).input,firstInput,'Refresh does not recalculate the applied cutoff');
    assert.deepEqual((await catalog.received()).input,{});
    await waitState('root',s=>s.busy&&s.requestToken===null);
    assert.equal(await root.locator('.cc-query-content').getAttribute('inert'),null);
    await root.getByText('700 ms',{exact:true}).waitFor();
    list.release();
    await root.getByText('800 ms',{exact:true}).waitFor();
    assert.equal(state().requestToken,null,'catalog still owns part of the batch');
    catalog.release();
    await fn.locator('option[value="NEW"]').waitFor({state:'attached'});
    const afterBatch=await available('root',first.requestToken);
    assert.equal(await action(first),false,'an already consumed request stays rejected after settle');
    operations(from,[['root','list'],['root','functions']]);noNavigation(before);
    assert(await fn.evaluate(node=>node===window.originalControl&&node===document.activeElement&&window.focusEvents===0));

    const custom=read('list');
    await range.selectOption('custom');
    assert.equal(await action(afterBatch),false,'changing a filter expires the earlier request');
    await custom.received();custom.release();
    const beforeInvalid=await available('root',afterBatch.requestToken),since=root.locator('input[type="date"]');
    await since.focus();
    const invalidFrom=requests.length;
    assert.equal(await since.evaluate((node,{entryId,transitionToken,requestToken})=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,'');
      node.dispatchEvent(new Event('input',{bubbles:true}));
      return window.commandCenterHost.refresh(entryId,transitionToken,requestToken);
    },beforeInvalid),false,'invalid date rejects an already queued activation before commit');
    await root.getByRole('alert').filter({hasText:'Enter a valid date'}).waitFor();
    const invalid=await waitState('root',s=>s.available&&!s.busy&&s.requestToken===null);
    assert.equal(await action(invalid),false);
    assert.equal(requests.length,invalidFrom,'invalid date blocks catalog as well as list');
    assert(await since.evaluate(node=>node===document.activeElement));

    const corrected=read('list');
    await since.fill('2000-01-01');await corrected.received();corrected.release();
    const rootBeforeDetail=await available('root',beforeInvalid.requestToken);
    await row.click();await invocation.waitReady('entry-1');
    const detail=page.locator('[data-entry-id="entry-1"]'),detailReady=await available('entry-1');
    await detail.getByRole('heading',{name:'PROBE · launch · 800 ms',exact:true}).waitFor();
    const findLabel='Find transition details',find=detail.getByRole('textbox',{name:findLabel});
    await detail.getByRole('button',{name:findLabel}).click();await find.fill('synthetic command');
    await find.evaluate(node=>{window.originalFind=node;});
    const detailFrom=requests.length,detailMessages=messages.length;
    assert.equal(await action(rootBeforeDetail),false,'the covered list has no authority');

    failDetail=true;
    assert.equal(await action(detailReady),true);
    await detail.getByRole('alert').filter({hasText:'Synthetic detail unavailable'}).waitFor();
    await detail.getByRole('heading',{name:'PROBE · launch · 800 ms',exact:true}).waitFor();
    const retry=await available('entry-1',detailReady.requestToken);
    operations(detailFrom,[['entry-1','get']]);
    failDetail=false;record.elapsedMs=900;
    assert.equal(await action(retry),true);
    await detail.getByRole('heading',{name:'PROBE · launch · 900 ms',exact:true}).waitFor();
    operations(detailFrom,[['entry-1','get'],['entry-1','get']]);noNavigation(detailMessages);
    assert.equal(await find.inputValue(),'synthetic command');
    assert(await find.evaluate(node=>node===window.originalFind&&node===document.activeElement));
    await detail.locator('mark').filter({hasText:'synthetic command'}).waitFor();

    await host('back');await invocation.waitReady('root');
    const restored=await available('root',rootBeforeDetail.requestToken);
    assert.notEqual(restored.transitionToken,rootBeforeDetail.transitionToken);
    assert.equal(await action({...restored,transitionToken:rootBeforeDetail.transitionToken}),false);
    assert.equal(await action(rootBeforeDetail),false);
    assert.equal(await since.inputValue(),'2000-01-01');
    assert(await fn.evaluate(node=>node===window.originalControl));
    await host('pause');
    assert.equal(await action(restored),false,'a paused entry cannot refresh');
    await host('activate',restored.transitionToken);
    const resumed=await available('root',restored.requestToken);
    const beforeDispose=requests.length;
    await invocation.dispose();
    assert.equal(await action(resumed),false);
    assert.equal(requests.length,beforeDispose);
    assert.equal((await host('diagnostics')).mutationCount,0);
    assert.deepEqual(messages.filter(m=>['openExternal','openBrowser','ownerCommitted','pushFunction'].includes(m.kind)),[]);
    console.log('PASS STRAG bridge admits exact mounted list+catalog or detail reads; rejects invalid, busy, duplicate and stale requests; retains controls, Find and focus');
  }
  return {stragRead,check};
}
