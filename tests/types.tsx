import {drqsContract,hostContract} from '../packages/contracts/src/builtins.ts';
import { defineFunction,defineScreen,defineScreens,useNavigation } from '../packages/sdk/src/framework.tsx';
import {useWorkerQuery,useWorkerMutation,FilterBar,QueryContent,QueryStatus,choice,dateRange,text,toggle,type FilterChange} from '../packages/sdk/src/queries.tsx';
import {z} from 'zod';
import type { Client } from '../packages/sdk/src/framework.tsx';
import {defineContract, operation, defineQuery, useDataQuery, useFunctionNavigation, useOpenBrowser, Link} from '../packages/sdk/src/index.ts';
// REQ-FF-001, REQ-BW-003: these errors must remain errors, not any-based inference.
defineFunction({mnemonic:'GOOD',title:'Good',prepare:()=>({count:1}),View:({count}:{count:number})=><div>{count}</div>});
defineFunction({mnemonic:'BAD',title:'Bad',prepare:()=>({count:1}),
  // @ts-expect-error resolver props are incompatible with this View
  View:({count}:{count:string})=><div>{count}</div>});
function typeChecks(client:Client){
  // @ts-expect-error wrong payload field type
  void client.call(drqsContract,'get',{number:'42'});
  // @ts-expect-error unknown operation
  void client.call(hostContract,'create',{});
}
void typeChecks;
const screens=defineScreens({detail:defineScreen({params:z.strictObject({id:z.number()}),View:({id})=><div>{id}</div>})});
function NavigationTypeChecks(){
  const navigation=useNavigation(screens);
  navigation.push('detail',{id:42});
  navigation.pushSequence('detail',{items:[{key:'42',params:{id:42}}],selectedKey:'42'});
  // @ts-expect-error collection destination parameters follow the registered schema
  navigation.pushSequence('detail',{items:[{key:'42',params:{id:'42'}}],selectedKey:'42'});
  // @ts-expect-error collection destination must be registered
  navigation.pushSequence('unknown',{items:[],selectedKey:'42'});
  // @ts-expect-error destination must be declared
  navigation.push('unknown',{id:42});
  // @ts-expect-error destination parameters follow its schema
  navigation.replace('detail',{id:'42'});
  useWorkerQuery(drqsContract,'get',{number:42});
  // @ts-expect-error writes are not queries
  useWorkerQuery(drqsContract,'setIdentity',{id:'test@example.com',name:'Fixture'});
  // @ts-expect-error reads are not mutations
  useWorkerMutation(drqsContract,'list');
  const status=useWorkerMutation(drqsContract,'setIdentity');
  // @ts-expect-error mutation input follows registered schema
  void status.mutateAsync({id:42,name:'Fixture'});
  return null;
}
void NavigationTypeChecks;

function LinkTypeChecks(){
  const openBrowser=useOpenBrowser();
  const opened:Promise<void>=openBrowser('https://example.com');
  void opened;
  return <>
    <Link href="https://example.com">Example</Link>
    <Link href="https://example.com" external onError={err=>{void err.message;}}>Chrome</Link>
    {/* @ts-expect-error href is required */}
    <Link>Missing href</Link>
    {/* @ts-expect-error target is owned by the platform link component */}
    <Link href="https://example.com" target="_blank">Bad target</Link>
  </>;
}
void LinkTypeChecks;

// A root-only function can push a single target without declaring a screen registry.
defineFunction({mnemonic:'SOURCE',title:'Source',prepare:()=>({}),View:function Source(){
  const navigation=useFunctionNavigation();
  const push=()=>{
    navigation.pushFunction('EXAMPLE');
    navigation.pushFunction('EXAMPLE',{tail:'ID Case/Sensitive'});
    // @ts-expect-error pack ownership is not a caller input
    navigation.pushFunction({packId:'example',functionId:'target'});
    // @ts-expect-error adding an option cannot choose a provider
    navigation.pushFunction('EXAMPLE',{tail:'ok',packId:'example'});
    // @ts-expect-error pushFunction accepts one target, never a target list
    navigation.pushFunction(['EXAMPLE','OTHER']);
    // @ts-expect-error a command tail is text
    navigation.pushFunction('EXAMPLE',{tail:42});
    // @ts-expect-error cross-function navigation has no collection variant
    navigation.pushFunctionSequence('EXAMPLE',{items:[],selectedKey:'first'});
  };
  return <button data-initial-focus onClick={push}>Open example</button>;
}});

// REQ-PK-003, REQ-FF-002: asynchronous command preparation is rejected.
defineFunction({mnemonic:'ASYNC',title:'Invalid',
// @ts-expect-error preparing a screen cannot await application data
prepare:async()=>({count:1}),View:({count}:{count:number})=><div>{count}</div>});

