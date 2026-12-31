import React,{useCallback,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react';
import {operationFor,type WorkerContract,type ReadOperation,type OperationInput,type OperationOutput} from './contracts.ts';
import {useOperationQuery} from './query-session.tsx';
import {FilterController,customRange,localDate,relativeRange,type FilterFields,type FilterValues,type FilterChange,type ChoiceOption,type DateRangeValue,type FilterField} from './filters.ts';
export {text,choice,toggle,dateRange,type FilterValues,type FilterChange,type DateRangeValue,type ChoiceOption} from './filters.ts';

interface BaseQueryDefinition<C extends WorkerContract,K extends ReadOperation<C>>{
  readonly operation:readonly[C,K];readonly label:string;
  readonly empty?:(data:OperationOutput<C,K>)=>boolean;readonly emptyMessage?:string;
}
interface QueryDefinition<C extends WorkerContract,K extends ReadOperation<C>> extends BaseQueryDefinition<C,K>{
  readonly filters?:never;readonly pageSize?:never;readonly toInput?:never;readonly reduce?:never;
}
export interface ControlledQueryDefinition<C extends WorkerContract,K extends ReadOperation<C>,F extends FilterFields> extends BaseQueryDefinition<C,K>{
  readonly filters:F;readonly pageSize?:number;
  readonly toInput:(filters:FilterValues<F>,page:{page:number;offset:number;pageSize:number})=>OperationInput<C,K>;
  readonly reduce?:(filters:FilterValues<F>,change:FilterChange<F>)=>FilterValues<F>;
}
function isControlled<C extends WorkerContract,K extends ReadOperation<C>,F extends FilterFields>(definition:QueryDefinition<C,K>|ControlledQueryDefinition<C,K,F>):definition is ControlledQueryDefinition<C,K,F>{
  return definition.filters!==undefined;
}
// REQ-QL-010: metadata over registered reads, with no author cache/transport policy overrides.
export function defineQuery<C extends WorkerContract,K extends ReadOperation<C>,const F extends FilterFields>(definition:ControlledQueryDefinition<C,K,F>):ControlledQueryDefinition<C,K,F>;
export function defineQuery<C extends WorkerContract,K extends ReadOperation<C>>(definition:QueryDefinition<C,K>):QueryDefinition<C,K>;
export function defineQuery(definition:QueryDefinition<any,any>|ControlledQueryDefinition<any,any,any>){
  const operation=operationFor(definition.operation[0],definition.operation[1]);
  if(!operation||operation.mutating)throw new Error('Queries require a registered read operation.');
  if(definition.pageSize!==undefined&&(!Number.isSafeInteger(definition.pageSize)||definition.pageSize<1||definition.pageSize>10000))throw new Error('Invalid page size');
  if('filters' in definition&&(!definition.filters||typeof definition.filters!=='object'||typeof definition.toInput!=='function'))throw new Error('Filtered queries require a filter map and an input mapper.');
  const filters=definition.filters?Object.freeze({...definition.filters}):undefined;
  return Object.freeze({...definition,operation:Object.freeze([...definition.operation]),...(filters?{filters}:{})});
}
export interface DataQueryResult<T>{
  data:T|undefined;error:Error|null;isPending:boolean;isFetching:boolean;isSuccess:boolean;dataUpdatedAt:number;
  isPreviousData:boolean;isDebouncing:boolean;isInvalidInput:boolean;label:string;
  refetch:()=>Promise<unknown>;empty?:((data:T)=>boolean);emptyMessage?:string;
}
export interface ControlledQueryResult<T,F extends FilterFields> extends DataQueryResult<T>{
  filters:FilterValues<F>;appliedFilters:FilterValues<F>;resultFilters:FilterValues<F>;resultPage:number;page:number;pageSize:number;isDirty:boolean;fields:F;
  setFilter:<K extends keyof F>(key:K,value:FilterValues<F>[K],composing?:boolean)=>void;
  resetFilters:()=>void;applyFilters:()=>void;setPage:(page:number)=>void;
}
// FilterBar can edit incomplete controls without adding them to the public filter value types.
const controllerHandle=Symbol('filterController');
type FilterBarResult<T,F extends FilterFields>=ControlledQueryResult<T,F>&{
  [controllerHandle]?:{controller:FilterController<F>;invalidDates:ReadonlyMap<keyof F,string>};
};
export function useDataQuery<C extends WorkerContract,K extends ReadOperation<C>,F extends FilterFields>(definition:ControlledQueryDefinition<C,K,F>,options?:{initialFilters?:Partial<FilterValues<F>>}):ControlledQueryResult<OperationOutput<C,K>,F>;
export function useDataQuery<C extends WorkerContract,K extends ReadOperation<C>>(definition:QueryDefinition<C,K>,input:OperationInput<C,K>):DataQueryResult<OperationOutput<C,K>>;
export function useDataQuery<C extends WorkerContract,K extends ReadOperation<C>,F extends FilterFields>(definition:QueryDefinition<C,K>|ControlledQueryDefinition<C,K,F>,inputOrOptions?:OperationInput<C,K>|{initialFilters?:Partial<FilterValues<F>>}):DataQueryResult<OperationOutput<C,K>>|ControlledQueryResult<OperationOutput<C,K>,F>{
  const [initialDefinition]=useState(()=>definition);if(initialDefinition!==definition)throw new Error('A query declaration cannot change. Mount a new query view.');
  const controlled=isControlled(definition)?definition:undefined;
  const [controller]=useState(()=>new FilterController((controlled?.filters??{}) as F,controlled?.reduce,controlled?(inputOrOptions as {initialFilters?:Partial<FilterValues<F>>})?.initialFilters:undefined));
  const state=useSyncExternalStore(controller.subscribe,controller.getSnapshot,controller.getSnapshot);
  useLayoutEffect(()=>{
    controller.resume();
    return ()=>{controller.suspend();controller.cancelComposition();};
  },[controller]);
  const pageSize=controlled?.pageSize??100;
  const [worker,op]=definition.operation;
  const appliedIsCurrent=useCallback(()=>{
    const latest=controller.getSnapshot();
    return !latest.invalidDates.size&&!latest.isDebouncing&&latest.applied===state.applied&&latest.page===state.page;
  },[controller,state.applied,state.page]);
  const {query,inputError,scope,isCurrent,refetch}=useOperationQuery(worker,op,()=>{
    if(state.invalidDates.size)throw new Error('Enter a valid date.');
    return controlled?controlled.toInput(state.applied,{page:state.page,offset:state.page*pageSize,pageSize})
      : inputOrOptions as OperationInput<C,K>;
  },controlled?{isCurrent:appliedIsCurrent,subscribe:controller.subscribe}:undefined);
  const data=query?.data,dataUpdatedAt=query?.dataUpdatedAt??0;
  // Capture displayed data and its selection together at commit, before a new
  // key can render. Regular reads never borrow a different key's results.
  const previous=useRef<{scope:typeof scope;data:OperationOutput<C,K>;at:number;filters:FilterValues<F>;page:number}|null>(null);
  useLayoutEffect(()=>{
    if(controlled&&data!==undefined)previous.current={scope,data,at:dataUpdatedAt,filters:state.applied,page:state.page};
  },[controlled,scope,data,dataUpdatedAt,state.applied,state.page]);
  const retained=controlled&&data===undefined&&previous.current?.scope===scope?previous.current:null;
  const currentSelection=()=>appliedIsCurrent()&&isCurrent();
  const result:DataQueryResult<OperationOutput<C,K>>={
    data:data!==undefined?data:retained?.data,error:inputError??query?.error??null,isPending:query?.isPending??false,
    isFetching:query?.isFetching??false,isSuccess:query?.isSuccess??false,dataUpdatedAt:retained?.at??dataUpdatedAt,
    isPreviousData:!!retained||state.isDebouncing,isDebouncing:state.isDebouncing,isInvalidInput:inputError!==null,label:definition.label,
    refetch:()=>currentSelection()?refetch():Promise.resolve(),empty:definition.empty,emptyMessage:definition.emptyMessage,
  };
  if(!controlled)return result;
  const filtered:FilterBarResult<OperationOutput<C,K>,F>={
    ...result,filters:state.draft,appliedFilters:state.applied,resultFilters:retained?.filters??state.applied,
    resultPage:retained?.page??state.page,page:state.page,pageSize,isDirty:state.isDirty,fields:controlled.filters,
    setFilter:controller.set,resetFilters:controller.reset,applyFilters:controller.flush,
    [controllerHandle]:{controller,invalidDates:state.invalidDates},
    setPage:page=>{
      if(result.isInvalidInput)return;
      if(!Number.isSafeInteger(page)||page<0||!Number.isSafeInteger(page*pageSize))throw new Error('Invalid page');
      if(!result.isPreviousData&&currentSelection())controller.setPage(page);
    },
  };
  return filtered;
}

// REQ-QL-012: sections share outcome wording without replacing successful sibling sections.
export function QueryStatus<T>({query}:{query:DataQueryResult<T>}){
  const hasData=query.data!==undefined,previous=query.isPreviousData&&hasData,label=query.label.toLowerCase();
  let status:React.ReactNode=null;
  if(query.isDebouncing){
    status=<p role="status" className="muted">Waiting for typing to finish…{previous?' Previous results are shown.':''}</p>;
  }else if(query.error){
    const checked=query.dataUpdatedAt?new Date(query.dataUpdatedAt).toLocaleString():null;
    const message=query.isInvalidInput?`Invalid selection for ${label}. ${'fields' in query?'Edit or reset the filters.':'Change the selection.'}${previous?' Previous results are shown.':''} `
      :previous?`Could not load the selected ${label}. Previous results are shown. `
      :hasData?`Could not refresh ${label}. Existing results are shown. `:`Could not load ${label}. `;
    status=<p role="alert" className="cc-query-error">{message}{query.error.message}
      {hasData&&checked&&<span> Last successful check: {checked}.</span>}
      {!query.isInvalidInput&&<> <button type="button" className="link" aria-label={'Retry '+label} disabled={query.isFetching} onClick={()=>void query.refetch()}>Retry</button></>}
    </p>;
  }else if(previous||query.isFetching||query.isPending){
    status=<p role="status" className="muted">{hasData?'Updating':'Loading'} {label}…{previous?' Previous results are shown.':''}</p>;
  }
  return <div className="cc-query-status" data-find-exclude>{status}</div>;
}
export function QueryContent<T>({query,children}:{query:DataQueryResult<T>;children:(data:T)=>React.ReactNode}){
  const {data,isFetching,isDebouncing,isPreviousData}=query;
  return <><QueryStatus query={query}/>{data!==undefined&&
    <div className="cc-query-content" aria-busy={isFetching||isDebouncing} inert={isPreviousData||undefined} data-previous-results={isPreviousData||undefined}>
      {query.empty?.(data)?<p className="empty-inline">{query.emptyMessage??'No results match this selection.'}</p>:children(data)}
    </div>
  }</>;
}
function DateFilter({field,value,invalidDate,onChange,onEdit}:{field:FilterField<DateRangeValue>;value:DateRangeValue;invalidDate?:string;onChange:(value:DateRangeValue)=>void;onEdit:(draft:string)=>void}){
  const invalid=invalidDate!==undefined,custom=invalid||value.days===null;
  return <>
    <label>{field.label}<select value={custom?'custom':String(value.days)} onChange={event=>{
      if(event.target.value==='custom')onEdit(localDate(value.since));
      else onChange(relativeRange(Number(event.target.value)));
    }}>
      {field.days?.map(days=><option key={days} value={days}>{days===1?'Last 24 hours':`Last ${days} days`}</option>)}
      <option value="custom">Since a date…</option>
    </select></label>
    {custom&&<label>Since<input type="date" required value={invalidDate??localDate(value.since)} aria-invalid={invalid||undefined}
      onChange={event=>onEdit(event.target.value)}/>{invalid&&<small role="status">Enter a valid date.</small>}</label>}
  </>;
}
type ChoiceOptions<F extends FilterFields>={
  [K in keyof F as F[K] extends FilterField<string,'choice'>?K:never]?:readonly ChoiceOption<Extract<FilterValues<F>[K],string>>[];
};
export function FilterBar<T,F extends FilterFields>({query,options,ariaLabel='Filters'}:{query:ControlledQueryResult<T,F>;options?:keyof ChoiceOptions<F> extends never?never:ChoiceOptions<NoInfer<F>>;ariaLabel?:string}){
  const {controller,invalidDates}=(query as FilterBarResult<T,F>)[controllerHandle]??{};
  const composing=useRef(new Set<string>());
  useLayoutEffect(()=>()=>{composing.current.clear();controller?.cancelComposition();},[controller]);
  return <div className="cc-filter-bar" role="group" aria-label={ariaLabel}>
    {Object.entries(query.fields).map(([key,field])=>{
      // Field iteration erases the key/value pairing; the controller validates each value by kind.
      const value:unknown=query.filters[key];
      const set=(next:string|boolean|DateRangeValue,composition=false)=>query.setFilter(key,next as FilterValues<F>[typeof key],composition);
      if(field.kind==='dateRange')return <DateFilter key={key} field={field} value={value as DateRangeValue} invalidDate={invalidDates?.get(key)} onChange={set}
        onEdit={draft=>{if(controller)controller.setDateDraft(key,draft);else{const next=customRange(draft);if(next)set(next);}}}/>;
      if(field.kind==='toggle')return <label key={key} className="cc-filter-toggle"><input type="checkbox" checked={value as boolean} onChange={event=>set(event.target.checked)}/>{field.label}</label>;
      if(field.kind==='choice'){
        const selected=value as string,choices=(options as Partial<Record<string,readonly ChoiceOption[]>>|undefined)?.[key]??field.options??[];
        const withSelected=choices.some(option=>option.value===selected)?choices:[...choices,{value:selected,label:selected}];
        return <label key={key}>{field.label}<select data-initial-focus={field.initialFocus||undefined} value={selected} onChange={event=>set(event.target.value)}>
          {withSelected.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}
        </select></label>;
      }
      // Native handoff can insert text without honoring the DOM maxlength attribute.
      const inputValue=(input:HTMLInputElement)=>field.maxLength===undefined?input.value:input.value.slice(0,field.maxLength);
      return <label key={key}>{field.label}<input data-initial-focus={field.initialFocus||undefined} type="search" autoCorrect="off" autoCapitalize="off" spellCheck={false} maxLength={field.maxLength} placeholder={field.placeholder} value={value as string}
        onCompositionStart={event=>{composing.current.add(key);set(inputValue(event.currentTarget),true);}}
        onCompositionEnd={event=>{
          if(composing.current.delete(key)&&(!controller||controller.isComposing(key)))set(inputValue(event.currentTarget));
        }}
        onBlur={()=>{if(composing.current.delete(key))controller?.cancelComposition(key);}}
        onChange={event=>{
          const native=event.nativeEvent as InputEvent;
          if(composing.current.has(key)){
            if(!controller||controller.isComposing(key))set(inputValue(event.currentTarget),true);
          }else if(native.isComposing){
            composing.current.add(key);set(inputValue(event.currentTarget),true);
          }else if(native.inputType!=='insertCompositionText'&&native.inputType!=='insertFromComposition')set(inputValue(event.currentTarget));
        }}
        onKeyDown={event=>{
          // WebKit can report keyCode 229 without isComposing when IME handles Enter.
          if(event.key==='Enter'&&!event.nativeEvent.isComposing&&event.keyCode!==229&&!composing.current.has(key)){
            event.preventDefault();query.applyFilters();
          }
        }}
      /></label>;
    })}
    <button type="button" className="link cc-filter-reset" onClick={query.resetFilters}>Reset filters</button>
    {query.isDirty&&<span className="muted cc-filter-active">Filters active</span>}
  </div>;
}
