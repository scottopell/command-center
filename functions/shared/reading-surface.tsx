import {useLayoutEffect,useRef,useState,type KeyboardEvent,type ReactNode} from 'react';
import {useReadingControls} from '../../packages/sdk/src/reading-controls.ts';
import './reading-surface.css';

const matchLimit=10_000,paintLimit=200,characterLimit=1_000_000,nodeLimit=50_000,debounceMs=120;
const ordinaryHighlight='cc-find',currentHighlight='cc-find-current';
const excluded='input,textarea,select,script,style,noscript,[data-find-exclude],[hidden],[inert]';
type Direction=-1|1;
type Hit={start:Text;from:number;end:Text;to:number};
type Index={hits:Hit[];limited:boolean};
type View={open:boolean;opening:number;status:string;canStep:boolean};
const emptyIndex:Index={hits:[],limited:false};
const closedView:View={open:false,opening:0,status:'',canStep:false};

// Walk committed DOM in order, joining inline text but never joining across a
// block, line break, or omitted subtree. Match against the original UTF-16 text.
function indexText(root:HTMLElement,query:string):Index{
  const pattern=new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu');
  const hits:Hit[]=[],parts:{node:Text;text:string;offset:number}[]=[];
  const boundaries=new Set<Element>(),hiddenText=new Set<Element>();
  if(getComputedStyle(root).visibility!=='visible')hiddenText.add(root);
  let offset=0,characters=0,nodes=0;
  function flush(){
    if(!parts.length)return false;
    let i=0,j=0;
    for(const match of parts.map(part=>part.text).join('').matchAll(pattern)){
      if(hits.length===matchLimit)return true;
      const from=match.index,to=from+match[0].length;
      while(from>=parts[i].offset+parts[i].text.length)i++;
      j=Math.max(i,j);
      while(to>parts[j].offset+parts[j].text.length)j++;
      hits.push({start:parts[i].node,from:from-parts[i].offset,end:parts[j].node,to:to-parts[j].offset});
    }
    parts.length=0;offset=0;
    return false;
  }
  const result=(limited:boolean):Index=>({hits,limited});
  let node:Node|null=root.firstChild;
  while(node){
    if(++nodes>nodeLimit){flush();return result(true);}
    let skip=false;
    if(node instanceof Element){
      skip=node.matches(excluded)||(node instanceof HTMLElement&&node.isContentEditable);
      const style=skip?null:getComputedStyle(node);
      const display=style?.display??'none';
      skip=display==='none';
      if(!skip&&style?.visibility!=='visible')hiddenText.add(node);
      if(skip||node.matches('br,hr')||(display!=='inline'&&display!=='contents')){
        if(flush())return result(true);
        if(!skip)boundaries.add(node);
      }
    }else if(node instanceof Text&&node.length){
      // Visibility applies to this text, not its subtree: a child can override it.
      if(node.parentElement&&hiddenText.has(node.parentElement)){
        if(flush())return result(true);
      }else{
        const text=node.data.slice(0,characterLimit-characters);
        if(text){parts.push({node,text,offset});offset+=text.length;characters+=text.length;}
        if(text.length<node.length){flush();return result(true);}
      }
    }
    if(!skip&&node.firstChild){node=node.firstChild;continue;}
    // Unwind without recursing on deeply nested content.
    while(node&&node!==root){
      if(node instanceof Element&&boundaries.delete(node)&&flush())return result(true);
      if(node.nextSibling){node=node.nextSibling;break;}
      node=node.parentNode;
    }
    if(node===root)break;
  }
  return result(flush());
}

function toRange(hit:Hit){
  const range=hit.start.ownerDocument.createRange();
  range.setStart(hit.start,hit.from);range.setEnd(hit.end,hit.to);
  return range;
}
function sameHit(a:Hit,b:Hit){return a.start===b.start&&a.from===b.from&&a.end===b.end&&a.to===b.to;}
function closedDetails(text:Text,root:HTMLElement){
  const result:HTMLDetailsElement[]=[];
  let child:Element|null=null;
  for(let node=text.parentElement;node&&node!==root;child=node,node=node.parentElement){
    if(node instanceof HTMLDetailsElement&&!node.open&&!(child?.localName==='summary'&&child===node.querySelector(':scope > summary')))result.push(node);
  }
  return result;
}

