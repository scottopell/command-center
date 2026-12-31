import {useState} from 'react';
import {z} from 'zod';
import {choice,dateRange,defineFunction,defineQuery,defineScreen,defineScreens,FilterBar,QueryContent,text,toggle,useDataQuery,useNavigation} from '@command-center/sdk';
import {contract} from './contract.ts';

const list=defineQuery({
  operation:[contract,'list'],label:'Fixture rows',pageSize:2,
  filters:{
    search:text({label:'Search rows',initialFocus:true,maxLength:30}),
    scope:choice({label:'Scope',default:'open',options:[{value:'open',label:'Open'},{value:'all',label:'All'}]}),
    includeClosed:toggle({label:'Include closed',default:false}),
    range:dateRange({label:'Time range',defaultDays:7,days:[1,7,30]}),
  },
  reduce:(draft,change)=>change.key==='scope'?{...draft,includeClosed:change.value==='all'}:draft,
  // This valid filter deliberately maps to an invalid operation input, before transport.
  toInput:(filters,page)=>({...filters,...page,offset:filters.search==='invalid'?-1:page.offset}),
  empty:data=>data.rows.length===0,emptyMessage:'No synthetic rows.',
});
const independent=defineQuery({operation:[contract,'independent'],label:'Independent section'});
const screens=defineScreens({detail:defineScreen({
  params:z.strictObject({label:z.string()}),
  View:({label})=><main><h1>{label}</h1><label>Detail field<input data-initial-focus/></label></main>,
})});

function QueryViews({tail}:{tail:string}) {
  const query=useDataQuery(list,{initialFilters:{search:tail}});
  const [key,setKey]=useState<'first'|'second'>('first');
  const sibling=useDataQuery(independent,{key});
  useDataQuery(independent,{key}); // The mounted Refresh batch should read this key only once.
  const navigation=useNavigation(screens);
  return <div className="function">
    <header className="function-header"><strong>QVIEW</strong><span>Synthetic query views</span></header>
    <main>
      <FilterBar query={query}/>
      <button type="button" onClick={()=>navigation.push('detail',{label:'Cover screen'})}>Open cover</button>
      <section aria-label="Fixture list">
        <QueryContent query={query}>{data=><>
          <p data-fixture-summary>{data.summary}</p>
          {data.rows.map((label,index)=><button data-fixture-row={index} key={index} type="button" onClick={()=>navigation.push('detail',{label})}>{label}</button>)}
          <button type="button" onClick={()=>query.setPage(query.page+1)}>Next page</button>
        </>}</QueryContent>
      </section>
      <section aria-label="Independent fixture">
        <button type="button" onClick={()=>setKey('second')}>Change independent selection</button>
        <QueryContent query={sibling}>{data=><p>{data.label}</p>}</QueryContent>
      </section>
    </main>
  </div>;
}

export const queryViews=defineFunction({mnemonic:'QVIEW',title:'Synthetic query views',refresh:'mounted-reads',prepare:({tail})=>({tail}),View:QueryViews,screens});
