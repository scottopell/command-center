import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {createServer, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {waitPackReady} from './wait-pack-ready.ts';
import {startServer} from '../packages/backend/src/server.ts';
import {WorkerRuntime} from '../packages/backend/src/runtime.ts';
import {API_EPOCH} from '../packages/packs/src/runtime-contract.ts';

const exec=promisify(execFile);
const cliEntry=fileURLToPath(new URL('../packages/cli/src/main.ts',import.meta.url));
const line=(value:unknown)=>JSON.stringify(value)+'\n';
const packId='fixture.loading-docks';
const target={server:'depot-index',tool:'find_loading_docks'};
const pins={sourceRevision:'synth-source-1',schemaRevision:'synth-schema-1'};
const inputSchema={type:'object',properties:{district:{type:'string'},limit:{type:'integer'}},required:['district'],additionalProperties:false};
const hours={name:'read_depot_hours',schema_revision:'hours-1',input_schema:{type:'object',properties:{day:{enum:['mon','tue']}},required:['day']}};
const discoverFrame={v:1,op:'discover',server:target.server};
const callFrame=(limit?:number)=>({v:1,op:'call',...target,source_revision:pins.sourceRevision,schema_revision:pins.schemaRevision,
  arguments:{district:'NORTH',...(limit===undefined?{}:{limit})}});
const result={docks:['NORTH-01'],status:'partial',cursor:'next-page',details:{more:true}};
const call=(mnemonic='DOCKS')=>['call',mnemonic,'lookup','--json','{"district":"NORTH"}'];
const first={id:'dock-lookup',mnemonic:'DOCKS',title:'Loading docks',ui:'ui.tsx',uiExport:'docks',worker:'worker.ts',workerExport:'docksWorker',
  mcpReads:{'loading-docks':target}};
const second={...first,id:'dock-lookup-limited',mnemonic:'DOCK5',uiExport:'limitedDocks',workerExport:'limitedDocksWorker',mcpReads:{'first-five':target}};

type Host=Awaited<ReturnType<typeof startServer>>;
async function fixture(t:TestContext) {
  const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'cc-pt-'));
  const directory=path.join(root,'data'),source=path.join(root,'author'),socketPath=path.join(root,'b.sock');
  const configFile=path.join(directory,'mcp-broker.json'),keyFile=path.join(directory,'mcp-broker.key');
  const key=randomBytes(32).toString('hex');
  const config={version:1,socketPath,authorServers:[target.server],privateConsumer:{trustedPack:{id:packId,source},tools:[{...target,...pins}]}};
  let host:Host|undefined,connections=0,observed=0,refuseCall=false;
  let sourceRevision=pins.sourceRevision,schemaRevision=pins.schemaRevision;
  let heldCall:((socket:Socket)=>void)|undefined;
  const frames:unknown[]=[],sockets=new Set<Socket>();
  // Only this disposable Unix socket can answer. The two names are synthetic; no provider exists.
  const broker=createServer(socket=>{
    connections++;
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>sockets.delete(socket));
    let pending='';
    socket.on('data',chunk=>{
      pending+=chunk;
      if(!pending.includes('\n'))return;
      try {
        const {token,...request}=JSON.parse(pending);
        frames.push({authenticated:token===key,request});
        if(token!==key){socket.end(line({v:1,ok:false,code:'unauthenticated',dispatch:'not_sent'}));return;}
        if(request.v!==1||request.server!==target.server){socket.destroy();return;}
        if(request.op==='discover'){
          socket.end(line({v:1,ok:true,source_revision:sourceRevision,tools:[
            {name:target.tool,schema_revision:schemaRevision,input_schema:inputSchema},hours,
          ]}));
        }else if(request.op==='call'&&request.tool===target.tool&&request.source_revision===sourceRevision&&request.schema_revision===schemaRevision){
          if(request.arguments?.district==='WAIT'&&heldCall){heldCall(socket);return;}
          socket.end(line(refuseCall?{v:1,ok:false,code:'reauth_required',dispatch:'not_sent'}:{v:1,ok:true,data:result}));
        }else{
          socket.end(line({v:1,ok:false,code:'denied',dispatch:'not_sent'}));
        }
      }catch{frames.push({malformed:true});socket.destroy();}
    });
  });
  const stop=async()=>{const previous=host;host=undefined;await previous?.close();};
  t.after(async()=>{
    try{await stop();}finally{
      for(const socket of sockets)socket.destroy();
      try{if(broker.listening)await new Promise<void>((resolve,reject)=>broker.close(error=>error?reject(error):resolve()));}
      finally{await fs.rm(root,{recursive:true,force:true});}
    }
  });
  const writeConfig=(value:unknown)=>fs.writeFile(configFile,line(value),{mode:0o600});
  await fs.mkdir(directory,{mode:0o700});
  await fs.mkdir(source);
  await writeConfig(config);
  await fs.writeFile(keyFile,key+'\n',{mode:0o600});
  broker.listen(socketPath);
  await once(broker,'listening');
  await fs.chmod(socketPath,0o600);

  const start=async(privateTools=true)=>{assert.equal(host,undefined);return host=await startServer({directory,port:0,privateTools});};
  const run=(...args:string[])=>exec(process.execPath,[cliEntry,...args,'--data-dir',directory],{timeout:30_000});
  const parse=(text:string)=>{
    assert.ok(!text.includes(key)&&(!host||!text.includes(host.connection.token)),'CLI output must not expose fixture credentials');
    return JSON.parse(text);
  };
  const cli=async<T=unknown>(...args:string[]):Promise<T>=>parse((await run(...args)).stdout);
  const cliFails=(code:string,args:string[],details?:unknown)=>assert.rejects(run(...args),error=>{
    const failure=error as {code?:number;stdout:string;stderr:string};
    assert.equal(failure.code,1);
    assert.equal(failure.stdout,'');
    const {error:reported}=parse(failure.stderr);
    assert.equal(reported.code,code);
    if(details!==undefined)assert.deepEqual(reported.details,details);
    return true;
  });
  const expectExchanges=(...requests:unknown[])=>{
    observed+=requests.length;
    assert.equal(connections,observed,'unexpected contact with the broker');
    assert.deepEqual(frames.splice(0),requests.map(request=>({authenticated:true,request})));
  };
  const writeManifest=(functions:object[],id=packId)=>fs.writeFile(path.join(source,'command-center.json'),line({id,apiEpoch:API_EPOCH,functions}));
  const writePack=async()=>{
    await writeManifest([first]);
    await fs.writeFile(path.join(source,'ui.tsx'),`
import {defineFunction} from '@command-center/sdk';
export const docks=defineFunction({mnemonic:'DOCKS',title:'Loading docks',prepare:()=>({}),View:()=>null});
export const limitedDocks=defineFunction({mnemonic:'DOCK5',title:'Loading docks',prepare:()=>({}),View:()=>null});
`);
    await fs.writeFile(path.join(source,'worker.ts'),`
import {z} from 'zod';
import {AppError,defineWorker,type WorkerContext} from '@command-center/sdk/worker';
import {defineContract,operation} from '@command-center/sdk/contracts';
const output=z.strictObject({docks:z.array(z.string()),status:z.literal('partial'),cursor:z.string(),details:z.strictObject({more:z.boolean()})});
const lookup=operation(z.strictObject({district:z.string()}),output);
const cancel=operation(z.strictObject({}),z.boolean());
const pending=new Map<string,AbortController>();
async function read({phoenix}:WorkerContext,alias:string,args:{district:string;limit?:number}) {
  if(!phoenix)throw new AppError('phoenix_host_required','This host does not support Phoenix reads.');
  return output.parse(await phoenix.read(alias,args,{signal:AbortSignal.timeout(5_000)}));
}
export const docksWorker=defineWorker(defineContract('DOCKS',{lookup,cancel}),{
  async lookup(context,{district}) {
    if(district==='EARLY')return output.parse(await context.phoenix!.read('loading-docks',{district},{signal:AbortSignal.abort()}));
    if(district!=='WAIT')return read(context,'loading-docks',{district});
    const controller=new AbortController();pending.set(district,controller);
    // Other listeners do not suppress the SDK's cancellation forwarding.
    controller.signal.addEventListener('abort',event=>event.stopImmediatePropagation());
    try{return output.parse(await context.phoenix!.read('loading-docks',{district},{signal:controller.signal}));}
    finally{pending.delete(district);}
  },
  async cancel(){const controller=pending.get('WAIT');controller?.abort();return Boolean(controller);},
});
export const limitedDocksWorker=defineWorker(defineContract('DOCK5',{lookup}),{
  lookup:(context,{district})=>read(context,'first-five',{district,limit:5}),
});
`);
  };
  const candidate=async(...args:string[])=>{
    const {candidate}=await cli<{candidate?:string}>('pack',...args);
    assert.ok(candidate);
    return candidate;
  };
  const apply=async(revision:string)=>{
    assert.ok(host);
    await waitPackReady(host.packs,packId,revision);
    return cli('pack','apply',packId,'--revision',revision);
  };
  return {root,directory,source,config,configFile,writeConfig,start,stop,cli,cliFails,expectExchanges,writeManifest,writePack,candidate,apply,
    setRevisions(source=pins.sourceRevision,schema=pins.schemaRevision){sourceRevision=source;schemaRevision=schema;},
    holdCall(){return new Promise<Socket>(resolve=>{heldCall=resolve;});},
    setRefusal(value:boolean){refuseCall=value;}};
}

