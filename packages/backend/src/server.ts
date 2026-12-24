import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, chmod, rename, realpath, lstat, rm } from 'node:fs/promises';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { AppError } from '../../contracts/src/core.ts';
import {builtinContracts} from '../../contracts/src/builtins.ts';
import {stragContract} from '../../contracts/src/diagnostics.ts';
import { Store } from './store.ts';
import { publicError,SYSTEM_PACK } from './dispatcher.ts';
import { dataDirectory, defaultPort, standardDataDirectory } from './config.ts';
import {discoveryRequest,loadDiscovery} from './mcp-discovery.ts';
import {claimDataDirectory,leaseBusyExitCode} from './data-directory-lease.ts';
import {WorkerRuntime} from './runtime.ts';
import type {PupRead} from './datadog.ts';
import {PackManager} from '../../packs/src/manager.ts';
import {managementActionSchema} from '../../packs/src/control.ts';
import type {ActivePack} from './runtime-worker.ts';
import {API_EPOCH} from '../../packs/src/runtime-contract.ts';

export const MAX_RPC_RESPONSE_BYTES = 2 * 1024 * 1024;

// REQ-BW-001/010: one per-user loopback listener; credentials never enter page content.
export async function startServer({ directory:requested, port = defaultPort, resources, privateTools=false, pupRead }: {
  directory?: string; port?: number; resources?:string; privateTools?:boolean; pupRead?:PupRead;
} = {}) {
  const defaultDirectory=dataDirectory(),normalDirectories=[defaultDirectory,standardDataDirectory()];
  if(privateTools&&(process.platform!=='darwin'||!requested||!path.isAbsolute(requested)||normalDirectories.some(folder=>path.resolve(requested)===path.resolve(folder)))){
    throw new AppError('mcp_private_mode_required','Private Phoenix reads require macOS and a dedicated, explicit data directory.');
  }
  await mkdir(requested??defaultDirectory,{recursive:true,mode:0o700});
  const directory=await realpath(requested??defaultDirectory);
  if(privateTools&&(await Promise.all(normalDirectories.map(folder=>realpath(folder).catch(error=>{if(error.code!=='ENOENT')throw error;})))).includes(directory)){
    throw new AppError('mcp_private_mode_required','Private Phoenix reads require a dedicated data directory.');
  }
  const cleanup=new AsyncDisposableStack();
  const lease=process.platform==='darwin'?await claimDataDirectory(directory):undefined;
  if(lease)cleanup.defer(()=>lease.close());
  try{return await startLeasedServer(directory,port,resources,privateTools,lease?.fd,cleanup,pupRead);}
  catch(error){await cleanup.disposeAsync();throw error;}
}

// A distinct lease is not enough if SQLite or the pack registry shares files with another host.
async function checkPrivateDataDirectory(directory:string){
  const inspect=async(name:string,isDirectory=false)=>{
    const stat=await lstat(path.join(directory,name)).catch(error=>{if(error.code!=='ENOENT')throw error;});
    if(stat&&!(isDirectory?stat.isDirectory():stat.isFile()&&stat.nlink===1)){
      throw new AppError('mcp_private_data_invalid','Private Phoenix reads require a data directory without linked storage.');
    }
  };
  await inspect('packs',true);
  await inspect('packs/builds',true);
  for(const name of ['data.sqlite','data.sqlite-wal','data.sqlite-shm','data.sqlite-journal','packs/registry.json','packs/catalog.json'])await inspect(name);
}

