import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {until} from './query-views-driver.mjs';

const day=86400000;

export async function checkStrag({launch,hold,messages,requests,data}) {
  const history=path.join(data,'diagnostics'),now=Date.now();
  await mkdir(history);
  const seed=(id,mnemonic,age,elapsedMs)=>writeFile(path.join(history,id+'.json'),JSON.stringify({
    id,mnemonic,packId:'cc.fixture',functionId:mnemonic.toLowerCase(),revision:'synthetic',command:mnemonic,
    kind:'launch',startedAt:new Date(now-age*day).toISOString(),elapsedMs,straggler:elapsedMs>500,sloEligible:true,
    outcome:'ready',phases:{},operations:[{function:mnemonic,operation:'fixtureRead',durationMs:10,outcome:'ok'}],context:{},
  }));
  await Promise.all([seed('host','HOST',1,700),seed('slow','slow',2,900),seed('fast','FAST',3,100),seed('old','Old',14,800),seed('old-upper','OLD',16,850)]);

  const readList=()=>hold(r=>r.operation==='list');
  const readCatalog=()=>hold(r=>r.operation==='functions');
  const initialList=readList(),initialCatalog=readCatalog(),started=Date.now();
  const first=await launch(),{page}=first;
  const root=page.locator('[data-entry-id="root"]'),content=root.locator('.cc-query-content');
  const filters=root.getByRole('group',{name:'Transition filters'});
  const range=filters.getByLabel('Time range'),fn=filters.locator('select[data-initial-focus]'),show=filters.getByLabel('Show');
  const slow=filters.getByRole('checkbox',{name:'Include SLOW'}),refresh=root.getByRole('button',{name:'Refresh'});
  const options=()=>fn.locator('option').evaluateAll(nodes=>nodes.map(node=>node.value));
  const names=['','FAST','HOST','OLD','SLOW'],refreshedNames=['','FAST','HOST','NEW','OLD','SLOW'];
  const expectOptions=expected=>until(async()=>(await options()).join('|')===expected.join('|'),`function options: ${expected.join(', ')}`);
  const rows=()=>content.locator('[data-nav-item]').evaluateAll(nodes=>nodes.map(node=>node.dataset.navItem));
  const rowButton=id=>content.locator(`[data-nav-item="${id}"] button`);
  const readCount=operation=>requests.filter(r=>r.operation===operation).length;
  const live=async ids=>{
    await content.and(root.locator('[aria-busy="false"]:not([inert])')).waitFor();
    assert.deepEqual(await rows(),ids);
  };
  const result=(transfer,ids)=>{
    assert.equal(transfer.reply.ok,true,JSON.stringify(transfer.reply));
    assert.deepEqual(transfer.reply.result.items.map(item=>item.id),ids);
    return transfer.input;
  };
  const selection=(since,{mnemonic,all=false,includeSlow=false}={})=>({
    since,...(mnemonic?{mnemonic,ignoreMnemonicCase:true}:{}),onlyStragglers:!all,excludeMnemonics:includeSlow?[]:['SLOW'],limit:100,
  });
  const relative=(since,days,from)=>{
    const anchor=Date.parse(since)+days*day;
    assert(anchor>=from&&anchor<=Date.now(),`Expected a ${days}-day cutoff, got ${since}`);
  };
  const defaults=async()=>{
    assert.equal(await range.inputValue(),'7');
    assert.equal(await fn.inputValue(),'');
    assert.equal(await show.inputValue(),'stragglers');
    assert.equal(await slow.isChecked(),false);
    await root.getByText(/500 ms foreground budget · SLOW hidden/).waitFor();
  };

  const initial=result(await initialList.received(),['host']);
  relative(initial.since,7,started);
  assert.deepEqual(initial,selection(initial.since));
  const catalog=await initialCatalog.received();
  assert.deepEqual(catalog.input,{});
  assert.deepEqual(catalog.reply,{ok:true,result:{mnemonics:['FAST','HOST','OLD','SLOW']}});
  await defaults();
  assert(await fn.evaluate(element=>element===document.activeElement));
  assert.deepEqual(await options(),['','SLOW']);
  initialList.release();
  await live(['host']);
  await root.getByRole('heading',{name:'Transitions · 1 stragglers',exact:true}).waitFor();
  await root.getByText('Loading function catalog…',{exact:true}).waitFor();
  initialCatalog.release();
  await expectOptions(names);
  console.log('PASS STRAG starts at 7 days, stragglers only, SLOW hidden; list renders while the independent catalog is pending');

  const change=async(action,input,ids)=>{
    const pending=readList(),before=readCount('list');
    await action();
    assert.deepEqual(result(await pending.received(),ids),input);
    pending.release();
    await live(ids);
    assert.equal(readCount('list'),before+1,'one list read per filter action');
  };
  await change(()=>fn.selectOption('SLOW'),selection(initial.since,{mnemonic:'SLOW',includeSlow:true}),['slow']);
  assert(await slow.isChecked());
  await rowButton('slow').locator('xpath=../..').getByText('SLOW · intentional test',{exact:true}).waitFor();
  await change(()=>slow.uncheck(),selection(initial.since),['host']);
  assert.equal(await fn.inputValue(),'');
  assert.equal(await readCount('functions'),1,'selecting filters must not refetch the catalog');
  console.log('PASS selecting SLOW enables it in one read; hiding it clears the selected function in one read');

  const widened=readList();
  await show.selectOption('all');
  assert.deepEqual(result(await widened.received(),['host','fast']),selection(initial.since,{all:true}));
  await root.getByText('Updating transitions… Previous results are shown.',{exact:true}).waitFor();
  assert.deepEqual(await rows(),['host']);
  assert.equal(await content.getAttribute('aria-busy'),'true');
  assert(await content.evaluate(element=>element.inert));
  const before=messages.filter(m=>m.kind==='entryRequest').length;
  const staleButton=rowButton('host'),box=await staleButton.boundingBox();
  assert(box&&box.width>0&&box.height>0,'stale row still has a rendered button');
  const point={x:box.x+box.width/2,y:box.y+box.height/2};
  assert.equal(await staleButton.evaluate((button,{x,y})=>button.contains(document.elementFromPoint(x,y)),point),false);
  await page.mouse.click(point.x,point.y);
  assert.equal(await staleButton.evaluate(button=>{button.focus();return button===document.activeElement;}),false);
  assert.equal(messages.filter(m=>m.kind==='entryRequest').length,before);
  assert.equal((await first.host('diagnostics')).depth,1);
  assert.deepEqual(await options(),names);
  widened.release();
  await live(['host','fast']);
  console.log('PASS held stale rows remain visible but reject clicks and focus while the catalog stays available');

  const month=readList();
  const monthStart=Date.now();
  await range.selectOption('30');
  const monthly=result(await month.received(),['host','fast','old','old-upper']);
  relative(monthly.since,30,monthStart);
  assert.deepEqual(monthly,selection(monthly.since,{all:true}));
  month.release();
  await live(['host','fast','old','old-upper']);

  const oldRead=readList();
  await fn.selectOption('OLD');
  const old=await oldRead.received();
  assert.deepEqual(result(old,['old','old-upper']),selection(monthly.since,{mnemonic:'OLD',all:true}));
  assert.deepEqual(old.reply.result.summary.byFunction,[{mnemonic:'OLD',transitions:2,stragglers:2,maximumMs:850}]);
  oldRead.release();
  await live(['old','old-upper']);
  await change(()=>fn.selectOption(''),monthly,['host','fast','old','old-upper']);
  console.log('PASS one catalog choice finds both stored spellings and summarizes them together');

  await seed('new','NEW',0.5,1200);
  const freshList=readList(),freshCatalog=readCatalog();
  await refresh.click();
  assert.deepEqual(result(await freshList.received(),['new','host','fast','old','old-upper']),monthly);
  assert.deepEqual((await freshCatalog.received()).reply,{ok:true,result:{mnemonics:['FAST','HOST','NEW','OLD','SLOW']}});
  await root.getByRole('button',{name:'Refresh'}).and(root.locator('[aria-disabled=true]')).waitFor();
  await content.and(root.locator('[aria-busy=true]')).waitFor();
  assert.equal(await content.evaluate(element=>element.inert),false,'same-filter refresh keeps current rows live');
  assert.deepEqual(await rows(),['host','fast','old','old-upper']);
  freshList.release();
  await live(['new','host','fast','old','old-upper']);
  assert.deepEqual(await options(),names);
  freshCatalog.release();
  await expectOptions(refreshedNames);
  assert.equal(messages.filter(m=>m.kind==='viewReady').length,1,'Refresh must not replace the mounted view');
  console.log('PASS mounted Refresh reloads the current selection and independently updates the catalog with newly written history');

  const detail=hold(r=>r.operation==='get');
  await rowButton('new').click();
  await first.waitReady('entry-1');
  const get=await detail.received();
  assert.deepEqual(get.input,{id:'new'});
  assert.equal(get.reply.ok,true);
  detail.release();
  await page.getByRole('heading',{name:'NEW · launch · 1200 ms'}).waitFor();
  await page.getByRole('cell',{name:'fixtureRead'}).waitFor();
  const back=readList();
  await first.host('back');
  await first.waitReady('root');
  const restored=await back.received();
  assert.equal(restored.entryId,'root');
  assert.deepEqual(result(restored,['new','host','fast','old','old-upper']),monthly);
  back.release();
  await live(['new','host','fast','old','old-upper']);
  assert.equal(await range.inputValue(),'30');
  assert.equal(await show.inputValue(),'all');

  await change(()=>fn.selectOption('SLOW'),selection(monthly.since,{mnemonic:'SLOW',includeSlow:true,all:true}),['slow']);
  const custom=readList();
  await range.selectOption('custom');
  const customInput=result(await custom.received(),['slow']);
  assert.equal(customInput.mnemonic,'SLOW');
  custom.release();
  await live(['slow']);
  const since=filters.locator('input[type=date]');
  const priorReadCount=readCount('list');
  await since.fill('');
  await content.and(root.locator('[inert]')).waitFor();
  assert.equal(readCount('list'),priorReadCount);
  const corrected=readList();
  await since.fill('2000-01-01');
  const correctedInput=result(await corrected.received(),['slow']);
  const midnight=await page.evaluate(()=>new Date('2000-01-01T00:00:00').toISOString());
  assert.deepEqual(correctedInput,selection(midnight,{mnemonic:'SLOW',includeSlow:true,all:true}));
  corrected.release();
  await live(['slow']);
  const daily=readList(),dayStart=Date.now();
  await range.selectOption('1');
  const dayInput=result(await daily.received(),[]);
  relative(dayInput.since,1,dayStart);
  daily.release();
  await live([]);
  console.log('PASS custom date blocks reads until corrected; the 24-hour window filters the same selection');

  const reset=readList(),resetStart=Date.now();
  await filters.getByRole('button',{name:'Reset filters'}).click();
  const resetInput=result(await reset.received(),['new','host']);
  relative(resetInput.since,7,resetStart);
  assert.deepEqual(resetInput,selection(resetInput.since));
  reset.release();
  await live(['new','host']);
  await defaults();
  console.log('PASS real detail read, Back preserves filters, Reset restores all defaults');
}