function createReader(root:HTMLElement,input:()=>HTMLInputElement|null,trigger:()=>HTMLButtonElement|null,show:(view:View)=>void){
  let open=false,composing=false,query='',indexedQuery='',index=emptyIndex,selected=-1;
  let opening=0,openRequest:string|undefined;
  let origin:HTMLElement|null=null,timer:ReturnType<typeof setTimeout>|undefined;
  let queued:{first:Direction;delta:number}|undefined;
  let ordinary:Highlight|undefined,current:Highlight|undefined;
  const disclosed=new Map<HTMLDetailsElement,boolean>();
  let disclosureTree:Node|null=null;

  function clearPaint(){
    if(ordinary&&CSS.highlights.get(ordinaryHighlight)===ordinary)CSS.highlights.delete(ordinaryHighlight);
    if(current&&CSS.highlights.get(currentHighlight)===current)CSS.highlights.delete(currentHighlight);
    ordinary=current=undefined;
  }
  function visibleRange(hit:Hit,visible:Map<Element,boolean>){
    const canPaint=(text:Text)=>{
      const parent=text.parentElement;
      if(!parent)return false;
      const cached=visible.get(parent);
      if(cached!==undefined)return cached;
      const value=!closedDetails(text,root).length&&getComputedStyle(parent).visibility==='visible';
      visible.set(parent,value);
      return value;
    };
    if(!canPaint(hit.start)||!canPaint(hit.end))return null;
    const range=toRange(hit);
    return range.getClientRects().length?range:null;
  }
  function paint(){
    clearPaint();
    if(!open||composing||timer!==undefined||!root.isConnected||!CSS.highlights||typeof Highlight==='undefined')return;
    const visible=new Map<Element,boolean>();
    ordinary=new Highlight();
    for(let i=0;i<index.hits.length&&ordinary.size<paintLimit;i++){
      if(i===selected)continue;
      const range=visibleRange(index.hits[i],visible);
      if(range)ordinary.add(range);
    }
    if(ordinary.size)CSS.highlights.set(ordinaryHighlight,ordinary);
    const active=selected<0?null:visibleRange(index.hits[selected],visible);
    if(active){current=new Highlight(active);current.priority=1;CSS.highlights.set(currentHighlight,current);}
  }
  function publish(){
    const {hits,limited}=index,count=limited?`${hits.length.toLocaleString('en-US')}+`:String(hits.length);
    const status=composing||!query?'':timer!==undefined?'Finding…':selected<0?`${count} ${hits.length===1&&!limited?'match':'matches'}`:`${selected+1} of ${count}`;
    show({open,opening,status,canStep:!composing&&timer===undefined&&hits.length>0});
  }
  function reveal(hit:Hit){
    const parents=[...closedDetails(hit.start,root).reverse(),...closedDetails(hit.end,root).reverse()];
    relinquishDetails(disclosureObserver.takeRecords());
    for(const details of parents){
      if(details.open)continue;
      details.open=true;
      // Opening one named disclosure can synchronously close another in this tree.
      for(const {target,oldValue} of disclosureObserver.takeRecords()){
        if(target instanceof HTMLDetailsElement&&!disclosed.has(target))disclosed.set(target,oldValue!==null);
      }
    }
    const rect=toRange(hit).getBoundingClientRect();
    if(!rect.width&&!rect.height)return;
    const viewport=root.closest<HTMLElement>('.entry-viewport')??document.scrollingElement;
    if(!viewport)return;
    const top=viewport===document.scrollingElement?0:viewport.getBoundingClientRect().top;
    const height=viewport===document.scrollingElement?window.innerHeight:viewport.clientHeight;
    const toolbar=root.previousElementSibling?.getBoundingClientRect();
    const visibleTop=toolbar?Math.max(top,toolbar.bottom):top;
    if(rect.top<visibleTop||rect.bottom>top+height)viewport.scrollTop+=rect.top-visibleTop-(top+height-visibleTop)/2;
  }
  function rebuild(){
    timer=undefined;
    if(!open||composing||!root.isConnected)return;
    const previous=indexedQuery===query?index.hits[selected]:undefined;
    index=indexText(root,query);indexedQuery=query;
    selected=previous?index.hits.findIndex(hit=>sameHit(hit,previous)):-1;
    const steps=queued;queued=undefined;
    if(steps&&index.hits.length)advance(steps.first,steps.delta);
    else{paint();publish();}
  }
  function schedule(){
    clearTimeout(timer);timer=undefined;clearPaint();
    if(open&&query&&!composing)timer=setTimeout(rebuild,debounceMs);
    publish();
  }
  function changeQuery(text:string){
    query=text;indexedQuery='';index=emptyIndex;selected=-1;queued=undefined;
  }
  function advance(first:Direction,delta=0){
    const count=index.hits.length;
    const start=selected<0?(first>0?0:count-1):selected+first;
    selected=((start+delta)%count+count)%count;
    reveal(index.hits[selected]);paint();publish();
  }
  const observer=new MutationObserver(()=>{if(open&&query&&!composing)schedule();});
  function relinquishDetails(records:MutationRecord[]){
    if(!disclosed.size||!records.length)return;
    const groups=new Set<string>();
    for(const {target} of records){
      if(!(target instanceof HTMLDetailsElement))continue;
      disclosed.delete(target);
      if(target.name)groups.add(target.name);
    }
    // A deliberate change to a named group supersedes Find's choices for that group.
    if(groups.size)for(const details of disclosed.keys())if(groups.has(details.name))disclosed.delete(details);
  }
  // Watch actual open changes, not summary clicks: an interactive child need not toggle anything.
  const disclosureObserver=new MutationObserver(records=>{
    relinquishDetails(records);
    if(indexedQuery===query&&records.some(({target})=>target instanceof HTMLDetailsElement&&root.contains(target)))paint();
  });
  function restoreDetails(){
    relinquishDetails(disclosureObserver.takeRecords());
    disclosureObserver.disconnect();
    for(const [details,wasOpen] of disclosed)if(!wasOpen&&details.open&&details.getRootNode()===disclosureTree)details.open=false;
    for(const [details,wasOpen] of disclosed)if(wasOpen&&!details.open&&details.getRootNode()===disclosureTree)details.open=true;
    disclosed.clear();disclosureTree=null;
  }
  function reset(){
    open=composing=false;openRequest=undefined;query=indexedQuery='';index=emptyIndex;selected=-1;queued=undefined;
    clearTimeout(timer);timer=undefined;clearPaint();observer.disconnect();
    restoreDetails();
  }
  function hasFocus(){const field=input();return !!field&&root.ownerDocument.activeElement===field;}
  // A delayed native cancellation must not discard a Find the user is already using.
  function claimInput(){openRequest=undefined;}
  function dismiss(restoreFocus=true){
    if(!open)return false;
    reset();show(closedView);
    if(restoreFocus){
      if(origin?.isConnected)origin.focus({preventScroll:true});
      if(!origin||root.ownerDocument.activeElement!==origin)trigger()?.focus({preventScroll:true});
    }
    origin=null;
    return true;
  }
  return {
    open(request?:string){
      if(!root.isConnected)return false;
      if(open){
        // Refocusing an existing Find supersedes an older handoff but doesn't own the open.
        if(openRequest!==request)openRequest=undefined;
        const field=input();
        field?.focus({preventScroll:true});
        if(!composing)field?.select();
        return true;
      }
      const active=root.ownerDocument.activeElement;
      origin=active instanceof HTMLElement&&active!==root.ownerDocument.body?active:null;
      open=true;opening++;openRequest=request;
      observer.observe(root,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['class','style','hidden','inert','contenteditable','data-find-exclude']});
      disclosureTree=root.getRootNode();
      disclosureObserver.observe(disclosureTree,{subtree:true,attributes:true,attributeFilter:['open'],attributeOldValue:true});
      publish();return true;
    },
    isOpen:()=>open,
    hasFocus,dismiss,
    cancelOpen(request:string){
      return !!request&&openRequest===request&&dismiss(hasFocus());
    },
    next(direction:Direction){
      if(!open||!query||composing)return false;
      if(observer.takeRecords().length)schedule();
      if(timer!==undefined){
        if(queued)queued.delta+=direction;
        else queued={first:direction,delta:0};
        return true;
      }
      if(!index.hits.length)return false;
      advance(direction);return true;
    },
    setQuery(text:string){
      if(text===query)return;
      claimInput();changeQuery(text);schedule();
    },
    isComposing:()=>composing,
    startComposition(){claimInput();composing=true;queued=undefined;schedule();},
    claimInput,
    finishComposition(text:string){
      composing=false;
      if(text!==query)changeQuery(text);
      schedule();
    },
    dispose(){reset();origin=null;},
  };
}