const macOS={skip:process.platform!=='darwin',timeout:90_000};
const notSent={dispatch:'not_sent'};
const rejectStart=(options:Parameters<typeof startServer>[0],code:string)=>
  assert.rejects(async()=>{const opened=await startServer(options);await opened.close();},{code});

test('private Phoenix reads dispatch from compiled installed workers only under the reviewed revision',macOS,async t=>{
  const f=await fixture(t);
  await f.writePack();
  const firstHost=await f.start();
  const policy=await fs.readFile(f.configFile);
  const {server,tool}=target;
  assert.deepEqual(await f.cli('phoenix','discover'),{servers:[server]});
  f.expectExchanges();
  const tools=[{
    tool,schemaRevision:pins.schemaRevision,inputSchema,argumentType:'{ "district": string; "limit"?: number; }',resultType:'unknown',availability:'approved',
  },{
    tool:hours.name,schemaRevision:hours.schema_revision,inputSchema:hours.input_schema,
    argumentType:'{ "day": "mon" | "tue"; }',resultType:'unknown',availability:'unavailable',reason:'not_approved',
  }];
  const catalog={server,sourceRevision:pins.sourceRevision,tools};
  assert.deepEqual(await f.cli('phoenix','discover',server),catalog);
  f.expectExchanges(discoverFrame);

  const other=path.join(f.root,'other');
  await fs.cp(f.source,other,{recursive:true});
  await f.cliFails('phoenix_pack_not_trusted',['pack','add',other]); // Correct ID, wrong source.
  await f.writeManifest([first],'fixture.other');
  await f.cliFails('phoenix_pack_not_trusted',['pack','add',f.source]); // Correct source, wrong ID.
  assert.deepEqual(await f.cli('pack','list'),[]);
  await f.writeManifest([first]);
  const initial=await f.candidate('add',f.source);
  await f.cliFails('not_found',call());
  f.expectExchanges();
  await f.apply(initial);
  assert.deepEqual(await f.cli(...call()),result);
  f.expectExchanges(discoverFrame,callFrame());

  f.setRefusal(true);
  await f.cliFails('mcp_reauth_required',call(),notSent);
  f.expectExchanges(discoverFrame,callFrame());
  f.setRefusal(false);

  const lookup=(district:string)=>['call','DOCKS','lookup','--json',JSON.stringify({district})];
  await f.cliFails('mcp_cancelled',lookup('EARLY'),notSent);
  f.expectExchanges();
  const seen=f.holdCall();
  const cancelled=f.cliFails('mcp_cancelled',lookup('WAIT'),{dispatch:'unknown'});
  const socket=await Promise.race([seen,cancelled.then(()=>{throw new Error('Read ended before dispatch');})]);
  const closed=once(socket,'close');
  assert.deepEqual(await f.cli(...call()),result); // Independent handler while the first read is pending.
  assert.equal(await f.cli('call','DOCKS','cancel','--json','{}'),true);
  await Promise.all([cancelled,closed]);
  f.expectExchanges(discoverFrame,{...callFrame(),arguments:{district:'WAIT'}},discoverFrame,callFrame());

  // A second function can name the same reviewed read without editing the byte-for-byte policy.
  const connectionFile=path.join(f.directory,'connection.json');
  const connection=await fs.readFile(connectionFile);
  await f.writeManifest([first,second]);
  const revision=await f.candidate('build',packId);
  assert.notEqual(revision,initial);
  await f.cliFails('not_found',call('DOCK5'));
  f.expectExchanges();
  await f.apply(revision);
  assert.deepEqual(await f.cli(...call('DOCK5')),result);
  f.expectExchanges(discoverFrame,callFrame(5));
  assert.deepEqual(await fs.readFile(connectionFile),connection,'applying the build did not restart the service');

  await f.stop();
  const restarted=await f.start();
  assert.notEqual(restarted,firstHost);
  assert.equal((await f.cli<{active?:string}[]>('pack','list'))[0].active,revision);
  assert.deepEqual(await f.cli('phoenix','discover',server),catalog);
  assert.deepEqual(await f.cli(...call('DOCK5')),result);
  f.expectExchanges(discoverFrame,discoverFrame,callFrame(5));

  f.setRevisions(pins.sourceRevision,'synth-schema-drift');
  assert.deepEqual(await f.cli('phoenix','discover',server),{...catalog,tools:[
    {...tools[0],schemaRevision:'synth-schema-drift',availability:'unavailable',reason:'approval_stale'},tools[1],
  ]});
  await f.cliFails('mcp_stale_capability',call('DOCK5'),notSent);
  f.expectExchanges(discoverFrame,discoverFrame); // Stale metadata never becomes a call or changes the pins.
  f.setRevisions('synth-source-drift');
  await f.cliFails('mcp_source_changed',call('DOCK5'),notSent);
  f.expectExchanges(discoverFrame);
  f.setRevisions();

  // An alias declared by a different function does not make it available to DOCKS.
  await f.writeManifest([{...first,mcpReads:undefined},{...second,mcpReads:{...first.mcpReads,'first-five':{server,tool:hours.name}}}]);
  const deniedRevision=await f.candidate('build',packId);
  await f.apply(deniedRevision);
  await f.cliFails('phoenix_tool_not_declared',call(),notSent);
  await f.cliFails('phoenix_tool_not_approved',call('DOCK5'),notSent);
  f.expectExchanges();
  await f.writeManifest([first],'fixture.renamed');
  await f.cliFails('build_failed',['pack','build',packId]);
  assert.equal((await f.cli<{active?:string}[]>('pack','list'))[0].active,deniedRevision);
  assert.deepEqual(await fs.readFile(f.configFile),policy);
});

