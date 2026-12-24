import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {diagnosticsReader} from '../packages/backend/src/diagnostics.ts';
import {startServer} from '../packages/backend/src/server.ts';
import {createDispatcher} from '../packages/backend/src/dispatcher.ts';
import {Store} from '../packages/backend/src/store.ts';
import {diagnosticsListSchema,stragContract,transitionSchema,type DiagnosticsReader} from '../packages/contracts/src/diagnostics.ts';
import {API_EPOCH} from '../packages/packs/src/runtime-contract.ts';

function transition(id:string,mnemonic:string,startedAt=new Date().toISOString()){
  return {id,mnemonic,startedAt,packId:'example.notes',functionId:'notes',revision:'fixture',command:mnemonic,
    kind:'launch' as const,elapsedMs:100,straggler:false,sloEligible:true,outcome:'ready' as const,phases:{},operations:[],context:{}};
}

async function snapshot(root:string){
  return Promise.all((await fs.readdir(root)).sort().map(async name=>{
    const file=path.join(root,name);
    return {name,bytes:await fs.readFile(file),mtime:(await fs.stat(file)).mtimeMs};
  }));
}

// REQ-ST-003/004: history and CLI are available with no listener and no function view.
test('diagnostic history filters stragglers with a denominator and supports offline CLI',async()=>{
  const directory=await fs.mkdtemp(path.join(tmpdir(),'cc-diagnostics-'));await fs.mkdir(path.join(directory,'diagnostics'));
  try{
    const base={mnemonic:'NOTES',packId:'example.notes',functionId:'notes',revision:'fixture',command:'NOTES',kind:'launch',startedAt:new Date().toISOString(),outcome:'ready',phases:{},operations:[],context:{appActive:true}};
    for(const [id,elapsedMs]of [['fast',100],['slow',700]] as const)await fs.writeFile(path.join(directory,'diagnostics',id+'.json'),JSON.stringify({...base,id,elapsedMs,straggler:elapsedMs>500}));
    await fs.writeFile(path.join(directory,'diagnostics/background.json'),JSON.stringify({...base,id:'background',elapsedMs:60000,straggler:false,sloEligible:false}));
    await fs.writeFile(path.join(directory,'diagnostics/broken.json'),'incomplete');
    const history=diagnosticsReader(directory),list=await history.list({});assert.equal(list.total,1);assert.equal(list.items[0].id,'slow');assert.equal(list.summary.transitions,2);assert.equal(list.summary.stragglers,1);
    assert.equal(list.summary.excludedTransitions,1);assert.equal(list.summary.byFunction[0].maximumMs,700);assert.equal(list.summary.byFunction[0].transitions,2);
    assert.equal((await history.list({onlyStragglers:false})).items.length,3);assert.equal((await history.list({mnemonic:'HOST'})).total,0);
    assert.equal((await history.get('background')).sloEligible,false);assert.equal((await history.get('fast')).sloEligible,true);
    await assert.rejects(history.get('../outside'));assert.equal((await history.get('slow')).elapsedMs,700);
    const {stdout}=await promisify(execFile)(process.execPath,['packages/cli/src/main.ts','strag','list','--data-dir',directory]);assert.equal(JSON.parse(stdout).items[0].id,'slow');
  }finally{await fs.rm(directory,{recursive:true,force:true});}
});

test('STRAG contracts have separate strict read shapes and retain list/get defaults',()=>{
  const {list,get,functions}=stragContract.operations;
  assert.deepEqual(JSON.parse(JSON.stringify(list.input.parse({}))),{onlyStragglers:true,limit:100});
  assert.deepEqual(get.input.parse({id:'slow'}),{id:'slow'});
  assert.throws(()=>list.input.parse({functions:true}));
  assert.throws(()=>get.input.parse({id:'slow',limit:1}));
  assert.deepEqual(functions.input.parse({}),{});
  for(const input of [undefined,null,[],{limit:1},{mnemonic:'SLOW'}])assert.throws(()=>functions.input.parse(input));
  assert.equal(functions.mutating,false);
  assert.deepEqual(functions.output.parse({mnemonics:['NOTES','SLOW']}),{mnemonics:['NOTES','SLOW']});
  assert.throws(()=>functions.output.parse({mnemonics:[],total:0}));
});

