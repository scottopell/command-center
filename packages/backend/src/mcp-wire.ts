import {addAbortListener} from 'node:events';
import {Socket} from 'node:net';
import {AppError} from '../../sdk/src/contracts.ts';

const maxReplyBytes=256*1024;
const maxRequestBytes=64*1024;
type Dispatch='not_sent'|'sent'|'unknown';
type Connection={socketPath:string;key:string};
type PinnedRead={server:string;tool:string;sourceRevision:string;schemaRevision:string};
const phase=(call:boolean)=>call?'read':'discovery';
const failure=(code:string,message:string,dispatch:Dispatch)=>new AppError(code,message,{dispatch});
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const brokerErrors={
  approval_required:'Review the existing authorization in Phoenix.',
  source_changed:'The configured MCP source changed. Review it in Phoenix.',
  stale_capability:'The MCP tool or schema changed. Review it in Phoenix.',
  reauth_required:'Check the existing authorization in Phoenix.',
  upstream_forbidden:'The MCP server refused metadata access.',
  denied:'The Phoenix broker does not expose this server to the configured client.',
  unauthenticated:'The Phoenix broker did not accept the configured key.',
  invalid_request:'The Phoenix broker rejected the discovery request.',
  unsupported_version:'This Phoenix broker does not support protocol version 1.',
  busy:'The Phoenix broker is busy.',
  unavailable:'The Phoenix broker or MCP server is unavailable.',
  tool_rejected:'The MCP server rejected a metadata request.',
  invalid_result:'The MCP server did not return valid metadata.',
  too_large:'The Phoenix broker reply exceeds its size limit.',
  deadline_exceeded:'The Phoenix broker discovery request timed out.',
} as const;

export const discoveryError=(code:string,message:string)=>failure(code,message,'not_sent');
export const brokerTimedOut=(call=false,dispatch:Dispatch='not_sent')=>failure('mcp_timeout',`The Phoenix broker ${phase(call)} request timed out.`,dispatch);
export const brokerCancelled=(call=false,dispatch:Dispatch='not_sent')=>failure('mcp_cancelled',`The Phoenix broker ${phase(call)} request was cancelled.`,dispatch);
const record=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);

// Check decoded names and values, including nested schema text, before returning it to a caller.
export function safePayload(value:unknown,key:string,depth=0):boolean {
  if(depth>64)return false;
  if(typeof value==='string')return !value.toLowerCase().includes(key);
  if(typeof value==='number')return Number.isFinite(value);
  if(Array.isArray(value)){
    for(const item of value)if(!safePayload(item,key,depth+1))return false;
    return true;
  }
  if(record(value)){
    const proto=Object.getPrototypeOf(value);
    return (proto===Object.prototype||proto===null)&&
      Object.entries(value).every(([name,item])=>!name.toLowerCase().includes(key)&&safePayload(item,key,depth+1));
  }
  return value===null||typeof value==='boolean';
}

