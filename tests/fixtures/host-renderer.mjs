import assert from 'node:assert/strict';
import {createHostWorker} from '../../functions/host/worker.ts';
import {builtinContracts} from '../../packages/contracts/src/builtins.ts';
import {until} from './query-views-driver.mjs';

const alpha='fixture.alpha',beta='fixture.beta';
const firstAt='2026-01-01T12:00:00Z',staleAt='2026-01-01T12:01:00Z',recoveredAt='2026-01-01T12:02:00Z';
const services=pid=>[{label:alpha,state:'Running',pid,notes:'Synthetic service details'},{label:beta,state:'Not loaded'}];
const observation=(observedAt,pid)=>({observedAt,services:services(pid),sources:[{path:'Fixture inventory',state:'ok'}]});

export function hostScenario() {
  const observations=[observation(firstAt,101),{observedAt:staleAt,services:[],sources:[{path:'Fixture inventory',state:'unavailable',message:'Synthetic source failure.'}]},
    observation(recoveredAt,202),observation(recoveredAt,202)];
  const worker=createHostWorker({
    collect:async()=>{const next=observations.shift();assert(next,'Unexpected HOST read');return next;},
    machine:async()=>({computerName:'Fixture machine'}),environment:()=>({TZ:'UTC',LANG:null}),
  });
  let reads=0;
  const hostSnapshot=async()=>{
    if(++reads===3)return {ok:false,error:{code:'fixture_read_failure',message:'Synthetic read failure.'}};
    const snapshot=await worker.handlers.snapshot({},{});
    return {ok:true,result:builtinContracts.HOST.snapshot.output.parse(snapshot)};
  };
  return {hostSnapshot,check:checkHost};
}

async function checkHost({launch,hold,requests}) {
  const read=()=>hold(r=>r.operation==='snapshot');
  const assertFocus=locator=>until(()=>locator.evaluate(node=>node===document.activeElement),'expected HOST focus');
  const initial=read(),first=await launch(),{page}=first;
  const root=page.locator('.function.host'),content=root.locator('main');
  const firstCheck='2026-01-01T12:00:05Z',staleCheck='2026-01-01T12:01:05Z',failedCheck='2026-01-01T12:01:35Z',recoveredCheck='2026-01-01T12:02:05Z';
  const localTime=iso=>page.evaluate(time=>new Date(time).toLocaleString(),iso);
  const assertTimes=async(observation,check)=>assert.equal(await checked(),`${await localTime(observation)} · Checked ${await localTime(check)}`);
  const filter=root.getByRole('textbox',{name:'Filter'}),refresh=root.locator('header button');
  const rows=()=>content.locator('[data-nav-item]').evaluateAll(nodes=>nodes.map(node=>node.dataset.navItem));
  const checked=()=>content.locator('.section-heading').first().locator('span').textContent();
  const successful=async pending=>{
    const result=(await pending.received()).reply;
    assert.equal(result.ok,true,JSON.stringify(result));
    pending.release();
    return result.result;
  };
  const idle=()=>root.and(page.locator('[aria-busy="false"]')).waitFor();
  await initial.received();
  await root.getByText('Loading host observations…',{exact:true}).waitFor();
  assert.equal(await content.locator('.service-layout').count(),0);
  assert.equal(await refresh.getAttribute('aria-disabled'),'true');
  await assertFocus(root);
  await page.clock.setFixedTime(new Date(firstCheck));
  assert.equal((await successful(initial)).observedAt,firstAt);
  await idle();
  await content.getByText('Fixture machine',{exact:true}).waitFor();
  assert.deepEqual(await rows(),[alpha,beta]);
  await assertTimes(firstAt,firstCheck);
  await root.getByRole('button',{name:alpha,exact:true}).click();
  await filter.fill('ALPHA');
  assert.deepEqual(await rows(),[alpha]);
  await root.locator('aside').getByText('Synthetic service details').waitFor();
  assert.equal(requests.length,1,'selection and filter are local');

  const stale=read();
  await refresh.click();
  await stale.received();
  await root.getByText('Updating host observations…',{exact:true}).waitFor();
  assert.deepEqual(await rows(),[alpha]);
  assert.equal(await refresh.getAttribute('aria-disabled'),'true');
  await refresh.press('Enter');
  assert.equal(requests.length,2,'pending refresh is not redispatched');
  await page.clock.setFixedTime(new Date(staleCheck));
  assert.equal((await successful(stale)).observedAt,firstAt);
  await root.getByText(/original collection time is preserved/).waitFor();
  await idle();
  await assertTimes(firstAt,staleCheck);
  assert.equal(await filter.inputValue(),'ALPHA');
  await root.locator('aside').getByRole('heading',{name:alpha}).waitFor();
  await assertFocus(refresh);

  const failed=read();
  await refresh.click();
  assert.equal((await failed.received()).reply.ok,false);
  await page.clock.setFixedTime(new Date(failedCheck));
  failed.release();
  const alert=root.getByRole('alert');
  await alert.filter({hasText:/Existing results are shown/}).waitFor();
  await alert.getByText(`Last successful check: ${await localTime(staleCheck)}.`,{exact:true}).waitFor();
  await assertTimes(firstAt,staleCheck);
  assert.deepEqual(await rows(),[alpha]);
  await root.locator('aside').getByRole('heading',{name:alpha}).waitFor();
  await assertFocus(refresh);

  const recovered=read();
  const retry=alert.getByRole('button',{name:'Retry host observations'});
  await retry.focus();
  await retry.press('Enter');
  await recovered.received();
  // Retry is transient. Its keyboard focus must move to the permanent Refresh button.
  await assertFocus(refresh);
  await page.clock.setFixedTime(new Date(recoveredCheck));
  assert.equal((await successful(recovered)).observedAt,recoveredAt);
  await idle();
  await alert.waitFor({state:'hidden'});
  await root.getByText(/original collection time is preserved/).waitFor({state:'hidden'});
  await assertTimes(recoveredAt,recoveredCheck);
  assert.equal(await filter.inputValue(),'ALPHA');
  assert.deepEqual(await rows(),[alpha]);
  await content.locator('tbody').getByText('202',{exact:true}).waitFor();
  await root.locator('aside').getByRole('heading',{name:alpha}).waitFor();
  await assertFocus(refresh);

  await first.dispose();
  const fresh=read(),next=await launch();
  await next.page.getByText('Loading host observations…',{exact:true}).waitFor();
  await successful(fresh);
  await next.page.getByRole('button',{name:beta,exact:true}).waitFor();
  assert.equal(await next.page.getByRole('textbox',{name:'Filter'}).inputValue(),'');
  await next.page.getByText(/Select a service to inspect/).waitFor();
  assert.deepEqual(requests.map(({invocation,operation,input})=>[invocation,operation,input]),
    [1,1,1,1,2].map(invocation=>[invocation,'snapshot',{}]));
  console.log('PASS HOST: loading and Refresh, retained source and RPC failures, Retry, focus and fresh invocation');
}
