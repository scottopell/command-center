import React, { Activity, Component, createContext, useContext, useEffect, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { z } from 'zod';
import { AppError } from './contracts.ts';
import { InvocationQueries, InvocationQueryProvider, EntryQueryProvider, type ReadClient, type QueryTransportOptions } from './queries.tsx';
import { EntryPresentationContext, MountedReads, invalidateAfterCommit, type EntryPresentation } from './query-session.tsx';
import { functionTarget } from './function-navigation.ts';
import { capturePosition, restorePosition, type ReturnPosition } from './viewport.ts';
import {snapshotSequence,adjacent,type SequenceInput,type SiblingSequence} from './sequence.ts';
import {ReadingControlsContext,type ReadingController,type ReadingControls} from './reading-controls.ts';

export interface Client extends ReadClient { openExternal(url:string):Promise<void>; openBrowser(url:string):Promise<void> }
export interface CommandContext {tail:string}
export interface ResolveContext extends CommandContext {signal:AbortSignal;client:Client}
export interface FunctionDefinition<P> {mnemonic:string;title:string;prepare(ctx:CommandContext):P;View:React.ComponentType<NoInfer<P>>;screens?:ScreenRegistry;refresh?:'mounted-reads'}
export interface ScreenDefinition<P=any,I extends z.ZodType=z.ZodType> {params:I;View:React.ComponentType<P>}
export type ScreenRegistry=Record<string,ScreenDefinition<any,any>>;
// REQ-FF-001, REQ-NV-001: inference comes from resolution; typed destinations are immutable metadata.
export function defineFunction<R extends(ctx:CommandContext)=>any,S extends ScreenRegistry={}>(definition:{mnemonic:string;title:string;prepare:R & (ReturnType<R> extends PromiseLike<unknown>?never:unknown);View:React.ComponentType<NoInfer<ReturnType<R>>>;screens?:S;refresh?:'mounted-reads'}){return definition;}
export function defineScreen<I extends z.ZodType>(definition:{params:I;View:React.ComponentType<z.output<I>>}):ScreenDefinition<z.output<I>,I>{return Object.freeze(definition);}
export interface LinkProps extends Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>,'href'|'target'|'rel'|'onClick'|'onError'> {
  href:string;
  external?:boolean;
  onError?:(error:Error)=>void;
  children?:React.ReactNode;
}
function editing(node:Node|null) {
  let element=node instanceof Element?node:node?.parentElement;
  while(element&&!(element instanceof HTMLElement))element=element.parentElement;
  return !!element&&(element.isContentEditable||!!element.closest('input,textarea,select'));
}
export function Link({href,external=false,onError,onContextMenu,className,children,...rest}:LinkProps) {
  const scope=useContext(PresentationContext);
  if(!scope)throw new Error('Browser links require an active entry');
  return <a {...rest} href={href} className={className?`link ${className}`:'link'} onClick={event=>{
    event.preventDefault();
    const open=external||event.metaKey?scope.openExternal:scope.openBrowser;
    void open(href).catch(err=>{
      const error=err instanceof Error?err:new Error(String(err));
      if(onError)onError(error);
      else scope.reportLinkError(error.message);
    });
  }} onContextMenu={event=>{
    const native=event.nativeEvent;
    onContextMenu?.(event);
    // REQ-SH-015: only a real secondary click (including macOS Control-click).
    if(native.defaultPrevented||!native.isTrusted||!(native.button===2||(native.button===0&&native.ctrlKey))||editing(native.target as Node))return;
    if(scope.showSourceMenu(href,native.clientX,native.clientY))event.preventDefault();
  }}>{children??href}</a>;
}
export function defineScreens<S extends ScreenRegistry>(screens:S):Readonly<S>{return Object.freeze(screens);}
type FunctionNavigation={pushFunction(name:string,options?:{tail?:string}):void};
type NavigationIntent='push'|'replace'|'collection';
type Navigation<S extends ScreenRegistry>={pushSequence<K extends keyof S&string>(screen:K,sequence:SequenceInput<z.input<S[K]['params']>>):void;push<K extends keyof S&string>(screen:K,params:z.input<S[K]['params']>):void;replace<K extends keyof S&string>(screen:K,params:z.input<S[K]['params']>):void};
const PresentationContext=createContext<Presentation|null>(null);
// A function can retain its existing inline control on hosts without native Refresh.
export function useNativeScreenRefresh(){return !!useContext(PresentationContext)?.mountedReads;}
export function useOpenExternal(){const scope=useContext(PresentationContext);if(!scope)throw new Error('Source links require an active entry');return scope.openExternal;}
export function useOpenBrowser(){const scope=useContext(PresentationContext);if(!scope)throw new Error('Browser links require an active entry');return scope.openBrowser;}
export function useFunctionNavigation():FunctionNavigation{const scope=useContext(PresentationContext);if(!scope)throw new Error('Navigation requires an entry provider.');return scope.functions;}
export function useNavigation<S extends ScreenRegistry>(screens:S):Navigation<S>{
  const scope=useContext(PresentationContext);if(!scope)throw new Error('Navigation requires an entry provider.');
  const {navigate}=scope;
  return {pushSequence:(name,sequence)=>navigate(screens,'collection',name,sequence),push:(name,params)=>navigate(screens,'push',name,params),replace:(name,params)=>navigate(screens,'replace',name,params)};
}
// REQ-SH-018: screen context is presentation text, not input or readiness.
export function useFunctionContext(context:string|undefined) {
  const scope=useContext(PresentationContext);
  if(!scope)throw new Error('Function context requires an active entry');
  useLayoutEffect(()=>{
    if(context!==undefined)return scope.publishContext(Array.from(context.trim().replace(/\s+/g,' ')).slice(0,240).join(''));
  },[scope,context]);
}
export function FunctionHeader({context,children}:{context?:string;children?:React.ReactNode}) {
  useFunctionContext(context);
  return children?<div className="function-actions">{children}</div>:null;
}
interface Host {
  reply(id:number,body:any):void;handoff(segments:string[],token?:string):void;activate(token?:string):void;pause():void;dispose():void;
  admitEntry(entryId:string):void;back():boolean;step(direction:-1|1):void;selectAllDisplay(entryId:string):void;diagnostics():unknown;
  cover():void;reveal(token:string):void;refuseEntry(message:string):void;ownerCommitted():void;
  refresh(entryId:string,transitionToken:string,requestToken:number):boolean;
  readingFind(entryId:string,transitionToken:string,action:'open'|'next'|'previous'|'dismiss'|'cancelOpen',request?:string):boolean;
}
declare global {interface Window {webkit?:{messageHandlers:{commandCenter:{postMessage(message:unknown):void}}};commandCenterHost:Host}}
type Presentation=EntryPresentation&{
  reading:ReadingControls;
  functions:FunctionNavigation;openExternal:Client['openExternal'];openBrowser:Client['openBrowser'];
  showSourceMenu:(url:string,x:number,y:number)=>boolean;
  publishContext:(context:string)=>()=>void;
  reportLinkError:(message:string)=>void;onQueryCommit:()=>void;
  navigate:(registry:ScreenRegistry,intent:NavigationIntent,name:string,params:unknown)=>void;
};
type Entry={transitionToken:string;createdAt:number;transitionAt:number;preparedAt:number|null;interactiveAt:number|null;id:string;name:string;params:unknown;siblings?:SiblingSequence;screen?:ScreenDefinition<any,any>;phase:'resolving'|'prepared'|'interactive'|'error'|'retired';props?:any;error?:string;viewport:HTMLElement|null;target:HTMLElement|null;position:ReturnPosition|null;restoring:boolean;needsRevalidation:boolean;ready:boolean;notice:string;presentation:Presentation};
type PendingNavigation={intent:'function'}|{intent:'back';entryId:string;token:string}|{intent:'push'|'replace';next:Entry};
const fallbackNotice='The previous item is no longer in this list. Position restored to a nearby item.';

// This runtime is private to one disposable document. Screen lifetime is framework-owned.
export function mount<P>(definition:FunctionDefinition<P>,tail:string) {
  const rootElement=document.getElementById('root')!,root=createRoot(rootElement);
  // Epoch 1 alone does not imply support: older Shells silently drop these requests.
  const capabilities=new URLSearchParams(location.search);
  const retainedNavigation=capabilities.get('retainedNavigation')==='1';
  const browserLinksAdvertised=capabilities.get('openBrowser')==='1';
  const nativeSourceMenu=capabilities.get('sourceMenu')==='1';
  const nativeReading=capabilities.get('readingControls')==='1';
  const readers=new WeakMap<Presentation,ReadingController>();
  const nativeRefresh=definition.refresh==='mounted-reads'&&capabilities.get('screenRefresh')==='1';
  let disposed=false,covered=false,interactive=false,sequence=0,entrySequence=0,transitionSequence=0,revision=0;
  let sourceGesture:object|null=null;
  let entries:Entry[]=[];
  let pendingNavigation:PendingNavigation|null=null;
  const pending=new Map<number,{resolve:(v:any)=>void;reject:(e:Error)=>void;cleanup:()=>void}>();
  const send=(message:object)=>{if(!disposed)window.webkit?.messageHandlers.commandCenter.postMessage(message);};
  const current=()=>entries.at(-1);
  const visible=(entry:Entry)=>!disposed&&!covered&&current()===entry;
  const owned=(id:string)=>!disposed&&!covered&&interactive&&!pendingNavigation&&current()?.id===id&&current()?.phase==='interactive';
  function clearGestures(){sourceGesture=null;selectionGesture=null;}
  function discardPending(){if(pendingNavigation&&'next' in pendingNavigation)retireEntry(pendingNavigation.next);pendingNavigation=null;}
  const request=(fn:string,op:string,input:unknown,options:QueryTransportOptions)=>new Promise<unknown>((resolve,reject)=>{
    if(disposed){reject(new AppError('retired','This invocation has retired.'));return;}
    if(options.signal?covered:!owned(options.entryId)){
      reject(new AppError(options.signal?'cancelled':'not_ready',options.signal?'This read is no longer needed.':'Only the active interactive screen can submit an action.'));return;
    }
    if(options.signal?.aborted){reject(new AppError('cancelled','This read is no longer needed.'));return;}
    const id=++sequence,abort=()=>{const waiter=pending.get(id);if(!waiter)return;pending.delete(id);waiter.cleanup();reject(new AppError('cancelled','This read is no longer needed.'));};
    const cleanup=()=>options.signal?.removeEventListener('abort',abort);
    pending.set(id,{resolve,reject,cleanup});options.signal?.addEventListener('abort',abort,{once:true});
    // Read descriptors can outlive their screen in the shared cache; only writes carry UI authority.
    const transitionToken=options.signal?undefined:current()!.transitionToken;
    send({kind:'rpc',id,function:fn,operation:op,input,entryId:options.entryId,...(transitionToken===undefined?{}:{transitionToken})});
  });
  const data=new InvocationQueries({request,isInteractive:owned});
  let refreshScheduled=false,refreshSequence=0,lastRefreshState='';
  let refreshGrant:{entry:Entry;revision:number;requestToken:number}|undefined;
  function notifyRefresh(){
    if(!nativeRefresh||disposed||refreshScheduled)return;
    refreshScheduled=true;
    queueMicrotask(()=>{
      refreshScheduled=false;
      const entry=current(),reads=entry?.presentation.mountedReads;
      if(!entry||!reads||!visible(entry)){refreshGrant=undefined;lastRefreshState='';return;}
      const {revision,available,busy,allowed}=reads.state();
      const enabled=owned(entry.id)&&allowed;
      if(!enabled)refreshGrant=undefined;
      else if(refreshGrant?.entry!==entry||refreshGrant.revision!==revision){
        refreshGrant={entry,revision,requestToken:++refreshSequence};
      }
      const message={kind:'refreshState',entryId:entry.id,transitionToken:entry.transitionToken,available,busy,requestToken:refreshGrant?.requestToken??null};
      const signature=JSON.stringify(message);
      if(signature!==lastRefreshState){lastRefreshState=signature;send(message);}
    });
  }
  const stopRefreshEvents=nativeRefresh?data.queryClient.getQueryCache().subscribe(event=>{if(event.type==='updated')notifyRefresh();}):undefined;
  function revokeRefresh(){refreshGrant=undefined;notifyRefresh();}
  function initial(entry:Entry):HTMLElement {
    const viewport=entry.viewport;if(!viewport)throw new Error('The entry viewport is not attached.');
    const markers=viewport.querySelectorAll<HTMLElement>('[data-initial-focus]');
    if(markers.length!==1)throw new Error(`Expected exactly one initial focus destination; found ${markers.length}`);
    const el=markers[0],style=getComputedStyle(el);
    if(!el.isConnected||el.matches(':disabled,[inert]')||el.closest('[inert]')||!el.getClientRects().length||style.visibility==='hidden'||style.display==='none'||el.tabIndex<0)throw new Error('Initial focus destination is hidden, disabled, detached, or not focusable');
    return el;
  }
  function fail(error:unknown,entry:Entry,token=entry.transitionToken) {
    if(disposed||entry.transitionToken!==token||entry.phase==='retired')return;
    entry.phase='error';entry.error=error instanceof Error?error.message:String(error);
    if(visible(entry)){
      interactive=false;
      // A live entry can fail after it requests Back. Native can still admit that pop.
      if(pendingNavigation?.intent!=='back')discardPending();
      clearGestures();send({kind:'error',entryId:entry.id,transitionToken:token,message:entry.error});
      render();
    }
  }
  function notice(message:string,entry=current()) {
    if(!entry||!visible(entry))return;
    entry.notice=message;send({kind:'refused',entryId:entry.id,transitionToken:entry.transitionToken,message});render();
  }
  function correct(entry:Entry,claimFocus=false) {
    if(!visible(entry)||!entry.viewport||!entry.position?.correcting)return;
    const result=restorePosition(entry.viewport,entry.position,initial(entry),claimFocus);
    entry.target=result.target;
    if(result.fallback&&entry.notice!==fallbackNotice){entry.notice=fallbackNotice;render();}
  }
  function prepare(entry:Entry,token:string) {
    if(!visible(entry)||entry.transitionToken!==token||entry.phase!=='resolving')return;
    try{
      entry.target=initial(entry);
      if(entry.restoring)correct(entry);
      entry.phase='prepared';entry.preparedAt=performance.now();
      let checkpoint:ReturnType<typeof setTimeout>|undefined;
      // Hidden views may await rendering on return. A timer must not substitute for a frame.
      const frame=requestAnimationFrame(()=>{
        checkpoint=setTimeout(()=>{
          if(!visible(entry)||entry.transitionToken!==token||entry.phase!=='prepared')return;
          try{
            entry.target=initial(entry);if(entry.restoring)correct(entry);
            entry.ready=true;
            send({kind:'viewReady',entryId:entry.id,transitionToken:token,renderOpportunity:'frame',visibility:document.visibilityState,phases:{preparedMs:Math.round(entry.preparedAt!-entry.transitionAt),checkpointMs:Math.round(performance.now()-entry.transitionAt)}});publishSiblings();
          }catch(error){fail(error,entry,token);}
        },0);
      });
      return ()=>{cancelAnimationFrame(frame);clearTimeout(checkpoint);};
    }catch(error){fail(error,entry,token);}
  }
  function makePresentation(id:string):Presentation {
    // A callback from a previous display of the same entry cannot regain UI authority on Back.
    const isCurrent=()=>{const entry=current();return !!entry&&visible(entry)&&entry.presentation===scope&&entry.phase!=='error';};
    const canAct=()=>isCurrent()&&owned(id);
    const openLink=(kind:'openExternal'|'openBrowser')=>(url:string)=>new Promise<void>((resolve,reject)=>{
      if(!canAct()||!sourceGesture){reject(new AppError('not_ready','Open links with a fresh click once the function is interactive.'));return;}
      const requestId=++sequence;
      // The first side-panel Shell answers this request but doesn't advertise support.
      // Only unadvertised browser opens need a deadline for hosts that ignore them.
      const timeout=kind==='openBrowser'&&!browserLinksAdvertised?setTimeout(()=>{
        if(pending.delete(requestId))reject(new AppError('unavailable','Opening links in the side panel requires a newer CommandCenter app.'));
      },1000):undefined;
      pending.set(requestId,{resolve,reject,cleanup:()=>clearTimeout(timeout)});
      send({kind,id:requestId,entryId:id,transitionToken:current()!.transitionToken,url});
    });
    let contextOwner:symbol|undefined;
    const sendContext=(context:string)=>send({kind:'chrome',entryId:id,transitionToken:current()!.transitionToken,context});
    const stateChanged=()=>{
      if(!nativeReading||!isCurrent())return;
      const reader=readers.get(scope),open=reader?.isOpen()??false;
      send({kind:'readingState',entryId:id,transitionToken:current()!.transitionToken,available:!!reader,open});
    };
    const scope:Presentation={isCurrent,canAct,
      reading:{
        bind:controller=>{
          readers.set(scope,controller);stateChanged();
          return ()=>{if(readers.get(scope)===controller){readers.delete(scope);stateChanged();}};
        },
        stateChanged,
        copyText:(text,activation)=>new Promise<void>((resolve,reject)=>{
          if(!nativeReading||!window.webkit?.messageHandlers.commandCenter){reject(new AppError('unavailable','Copy requires a newer CommandCenter app.'));return;}
          // Use this trusted button activation, not a page-wide gesture that
          // could belong to another control or be absent for keyboard clicks.
          if(!canAct()||activation.type!=='click'||!activation.isTrusted){reject(new AppError('not_ready','Copy with a fresh click or key press in the active function.'));return;}
          if(!text||new TextEncoder().encode(text).length>2*1024*1024){reject(new AppError('invalid_text','Copy requires 1 byte to 2 MiB of text.'));return;}
          const requestId=++sequence;
          const timer=setTimeout(()=>{if(pending.delete(requestId))reject(new AppError('unavailable','The app did not respond to Copy.'));},2000);
          pending.set(requestId,{resolve,reject,cleanup:()=>clearTimeout(timer)});
          send({kind:'copyReadingText',id:requestId,entryId:id,transitionToken:current()!.transitionToken,text});
        }),
      },
      publishContext:context=>{
        if(!isCurrent())return ()=>{};
        const owner=contextOwner=Symbol();sendContext(context);
        return ()=>{if(contextOwner===owner){contextOwner=undefined;if(isCurrent())sendContext('');}};
      },
      mountedReads:nativeRefresh?new MountedReads(data.queryClient,notifyRefresh):undefined,
      functions:{pushFunction:(name,options)=>{
        if(!canAct())return;
        if(!retainedNavigation){notice('Opening another function requires a newer CommandCenter app.');return;}
        let target:ReturnType<typeof functionTarget>;
        try{target=functionTarget(name,options);}catch{if(canAct())notice('Invalid function target.');return;}
        if(!canAct())return;
        pendingNavigation={intent:'function'};clearGestures();revokeRefresh();
        send({kind:'pushFunction',entryId:id,transitionToken:current()!.transitionToken,...target});
      }},
      openExternal:openLink('openExternal'),openBrowser:openLink('openBrowser'),
      showSourceMenu:(url,x,y)=>{
        if(!nativeSourceMenu||!canAct()||!window.webkit?.messageHandlers.commandCenter)return false;
        send({kind:'sourceMenu',entryId:id,transitionToken:current()!.transitionToken,url,x,y});
        return true;
      },
      reportLinkError:message=>{if(isCurrent())notice(message);},
      onQueryCommit:()=>{
        const entry=current();if(!entry||!isCurrent()||(entry.phase!=='interactive'&&entry.phase!=='prepared'))return;
        try{correct(entry,canAct());}catch(error){notice(error instanceof Error?error.message:String(error),entry);}
      },
      navigate:(registry,intent,destination,input)=>{if(canAct())navigate(registry,intent,destination,input,canAct);},
    };
    return scope;
  }
  function makeEntry(name:string,params:unknown,screen?:ScreenDefinition<any,any>):Entry {
    const id=screen?`entry-${++entrySequence}`:'root',transitionToken=screen?`transition-${++transitionSequence}`:'root';
    return {transitionToken,createdAt:performance.now(),transitionAt:performance.now(),preparedAt:null,interactiveAt:null,id,name,params,screen,phase:'resolving',viewport:null,target:null,position:null,restoring:false,needsRevalidation:false,ready:false,notice:'',presentation:makePresentation(id)};
  }
  function restoreEntry(entry:Entry,token:string) {
    entry.transitionToken=token;entry.presentation=makePresentation(entry.id);
    entry.transitionAt=performance.now();entry.preparedAt=null;entry.interactiveAt=null;entry.ready=false;
    entry.target=null;entry.restoring=true;entry.needsRevalidation=true;
    if(entry.position)entry.position.correcting=true;
    if(entry.error!==undefined)fail(entry.error,entry,token);
    else {entry.phase='resolving';render();}
  }
  function resolveEntry(entry:Entry) {
    try{
      const props=entry.screen?entry.params:definition.prepare({tail});
      if(!props||typeof props!=='object'||'then' in props)throw new Error('Command preparation must return synchronous view props');
      entry.props=props;render();
    }catch(error){fail(error,entry);}
  }
  function retireEntry(entry:Entry) {
    entry.phase='retired';entry.siblings=undefined;entry.viewport=null;entry.target=null;entry.position=null;entry.props=undefined;entry.error=undefined;entry.notice='';
  }
  function requestEntry(intent:'push'|'replace'|'back',next?:Entry) {
    const from=current();
    if(!from||!visible(from)||pendingNavigation||(intent!=='back'&&!owned(from.id)))return false;
    if(intent==='push'&&entries.length>=4){notice('Navigation limit reached (4 screens). Go Back before opening another nested screen.',from);return false;}
    if(intent==='back'&&entries.length===1)return false;
    const target=intent==='back'?entries[entries.length-2]:next!;
    const token=intent==='back'?`transition-${++transitionSequence}`:target.transitionToken;
    pendingNavigation=intent==='back'?{intent,entryId:target.id,token}:{intent,next:target};clearGestures();revokeRefresh();
    send({kind:'entryRequest',entryId:target.id,fromEntryId:from.id,fromTransitionToken:from.transitionToken,depth:entries.length+(intent==='push'?1:intent==='back'?-1:0),intent,transitionToken:token,transitionKind:intent==='replace'&&target.siblings?'sibling':intent});
    return true;
  }
  function navigate(registry:ScreenRegistry,intent:NavigationIntent,name:string,input:unknown,canAct:()=>boolean) {
    if(registry!==definition.screens){notice('Navigation registry does not belong to this function.');return;}
    const screen=registry[name];if(!Object.hasOwn(registry,name)||!screen){notice('Unknown screen destination.');return;}
    if(intent==='collection'){
      try{
        const siblings=snapshotSequence(name,screen.params,input as SequenceInput<unknown>),item=siblings.items[siblings.index];
        if(!canAct())return;
        const entry=makeEntry(name,structuredClone(item.params),screen);entry.siblings=siblings;requestEntry('push',entry);
      }catch{if(canAct())notice('Invalid collection: use unique keys, a selected item and valid bounded destination parameters.');}
      return;
    }
    const parsed=screen.params.safeParse(input);if(!canAct())return;
    if(!parsed.success){notice('Invalid screen parameters.');return;}
    requestEntry(intent,makeEntry(name,parsed.data,screen));
  }
  // REQ-NV-011/012: one adjacent replacement; plain navigation never inherits context.
  function step(direction:-1|1){
    const source=current();if(!source||!owned(source.id)||!source.siblings)return;
    const siblings=adjacent(source.siblings,direction);if(!siblings)return;
    const screen=definition.screens![siblings.screen],entry=makeEntry(siblings.screen,structuredClone(siblings.items[siblings.index].params),screen);
    entry.siblings=siblings;requestEntry('replace',entry);
  }
  function publishSiblings(){const entry=current();if(entry&&visible(entry))send({kind:'siblings',entryId:entry.id,transitionToken:entry.transitionToken,index:entry.siblings?entry.siblings.index+1:0,count:entry.siblings?.items.length??0});}
  function render() {if(!disposed){root.render(<RuntimeRoot revision={++revision}/>);notifyRefresh();}}
  function EntryHost({entry,shown}:{entry:Entry;shown:boolean}) {
    const {transitionToken:token,props,error,presentation}=entry;
    useLayoutEffect(()=>{if(shown&&props!==undefined&&error===undefined)return prepare(entry,token);},[shown,props,error,token]);
    // Passive child subscriptions have reattached before this parent Effect.
    useEffect(()=>{if(shown&&presentation.isCurrent()&&props!==undefined&&entry.needsRevalidation){entry.needsRevalidation=false;void data.revalidateVisible();}},[shown,props,presentation]);
    return <div className="entry-viewport" data-entry-id={entry.id} ref={element=>{entry.viewport=element;}} inert={!shown}>
      {entry.notice&&<div className="entry-notice" role="status">{entry.notice}</div>}
      {props!==undefined&&error===undefined?<EntryBoundary entry={entry} token={token}><EntryView entry={entry}/></EntryBoundary>:<div className="entry-loading">{error??'Loading…'}</div>}
    </div>;
  }
  function EntryView({entry}:{entry:Entry}) {const View=entry.screen?.View??definition.View;return <View {...entry.props}/>;}
  class EntryBoundary extends Component<{entry:Entry;token:string;children:React.ReactNode},{error:boolean}> {
    state={error:false};static getDerivedStateFromError(){return {error:true};}componentDidCatch(error:Error){fail(error,this.props.entry,this.props.token);}render(){return this.state.error?null:this.props.children;}
  }
  function RuntimeRoot(_props:{revision:number}) {
    return <InvocationQueryProvider session={data}>{entries.map(entry=>{
      const shown=visible(entry),scope=entry.presentation;
      return <Activity key={entry.id} mode={shown?'visible':'hidden'}>
        <PresentationContext.Provider value={scope}>
          <EntryPresentationContext.Provider value={scope}>
            <ReadingControlsContext.Provider value={scope.reading}>
              <EntryQueryProvider entryId={entry.id} onQueryCommit={scope.onQueryCommit}><EntryHost entry={entry} shown={shown}/></EntryQueryProvider>
            </ReadingControlsContext.Provider>
          </EntryPresentationContext.Provider>
        </PresentationContext.Provider>
      </Activity>;
    })}</InvocationQueryProvider>;
  }
  const isText=(el:Element|null):el is HTMLInputElement|HTMLTextAreaElement=>el instanceof HTMLTextAreaElement||(el instanceof HTMLInputElement&&['text','search','email','url','tel','password'].includes(el.type));
  function text(value:string,entry:Entry) {
    if(!value)return;const el=entry.target,viewport=entry.viewport;
    if(!isText(el)||!viewport?.contains(el)||el.matches(':disabled')||el.closest('[inert]')||el.readOnly||!el.getClientRects().length||getComputedStyle(el).visibility==='hidden')throw new Error('Queued text cannot be delivered to this destination');
    if(el instanceof HTMLInputElement&&/[\r\n]/.test(value))throw new Error('Queued multiline text requires a textarea destination');
    const prototype=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,start=el.value.length;
    Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(el,el.value+value);
    try{el.setSelectionRange(start+value.length,start+value.length);}catch{}
    el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:value}));
  }
  function tab(entry:Entry) {
    const controls=Array.from(entry.viewport!.querySelectorAll<HTMLElement>('input,textarea,select,button,a[href],[tabindex]')).filter(e=>e.tabIndex>=0&&!e.matches(':disabled,[inert]')&&!e.closest('[inert]')&&e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden');
    controls.sort((a,b)=>(a.tabIndex>0?a.tabIndex:Infinity)-(b.tabIndex>0?b.tabIndex:Infinity));
    const index=controls.indexOf(entry.target!),next=controls[index+1];
    if(index<0)throw new Error('Buffered Tab lost its expected destination');
    if(!next||!isText(next)||next.readOnly)throw new Error('Buffered Tab reached an unsupported destination; only ordinary text fields are supported while loading');
    entry.target=next;next.focus();
  }
  function readyEntry(token?:string){
    const entry=current();
    if(!entry||!visible(entry)||!entry.ready||(entry.phase!=='prepared'&&entry.phase!=='interactive')||(token!==undefined&&token!==entry.transitionToken))throw new Error('No current prepared entry');
    return entry;
  }
  window.commandCenterHost={
    readingFind(entryId,transitionToken,action,request){
      const entry=current();
      if(!nativeReading||!entry||entry.id!==entryId||!visible(entry)||entry.transitionToken!==transitionToken)return false;
      const scope=entry.presentation,reader=readers.get(scope);
      if(!reader)return false;
      if(action==='cancelOpen')return !!request&&flushSync(()=>reader.cancelOpen(request));
      if(!owned(entryId))return false;
      if(action==='next'||action==='previous')return reader.next(action==='next'?1:-1);
      if(action==='dismiss')return flushSync(()=>reader.dismiss());
      if(action!=='open')return false;
      const wasOpen=reader.isOpen();
      if(!flushSync(()=>reader.open(request)))return false;
      if(readers.get(scope)===reader&&reader.hasFocus())return true;
      // A failed refocus may not close a Find that was already open.
      if(!wasOpen)flushSync(()=>reader.dismiss(false));
      return false;
    },
    refresh(entryId,transitionToken,requestToken){
      const entry=current(),grant=refreshGrant;
      if(!entry||!owned(entryId)||entry.transitionToken!==transitionToken||grant?.entry!==entry||grant.requestToken!==requestToken)return false;
      if(!entry.presentation.mountedReads?.refresh(grant.revision))return false;
      revokeRefresh();
      // An explicit action ends any retained-Back position correction. Query
      // commits from this refresh must not redirect the user's current focus.
      if(entry.position)entry.position.correcting=false;
      return true;
    },
    cover(){
      const entry=current();
      if(!entry||!visible(entry)||entry.phase!=='interactive'||pendingNavigation?.intent!=='function')throw new Error('No pending function navigation to cover');
      if(entry.viewport)entry.position=capturePosition(entry.viewport);
      covered=true;interactive=false;pendingNavigation=null;entry.target=null;clearGestures();
      flushSync(()=>render());
      // Activity releases the observers; also drop any remaining read waiters. Writes still settle normally.
      void data.queryClient.cancelQueries();
    },
    reveal(token){
      const entry=current();
      if(disposed||!covered||!entry||typeof token!=='string'||!token||new TextEncoder().encode(token).length>128||token===entry.transitionToken)throw new Error('Invalid retained entry reveal');
      covered=false;restoreEntry(entry,token);
    },
    refuseEntry(message){
      const entry=current();if(!entry||!visible(entry)||!pendingNavigation)return;
      discardPending();notice(message,entry);
    },
    ownerCommitted(){void invalidateAfterCommit(data,()=>!covered);},
    reply(id,body){const waiter=pending.get(id);if(!waiter||disposed)return;pending.delete(id);waiter.cleanup();body.ok?waiter.resolve(body.result):waiter.reject(new AppError(body.error.code,body.error.message,body.error.details));},
    handoff(segments,token){
      const entry=readyEntry(token);if(pendingNavigation)throw new Error('Navigation is pending');
      entry.target??=initial(entry);entry.target.focus({preventScroll:entry.restoring});if(document.activeElement!==entry.target)throw new Error('Initial focus could not be established');
      // Native-captured keystrokes count as user intent even though the DOM events below are synthetic.
      if(entry.position&&(segments.length>1||segments.some(Boolean)))entry.position.correcting=false;
      segments.forEach((segment,index)=>{if(index)tab(entry);text(segment,entry);});
    },
    activate(token){
      const entry=readyEntry(token);
      if(pendingNavigation&&entry.phase!=='interactive')throw new Error('Navigation is pending');
      // A command-focus resume can arrive before a refusal. Ownership is still gated by pendingNavigation.
      interactive=true;entry.phase='interactive';entry.interactiveAt=performance.now();entry.restoring=false;publishSiblings();render();
    },
    pause(){interactive=false;clearGestures();revokeRefresh();const entry=current();if(entry)readers.get(entry.presentation)?.dismiss();},
    admitEntry(entryId){
      const transition=pendingNavigation;if(disposed||covered||!transition||transition.intent==='function')return;
      if(('next' in transition?transition.next.id:transition.entryId)!==entryId)return;
      pendingNavigation=null;interactive=false;clearGestures();const from=current()!;
      if(from.viewport)from.position=capturePosition(from.viewport);
      // Back is legal during loading. Commit each admission so React cannot batch a
      // push and an immediate Back without disconnecting the covered entry's Effects.
      flushSync(()=>{
        if(transition.intent==='back'){entries.pop();retireEntry(from);restoreEntry(current()!,transition.token);}
        else {if(transition.intent==='replace'){entries.pop();retireEntry(from);}const entry=transition.next;entries.push(entry);resolveEntry(entry);}
      });
    },
    back(){return requestEntry('back');},
    step(direction){if(direction===-1||direction===1)step(direction);},
    selectAllDisplay(entryId){
      const entry=current();if(!entry||entry.id!==entryId||!owned(entryId)||!entry.viewport||editing(document.activeElement))return;
      document.getSelection()?.selectAllChildren(entry.viewport);copySelectionFor(entryId);
    },
    diagnostics(){return {depth:entries.length,activeEntry:current()?.id,entries:entries.map(e=>({id:e.id,screen:e.name,phase:e.phase,visible:visible(e),sequenceCount:e.siblings?.items.length??0,sequenceIndex:e.siblings?e.siblings.index+1:0,ageMs:Math.round(performance.now()-e.createdAt),preparedMs:e.preparedAt===null?null:Math.round(e.preparedAt-e.transitionAt),interactiveMs:e.interactiveAt===null?null:Math.round(e.interactiveAt-e.transitionAt)})),...data.diagnostics(),deliveryWaiters:pending.size};},
    dispose(){if(disposed)return;disposed=true;interactive=false;refreshGrant=undefined;stopRefreshEvents?.();clearGestures();discardPending();for(const entry of entries)retireEntry(entry);entries=[];data.dispose();root.unmount();for(const waiter of pending.values()){waiter.cleanup();waiter.reject(new AppError('retired','Invocation retired'));}pending.clear();},
  };
  // REQ-NV-012: document shortcuts can leave ordinary editable key behavior alone.
  document.addEventListener('keydown',event=>{
    if(!event.metaKey||!event.altKey||event.ctrlKey||event.shiftKey||!['ArrowUp','ArrowDown'].includes(event.key)||editing(event.target as Node))return;
    const entry=current();if(!entry?.siblings||!owned(entry.id))return;
    event.preventDefault();event.stopPropagation();if(!event.repeat)step(event.key==='ArrowUp'?-1:1);
  },true);
  // REQ-SH-016: copy only after a completed trusted selection gesture, never on selectionchange.
  type SelectionGesture={entryId:string;kind:'pointer'|'keyboard';moved:boolean;before:{anchor:WeakRef<Node>;focus:WeakRef<Node>;anchorOffset:number;focusOffset:number}|null};
  let selectionGesture:SelectionGesture|null=null;
  const beginSelection=(event:Event,kind:'pointer'|'keyboard')=>{const entry=current();if(event.isTrusted&&entry&&owned(entry.id)&&event.target instanceof Node&&entry.viewport?.contains(event.target)&&!editing(event.target)){const selected=document.getSelection();selectionGesture={entryId:entry.id,kind,moved:false,before:selected?.anchorNode&&selected.focusNode&&!selected.isCollapsed?{anchor:new WeakRef(selected.anchorNode),focus:new WeakRef(selected.focusNode),anchorOffset:selected.anchorOffset,focusOffset:selected.focusOffset}:null};}};
  document.addEventListener('pointerdown',event=>{selectionGesture=null;if(event.button===0)beginSelection(event,'pointer');},true);
  document.addEventListener('mousedown',event=>{if(event.isTrusted&&event.detail>1&&selectionGesture?.kind==='pointer')selectionGesture.moved=true;},true);
  document.addEventListener('pointermove',event=>{if(event.isTrusted&&event.buttons===1&&selectionGesture?.kind==='pointer')selectionGesture.moved=true;},true);
  document.addEventListener('keydown',event=>{if((event.shiftKey&&/^(Arrow|Home|End|Page)/.test(event.key))||(event.metaKey&&!event.altKey&&!event.ctrlKey&&event.key.toLowerCase()==='a'))beginSelection(event,'keyboard');},true);
  function finishSelection(event:Event,kind:'pointer'|'keyboard'){
    const gesture=selectionGesture;if(!event.isTrusted||gesture?.kind!==kind)return;selectionGesture=null;
    const selected=document.getSelection(),before=gesture.before;
    if(kind==='pointer'&&before&&!gesture.moved&&(event as PointerEvent).detail<2&&selected&&selected.anchorNode===before.anchor.deref()&&selected.focusNode===before.focus.deref()&&selected.anchorOffset===before.anchorOffset&&selected.focusOffset===before.focusOffset)return;
    copySelectionFor(gesture.entryId);
  }
  function copySelectionFor(entryId:string){
      const entry=current(),selection=document.getSelection();
      if(!entry||entry.id!==entryId||!owned(entry.id)||!entry.viewport||!selection||selection.isCollapsed||selection.rangeCount!==1||editing(document.activeElement))return;
      const range=selection.getRangeAt(0),viewport=entry.viewport;
      if(!range.intersectsNode(viewport)||editing(selection.anchorNode)||editing(selection.focusNode))return;
      const allowed=(node:Node|null)=>!!node&&(viewport.contains(node)||[rootElement,document.body,document.documentElement].includes(node as HTMLElement));
      if(!allowed(selection.anchorNode)||!allowed(selection.focusNode))return;
      if(Array.from(viewport.querySelectorAll('input,textarea,select,[contenteditable]:not([contenteditable="false"])')).some(element=>range.intersectsNode(element)))return;
      const value=selection.toString();if(!value.length)return;
      if(new TextEncoder().encode(value).length>2*1024*1024){notice('Selected text exceeds the 2 MiB clipboard limit.');return;}
      send({kind:'copySelection',entryId:entry.id,transitionToken:entry.transitionToken,text:value});
  }
  document.addEventListener('pointerup',event=>finishSelection(event,'pointer'),true);
  document.addEventListener('pointercancel',()=>{selectionGesture=null;},true);
  document.addEventListener('keyup',event=>finishSelection(event,'keyboard'),true);
  const markIntent=(event:Event)=>{const entry=current();if(!entry?.position||!owned(entry.id)||!event.isTrusted)return;if(event.target instanceof Node&&entry.viewport?.contains(event.target))entry.position.correcting=false;};
  for(const kind of ['wheel','pointerdown','keydown','touchstart'])document.addEventListener(kind,markIntent,{capture:true,passive:true});
  document.addEventListener('click',event=>{
    const entry=current();
    const gesture=sourceGesture=entry&&owned(entry.id)&&event.isTrusted?{}:null;
    if(gesture)setTimeout(()=>{if(sourceGesture===gesture)sourceGesture=null;},0);
  },true);
  for(const kind of ['click','submit','keydown'] as const)document.addEventListener(kind,event=>{
    const entry=current();if(entry&&owned(entry.id))return;
    event.preventDefault();event.stopImmediatePropagation();
    if(entry&&visible(entry)&&!pendingNavigation)send({kind:'refused',entryId:entry.id,transitionToken:entry.transitionToken,message:'Still loading: type text and Tab; submit again once ready.'});
  },true);
  document.addEventListener('securitypolicyviolation',event=>{const entry=current();if(entry&&visible(entry))send({kind:'refused',entryId:entry.id,transitionToken:entry.transitionToken,message:`Function resource policy blocked ${event.violatedDirective}. Use registered worker data operations.`});});
  const entry=makeEntry('root',{});entries.push(entry);render();resolveEntry(entry);
}
