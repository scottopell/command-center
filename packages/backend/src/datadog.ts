import {execFile} from 'node:child_process';
import {z} from 'zod';
import {setTimeout as delay} from 'node:timers/promises';
import {AppError,type DatadogConnectionInfo,type DatadogMetricsResult,type DatadogSqlQuery,type DatadogSqlResult} from '../../sdk/src/contracts.ts';

export const pupBudgetMs=20_000;
const commandLimit=512*1024,responseLimit=2*1024*1024,queueLimit=16;
// Leave room for the host's IPC and RPC envelopes.
const resultLimit=responseLimit-1024;
const apiHosts=new Map([
  ['datadoghq.com','api.datadoghq.com'],['datadoghq.eu','api.datadoghq.eu'],['us3.datadoghq.com','api.us3.datadoghq.com'],
  ['us5.datadoghq.com','api.us5.datadoghq.com'],['ap1.datadoghq.com','api.ap1.datadoghq.com'],['ap2.datadoghq.com','api.ap2.datadoghq.com'],
  ['uk1.datadoghq.com','api.uk1.datadoghq.com'],['ddog-gov.com','api.ddog-gov.com'],
]);
const sessionSchema=z.object({org:z.string().nullable(),site:z.string(),org_uuid:z.string().nullable(),
  status:z.enum(['valid','expired','no token']),expires_at:z.string().nullable(),has_refresh:z.boolean(),scopes:z.array(z.string())});
const listSchema=z.object({status:z.literal('success'),data:z.array(sessionSchema)});
const unixSecond=z.number().int().nonnegative().max(253402300799);
// In Unicode mode this matches only unpaired surrogates, which URLSearchParams would replace.
const unpairedSurrogate=/\p{Surrogate}/u;
const querySchema=z.strictObject({query:z.string().min(1).max(32000).refine(query=>query.trim().length>0&&!unpairedSurrogate.test(query)),from:unixSecond,to:unixSecond}).refine(input=>input.to>input.from);
const sqlQuerySchema=z.strictObject({query:querySchema.shape.query,from:unixSecond,to:unixSecond,rowLimit:z.number().int().min(1).max(10000)}).refine(input=>input.to>input.from);
const aliasSchema=z.string().min(1).max(128).refine(alias=>!!alias.trim()&&alias!=='__default__'&&!alias.startsWith('-')&&!/[\x00-\x1f\x7f]/.test(alias)&&!unpairedSurrogate.test(alias));
export const pupConnectionsSchema=z.array(z.strictObject({alias:aliasSchema,site:z.string().refine(site=>apiHosts.has(site)),ddsql:z.literal(true).optional()})).max(64)
  .refine(pins=>new Set(pins.map(pin=>pin.alias)).size===pins.length);
type ApprovedConnection=z.output<typeof pupConnectionsSchema>[number];
const connectionDenied=()=>new AppError('datadog_connection','The named Pup connection is not approved for this host.');
const requestSchema=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('connections')}),
  z.strictObject({kind:z.literal('query'),alias:aliasSchema,input:querySchema}),
  z.strictObject({kind:z.literal('ddsql'),alias:aliasSchema,input:sqlQuerySchema}),
]);
const seriesSchema=z.object({metric:z.string().optional(),scope:z.string().optional(),tag_set:z.array(z.string()).optional(),
  expression:z.string().optional(),query_index:z.number().int().nonnegative().optional(),
  pointlist:z.array(z.tuple([z.number().int().nonnegative(),z.number().nullable()])),interval:z.number().nonnegative().nullable().optional(),length:z.number().int().nonnegative().optional(),
}).refine(series=>series.length===undefined||series.length===series.pointlist.length);
const resultSchema=z.object({status:z.literal('ok'),series:z.array(seriesSchema),truncated:z.literal(false).optional(),partial:z.literal(false).optional(),
  error:z.literal('').nullish(),errors:z.tuple([]).nullish(),
});

export type PupRequest=z.input<typeof requestSchema>;
export type PupRead=(request:unknown,signal:AbortSignal,deadline?:number)=>Promise<DatadogConnectionInfo[]|DatadogMetricsResult|DatadogSqlResult>;
type PupRunner=(args:string[],environment:NodeJS.ProcessEnv,signal:AbortSignal)=>Promise<string>;
interface Options {connections:readonly ApprovedConnection[];environment?:NodeJS.ProcessEnv;runPup?:PupRunner;fetch?:typeof globalThis.fetch;executable?:string}

export const pupCancelled=()=>new AppError('datadog_cancelled','The worker request ended; the Datadog read was cancelled.');
export const pupTimedOut=()=>new AppError('datadog_timeout','The Datadog read exceeded the worker request budget. No retry was attempted.');

