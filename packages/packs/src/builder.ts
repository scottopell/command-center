import {inspectFunction} from './source-check.ts';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {run} from './process.ts';
import {privateArtifact} from './private-artifact.ts';
import {build} from 'esbuild';
import ts from 'typescript';
import {parsePackManifest,type PackArtifact} from './manifest.ts';
import {epochError,functionHTML} from './runtime-contract.ts';
import {runtimeImports,providedPackages} from './runtime-build.ts';

const ignored=new Set(['.git','node_modules','.work','.tools','.generated','build','dist','.DS_Store']);
const reserved=['@command-center/sdk','react','react-dom','scheduler','zod','@tanstack/react-query','@tanstack/query-core','@types/react','@types/react-dom','@types/node','csstype','undici-types'];

// REQ-PK-002: snapshot inputs once; generated artifacts never refer to the source checkout.
export async function snapshot(source:string,destination:string){
  const hash=createHash('sha256');let bytes=0,files=0;
  async function walk(relative:string){
    const entries=(await fs.readdir(path.join(source,relative),{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name));
    for(const entry of entries){
      if(ignored.has(entry.name)||entry.name==='.env'||entry.name.startsWith('.env.'))continue;
      const next=path.join(relative,entry.name),from=path.join(source,next),to=path.join(destination,next);
      if(entry.isSymbolicLink())throw new Error(`Pack source contains a symlink: ${next}. Include real files inside the pack.`);
      if(entry.isDirectory()){await fs.mkdir(to,{recursive:true});await walk(next);}
      else if(entry.isFile()){
        const contents=await fs.readFile(from);bytes+=contents.length;files++;
        if(bytes>64*1024*1024||files>4096)throw new Error('Pack source exceeds 64 MiB or 4096 files');
        await fs.mkdir(path.dirname(to),{recursive:true});await fs.writeFile(to,contents);hash.update(next).update('\0').update(contents).update('\0');
      }
    }
  }
  await fs.mkdir(destination,{recursive:true});await walk('');return hash.digest('hex');
}
async function installDependencies(root:string,toolchain:string){
  let pkg:any={};try{pkg=JSON.parse(await fs.readFile(path.join(root,'package.json'),'utf8'));}catch(e:any){if(e.code!=='ENOENT')throw e;}
  if(['preinstall','install','postinstall','prepare','prebuild','build','postbuild'].some(key=>pkg.scripts?.[key]))throw new Error('Pack build/install hooks are not supported; CommandCenter owns compilation');
  const dependencies={...pkg.dependencies,...pkg.devDependencies};
  for(const [name,version]of Object.entries(dependencies)){
    // Platform dependencies are supplied by the host; API epoch controls compatibility.
    if(!providedPackages.includes(name)&&!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(String(version)))throw new Error(`Dependency ${name} must have an exact registry version`);
  }
  if(Object.keys(dependencies).some(name=>!providedPackages.includes(name))){
    const lock=JSON.parse(await fs.readFile(path.join(root,'package-lock.json'),'utf8'));
    for(const [name,item]of Object.entries(lock.packages??{}) as [string,any][]){if(!name)continue;if(item.link||!String(item.resolved).startsWith('https://registry.npmjs.org/')||!String(item.integrity).startsWith('sha512-'))throw new Error('Use a registry lockfile with integrity hashes, without local or Git dependencies');}
    await run(process.execPath,[path.join(toolchain,'node_modules/npm/bin/npm-cli.js'),'ci','--ignore-scripts','--no-audit','--no-fund'],{cwd:root,timeout:120000});
  }
  for(const name of reserved){
    const target=path.join(root,'node_modules',name);await fs.mkdir(path.dirname(target),{recursive:true});await fs.rm(target,{recursive:true,force:true});
    await fs.symlink(path.join(toolchain,'node_modules',name),target,'dir');
  }
}
function checkSource(file:string,source:string){
  const ast=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true,file.endsWith('x')?ts.ScriptKind.TSX:ts.ScriptKind.TS);const errors:string[]=[];
  function visit(node:ts.Node){
    if(ts.isImportDeclaration(node)&&ts.isStringLiteral(node.moduleSpecifier)&&/^(?:https?:|node:)/.test(node.moduleSpecifier.text)&&file.endsWith('x'))errors.push('Frontend modules cannot import network or Node modules');
    if(ts.isImportDeclaration(node)&&ts.isStringLiteral(node.moduleSpecifier)&&node.moduleSpecifier.text.startsWith('@command-center/')&&!node.moduleSpecifier.text.startsWith('@command-center/sdk'))errors.push('Import the standalone @command-center/sdk, not host source packages');
    if(ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.ImportKeyword&&(!node.arguments[0]||!ts.isStringLiteral(node.arguments[0])))errors.push('Computed dynamic imports are not supported in installed packs');
    if(ts.isPropertyAssignment(node)&&node.name.getText(ast)==='resolve')errors.push('Use synchronous prepare and query hooks instead of a pre-mount resolver');
    if((ts.isMethodDeclaration(node)||ts.isPropertyAssignment(node))&&node.name.getText(ast)==='prepare'){
      const fn=ts.isMethodDeclaration(node)?node:node.initializer;if(ts.canHaveModifiers(fn)&&ts.getModifiers(fn)?.some(x=>x.kind===ts.SyntaxKind.AsyncKeyword))errors.push('Command preparation must be synchronous');
    }
    ts.forEachChild(node,visit);
  }
  for(const statement of ast.statements){if(ts.isExpressionStatement(statement))errors.push('Top-level effects are not supported');if(ts.isVariableStatement(statement)&&!(statement.declarationList.flags&ts.NodeFlags.Const))errors.push('Module-level mutable state is not supported');}
  visit(ast);if(file.endsWith('.tsx'))errors.push(...inspectFunction(source,file));if(errors.length)throw new Error(`${file}: ${[...new Set(errors)].join('; ')}`);
}

