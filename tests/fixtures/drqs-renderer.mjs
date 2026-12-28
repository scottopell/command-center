import assert from 'node:assert/strict';
import {until} from './query-views-driver.mjs';

const identity={id:'reporter@example.test',name:'Fixture Reporter'};
const group={number:42,id:'fixture',name:'Fixture Group',products:[]};
const at='2026-01-01T12:00:00Z';
const summary={number:42,title:'Filtered request',state:'Q',type:'BF',group:group.number,owner:null,
  createdAt:at,updatedAt:at,createdBy:{...identity,kind:'human'},requesters:[{kind:'employee',id:identity.id}]};
const ticket={...summary,body:'Fixture original report',events:[]};
const initial={group:undefined,search:'[literal]',state:'all'},submitted={search:'',state:'open',group:group.number,type:'BF'};
const openQueues=[['',{group:undefined,search:undefined,state:'open'}],['G 42',{group:42,search:undefined,state:'open'}]];
const getInput={number:ticket.number};
const ok=result=>({ok:true,result});

async function pressSubmitEnter(form){
  await form.evaluate(node=>node.addEventListener('submit',()=>{node.dataset.enterSubmitted='true';},{once:true}));
  await form.getByLabel('Literal search').press('Enter');
  await until(()=>form.getAttribute('data-enter-submitted'),'Enter submits the queue form');
}