function checkBudget(signal:AbortSignal,deadline:number){
  signal.throwIfAborted();
  // A queued continuation can run before the overdue timer gets its turn.
  if(performance.now()>=deadline)throw pupTimedOut();
}

// Do not inherit credentials, output formatting, site or organization overrides.
function commandEnvironment(source:NodeJS.ProcessEnv,alias?:string,site?:string){
  const environment:NodeJS.ProcessEnv={};
  for(const key of ['HOME','USER','LOGNAME','TMPDIR','LANG','LC_ALL','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME','DD_TOKEN_STORAGE','PUP_CONFIG_DIR']){
    if(source[key]!==undefined)environment[key]=source[key];
  }
  environment.PATH=[source.PATH??'/usr/bin:/bin:/usr/sbin:/sbin','/opt/homebrew/bin','/usr/local/bin'].join(':');
  if(alias!==undefined)environment.DD_ORG=alias;
  if(site!==undefined)environment.DD_SITE=site;
  else {
    // Pup may resolve/refresh a configured token before running auth list. It
    // doesn't use that token for listing, so skip resolution with a non-secret value.
    environment.DD_ACCESS_TOKEN='cc-session-list-only';
    environment.DD_SITE='datadoghq.com';
  }
  return environment;
}

const nativeRunner=(executable:string):PupRunner=>(args,env,signal)=>new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  const child=execFile(executable,args,{env,encoding:'utf8',maxBuffer:commandLimit,killSignal:'SIGKILL'},(error,stdout)=>{
    signal.removeEventListener('abort',cancel);
    if(signal.aborted)reject(signal.reason);else if(error)reject(error);else resolve(stdout);
  });
  // Keep the serialization slot until execFile reports completion, not merely until abort fires.
  const cancel=()=>{
    child.kill('SIGKILL');
    child.stdout?.destroy();child.stderr?.destroy();
  };
  signal.addEventListener('abort',cancel,{once:true});
  child.stdin?.end();
});

async function readResponse(response:Response,signal:AbortSignal){
  const tooLarge=()=>new AppError('datadog_response_too_large','Datadog returned more than 2 MiB. Narrow the query.');
  const declaredLength=response.headers.get('content-length');
  if(Number(declaredLength)>responseLimit){void response.body?.cancel().catch(()=>{});throw tooLarge();}
  if(!response.body)throw new AppError('datadog_response','Datadog returned an empty response.');
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  const cancel=()=>{void reader.cancel().catch(()=>{});};
  signal.addEventListener('abort',cancel,{once:true});
  try{
    signal.throwIfAborted();
    while(true){
      const {done,value}=await reader.read().catch(()=>{
        signal.throwIfAborted();
        throw new AppError('datadog_response','The Datadog response ended before it could be read in full.');
      });
      signal.throwIfAborted();
      if(done)break;
      size+=value.byteLength;if(size>responseLimit){cancel();throw tooLarge();}chunks.push(value);
    }
  }finally{signal.removeEventListener('abort',cancel);reader.releaseLock();}
  // For encoded bodies, fetch reports decoded bytes, not Content-Length bytes.
  const encoding=response.headers.get('content-encoding');
  if(declaredLength!==null&&(!encoding||encoding==='identity')&&size!==Number(declaredLength)){
    throw new AppError('datadog_response','The Datadog response length did not match its headers.');
  }
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)));}catch{throw new AppError('datadog_response','Datadog returned invalid JSON.');}
}

function httpError(status:number){
  if(status===206)return new AppError('datadog_response','Datadog returned partial content.');
  if(status===401)return new AppError('datadog_auth_required','The named Pup connection needs authentication. Check pup auth list and run pup auth login --org <alias>.');
  if(status===403)return new AppError('datadog_forbidden','The named Pup connection lacks permission for this query.');
  if(status===400||status===414)return new AppError('datadog_query','Datadog rejected the query. Check the expression length and time range.');
  if(status===429)return new AppError('datadog_rate_limited','Datadog rate-limited the requested connection. No retry was attempted.');
  return new AppError('datadog_unavailable',`Datadog returned HTTP ${status}. No retry was attempted.`);
}