// REQ-QL-010/013: use the two public SDK entrypoints, not the implementation's internal types.
const records = defineContract('TYPEFIXTURE', {
  get: operation(z.strictObject({id: z.string()}), z.strictObject({name: z.string()})),
  list: operation(z.strictObject({q: z.string(), scope: z.enum(['open', 'all']), offset: z.number(), includeClosed: z.boolean(), since: z.string()}),
    z.strictObject({rows: z.array(z.string()), total: z.number()})),
  save: operation(z.string(), z.boolean(), true),
});
const detail = defineQuery({operation: [records, 'get'], label: 'Record', empty: record => record.name === ''});
const list = defineQuery({
  operation: [records, 'list'], label: 'Records', pageSize: 10,
  filters: {
    q: text({label: 'Search'}),
    scope: choice({label: 'Scope', default: 'open', options: [{value: 'open', label: 'Open'}, {value: 'all', label: 'All'}]}),
    includeClosed: toggle({label: 'Include closed', default: false}),
    range: dateRange({label: 'Time range', defaultDays: 7}),
  },
  toInput: ({q, scope, includeClosed, range}, page) => ({q, scope, includeClosed, since: range.since, offset: page.offset}),
  reduce: (filters, change) => change.key === 'scope' ? {...filters, includeClosed: change.value === 'all'} : filters,
  empty: result => result.rows.length === 0,
});

function DataQueryTypeChecks() {
  const regular = useDataQuery(detail, {id: 'one'});
  const filtered = useDataQuery(list, {initialFilters: {scope: 'all', includeClosed: true}});
  filtered.setFilter('q', 'text');
  filtered.setFilter('scope', 'all');
  filtered.setFilter('range', {days: null, since: '2024-01-01T00:00:00Z'});
  // @ts-expect-error regular inputs must match the operation's schema
  useDataQuery(detail, {id: 42});
  // @ts-expect-error regular inputs are required
  useDataQuery(detail);
  // @ts-expect-error regular queries do not expose a filter setter
  regular.setFilter('q', 'text');
  // @ts-expect-error the record output does not contain collection rows
  void regular.data?.rows;
  // @ts-expect-error the collection output does not contain a record name
  void filtered.data?.name;
  // @ts-expect-error an initial filter value must match its declared field type
  useDataQuery(list, {initialFilters: {includeClosed: 'true'}});
  const rawListInput = {q: '', scope: 'all', offset: 0, includeClosed: true, since: '2024-01-01T00:00:00Z'} as const;
  // @ts-expect-error a filtered declaration never accepts the worker's raw input
  useDataQuery(list, rawListInput);
  // @ts-expect-error regular declarations take input, not filter options
  useDataQuery(detail, {initialFilters: {id: 'one'}});
  // @ts-expect-error a fixed choice does not widen to an arbitrary string
  filtered.setFilter('scope', 'archive');
  // @ts-expect-error a filter key must be declared
  filtered.setFilter('owner', 'any');
  // @ts-expect-error generated filter controls require a filtered query
  const wrongBar = <FilterBar query={regular}/>;
  // @ts-expect-error option overrides only apply to choice fields
  const wrongOptionField = <FilterBar query={filtered} options={{q: [{value: 'all', label: 'All'}]}}/>;
  // @ts-expect-error option overrides must name a declared field
  const unknownOptionField = <FilterBar query={filtered} options={{owner: [{value: 'all', label: 'All'}]}}/>;
  // @ts-expect-error option values must match the declared choice values
  const wrongOptionValue = <FilterBar query={filtered} options={{scope: [{value: 'archive', label: 'Archived'}]}}/>;
  void [wrongBar, wrongOptionField, unknownOptionField, wrongOptionValue];
  return <>
    <QueryStatus query={regular}/>
    <QueryContent query={regular}>{record => record.name}</QueryContent>
    <FilterBar query={filtered} options={{scope: [{value: 'all', label: 'All records'}]}}/>
    <QueryContent query={filtered}>{result => `${filtered.resultFilters.scope} (${filtered.resultPage}): ${result.total}`}</QueryContent>
  </>;
}
void DataQueryTypeChecks;

function queryDeclarationTypeChecks() {
  // @ts-expect-error writes cannot be declared as data queries
  defineQuery({operation: [records, 'save'], label: 'Must be a read'});
  // @ts-expect-error unknown operations cannot be declared as data queries
  defineQuery({operation: [records, 'unknown'], label: 'Must be registered'});
  // @ts-expect-error a declaration cannot override the invocation's retry policy
  defineQuery({operation: [records, 'get'], label: 'Must not retry', retry: true});
  // @ts-expect-error the mapping of filters and page to input still follows the read schema
  defineQuery({operation: [records, 'get'], label: 'Must map to input', filters: {q: text({label: 'Search'})}, toInput: () => ({id: 42})});
  const missingMapper = {operation: [records, 'get'] as const, label: 'Missing mapper', filters: {q: text({label: 'Search'})}};
  // @ts-expect-error a filtered declaration cannot fall back to the regular overload
  defineQuery(missingMapper);
  // @ts-expect-error the reducer's change key and value types stay linked
  const wrongChange: FilterChange<typeof list.filters> = {key: 'includeClosed', value: 'all'};
  void wrongChange;
}
void queryDeclarationTypeChecks;
