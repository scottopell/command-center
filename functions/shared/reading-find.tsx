import {useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import './reading-find.css';

const ordinaryHighlightLimit=200;

// The caller passes only displayed text to highlight, in reading order. No DOM scan or query work.
export function useReadingFind(render:(highlight:(text:string)=>ReactNode)=>ReactNode,{currentClass='reading-find-current',collapsible=false}={}){
  const [find,setFind]=useState({text:'',index:0});
  const [open,setOpen]=useState(!collapsible);
  const currentMatch=useRef<HTMLElement>(null),revealMatch=useRef(false);
  useLayoutEffect(()=>{
    if(!revealMatch.current)return;
    revealMatch.current=false;
    currentMatch.current?.scrollIntoView({block:'center',inline:'nearest'});
  },[find]);

  const pattern=find.text?new RegExp(find.text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu'):null;
  let matchCount=0;
  const content=render(text=>{
    if(!pattern)return text;
    const parts:ReactNode[]=[];
    let offset=0;
    for(const {0:hit,index} of text.matchAll(pattern)){
      const ordinal=matchCount++,active=ordinal===find.index;
      // Count every hit, but render the unpainted hits as part of the original text.
      if(!active&&ordinal>=ordinaryHighlightLimit)continue;
      parts.push(text.slice(offset,index),<mark key={index} className={active?`reading-find-match ${currentClass}`:'reading-find-match'} ref={active?currentMatch:undefined}>{hit}</mark>);
      offset=index+hit.length;
    }
    return offset?[...parts,text.slice(offset)]:text;
  });
  // Data and filter changes can remove the current match. Reset without revealing it.
  if(find.index>0&&find.index>=matchCount)setFind({...find,index:0});

  const stepMatch=(by:-1|1)=>{
    if(!matchCount)return;
    revealMatch.current=true;
    setFind({...find,index:(find.index+by+matchCount)%matchCount});
  };
  const bar=(label:string,className?:string)=><div className={className?`reading-find ${className}`:'reading-find'}>
    {open&&<><label>{label}<input autoFocus={collapsible} value={find.text} onChange={e=>{revealMatch.current=true;setFind({text:e.target.value,index:0});}} onKeyDown={e=>{
      // WebKit can report 229 without isComposing when Enter commits IME text.
      if(e.key!=='Enter'||e.nativeEvent.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey)return;
      e.preventDefault();stepMatch(e.shiftKey?-1:1);
    }}/></label>
    <button type="button" aria-disabled={!matchCount} onClick={()=>stepMatch(-1)}>Previous match</button>
    <button type="button" aria-disabled={!matchCount} onClick={()=>stepMatch(1)}>Next match</button>
    <span role="status">{find.text?(matchCount?`${find.index+1} of ${matchCount} ${matchCount===1?'match':'matches'}`:'No matches'):''}</span></>}
    {/* Omit the editor in reading mode so native Select All can copy the display. */}
    {collapsible&&<button type="button" onClick={e=>{
      if(open){revealMatch.current=false;setFind({text:'',index:0});e.currentTarget.focus();}
      setOpen(!open);
    }}>{open?'Close Find':label}</button>}
  </div>;
  return {text:find.text,content,bar};
}
