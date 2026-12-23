import {Socket} from 'node:net';
import {AppError} from '../../sdk/src/contracts.ts';

const maxReplyBytes=256*1024;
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

export const discoveryError=(code:string,message:string)=>new AppError(code,message,{dispatch:'not_sent'});
export const discoveryTimedOut=()=>discoveryError('mcp_timeout','The Phoenix broker discovery request timed out.');
export const discoveryCancelled=()=>discoveryError('mcp_cancelled','The Phoenix broker discovery request was cancelled.');
const invalidReply=()=>discoveryError('mcp_invalid_result','The Phoenix broker returned an invalid discovery reply.');
const record=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value);

// Check decoded names and values, including nested schema text, before returning it to a caller.
export function safePayload(value:unknown,key:string,depth=0):boolean {
  if(depth>64)return false;
  if(typeof value==='string')return !value.toLowerCase().includes(key);
  if(typeof value==='number')return Number.isFinite(value);
  if(Array.isArray(value))return value.every(item=>safePayload(item,key,depth+1));
  if(record(value))return Object.entries(value).every(([name,item])=>!name.toLowerCase().includes(key)&&safePayload(item,key,depth+1));
  return value===null||typeof value==='boolean';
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

function decodeReply(bytes:Buffer,key:string){
  const reply:unknown=JSON.parse(utf8.decode(bytes),(_field,value:unknown,context?:{source?:string})=>{
    if(typeof value==='number'){
      // A schema revision describes the broker's input, not a rounded approximation.
      const raw=context?.source;
      if(!raw||!Number.isFinite(value)||decimal(raw)!==decimal(String(value)))throw invalidReply();
    }
    return value;
  });
  if(!record(reply)||reply.v!==1||Object.keys(reply).length!==4)throw invalidReply();
  if(reply.ok===false){
    const {code,dispatch}=reply;
    if(typeof code!=='string'||!Object.hasOwn(brokerErrors,code)||
      (dispatch!=='not_sent'&&dispatch!=='sent'&&dispatch!=='unknown'))throw invalidReply();
    // Discovery never sends a tool invocation. Don't expose upstream diagnostics.
    throw discoveryError(code==='deadline_exceeded'?'mcp_timeout':`mcp_${code}`,brokerErrors[code as keyof typeof brokerErrors]);
  }
  if(reply.ok!==true||typeof reply.source_revision!=='string'||!Array.isArray(reply.tools)||!safePayload(reply,key))throw invalidReply();
  return reply;
}

// Port of the v1 Unix socket exchange, restricted to its one metadata operation.
// Caller validates the private socket and key and the bounded server alias.
export async function discoverBroker({socketPath,key}:{socketPath:string;key:string},server:string,deadline:number,signal?:AbortSignal){
  const interrupted=()=>signal?.aborted?discoveryCancelled():performance.now()>=deadline?discoveryTimedOut():undefined;
  const beforeConnecting=interrupted();
  if(beforeConnecting)throw beforeConnecting;
  const request=JSON.stringify({v:1,token:key,op:'discover',server})+'\n';
  return new Promise<ReturnType<typeof decodeReply>>((resolve,reject)=>{
    const socket=new Socket();
    const frame=Buffer.allocUnsafe(maxReplyBytes);
    let length=0,finished=false,timer:ReturnType<typeof setTimeout>|undefined;
    const finish=(complete:()=>void)=>{
      if(finished)return;
      finished=true;clearTimeout(timer);signal?.removeEventListener('abort',stop);socket.destroy();complete();
    };
    const fail=(error:AppError)=>finish(()=>reject(error));
    const stop=()=>{
      if(finished)return true;
      const error=interrupted();if(!error)return false;
      fail(error);return true;
    };
    const scheduleDeadline=()=>{if(!stop())timer=setTimeout(scheduleDeadline,Math.ceil(deadline-performance.now()));};
    const lost=()=>{
      if(!stop())fail(length?invalidReply():discoveryError('mcp_unavailable','The Phoenix broker connection closed before replying.'));
    };
    socket.on('error',lost);socket.once('end',lost);socket.once('close',lost);
    socket.once('connect',()=>{if(!stop())try{socket.write(request);}catch{lost();}});
    socket.on('data',(chunk:Buffer)=>{
      if(stop())return;
      const lf=chunk.indexOf(10);
      // The delimiter counts towards the limit, even if it has not arrived yet.
      if(length+(lf===-1?chunk.length+1:lf+1)>maxReplyBytes){
        fail(discoveryError('mcp_too_large','The Phoenix broker reply exceeds the 256 KiB limit.'));return;
      }
      if(lf!==-1&&lf!==chunk.length-1){fail(invalidReply());return;}
      chunk.copy(frame,length);length+=chunk.length;
      if(lf===-1)return;
      try{
        const reply=decodeReply(frame.subarray(0,length-1),key);
        if(!stop())finish(()=>resolve(reply));
      }catch(error){if(!stop())fail(error instanceof AppError?error:invalidReply());}
    });
    signal?.addEventListener('abort',stop,{once:true});
    scheduleDeadline();
    if(!finished)try{socket.connect(socketPath);}catch{lost();}
  });
}
