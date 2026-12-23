import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {diagnosticsReader} from '../packages/backend/src/diagnostics.ts';
import {startServer} from '../packages/backend/src/server.ts';
import {diagnosticsListSchema,stragContract,transitionSchema} from '../packages/contracts/src/diagnostics.ts';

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

test('existing STRAG requests keep their wire shape after SDK validation',()=>{
  const input=stragContract.operations.list.input;
  assert.deepEqual(JSON.parse(JSON.stringify(input.parse({}))),{onlyStragglers:true,limit:100});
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
    ];
    await Promise.all(records.map(record=>fs.writeFile(path.join(directory,'diagnostics',record.id+'.json'),JSON.stringify(record))));
    service=await startServer({directory,port:0});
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
  }finally{try{await service?.close();}finally{await fs.rm(directory,{recursive:true,force:true});}}
});