export function drqsScenario() {
  let failList=false,currentSummary=summary,openTitle;
  function drqsRead(operation,input) {
    switch(operation){
      case 'groups': assert.deepEqual(input,{});return ok([group]);
      case 'identity': assert.deepEqual(input,{});return ok(identity);
      case 'get': assert.deepEqual(input,getInput);return ok({...ticket,...currentSummary});
      case 'list':
        if(input.search===initial.search) {
          assert.deepEqual(input,initial);
          return ok([{...summary,number:41,title:'Initial [literal] request'}]);
        }
        if(input.search===undefined) {
          const route=openQueues.find(([,expected])=>expected.group===input.group);
          assert(route&&openTitle,'Expected a bare or grouped queue launch');
          assert.deepEqual(input,route[1]);
          return ok([{...summary,title:openTitle}]);
        }
        assert.deepEqual(input,submitted);
        if(failList) {
          failList=false;
          return {ok:false,error:{code:'fixture_read_failure',message:'Synthetic queue failure',details:{fieldErrors:{search:['Fixture detail']}}}};
        }
        return ok([currentSummary]);
      default: assert.fail(`Unexpected DRQS operation: ${operation}`);
    }
  }

  async function check({launch,hold,requests}) {
    const read=operation=>hold(r=>r.operation===operation);
    const firstList=read('list');
    const invocation=await launch('S '+initial.search),{page}=invocation;
    const entry=id=>page.locator(`[data-entry-id="${id}"]`);
    const queue=entry('root'),detail=entry('entry-1'),add=entry('entry-2');
    const search=queue.getByLabel('Literal search'),groupFilter=queue.getByLabel('Group');
    const state=queue.getByLabel('State'),type=queue.getByLabel('Type');
    const submit=queue.getByRole('button',{name:'Refresh / search',exact:true});
    const busy=queue.getByRole('button',{name:'Reading…',exact:true});
    const listCount=()=>requests.filter(r=>r.operation==='list').length;
    const row=queue.getByRole('row',{name:/Filtered request/});
    const alert=queue.getByRole('alert'),checkTime=queue.locator('.section-heading span');
    const time=seconds=>`2026-01-01T12:00:${seconds}Z`;
    const clock=seconds=>page.clock.setFixedTime(new Date(time(seconds)));
    const expectCheck=async seconds=>{
      const displayed=await page.evaluate(value=>new Date(value).toLocaleString(),time(seconds));
      await until(async()=>await checkTime.textContent()===`1 requests · Last successful check ${displayed}`,`queue check time ${displayed}`);
    };
    await firstList.received();
    await queue.getByText('Reading requests…',{exact:true}).waitFor();
    assert.equal(await search.inputValue(),initial.search);
    assert.equal(await state.inputValue(),'all');
    await clock('05');
    firstList.release();
    const initialRow=queue.getByRole('row',{name:/Initial \[literal\] request/});
    await initialRow.getByRole('cell',{name:`${group.number} ${group.name}`}).waitFor();

    const initialRefresh=read('list');
    await submit.click();
    await initialRefresh.received();
    await busy.waitFor();
    assert(await busy.isDisabled());
    await search.fill(submitted.search);
    await groupFilter.selectOption(String(group.number));
    await state.selectOption(submitted.state);
    await type.selectOption(submitted.type);
    assert.equal(listCount(),2,'Editing filters does not submit a read');
    const changed=read('list');
    await submit.click();
    assert.equal((await changed.received()).reply.ok,true);
    initialRefresh.release();
    await initialRow.waitFor({state:'hidden'});
    await clock('10');
    changed.release();
    await row.waitFor();
    await expectCheck('10');

    failList=true;
    const failedRefresh=read('list');
    await submit.click();
    assert.equal((await failedRefresh.received()).reply.ok,false);
    await busy.waitFor();
    assert(await busy.isDisabled());
    assert(await row.isVisible(),'Same-key refresh retains the current row');
    await pressSubmitEnter(queue.locator('form'));
    assert.equal(listCount(),4,'Enter while the same filter is already reading does not issue a duplicate read');
    await clock('15');
    failedRefresh.release();
    await alert.getByText(/Stale observations retained\. Synthetic queue failure/).waitFor();
    assert.match(await alert.textContent(),/search: Fixture detail/);
    assert(await row.isVisible());
    await expectCheck('10');

    currentSummary={...summary,title:'Filtered request (newer)',updatedAt:time('18')};
    const idleRefresh=read('list');
    await submit.click();
    assert.deepEqual((await idleRefresh.received()).reply,ok([currentSummary]));
    await clock('20');
    idleRefresh.release();
    await row.getByRole('cell',{name:currentSummary.title,exact:true}).waitFor();
    await alert.waitFor({state:'hidden'});
    await expectCheck('20');

    await search.fill('unsent search draft');
    await row.getByRole('button',{name:'42',exact:true}).click();
    await invocation.waitReady('entry-1');
    await detail.getByText(ticket.body,{exact:true}).waitFor();
    const comment=detail.getByRole('textbox',{name:'Comment'});
    await comment.fill('Unsaved comment');
    const refresh=detail.getByRole('button',{name:'Refresh',exact:true});
    const refreshedDetail=read('get');
    await refresh.click();
    await refreshedDetail.received();
    assert(await detail.getByText(ticket.body,{exact:true}).isVisible());
    refreshedDetail.release();
    await refresh.waitFor();
    assert.equal(await comment.inputValue(),'Unsaved comment');

    await detail.getByRole('button',{name:'Add request'}).click();
    await invocation.waitReady('entry-2');
    await add.getByText(`Human: ${identity.name} <${identity.id}>`,{exact:true}).waitFor();
    await add.getByRole('combobox',{name:'Group'}).selectOption(String(group.number));
    await until(()=>add.getByRole('button',{name:'Create request'}).isEnabled(),'DRQS create inputs ready without submitting');

    const backToDetail=read('get');
    await invocation.host('back');
    await invocation.waitReady('entry-1');
    await backToDetail.received();
    assert.equal(await comment.inputValue(),'Unsaved comment');
    backToDetail.release();
    await refresh.waitFor();

    const backToQueue=read('list');
    await invocation.host('back');
    await invocation.waitReady('root');
    await backToQueue.received();
    assert.equal(await search.inputValue(),'unsent search draft');
    assert.equal(await groupFilter.inputValue(),String(group.number));
    assert.equal(await state.inputValue(),submitted.state);
    assert.equal(await type.inputValue(),submitted.type);
    await clock('25');
    backToQueue.release();
    await expectCheck('25');
    await row.waitFor();

    const calls=operation=>requests.filter(r=>r.operation===operation).map(r=>[r.entryId,r.input]);
    assert.deepEqual(calls('list'),[initial,initial,submitted,submitted,submitted,submitted].map(input=>['root',input]));
    assert.deepEqual(calls('get'),Array.from({length:3},()=>['entry-1',getInput]));
    assert.deepEqual(calls('identity'),[['entry-2',{}]]);
    assert(calls('groups').some(([entryId])=>entryId==='root'));
    await invocation.dispose();

    for(const [tail,input] of openQueues) {
      const command=tail?`DRQS ${tail}`:'DRQS',first=read('list');
      openTitle=`${command} first result`;
      const opened=await launch(tail),form=opened.page.locator('.queue-filters');
      assert.deepEqual((await first.received()).input,input);
      const before=listCount(),disabled=await form.getByRole('button').getAttribute('aria-disabled');
      await pressSubmitEnter(form);
      assert.equal(listCount(),before,`${command} must not submit a blank search while its first read is held`);
      assert.equal(disabled,'true',`${command} is busy on its initial selection`);
      first.release();
      await opened.page.getByRole('cell',{name:openTitle,exact:true}).waitFor();

      const refresh=read('list');
      openTitle=`${command} refreshed result`;
      await form.getByRole('button',{name:'Refresh / search',exact:true}).click();
      assert.deepEqual((await refresh.received()).input,input);
      refresh.release();
      await opened.page.getByRole('cell',{name:openTitle,exact:true}).waitFor();
      const listReads=requests.filter(r=>r.invocation===opened.id&&r.operation==='list');
      assert.deepEqual(listReads.map(r=>r.input),[input,input],`${command} reads once initially and once on idle Refresh`);
      await opened.dispose();
    }
    console.log('PASS DRQS: exact bare, grouped and search reads; changed filters submit while busy, duplicate Enter does not; idle refresh updates results and check time; Back preserves drafts');
  }
  return {drqsRead,check};
}