test('the functions catalog reads valid history independently of list filters and never writes records',async t=>{
  const directory=await fs.mkdtemp(path.join(tmpdir(),'cc-diagnostics-catalog-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const root=path.join(directory,'diagnostics'),history=diagnosticsReader(directory);
  assert.deepEqual(await history.functions(),{mnemonics:[]});
  assert.deepEqual(await fs.readdir(directory),[]);
  await fs.mkdir(root);
  const old=new Date(Date.now()-14*86400000).toISOString();
  const records={
    'recent.json':JSON.stringify({...transition('recent','SLOW'),straggler:true,elapsedMs:900}),
    'duplicate.json':JSON.stringify(transition('duplicate','slow')),
    'removed-pack.json':JSON.stringify(transition('removed-pack','oldPack2',old)),
    'background.json':JSON.stringify({...transition('background','HOST'),sloEligible:false}),
    'fast.json':JSON.stringify(transition('fast','NOTES')),
    'partial.json':'{"mnemonic":"PARTIAL"',
    'invalid.json':JSON.stringify({mnemonic:'INVALID'}),
    'invalid-name.json':JSON.stringify(transition('invalid-name','NOT A FUNCTION')),
    'oversized.json':JSON.stringify(transition('oversized','OVERSIZE'))+' '.repeat(65536),
    'not-history.txt':JSON.stringify(transition('not-history','IGNORED')),
  };
  await Promise.all(Object.entries(records).map(([name,contents])=>fs.writeFile(path.join(root,name),contents)));
  const before=await snapshot(root),expected={mnemonics:['HOST','NOTES','OLDPACK2','SLOW']};
  assert.deepEqual(await history.functions(),expected);
  assert.deepEqual((await history.list({})).items.map(r=>r.id),['recent']);
  assert.equal((await history.list({mnemonic:'NOTES',onlyStragglers:false,excludeMnemonics:['notes'],limit:1})).total,0);
  assert.deepEqual(await history.functions(),expected);
  assert.deepEqual(await snapshot(root),before);
});

test('the functions scan reads at most 10000 candidate files in a stable order',async t=>{
  // Mock a temporarily overfull directory without creating thousands of files.
  const entries=['z-beyond-cap.json',...Array.from({length:10000},(_,i)=>`record-${i}.json`),'not-history.txt'];
  t.mock.method(fs,'readdir',async()=>entries);
  const stat=t.mock.method(fs,'stat',async()=>({size:1}));
  t.mock.method(fs,'readFile',async (file:string)=>{
    const id=path.basename(file,'.json');
    return JSON.stringify(transition(id,id.startsWith('record-')?'F'+id.slice(7):'BEYOND'));
  });
  const history=diagnosticsReader('/unused-fixture'),{mnemonics}=await history.functions();
  assert.equal(stat.mock.callCount(),10000);
  assert.equal(mnemonics.length,10000);
  assert.ok(!mnemonics.includes('BEYOND'));
  entries.reverse();
  assert.deepEqual(await history.functions(),{mnemonics});
});

test('a list/get-only diagnostics adapter still serves legacy reads',async()=>{
  const store=new Store(':memory:');
  try{
    const row=transition('old','NOTES');
    const listResult={items:[row],total:1,truncated:false,summary:{transitions:1,excludedTransitions:0,stragglers:0,byFunction:[]}};
    const history:DiagnosticsReader={list:async input=>{
      assert.deepEqual(input,{onlyStragglers:true,limit:100});return listResult;
    },get:async id=>{assert.equal(id,row.id);return row;}};
    const dispatch=createDispatcher(store,{}, {history});
    const call=(operation:string,input:object)=>dispatch({function:'STRAG',operation,input});
    assert.deepEqual(dispatch.operations.STRAG,{list:false,get:false,functions:false});
    assert.deepEqual(await call('list',{}),listResult);
    assert.deepEqual(await call('get',{id:row.id}),row);
    assert.throws(()=>stragContract.operations.list.output.parse({...listResult,mnemonics:[]}));
    assert.throws(()=>stragContract.operations.get.output.parse({...row,mnemonics:[]}));
    assert.deepEqual(await call('functions',{}),{mnemonics:[]});
  }finally{store.close();}
});

// REQ-ST-004: use the existing CLI through the real local worker; never touch collected user history.
test('STRAG exclusions apply before limits and summary counts without deleting history',async()=>{
  const directory=await fs.mkdtemp(path.join(tmpdir(),'cc-diagnostics-filter-'));
  let service:Awaited<ReturnType<typeof startServer>>|undefined;
  try{
    await fs.mkdir(path.join(directory,'diagnostics'));
    const now=Date.now(),base={packId:'example.notes',functionId:'fixture',revision:'fixture',command:'fixture',kind:'launch',outcome:'ready',phases:{},operations:[],context:{}};
    const records=[
      ...Array.from({length:3},(_,index)=>({...base,id:'delay-'+index,mnemonic:'SLOW',startedAt:new Date(now-index).toISOString(),elapsedMs:3000,straggler:true,sloEligible:true})),
      {...base,id:'real-miss',mnemonic:'NOTES',startedAt:new Date(now-60000).toISOString(),elapsedMs:750,straggler:true,sloEligible:true},
      {...base,id:'real-fast',mnemonic:'NOTES',startedAt:new Date(now-61000).toISOString(),elapsedMs:100,straggler:false,sloEligible:true},
      {...base,id:'background',mnemonic:'NOTES',startedAt:new Date(now-62000).toISOString(),elapsedMs:99000,straggler:false,sloEligible:false},
      {...transition('former','Former',new Date(now-14*86400000).toISOString()),straggler:true,elapsedMs:900},
    ];
    await Promise.all(records.map(record=>fs.writeFile(path.join(directory,'diagnostics',record.id+'.json'),JSON.stringify(record))));
    const historyRoot=path.join(directory,'diagnostics'),before=await snapshot(historyRoot);
    const resources=path.join(directory,'resources'),runtime=path.join(resources,'toolchain','runtime');
    await fs.mkdir(runtime,{recursive:true});
    await fs.writeFile(path.join(runtime,'runtime.json'),JSON.stringify({apiEpoch:API_EPOCH,fingerprint:'fixture',imports:{}}));
    await fs.writeFile(path.join(runtime,'loader.mjs'),'export {};\n');
    service=await startServer({directory,port:0,resources});
    const {url,token}=service.connection;
    const rpc=(operation:string,input:unknown)=>fetch(`${url}/rpc`,{
      method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      body:JSON.stringify({function:'STRAG',operation,input}),
    });
    const call=async (operation:string,input:object)=>{
      const {stdout}=await promisify(execFile)(process.execPath,['packages/cli/src/main.ts','call','STRAG',operation,'--json',JSON.stringify(input),'--data-dir',directory]);
      return JSON.parse(stdout);
    };
    const list=async (input:object)=>diagnosticsListSchema.parse(await call('list',input));
    const inclusive=await list({limit:2});
    assert.deepEqual(inclusive.items.map(record=>record.id),['delay-0','delay-1']);
    assert.equal(inclusive.total,4);assert.equal(inclusive.truncated,true);
    const hidden=await list({excludeMnemonics:['slow'],limit:2});
    assert.deepEqual(hidden.items.map(record=>record.id),['real-miss']);
    assert.equal(hidden.total,1);assert.equal(hidden.truncated,false);
    assert.deepEqual(hidden.summary,{transitions:2,excludedTransitions:1,stragglers:1,byFunction:[{mnemonic:'NOTES',transitions:2,stragglers:1,maximumMs:750}]});
    assert.equal((await list({mnemonic:'slow',excludeMnemonics:['SLOW']})).total,0);
    assert.equal(transitionSchema.parse(await call('get',{id:'delay-0'})).mnemonic,'SLOW');
    const since=new Date(now-30*86400000).toISOString();
    assert.equal((await list({since,mnemonic:'FORMER'})).total,0,'legacy matching is unchanged');
    const former=await list({since,mnemonic:'FORMER',ignoreMnemonicCase:true});
    assert.deepEqual(former.items.map(({id,mnemonic})=>({id,mnemonic})),[{id:'former',mnemonic:'Former'}]);
    assert.deepEqual(former.summary.byFunction,[{mnemonic:'FORMER',transitions:1,stragglers:1,maximumMs:900}]);
    const functions={mnemonics:['FORMER','NOTES','SLOW']};
    assert.deepEqual((await service.packs.catalog()).commands.find(fn=>fn.mnemonic==='STRAG')?.operations,{list:false,get:false,functions:false});
    assert.deepEqual(await call('functions',{}),functions);
    const reply=await rpc('functions',{});
    assert.equal(reply.status,200);
    assert.deepEqual(await reply.json(),{ok:true,result:functions});
    for(const [operation,input] of [['list',{functions:true}],['get',{id:'delay-0',limit:1}],['functions',{excludeMnemonics:['SLOW']}]] as const){
      const rejection=await rpc(operation,input);
      assert.equal(rejection.status,400);
      const body=await rejection.json();
      assert.equal(body.ok,false);assert.equal(body.error.code,'validation');
    }
    assert.deepEqual(await snapshot(historyRoot),before);
  }finally{try{await service?.close();}finally{await fs.rm(directory,{recursive:true,force:true});}}
});
