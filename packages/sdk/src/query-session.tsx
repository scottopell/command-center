import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { hashKey, MutationCache, MutationObserver, QueryClient, QueryClientProvider, useQueries, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { AppError, operationFor, type WorkerContract, type OperationInput, type OperationOutput, type ReadOperation, type WriteOperation } from './contracts.ts';

export interface QueryTransportOptions { entryId:string; signal?:AbortSignal }
export interface QuerySessionOptions {
  request(fn:string,op:string,input:unknown,options:QueryTransportOptions):Promise<unknown>;
  isInteractive(entryId:string):boolean;
}
export interface ReadClient {
  call<C extends WorkerContract,K extends ReadOperation<C>>(worker:C,op:K,input:OperationInput<C,K>,options?:{signal?:AbortSignal}):Promise<OperationOutput<C,K>>;
}
function cancelled() {return new AppError('cancelled','This read is no longer needed.');}
function withSignal<T>(promise:Promise<T>,signal?:AbortSignal):Promise<T> {
  if(!signal)return promise;
  return new Promise<T>((resolve,reject)=>{
    if(signal.aborted){reject(cancelled());return;}
    const abort=()=>{cleanup();reject(cancelled());};
    const cleanup=()=>signal.removeEventListener('abort',abort);
    signal.addEventListener('abort',abort,{once:true});
    promise.then(value=>{cleanup();resolve(value);},error=>{cleanup();reject(error);});
  });
}

const readOperation=Symbol('readOperation');
const attemptMutation=Symbol('attemptMutation');
const notReady=()=>new AppError('not_ready','Only the active interactive screen can submit an action.');

export async function invalidateAfterCommit(session:InvocationQueries,canRefetch=()=>true) {
  if(!session.live)return;
  // Cancel even an initial no-data read: invalidation alone may reuse its pre-commit promise.
  await session.queryClient.cancelQueries();
  if(session.live)await session.queryClient.invalidateQueries({refetchType:canRefetch()?'active':'none'}, {throwOnError:false}).catch(()=>{});
}

// REQ-QL-001, REQ-QL-002, REQ-QL-005, REQ-QL-009: operation metadata, validated keys and one invocation cache.
export class InvocationQueries {
  readonly queryClient:QueryClient;
  private disposed=false;
  constructor(private readonly transport:QuerySessionOptions) {
    this.queryClient=new QueryClient({
      defaultOptions:{queries:{gcTime:Infinity,staleTime:0,retry:false,refetchOnMount:true,refetchOnWindowFocus:false,refetchOnReconnect:false,refetchInterval:false,networkMode:'always'},mutations:{retry:false,gcTime:0,networkMode:'always'}},
      mutationCache:new MutationCache({onSuccess:()=>{
        // REQ-QL-003, REQ-QL-004: cache-owned completion survives origin pop; refresh cannot reject the committed write.
        void invalidateAfterCommit(this);
      }}),
    });
  }
  get live(){return !this.disposed;}
  assertLive(){if(this.disposed)throw new AppError('retired','This invocation has retired.');}
  queryOptions<C extends WorkerContract,K extends ReadOperation<C>>(entryId:string,worker:C,op:K,input:OperationInput<C,K>) {
    const read=this[readOperation](entryId,worker,op);
    return read.options(read.input.parse(input));
  }
  [readOperation]<C extends WorkerContract,K extends ReadOperation<C>>(entryId:string,worker:C,op:K) {
    this.assertLive();
    const definition=operationFor(worker,op);
    if(!definition||definition.mutating)throw new AppError('contract','Queries require a registered read operation.');
    const fn=worker.name;
    // A cached query owns descriptors and parsed input, never a screen callback or DOM node.
    return {input:definition.input,options:(parsed:unknown)=>({queryKey:[fn,op,parsed] as const,queryFn:async({signal}:{signal:AbortSignal})=>{
      this.assertLive();
      const data=await this.transport.request(fn,op,parsed,{entryId,signal});
      this.assertLive();if(signal.aborted)throw cancelled();
      return definition.output.parse(data) as OperationOutput<C,K>;
    }})};
  }
  readClient(entryId:string,signal?:AbortSignal):ReadClient {
    return {call:(worker,op,input,options)=>{
      this.assertLive();const callerSignal=options?.signal??signal;
      if(callerSignal?.aborted)return Promise.reject(cancelled());
      // REQ-FF-002, REQ-NV-006: a new entry awaits a current required read, even when its key was cached.
      // Retained Back does not rerun resolution; its existing observers revalidate in the background.
      return withSignal(this.queryClient.fetchQuery(this.queryOptions(entryId,worker,op,input)),callerSignal);
    }};
  }
  // REQ-QL-004: reveal refreshes active stale queries without removing cached content or focus.
  async revalidateVisible(){if(!this.disposed)await this.queryClient.refetchQueries({type:'active',stale:true},{throwOnError:false,cancelRefetch:false}).catch(()=>{});}
  diagnostics(){
    const queries=this.queryClient.getQueryCache().getAll();let cachedBytes=0,maxResponseBytes=0;
    for(const query of queries)if(query.state.data!==undefined){const bytes=new TextEncoder().encode(JSON.stringify(query.state.data)).length;cachedBytes+=bytes;maxResponseBytes=Math.max(maxResponseBytes,bytes);}
    return {queryCount:queries.length,cachedBytes,maxResponseBytes,mutationCount:this.queryClient.getMutationCache().getAll().length};
  }
  mutation<C extends WorkerContract,K extends WriteOperation<C>>(entryId:string,worker:C,op:K){
    const definition=operationFor(worker,op);if(!definition?.mutating)throw new AppError('contract','Mutations require a registered write operation.');
    return new WorkerMutationHandle<OperationInput<C,K>,OperationOutput<C,K>>(this,entryId,worker,op);
  }
  executeMutation(entryId:string,worker:WorkerContract,op:string,input:unknown):Promise<unknown> {
    return this[attemptMutation](entryId,worker,op,input);
  }
  async [attemptMutation](entryId:string,worker:WorkerContract,op:string,input:unknown,canAct?:()=>boolean):Promise<unknown> {
    const assertInteractive=()=>{this.assertLive();if(canAct?.()===false||!this.transport.isInteractive(entryId))throw notReady();};
    assertInteractive();
    const definition=operationFor(worker,op);if(!definition?.mutating)throw new AppError('contract','Not a registered mutation.');
    const parsed=definition.input.parse(input),transport=this.transport,fn=worker.name;
    const observer=new MutationObserver(this.queryClient,{retry:false,gcTime:0,networkMode:'always',mutationKey:[fn,op],
      mutationFn:async(value:unknown)=>{
        // TanStack can yield before dispatch. After dispatch, the owner reply settles even if covered.
        assertInteractive();
        const reply=await transport.request(fn,op,value,{entryId}),result=definition.output.safeParse(reply);
        if(!result.success)throw new AppError('outcome_unknown','The action may have committed, but its result was invalid. Inspect the owner before starting another action. No retry was attempted.');
        return result.data;
      }});
    // Descriptor-only observer; its cache-level onSuccess runs even when the origin View has gone.
    const release=observer.subscribe(()=>{});
    try{return await observer.mutate(parsed);}finally{release();}
  }
  // REQ-QL-002, REQ-QL-008: clear old cache/delivery ownership; admitted owner mutations may still complete.
  dispose(){if(this.disposed)return;this.disposed=true;this.queryClient.clear();}
}

export interface MutationSnapshot<T>{status:'idle'|'pending'|'success'|'error'|'unknown';isPending:boolean;isUnknown:boolean;isSuccess:boolean;isError:boolean;data:T|undefined;error:Error|null}
function snapshot<T>(status:MutationSnapshot<T>['status'],data?:T,error:Error|null=null):MutationSnapshot<T>{return {status,isPending:status==='pending',isUnknown:status==='unknown',isSuccess:status==='success',isError:status==='error'||status==='unknown',data,error};}
// REQ-QL-006: Activity can unsubscribe effects without destroying the entry's stable handle state.
export class WorkerMutationHandle<I,O> {
  private state:MutationSnapshot<O>=snapshot('idle');
  private listeners=new Set<()=>void>();
  constructor(private session:InvocationQueries,readonly entryId:string,readonly worker:WorkerContract,readonly op:string){}
  getSnapshot=()=>this.state;
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};};
  private publish(state:MutationSnapshot<O>){this.state=state;for(const notify of this.listeners)notify();}
  mutateAsync=(input:I):Promise<O>=>this[attemptMutation](input);
  async [attemptMutation](input:I,canAct?:()=>boolean):Promise<O>{
    if(canAct?.()===false)throw notReady();
    if(this.state.isPending)throw new AppError('pending','This action is already pending.');
    if(this.state.isUnknown)throw new AppError('outcome_unknown','The previous action may have committed. Inspect the owner before starting a new action. No retry was attempted.');
    this.session.assertLive();this.publish(snapshot('pending'));
    try{
      const invoke=canAct?this.session[attemptMutation](this.entryId,this.worker,this.op,input,canAct)
        :this.session.executeMutation(this.entryId,this.worker,this.op,input);
      const result=await invoke as O;this.publish(snapshot('success',result));return result;
    }
    catch(error){const failure=error instanceof Error?error:new Error(String(error));this.publish(snapshot<O>((failure as AppError).code==='outcome_unknown'?'unknown':'error',undefined,failure));throw failure;}
  }
}

