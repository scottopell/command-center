import {addAbortListener} from 'node:events';
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {argumentType,type JsonObject} from './mcp-types.ts';
import {AppError} from '../../sdk/src/contracts.ts';
import {pupConnectionsSchema} from './datadog.ts';
import {brokerCancelled,brokerTimedOut,discoverBroker,discoveryError,prepareReadBroker,safePayload,uniqueJsonMembers} from './mcp-wire.ts';

const uid=process.geteuid?.();
const server=z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const discoveryRequest=z.strictObject({server});
const budgetMs=4000;
const revision=z.string().min(1).max(512);
const toolName=z.string().min(1).refine(name=>!/^\p{White_Space}|\p{White_Space}$|[\p{Cc}*]/u.test(name));
const pinnedTool=z.strictObject({server,tool:toolName,sourceRevision:revision,schemaRevision:revision});
const trustedPackSchema=z.strictObject({
  id:z.string().regex(/^[a-z][a-z0-9.-]{0,95}$/),source:z.string().min(2).max(4096).refine(canonicalPath),
});
const config=z.strictObject({version:z.literal(1),socketPath:z.string().min(2).max(107),authorServers:z.array(server).max(64).default([]),
  privateConsumer:z.strictObject({trustedPack:trustedPackSchema,tools:z.array(pinnedTool).max(256),pupConnections:pupConnectionsSchema.optional()}).optional(),
});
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

function canonicalPath(value:string) {
  return path.isAbsolute(value)&&path.normalize(value)===value&&!value.endsWith('/')&&!value.includes('\0');
}

function canonicalSocketName(socketPath:string) {
  return canonicalPath(socketPath)&&Buffer.byteLength(socketPath)<=(process.platform==='darwin'?103:107);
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
async function checkSocketBefore(socketPath:string,deadline:number,signal?:AbortSignal,call=false) {
  const remaining=deadline-performance.now();
  if(signal?.aborted)throw brokerCancelled(call);
  if(remaining<=0)throw brokerTimedOut(call);
  let timer:ReturnType<typeof setTimeout>|undefined,abort:Disposable|undefined;
  try {
    await Promise.race([checkSocket(socketPath),new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(brokerTimedOut(call)),Math.ceil(remaining));
      if(signal)abort=addAbortListener(signal,()=>{if(signal.aborted)reject(brokerCancelled(call));});
    })]);
  } finally {clearTimeout(timer);abort?.[Symbol.dispose]();}
}

type Target={server:string;tool:string};
const toolKey=({server,tool}:Target)=>JSON.stringify([server,tool]);
export type DiscoveryService={
  aliases():{servers:string[];reason?:string};
  discover(server:string,signal?:AbortSignal):Promise<unknown>;
  trustedPack?:{id:string;source:string};
  pupConnections?:z.output<typeof pupConnectionsSchema>;
  openReadSession(packId:string,declarations:Readonly<Record<string,Target>>,handlerSignal:AbortSignal):
    {read(alias:string,args:unknown,signal?:AbortSignal):Promise<unknown>}|undefined;
};
const unavailable=(error:typeof disabled):DiscoveryService=>({
  aliases:()=>({servers:[],reason:error().code}),
  discover:async()=>{throw error();},openReadSession:()=>undefined,
});

