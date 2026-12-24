import {drqsContract,hostContract} from '../packages/contracts/src/builtins.ts';
import {AppError, defineContract, operation} from '../packages/sdk/src/contracts.ts';
import {FilterController} from '../packages/sdk/src/filters.ts';
import {z} from 'zod';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {QueryObserver} from '@tanstack/react-query';
import {createElement as h} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import type {DataQueryResult, InvocationQueries as Session, QuerySessionOptions} from '../packages/sdk/src/queries.tsx';

// Run the real QueryClient and render the hooks without a DOM. Use the same React instance as the renderer.
const compiled=await build({entryPoints:['packages/sdk/src/queries.tsx'],bundle:true,platform:'node',format:'esm',write:false,
  plugins:[{name:'test-react-instance',setup(builder){
    builder.onResolve({filter:/^react(?:\/|$)/},args=>({path:import.meta.resolve(args.path),external:true}));
  }}],
});
const {InvocationQueries, InvocationQueryProvider, EntryQueryProvider, defineQuery, text,
  useDataQuery, useWorkerQuery, QueryContent, FilterBar}=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].text).toString('base64')) as typeof import('../packages/sdk/src/queries.tsx');
function deferred<T>(){let resolve!:(value:T)=>void,reject!:(error:unknown)=>void;const promise=new Promise<T>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
const group=(name:string)=>[{number:42,id:'fixture',name,products:[]}];
const identity={id:'fixture@example.test',name:'Fixture'};
const flush=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
function session(request:QuerySessionOptions['request'],isInteractive:QuerySessionOptions['isInteractive']=()=>true){return new InvocationQueries({request,isInteractive});}

// REQ-QL-001/002/009: normalized inputs deduplicate, and inactive cache outlives five minutes.
test('validated read keys deduplicate, stay cached past five minutes, and release on dispose',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  let calls=0;const pending=deferred<unknown>();
  const s=session(async()=>{calls++;return pending.promise;});
  try {
    const a=s.readClient('a').call(drqsContract,'list',{}),b=s.readClient('b').call(drqsContract,'list',{state:'open'});
    assert.equal(calls,1);pending.resolve([]);await Promise.all([a,b]);
    t.mock.timers.tick(6*60*1000);
    assert.deepEqual(s.queryClient.getQueryData(['DRQS','list',{state:'open'}]),[]);assert.equal(calls,1);
    // Retention preserves Back's content; a different entry's required resolution still reads fresh.
    assert.deepEqual(await s.readClient('next-entry').call(drqsContract,'list',{}),[]);assert.equal(calls,2);
    assert.equal(s.queryClient.getQueryCache().getAll()[0].gcTime,Infinity);assert.equal(s.diagnostics().queryCount,1);
    assert.throws(()=>s.queryOptions('a',drqsContract,'create' as any,{} as any),/registered read/);
    assert.throws(()=>s.mutation('a',drqsContract,'list' as any),/registered write/);
    s.dispose();assert.equal(s.diagnostics().queryCount,0);
    assert.throws(()=>s.readClient('a').call(drqsContract,'list',{}),/retired/);
  } finally {s.dispose();t.mock.timers.reset();}
});

test('view query and mutation states retain the worker error code and details',async()=>{
  const failure=new AppError('reauth_required','Reconnect the data source.',{dispatch:'not_sent'});
  const s=session(async()=>{throw failure;});
  const query=new QueryObserver(s.queryClient,s.queryOptions('entry',drqsContract,'groups',{}));
  const action=s.mutation('entry',drqsContract,'setIdentity');
  try {
    assert.equal((await query.refetch()).error,failure);
    await assert.rejects(action.mutateAsync(identity),error=>error===failure);
    assert.equal(action.getSnapshot().status,'error');
    assert.equal(action.getSnapshot().error,failure);
  } finally {s.dispose();}
});

