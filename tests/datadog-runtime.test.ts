import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {startServer} from '../packages/backend/src/server.ts';
import type {PupRead} from '../packages/backend/src/datadog.ts';
import {storageNamespace} from '../packages/packs/src/manifest.ts';
import type {DatadogConnectionInfo,DatadogMetricsResult} from '@command-center/sdk/worker';

const packId='test.datadog-runtime';
const connections:DatadogConnectionInfo[]=[
  {alias:'sample-east',site:'datadoghq.com',orgUuid:null,status:'expired',expiresAt:null,hasRefresh:false,scopes:[]},
  {alias:'sample-west',site:'datadoghq.eu',orgUuid:'sample-org',status:'valid',expiresAt:null,hasRefresh:true,scopes:['metrics_read']},
];
const bounds={query:' avg:fixture.requests{test:a+b} by {host} ',from:1_750_000_021,to:1_750_000_183};
const metrics:DatadogMetricsResult={connection:{alias:'sample-west',site:'datadoghq.eu',orgUuid:'sample-org'},...bounds,
  series:[{metric:'fixture.requests',scope:'host:fake',tags:['host:fake'],points:[[1_750_000_021_000,4],[1_750_000_081_000,null]],interval:60_000}]};
const inspect={alias:'sample-west',bounds};
const queryRequest={kind:'query',alias:inspect.alias,input:bounds};

async function until(check:()=>boolean,message:string){
  const deadline=Date.now()+5_000;
  while(!check()){if(Date.now()>=deadline)throw new Error(message);await delay(10);}
}
function waitForAbort(signal:AbortSignal):Promise<never>{
  return new Promise((_,reject)=>{
    if(signal.aborted)reject(signal.reason);
    else signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  });
}

async function makePack(root:string){
  const source=path.join(root,'source');
  await fs.cp('examples/notes-pack',source,{recursive:true});
  const manifestPath=path.join(source,'command-center.json');
  const manifest=JSON.parse(await fs.readFile(manifestPath,'utf8'));
  await fs.writeFile(manifestPath,JSON.stringify({...manifest,id:packId}));
  await fs.appendFile(path.join(source,'contract.ts'),`
    export const fixtureContract=defineContract('NOTES',{
      ...contract.operations,
      inspect:operation(z.strictObject({alias:z.string(),bounds:z.strictObject({query:z.string(),from:z.number(),to:z.number()}),wait:z.boolean().optional()}),z.unknown()),
      retire:operation(z.strictObject({}),z.literal(true)),
    });
  `);
  await fs.writeFile(path.join(source,'worker.ts'),`
    import {AppError,defineWorker,type DatadogClient,type WorkerContext} from '@command-center/sdk/worker';
    import {fixtureContract} from './contract.ts';
    function client(ctx:WorkerContext):DatadogClient{
      if(!ctx.datadog)throw new AppError('fixture_missing','The host did not supply Datadog.');
      return ctx.datadog;
    }
    async function readNotes({kv}:WorkerContext){
      return (await kv.list('note/')).map(({key,value})=>({key,text:String(value)}));
    }
    async function release({kv}:WorkerContext,key:string){
      const deadline=Date.now()+8_000;
      while(!await kv.get('release/'+key)){
        if(Date.now()>=deadline)throw new Error('Fixture gate did not open: '+key);
        await new Promise(resolve=>setTimeout(resolve,10));
      }
    }
    export const notesWorker=defineWorker(fixtureContract,{
      // A context without Datadog still type-checks against the standalone SDK.
      read:({kv})=>readNotes({kv}),
      async inspect(ctx,{alias,bounds,wait}){
        if(wait)await release(ctx,'inspect');
        const connections=await client(ctx).connections();
        return {connections,metrics:await client(ctx).connection(alias).metrics.query(bounds)};
      },
      async save(ctx,{text}){
        await ctx.kv.put('note/'+text,'started');
        try{await client(ctx).connections();throw new Error('Expected Pup cancellation');}
        catch(error){if(!(error instanceof Error)||!('code' in error)||error.code!=='datadog_cancelled')throw error;}
        await release(ctx,text);
        await ctx.kv.put('note/'+text,'finished after Pup cancellation');
        return {saved:true as const};
      },
      async retire(ctx){
        void client(ctx).connections();
        await release(ctx,'retire');
        return true as const;
      },
    });
  `);
  return source;
}