export async function loadDiscovery(directory:string,privateTools=false):Promise<DiscoveryService>{
  let expectsPrivate=privateTools;
  try{
    const raw=await readPrivate(path.join(directory,'mcp-broker.json'),64*1024).catch(error=>{
      if(error.code==='ENOENT')return undefined;
      throw error;
    });
    if(raw===undefined){if(privateTools)throw disabled();return unavailable(disabled);}
    const json:unknown=JSON.parse(raw);
    expectsPrivate||=json!==null&&typeof json==='object'&&Object.hasOwn(json,'privateConsumer');
    const {socketPath,authorServers,privateConsumer}=config.parse(json);
    if(privateConsumer&&!privateTools)throw discoveryError('mcp_private_mode_required','Start the dedicated private host with --private-tools.');
    if(privateTools&&(!privateConsumer||!uniqueJsonMembers(raw)||new Set(authorServers).size!==authorServers.length))throw badConfig();
    if(!canonicalSocketName(socketPath))throw badConfig();
    const keyFile=await readPrivate(path.join(directory,'mcp-broker.key'),65);
    if(!/^[a-f0-9]{64}\n?$/.test(keyFile))throw badConfig();
    const key=keyFile.slice(0,64);
    const connection={socketPath,key};
    const exposed=new Set(authorServers.filter(name=>safePayload(name,key)));
    // The operator reviews tools as read-only. Metadata can invalidate a pin, never update it.
    const approved=new Map<string,z.infer<typeof pinnedTool>>();
    const trustedPack=privateConsumer&&Object.freeze(privateConsumer.trustedPack);
    if(privateConsumer&&!safePayload(privateConsumer,key))throw badConfig();
    for(const pin of privateConsumer?.tools??[]){
      const index=toolKey(pin);
      if(approved.has(index))throw badConfig();
      approved.set(index,pin);
    }
    const metadata=async(name:string,deadline:number,signal?:AbortSignal)=>{
      await checkSocketBefore(socketPath,deadline,signal);
      const reply=catalog.safeParse(await discoverBroker(connection,name,deadline,privateTools,signal));
      if(!reply.success)throw discoveryError('mcp_invalid_result','The Phoenix broker returned invalid tool metadata.');
      if(new Set(reply.data.tools.map(tool=>tool.name)).size!==reply.data.tools.length){
        throw discoveryError('mcp_invalid_result','The Phoenix broker returned ambiguous tool names.');
      }
      return reply.data;
    };
    return {
      trustedPack,
      pupConnections:privateConsumer?.pupConnections,
      aliases:()=>({servers:[...exposed]}),
      async discover(name,signal){
        if(!exposed.has(name))throw discoveryError('mcp_discovery_denied','This server is not exposed for author discovery.');
        const {source_revision:sourceRevision,tools}=await metadata(name,performance.now()+budgetMs,signal);
        return {server:name,sourceRevision,tools:tools.map(({name:tool,schema_revision:schemaRevision,input_schema:inputSchema})=>{
          const entry={tool,schemaRevision,inputSchema,argumentType:argumentType(inputSchema),resultType:'unknown'};
          if(!trustedPack)return entry;
          const pin=approved.get(toolKey({server:name,tool}));
          if(!pin)return {...entry,availability:'unavailable',reason:'not_approved'};
          if(pin.sourceRevision!==sourceRevision||pin.schemaRevision!==schemaRevision)return {...entry,availability:'unavailable',reason:'approval_stale'};
          return {...entry,availability:'approved'};
        })};
      },
      // Caller supplies the active pack ID and its immutable, host-owned declarations.
      openReadSession(packId,declarations,handlerSignal){
        if(!trustedPack||packId!==trustedPack.id)return undefined;
        const reads=new Map(Object.entries(declarations).map(([alias,target])=>[alias,approved.get(toolKey(target))]));
        // Aliases for the same approved tool share its preflight and failure state.
        const verified=new Set<Target>(),active=new Set<Target>();
        const failed=new Map<Target,{code:string;message:string}|null>();
        let deadline:number|undefined;
        return {async read(alias,args,signal){
          const cancellation=signal?AbortSignal.any([handlerSignal,signal]):handlerSignal;
          if(cancellation.aborted)throw brokerCancelled(true);
          if(!reads.has(alias))throw discoveryError('phoenix_tool_not_declared','This function has not declared the requested Phoenix tool alias.');
          const pin=reads.get(alias);
          if(!pin)throw discoveryError('phoenix_tool_not_approved','This tool is not approved for the private CommandCenter consumer.');
          const refusal=failed.get(pin);
          if(refusal!==undefined)throw discoveryError(refusal?.code??'mcp_read_blocked',
            refusal?.message??'This handler cannot read this Phoenix tool again after an earlier failure.');
          if(active.has(pin))throw discoveryError('mcp_in_progress','A Phoenix read is already in progress for this tool.');
          if(deadline!==undefined&&performance.now()>=deadline)throw brokerTimedOut(true);
          const call=prepareReadBroker(connection,pin,args);
          deadline??=performance.now()+budgetMs;
          active.add(pin);
          try {
            if(!verified.has(pin)){
              const live=await metadata(pin.server,deadline,cancellation);
              if(live.source_revision!==pin.sourceRevision)throw discoveryError('mcp_source_changed','The approved MCP source changed. Review it in Phoenix.');
              if(live.tools.find(tool=>tool.name===pin.tool)?.schema_revision!==pin.schemaRevision){
                throw discoveryError('mcp_stale_capability','The approved MCP tool or schema changed. Review it in Phoenix.');
              }
              verified.add(pin);
            }
            await checkSocketBefore(socketPath,deadline,cancellation,true);
            return await call(deadline,cancellation);
          } catch(error){
            // Keep the reason for a stale pin, but never carry a call's dispatch status to a later read.
            const drift=!verified.has(pin)&&error instanceof AppError&&(error.code==='mcp_source_changed'||error.code==='mcp_stale_capability');
            failed.set(pin,drift?{code:error.code,message:error.message}:null);
            throw error;
          } finally{active.delete(pin);}
        }};
      },
    };
  }catch(error){
    if(expectsPrivate)throw error instanceof AppError?error:badConfig();
    return unavailable(badConfig);
  }
}