// REQ-QL-005: query cancellation consumes AbortSignal and ignores an owner that finishes anyway.
test('cancelled reads remove their transport waiter and cannot overwrite a newer result',async()=>{
  const pending=deferred<unknown>();let waiters=0,signals:AbortSignal[]=[];
  const s=session(async(_fn,_op,_input,{signal})=>{
    waiters++;signals.push(signal!);
    return new Promise((resolve,reject)=>{
      const abort=()=>{waiters--;reject(Object.assign(new Error('cancelled'),{code:'cancelled'}));};
      signal!.addEventListener('abort',abort,{once:true});
      pending.promise.then(value=>{if(signal!.aborted)return;signal!.removeEventListener('abort',abort);waiters--;resolve(value);},reject);
    });
  });
  try {
    const read=s.readClient('entry').call(drqsContract,'groups',{});const rejected=assert.rejects(read);
    await s.queryClient.cancelQueries();await rejected;
    assert.equal(signals[0].aborted,true);assert.equal(waiters,0);
    s.queryClient.setQueryData(['DRQS','groups',{}],group('New'));
    pending.resolve(group('Old'));await flush();
    assert.equal((s.queryClient.getQueryData(['DRQS','groups',{}]) as any)[0].name,'New');
  } finally {s.dispose();}
});

// REQ-QL-003/005: a pre-commit initial request must not become the post-commit snapshot.
test('committed mutation cancels an old initial read before broad active invalidation',async()=>{
  const first=deferred<unknown>();let reads=0;
  const s=session(async(_fn,op,_input,{signal})=>{
    if(op==='setIdentity')return identity;
    reads++;if(reads>1)return group('After commit');
    return new Promise((resolve,reject)=>{signal!.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true});first.promise.then(resolve,reject);});
  });
  const observer=new QueryObserver(s.queryClient,s.queryOptions('parent',drqsContract,'groups',{}));const release=observer.subscribe(()=>{});
  try {
    const write=s.mutation('child',drqsContract,'setIdentity');await write.mutateAsync(identity);await flush();
    first.resolve(group('Before commit'));await flush();
    assert.equal(reads,2);assert.equal((observer.getCurrentResult().data as any)?.[0].name,'After commit');
  } finally {release();s.dispose();}
});

// REQ-QL-003/004/006: callback ownership is invocation-wide, independent of popped UI/effects.
test('popped-origin write still invalidates parent, and failed refresh cannot fail committed mutation',async()=>{
  const write=deferred<unknown>();let current='child',reads=0,failRefresh=false;
  const s=session(async(_fn,op)=>{
    if(op==='setIdentity')return write.promise;
    reads++;if(failRefresh)throw new Error('owner unavailable');return group('Cached parent');
  },id=>id===current);
  await s.readClient('parent').call(drqsContract,'groups',{});
  const observer=new QueryObserver(s.queryClient,s.queryOptions('parent',drqsContract,'groups',{}));const release=observer.subscribe(()=>{});
  try {
    const action=s.mutation('child',drqsContract,'setIdentity');const pending=action.mutateAsync(identity);await flush();
    const beforeRefresh=reads;current='parent';failRefresh=true;write.resolve(identity);assert.deepEqual(await pending,identity);await flush();
    assert.equal(action.getSnapshot().isSuccess,true);assert.equal(action.getSnapshot().error,null);
    assert.equal(reads,beforeRefresh+1);assert.equal((observer.getCurrentResult().data as any)?.[0].name,'Cached parent');assert.equal(observer.getCurrentResult().error?.message,'owner unavailable');
  } finally {release();s.dispose();}
});

// REQ-QL-006: same entry handle survives unsubscribing, revalidation and resubscription.
test('pending/unknown attempts refuse duplicates; refresh never resets unknown',async()=>{
  const write=deferred<unknown>();let admissions=0;
  const s=session(async()=>{admissions++;return write.promise;});
  try {
    const action=s.mutation('entry',drqsContract,'setIdentity'),unsubscribe=action.subscribe(()=>{});
    const pending=action.mutateAsync(identity);const rejection=assert.rejects(pending,(e:any)=>e.code==='outcome_unknown');
    await assert.rejects(action.mutateAsync(identity),(e:any)=>e.code==='pending');await flush();assert.equal(admissions,1);
    unsubscribe();write.reject(Object.assign(new Error('Response lost'),{code:'outcome_unknown'}));await rejection;
    await s.revalidateVisible();const again=action.subscribe(()=>{});
    assert.equal(action.getSnapshot().isUnknown,true);await assert.rejects(action.mutateAsync(identity),(e:any)=>e.code==='outcome_unknown');assert.equal(admissions,1);again();
  } finally {s.dispose();}
});

