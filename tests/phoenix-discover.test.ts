import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import {createServer, type Socket} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {z} from 'zod';
import {startServer} from '../packages/backend/src/server.ts';
import {API_EPOCH} from '../packages/packs/src/runtime-contract.ts';

const exec=promisify(execFile);
const cliEntry=fileURLToPath(new URL('../packages/cli/src/main.ts',import.meta.url));
const line=(frame:unknown)=>JSON.stringify(frame)+'\n';

// REQ-BW-019: discover actual input schemas without dispatching a tool or granting access.
test('Phoenix discovery exposes metadata without registering a pack or requesting tool access', {skip:process.platform==='win32',timeout:30_000}, async(t)=>{
  const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'cc-px-'));
  const directory=path.join(root,'data'),socketPath=path.join(root,'b.sock');
  const resources=path.join(root,'resources'),runtime=path.join(resources,'toolchain','runtime');
  const key=randomBytes(32).toString('hex'),keyFile=path.join(directory,'mcp-broker.key');
  const configFile=path.join(directory,'mcp-broker.json');
  const config=line({version:1,socketPath,authorServers:['fixture']});
  // The broker fixture advertises its registered operation's actual input validator.
  const operation={name:'search_inventory',input:z.object({
    query:z.string().min(1), match:z.enum(['exact','prefix']), tags:z.array(z.string()).optional(),
  })};
  const tool={name:operation.name,schema_revision:'a'.repeat(64),input_schema:z.toJSONSchema(operation.input,{io:'input'})};
  const metadata={v:1,ok:true,source_revision:'b'.repeat(64),tools:[tool]};
  let brokerReply:string|undefined=line(metadata),connections=0;
  const frames:unknown[]=[],sockets=new Set<Socket>();
  const broker=createServer(socket=>{
    connections++;
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>sockets.delete(socket));
    let pending='',answered=false;
    socket.on('data',chunk=>{
      pending+=chunk;
      for(let end=pending.indexOf('\n');end!==-1;end=pending.indexOf('\n')){
        const raw=pending.slice(0,end);
        pending=pending.slice(end+1);
        try {
          const {token,...request}=JSON.parse(raw);
          // Record the credential match, not the token. This fixture has no tool-call path.
          frames.push({authenticated:token===key,request});
          if(answered||token!==key||request.v!==1||request.op!=='discover'||request.server!=='fixture'||Object.keys(request).length!==3){socket.destroy();return;}
        } catch { frames.push({malformed:true});socket.destroy();return; }
        answered=true;
        if(brokerReply!==undefined)socket.end(brokerReply);
      }
    });
    socket.on('end',()=>{if(pending)frames.push({unterminated:true});});
  });
  const stopBroker=async()=>{
    for(const socket of sockets)socket.destroy();
    if(broker.listening)await new Promise<void>((resolve,reject)=>broker.close(error=>error?reject(error):resolve()));
  };
  let service:Awaited<ReturnType<typeof startServer>>|undefined;
  t.after(async()=>{
    try { await service?.close(); }
    finally { try { await stopBroker(); } finally { await fs.rm(root,{recursive:true,force:true}); } }
  });

  // With no installed packs, the worker only needs these two files to start from source.
  await fs.mkdir(runtime,{recursive:true});
  await fs.writeFile(path.join(runtime,'runtime.json'),line({apiEpoch:API_EPOCH,fingerprint:'fixture',imports:{}}));
  await fs.writeFile(path.join(runtime,'loader.mjs'),'export {};\n');
  await fs.mkdir(directory,{mode:0o700});
  await fs.writeFile(configFile,config,{mode:0o600});
  await fs.writeFile(keyFile,key+'\n',{mode:0o600});
  broker.listen(socketPath);
  await once(broker,'listening');
  await fs.chmod(socketPath,0o600);
  const host=service=await startServer({directory,port:0,resources});

  const readReply=(raw:string)=>{
    assert.ok(!raw.includes(key)&&!raw.includes(host.connection.token),'reply must not expose either fixture key');
    return JSON.parse(raw);
  };
  const runCli=(...args:string[])=>exec(process.execPath,[cliEntry,...args,'--data-dir',directory],{timeout:10_000});
  const cli=async(...args:string[])=>readReply((await runCli(...args)).stdout);
  const assertError=(reply:{error?:{code:string;details?:{dispatch:string}}},code:string)=>{
    assert.equal(reply.error?.code,code);
    assert.equal(reply.error?.details?.dispatch,'not_sent');
  };
  const cliFails=(code:string,...args:string[])=>assert.rejects(runCli(...args),error=>{
    const failure=error as {code?:number;stdout:string;stderr:string};
    assert.equal(failure.code,1);
    assert.ok(failure.stdout==='','a failed CLI call must not emit a result');
    assertError(readReply(failure.stderr),code);
    return true;
  });
  const bearer={Authorization:`Bearer ${host.connection.token}`};
  const http=async(payload?:unknown,headers:Record<string,string>=bearer)=>{
    const response=await fetch(host.connection.url+'/management/mcp/discover',{
      method:payload===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...headers},
      body:payload===undefined?undefined:JSON.stringify(payload),signal:AbortSignal.timeout(10_000),
    });
    return {status:response.status,body:readReply(await response.text())};
  };
  const expectedFrame={authenticated:true,request:{v:1,op:'discover',server:'fixture'}};
  let discovers=0;
  const discoversOnce=async<T>(request:()=>Promise<T>)=>{
    const reply=await request();
    discovers++;
    assert.equal(connections,discovers);
    assert.deepEqual(frames.slice(discovers-1),[expectedFrame]);
    return reply;
  };

  assert.deepEqual(await cli('pack','list'),[]);
  const aliases={servers:['fixture']};
  assert.deepEqual(await cli('phoenix','discover'),aliases);
  assert.deepEqual(await http(),{status:200,body:{ok:true,result:aliases}});
  const rejectedHeaders:Record<string,string>[]=[{},{...bearer,Origin:'https://example.invalid'}];
  for(const headers of rejectedHeaders){
    const {status,body}=await http({server:'fixture'},headers);
    assert.equal(status,401);
    assert.equal(body.error.code,'unauthorized');
  }
  const invalid=await http({server:'fixture',tool:operation.name});
  assert.equal(invalid.status,400);
  assert.equal(invalid.body.error.code,'validation');
  await cliFails('mcp_discovery_denied','phoenix','discover','not-listed');
  assert.equal(connections,0);
  assert.deepEqual(frames,[]);

  const catalog=await discoversOnce(()=>cli('phoenix','discover','fixture'));
  assert.equal(catalog.sourceRevision,metadata.source_revision);
  assert.deepEqual(catalog.tools,[{
    tool:operation.name,schemaRevision:tool.schema_revision,inputSchema:tool.input_schema,
    argumentType:'{ "query": string; "match": "exact" | "prefix"; "tags"?: Array<string>; }',resultType:'unknown',
  }]);
  assert.deepEqual(await discoversOnce(()=>http({server:'fixture'})),{status:200,body:{ok:true,result:catalog}});

  brokerReply=line({...metadata,tools:[{...tool,input_schema:{type:'number',minimum:'decimal-placeholder'}}]})
    .replace('"decimal-placeholder"','-1.2300e-2');
  assert.deepEqual((await discoversOnce(()=>cli('phoenix','discover','fixture'))).tools[0].inputSchema,{type:'number',minimum:-0.0123});

  brokerReply=line({...metadata,tools:[]});
  assert.deepEqual(await discoversOnce(()=>cli('phoenix','discover','fixture')),{server:'fixture',sourceRevision:metadata.source_revision,tools:[]});
  await fs.chmod(socketPath,0o660);
  await cliFails('mcp_unavailable','phoenix','discover','fixture');
  assert.equal(connections,discovers,'refuse an unsafe socket without connecting');
  await fs.chmod(socketPath,0o600);

  const oversized=z.toJSONSchema(operation.input.describe('x'.repeat(256*1024)),{io:'input'});
  for(const [reply,code] of [
    ['{malformed\n','mcp_invalid_result'],
    [line({v:1,ok:false,code:'reauth_required',dispatch:'not_sent'}),'mcp_reauth_required'],
    [line({v:1,ok:false,code:'tool_rejected',dispatch:'not_sent'}),'mcp_tool_rejected'],
    ...['9223372036854775807','0.10000000000000001'].map(number=>[
      line({...metadata,tools:[{...tool,input_schema:{type:'number',enum:['decimal-placeholder']}}]})
        .replace('"decimal-placeholder"',number),'mcp_invalid_result',
    ]),
    [line({...metadata,tools:[tool,tool]}),'mcp_invalid_result'],
    [line({...metadata,tools:[{...tool,input_schema:{...tool.input_schema,description:key.toUpperCase()}}]}),'mcp_invalid_result'],
    [line({...metadata,tools:[{...tool,input_schema:oversized}]}),'mcp_too_large'],
    ['x'.repeat(256*1024),'mcp_too_large'],
  ]){
    brokerReply=reply;
    await discoversOnce(()=>cliFails(code,'phoenix','discover','fixture'));
  }

  brokerReply=undefined;
  await discoversOnce(()=>cliFails('mcp_timeout','phoenix','discover','fixture'));
  await stopBroker();
  assert.deepEqual(await cli('phoenix','discover'),aliases);
  await cliFails('mcp_unavailable','phoenix','discover','fixture');
  assert.deepEqual(await cli('pack','list'),[]);
  assert.equal(await fs.readFile(configFile,'utf8'),config);
  assert.ok((await fs.readFile(keyFile,'utf8'))===key+'\n','broker key file must not change');
  assert.deepEqual(frames,Array.from({length:discovers},()=>expectedFrame));
  assert.equal(connections,discovers);
  if(process.env.CC_PHOENIX_DISCOVERY_DEMO==='1')t.diagnostic(JSON.stringify(catalog,null,2));
});
