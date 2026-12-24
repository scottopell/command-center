import {addAbortListener} from 'node:events';
import {registerHooks} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {Store} from './store.ts';
import {createDispatcher,publicError,type RegisteredWorker} from './dispatcher.ts';
import {diagnosticsReader} from './diagnostics.ts';
import {storageNamespace,type PackArtifact} from '../../packs/src/manifest.ts';
import {API_EPOCH,epochError,type HostRuntime} from '../../packs/src/runtime-contract.ts';
import {privateArtifact} from '../../packs/src/private-artifact.ts';
import {AppError,type WorkerContext} from '../../sdk/src/contracts.ts';
import type {PupRequest} from './datadog.ts';

export interface ActivePack {artifact:PackArtifact;directory:string;integrity?:string}
export interface RuntimeConfiguration {directory:string;identity:string;systemRevision:string;runtime:HostRuntime;unavailable:Record<string,string>;packs:ActivePack[]}

let dispatch:ReturnType<typeof createDispatcher>|undefined,store:Store|undefined;

const readReplies=new Map<number,(message:any)=>void>();
function workerReads(id:number){
  let active=true,latest=0;
  const requests=new Map<number,(body?:any)=>void>();
  const cancelled=(dispatch:'not_sent'|'unknown')=>new AppError('mcp_cancelled','The Phoenix read was cancelled.',{dispatch});
  async function read(alias:string,args:Record<string,unknown>,{signal}:{signal?:AbortSignal}={}){
    if(!active||signal?.aborted)throw cancelled('not_sent');
    const invalid=()=>new AppError('mcp_invalid_request','Phoenix reads need an alias and JSON object arguments.',{dispatch:'not_sent'});
    if(typeof alias!=='string'||alias.length>128||args===null||typeof args!=='object'||Array.isArray(args))throw invalid();
    let encoded:string;
    try{encoded=JSON.stringify(args,(_,value:unknown)=>{
      if(value===null||['object','string','boolean'].includes(typeof value)||Number.isFinite(value))return value;
      throw invalid();
    });}catch{throw invalid();}
    if(!encoded.startsWith('{'))throw invalid();
    if(Buffer.byteLength(encoded)>64*1024)throw new AppError('mcp_too_large','The Phoenix read request exceeds the 64 KiB broker limit.',{dispatch:'not_sent'});
    if(!active||signal?.aborted)throw cancelled('not_sent');
    if(!process.connected)throw new AppError('mcp_unavailable','The Phoenix host channel is unavailable.',{dispatch:'not_sent'});
    const requestId=++latest;
    return new Promise<unknown>((resolve,reject)=>{
      const abort=()=>{if(process.connected)try{process.send?.({kind:'phoenixCancel',id,requestId},()=>{});}catch{/* IPC closed. */}};
      const listener=signal&&addAbortListener(signal,abort);
      const finish=(body?:any)=>{
        if(!requests.delete(requestId))return;
        listener?.[Symbol.dispose]();
        if(!body)reject(cancelled('unknown'));
        else if(body.ok)resolve(body.result);
        else reject(new AppError(body.error.code,body.error.message,body.error.details));
      };
      requests.set(requestId,finish);
      const failed=()=>finish({error:new AppError('mcp_unavailable','The Phoenix host channel is unavailable.',{dispatch:'unknown'})});
      try{process.send!({kind:'phoenixRead',id,requestId,alias,args:JSON.parse(encoded)},error=>{if(error)failed();});}catch{failed();}
    });
  }
  readReplies.set(id,message=>requests.get(message.requestId)?.(message.body));
  const phoenix:NonNullable<WorkerContext['phoenix']>={read(...args){
    const pending=read(...args);
    // Dropped promises must not crash the shared runtime when their handler retires.
    void pending.catch(()=>{});return pending;
  }};
  return {phoenix,close(){active=false;readReplies.delete(id);for(const finish of requests.values())finish();}};
}
const pupReplies=new Map<number,(message:any)=>void>();
function workerDatadog(id:number,ddsqlAliases:string[]=[]){
  let active=true,sequence=0,finish:((body?:any)=>void)|undefined;
  const cancelled=()=>new AppError('datadog_cancelled','The worker request ended; the Datadog read was cancelled.');
  function read<T>(request:PupRequest):Promise<T>{
    const pending=new Promise<T>((resolve,reject)=>{
      if(!active){reject(cancelled());return;}
      if(finish){reject(new AppError('datadog_busy','Await the previous Datadog read before starting another.'));return;}
      if(!process.connected){reject(new AppError('datadog_unavailable','The Datadog host channel is unavailable.'));return;}
      let encoded:string;
      try{encoded=JSON.stringify(request);if(Buffer.byteLength(encoded)>200*1024)throw new Error();}
      catch{reject(new AppError('validation','The Datadog request must be JSON and fit within the 200 KiB worker limit.'));return;}
      const requestId=++sequence;
      const complete=(body?:any)=>{
        if(finish!==complete)return;
        finish=undefined;
        if(!body)reject(cancelled());
        else if(body.ok)resolve(body.result);
        else reject(new AppError(body.error.code,body.error.message));
      };
      finish=complete;
      const failed=()=>complete({ok:false,error:{code:'datadog_unavailable',message:'The Datadog host channel is unavailable.'}});
      try{process.send!({kind:'pupRead',id,requestId,request:JSON.parse(encoded)},error=>{if(error)failed();});}catch{failed();}
    });
    // Retirement may reject a promise the pack did not await.
    void pending.catch(()=>{});
    return pending;
  }
  pupReplies.set(id,message=>{if(message.requestId===sequence)finish?.(message.body);});
  const datadog:NonNullable<WorkerContext['datadog']>={connections:()=>read({kind:'connections'}),connection:alias=>({
    metrics:{query:input=>read({kind:'query',alias,input})},
    ...(ddsqlAliases.includes(alias)&&{ddsql:{query:input=>read({kind:'ddsql',alias,input})}}),
  })};
  return {datadog,close(){active=false;pupReplies.delete(id);finish?.();}};
}
async function loadWorkers(pack:ActivePack){
  const url=pathToFileURL(path.join(pack.directory,pack.artifact.worker)).href;
  if(!pack.artifact.privatePackSource)return (await import(url)).createWorkers();
  const {worker,integrity}=await privateArtifact(pack.directory);
  if(integrity!==pack.integrity)throw new Error('The private worker no longer matches the recorded build');
  // Load the bytes we checked, keeping the file URL for relative imports and createRequire.
  const hook=registerHooks({
    resolve(specifier,context,next){
      if(specifier===url)return {url,shortCircuit:true};
      return next(specifier,context);
    },
    load(target,context,next){
      if(target===url)return {format:'module',source:worker,shortCircuit:true};
      return next(target,context);
    },
  });
  try{return (await import(url)).createWorkers();}finally{hook.deregister();}
}