// REQ-QL-006/007: a new explicit action after success/rejection is not an automatic retry.
test('new explicit attempts work after success/rejection, but inactive entries cannot dispatch',async()=>{
  let interactive=true,admissions=0;
  const s=session(async()=>{admissions++;if(admissions===1)throw Object.assign(new Error('Rejected'),{code:'validation'});return identity;},()=>interactive);
  try {
    const action=s.mutation('entry',drqsContract,'setIdentity');
    await assert.rejects(action.mutateAsync(identity));assert.equal(action.getSnapshot().status,'error');
    await action.mutateAsync(identity);await action.mutateAsync(identity);assert.equal(admissions,3);
    interactive=false;await assert.rejects(action.mutateAsync(identity),(e:any)=>e.code==='not_ready');assert.equal(admissions,3);
  } finally {s.dispose();}
});

// REQ-QL-008: new UI does not await an earlier admitted write, and old completion stays old.
test('dispose/relaunch starts a fresh snapshot without an old-mutation completion barrier',async()=>{
  const write=deferred<unknown>();let value='Before commit';
  const request:QuerySessionOptions['request']=async(_fn,op)=>op==='setIdentity'?write.promise:group(value);
  const old=session(request),fresh=session(request);
  try {
    const pending=old.mutation('old',drqsContract,'setIdentity').mutateAsync(identity);await flush();old.dispose();
    assert.equal((await fresh.readClient('fresh').call(drqsContract,'groups',{}))[0].name,'Before commit');
    value='After commit';write.resolve(identity);await pending;await flush();
    assert.equal((fresh.queryClient.getQueryData(['DRQS','groups',{}]) as any)[0].name,'Before commit');
    await fresh.queryClient.fetchQuery(fresh.queryOptions('fresh',drqsContract,'groups',{}));
    assert.equal((fresh.queryClient.getQueryData(['DRQS','groups',{}]) as any)[0].name,'After commit');assert.equal(old.diagnostics().queryCount,0);
  } finally {old.dispose();fresh.dispose();}
});

// Compile-time conformance: classification is derived from the same literal registry metadata.
function typedBoundaries(s:Session) {
  // @ts-expect-error a mutating operation cannot become a resolver query
  s.readClient('entry').call(drqsContract,'create',{});
  // @ts-expect-error a read operation cannot become a mutation handle
  s.mutation('entry',drqsContract,'list');
}

// REQ-QL-006, REQ-BW-009: malformed successful write data cannot establish non-commit.
test('invalid mutation result becomes blocked unknown rather than a retryable format rejection',async()=>{
  let calls=0;const s=session(async()=>{calls++;return {unexpected:true};});
  try {
    const action=s.mutation('entry',drqsContract,'setIdentity');
    await assert.rejects(action.mutateAsync(identity),(e:any)=>e.code==='outcome_unknown');
    await assert.rejects(action.mutateAsync(identity),(e:any)=>e.code==='outcome_unknown');
    assert.equal(calls,1);assert.equal(action.getSnapshot().isUnknown,true);
  } finally {s.dispose();}
});

// REQ-FF-002, REQ-NV-006, REQ-QL-004: repeated fresh entries do not silently reuse an old snapshot.
test('a mounted screen shows cached data immediately and revalidates without gating readiness',async()=>{
  let calls=0;const next=deferred<unknown>();const s=session(async()=>{calls++;return calls===1?group('First entry'):next.promise;});
  try{
    await s.readClient('first-entry').call(drqsContract,'groups',{});
    const observer=new QueryObserver(s.queryClient,s.queryOptions('new-entry',drqsContract,'groups',{}));const release=observer.subscribe(()=>{});
    try{
      assert.equal(calls,2);assert.equal((observer.getCurrentResult().data as any)[0].name,'First entry');assert.equal(observer.getCurrentResult().isFetching,true);
      const reveal=s.revalidateVisible();await flush();assert.equal(calls,2);
      next.resolve(group('Owner changed'));await reveal;await flush();
      assert.equal((observer.getCurrentResult().data as any)[0].name,'Owner changed');assert.equal(calls,2);
    }finally{release();}
  }finally{s.dispose();}
});