export function ReadingSurface({children}:{children:ReactNode}){
  const {bind,stateChanged}=useReadingControls();
  const root=useRef<HTMLDivElement>(null),input=useRef<HTMLInputElement>(null),trigger=useRef<HTMLButtonElement>(null);
  const reader=useRef<ReturnType<typeof createReader>>(null);
  const [view,setView]=useState(closedView);
  useLayoutEffect(()=>{
    const controller=createReader(root.current!,()=>input.current,()=>trigger.current,setView);
    reader.current=controller;
    setView(closedView);
    const unbind=bind(controller);
    return ()=>{unbind();controller.dispose();reader.current=null;};
  },[bind]);
  useLayoutEffect(()=>{
    if(view.open&&reader.current?.isOpen())input.current?.focus({preventScroll:true});
    stateChanged();
  },[stateChanged,view.open,view.opening]);

  function keyboard(event:KeyboardEvent){
    const controller=reader.current;
    // WebKit sometimes reports 229 without isComposing when Enter commits IME text.
    if(!controller?.isOpen()||controller.isComposing()||event.nativeEvent.isComposing||event.keyCode===229)return;
    if(event.key==='Escape'){
      event.preventDefault();event.stopPropagation();controller.dismiss();
    }else if(event.target===input.current&&event.key==='Enter'&&!event.altKey&&!event.ctrlKey&&!event.metaKey){
      event.preventDefault();controller.next(event.shiftKey?-1:1);
    }
  }
  return <section data-reading-surface onKeyDown={keyboard}>
    <div className="cc-reading-toolbar" data-reading-find>
      {/* Keep the prior focus on pointer activation; keyboard activation already has the button's focus. */}
      <button type="button" ref={trigger} aria-expanded={view.open} onMouseDown={event=>event.preventDefault()} onClick={()=>{
        if(reader.current?.isOpen())reader.current.dismiss();else reader.current?.open();
      }}>{view.open?'Close Find':'Find'}</button>
      {view.open&&<>
        <input key={view.opening} ref={input} data-reading-find-input type="search" aria-label="Find in content" placeholder="Find in content…" maxLength={200} spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off" onPointerDown={()=>reader.current?.claimInput()} onChange={event=>reader.current?.setQuery(event.currentTarget.value)} onCompositionStart={()=>reader.current?.startComposition()} onCompositionEnd={event=>reader.current?.finishComposition(event.currentTarget.value)}/>
        <button type="button" disabled={!view.canStep} onClick={()=>reader.current?.next(-1)}>Previous match</button>
        <button type="button" disabled={!view.canStep} onClick={()=>reader.current?.next(1)}>Next match</button>
        <span role="status" data-reading-find-status>{view.status}</span>
      </>}
    </div>
    <div data-reading-content ref={root}>{children}</div>
  </section>;
}