test('a private Phoenix policy requires explicit mode and does not admit another pack registration',macOS,async t=>{
  const f=await fixture(t);
  const {directory,config}=f;
  const options={directory,port:0,privateTools:true};
  await rejectStart({directory,port:0},'mcp_private_mode_required');
  await f.writeConfig({...config,unexpected:true});
  await rejectStart(options,'mcp_configuration');
  const consumer=config.privateConsumer;
  await f.writeConfig({...config,privateConsumer:{...consumer,tools:[...consumer.tools,...consumer.tools]}});
  await rejectStart(options,'mcp_configuration');
  await f.writeConfig(config);
  const registry=path.join(directory,'packs','registry.json');
  await fs.mkdir(path.dirname(registry),{recursive:true});
  await fs.writeFile(registry,line([{id:'fixture.other',source:f.source,status:'changed'}]));
  await rejectStart(options,'phoenix_pack_not_trusted');
  f.expectExchanges();
});

test('normal-mode builds cannot acquire private reads on apply or restart',macOS,async t=>{
  const f=await fixture(t);
  await f.writePack();
  const {privateConsumer,...authorOnly}=f.config;
  await f.writeConfig(authorOnly);
  await f.start(false);
  await f.cliFails('mcp_private_mode_required',['pack','add',f.source]);
  assert.deepEqual(await f.cli('pack','list'),[]);
  // Keep the worker code but remove its declaration to produce a valid normal-mode build.
  await f.writeManifest([{...first,mcpReads:undefined}]);
  const candidate=await f.candidate('add',f.source);
  await f.stop();

  await f.writeConfig({...authorOnly,privateConsumer});
  await f.start();
  await f.cliFails('phoenix_pack_not_trusted',['pack','apply',packId,'--revision',candidate]);
  assert.equal((await f.cli<{active?:string}[]>('pack','list'))[0].active,undefined);
  f.expectExchanges();
  await f.stop();

  await f.writeConfig(authorOnly);
  await f.start(false);
  await f.apply(candidate);
  await f.cliFails('phoenix_host_required',call()); // The installed worker has no private API in normal mode.
  f.expectExchanges();
  await f.stop();
  await f.writeConfig(f.config);
  await rejectStart({directory:f.directory,port:0,privateTools:true},'phoenix_pack_not_trusted');
  f.expectExchanges();
});

