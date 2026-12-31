// Loaded in each fixture iframe against the built production browser runtime.
import {createElement as h,useLayoutEffect,useRef,useState} from '@command-center/runtime/react';
import {z} from '@command-center/runtime/zod';
import * as sdk from '@command-center/runtime/sdk';
const {defineContract,defineFunction,defineScreen,defineScreens,mount,operation,useNavigation,useWorkerMutation,useWorkerQuery}=sdk;
// The historical runtime used by --legacy-runtime does not export this hook.
const useFunctionNavigation=sdk.useFunctionNavigation??(()=>null);
const {Link,useOpenBrowser}=sdk;
const syntheticURL='https://link.invalid/synthetic';

function LinkControls(){
  const open=useOpenBrowser(),previous=useRef(open);
  const [error,setError]=useState('');
  const report=(source,error)=>setError(`${source}: ${error.code}: ${error.message}`);
  return h('section',null,
    h(Link,{href:syntheticURL,'data-link':'default'},'Open link'),
    h(Link,{href:syntheticURL,external:true,'data-link':'external',onError:error=>report('external',error)},'Open externally'),
    h(Link,{href:'https://link.invalid/selected?name=a%2Bb&n=2#detail','data-link':'selected'},h('span',{'data-menu-target':'nested'},'Another source')),
    h(Link,{href:syntheticURL,'data-link':'editing'},h('input',{'aria-label':'Editable link child',defaultValue:'Draft'})),
    h('div',{contentEditable:true,suppressContentEditableWarning:true},
      h(Link,{href:syntheticURL,'data-link':'editable-content'},'Editable link text'),
      h(Link,{href:syntheticURL,'data-link':'non-editable-content',contentEditable:false},h('span',null,'Non-editable link text')),
    ),
    h(Link,{href:syntheticURL,'data-link':'custom-menu',onContextMenu:event=>event.preventDefault()},'Custom menu'),
    h('a',{href:syntheticURL,'data-link':'ordinary'},'Ordinary anchor'),
    h('button',{'data-link':'hook',onClick:()=>void open(syntheticURL).catch(error=>report('hook',error))},'Open with hook'),
    h('button',{'data-link':'old-hook',onClick:()=>void previous.current(syntheticURL).catch(error=>report('old hook',error))},'Open with original hook'),
    h('output',{'data-link-error':true},error),
  );
}

const messages=[],views=new Map(),gates=new Map(),writes=new Map(),focus=[];
window.webkit={messageHandlers:{commandCenter:{postMessage:message=>messages.push(structuredClone(message))}}};
window.fixture={
  messages,focus,
  inspect(id){
    const view=views.get(id);
    if(!view)return null;
    const {node,attached,detached,sameNode}=view;
    return {attached,detached,sameNode,connected:node.isConnected,focused:document.activeElement===node,value:node.value};
  },
  act(id,action,...args){return views.get(id).actions[action](...args);},
  startWrite(id,label){writes.set(label,views.get(id).actions.write(label));},
  async writeResult(label){
    const result=await writes.get(label);
    writes.delete(label);
    return result;
  },
  queue(id,label){
    const {local,child,write}=views.get(id).actions,read=views.get(id).read.current;
    const gate=Promise.withResolvers();
    const done=gate.promise.then(async()=>{
      local('late local');child('CHILD','late child');
      const result=await write('late write');
      // Even holding a result returned by an obsolete refetch cannot recover its authority.
      if(read)await (await read()).refetch();
      return result;
    });
    gates.set(label,{release:gate.resolve,done});
  },
  async deliver(label){
    const gate=gates.get(label);
    gates.delete(label);
    gate.release();
    return gate.done;
  },
};
document.addEventListener('focusin',event=>focus.push(event.target.dataset.field??''));

const {role,tail}=Object.fromEntries(new URLSearchParams(location.search));
const owner=defineContract('SOURCE',{
  snapshot:operation(z.strictObject({}),z.string()),
  save:operation(z.strictObject({label:z.string()}),z.string(),true),
});
function OwnerValue({read}){
  const snapshot=useWorkerQuery(owner,'snapshot',{});
  useLayoutEffect(()=>{read.current=snapshot.refetch;},[read,snapshot.refetch]);
  return h('section',null,
    h('output',{'data-owner':true},snapshot.data??'awaiting synthetic owner'),
    Array.from({length:40},(_,i)=>i===25&&snapshot.data==='owner v4'?null:
      h('p',{key:i,'data-nav-item':`row-${i}`},h('button',{'data-field':`row-${i}`},`Synthetic row ${i}`))),
  );
}
function View({tail}){
  const [draft,setDraft]=useState(tail),node=useRef(null),read=useRef();
  const screenNavigation=useNavigation(screens),functionNavigation=useFunctionNavigation();
  const save=useWorkerMutation(owner,'save');
  useLayoutEffect(()=>{
    const field=node.current,id=field.closest('[data-entry-id]').dataset.entryId;
    const view=views.get(id)??{node:field,attached:0,detached:0,sameNode:true};
    view.sameNode&&=view.node===field;
    view.attached++;
    // Retain the actual SDK hook closures for explicit late-callback tests.
    view.read=read;
    view.actions={
      local:tail=>screenNavigation.push('detail',{tail}),
      child:(name,tail)=>functionNavigation.pushFunction(name,tail===undefined?undefined:{tail}),
      sequence:()=>screenNavigation.pushSequence('detail',{items:['first','second'].map(tail=>({key:tail,params:{tail}})),selectedKey:'first'}),
      write:label=>save.mutateAsync({label}).then(value=>({value}),error=>({code:error.code})),
      writeThenPush:()=>{
        const result=save.mutateAsync({label:'not yet dispatched'}).then(value=>({value}),error=>({code:error.code}));
        functionNavigation.pushFunction('MISSING');
        return result;
      },
      refresh:()=>{void read.current();},
    };
    views.set(id,view);
    return ()=>{view.detached++;};
  },[]);
  return h('main',null,
    h('h1',null,`${role}: ${tail}`),
    h('input',{'data-initial-focus':true,'data-field':'initial','aria-label':'Initial field'}),
    h('input',{ref:node,'data-field':'draft','aria-label':'Draft',value:draft,onChange:event=>setDraft(event.target.value)}),
    h('output',{'data-draft':true},draft),
    h('output',{'data-write':true},save.status),
    role==='LINKS'&&h(LinkControls),
    role==='SOURCE'&&tail==='source local'&&h(OwnerValue,{read}),
  );
}
const screens=defineScreens({detail:defineScreen({params:z.strictObject({tail:z.string()}),View})});
mount(defineFunction({mnemonic:role,title:`Synthetic ${role}`,screens,prepare:({tail})=>{
  if(tail==='fail to prepare')throw new Error('Synthetic child prepare failure');
  return {tail};
},View}),tail);