// Run after JSON.parse. Count actual object members, including escaped spellings of the same key.
export function uniqueJsonMembers(text:string) {
  const objects:Set<string>[]=[];
  let start=-1,quoted='';
  for(const {0:token,index} of text.matchAll(/\\.|["{}:]/gsu)){
    if(token==='"'){
      if(start===-1)start=index;
      else{quoted=text.slice(start,index+1);start=-1;}
    }else if(start!==-1)continue;
    else if(token==='{')objects.push(new Set());
    else if(token==='}')objects.pop();
    else if(token===':'){
      const members=objects.at(-1)!,key=JSON.parse(quoted) as string;
      if(members.has(key))return false;
      members.add(key);
    }
  }
  return true;
}

// Compare decimal values, not spelling: 1.0 and 1e0 can round-trip as 1.
function decimal(text:string){
  const [mantissa,exponent='0']=text.toLowerCase().split('e');
  const negative=mantissa.startsWith('-');
  const [whole,fraction='']=(negative?mantissa.slice(1):mantissa).split('.');
  const digits=(whole+fraction).replace(/^0+/,'');
  if(!digits)return '0';
  const power=Number(exponent);
  // A finite nonzero number in the bounded frame cannot need a larger exponent.
  if(!Number.isSafeInteger(power)||Math.abs(power)>maxReplyBytes)return undefined;
  let end=digits.length;
  while(digits[end-1]==='0')end--;
  return `${negative?'-':''}${digits.slice(0,end)}e${power-fraction.length+digits.length-end}`;
}

function decodeReply(bytes:Buffer,key:string,call:boolean,requireUniqueMembers:boolean,invalidReply:()=>AppError){
  const text=utf8.decode(bytes);
  const reply:unknown=JSON.parse(text,(_field,value:unknown,context?:{source?:string})=>{
    if(typeof value==='number'){
      // Neither a pinned input schema nor a read result may be silently rounded.
      const raw=context?.source;
      if(!raw||!Number.isFinite(value)||decimal(raw)!==decimal(String(value)))throw invalidReply();
    }
    return value;
  });
  if(!record(reply)||reply.v!==1||(requireUniqueMembers&&!uniqueJsonMembers(text)))throw invalidReply();
  const count=Object.keys(reply).length;
  if(reply.ok===false){
    const {code,dispatch:reported}=reply;
    if(count!==4||typeof code!=='string'||!Object.hasOwn(brokerErrors,code)||
      (reported!=='not_sent'&&reported!=='sent'&&reported!=='unknown'))throw invalidReply();
    const outcome=call?reported:'not_sent';
    if(call&&code==='deadline_exceeded')throw brokerTimedOut(true,outcome);
    const messages:Partial<Record<keyof typeof brokerErrors,string>>={
      upstream_forbidden:'The MCP server refused the read request.',
      denied:'The Phoenix broker does not permit this server or tool.',
      invalid_request:'The Phoenix broker rejected the read request.',
      tool_rejected:'The MCP tool rejected the read request.',
      invalid_result:'The MCP tool did not return a valid result.',
    };
    const known=code as keyof typeof brokerErrors;
    throw failure(code==='deadline_exceeded'?'mcp_timeout':`mcp_${code}`,(call?messages[known]:undefined)??brokerErrors[known],outcome);
  }
  const valid=call?count===3&&record(reply.data):count===4&&typeof reply.source_revision==='string'&&Array.isArray(reply.tools);
  if(reply.ok!==true||!valid||!safePayload(reply,key))throw invalidReply();
  return call?reply.data:reply;
}

export function discoverBroker(connection:Connection,server:string,deadline:number,privateTools:boolean,signal?:AbortSignal){
  const request=JSON.stringify({v:1,token:connection.key,op:'discover',server})+'\n';
  return exchange(connection,request,false,deadline,signal,privateTools);
}

// Encode before discovery so invalid arguments never start a broker request.
export function prepareReadBroker(connection:Connection,{server,tool,sourceRevision,schemaRevision}:PinnedRead,args:unknown){
  const {key}=connection;
  const payload={op:'call',server,tool,source_revision:sourceRevision,schema_revision:schemaRevision,arguments:args};
  const invalidArgs=()=>discoveryError('mcp_invalid_request','MCP arguments must be a safe JSON object.');
  let request:string;
  try {
    if(!record(args)||!safePayload(payload,key))throw invalidArgs();
    request=JSON.stringify({v:1,token:key,...payload})+'\n';
  } catch {throw invalidArgs();}
  if(Buffer.byteLength(request)>maxRequestBytes)throw discoveryError('mcp_too_large','The MCP request exceeds the 64 KiB broker limit.');
  // Recheck the actual frame in case an argument defines custom serialization.
  const {token:_,...wire}=JSON.parse(request);
  if(!record(wire.arguments)||!safePayload(wire,key))throw invalidArgs();
  return (deadline:number,signal:AbortSignal)=>exchange(connection,request,true,deadline,signal);
}

// Caller validates the private socket and key. The v1 client closes after one LF-terminated reply.
async function exchange({socketPath,key}:Connection,request:string,call:boolean,deadline:number,signal?:AbortSignal,requireUniqueMembers=call):Promise<unknown>{
  let dispatch:Dispatch='not_sent';
  const invalidReply=()=>failure('mcp_invalid_result',`The Phoenix broker returned an invalid ${phase(call)} reply.`,dispatch);
  const interrupted=()=>signal?.aborted?brokerCancelled(call,dispatch):performance.now()>=deadline?brokerTimedOut(call,dispatch):undefined;
  const beforeConnecting=interrupted();
  if(beforeConnecting)throw beforeConnecting;
  return new Promise((resolve,reject)=>{
    const socket=new Socket();
    const frame=Buffer.allocUnsafe(maxReplyBytes);
    let length=0,finished=false,timer:ReturnType<typeof setTimeout>|undefined,abort:Disposable|undefined;
    const finish=(complete:()=>void)=>{
      if(finished)return;
      finished=true;clearTimeout(timer);abort?.[Symbol.dispose]();socket.destroy();complete();
    };
    const fail=(error:AppError)=>finish(()=>reject(error));
    const stop=()=>{
      if(finished)return true;
      const error=interrupted();if(!error)return false;
      fail(error);return true;
    };
    const scheduleDeadline=()=>{if(!stop())timer=setTimeout(scheduleDeadline,Math.ceil(deadline-performance.now()));};
    const lost=()=>{
      if(!stop())fail(length?invalidReply():failure('mcp_unavailable','The Phoenix broker connection closed before replying.',dispatch));
    };
    socket.on('error',lost);socket.once('end',lost);socket.once('close',lost);
    socket.once('connect',()=>{
      if(stop())return;
      // A local write does not prove whether the tool was sent upstream.
      if(call)dispatch='unknown';
      try{socket.write(request);}catch{lost();}
    });
    socket.on('data',(chunk:Buffer)=>{
      if(stop())return;
      const lf=chunk.indexOf(10);
      // The delimiter counts towards the limit, even if it has not arrived yet.
      if(length+(lf===-1?chunk.length+1:lf+1)>maxReplyBytes){
        fail(failure('mcp_too_large','The Phoenix broker reply exceeds the 256 KiB limit.',dispatch));return;
      }
      if(lf!==-1&&lf!==chunk.length-1){fail(invalidReply());return;}
      chunk.copy(frame,length);length+=chunk.length;
      if(lf===-1)return;
      try{
        const reply=decodeReply(frame.subarray(0,length-1),key,call,requireUniqueMembers,invalidReply);
        if(!stop())finish(()=>resolve(reply));
      }catch(error){if(!stop())fail(error instanceof AppError?error:invalidReply());}
    });
    if(signal)abort=addAbortListener(signal,stop);
    scheduleDeadline();
    if(!finished)try{socket.connect(socketPath);}catch{lost();}
  });
}
