import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {argumentType,type JsonObject} from './mcp-types.ts';
import {discoverBroker,discoveryCancelled,discoveryError,discoveryTimedOut,safePayload} from './mcp-wire.ts';

const uid=process.geteuid?.();
const server=z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const discoveryRequest=z.strictObject({server});
const config=z.strictObject({version:z.literal(1),socketPath:z.string().min(2).max(107),authorServers:z.array(server).max(64).default([])});
const revision=z.string().min(1).max(512);
const toolName=z.string().min(1).refine(name=>!/^\p{White_Space}|\p{White_Space}$|[\p{Cc}*]/u.test(name));
const catalog=z.object({source_revision:revision,tools:z.array(z.object({
  name:toolName,schema_revision:revision,input_schema:z.custom<JsonObject>(value=>value!==null&&typeof value==='object'&&!Array.isArray(value)),
}))});
const disabled=()=>discoveryError('mcp_unconfigured','Configure metadata discovery in the service data directory, then restart CommandCenter.');
const badConfig=()=>discoveryError('mcp_configuration','Check the metadata discovery configuration and its private key file, then restart CommandCenter.');
const badSocket=()=>discoveryError('mcp_unavailable','Check that Phoenix is running and that its broker socket and directory are private.');

async function readPrivate(file:string,max:number) {
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await handle.stat();
    if(!stat.isFile()||stat.uid!==uid||stat.nlink!==1||(stat.mode&0o7777)!==0o600||stat.size>max)throw badConfig();
    const bytes=Buffer.allocUnsafe(max+1);
    let length=0;
    while(length<bytes.length){
      const {bytesRead}=await handle.read(bytes,length,bytes.length-length,null);
      if(!bytesRead)break;
      length+=bytesRead;
    }
    if(length>max)throw badConfig();
    return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length));
  } finally {await handle.close();}
}

function canonicalSocketName(socketPath:string) {
  const max=process.platform==='darwin'?103:107;
  return path.isAbsolute(socketPath)&&path.normalize(socketPath)===socketPath&&
    !socketPath.endsWith('/')&&!socketPath.includes('\0')&&Buffer.byteLength(socketPath)<=max;
}

// Check each time, before sending the key; a broker may stop or move after service startup.
async function checkSocket(socketPath:string) {
  try {
    if(await realpath(socketPath)!==socketPath)throw badSocket();
    const stat=await lstat(socketPath);
    if(!stat.isSocket()||stat.uid!==uid||stat.nlink!==1||(stat.mode&0o7777)!==0o600)throw badSocket();
    let directory=path.dirname(socketPath);
    const parent=await lstat(directory);
    if(!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o7777)!==0o700)throw badSocket();
    while(path.dirname(directory)!==directory){
      directory=path.dirname(directory);
      const ancestor=await lstat(directory);
      if(!ancestor.isDirectory()||!(ancestor.uid===uid||ancestor.uid===0)||
        ((ancestor.mode&0o022)!==0&&!(ancestor.uid===0&&(ancestor.mode&0o1000)!==0)))throw badSocket();
    }
  } catch {throw badSocket();}
}

// Filesystem probes are asynchronous. Stop waiting at the deadline or abort, and never
// connect after a late probe completes. The broker exchange uses the same deadline.
async function checkSocketBefore(socketPath:string,deadline:number,signal?:AbortSignal) {
  const remaining=deadline-performance.now();
  if(signal?.aborted)throw discoveryCancelled();
  if(remaining<=0)throw discoveryTimedOut();
  let timer:ReturnType<typeof setTimeout>|undefined,abort:(()=>void)|undefined;
  try {
    await Promise.race([checkSocket(socketPath),new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(discoveryTimedOut()),Math.ceil(remaining));
      abort=()=>reject(discoveryCancelled());
      signal?.addEventListener('abort',abort,{once:true});
    })]);
  } finally {clearTimeout(timer);if(abort)signal?.removeEventListener('abort',abort);}
}

type DiscoveryService={
  aliases():{servers:string[];reason?:string};
  discover(server:string,signal?:AbortSignal):Promise<unknown>;
};
const unavailable=(error:typeof disabled):DiscoveryService=>({
  aliases:()=>({servers:[],reason:error().code}),
  discover:async()=>{throw error();},
});

export async function loadDiscovery(directory:string):Promise<DiscoveryService>{
  try{
    const raw=await readPrivate(path.join(directory,'mcp-broker.json'),64*1024).catch(error=>{
      if(error.code==='ENOENT')return undefined;
      throw error;
    });
    if(raw===undefined)return unavailable(disabled);
    const {socketPath,authorServers}=config.parse(JSON.parse(raw));
    if(!canonicalSocketName(socketPath))throw badConfig();
    const keyFile=await readPrivate(path.join(directory,'mcp-broker.key'),65);
    if(!/^[a-f0-9]{64}\n?$/.test(keyFile))throw badConfig();
    const key=keyFile.slice(0,64);
    const exposed=new Set(authorServers.filter(name=>safePayload(name,key)));
    return {
      aliases:()=>({servers:[...exposed]}),
      async discover(name,signal){
        if(!exposed.has(name))throw discoveryError('mcp_discovery_denied','This server is not exposed for author discovery.');
        const deadline=performance.now()+4000;
        await checkSocketBefore(socketPath,deadline,signal);
        const reply=catalog.safeParse(await discoverBroker({socketPath,key},name,deadline,signal));
        if(!reply.success)throw discoveryError('mcp_invalid_result','The Phoenix broker returned invalid tool metadata.');
        const {source_revision:sourceRevision,tools}=reply.data;
        if(new Set(tools.map(tool=>tool.name)).size!==tools.length){
          throw discoveryError('mcp_invalid_result','The Phoenix broker returned ambiguous tool names.');
        }
        return {server:name,sourceRevision,tools:tools.map(({name:tool,schema_revision:schemaRevision,input_schema:inputSchema})=>
          ({tool,schemaRevision,inputSchema,argumentType:argumentType(inputSchema),resultType:'unknown'}))};
      },
    };
  }catch{return unavailable(badConfig);}
}
