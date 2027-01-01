import {useEffect,useRef,useState} from 'react';
import {z} from 'zod';
import {FunctionHeader,defineFunction,defineScreen,defineScreens,useNavigation} from '../../packages/sdk/src/framework.tsx';
import {useReadingControls} from '../../packages/sdk/src/reading-controls.ts';
import {ReadingSurface} from '../shared/reading-surface.tsx';
function blockFor(delay:number){const until=performance.now()+delay;while(performance.now()<until){ /* Deliberate conformance-only main-thread blocking. */ }}
// REQ-NV-009: scalar metadata on the entry's own node verifies Activity Effect lifecycles.
function useEffectProbe(enabled:boolean){const node=useRef<HTMLDivElement>(null),counts=useRef({setup:0,cleanup:0});useEffect(()=>{if(!enabled)return;const target=node.current;if(!target)return;counts.current.setup++;target.setAttribute('data-slow-effect','setup');target.setAttribute('data-slow-setups',String(counts.current.setup));return()=>{counts.current.cleanup++;target.setAttribute('data-slow-effect','cleanup');target.setAttribute('data-slow-cleanups',String(counts.current.cleanup));};},[enabled]);return node;}
function SlowChild({delay,depth,fail}:{delay:number;depth:number;fail:boolean}){
  useState(()=>{blockFor(delay);if(fail)throw new Error('SLOW deliberate child failure');return true;});
  const navigation=useNavigation(screens),[sent,setSent]=useState(''),probe=useEffectProbe(true);
  return <div className="function" ref={probe} data-slow-probe="child"><FunctionHeader context={`Child ${depth} · ${delay} ms`}/><main><form className="editor" onSubmit={e=>{e.preventDefault();const form=new FormData(e.currentTarget);setSent(JSON.stringify({title:form.get('title'),body:form.get('body')}));}}><label>Title<input name="title" data-initial-focus/></label><label>Body<textarea name="body" rows={8}/></label><button>Submit child form</button>{sent&&<output>{sent}</output>}</form><p><button data-slow-push onClick={()=>navigation.push('child',{delay:500,fail:false,depth:depth+1})}>Open delayed child</button> <button data-slow-fail onClick={()=>navigation.push('child',{delay:500,fail:true,depth:depth+1})}>Open failing child</button> <button data-slow-child-replace onClick={()=>navigation.replace('child',{delay:0,fail:false,depth})}>Replace child</button></p><p className="muted">Use the framework Back control or Command-[ to reveal the retained parent. Four total entries are permitted.</p></main></div>;
}
const screens=defineScreens({child:defineScreen({params:z.strictObject({delay:z.number().int().min(0).max(60000),fail:z.boolean(),depth:z.number().int().positive()}),View:SlowChild})});
// Explicit copy is independent of both the draft and WebKit's page selection.
const portalCopyText='echo exact fixture Ω\n日本語 🧪\n';
function SlowPortals(){
  const {copyText}=useReadingControls();
  const [copyStatus,setCopyStatus]=useState('');
  return <div className="function"><FunctionHeader context="Content portals"/><main>
    <label>Draft<textarea data-initial-focus name="draft" rows={2}/></label>
    <p><button type="button" onClick={event=>{
      setCopyStatus('');
      void copyText(portalCopyText,event.nativeEvent).then(()=>setCopyStatus('Copied.'),error=>setCopyStatus(error instanceof Error?error.message:'Copy failed.'));
    }}>Copy</button> <span role="status" data-reading-copy-status>{copyStatus}</span></p>
    <ReadingSurface>
      <p>Visible reading fixture.</p>
      <details><summary>Collapsed fixture</summary><p>A <strong>cross inline</strong> phrase and Ω are inside this disclosure.</p></details>
    </ReadingSurface>
  </main></div>;
}
function SlowView({delay,mode}:{delay:number;mode:string}){
  useState(()=>{blockFor(delay);if(mode==='FAIL')throw new Error('SLOW deliberate initialization failure');return true;});
  const [sent,setSent]=useState(''),navigation=useNavigation(screens),probe=useEffectProbe(mode==='NAV');
  if(mode==='RENDERFAIL')throw new Error('SLOW deliberate render failure');
  if(mode==='PORTALS')return <SlowPortals/>;
  if(mode==='READONLY')return <div className="function" data-initial-focus tabIndex={0}><FunctionHeader context="Read-only conformance"/><main><p data-copy-fixture tabIndex={0}>Bazinator conformance text</p></main></div>;
  return <div className="function" ref={probe} data-slow-probe={mode==='NAV'?'root':undefined}><FunctionHeader context={`${delay} ms delay`}/><main>
    <p className="muted">Type Title → Tab → Body during loading. Return and actions are refused until ready.</p>
    <form autoCorrect="off" autoCapitalize="off" spellCheck={false} className="editor" onSubmit={e=>{e.preventDefault();const data=new FormData(e.currentTarget);setSent(JSON.stringify({title:data.get('title'),body:data.get('body')}));}}>
      <label>Title<input name="title" data-initial-focus={mode!=='NOFOCUS'?true:undefined} disabled={mode==='DISABLED'} style={mode==='HIDDEN'?{display:'none'}:undefined}/></label><label>Body<textarea name="body" rows={8} data-initial-focus={mode==='TWOFOCUS'?true:undefined}/></label><button>Submit conformance form</button>{sent&&<output className="literal">{sent}</output>}
    </form>{mode==='NAV'&&<><p><button data-slow-push onClick={()=>navigation.push('child',{delay:500,fail:false,depth:1})}>Open delayed child</button> <button data-slow-fail onClick={()=>navigation.push('child',{delay:500,fail:true,depth:1})}>Open failing child</button> <button data-slow-replace onClick={()=>navigation.replace('child',{delay:0,fail:false,depth:1})}>Replace with child</button></p><p><button data-slow-sequence onClick={()=>navigation.pushSequence('child',{items:[1,2,3].map(depth=>({key:String(depth),params:{delay:500,fail:false,depth}})),selectedKey:'1'})}>Browse sibling fixture</button> <button data-slow-sequence-fail onClick={()=>navigation.pushSequence('child',{items:[{key:'good',params:{delay:0,fail:false,depth:1}},{key:'missing',params:{delay:100,fail:true,depth:2}}],selectedKey:'good'})}>Browse failing sibling fixture</button></p><p data-copy-fixture tabIndex={0}>Bazinator selection fixture Ω</p><h2>Stable row / scroll conformance</h2>{Array.from({length:20},(_,index)=><p key={index} data-nav-item={'slow-row-'+index}><button data-slow-row={index} onClick={()=>navigation.push('child',{delay:500,fail:false,depth:1})}>Open row {index+1}</button> <span className="muted">Stable item slow-row-{index}</span></p>)}</>}<p className="muted">Tails: SLOW [milliseconds] [NAV | READONLY | PORTALS | FAIL | RENDERFAIL | NOFOCUS | TWOFOCUS | HIDDEN | DISABLED]</p>
  </main></div>;
}
// REQ-FF-009, REQ-NV-009, REQ-NV-010, REQ-NV-011, REQ-NV-012, REQ-SH-016: abortable resolution, retained fields and ceiling/failure routes.
export const slow=defineFunction({mnemonic:'SLOW',title:'Delayed lifecycle conformance',screens,prepare({tail}){const parts=tail.trim().split(/\s+/).filter(Boolean);const delay=parts[0]&&/^\d+$/.test(parts[0])?Number(parts.shift()):3000;const mode=(parts.shift()||'').toUpperCase();if(delay>60000||parts.length||!['','NAV','READONLY','PORTALS','FAIL','RENDERFAIL','NOFOCUS','TWOFOCUS','HIDDEN','DISABLED'].includes(mode))throw new Error('Use SLOW [0..60000 milliseconds] [NAV | READONLY | PORTALS | FAIL | RENDERFAIL | NOFOCUS | TWOFOCUS | HIDDEN | DISABLED]');return {delay,mode};},View:SlowView});