// REQ-QL-010/011: the framework's applied input, not its draft, selects a validated worker key.
test('regular and filtered declarations share the validated cache without mixing selections', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 1000});
  const worker = defineContract('QUERYFIXTURE', {
    list: operation(z.strictObject({search: z.string().trim(), offset: z.number().int().nonnegative().default(0)}),
      z.strictObject({rows: z.array(z.string()), total: z.number()})),
  });
  const regular = defineQuery({operation: [worker, 'list'], label: 'Regular list'});
  const filtered = defineQuery({operation: [worker, 'list'], label: 'Filtered list', pageSize: 10,
    filters: {search: text({label: 'Search'})}, toInput: ({search}, {offset}) => ({search, offset})});
  const requests: Array<ReturnType<typeof deferred<unknown>> & {input: unknown; signal: AbortSignal}> = [];
  const s = session((_worker, _op, input, {signal}) => {
    assert.ok(signal);
    const request = {...deferred<unknown>(), input, signal};
    requests.push(request);
    return request.promise;
  });
  const controller = new FilterController(filtered.filters);
  const regularOptions = (search: string) => s.queryOptions('entry', ...regular.operation, {search});
  const filteredOptions = ({applied, page}: ReturnType<typeof controller.getSnapshot>) => {
    const pageSize = filtered.pageSize!;
    return s.queryOptions('entry', ...filtered.operation, filtered.toInput(applied, {page, offset: page * pageSize, pageSize}));
  };
  let previous = controller.getSnapshot();
  const record = new QueryObserver(s.queryClient, regularOptions('  '));
  const collection = new QueryObserver(s.queryClient, filteredOptions(previous));
  const stopRecord = record.subscribe(() => {}), stopCollection = collection.subscribe(() => {});
  const stopFilters = controller.subscribe(() => {
    const next = controller.getSnapshot();
    if (next.applied !== previous.applied || next.page !== previous.page) collection.setOptions(filteredOptions(next));
    previous = next;
  });
  controller.resume();
  try {
    assert.deepEqual(requests.map(request => request.input), [{search: '', offset: 0}]);
    assert.equal(record.getCurrentResult().isPending, true);
    assert.equal(collection.getCurrentResult().isPending, true);
    const first = {rows: ['First'], total: 1};
    requests[0].resolve(first);
    await flush();
    assert.deepEqual(record.getCurrentResult().data, first);
    assert.deepEqual(collection.getCurrentResult().data, first);
    assert.equal(record.getCurrentResult().dataUpdatedAt, 1000);

    record.setOptions(regularOptions('missing'));
    assert.equal(record.getCurrentResult().data, undefined);
    const missing = new Error('Uncached read failed');
    requests[1].reject(missing);
    await flush();
    assert.equal(record.getCurrentResult().error, missing);
    assert.equal(record.getCurrentResult().data, undefined);
    assert.deepEqual(collection.getCurrentResult().data, first);

    controller.set('search', 'obsolete');
    t.mock.timers.tick(199);
    assert.equal(requests.length, 2);
    assert.deepEqual(collection.getCurrentResult().data, first);
    t.mock.timers.tick(1);
    assert.deepEqual(requests[2].input, {search: 'obsolete', offset: 0});
    controller.set('search', 'latest');
    controller.flush();
    assert.deepEqual(requests[3].input, {search: 'latest', offset: 0});
    assert.equal(requests[2].signal.aborted, true);

    const latest = {rows: ['Latest'], total: 12};
    requests[3].resolve(latest);
    await flush();
    requests[2].resolve({rows: ['Obsolete'], total: 99});
    await flush();
    assert.deepEqual(collection.getCurrentResult().data, latest);
    assert.equal(collection.getCurrentResult().dataUpdatedAt, 1200);
    assert.equal(record.getCurrentResult().error, missing);

    controller.setPage(1);
    assert.deepEqual(requests[4].input, {search: 'latest', offset: 10});
    requests[4].resolve({rows: [], total: 12});
    await flush();
    assert.deepEqual(collection.getCurrentResult().data, {rows: [], total: 12});
    const refresh = collection.refetch();
    assert.deepEqual(collection.getCurrentResult().data, {rows: [], total: 12});
    requests[5].reject(new Error('Page refresh failed'));
    await refresh;
    assert.equal(collection.getCurrentResult().isRefetchError, true);
    assert.deepEqual(collection.getCurrentResult().data, {rows: [], total: 12});
  } finally {
    controller.suspend();
    stopFilters(); stopCollection(); stopRecord(); s.dispose();
  }
});

const selectionContract=defineContract('SELECTION',{
  get:operation(z.strictObject({search:z.string().trim().min(2,'Enter at least two characters.')}),z.string()),
});
const selectedRecord=defineQuery({operation:[selectionContract,'get'],label:'Record'});
const selectedRows=defineQuery({operation:[selectionContract,'get'],label:'Rows',
  filters:{search:text({label:'Search',default:'all'})},toInput:({search})=>({search}),
});
function renderView(s:Session,View:()=>ReturnType<typeof h>){
  return renderToStaticMarkup(h(InvocationQueryProvider,{session:s,
    children:h(EntryQueryProvider,{entryId:'entry',children:h(View)}),
  }));
}
const content=(query:DataQueryResult<string>)=>h(QueryContent<string>,{query,children:data=>h('button',null,data)});

