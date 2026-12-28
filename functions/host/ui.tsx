import {hostContract} from '../../packages/contracts/src/builtins.ts';
import {useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import './style.css';
import {defineFunction} from '../../packages/sdk/src/framework.tsx';
import {defineQuery,useDataQuery,QueryStatus} from '../../packages/sdk/src/queries.tsx';

const snapshotQuery=defineQuery({operation:[hostContract,'snapshot'],label:'Host observations'});
// REQ-HO-001..006, REQ-HO-005, REQ-QL-004: query snapshot is authoritative; selection/filter remain local UI state.
function HostView(){
  const query=useDataQuery(snapshotQuery,{}),snapshot=query.data;
  const [selected,setSelected]=useState(''),[filter,setFilter]=useState('');
  const [find,setFind]=useState({text:'',index:0});
  const currentMatch=useRef<HTMLElement>(null),revealMatch=useRef(false);
  const refreshButton=useRef<HTMLButtonElement>(null),statusRegion=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    if(!revealMatch.current)return;
    revealMatch.current=false;
    currentMatch.current?.scrollIntoView({block:'center',inline:'nearest'});
  },[find]);
  const retry=()=>{
    const region=statusRegion.current;
    // Retry disappears on success. Keep keyboard focus on the persistent read control.
    if(region?.contains(region.ownerDocument.activeElement))refreshButton.current?.focus();
    return query.refetch();
  };
  const service=snapshot?.services.find(s=>s.label===selected),stale=Boolean(snapshot?.sources.some(source=>source.state==='stale'));
  const value=(v:unknown)=>v===null||v===undefined?'—':typeof v==='object'?JSON.stringify(v):String(v);
  const pattern=find.text?new RegExp(find.text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu'):null;
  // Count exactly the observation text rendered below, in reading order. Controls and hidden rows are not searched.
  let matchCount=0;
  const highlight=(text:string)=>{
    if(!pattern)return text;
    const parts:ReactNode[]=[];
    let offset=0;
    for(const {0:hit,index} of text.matchAll(pattern)){
      const active=matchCount++===find.index;
      parts.push(text.slice(offset,index),<mark key={index} className={active?'host-find-current':undefined} ref={active?currentMatch:undefined}>{hit}</mark>);
      offset=index+hit.length;
    }
    return offset?[...parts,text.slice(offset)]:text;
  };
  const fields=(entries:[string,unknown][]) => <dl>{entries.map(([key,v])=><div key={key}><dt>{highlight(key)}</dt><dd>{highlight(value(v))}</dd></div>)}</dl>;
  const observations=snapshot&&<><div className="section-heading">{stale?'STALE HOST SNAPSHOT':'HOST SNAPSHOT'} <span>{new Date(snapshot.observedAt).toLocaleString()} · Checked {query.dataUpdatedAt?new Date(query.dataUpdatedAt).toLocaleString():'—'}</span></div>
    {stale&&<p className="error" role="status">The latest source observation failed. The last complete snapshot remains visible; its original collection time is preserved.</p>}
    <div className="host-basics"><section><h2>Machine · backend process</h2>{fields(Object.entries(snapshot.machine))}</section><section><h2>Backend environment · allowlisted values</h2>{fields(Object.entries(snapshot.environment))}</section></div>
    <h2>Observation sources</h2><div className="sources">{snapshot.sources.map((s,i)=><div key={i} className={s.state==='unavailable'||s.state==='discovery error'?'error':'muted'}>{highlight(`${value(s.path||s.source)} · ${value(s.state)} ${s.error||s.message?value(s.error||s.message):''}`)}</div>)}</div>
    <div className="section-heading">USER SERVICES <span>Read-only · reachability is not application health</span></div><label className="filter-label">Filter<input value={filter} onChange={e=>setFilter(e.target.value)} placeholder="Service label"/></label>
    <div className="service-layout"><table><thead><tr><th>Service label</th><th>Runtime</th><th>PID</th><th>Last exit</th></tr></thead><tbody>{snapshot.services.filter(s=>String(s.label).toLowerCase().includes(filter.toLowerCase())).map(s=><tr key={String(s.label)} data-nav-item={String(s.label)} className={selected===s.label?'selected':''}><td><button className="link" onClick={()=>setSelected(String(s.label))}>{highlight(String(s.label))}</button></td><td>{highlight(value(s.state))}</td><td>{highlight(value(s.pid))}</td><td>{highlight(value(s.lastExit))}</td></tr>)}</tbody></table><aside>{service?<><h2>{highlight(String(service.label))}</h2>{fields(Object.entries(service).filter(([k])=>k!=='label'))}</>:<p className="muted">{selected?'The selected service is not in this snapshot. ':''}Select a service to inspect its definitions, declared paths, logs, and port observations.</p>}</aside></div></>;
  // A filter, selection or refreshed snapshot can remove the active result; don't scroll on those updates.
  if(find.index>0&&find.index>=matchCount)setFind({...find,index:0});
  const stepMatch=(by:-1|1)=>{
    if(!matchCount)return;
    revealMatch.current=true;
    setFind({...find,index:(find.index+by+matchCount)%matchCount});
  };
  return <div className={`function host${find.text?' finding':''}`} aria-busy={query.isFetching} data-initial-focus tabIndex={0}><header className="function-header"><strong>HOST</strong><span>Local machine and user services</span><button ref={refreshButton} aria-disabled={query.isFetching} onClick={()=>{if(!query.isFetching)void query.refetch();}}>{query.isFetching?'Reading…':'Refresh'}</button></header><main>
    <div ref={statusRegion}><QueryStatus query={{...query,refetch:retry}}/></div>
    {snapshot&&<div className="host-find">
      <label>Find observations<input value={find.text} onChange={e=>{revealMatch.current=true;setFind({text:e.target.value,index:0});}} onKeyDown={e=>{
        // WebKit can report 229 without isComposing when Enter commits IME text.
        if(e.key!=='Enter'||e.nativeEvent.isComposing||e.keyCode===229||e.altKey||e.ctrlKey||e.metaKey)return;
        e.preventDefault();stepMatch(e.shiftKey?-1:1);
      }}/></label>
      <button type="button" aria-disabled={!matchCount} onClick={()=>stepMatch(-1)}>Previous match</button>
      <button type="button" aria-disabled={!matchCount} onClick={()=>stepMatch(1)}>Next match</button>
      <span role="status">{find.text?(matchCount?`${find.index+1} of ${matchCount} ${matchCount===1?'match':'matches'}`:'No matches'):''}</span>
    </div>}
    {observations}
  </main><footer>No service controls · Toolkit declarations + user LaunchAgents + launchctl runtime</footer></div>;
}
export const host=defineFunction({mnemonic:'HOST',title:'Host and user service inspection',prepare({tail}){if(tail.trim())throw new Error('HOST takes no tail arguments');return {};},View:HostView});