const SessionContext=createContext<InvocationQueries|null>(null);
const EntryContext=createContext<{entryId:string;onQueryCommit?:()=>void}|null>(null);
type MountedRead={key:string|null;canRefresh:()=>boolean;refresh:()=>Promise<unknown>};

// One visible presentation owns these registrations. A blocked declaration is
// still mounted, even when an invalid input has no observer or cache key.
export class MountedReads {
  private reads=new Set<MountedRead>();
  private revision=0;
  private pending=false;
  constructor(private client:QueryClient,private notify:()=>void){}
  changed=()=>{this.revision++;this.notify();};
  observe(read:MountedRead){
    this.reads.add(read);this.changed();
    return ()=>{this.reads.delete(read);this.changed();};
  }
  state(){
    const busy=this.pending||[...this.reads].some(({key})=>key!==null&&this.client.getQueryCache().get(key)?.state.fetchStatus==='fetching');
    const available=this.reads.size>0;
    return {revision:this.revision,available,busy,allowed:available&&!busy&&[...this.reads].every(read=>read.key!==null&&read.canRefresh())};
  }
  refresh(revision:number){
    const state=this.state();
    if(!state.allowed||state.revision!==revision)return false;
    const unique=new Map([...this.reads].map(read=>[read.key,read]));
    this.pending=true;this.changed();
    // Each read keeps its normal result/error state; a failed sibling must not
    // finish the batch early or discard another read's successful result.
    void Promise.allSettled([...unique.values()].map(read=>read.refresh())).then(()=>{
      this.pending=false;this.changed();
    });
    return true;
  }
}