test('a distinct private directory cannot share SQLite or pack storage',macOS,async t=>{
  const f=await fixture(t);
  const options={directory:f.directory,port:0,privateTools:true};
  const other=path.join(f.root,'other-data');
  const database=path.join(other,'data.sqlite');
  await fs.mkdir(path.join(other,'packs'),{recursive:true});
  await fs.writeFile(database,'other profile');
  for(const name of ['data.sqlite','data.sqlite-wal','data.sqlite-shm','data.sqlite-journal','packs']){
    const entry=path.join(f.directory,name);
    await fs.symlink(name==='packs'?path.join(other,name):database,entry);
    await rejectStart(options,'mcp_private_data_invalid');
    await fs.unlink(entry);
  }
  const entry=path.join(f.directory,'data.sqlite');
  await fs.link(database,entry);
  await rejectStart(options,'mcp_private_data_invalid');
  await fs.unlink(entry);
  assert.equal(await fs.readFile(database,'utf8'),'other profile');
  await assert.rejects(fs.stat(path.join(f.directory,'connection.json')),{code:'ENOENT'});
  f.expectExchanges();
  await f.start();
});

test('private builds must still match compiler output at apply, rebuild and runtime start',macOS,async t=>{
  const f=await fixture(t);
  await f.writePack();
  const host=await f.start();
  const revision=await f.candidate('add',f.source);
  const builds=path.join(f.directory,'packs','builds');
  const entry=path.join(builds,revision,'worker.mjs');
  const original=await fs.readFile(entry);
  const changed=Buffer.concat([original,Buffer.from('\n// different fixture bytes\n')]);
  await fs.writeFile(entry,changed);
  await f.cliFails('phoenix_artifact_changed',['pack','apply',packId,'--revision',revision]);
  await f.cliFails('build_failed',['pack','build',packId]);
  await fs.writeFile(entry,original);
  assert.equal(await f.candidate('build',packId),revision);
  await f.apply(revision);
  const config=await host.packs.configuration();
  await f.stop();

  // The runtime verifies against the recorded build even when handed an earlier configuration.
  const runtime=new WorkerRuntime();
  try{
    await fs.writeFile(entry,changed);
    await assert.rejects(runtime.start(config),/private worker no longer matches/);
    await rejectStart({directory:f.directory,port:0,privateTools:true},'phoenix_artifact_changed');
    await fs.writeFile(entry,original);
    const moved=path.join(f.root,'moved-builds');
    await fs.rename(builds,moved);
    await fs.symlink(moved,builds);
    await assert.rejects(runtime.start(config),/Invalid private build directory/);
    await fs.unlink(builds);
    await fs.rename(moved,builds);
  }finally{await runtime.close();}
  await f.start();
  assert.deepEqual(await f.cli(...call()),result);
  f.expectExchanges(discoverFrame,callFrame());
});