async function startLeasedServer(directory:string,port:number,resources:string|undefined,privateTools:boolean,leaseFd:number|undefined,cleanup:AsyncDisposableStack,pupRead?:PupRead){
  if(privateTools)await checkPrivateDataDirectory(directory);
  await chmod(directory,0o700);
  const discovery=await loadDiscovery(directory,privateTools);
  const token=privateTools?randomBytes(32).toString('hex'):await persistentToken(directory);
  const store = new Store(path.join(directory, 'data.sqlite'));
  cleanup.defer(()=>store.close());
  const resourceRoot=resources??(import.meta.url.endsWith('.mjs')?path.dirname(fileURLToPath(import.meta.url)):fileURLToPath(new URL('../../../dist',import.meta.url)));
  const definitions={...builtinContracts,STRAG:stragContract.operations};
  const functions=['DRQS','HOST','SLOW','STRAG'].map(mnemonic=>({id:mnemonic.toLowerCase(),mnemonic,title:{DRQS:'Development request system',HOST:'Host and user services',SLOW:'Lifecycle conformance',STRAG:'Transition diagnostics'}[mnemonic]!,uiDirectory:`functions/${mnemonic.toLowerCase()}/web`,operations:Object.fromEntries(Object.entries(definitions[mnemonic as keyof typeof definitions]??{}).map(([key,value])=>[key,value.mutating]))}));
  let system:ActivePack={directory:resourceRoot,artifact:{id:SYSTEM_PACK,apiEpoch:API_EPOCH,revision:'development',worker:'worker-runtime.mjs',functions,localSourceOrigins:[]}};
  try{const catalog=JSON.parse(await readFile(path.join(resourceRoot,'catalog.json'),'utf8'));if(catalog.system?.apiEpoch===API_EPOCH)system={directory:resourceRoot,artifact:catalog.system};}catch{}
  const runtime=new WorkerRuntime(discovery,leaseFd,pupRead),packs=new PackManager(directory,path.join(resourceRoot,'toolchain'),system,runtime,store,discovery.trustedPack,leaseFd);
  cleanup.defer(()=>runtime.close());
  cleanup.defer(()=>packs.close());
  await packs.initialize();await runtime.start(await packs.configuration());await packs.publish();
  let closing:Promise<void>|undefined;
  const managementJobs=new Set<Promise<unknown>>();
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type','application/json'); res.setHeader('Cache-Control','no-store');
    // REQ-QL-009, REQ-BW-009: bound serialized bytes without pretending a completed write rolled back.
    const send = (status: number, body: unknown, mutation = false) => {
      if(res.destroyed)return;
      const failure=(code:string,message:string)=>JSON.stringify({ok:false,error:{code,message}});
      let encoded:string;
      try{encoded=JSON.stringify(body);}
      catch{status=500;encoded=failure(mutation?'outcome_unknown':'internal',mutation?'The action may have committed, but its result could not be encoded. Inspect records before retrying. No retry was attempted.':'The worker result could not be encoded.');}
      if(Buffer.byteLength(encoded,'utf8')>MAX_RPC_RESPONSE_BYTES){
        status=500;encoded=failure(mutation?'outcome_unknown':'response_too_large',mutation?'The action may have committed, but its result exceeds the response limit. Inspect records before retrying. No retry was attempted.':'The result exceeds the 2 MiB response limit. Narrow the query or open the owning app.');
      }
      res.statusCode=status;res.end(encoded);
    };
    if(closing){send(503,{ok:false,error:{code:'unavailable',message:'CommandCenter is shutting down.'}});req.resume();return;}
    const supplied = Buffer.from(req.headers.authorization?.replace(/^Bearer /,'') ?? ''); const expected = Buffer.from(token);
    if (req.headers.origin || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { send(401,{ok:false,error:{code:'unauthorized',message:'A local client credential is required'}}); req.resume(); return; }
    if (req.method === 'GET' && req.url === '/health') { send(runtime.available?200:503,{ok:runtime.available,result:{service:'command-center',version:'0.1.0',identity:runtime.identity,admissionOpen:runtime.admissionOpen,activeHandlers:runtime.activeHandlers}}); return; }
    if(req.method==='GET'&&req.url==='/catalog'){try{send(200,{ok:true,result:await packs.catalog()});}catch(error){send(503,{ok:false,error:publicError(error)});}return;}
    if(req.method==='GET'&&req.url==='/management/packs'){send(200,{ok:true,result:packs.list()});return;}
    const discovering=req.url==='/management/mcp/discover';
    if(req.method==='GET'&&discovering){send(200,{ok:true,result:discovery.aliases()});return;}
    if (req.method !== 'POST' || !['/rpc','/management/packs','/management/mcp/discover'].includes(req.url??'')) { send(404,{ok:false,error:{code:'not_found',message:'Unknown endpoint'}}); req.resume(); return; }
    try {
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of req) { bytes += chunk.length; if (bytes > 1024*1024) throw new AppError('validation','Request exceeds 1 MiB'); chunks.push(chunk); }
      let raw: unknown; try { raw = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new AppError('validation','Expected a JSON request'); }
      if(discovering){
        const request=discoveryRequest.safeParse(raw);
        if(!request.success)throw new AppError('validation','Specify one configured server alias.');
        if(res.destroyed)return;
        const controller=new AbortController();
        const cancel=()=>controller.abort();
        res.once('close',cancel);
        try{send(200,{ok:true,result:await discovery.discover(request.data.server,controller.signal)});}
        finally{res.off('close',cancel);}
        return;
      }
      if(req.url==='/management/packs'){
        if(closing)throw new AppError('unavailable','CommandCenter is shutting down; this update was not admitted.');
        const action=managementActionSchema.parse(raw);
        const job=(async()=>{
          if(action.action==='add'&&typeof action.source==='string')return packs.add(action.source);
          if(action.action==='build'&&typeof action.id==='string')return packs.build(action.id);
          if(action.action==='apply'&&typeof action.id==='string')return packs.apply(action.id,action.revision);
          if(action.action==='remove'&&typeof action.id==='string')return packs.remove(action.id);
          if(action.action==='purge'&&typeof action.id==='string')return packs.purge(action.id);
          throw new AppError('validation','Invalid pack management action');
        })();
        managementJobs.add(job);
        try{send(200,{ok:true,result:await job},true);}finally{managementJobs.delete(job);}
        return;
      }
      const caller=new AbortController(),disconnect=()=>caller.abort();
      res.once('close',disconnect);if(res.destroyed)disconnect();
      const reply=await runtime.call(raw,caller.signal).finally(()=>res.removeListener('close',disconnect));
      // Successful dispatch already established a valid registered envelope; payload flags never classify writes.
      const request=(raw&&typeof raw==='object'?raw:{}) as {function:string;operation:string};
      send(reply.ok?200:reply.error?.code==='not_found'?404:reply.error?.code==='validation'?400:500,reply,runtime.operations[request.function]?.[request.operation]===true);
    } catch (error) { const safe = publicError(error); if(safe.code==='internal')console.error('Worker request failed',error); send(safe.code === 'not_found' ? 404 : safe.code === 'validation' ? 400 : ['maintenance','unavailable'].includes(safe.code) ? 503 : 500,{ok:false,error:safe}); }
  });
  server.requestTimeout = 30000; server.headersTimeout = 10000;
  cleanup.defer(async()=>{
    runtime.beginShutdown();
    packs.beginShutdown();
    const drained=runtime.drainShutdown();
    if(server.listening){
      const closed=new Promise<void>(resolve=>server.close(()=>resolve()));
      const deadline=setTimeout(()=>server.closeAllConnections(),32_000);
      try{await closed;}finally{clearTimeout(deadline);}
    }
    // A caller may disconnect while its admitted pack update is still running.
    await Promise.allSettled(managementJobs);
    await drained;
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',()=>resolve());});
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('Missing bound address');
  const connection = { url: `http://127.0.0.1:${address.port}`, token, pid: process.pid, version: '0.1.0' };
  const temp=path.join(directory,`connection.${randomUUID()}.json`),record=JSON.stringify(connection);
  await writeFile(temp,record,{mode:0o600,flag:'wx'});
  try{await rename(temp,path.join(directory,'connection.json'));}
  catch(error){await rm(temp,{force:true});throw error;}
  return { server, store, connection,runtime,packs, close:()=>closing??=cleanup.disposeAsync() };
}

async function persistentToken(directory:string){
  const file=path.join(directory,'token');
  let token:string;
  try{token=(await readFile(file,'utf8')).trim();if(!/^[a-f0-9]{64}$/.test(token))throw new Error('Invalid local credential file');}
  catch(error:any){if(error.code!=='ENOENT')throw error;token=randomBytes(32).toString('hex');await writeFile(file,token,{mode:0o600,flag:'wx'});}
  await chmod(file,0o600);return token;
}
if (process.argv[1] && (import.meta.url === pathToFileURL(process.argv[1]).href || process.argv[1].endsWith('backend.cjs'))) {
  const {values} = parseArgs({options:{'data-dir':{type:'string'},port:{type:'string'},'private-tools':{type:'boolean'}},strict:true});
  try{
    const running=await startServer({directory:values['data-dir'],port:values.port?Number(values.port):defaultPort,privateTools:values['private-tools']});
    console.log(`CommandCenter worker listening on ${running.connection.url}`);
    for(const sig of ['SIGTERM','SIGINT'] as const)process.once(sig,()=>{
      void running.close().catch(()=>{console.error('CommandCenter backend could not shut down cleanly.');process.exitCode=1;});
    });
  }catch(error){
    if(!(error instanceof AppError)||error.code!=='data_directory_busy')throw error;
    console.error(error.message);process.exitCode=leaseBusyExitCode;
  }
}