export async function buildPack(source:string,builds:string,toolchain:string,tests=false,trustedPackId?:string):Promise<PackArtifact & {integrity?:string}>{
  builds=path.resolve(builds);toolchain=path.resolve(toolchain);
  const canonicalSource=await fs.realpath(path.resolve(source));
  const privateBuild=trustedPackId!==undefined;
  if(privateBuild&&canonicalSource!==source)throw new Error('Private pack source no longer matches the trusted folder');
  // Snapshot and compile outside the host data directory; only publish the checked artifact.
  const temporary=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'cc-pack-'));const root=path.join(temporary,'source'),out=path.join(temporary,'artifact');
  try{
    const digest=await snapshot(canonicalSource,root),manifest=parsePackManifest(JSON.parse(await fs.readFile(path.join(root,'command-center.json'),'utf8')));
    if(privateBuild){
      if(await fs.realpath(source)!==canonicalSource)throw new Error('Private pack source no longer matches the trusted folder');
      if(manifest.id!==trustedPackId)throw new Error('Private pack snapshot does not have the trusted ID');
    }else if(manifest.functions.some(f=>f.mcpReads!==undefined))throw new Error('Pack declares mcpReads, which require a private tools host');
    const runtime=JSON.parse(await fs.readFile(path.join(toolchain,'runtime/runtime.json'),'utf8'));
    if(epochError(runtime.apiEpoch))throw new Error('Host compiler/runtime epoch mismatch. Reinstall CommandCenter.');
    const toolchainId=await fs.readFile(path.join(toolchain,'identity'),'utf8'),hash=createHash('sha256').update(digest).update(toolchainId);
    // A normal build of identical inputs is not a private artifact.
    if(privateBuild)hash.update('\0private-pack\0').update(canonicalSource);
    const revision=hash.digest('hex');
    const final=path.join(builds,revision);
    await installDependencies(root,toolchain);await fs.mkdir(out,{recursive:true});
    const assetsDeclaration=path.join(root,'.cc-assets.d.ts');await fs.writeFile(assetsDeclaration,"declare module '*.css' {}\ndeclare module '*.svg' {const url:string;export default url;}\ndeclare module '*.png' {const url:string;export default url;}\n");
    const entries=manifest.functions.flatMap(f=>[f.ui,...(f.worker?[f.worker]:[])]).map(file=>path.join(root,file));
    entries.push(assetsDeclaration);
    const config:ts.CompilerOptions={target:ts.ScriptTarget.ES2023,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,jsx:ts.JsxEmit.ReactJSX,strict:true,noEmit:true,allowImportingTsExtensions:true,resolveJsonModule:true,esModuleInterop:true,skipLibCheck:true,types:['node','react','react-dom'],typeRoots:[path.join(root,'node_modules/@types')],lib:['lib.es2023.d.ts','lib.dom.d.ts','lib.dom.iterable.d.ts']};
    const testFiles:string[]=[];
    if(tests){async function find(dir:string){for(const f of await fs.readdir(dir,{withFileTypes:true})){const next=path.join(dir,f.name);if(f.isDirectory())await find(next);else if(/\.tsx?$/.test(f.name)){entries.push(next);if(f.name.endsWith('.test.ts'))testFiles.push(next);}}}try{await find(path.join(root,'tests'));}catch(e:any){if(e.code!=='ENOENT')throw e;}}
    const program=ts.createProgram(entries,config),diagnostics=ts.getPreEmitDiagnostics(program);
    if(diagnostics.length)throw new Error(ts.formatDiagnosticsWithColorAndContext(diagnostics,{getCanonicalFileName:f=>f,getCurrentDirectory:()=>root,getNewLine:()=> '\n'}).slice(0,16384));
    for(const file of program.getSourceFiles())if(file.fileName.startsWith(root+path.sep)&&!file.fileName.includes(`${path.sep}node_modules${path.sep}`)&&!file.fileName.includes(`${path.sep}tests${path.sep}`)&&!file.isDeclarationFile)checkSource(path.relative(root,file.fileName),file.text);
    const compile=async(entry:string,output:string,platform:'browser'|'node')=>{
      const result=await build({entryPoints:[entry],outfile:output,absWorkingDir:root,bundle:true,format:'esm',platform,target:platform==='node'?'node26':'safari17',jsx:'automatic',plugins:[runtimeImports()],define:{'process.env.NODE_ENV':'"production"'},metafile:true,minify:platform==='browser',sourcemap:true,loader:{'.png':'file','.svg':'file','.woff2':'file'},nodePaths:[path.join(root,'node_modules')],...(platform==='node'?{banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}}:{} )});
      for(const input of Object.keys(result.metafile!.inputs)){if(input.startsWith('cc-runtime:'))continue;const resolved=path.resolve(root,input);if(![root,toolchain].some(base=>resolved.startsWith(path.resolve(base)+path.sep)))throw new Error(`Import escapes the pack: ${input}`);if(input.endsWith('.node'))throw new Error('Native add-ons are not supported');}
    };
    if(tests&&testFiles.length){
      const compiled:string[]=[];for(const [i,file]of testFiles.entries()){const target=path.join(temporary,'test-'+i+'.mjs');await compile(file,target,'node');compiled.push(target);}
      const output=await run(process.execPath,['--import',path.join(toolchain,'runtime/loader.mjs'),'--test',...compiled],{cwd:root,timeout:60000});process.stderr.write(output);
    }
    for(const f of manifest.functions){
      const bootstrap=path.join(root,`.cc-${f.id}.tsx`),directory=path.join(out,'functions',f.id,'web');await fs.mkdir(directory,{recursive:true});
      await fs.writeFile(bootstrap,`import {mount} from '@command-center/sdk/runtime';import {${f.uiExport} as definition} from ${JSON.stringify('./'+f.ui)};mount(definition,new URLSearchParams(location.search).get('tail')||'');`);
      await compile(bootstrap,path.join(directory,'app.js'),'browser');
      try{await fs.access(path.join(directory,'app.css'));}catch{await fs.writeFile(path.join(directory,'app.css'),'');}
      await fs.writeFile(path.join(directory,'index.html'),functionHTML());
    }
    const imports=manifest.functions.filter(f=>f.worker).map((f,i)=>`import {${f.workerExport} as w${i}} from ${JSON.stringify('./'+f.worker)};`);
    const workerEntry=path.join(root,'.cc-workers.ts');await fs.writeFile(workerEntry,imports.join('\n')+'\nexport function createWorkers(){return {'+manifest.functions.filter(f=>f.worker).map((f,i)=>`${JSON.stringify(f.mnemonic)}:w${i}`).join(',')+'};}\n');
    await compile(workerEntry,path.join(out,'worker.mjs'),'node');
    for(const asset of manifest.assets){const from=path.join(root,asset),to=path.join(out,asset);if(['artifact.json','worker.mjs','functions'].includes(asset.split('/')[0]))throw new Error(`Asset path ${asset} conflicts with installed code`);await fs.cp(from,to,{recursive:true});}
    const probe=`const m=await import(${JSON.stringify(pathToFileURL(path.join(out,'worker.mjs')).href)});const workers=m.createWorkers();let result={};for(const [name,w]of Object.entries(workers)){if(w.name!==name)throw Error('Worker mnemonic differs from manifest');result[name]={};for(const [op,d]of Object.entries(w.definition)){if(typeof w.handlers[op]!=='function'||typeof d.mutating!=='boolean'||typeof d.input?.parse!=='function'||typeof d.output?.parse!=='function')throw Error('Invalid worker contract');result[name][op]=d.mutating;}}console.log(JSON.stringify(result));`;
    const metadata=JSON.parse((await run(process.execPath,['--import',path.join(toolchain,'runtime/loader.mjs'),'--input-type=module','-e',probe],{cwd:root,timeout:10000})).trim().split('\n').at(-1)!);
    const artifact:PackArtifact={id:manifest.id,apiEpoch:manifest.apiEpoch,checkedWith:runtime.fingerprint,revision,worker:'worker.mjs',localSourceOrigins:manifest.localSourceOrigins,functions:manifest.functions.map(f=>({id:f.id,mnemonic:f.mnemonic,title:f.title,uiDirectory:`functions/${f.id}/web`,operations:metadata[f.mnemonic]??{},...(f.mcpReads===undefined?{}:{mcpReads:f.mcpReads})}))};
    if(privateBuild)artifact.privatePackSource=canonicalSource;
    const encoded=JSON.stringify(artifact,null,2)+'\n';
    await fs.writeFile(path.join(out,'artifact.json'),encoded);
    const integrity=privateBuild?(await privateArtifact(out)).integrity:undefined;
    await fs.mkdir(builds,{recursive:true});
    if(privateBuild&&await fs.realpath(builds)!==builds)throw new Error('Invalid private builds directory');
    // Stage on the destination filesystem so publication is one rename even across volumes.
    const staging=await fs.mkdtemp(path.join(builds,'.staging-'));
    try{
      const staged=path.join(staging,'artifact');await fs.cp(out,staged,{recursive:true});
      try{await fs.rename(staged,final);}catch(e:any){if(e.code!=='EEXIST'&&e.code!=='ENOTEMPTY')throw e;}
      if(privateBuild){
        const installed=await privateArtifact(final);
        if(installed.integrity!==integrity)throw new Error('Existing private pack artifact differs from the compiler output');
        return {...installed.artifact,integrity};
      }
      const installed=JSON.parse(await fs.readFile(path.join(final,'artifact.json'),'utf8')) as PackArtifact;
      if(!isDeepStrictEqual(installed,JSON.parse(encoded)))throw new Error('Existing pack artifact does not match the compiler snapshot');
      return installed;
    }finally{await fs.rm(staging,{recursive:true,force:true});}
  }finally{await fs.rm(temporary,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const mode=process.argv[4];
  if(mode==='--trusted-pack'&&!process.argv[5])throw new Error('Missing trusted pack ID');
  buildPack(process.argv[2],process.argv[3],path.dirname(fileURLToPath(import.meta.url)),mode==='--test',mode==='--trusted-pack'?process.argv[5]:undefined)
    .then(result=>console.log(JSON.stringify(result)),error=>{console.error(error.message);process.exitCode=1;});
}