// REQ-QL-010/012: invalid raw input is a local error, not a failed read or a different key's data.
test('invalid declared raw input renders inline; legacy reads still throw',async()=>{
  const requests:unknown[]=[];
  const s=session(async(_worker,_op,input)=>{requests.push(input);return 'Cached record';});
  try{
    await s.readClient('entry').call(selectionContract,'get',{search:'all'});
    function View(){
      const invalid=useDataQuery(selectedRecord,{search:' '});
      const valid=useDataQuery(selectedRecord,{search:'  all  '});
      assert.equal(invalid.data,undefined);
      assert.equal(invalid.isInvalidInput,true);
      assert.equal(invalid.isPending||invalid.isFetching||invalid.isSuccess,false);
      invalid.refetch();
      return h('main',null,h('section',{id:'invalid'},content(invalid)),h('section',{id:'valid'},content(valid)));
    }
    const markup=renderView(s,View);
    assert.match(markup,/role="alert"[^>]*>Invalid selection for record\. Change the selection\./);
    assert.match(markup,/Enter at least two characters/);
    assert.match(markup,/id="valid"[^]*Cached record/);
    assert.doesNotMatch(markup,/Retry/);
    assert.throws(()=>renderView(s,()=>h('div',null,useWorkerQuery(selectionContract,'get',{search:' '}).data)),/Enter at least two characters/);
    assert.throws(()=>s.readClient('entry').call(selectionContract,'get',{search:' '}),/Enter at least two characters/);
    assert.deepEqual(requests,[{search:'all'}]);
    assert.equal(s.diagnostics().queryCount,1);
  }finally{s.dispose();}
});

// REQ-QL-011/012: a mapped filter that fails validation has no page request or Retry, but can be corrected.
test('invalid applied filters keep recovery controls and gate pagination',async()=>{
  const requests:unknown[]=[];
  const s=session(async(_worker,_op,input)=>{requests.push(input);return 'All records';});
  try{
    const invalid=renderView(s,()=>{
      const query=useDataQuery(selectedRows,{initialFilters:{search:'a'}});
      assert.equal(query.appliedFilters.search,'a');
      assert.equal(query.isInvalidInput,true);
      assert.equal(query.isPending||query.isFetching||query.isSuccess,false);
      query.setPage(1);
      query.refetch();
      return h('main',null,h(FilterBar<string,typeof selectedRows.filters>,{query}),content(query));
    });
    assert.match(invalid,/Invalid selection for rows\. Edit or reset the filters\./);
    assert.match(invalid,/Reset filters/);
    assert.doesNotMatch(invalid,/Retry|Loading rows/);
    assert.deepEqual(requests,[]);
    assert.equal(s.diagnostics().queryCount,0);

    await s.readClient('entry').call(selectionContract,'get',{search:'all'});
    const corrected=renderView(s,()=>content(useDataQuery(selectedRows)));
    assert.match(corrected,/All records/);
    assert.doesNotMatch(corrected,/role="alert"|data-previous-results/);
    assert.deepEqual(requests,[{search:'all'}]);
    assert.equal(s.diagnostics().queryCount,1);
  }finally{s.dispose();}
});

test('invalid selection presents retained results as inert without removing Retry from read failures',()=>{
  const retained:DataQueryResult<string>={
    data:'Previous row',error:new Error('Input was rejected'),isPending:false,isFetching:false,isSuccess:false,
    dataUpdatedAt:1000,isPreviousData:true,isDebouncing:false,isInvalidInput:true,label:'Rows',refetch:async()=>{},
  };
  const invalid=renderToStaticMarkup(content(retained));
  assert.match(invalid,/Previous results are shown/);
  assert.match(invalid,/Last successful check/);
  assert.match(invalid,/<div[^>]*inert=""[^>]*data-previous-results="true"[^>]*><button>Previous row<\/button>/);
  assert.doesNotMatch(invalid,/Retry/);
  assert.match(renderToStaticMarkup(content({...retained,isInvalidInput:false})),/aria-label="Retry rows"/);
});
