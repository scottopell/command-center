import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {access,cp,mkdir,mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const readJSON=async file=>JSON.parse(await readFile(file,'utf8'));
const digest=/^[a-f0-9]{64}$/;
const localHost='127.0.0.1';
const marker='<!-- COMMAND_CENTER_RUNTIME -->';
const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.map':'application/json','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'};

export async function until(test,label,ms=5000) {
  const deadline=Date.now()+ms;
  do {
    const value=await test();
    if(value)return value;
    await delay(20);
  }while(Date.now()<deadline);
  throw new Error(`Timed out: ${label}`);
}

function deadline(promise,label,ms=5000) {
  return Promise.race([promise,delay(ms,undefined,{ref:false}).then(()=>{throw new Error(`Timed out: ${label}`);})]);
}

function inside(root,file) {return file.startsWith(root+path.sep);}

async function servePack(ui,runtime,failures) {
  const runtimeRoot=await realpath(runtime.directory),uiRoot=await realpath(ui);
  const manifest=await readJSON(path.join(runtimeRoot,'runtime.json'));
  assert.equal(manifest.fingerprint,runtime.fingerprint);
  assert.equal(manifest.apiEpoch,runtime.apiEpoch);
  assert.match(runtime.fingerprint,digest);
  const runtimePrefix=`/__runtime/${runtime.fingerprint}/`;
  const imports=Object.fromEntries(Object.entries(manifest.imports).map(([id,relative])=>{
    assert.match(relative,/^browser\//);
    assert(!relative.split('/').includes('..'));
    return [id,runtimePrefix+relative];
  }));
  const server=createServer(async(req,res)=>{
    try {
      assert.equal(req.method,'GET');
      assert.equal(req.headers.host,`${localHost}:${server.address().port}`);
      const pathname=decodeURIComponent(new URL(req.url,'http://'+localHost).pathname);
      const runtimeRequest=pathname.startsWith(runtimePrefix+'browser/');
      const root=runtimeRequest?runtimeRoot:uiRoot;
      const relative=runtimeRequest?pathname.slice(runtimePrefix.length):pathname.slice(1)||'index.html';
      const file=await realpath(path.resolve(root,relative));
      assert(inside(root,file));
      if(runtimeRequest)assert(inside(path.join(root,'browser'),file));
      const ext=path.extname(file);
      let body=await readFile(file);
      if(!runtimeRequest&&ext==='.html') {
        // Native SDKRuntime.prepareHTML uses the commandcenter scheme. Keep its CSP shape and use this exact loopback origin instead.
        const nonce=randomUUID(),html=body.toString('utf8');
        assert(html.includes(marker));
        assert(html.includes('script-src commandcenter:;'));
        const bootstrap=`<script type="importmap" nonce="${nonce}">${JSON.stringify({imports})}</script><link rel="stylesheet" href="${runtimePrefix}browser/style.css">`;
        body=html.replace('script-src commandcenter:;',`script-src 'self' 'nonce-${nonce}';`).replaceAll('commandcenter:',"'self'").replace(marker,bootstrap);
      }
      res.writeHead(200,{'Content-Type':mime[ext]??'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      res.end(body);
    }catch(error) {
      failures.push(`Asset request failed: ${req.url}: ${error.message}`);
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,localHost,resolve);});
  return {origin:`http://${localHost}:${server.address().port}`,close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})};
}

// Serve built bytes and translate the native bridge. HOST never inspects the machine,
// and DRQS qualification never reaches the service RPC.
export async function withRenderer({dist,source,mnemonic,artifact,playwrightCore,chromium,hostSnapshot,drqsRead,stragRead},check) {
  assert.equal(typeof hostSnapshot==='function',mnemonic==='HOST','HOST requires a synthetic snapshot provider');
  assert.equal(typeof drqsRead==='function',mnemonic==='DRQS','DRQS requires synthetic reads');
  const [distDir,packSource,playwrightEntry,executablePath]=await Promise.all([
    realpath(dist),source&&realpath(source),realpath(path.join(playwrightCore,'index.mjs')),realpath(chromium),
  ]);
  const required=['backend.mjs','worker-runtime.mjs','toolchain/runtime/runtime.json',packSource?'toolchain/builder.mjs':'catalog.json'];
  for(const name of required)await access(path.join(distDir,name));
  const {chromium:browser}=await import(pathToFileURL(playwrightEntry).href);
  const profileRoot=await mkdtemp('/private/tmp/ccq-');
  const home=path.join(profileRoot,'home'),tmp=path.join(profileRoot,'tmp'),data=path.join(profileRoot,'data'),pack=path.join(profileRoot,'pack');
  const env={PATH:'/usr/bin:/bin',HOME:home,TMPDIR:tmp,XDG_CONFIG_HOME:home,XDG_CACHE_HOME:home,LANG:'en_US.UTF-8',TZ:'UTC',npm_config_offline:'true'};
  let backend,exited,assets,context,backendLog='';
  const failures=[],messages=[],requests=[],holds=new Set();
  try {
    await Promise.all([mkdir(home),mkdir(tmp),mkdir(data)]);
    backend=spawn(process.execPath,[path.join(distDir,'backend.mjs'),'--data-dir',data,'--port','0'],{cwd:profileRoot,env,stdio:['ignore','pipe','pipe']});
    for(const stream of [backend.stdout,backend.stderr])stream.on('data',chunk=>{backendLog=(backendLog+chunk).slice(-12000);});
    exited=new Promise(resolve=>{backend.once('exit',(code,signal)=>resolve({code,signal}));backend.once('error',error=>resolve({error}));});
    const connection=await Promise.race([
      until(()=>readJSON(path.join(data,'connection.json')).catch(error=>{if(error.code!=='ENOENT')throw error;}),'isolated backend listener',15000),
      exited.then(exit=>{throw new Error(`Isolated backend exited: ${JSON.stringify(exit)}`);}),
    ]);
    assert.match(connection.url,/^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/);
    assert.match(connection.token,digest);
    const request=async(route,input,ms=10000)=>{
      const response=await fetch(connection.url+route,{
        method:input===undefined?'GET':'POST',redirect:'error',signal:AbortSignal.timeout(ms),
        headers:{Authorization:`Bearer ${connection.token}`,'Content-Type':'application/json'},
        ...(input===undefined?{}:{body:JSON.stringify(input)}),
      });
      return response.json();
    };
    const manage=async(route,input,ms)=>{
      const reply=await request(route,input,ms);
      assert.equal(reply.ok,true,`${route}: ${reply.error?.message??'unknown service error'}`);
      return reply.result;
    };
    let build=distDir,builtArtifact;
    if(packSource) {
      await cp(packSource,pack,{recursive:true});
      const manifest=await readJSON(path.join(pack,'command-center.json'));
      // Any non-host dependency would run npm ci. Deliberately accept only no-package.json fixtures.
      await assert.rejects(access(path.join(pack,'package.json')),{code:'ENOENT'});
      const candidate=await manage('/management/packs',{action:'add',source:pack},200000);
      assert.equal(candidate.id,manifest.id);
      assert.equal(candidate.status,'ready');
      assert.match(candidate.candidate,digest);
      const active=await manage('/management/packs',{action:'apply',id:manifest.id,revision:candidate.candidate},30000);
      assert.equal(active.pack.active,candidate.candidate);
      build=await realpath(path.join(data,'packs/builds',candidate.candidate));
      builtArtifact=await readJSON(path.join(build,'artifact.json'));
      assert.equal(builtArtifact.id,manifest.id);
      assert.equal(builtArtifact.revision,candidate.candidate);
    }else{
      builtArtifact=(await readJSON(path.join(distDir,'catalog.json'))).system;
      assert.equal(builtArtifact?.id,'cc.system');
      assert.equal(builtArtifact.worker,'worker-runtime.mjs');
    }
    const catalog=await manage('/catalog');
    const command=catalog.commands.find(item=>item.mnemonic===mnemonic);
    assert.equal(command?.packId,builtArtifact.id);
    assert.equal(command.revision,builtArtifact.revision);
    assert(!command.unavailableReason);
    assert.equal(command.apiEpoch,catalog.runtime.apiEpoch);
    const workerUI=await realpath(command.webDirectory);
    assert(inside(build,workerUI));
    const uiArtifactRoot=artifact?await realpath(artifact):build;
    const uiArtifact=artifact?await readJSON(path.join(uiArtifactRoot,'artifact.json')):builtArtifact;
    const uiFunction=uiArtifact.functions.find(item=>item.mnemonic===mnemonic);
    assert.equal(uiArtifact.id,command.packId);
    assert.equal(uiArtifact.apiEpoch,command.apiEpoch);
    assert.equal(uiFunction?.id,command.id);
    assert.deepEqual(uiFunction.operations,command.operations);
    assert.match(uiArtifact.revision,digest);
    if(packSource) {
      assert.match(uiArtifact.checkedWith,digest);
      if(!artifact)assert.equal(uiArtifact.checkedWith,catalog.runtime.fingerprint);
    }
    const ui=await realpath(path.resolve(uiArtifactRoot,uiFunction.uiDirectory));
    assert(inside(uiArtifactRoot,ui));
    if(!artifact)assert.equal(ui,workerUI);
    assets=await servePack(ui,catalog.runtime,failures);
    const rpc=(operation,input)=>{
      assert(Object.hasOwn(command.operations,operation),`Undeclared ${mnemonic} operation: ${operation}`);
      if(mnemonic==='HOST') {
        assert.equal(operation,'snapshot');
        assert.deepEqual(input,{});
        return hostSnapshot();
      }
      if(mnemonic==='DRQS') {
        assert.equal(command.operations[operation],false,`DRQS test forbids mutating operation: ${operation}`);
        return drqsRead(operation,input);
      }
      if(mnemonic==='STRAG'&&stragRead) {
        assert.equal(command.operations[operation],false,`STRAG test forbids mutating operation: ${operation}`);
        return stragRead(operation,input);
      }
      return request('/rpc',{function:mnemonic,operation,input,apiEpoch:command.apiEpoch,revision:command.revision});
    };
    context=await browser.launchPersistentContext(path.join(profileRoot,'profile'),{
      executablePath,headless:true,env,viewport:{width:920,height:700},timezoneId:'UTC',serviceWorkers:'block',
      args:['--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',`--disk-cache-dir=${path.join(profileRoot,'cache')}`],
    });
    const browserVersion=await context.pages()[0].evaluate(()=>navigator.userAgent.match(/HeadlessChrome\/[\d.]+/)?.[0]);
    assert(browserVersion,'Expected an actual Chromium headless shell');
    context.setDefaultTimeout(5000);
    await context.route('**/*',route=>{
      if(new URL(route.request().url()).origin===assets.origin)return route.continue();
      failures.push(`Blocked browser request outside the asset origin: ${route.request().url()}`);
      return route.abort();
    });
    let sequence=0;
    async function launch(tail='',{screenRefresh=mnemonic==='DRQS'||mnemonic==='HOST'}={}) {
      const page=await context.newPage(),id=++sequence;
      let entryId='root',token='root',ready=false,disposed=false;
      const host=(method,...args)=>page.evaluate(({method,args})=>window.commandCenterHost[method](...args),{method,args});
      page.on('pageerror',error=>failures.push(`Invocation ${id}: ${error.message}`));
      page.on('console',message=>{if(message.type()==='error')failures.push(`Invocation ${id}: ${message.text()}`);});
      await page.exposeBinding('__qualificationBridge',async({frame},message)=>{
        if(disposed)return;
        messages.push({...message,invocation:id});
        try {
          assert.equal(frame,page.mainFrame());
          assert.equal(new URL(frame.url()).origin,assets.origin);
          if(message.kind==='viewReady') {
            assert.equal(message.entryId,entryId);
            assert.equal(message.transitionToken,token);
            assert.equal(message.renderOpportunity,'frame');
            assert.equal(message.visibility,'visible');
            assert.equal(ready,false);
            await host('handoff',[]);
            await host('activate');
            ready=true;
          }else if(message.kind==='entryRequest') {
            assert.equal(message.fromEntryId,entryId);
            assert(ready);
            ({entryId,transitionToken:token}=message);
            ready=false;
            await host('admitEntry',entryId);
          }else if(message.kind==='refreshState') {
            assert(screenRefresh&&mnemonic!=='DRQS'&&mnemonic!=='HOST','Only a capable host and opted-in function may exchange Refresh state');
          }else if(message.kind==='rpc') {
            assert.equal(message.function,mnemonic);
            if(command.operations[message.operation]===true)assert(ready&&message.entryId===entryId,'Mutation requires the active entry');
            const transfer={invocation:id,operation:message.operation,input:message.input,entryId:message.entryId};
            requests.push(transfer);
            const gate=[...holds].find(item=>item.match(transfer));
            if(gate)holds.delete(gate);
            transfer.reply=await rpc(message.operation,message.input);
            if(gate) {gate.notify(transfer);await gate.wait;}
            if(!disposed)await host('reply',message.id,transfer.reply);
          }else if(message.kind==='error')throw new Error(message.message);
        }catch(error){if(!disposed)failures.push(`Invocation ${id}, ${message.kind}: ${error.message}`);}
      });
      await page.addInitScript(()=>{
        window.webkit={messageHandlers:{commandCenter:{postMessage:message=>{void window.__qualificationBridge(message).catch(()=>{});}}}};
      });
      await page.goto(assets.origin+'/?'+new URLSearchParams({tail,...(screenRefresh?{screenRefresh:'1'}:{})}),{waitUntil:'load'});
      const waitReady=expected=>until(()=>{
        assert.deepEqual(failures,[]);
        return ready&&entryId===expected;
      },`invocation ${id} ready: ${expected}`);
      await waitReady('root');
      return {id,page,host,waitReady,dispose:async()=>{await host('dispose');disposed=true;}};
    }
    const hold=match=>{
      const received=Promise.withResolvers(),delivery=Promise.withResolvers();
      const item={match,notify:received.resolve,wait:delivery.promise};
      holds.add(item);
      return {received:()=>deadline(received.promise,'held worker reply'),release:()=>{holds.delete(item);delivery.resolve();}};
    };
    await check({launch,hold,rpc,messages,requests,data});
    assert.deepEqual(failures,[]);
    console.log(JSON.stringify({mnemonic,chromium:browserVersion,uiRevision:uiArtifact.revision,uiCheckedWith:uiArtifact.checkedWith,workerRevision:command.revision,runtime:catalog.runtime.fingerprint,browserRPCs:requests.length,workerFailures:requests.filter(request=>request.reply?.ok===false).length,viewReady:messages.filter(message=>message.kind==='viewReady').length}));
  }catch(error){
    if(failures.length)console.error(failures.join('\n'));
    if(backendLog)console.error(backendLog.trim());
    throw error;
  }finally{
    try{await context?.close();}finally{
      try{await assets?.close();}finally{
        if(backend&&exited){backend.kill('SIGTERM');try{await deadline(exited,'backend shutdown',35000);}catch{backend.kill('SIGKILL');await exited;}}
        await rm(profileRoot,{recursive:true,force:true});
      }
    }
  }
}