test('an admitted pack add finishes its initial build after shutdown starts',macOS,async t=>{
  const f=await fixture(t);
  await f.writePack();
  const host=await f.start();
  const admitted=host.packs.add(f.source);
  host.packs.beginShutdown();
  await assert.rejects(host.packs.build(packId),{code:'unavailable'});
  const {candidate}=await admitted;
  assert.ok(candidate);
  await f.stop();
  await f.start();
  await f.apply(candidate);
  assert.deepEqual(await f.cli(...call()),result);
  f.expectExchanges(discoverFrame,callFrame());
});

test('a private host keeps its connection when a second start contends for the same directory', {skip:process.platform!=='darwin',timeout:30_000},async t=>{
  const f=await fixture(t);
  const host=await f.start();
  const connection=path.join(f.directory,'connection.json');
  const before=await fs.readFile(connection);
  const alias=path.join(f.root,'same-directory');
  await fs.symlink(f.directory,alias);
  for(const privateTools of [false,true]){
    await rejectStart({directory:alias,port:0,privateTools},'data_directory_busy');
  }
  assert.deepEqual(await fs.readFile(connection),before);
  assert.deepEqual(await f.cli('pack','list'),[]);
  f.expectExchanges();
  await f.stop();
  assert.notEqual(await f.start(),host);
  f.expectExchanges();
});
