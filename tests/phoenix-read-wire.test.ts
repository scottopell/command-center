import assert from 'node:assert/strict';
import {once} from 'node:events';
import {chmod,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {createServer,type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {loadDiscovery} from '../packages/backend/src/mcp-discovery.ts';
import {prepareReadBroker} from '../packages/backend/src/mcp-wire.ts';
import {AppError} from '../packages/sdk/src/contracts.ts';

const key='f123a456'.repeat(8);
const target={server:'fixture',tool:'list_items'};
const pin={...target,sourceRevision:'source-1',schemaRevision:'schema-1'};
const data={page:[{name:'本',rank:0.125}],next:null};
const line=(value:unknown)=>JSON.stringify(value)+'\n';
const success=(value:unknown=data)=>line({v:1,ok:true,data:value});
const catalog=(source=pin.sourceRevision,schema=pin.schemaRevision)=>line({v:1,ok:true,source_revision:source,
  tools:[{name:pin.tool,schema_revision:schema,input_schema:{type:'object'}}],
});
const discover={v:1,op:'discover',server:pin.server};
const call=(args:unknown={})=>({v:1,op:'call',...target,source_revision:pin.sourceRevision,schema_revision:pin.schemaRevision,arguments:args});
const unix={skip:process.platform==='win32',timeout:8000};

async function fixture(t:TestContext,respond:(socket:Socket,frame:Record<string,unknown>)=>void){
  const directory=await mkdtemp(join(await realpath(tmpdir()),'cc-pxwire-'));
  const socketPath=join(directory,'b.sock'),keyFile=join(directory,'mcp-broker.key'),configFile=join(directory,'mcp-broker.json');
  const trustedPack={id:'fixture.reader',source:join(directory,'source')};
  const config={version:1,socketPath,authorServers:[pin.server],privateConsumer:{trustedPack,tools:[pin]}};
  const requests:Record<string,unknown>[]=[],sockets=new Set<Socket>();
  const broker=createServer(socket=>{
    sockets.add(socket);socket.once('close',()=>sockets.delete(socket));socket.on('error',()=>socket.destroy());
    let frame='';socket.setEncoding('utf8');
    socket.on('data',part=>{
      frame+=part;
      if(!frame.includes('\n'))return;
      socket.removeAllListeners('data');
      assert.equal(frame.indexOf('\n'),frame.length-1);
      const {token,...request}=JSON.parse(frame);
      assert.ok(token===key);
      requests.push(request);respond(socket,request);
    });
  });
  t.after(async()=>{
    for(const socket of sockets)socket.destroy();
    try{if(broker.listening)await new Promise<void>(resolve=>broker.close(()=>resolve()));}
    finally{await rm(directory,{recursive:true,force:true});}
  });
  const writeConfig=(raw:string)=>writeFile(configFile,raw,{mode:0o600});
  await writeFile(keyFile,key+'\n',{mode:0o600});
  await writeConfig(line(config));
  broker.listen(socketPath);await once(broker,'listening');await chmod(socketPath,0o600);
  return {directory,trustedPack,config,writeConfig,requests,connection:{socketPath,key}};
}

function checkError(code:string,dispatch:'not_sent'|'sent'|'unknown'){
  return (error:unknown)=>{
    assert.ok(error instanceof AppError);
    assert.equal(error.code,code);
    assert.deepEqual(error.details,{dispatch});
    assert.ok(!`${error.stack}\n${JSON.stringify(error)}`.toLowerCase().includes(key));
    return true;
  };
}

test('private policies fail startup; public discovery keeps soft config failures and no read session',unix,async t=>{
  const f=await fixture(t,()=>assert.fail('Config loading must not contact the broker'));
  await assert.rejects(loadDiscovery(f.directory),checkError('mcp_private_mode_required','not_sent'));
  const {privateConsumer,...plain}=f.config;
  for(const raw of [
    line(plain),
    line({...f.config,authorServers:[pin.server,pin.server]}),
    line({...f.config,privateConsumer:{...privateConsumer,tools:[pin,{...pin,schemaRevision:'other'}]}}),
    line({...f.config,privateConsumer:{...privateConsumer,tools:[{...pin,tool:'*'}]}}),
    line({...f.config,privateConsumer:{...privateConsumer,trustedPack:{...f.trustedPack,source:'/tmp/../source'}}}),
    line({...f.config,privateConsumer:{...privateConsumer,tools:[{...pin,schemaRevision:key}]}}),
    line(f.config).replace('"tools":','"tools":[],"to\\u006fls":'),
  ]){
    await f.writeConfig(raw);
    await assert.rejects(loadDiscovery(f.directory,true),checkError('mcp_configuration','not_sent'));
  }
  await f.writeConfig(line({...f.config,privateConsumer:null}));
  await assert.rejects(loadDiscovery(f.directory),checkError('mcp_configuration','not_sent'));
  await f.writeConfig('{');
  assert.deepEqual((await loadDiscovery(f.directory)).aliases(),{servers:[],reason:'mcp_configuration'});
  await f.writeConfig(line({...plain,authorServers:[pin.server,pin.server]}));
  const normal=await loadDiscovery(f.directory);
  assert.deepEqual(normal.aliases(),{servers:[pin.server]});
  assert.equal(normal.openReadSession(f.trustedPack.id,{items:target},new AbortController().signal),undefined);
  assert.deepEqual(f.requests,[]);
});

test('public discovery never calls and preserves exact schema numbers and not-sent errors',unix,async t=>{
  const body=catalog().replace('"type":"object"','"type":"number","minimum":-1.2300e-2');
  const replies=[body,body.replace('-1.2300e-2','0.10000000000000001'),line({v:1,ok:false,code:'reauth_required',dispatch:'sent'})];
  const f=await fixture(t,socket=>{const reply=replies.shift();assert.ok(reply);socket.end(reply);});
  const {privateConsumer:_,...plain}=f.config;
  await f.writeConfig(line(plain));
  const service=await loadDiscovery(f.directory);
  assert.deepEqual(await service.discover(pin.server),{server:pin.server,sourceRevision:pin.sourceRevision,tools:[{
    tool:pin.tool,schemaRevision:pin.schemaRevision,inputSchema:{type:'number',minimum:-0.0123},argumentType:'number',resultType:'unknown',
  }]});
  await assert.rejects(service.discover(pin.server),checkError('mcp_invalid_result','not_sent'));
  await assert.rejects(service.discover(pin.server),checkError('mcp_reauth_required','not_sent'));
  assert.deepEqual(f.requests,[discover,discover,discover]);
});

test('duplicate metadata keys are rejected only in private mode',unix,async t=>{
  const duplicate=catalog().replace('"schema_revision":','"schema_revision":"other","schema_\\u0072evision":');
  const f=await fixture(t,socket=>socket.end(duplicate));
  const service=await loadDiscovery(f.directory,true);
  await assert.rejects(service.discover(pin.server),checkError('mcp_invalid_result','not_sent'));
  const read=service.openReadSession(f.trustedPack.id,{items:target},new AbortController().signal)!;
  await assert.rejects(read.read('items',{}),checkError('mcp_invalid_result','not_sent'));
  const {privateConsumer:_,...plain}=f.config;
  await f.writeConfig(line(plain));
  const publicService=await loadDiscovery(f.directory);
  assert.deepEqual(await publicService.discover(pin.server),{server:pin.server,sourceRevision:pin.sourceRevision,tools:[{
    tool:pin.tool,schemaRevision:pin.schemaRevision,inputSchema:{type:'object'},argumentType:'Record<string, unknown>',resultType:'unknown',
  }]});
  assert.deepEqual(f.requests,[discover,discover,discover]);
});

test('reads snapshot exact declarations, pin every page, and share one handler budget',unix,async t=>{
  const f=await fixture(t,(socket,frame)=>socket.write(frame.op==='discover'?catalog():success()));
  const service=await loadDiscovery(f.directory,true);
  const declarations={items:{...target},unapproved:{...target,tool:'other'}};
  const lifetime=new AbortController().signal;
  assert.deepEqual(service.trustedPack,f.trustedPack);
  assert.equal(service.openReadSession('other.pack',declarations,lifetime),undefined);
  const read=service.openReadSession(f.trustedPack.id,declarations,lifetime)!;
  declarations.items.tool='other';
  await assert.rejects(read.read('constructor',{}),checkError('phoenix_tool_not_declared','not_sent'));
  await assert.rejects(read.read('unapproved',{}),checkError('phoenix_tool_not_approved','not_sent'));
  await assert.rejects(read.read('items',{secret:key.toUpperCase()}),checkError('mcp_invalid_request','not_sent'));
  assert.deepEqual(f.requests,[]);
  let time=performance.now();
  t.mock.method(performance,'now',()=>time);
  assert.deepEqual(await read.read('items',{}),data);
  assert.deepEqual(await read.read('items',{cursor:'2'}),data);
  time+=4001;
  await assert.rejects(read.read('items',{}),checkError('mcp_timeout','not_sent'));
  assert.deepEqual(f.requests,[discover,call(),call({cursor:'2'})]);
  const next=service.openReadSession(f.trustedPack.id,{items:target},lifetime)!;
  assert.deepEqual(await next.read('items',{}),data);
  assert.deepEqual(f.requests.slice(3),[discover,call()]);
});

test('drift never calls, and cancellation or ambiguous dispatch cannot replay in the same handler',unix,async t=>{
  let discovered=catalog('other-source'),response:(socket:Socket)=>void=socket=>socket.end();
  const f=await fixture(t,(socket,frame)=>frame.op==='discover'?socket.end(discovered):response(socket));
  const service=await loadDiscovery(f.directory,true);
  const open=(controller=new AbortController())=>service.openReadSession(f.trustedPack.id,{items:target,again:target},controller.signal)!;
  const stale=open();
  await assert.rejects(stale.read('items',{}),checkError('mcp_source_changed','not_sent'));
  discovered=catalog();
  await assert.rejects(stale.read('again',{}),checkError('mcp_source_changed','not_sent'));
  assert.deepEqual(f.requests,[discover]);
  const lost=open();
  await assert.rejects(lost.read('items',{}),checkError('mcp_unavailable','unknown'));
  await assert.rejects(lost.read('again',{}),checkError('mcp_read_blocked','not_sent'));
  const rejected=open();
  response=socket=>socket.end(line({v:1,ok:false,code:'tool_rejected',dispatch:'sent'}));
  await assert.rejects(rejected.read('items',{}),checkError('mcp_tool_rejected','sent'));
  await assert.rejects(rejected.read('again',{}),checkError('mcp_read_blocked','not_sent'));
  const handler=new AbortController(),perRead=new AbortController();
  const cancelled=open(handler);
  await assert.rejects(cancelled.read('items',{},AbortSignal.abort(new Error(key))),checkError('mcp_cancelled','not_sent'));
  handler.signal.addEventListener('abort',event=>event.stopImmediatePropagation(),{once:true});
  const nextTurn=new Promise<void>(resolve=>{
    response=()=>{handler.abort(new Error(key));setImmediate(resolve);};
  });
  await assert.rejects(Promise.race([cancelled.read('items',{}),nextTurn]),checkError('mcp_cancelled','unknown'));
  const another=open();
  response=()=>perRead.abort(new Error(key));
  await assert.rejects(another.read('items',{},perRead.signal),checkError('mcp_cancelled','unknown'));
  await assert.rejects(another.read('items',{}),checkError('mcp_read_blocked','not_sent'));
  assert.deepEqual(f.requests,[discover,discover,call(),discover,call(),discover,call(),discover,call()]);
});

test('read framing bounds UTF-8 bytes and rejects unsafe objects and untrusted broker errors',unix,async t=>{
  const replyLimit=256*1024,requestLimit=64*1024;
  const fill=(n:number)=>'本'.repeat(Math.floor(n/3))+'x'.repeat(n%3);
  const value=fill(requestLimit-Buffer.byteLength(line({token:key,...call({value:''})})));
  const result=fill(replyLimit-Buffer.byteLength(success({result:''})));
  const escaped=key.toUpperCase().replaceAll('F','\\u0046');
  const cases:[string|Buffer,string,'not_sent'|'sent'|'unknown'][]=[
    ['','mcp_unavailable','unknown'],
    ['{"v":1','mcp_invalid_result','unknown'],
    [success()+success(),'mcp_invalid_result','unknown'],
    ['{"v":1,"ok":true,"data":{"value":9223372036854775807}}\n','mcp_invalid_result','unknown'],
    ['{"v":1,"ok":true,"data":{"a":0,"\\u0061":1}}\n','mcp_invalid_result','unknown'],
    ['{"v":1,"ok":true,"data":{"'+escaped+'":0}}\n','mcp_invalid_result','unknown'],
    [Buffer.from([0xff,0x0a]),'mcp_invalid_result','unknown'],
    [success([]),'mcp_invalid_result','unknown'],
    [line({v:1,ok:false,code:'invalid_result',dispatch:'sent'}),'mcp_invalid_result','sent'],
    [line({v:1,ok:false,code:'denied',dispatch:'not_sent'}),'mcp_denied','not_sent'],
    [line({v:1,ok:false,code:'denied',dispatch:'not_sent',error:key}),'mcp_invalid_result','unknown'],
    [' '.repeat(replyLimit),'mcp_too_large','unknown'],
    [success({result:result+'x'}),'mcp_too_large','unknown'],
  ];
  let index=-1;
  const f=await fixture(t,socket=>{
    if(index<0){index++;socket.write(success({result}));}
    else socket.end(cases[index++][0]);
  });
  const now=()=>performance.now()+3000;
  const signal=new AbortController().signal;
  assert.throws(()=>prepareReadBroker(f.connection,pin,{value:value+'x'}),checkError('mcp_too_large','not_sent'));
  assert.throws(()=>prepareReadBroker(f.connection,pin,{bad:NaN}),checkError('mcp_invalid_request','not_sent'));
  assert.throws(()=>prepareReadBroker(f.connection,pin,Object.defineProperty({},'toJSON',{value:()=>({secret:key})})),
    checkError('mcp_invalid_request','not_sent'));
  const send=prepareReadBroker(f.connection,pin,{value});
  await assert.rejects(send(performance.now()-1,signal),checkError('mcp_timeout','not_sent'));
  assert.deepEqual(f.requests,[]);
  assert.deepEqual(await send(now(),signal),{result});
  assert.deepEqual(f.requests[0],call({value}));
  for(const [,code,dispatch] of cases)await assert.rejects(prepareReadBroker(f.connection,pin,{})(now(),signal),checkError(code,dispatch));
  assert.equal(f.requests.length,cases.length+1);
});
