import {useMemo} from 'react';
import {z} from 'zod';
import {FunctionHeader,defineFunction,defineScreen,defineScreens,useNativeScreenRefresh,useNavigation} from '../../packages/sdk/src/framework.tsx';
import {choice,dateRange,defineQuery,FilterBar,QueryContent,QueryStatus,toggle,useDataQuery} from '../../packages/sdk/src/queries.tsx';
import {stragContract,type TransitionRecord} from '../../packages/contracts/src/diagnostics.ts';
import {useReadingFind} from '../shared/reading-find.tsx';

const slow='SLOW';
const allFunctions=Object.freeze({value:'',label:'All functions'});
const transitions=defineQuery({
  operation:[stragContract,'list'],label:'Transitions',
  filters:{
    time:dateRange({label:'Time range',defaultDays:7,days:[1,7,30]}),
    mnemonic:choice<string>({label:'Function',default:'',options:[allFunctions],initialFocus:true}),
    show:choice({label:'Show',default:'stragglers',options:[
      {value:'stragglers',label:'Stragglers only'},{value:'all',label:'All transitions'},
    ]}),
    includeSlow:toggle({label:'Include SLOW',default:false}),
  },
  reduce(filters,change){
    if(change.key==='mnemonic'&&change.value===slow)return {...filters,includeSlow:true};
    if(change.key==='includeSlow'&&!change.value&&filters.mnemonic===slow)return {...filters,mnemonic:''};
    return filters;
  },
  toInput:({time,mnemonic,show,includeSlow})=>({
    since:time.since,...(mnemonic?{mnemonic,ignoreMnemonicCase:true as const}:{}),onlyStragglers:show==='stragglers',excludeMnemonics:includeSlow?[]:[slow],
  }),
});
const functionCatalog=defineQuery({operation:[stragContract,'functions'],label:'Function catalog'});
const transitionDetail=defineQuery({operation:[stragContract,'get'],label:'Transition detail'});

function mnemonicLabel(mnemonic:string){return mnemonic.toUpperCase()===slow?'SLOW · intentional test':mnemonic;}

function TransitionDetails({record:r}:{record:TransitionRecord}){
  const {content,bar}=useReadingFind(highlight=><>
    <h2>{highlight(`${mnemonicLabel(r.mnemonic)} · ${r.kind} · ${Math.round(r.elapsedMs)} ms`)}</h2>
    <p>{highlight(`${r.startedAt} · ${r.outcome} · ${!r.sloEligible?'Excluded · background':r.straggler?'Straggler detected':'Within budget'}`)}</p>
    <dl>{Object.entries({command:r.command,pack:r.packId,function:r.functionId,revision:r.revision,...r.phases,...r.context}).map(([key,value])=><div key={key}><dt>{highlight(key)}</dt><dd className="literal">{highlight(String(value))}</dd></div>)}</dl>
    <h2>Worker operations</h2>
    <table><thead><tr><th>Function</th><th>Operation</th><th>Duration</th><th>Outcome</th></tr></thead>
      <tbody>{r.operations.map((op,i)=><tr key={i}><td>{highlight(op.function)}</td><td>{highlight(op.operation)}</td><td>{highlight(`${Math.round(op.durationMs)} ms`)}</td><td>{highlight(op.outcome)}</td></tr>)}</tbody>
    </table>
  </>,{collapsible:true});
  return <>{bar('Find transition details')}{content}</>;
}

function Detail({id}:{id:string}){
  const query=useDataQuery(transitionDetail,{id});
  return <div className="function" data-initial-focus tabIndex={0}>
    <FunctionHeader context="Transition detail"/>
    <main><QueryContent query={query}>{record=><TransitionDetails record={record}/>}</QueryContent></main>
  </div>;
}
const screens=defineScreens({detail:defineScreen({params:z.strictObject({id:z.string()}),View:Detail})});

function StragView(){
  const navigation=useNavigation(screens),query=useDataQuery(transitions),catalog=useDataQuery(functionCatalog,{});
  const nativeRefresh=useNativeScreenRefresh();
  const {mnemonic,includeSlow}=query.filters,{show}=query.resultFilters;
  const mnemonics=catalog.data?.mnemonics;
  const options=useMemo(()=>{
    const names=[...new Set([...(mnemonics??[]),slow,mnemonic])].filter(Boolean).sort();
    return {mnemonic:[allFunctions,...names.map(value=>({value,label:mnemonicLabel(value)}))]};
  },[mnemonics,mnemonic]);
  const refreshUnavailable=query.isFetching||query.isInvalidInput;
  function refresh(){
    if(refreshUnavailable)return;
    void query.refetch();
    if(!catalog.isFetching)void catalog.refetch();
  }

  return <div className="function">
    <FunctionHeader context="Local history">
      {!nativeRefresh&&<button type="button" aria-disabled={refreshUnavailable} onClick={refresh}>Refresh</button>}
    </FunctionHeader>
    <main>
      <FilterBar query={query} options={options} ariaLabel="Transition filters"/>
      <p className="muted">500 ms foreground budget · {includeSlow?'SLOW included':'SLOW hidden'} · SLOW is an intentional delay test</p>
      <QueryStatus query={catalog}/>
      <QueryContent query={query}>{data=><>
        <h2>Transitions <span className="muted">· {data.total} {show==='stragglers'?'stragglers':'records'}</span></h2>
        <p className="muted">{data.summary.stragglers} stragglers / {data.summary.transitions} eligible transitions · {data.summary.excludedTransitions} excluded by background activity</p>
        {data.items.length?<table>
          <thead><tr><th>Started</th><th>Function</th><th>Transition</th><th>Elapsed</th><th>Budget</th><th>Outcome</th></tr></thead>
          <tbody>{data.items.map(r=><tr key={r.id} data-nav-item={r.id}>
            <td><button className="link" type="button" onClick={()=>navigation.push('detail',{id:r.id})}>{new Date(r.startedAt).toLocaleString()}</button></td>
            <td>{mnemonicLabel(r.mnemonic)}</td><td>{r.kind}</td><td className={r.straggler?'error':''}>{Math.round(r.elapsedMs)} ms</td>
            <td>{r.sloEligible?'Eligible':'Excluded · background'}</td><td>{r.outcome}</td>
          </tr>)}</tbody>
        </table>:<p className="empty-inline">No {show==='stragglers'?'stragglers':'transitions'} match. Widen the time range or choose another function.</p>}
        {data.truncated&&<p className="notice">Showing {data.items.length} of {data.total} matches. Narrow the time range or function.</p>}
        <h2>By function</h2>
        {data.summary.byFunction.length?<table>
          <thead><tr><th>Function</th><th>Eligible transitions</th><th>Stragglers</th><th>Maximum</th></tr></thead>
          <tbody>{data.summary.byFunction.map(g=><tr key={g.mnemonic}>
            <td><button className="link" type="button" onClick={()=>query.setFilter('mnemonic',g.mnemonic.toUpperCase())}>{mnemonicLabel(g.mnemonic)}</button></td>
            <td>{g.transitions}</td><td>{g.stragglers}</td><td>{Math.round(g.maximumMs)} ms</td>
          </tr>)}</tbody>
        </table>:<p className="muted">No eligible transitions in this selection.</p>}
      </>}</QueryContent>
    </main>
    <footer>30 days · At most 10000 records · No buffered text or worker payloads</footer>
  </div>;
}
export const strag=defineFunction({mnemonic:'STRAG',title:'Transition diagnostics',screens,refresh:'mounted-reads',prepare({tail}){if(tail.trim())throw new Error('STRAG takes no tail arguments');return {};},View:StragView});