// REQ-DD-003/005/006, REQ-PK-006: real loopback, installed worker and IPC; no Pup or network provider.
test('Pup is opt-in for the trusted private pack and does not own admitted handlers',{skip:process.platform!=='darwin'},async t=>{
  const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'cc-dd-'));
  let host:Awaited<ReturnType<typeof startServer>>|undefined;
  t.after(async()=>{try{await host?.close();}finally{await fs.rm(root,{recursive:true,force:true});}});
  const source=await makePack(root);
  let reader:PupRead=async()=>{throw new Error('Unexpected Pup read');};
  const directory=path.join(root,'data'),configFile=path.join(directory,'mcp-broker.json');
  await fs.mkdir(directory,{mode:0o700});
  const config={version:1,socketPath:path.join(root,'unused.sock'),
    privateConsumer:{trustedPack:{id:packId,source},tools:[]}};
  const writeConfig=(value:unknown)=>fs.writeFile(configFile,JSON.stringify(value),{mode:0o600});
  await writeConfig(config);
  await fs.writeFile(path.join(directory,'mcp-broker.key'),'b'.repeat(64),{mode:0o600});
  const start=()=>startServer({directory,port:0,privateTools:true,pupRead:(request,signal)=>reader(request,signal)});
  host=await start();
  await host.packs.add(source);
  await host.packs.apply(packId,host.packs.list().find(pack=>pack.id===packId)!.candidate!);
  await t.test('no pins means no client, even when a reader is supplied',async()=>{
    assert.equal((await rpc('inspect',inspect)).error?.code,'fixture_missing');
  });
  await host.close();
  const pins=connections.map(({alias,site})=>({alias,site}));
  const withPins=(pupConnections:unknown)=>({...config,privateConsumer:{...config.privateConsumer,pupConnections}});
  await writeConfig(withPins([pins[0],pins[0]]));
  await assert.rejects(start(),{code:'mcp_configuration'});
  await writeConfig(withPins(pins));
  await assert.rejects(startServer({directory,port:0}),{code:'mcp_private_mode_required'});
  host=await start();
  const service=host,kv=service.store.scoped(storageNamespace(packId,'notes'));
  async function rpc(operation:string,input:unknown={},signal=AbortSignal.timeout(10_000)){
    const service=host!;
    const response=await fetch(service.connection.url+'/rpc',{
      method:'POST',headers:{Authorization:`Bearer ${service.connection.token}`,'Content-Type':'application/json'},
      body:JSON.stringify({function:'NOTES',operation,input}),signal,
    });
    return response.json() as Promise<{ok:boolean;result?:unknown;error?:{code:string}}>;
  }

  await t.test('awaits connections and forwards the selected alias and unchanged bounds over IPC',async()=>{
    const requests:unknown[]=[];
    reader=async request=>{requests.push(request);return requests.length===1?connections:metrics;};
    assert.deepEqual(await rpc('inspect',inspect),{ok:true,result:{connections,metrics}});
    assert.deepEqual(requests,[{kind:'connections'},queryRequest]);
  });

  await t.test('disconnect cancels only that Pup read and the admitted write still finishes',async()=>{
    const signals:AbortSignal[]=[];
    let finishUnrelated!:(result:DatadogMetricsResult)=>void;
    const unrelated=new Promise<DatadogMetricsResult>(resolve=>{finishUnrelated=resolve;});
    reader=async(_request,signal)=>{
      signals.push(signal);
      if(signals.length===1)return waitForAbort(signal);
      return signals.length===2?connections:unrelated;
    };
    const controller=new AbortController();
    const dropped=rpc('save',{text:'disconnect'},controller.signal).then(()=>undefined,(error:unknown)=>error);
    let other:ReturnType<typeof rpc>|undefined;
    try{
      await until(()=>signals.length===1,'Write did not reach the Pup reader');
      other=rpc('inspect',inspect);
      await until(()=>signals.length===3,'Unrelated query did not reach the Pup reader');
      controller.abort();
      const error=await dropped;
      assert.ok(error instanceof Error);
      assert.equal(error.name,'AbortError');
      await until(()=>signals[0].aborted,'Pup read was not cancelled by disconnect');
      assert.equal(signals[0].reason.code,'datadog_cancelled');
      assert.equal(signals[2].aborted,false);
      assert.equal(service.runtime.activeHandlers,2);
      assert.equal(await kv.get('note/disconnect'),'started');
      finishUnrelated(metrics);
      assert.deepEqual(await other,{ok:true,result:{connections,metrics}});
      assert.equal(service.runtime.activeHandlers,1);
    }finally{
      controller.abort();finishUnrelated(metrics);
      await kv.put('release/disconnect',true);
      await other?.catch(()=>{});
    }
    await until(()=>service.runtime.activeHandlers===0,'The admitted write did not finish');
    assert.deepEqual(await rpc('read'),{ok:true,result:[{key:'note/disconnect',text:'finished after Pup cancellation'}]});
  });

  await t.test('counts time before the first read against the admission budget',async t=>{
    let time=performance.now(),reads=0;
    t.mock.method(performance,'now',()=>time);
    reader=async()=>{reads++;return connections;};
    const pending=rpc('inspect',{...inspect,wait:true});
    await until(()=>service.runtime.activeHandlers===1,'Handler was not admitted');
    time+=20_001;
    await kv.put('release/inspect',true);
    const reply=await pending;
    assert.equal(reply.error?.code,'datadog_timeout');
    assert.equal(reads,0);
  });

  await t.test('retires an unawaited read when its handler returns',async()=>{
    let started:AbortSignal|undefined;
    reader=async(_request,signal)=>{started=signal;return waitForAbort(signal);};
    const pending=rpc('retire');
    await until(()=>started!==undefined,'Unawaited read did not reach the Pup reader');
    await kv.put('release/retire',true);
    assert.deepEqual(await pending,{ok:true,result:true});
    assert.equal(started?.aborted,true);
    assert.equal(started?.reason.code,'datadog_cancelled');
  });

  await t.test('worker exit cancels Pup and reports the interrupted write as outcome_unknown',async()=>{
    let started:AbortSignal|undefined;
    reader=async(_request,signal)=>{started=signal;return waitForAbort(signal);};
    const pending=rpc('save',{text:'exit'});
    await until(()=>started!==undefined,'Write did not reach the Pup reader');
    await service.runtime.drainShutdown(0);
    assert.equal((await pending).error?.code,'outcome_unknown');
    assert.equal(started?.aborted,true);
    assert.equal(service.runtime.activeHandlers,0);
    assert.equal(await kv.get('note/exit'),'started');
  });
});