// Private to the mounted runtime. The public query providers remain usable without a host.
export interface EntryPresentation {isCurrent():boolean;canAct():boolean;mountedReads?:MountedReads}
export const EntryPresentationContext=createContext<EntryPresentation|null>(null);
export function InvocationQueryProvider({session,children}:{session:InvocationQueries;children:React.ReactNode}) {
  return <SessionContext.Provider value={session}><QueryClientProvider client={session.queryClient}>{children}</QueryClientProvider></SessionContext.Provider>;
}
export function EntryQueryProvider({entryId,onQueryCommit,children}:{entryId:string;onQueryCommit?:()=>void;children:React.ReactNode}) {
  return <EntryContext.Provider value={{entryId,onQueryCommit}}>{children}</EntryContext.Provider>;
}
function useScope(){const session=useContext(SessionContext),entry=useContext(EntryContext),presentation=useContext(EntryPresentationContext);if(!session||!entry)throw new Error('Worker queries require an invocation and entry provider.');return {session,...entry,presentation};}
function useQueryCommit(result:UseQueryResult|undefined,onQueryCommit:undefined|(()=>void),presentation:EntryPresentation|null) {
  const commit=useRef(onQueryCommit);
  useLayoutEffect(()=>{commit.current=onQueryCommit;},[onQueryCommit]);
  // Notify on data commits, not just because a public provider supplied a new callback.
  useEffect(()=>{if(!presentation||presentation.isCurrent())commit.current?.();},[presentation,result?.dataUpdatedAt,result?.errorUpdatedAt]);
}
export function useWorkerQuery<C extends WorkerContract,K extends ReadOperation<C>>(worker:C,op:K,input:OperationInput<C,K>):UseQueryResult<OperationOutput<C,K>,Error> {
  const {session,entryId,onQueryCommit,presentation}=useScope();
  const result=useQuery<OperationOutput<C,K>,Error>(session.queryOptions(entryId,worker,op,input));
  useQueryCommit(result,onQueryCommit,presentation);
  const committed=useRef(result),refetch=result.refetch;
  useLayoutEffect(()=>{committed.current=result;},[result]);
  const scopedRefetch=useCallback<typeof refetch>(async function scoped(options):ReturnType<typeof refetch>{
    const next=presentation?.isCurrent()===false?committed.current:await refetch(options);
    return withRefetch(next,scoped);
  },[presentation,refetch]);
  return presentation?withRefetch(result,scopedRefetch):result;
}
function withRefetch<T>(result:UseQueryResult<T,Error>,refetch:UseQueryResult<T,Error>['refetch']):UseQueryResult<T,Error>{
  // Keep TanStack's property tracking: spreading its result would subscribe to every field.
  return new Proxy(result,{get:(target,key)=>key==='refetch'?refetch:Reflect.get(target,key)});
}
// Retry belongs to the committed key, not the observer's last passive update.
export function useOperationQuery<C extends WorkerContract,K extends ReadOperation<C>>(worker:C,op:K,getInput:()=>OperationInput<C,K>,draft?:{isCurrent:()=>boolean;subscribe:(listener:()=>void)=>()=>void}) {
  const {session,entryId,onQueryCommit,presentation}=useScope();
  const read=session[readOperation](entryId,worker,op);
  let options:ReturnType<typeof read.options>|undefined,inputError:Error|null=null;
  try{options=read.options(read.input.parse(getInput()));}
  catch(error){inputError=error instanceof Error?error:new Error(String(error));}
  // No selection means no read observer or placeholder cache entry. A previously
  // observed key is released through the same shared-cache lifecycle as any other read.
  const queries:ReturnType<typeof read.options>[]=options?[options]:[];
  const query:UseQueryResult<OperationOutput<C,K>,Error>|undefined=useQueries({queries})[0];
  useQueryCommit(query,onQueryCommit,presentation);
  const scope=useMemo(()=>({session,entryId}),[session,entryId]);
  const key=options?hashKey(options.queryKey):null;
  const selection=useMemo(()=>key===null?null:{scope,key},[scope,key]);
  const committed=useRef<typeof selection>(null);
  useLayoutEffect(()=>{committed.current=selection;return()=>{committed.current=null;};},[selection]);
  const mounted=presentation?.mountedReads,subscribeDraft=draft?.subscribe,draftIsCurrent=draft?.isCurrent;
  useLayoutEffect(()=>{
    if(!mounted)return;
    const release=mounted.observe({key,canRefresh:()=>draftIsCurrent?.()??true,
      refresh:()=>options?session.queryClient.fetchQuery(options):Promise.resolve()});
    const unsubscribe=subscribeDraft?.(mounted.changed);
    return ()=>{unsubscribe?.();release();};
  },[mounted,key,session,subscribeDraft,draftIsCurrent]);
  const isCurrent=()=>selection!==null&&session.live&&committed.current===selection&&(presentation?.isCurrent()??true);
  const refetch=()=>options&&isCurrent()
    ? session.queryClient.fetchQuery(options).catch(()=>{})
    : Promise.resolve();
  return {query,inputError,scope,isCurrent,refetch};
}
export function useWorkerMutation<C extends WorkerContract,K extends WriteOperation<C>>(worker:C,op:K) {
  const {session,entryId,presentation}=useScope();
  const [handle]=useState(()=>session.mutation(entryId,worker,op));
  if(handle.entryId!==entryId||handle.worker!==worker||handle.op!==op)throw new Error('A mutation handle cannot change its entry or operation. Mount a new action instead.');
  const state=useSyncExternalStore(handle.subscribe,handle.getSnapshot,handle.getSnapshot);
  const mutate=useCallback((input:OperationInput<C,K>)=>handle[attemptMutation](input,presentation?.canAct),[presentation,handle]);
  return {...state,mutateAsync:presentation?mutate:handle.mutateAsync};
}