const sqlFlags={warnings:z.array(z.string()).optional(),partial:z.boolean().optional(),truncated:z.boolean().optional()};
const sqlColumn=z.object({name:z.string().min(1),type:z.string().min(1),values:z.array(z.unknown())});
const sqlCursor=z.string().min(1).max(256*1024);
const sqlEnvelope=z.object({
  // JSON:API data and errors must not coexist, even with HTTP 200.
  errors:z.never().optional(),
  ...sqlFlags,
  data:z.object({id:z.string(),type:z.literal('ddsql_query_response'),...sqlFlags,attributes:z.discriminatedUnion('state',[
    z.strictObject({state:z.literal('running'),query_id:sqlCursor,...sqlFlags}),
    // The API's completed example also includes a cursor; only running responses use it.
    z.strictObject({state:z.literal('completed'),columns:z.array(sqlColumn).min(1),query_id:sqlCursor.optional(),...sqlFlags}),
  ])}),
  meta:z.object({elapsed:z.number().int().nonnegative(),request_id:z.string(),...sqlFlags}),
});
const badSqlResponse=()=>new AppError('datadog_response','Datadog returned an incomplete or unsupported DDSQL response.');
const partialSql=()=>new AppError('datadog_partial','DDSQL returned a warning, partial result, or reached the row cap. Narrow the query; no rows were returned.');
function sqlCell(cell:unknown){
  if(cell===null||typeof cell==='string'||typeof cell==='boolean')return cell;
  if(typeof cell==='number'&&Number.isFinite(cell)&&(!Number.isInteger(cell)||Number.isSafeInteger(cell)))return cell;
  throw badSqlResponse();
}

async function executeSql(request:(url:URL,init:RequestInit)=>Promise<unknown>,host:string,input:DatadogSqlQuery,
  connection:DatadogSqlResult['connection'],signal:AbortSignal,deadline:number):Promise<DatadogSqlResult>{
  // This is Datadog's tabular query dialect, not a connection to an arbitrary SQL server.
  const url=new URL(`https://${host}/api/v2/ddsql/query/tabular`);
  const post=(body:unknown)=>request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:body})});
  let body=await post({type:'ddsql_query_request',attributes:{query:input.query,
    time:{from_timestamp:input.from*1000,to_timestamp:input.to*1000},row_limit:input.rowLimit}});
  for(;;){
    checkBudget(signal,deadline);
    const parsed=sqlEnvelope.safeParse(body);
    if(!parsed.success)throw badSqlResponse();
    const {data,meta}=parsed.data,attributes=data.attributes;
    if([parsed.data,data,meta,attributes].some(x=>x.partial||x.truncated||x.warnings?.length))throw partialSql();
    if(attributes.state==='completed'){
      const columns=attributes.columns,count=columns[0].values.length;
      if(new Set(columns.map(c=>c.name)).size!==columns.length||columns.some(c=>c.values.length!==count))throw badSqlResponse();
      if(count>=input.rowLimit)throw partialSql();
      return {connection,query:input.query,from:input.from,to:input.to,columns:columns.map(({name,type})=>({name,type})),
        rows:Array.from({length:count},(_,i)=>columns.map(c=>sqlCell(c.values[i])))};
    }
    // Keep the same lane and bearer while polling; never send SQL again.
    await delay(Math.min(1000,Math.max(1,Math.ceil(deadline-performance.now()))),undefined,{signal});
    checkBudget(signal,deadline);
    url.pathname='/api/v2/ddsql/query/tabular/fetch';
    body=await post({type:'ddsql_query_fetch_request',attributes:{query_id:attributes.query_id}});
  }
}

