import {fork,type ChildProcess} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {addAbortListener} from 'node:events';
import {AppError} from '../../contracts/src/core.ts';
import type {RuntimeConfiguration} from './runtime-worker.ts';
import {API_EPOCH} from '../../packs/src/runtime-contract.ts';
import {publicError} from './dispatcher.ts';
import type {DiscoveryService} from './mcp-discovery.ts';
import {createPupReader,pupBudgetMs,pupCancelled,pupTimedOut,type PupRead} from './datadog.ts';

type ReadScope={
  session:NonNullable<ReturnType<DiscoveryService['openReadSession']>>;
  lifetime:AbortController;
  latest:number;
  requests:Map<number,AbortController>;
};
type PupScope={deadline:number;lifetime:AbortController;latest:number;reading:boolean};
type Pending={resolve:(body:any)=>void;reject:(error:Error)=>void;mutation:boolean;reads?:ReadScope;pup?:PupScope};

// REQ-PK-006/007: one shared replaceable runtime; pending tracks handlers, not sockets.
export class WorkerRuntime {
  private child?:ChildProcess;
  private sequence=0;
  private pending=new Map<number,Pending>();
  private accepting=true;
  private closing=false;
  private readonly discovery?:DiscoveryService;
  private readonly leaseFd?:number;
  private readonly pupRead?:PupRead;
  private readonly ddsqlAliases:string[];
  constructor(discovery?:DiscoveryService,leaseFd?:number,pupRead?:PupRead){
    this.discovery=discovery;this.leaseFd=leaseFd;
    const connections=discovery?.pupConnections;
    this.ddsqlAliases=connections?.filter(pin=>pin.ddsql).map(pin=>pin.alias)??[];
    if(connections?.length)this.pupRead=pupRead??createPupReader({connections});
  }
  private ready=false;
  private configuration?:RuntimeConfiguration;
  operations:Record<string,Record<string,boolean>>={};
  identity='';
  private revisions:Record<string,string>={};
  private unavailable:Record<string,string>={};
  get activeHandlers(){return this.pending.size;}
  get available(){return this.ready && Boolean(this.child?.connected);}
  get admissionOpen(){return this.accepting&&!this.closing;}
  beginShutdown(){this.closing=true;}
  async start(configuration:RuntimeConfiguration){
    this.ready=false;this.configuration=configuration;
    this.unavailable=configuration.unavailable;
    this.revisions=Object.fromEntries([...['DRQS','HOST','STRAG'].map(name=>[name,configuration.systemRevision]),...configuration.packs.flatMap(p=>p.artifact.functions.map(f=>[f.mnemonic,p.artifact.revision]))]);
    const entry=new URL(import.meta.url.endsWith('.mjs')?'./worker-runtime.mjs':'./runtime-worker.ts',import.meta.url);
    const stdio:Array<'ignore'|'inherit'|'ipc'|number>=['ignore','inherit','inherit','ipc'];
    if(this.leaseFd!==undefined)stdio.push(this.leaseFd);
    const child=fork(fileURLToPath(entry),[],{stdio,serialization:'json'});this.child=child;
    try{await new Promise<void>((resolve,reject)=>{
      let settled=false;const timer=setTimeout(()=>finish(new Error('Worker startup exceeded 10 seconds')),10000);
      const finish=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(timer);if(error)reject(error);else resolve();};
      child.on('message',(message:any)=>{
        if(this.child!==child)return;
        if(message.kind==='ready'){if(message.identity!==configuration.identity){finish(new Error('Worker installation identity mismatch'));return;}this.operations=message.operations;this.identity=message.identity;this.ready=true;finish();}
        else if(message.kind==='startupError')finish(new Error(message.message));
        else if(message.kind==='reply')this.pending.get(message.id)?.resolve(message.body);
        else if(message.kind==='phoenixRead')void this.read(child,message);
        else if(message.kind==='phoenixCancel')this.pending.get(message.id)?.reads?.requests.get(message.requestId)?.abort();
        else if(message.kind==='pupRead')void this.readPup(child,message);
      });
      child.once('error',error=>finish(error));
      child.once('disconnect',()=>{
        if(this.child===child)for(const waiter of this.pending.values())waiter.pup?.lifetime.abort(pupCancelled());
      });
      child.once('exit',()=>{
        finish(new Error('Worker process exited during startup'));
        if(this.child===child){
          this.child=undefined;this.ready=false;
          for(const waiter of this.pending.values())waiter.reject(new AppError(waiter.mutation?'outcome_unknown':'unavailable',waiter.mutation?'Worker stopped; the operation may have committed. Inspect records before retrying.':'The worker process is unavailable.'));
        }
      });
      try{child.send({kind:'start',config:configuration},error=>{if(error)finish(error);});}
      catch(error){finish(error instanceof Error?error:new Error('Worker startup IPC failed'));}
    });}catch(error){await this.stopChild(child,false);throw error;}
  }
  async call(payload:any,caller?:AbortSignal){
    if(this.closing)throw new AppError('unavailable','CommandCenter is shutting down; this request was not admitted');
    if(!this.accepting)throw new AppError('maintenance','CommandCenter is applying an update; this request was not admitted');
    if(!this.available)throw new AppError('unavailable','The worker process is unavailable');
    if(payload?.apiEpoch!==undefined&&payload.apiEpoch!==API_EPOCH)throw new AppError('update_required','Update required: this view uses a different API epoch. Restart the matching CommandCenter app. This request was not admitted.');
    if(Object.hasOwn(this.unavailable,payload?.function))throw new AppError('update_required',this.unavailable[payload.function]);
    if(payload?.revision&&payload.revision!==this.revisions[payload.function])throw new AppError('conflict','The function has been updated. Relaunch before making another request. This request was not admitted.');
    const id=++this.sequence,mutation=this.operations[payload?.function]?.[payload?.operation]===true;
    // Resolve the capability from the admitted function's active artifact, not from IPC input.
    let reads:ReadScope|undefined,pup:PupScope|undefined;
    const trusted=this.discovery?.trustedPack;
    if(trusted&&typeof payload?.function==='string'&&typeof payload.operation==='string'&&Object.hasOwn(this.operations[payload.function]??{},payload.operation)){
      const pack=this.configuration?.packs.find(p=>p.artifact.id===trusted.id&&p.artifact.privatePackSource===trusted.source);
      const fn=pack?.artifact.functions.find(f=>f.mnemonic===payload.function);
      if(pack&&fn){
        const lifetime=new AbortController(),session=this.discovery?.openReadSession(pack.artifact.id,fn.mcpReads??{},lifetime.signal);
        if(session)reads={session,lifetime,latest:0,requests:new Map()};
        if(this.pupRead)pup={deadline:performance.now()+pupBudgetMs,lifetime:new AbortController(),latest:0,reading:false};
      }
    }
    const cancel=()=>pup?.lifetime.abort(pupCancelled());
    const listener=pup&&caller&&addAbortListener(caller,cancel);
    if(caller?.aborted)cancel();
    try{
      return await new Promise<any>((resolve,reject)=>{
        this.pending.set(id,{resolve,reject,mutation,reads,pup});
        const failed=()=>reject(new AppError(mutation?'outcome_unknown':'unavailable','Worker communication failed; no retry was attempted'));
        try{this.child!.send({kind:'call',id,payload,phoenix:!!reads,datadog:!!pup,...(pup&&this.ddsqlAliases.length&&{ddsqlAliases:this.ddsqlAliases})},error=>{if(error)failed();});}catch{failed();}
      });
    }finally{
      this.pending.delete(id);reads?.lifetime.abort();listener?.[Symbol.dispose]();cancel();
    }
  }
  private async readPup(child:ChildProcess,{id,requestId,request}:any){
    const scope=this.pending.get(id)?.pup;
    if(!scope||!this.pupRead||!Number.isSafeInteger(requestId)||requestId<=scope.latest)return;
    scope.latest=requestId;
    const reply=(body:unknown)=>{
      if(this.child!==child||!child.connected||this.pending.get(id)?.pup!==scope)return;
      try{child.send({kind:'pupReply',id,requestId,body},()=>{});}catch{/* IPC closed. */}
    };
    if(scope.reading){reply({ok:false,error:publicError(new AppError('datadog_busy','Await the previous Datadog read before starting another.'))});return;}
    const remaining=Math.ceil(scope.deadline-performance.now());
    if(remaining<=0){reply({ok:false,error:publicError(pupTimedOut())});return;}
    const timeout=new AbortController(),signal=AbortSignal.any([scope.lifetime.signal,timeout.signal]);
    const timer=setTimeout(()=>timeout.abort(pupTimedOut()),remaining);
    scope.reading=true;
    try{
      signal.throwIfAborted();const result=await this.pupRead(request,signal,scope.deadline);signal.throwIfAborted();
      if(performance.now()>=scope.deadline)throw pupTimedOut();
      reply({ok:true,result});
    }catch(error){reply({ok:false,error:publicError(error)});}
    finally{clearTimeout(timer);scope.reading=false;}
  }
  private async read(child:ChildProcess,{id,requestId,alias,args}:any){
    const scope=this.pending.get(id)?.reads;
    if(!scope||!Number.isSafeInteger(requestId)||requestId<=scope.latest)return;
    scope.latest=requestId;
    const controller=new AbortController();scope.requests.set(requestId,controller);
    const reply=(body:unknown)=>{
      if(this.child!==child||!child.connected||scope.lifetime.signal.aborted)return;
      try{child.send({kind:'phoenixReply',id,requestId,body},()=>{});}catch{/* IPC closed. */}
    };
    try{reply({ok:true,result:await scope.session.read(alias,args,controller.signal)});}
    catch(error){reply({ok:false,error:publicError(error)});}
    finally{scope.requests.delete(requestId);}
  }
  async pauseAndDrain(timeout=5000){
    this.accepting=false;const until=performance.now()+timeout;
    while(this.pending.size){if(performance.now()>=until){this.accepting=true;throw new AppError('maintenance','Update postponed: admitted work is still running. No handler was terminated.');}await new Promise(resolve=>setTimeout(resolve,10));}
  }
  resume(){this.accepting=true;}
  private async stopChild(child:ChildProcess,graceful:boolean){
    if(child.pid&&child.exitCode===null&&child.signalCode===null){
      await new Promise<void>(resolve=>{
        const timer=setTimeout(()=>child.kill('SIGKILL'),2000);
        child.once('exit',()=>{clearTimeout(timer);resolve();});
        if(graceful&&child.connected){
          try{child.send({kind:'stop'},error=>{if(error)child.kill('SIGTERM');});}catch{child.kill('SIGTERM');}
        }else child.kill('SIGTERM');
      });
    }
    if(this.child===child){this.child=undefined;this.ready=false;}
  }
  private async stopIdle(){
    if(this.pending.size)throw new Error('Cannot stop a worker with admitted work');
    if(this.child)await this.stopChild(this.child,true);
  }
  async replace(configuration:RuntimeConfiguration){
    if(this.accepting||this.pending.size)throw new Error('Pause and drain before replacing workers');
    const previous=this.configuration!;await this.stopIdle();
    try{await this.start(configuration);}catch(error){await this.start(previous).catch(()=>{});throw error;}
  }
  async drainShutdown(timeout=30000){
    this.beginShutdown();
    const until=performance.now()+timeout;
    while(this.pending.size&&performance.now()<until)await new Promise(resolve=>setTimeout(resolve,10));
    // On service shutdown, unlike a pack update, a stuck handler cannot retain
    // the lease forever. The exit path reports interrupted mutations as unknown.
    if(this.pending.size&&this.child)await this.stopChild(this.child,false);
  }
  async close(){await this.drainShutdown();await this.stopIdle();}
}
