import assert from 'node:assert/strict';
import {until} from './query-views-driver.mjs';

export async function checkSlowChrome({launch,messages}) {
  const view=await launch('0 NAV'),{page}=view;
  const history=()=>messages.filter(m=>m.kind==='chrome'&&m.invocation===view.id);
  const expectEntry=async(id,context,index,count)=>{
    await view.waitReady(id);
    const ready=messages.findLast(m=>m.kind==='viewReady'&&m.invocation===view.id&&m.entryId===id);
    const last=history().at(-1);
    assert.deepEqual([last.entryId,last.transitionToken,last.context],[id,ready.transitionToken,context]);
    await until(()=>messages.some(m=>m.kind==='siblings'&&m.invocation===view.id&&m.transitionToken===ready.transitionToken&&m.index===index&&m.count===count),`sibling state for ${id}`);
  };
  const root=page.locator('[data-entry-id="root"]');
  await expectEntry('root','0 ms delay',0,0);
  await root.locator('input[name="title"]').fill('retained draft');
  await root.locator('[data-slow-sequence]').click();
  await expectEntry('entry-1','Child 1 · 500 ms',1,3);
  await view.host('step',1);
  await expectEntry('entry-2','Child 2 · 500 ms',2,3);
  assert.equal(await page.locator('[data-entry-id="entry-1"]').count(),0);
  await view.host('back');
  await expectEntry('root','0 ms delay',0,0);
  assert.equal(await root.locator('input[name="title"]').inputValue(),'retained draft');
  assert.deepEqual(history().map(m=>[m.entryId,m.context]),[
    ['root','0 ms delay'],['entry-1','Child 1 · 500 ms'],['entry-2','Child 2 · 500 ms'],['root','0 ms delay'],
  ],'cover and retirement must not clear another entry’s context');
  assert.notEqual(history().at(0).transitionToken,history().at(-1).transitionToken);
  console.log('PASS packaged SLOW NAV publishes current identity context with each local sibling replacement and retained Back');
}
