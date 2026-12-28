import assert from 'node:assert/strict';
import {createHostWorker} from '../../functions/host/worker.ts';
import {builtinContracts} from '../../packages/contracts/src/builtins.ts';
import {until} from './query-views-driver.mjs';

const alpha='fixture.alpha',beta='fixture.beta';
const firstAt='2026-01-01T12:00:00Z',staleAt='2026-01-01T12:01:00Z',recoveredAt='2026-01-01T12:02:00Z',refreshedAt='2026-01-01T12:03:00Z';
const extraServices=Array.from({length:48},(_,i)=>({label:`sample-${i}`,state:'Loaded'}));
const allLabels=[alpha,beta,...extraServices.map(({label})=>label)];
const deepLog='/fixture/logs/deep-marker.log';
const services=pid=>[{label:alpha,state:'Running',pid,notes:'Synthetic service details',program:`/fixture/${'long-directory/'.repeat(42)}tool`,logPath:deepLog},
  {label:beta,state:'Not loaded'},...extraServices];
const observation=(observedAt,pid)=>({observedAt,services:services(pid),sources:[{path:'Fixture inventory',state:'ok'}]});

export function hostScenario() {
  const observations=[observation(firstAt,101),{observedAt:staleAt,services:[],sources:[{path:'Fixture inventory',state:'unavailable',message:'Synthetic source failure.'}]},
    observation(recoveredAt,202),observation(refreshedAt,303),observation(refreshedAt,303)];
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
  const findBar=root.locator('.host-find'),find=findBar.getByRole('textbox',{name:'Find observations'});
  const previous=findBar.getByRole('button',{name:'Previous match'}),nextMatch=findBar.getByRole('button',{name:'Next match'});
  const marks=content.locator('mark'),current=marks.and(content.locator('.host-find-current'));
  const assertFind=(label)=>until(async()=>await findBar.getByRole('status').textContent()===label,`Find status: ${label}`);
  const assertRevealed=async message=>assert(await current.evaluate(node=>{
    const viewport=node.closest('.entry-viewport'),bar=viewport.querySelector('.host-find').getBoundingClientRect(),match=node.getBoundingClientRect();
    return viewport.scrollTop>0&&bar.top>=0&&bar.bottom<=match.top&&match.bottom<=viewport.getBoundingClientRect().bottom;
  }),message);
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
  assert.deepEqual(await rows(),allLabels);
  await assertTimes(firstAt,firstCheck);

  await page.setViewportSize({width:920,height:300});
  await page.keyboard.press('Tab');
  await assertFocus(refresh);
  await page.keyboard.press('Tab');
  await assertFocus(find);
  await page.keyboard.type('fIXTure');
  await assertFind('1 of 4 matches');
  assert.equal(await current.evaluate(node=>node.parentElement.textContent),'Fixture machine');
  assert.deepEqual(await find.evaluate(node=>{
    const enter=new KeyboardEvent('keydown',{key:'Enter',keyCode:229,bubbles:true,cancelable:true});
    return {keyCode:enter.keyCode,isComposing:enter.isComposing,handled:!node.dispatchEvent(enter)};
  }),{keyCode:229,isComposing:false,handled:false},'WebKit-style IME Enter is not intercepted');
  await assertFind('1 of 4 matches');
  await find.press('Enter');
  await assertFind('2 of 4 matches');
  assert.equal(await current.evaluate(node=>node.parentElement.textContent.trim()),'Fixture inventory · ok');
  await find.press('Shift+Enter');
  await find.press('Shift+Enter');
  await assertFind('4 of 4 matches');
  assert.equal(await current.evaluate(node=>node.closest('tr').dataset.navItem),beta);
  await assertRevealed('Find reveals the match without hiding its controls');
  await assertFocus(find);
  await page.keyboard.press('Tab');
  await assertFocus(previous);
  await page.keyboard.press('Tab');
  await assertFocus(nextMatch);
  await page.keyboard.press('Enter');
  await assertFind('1 of 4 matches');
  await assertFocus(nextMatch);
  await page.setViewportSize({width:920,height:700});

  await find.fill('uTc');
  await assertFind('1 of 1 match');
  assert.equal(await current.textContent(),'UTC');
  await find.fill('.*');
  await assertFind('No matches');
  assert.equal(await marks.count(),0);
  assert(await previous.isDisabled()&&await nextMatch.isDisabled());
  await find.fill('.');
  await assertFind('1 of 2 matches');
  assert.deepEqual(await marks.allTextContents(),['.','.']);
  assert(await root.getByRole('button',{name:beta,exact:true}).isVisible(),'Highlighting preserves the service button name');
  assert.deepEqual(await rows(),allLabels,'Find does not filter rows');
  await find.fill('not LOADED');
  await assertFind('1 of 1 match');
  await filter.fill('ALPHA');
  await assertFind('No matches');
  await assertFocus(filter);
  await filter.fill('');
  await find.fill('Synthetic service details');
  await assertFind('No matches');
  await root.getByRole('button',{name:alpha,exact:true}).click();
  await filter.fill('ALPHA');
  assert.deepEqual(await rows(),[alpha]);
  await root.locator('aside').getByText('Synthetic service details').waitFor();
  await assertFind('1 of 1 match');
  assert.equal(await current.textContent(),'Synthetic service details');
  await filter.fill('BETA');
  assert.deepEqual(await rows(),[beta]);
  await assertFind('1 of 1 match');
  assert.equal(await current.textContent(),'Synthetic service details','Find still includes the selected detail shown beside filtered rows');

  await filter.fill('');
  await find.fill('');
  await page.setViewportSize({width:920,height:300});
  assert(await root.locator('aside').getByText(deepLog,{exact:true}).evaluate(node=>{
    const viewport=node.closest('.entry-viewport'),aside=node.closest('aside');
    viewport.scrollTop=0;
    return aside.clientHeight>viewport.clientHeight&&aside.previousElementSibling.clientHeight>aside.clientHeight
      &&node.getBoundingClientRect().top>viewport.getBoundingClientRect().bottom;
  }),'The detail is taller than the viewport, with room for it to stick beside a longer table');
  await find.fill('deep-marker.log');
  await assertFind('1 of 1 match');
  assert.equal(await current.evaluate(node=>node.parentElement.textContent),deepLog);
  await assertRevealed('Find brings a match near the bottom of tall details into the viewport');
  await assertFocus(find);
  await page.setViewportSize({width:920,height:700});
  await filter.fill('ALPHA');
  await find.fill('101');
  await assertFind('1 of 2 matches');
  await find.press('Enter');
  await assertFind('2 of 2 matches');
  assert.equal(await current.evaluate(node=>node.closest('aside')!==null),true);
  assert.equal(requests.length,1,'selection, filter and Find are local');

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
  await assertFind('2 of 2 matches');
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
  await assertFind('2 of 2 matches');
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
  assert.equal(await find.inputValue(),'101');
  await assertFind('No matches');
  assert.equal(await marks.count(),0);
  assert.equal(await filter.inputValue(),'ALPHA');
  assert.deepEqual(await rows(),[alpha]);
  await content.locator('tbody').getByText('202',{exact:true}).waitFor();
  await root.locator('aside').getByRole('heading',{name:alpha}).waitFor();
  await assertFocus(refresh);

  // Move focus during the held refresh, so the reply disables both Find buttons while Next is focused.
  await find.fill('202');
  await assertFind('1 of 2 matches');
  const refreshed=read();
  await refresh.click();
  await refreshed.received();
  await nextMatch.focus();
  await assertFocus(nextMatch);
  assert.equal((await successful(refreshed)).observedAt,refreshedAt);
  await idle();
  await assertFind('No matches');
  assert(await previous.isDisabled()&&await nextMatch.isDisabled());
  await assertFocus(nextMatch);
  await page.keyboard.press('Enter');
  await assertFind('No matches');
  assert.equal(await marks.count(),0);
  await assertFocus(nextMatch);

  await first.dispose();
  const fresh=read(),next=await launch();
  await next.page.getByText('Loading host observations…',{exact:true}).waitFor();
  await successful(fresh);
  await next.page.getByRole('button',{name:beta,exact:true}).waitFor();
  assert.equal(await next.page.getByRole('textbox',{name:'Filter'}).inputValue(),'');
  assert.equal(await next.page.getByRole('textbox',{name:'Find observations'}).inputValue(),'');
  await next.page.getByText(/Select a service to inspect/).waitFor();
  assert.deepEqual(requests.map(({invocation,operation,input})=>[invocation,operation,input]),
    [1,1,1,1,1,2].map(invocation=>[invocation,'snapshot',{}]));
  console.log('PASS HOST: local Find and keyboard wrap, loading and Refresh, retained failures, Retry, focus and fresh invocation');
}