// REQ-DD-001..007: one bounded service-owned queue, no persisted tokens or results.
export function createPupReader({connections,environment=process.env,executable='pup',runPup=nativeRunner(executable),fetch:fetcher=globalThis.fetch}:Options):PupRead{
  const approved=new Map(connections.map(({alias,site,ddsql})=>[alias,{site,ddsql}]));
  const waiting=new Set<()=>void>();let busy=false;
  async function run(args:string[],signal:AbortSignal,deadline:number,alias?:string,site?:string){
    checkBudget(signal,deadline);
    try{
      const output=await runPup(args,commandEnvironment(environment,alias,site),signal);
      checkBudget(signal,deadline);
      if(Buffer.byteLength(output)>commandLimit)throw new Error('Oversized command output');
      return output;
    }catch(error){
      checkBudget(signal,deadline);
      if((error as NodeJS.ErrnoException)?.code==='ENOENT')throw new AppError('datadog_unavailable','Pup is not available to the worker service.');
      throw new AppError('datadog_auth_required','Pup could not access the session. Check pup auth list and authenticate the named session if needed.');
    }
  }
  async function list(signal:AbortSignal,deadline:number):Promise<DatadogConnectionInfo[]>{
    const output=await run(['auth','list','--output','json'],signal,deadline);let parsed:z.infer<typeof listSchema>;
    try{parsed=listSchema.parse(JSON.parse(output));}catch{throw new AppError('datadog_connection','Pup returned an unsupported session list.');}
    return parsed.data.filter(session=>aliasSchema.safeParse(session.org).success).map(session=>({alias:session.org!,site:session.site,orgUuid:session.org_uuid,status:session.status==='no token'?'no_token':session.status,expiresAt:session.expires_at,hasRefresh:session.has_refresh,scopes:session.scopes}));
  }
  async function execute(request:z.output<typeof requestSchema>,signal:AbortSignal,deadline:number){
    const sessions=await list(signal,deadline);
    if(request.kind==='connections'){
      const counts=new Map<string,number>();
      for(const {alias} of sessions)counts.set(alias,(counts.get(alias)??0)+1);
      return sessions.filter(({alias,site})=>approved.get(alias)?.site===site&&counts.get(alias)===1);
    }
    const {alias,input}=request;
    const matches=sessions.filter(connection=>connection.alias===alias);
    if(matches.length!==1)throw new AppError('datadog_connection','Expected exactly one Pup session for the requested alias.');
    const {site,orgUuid}=matches[0],host=apiHosts.get(site);
    if(!host||approved.get(alias)?.site!==site)throw connectionDenied();
    const token=(await run(['auth','token','--org',alias],signal,deadline,alias,site)).trim();
    if(token.length>16384||!/^[A-Za-z0-9._~+\/-]+=*$/.test(token))throw new AppError('datadog_auth_required','Pup did not return a usable token for the named connection.');
    const connection={alias,site,orgUuid};
    const fetchResponse=async(url:URL,init:RequestInit)=>{
      checkBudget(signal,deadline);
      const response=await fetcher(url,{...init,headers:{...init.headers,Authorization:`Bearer ${token}`,Accept:'application/json'},redirect:'error',signal});
      if(signal.aborted||performance.now()>=deadline||response.status!==200||response.headers.has('content-range')){
        void response.body?.cancel().catch(()=>{});
        checkBudget(signal,deadline);
        if(response.status!==200)throw httpError(response.status);
        throw new AppError('datadog_response','Datadog returned partial content.');
      }
      return readResponse(response,signal);
    };
    const finish=<T extends DatadogSqlResult|DatadogMetricsResult>(result:T):T=>{
      const encoded=JSON.stringify(result);
      if(Buffer.byteLength(encoded)>resultLimit)throw new AppError('datadog_response_too_large','The result does not fit within the 2 MiB response limit. Narrow the query.');
      if(encoded.includes(token))throw new AppError('datadog_response','Datadog returned an unsupported response.');
      checkBudget(signal,deadline);
      return result;
    };
    try{
      if(request.kind==='ddsql')return finish(await executeSql(fetchResponse,host,request.input,connection,signal,deadline));
      const url=new URL(`https://${host}/api/v1/query`);
      url.search=new URLSearchParams({query:input.query,from:String(input.from),to:String(input.to)}).toString();
      const body=await fetchResponse(url,{method:'GET'});
      if(body?.status==='error')throw new AppError('datadog_query','Datadog rejected the query.');
      const parsed=resultSchema.safeParse(body);
      if(!parsed.success)throw new AppError('datadog_response','Datadog returned an incomplete or unsupported metrics response.');
      return finish<DatadogMetricsResult>({connection,...input,series:parsed.data.series.map(series=>({
        metric:series.metric??'',scope:series.scope??'',tags:series.tag_set??[],points:series.pointlist,interval:series.interval??null,
        ...(series.expression!==undefined&&{expression:series.expression}),...(series.query_index!==undefined&&{queryIndex:series.query_index}),
      }))});
    }catch(error){
      checkBudget(signal,deadline);
      if(error instanceof AppError)throw error;
      throw new AppError('datadog_unavailable','The Datadog request failed. No retry was attempted.');
    }
  }
  return async(raw,signal,deadline=Infinity)=>{
    checkBudget(signal,deadline);
    const parsed=requestSchema.safeParse(raw);
    if(!parsed.success)throw new AppError('validation','Specify one named connection, an unmodified query and an increasing range in Unix seconds. DDSQL also requires a row cap from 1 to 10000.');
    const request=parsed.data,pin=request.kind==='connections'?undefined:approved.get(request.alias);
    if(!approved.size||(request.kind!=='connections'&&!pin)||(request.kind==='ddsql'&&!pin?.ddsql))throw connectionDenied();
    if(waiting.size>=queueLimit)throw new AppError('datadog_busy','The Datadog queue is full. No read was started.');
    return new Promise((resolve,reject)=>{
      const cancel=()=>{waiting.delete(start);reject(signal.reason);};
      const start=()=>{
        waiting.delete(start);signal.removeEventListener('abort',cancel);busy=true;
        void execute(parsed.data,signal,deadline).then(resolve,reject).finally(()=>{
          busy=false;waiting.values().next().value?.();
        });
      };
      if(busy){waiting.add(start);signal.addEventListener('abort',cancel,{once:true});}else start();
    });
  };
}