process.on('message',async(message:any)=>{
  if(message.kind==='start'){
    try{
      const config=message.config as RuntimeConfiguration,registrations:Record<string,RegisteredWorker>={};
      if(config.runtime.apiEpoch!==API_EPOCH)throw new Error('Incompatible host runtime epoch');
      for(const pack of config.packs){const reason=epochError(pack.artifact.apiEpoch);if(reason)throw new Error(reason);}
      await import(pathToFileURL(path.join(config.runtime.directory,'loader.mjs')).href);
      for(const pack of config.packs){
        const workers=await loadWorkers(pack);
        for(const [name,worker]of Object.entries(workers)){
          const fn=pack.artifact.functions.find(f=>f.mnemonic===name);if(!fn)throw new Error('Worker is absent from the pack catalog');
          if(registrations[name])throw new Error('Duplicate worker');
          registrations[name]={worker:worker as any,namespace:storageNamespace(pack.artifact.id,fn.id)};
        }
      }
      store=new Store(path.join(config.directory,'data.sqlite'));dispatch=createDispatcher(store,{}, {registrations,history:diagnosticsReader(config.directory)});
      for(const pack of config.packs)for(const f of pack.artifact.functions)if(JSON.stringify(dispatch.operations[f.mnemonic]??{})!==JSON.stringify(f.operations))throw new Error('Worker operations differ from the built artifact');
      process.send?.({kind:'ready',identity:config.identity,operations:dispatch.operations});
    }catch(error){process.send?.({kind:'startupError',message:error instanceof Error?error.message:'Worker startup failed'});}
  }else if(message.kind==='call'&&dispatch){
    const reads=message.phoenix===true?workerReads(message.id):undefined;
    const pup=message.datadog===true?workerDatadog(message.id,message.ddsqlAliases):undefined;
    const capabilities={...(pup&&{datadog:pup.datadog}),...(reads&&{phoenix:reads.phoenix})};
    try{process.send?.({kind:'reply',id:message.id,body:{ok:true,result:await dispatch(message.payload,capabilities)}});}
    catch(error){const safe=publicError(error);if(safe.code==='internal')console.error('Worker request failed',error);process.send?.({kind:'reply',id:message.id,body:{ok:false,error:safe}});}
    finally{reads?.close();pup?.close();}
  }else if(message.kind==='phoenixReply'){readReplies.get(message.id)?.(message);}
  else if(message.kind==='pupReply'){pupReplies.get(message.id)?.(message);}
  else if(message.kind==='stop'){store?.close();process.exit(0);}
});
process.once('disconnect',()=>process.exit(0));
