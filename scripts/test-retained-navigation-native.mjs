// Run from an unlocked macOS desktop. --prepare-only also runs the windowless scratch preflight, never XCTest.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const args=process.argv.slice(2);
const prepareOnly=args.length===1 && args[0]==='--prepare-only';
if (process.platform!=='darwin' || (args.length && !prepareOnly)) {
  console.error('Usage on macOS: node scripts/test-retained-navigation-native.mjs [--prepare-only]');
  process.exit(2);
}
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const methods=[
  'testRegisteredFunctionPushBackAndCancel',
  'testRegisteredFunctionMixedDepthScrollAndLoad',
  'testRegisteredFunctionReconcilesSyntheticProvider',
  'testBrowserPanelFocusWithRetainedNavigation',
];
const bundleName='RetainedNavigationProbeTests';
const output=mkdtempSync('/private/tmp/cc-retained-navigation-');
const evidence=path.join(output,'evidence.txt');
const scratch=path.join(output,'scratch');
const resources=path.join(scratch,'Resources');
mkdirSync(resources,{recursive:true});
const save=text=>appendFileSync(evidence,`${text}\n`);
console.log(`Evidence: ${evidence}`);
save(`${prepareOnly?'prepare only (no tests)':'foreground native probe'} — ${new Date().toISOString()}`);

function environment(name) {
  const sandbox=path.join(scratch,name);
  const home=path.join(sandbox,'home'),tmp=path.join(sandbox,'tmp'),data=path.join(sandbox,'data');
  for (const directory of [home,tmp,data]) mkdirSync(directory,{recursive:true});
  // Do not inherit credentials, proxy settings, tool overrides or XCTest configuration.
  return {PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',LC_ALL:'en_US.UTF-8',
    HOME:home,CFFIXED_USER_HOME:home,TMPDIR:tmp,TMP:tmp,TEMP:tmp,
    COMMAND_CENTER_DATA_DIR:data,CC_RETAINED_NAVIGATION_RESOURCES:resources};
}

let activeStop, interrupted;
for (const signal of ['SIGINT','SIGTERM','SIGHUP']) process.on(signal,()=>{
  interrupted??=signal;
  activeStop?.(`interrupted by ${signal}`);
});
const compileDeadline=performance.now()+150_000;
const remainingCompile=()=>Math.max(0,compileDeadline-performance.now());

function run(label,command,argv,{env,ms,cwd=scratch,cleanup=false,log,expectedExit=0}) {
  if (!cleanup && interrupted) throw new Error(`interrupted by ${interrupted}`);
  if (ms<=0) throw new Error(`${label}: build time limit exhausted`);
  return new Promise((resolve,reject)=>{
    // The detached child leads its own process group. Kill the whole group, not just the driver.
    const child=spawn(command,argv,{cwd,env,detached:true,stdio:['ignore','pipe','pipe']});
    let failure, size=0, killTimer, drainTimer;
    const chunks=[];
    const kill=()=>{
      if (!child.pid) return;
      try { process.kill(-child.pid,'SIGKILL'); }
      catch (error) { if (error.code!=='ESRCH') failure??=`process-group cleanup failed: ${error.message}`; }
    };
    const stop=reason=>{
      failure??=reason;
      kill();
      // A process outside this group could still have a copy of a pipe.
      killTimer??=setTimeout(()=>{ child.stdout.destroy();child.stderr.destroy();child.unref();finish(); },2_000);
    };
    if (!cleanup) activeStop=stop;
    const timeout=setTimeout(()=>stop(`timed out after ${Math.ceil(ms/1000)}s`),ms);
    const capture=chunk=>{
      size+=chunk.length;
      if (size<=1024*1024) chunks.push(chunk);
      else stop('output exceeded 1 MiB');
    };
    child.stdout.on('data',capture);
    child.stderr.on('data',capture);
    let done=false;
    function finish(code,signal) {
      if (done) return;
      done=true;
      clearTimeout(timeout);clearTimeout(killTimer);clearTimeout(drainTimer);
      if (activeStop===stop) activeStop=undefined;
      const text=Buffer.concat(chunks).toString('utf8');
      if (log) {
        try {writeFileSync(log,text,{mode:0o600});}
        catch (error) {failure??=`could not save test output: ${error.message}`;}
      }
      if (!failure && code===expectedExit) resolve(text);
      else reject(new Error(`${label}: ${failure ?? `exit ${signal ?? code}`}\n${text.trim().slice(-6000)}`));
    }
    child.on('error',error=>{failure??=error.message;finish();});
    child.on('exit',()=>{
      kill();
      drainTimer=setTimeout(()=>stop('output pipes did not close'),1_000);
    });
    child.on('close',finish);
  });
}

function receipt(text,method) {
  const lines=text.split(/\r?\n/);
  const cases=lines.filter(line=>line.startsWith('Test Case ') && / (?:started|passed|failed|skipped)\b/.test(line));
  const prefix=`Test Case '-[${bundleName}.NavigationTests ${method}]'`;
  const unqualified=`Test Case '-[NavigationTests ${method}]'`;
  const reports=lines.filter(line=>/^\s*Executed \d+ tests?,/.test(line));
  const valid=cases.length===2 && [prefix,unqualified].some(name=>cases[0]===`${name} started.` &&
    cases[1].startsWith(`${name} passed (`) && / passed \(\d+(?:\.\d+)? seconds\)\.$/.test(cases[1]));
  if (!valid || !reports.length || reports.some(line=>!/^\s*Executed 1 test, with 0 failures \(0 unexpected\)/.test(line)) ||
      lines.some(line=>/\btest skipped\b|\bskipped:/i.test(line))) {
    throw new Error(`Invalid XCTest receipt for NavigationTests/${method} (expected exactly one started and passed case)\n${text.trim().slice(-6000)}`);
  }
  return cases[1];
}

const buildEnv=environment('build');
const buildStep=(label,command,argv)=>run(label,command,argv,{env:buildEnv,ms:remainingCompile()});
try {
  const developer=(await buildStep('find Xcode','/usr/bin/xcode-select',['-p'])).trim();
  const platform=path.join(developer,'Platforms/MacOSX.platform/Developer');
  const swift=path.join(developer,'Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc');
  const xctest=path.join(platform,'Library/Xcode/Agents/xctest');
  const sdk=path.join(platform,'SDKs/MacOSX.sdk');
  buildEnv.DEVELOPER_DIR=developer;
  // Cross-check the installed platform executable's static usage. Do not execute it here.
  const usage=await buildStep('inspect XCTest selection interface','/usr/bin/strings',[xctest]);
  if (!usage.includes('xctest [-XCTest <TestClassOne/testMethodA>(,...)] <path to test bundle>')) {
    throw new Error(`Unrecognized hostless selection interface: ${xctest}`);
  }
  save(`Runner: ${xctest}`);
  for (const method of methods) save(`Selection: -XCTest NavigationTests/${method} ${bundleName}.xctest`);

  const workspace=path.join(scratch,'runtime-build');
  const runtime=path.join(resources,'toolchain/runtime');
  mkdirSync(workspace);
  // buildHostRuntime writes its generated entry files relative to its root. Only inputs are symlinked.
  for (const input of ['packages','node_modules','package.json']) symlinkSync(path.join(root,input),path.join(workspace,input));
  const runtimeBuilder=pathToFileURL(path.join(root,'packages/packs/src/runtime-build.ts')).href;
  await buildStep('build SDK runtime from checkout',process.execPath,['--input-type=module','--eval',
    `import {buildHostRuntime} from ${JSON.stringify(runtimeBuilder)};await buildHostRuntime(process.argv[1],process.argv[2]);`,workspace,runtime]);
  const manifest=JSON.parse(readFileSync(path.join(runtime,'runtime.json'),'utf8'));
  if (manifest.apiEpoch!==1 || manifest.retainedNavigation!==true) throw new Error('Expected the epoch-1 retained-navigation SDK runtime');
  writeFileSync(path.join(resources,'catalog.json'),JSON.stringify({commands:[],localSourceOrigins:[],apiEpoch:manifest.apiEpoch}));
  function buildInventory(directory,prefix='') {
    return readdirSync(directory,{withFileTypes:true}).flatMap(entry=>{
      const relative=prefix+entry.name;
      if (entry.isDirectory()) return buildInventory(path.join(directory,entry.name),relative+'/');
      if (entry.isFile()) return [relative];
      throw new Error(`Unexpected SDK build entry: ${relative}`);
    });
  }
  const runtimeFiles=buildInventory(runtime).sort();
  writeFileSync(path.join(resources,'runtime-files.json'),JSON.stringify(runtimeFiles));
  save(`Retained SDK runtime: epoch ${manifest.apiEpoch}; fingerprint ${manifest.fingerprint}`);

  const production=path.join(root,'native/CommandCenter');
  const sources=readdirSync(production).filter(name=>name.endsWith('.swift') && name!=='main.swift').sort()
    .map(name=>path.join(production,name));
  const tests=['NavigationTests.swift','ForegroundSupport.swift'].map(name=>path.join(root,'native/CommandCenterTests',name));
  const target=`${process.arch==='arm64'?'arm64':'x86_64'}-apple-macos14.0`;
  const flags=['-sdk',sdk,'-target',target,'-swift-version','5','-module-cache-path',path.join(scratch,'ModuleCache'),
    '-D','RETAINED_NAVIGATION_PROBE'];
  const plugin=path.join(scratch,`${bundleName}.xctest`);
  const executables=path.join(plugin,'Contents/MacOS');
  mkdirSync(executables,{recursive:true});
  const dylib=path.join(executables,'libCommandCenter.dylib');
  const binary=path.join(executables,bundleName);
  await buildStep('compile CommandCenter dylib',swift,[...flags,'-enable-testing','-parse-as-library','-emit-library',
    '-module-name','CommandCenter','-emit-module','-emit-module-path',path.join(scratch,'CommandCenter.swiftmodule'),
    '-Xlinker','-install_name','-Xlinker','@loader_path/libCommandCenter.dylib','-o',dylib,...sources]);
  const frameworkPaths=['Library/Frameworks','Library/PrivateFrameworks','usr/lib'].map(where=>path.join(platform,where));
  await buildStep('link hostless XCTest plugin',swift,[...flags,'-emit-library','-module-name',bundleName,
    '-Xlinker','-bundle','-I',scratch,'-L',executables,'-lCommandCenter','-F',frameworkPaths[0],'-F',frameworkPaths[1],
    '-I',frameworkPaths[2],'-L',frameworkPaths[2],'-framework','XCTest',
    ...frameworkPaths.flatMap(where=>['-Xlinker','-rpath','-Xlinker',where]),'-o',binary,...tests]);
  writeFileSync(path.join(plugin,'Contents/Info.plist'),`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>${bundleName}</string>
<key>CFBundleIdentifier</key><string>local.commandcenter.retained-navigation-probe</string>
<key>CFBundlePackageType</key><string>BNDL</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>
`);
  await buildStep('validate plugin plist','/usr/bin/plutil',['-lint',path.join(plugin,'Contents/Info.plist')]);
  const header=await buildStep('inspect plugin Mach-O','/usr/bin/otool',['-hv',binary]);
  const links=await buildStep('inspect plugin dependencies','/usr/bin/otool',['-L',binary]);
  if (!/\bBUNDLE\b/.test(header) || !links.includes('@loader_path/libCommandCenter.dylib') || !links.includes('XCTest.framework')) {
    throw new Error(`Unexpected XCTest link\n${header}\n${links}`);
  }
  const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
  save(`Linked ${target} hostless plugin: SHA-256 ${digest(binary)}`);
  save(`Linked CommandCenter dylib: SHA-256 ${digest(dylib)}`);
  const selectors=await buildStep('inspect linked test selectors','/usr/bin/otool',['-ov',binary]);
  for (const method of methods) {
    // Swift async tests expose an Objective-C completion-handler selector; XCTest displays and selects the Swift name.
    if (!new RegExp(`\\b${method}(?:WithCompletionHandler:)?$`,'m').test(selectors)) {
      throw new Error(`Missing linked Objective-C test selector NavigationTests/${method}`);
    }
  }
  save(`All ${methods.length} selected methods are present in the linked plugin.`);
  const preflight=path.join(executables,'retained-navigation-preflight');
  await buildStep('link windowless setup preflight',swift,[...flags,'-parse-as-library','-I',scratch,'-L',executables,
    '-lCommandCenter','-o',preflight,path.join(root,'scripts/retained-navigation-native-preflight.swift')]);
  const preflightLinks=await buildStep('inspect setup preflight dependencies','/usr/bin/otool',['-L',preflight]);
  if (!preflightLinks.includes('@loader_path/libCommandCenter.dylib') || preflightLinks.includes('XCTest.framework')) {
    throw new Error(`Unexpected windowless preflight link\n${preflightLinks}`);
  }
  save(`Linked windowless preflight: SHA-256 ${digest(preflight)}`);
  async function checkSetup(label,env,refusal) {
    const text=(await run(label,preflight,[],{env,ms:remainingCompile(),expectedExit:refusal?2:0})).trim();
    const prefix=refusal?`REFUSED scratch setup: ${refusal}`:'PASS scratch setup and SDK pin (epoch 1): ';
    if (!text.startsWith(prefix)) throw new Error(`${label}: unexpected preflight output\n${text}`);
    save(`${label}: ${text}`);
  }
  const testEnvs=methods.map(method=>environment(method));
  for (const [i,env] of testEnvs.entries()) await checkSetup(methods[i],env);
  const preflightEnv=environment('preflight-controls');
  for (const base of ['/private/tmp','/tmp']) for (const slash of ['','/']) {
    const spelling=value=>value.replace(/^\/private\/tmp/,base)+slash;
    await checkSetup(`${base} ${slash?'with':'without'} trailing slash`,{...preflightEnv,
      CC_RETAINED_NAVIGATION_RESOURCES:spelling(resources),COMMAND_CENTER_DATA_DIR:spelling(preflightEnv.COMMAND_CENTER_DATA_DIR)});
  }
  const missing={...preflightEnv};delete missing.CC_RETAINED_NAVIGATION_RESOURCES;
  await checkSetup('absent resource override',missing,'Missing CC_RETAINED_NAVIGATION_RESOURCES');
  const missingData={...preflightEnv};delete missingData.COMMAND_CENTER_DATA_DIR;
  await checkSetup('absent data override',missingData,'Missing COMMAND_CENTER_DATA_DIR');
  await checkSetup('outside temporary root',{...preflightEnv,CC_RETAINED_NAVIGATION_RESOURCES:'/private/var/tmp'},
    'CC_RETAINED_NAVIGATION_RESOURCES must be an absolute path in /private/tmp');
  await checkSetup('wrong resource layout',{...preflightEnv,CC_RETAINED_NAVIGATION_RESOURCES:path.join(scratch,'runtime-build')},'Resources must be');
  await checkSetup('wrong data run',{...preflightEnv,
    COMMAND_CENTER_DATA_DIR:preflightEnv.COMMAND_CENTER_DATA_DIR.replace(`${output}/`,`${output}-other/`)},'Data must be');
  await checkSetup('resource/data overlap',{...preflightEnv,
    COMMAND_CENTER_DATA_DIR:path.join(resources,'data')},'Data must be');
  mkdirSync(path.join(resources,'data'));
  try {
    // On a case-sensitive volume the same spelling fails the directory check instead.
    const caseAlias=path.join(scratch,'resources','data');
    let caseInsensitive=true;
    try {readdirSync(caseAlias);} catch(error) {if(error.code!=='ENOENT') throw error;caseInsensitive=false;}
    await checkSetup('case-folded resource/data overlap',{...preflightEnv,COMMAND_CENTER_DATA_DIR:caseAlias},
      caseInsensitive?'Data case must not be':'Invalid data:');
  } finally {await buildStep('remove overlap control','/bin/rmdir',[path.join(resources,'data')]);}
  await checkSetup('slash with combining mark',{...preflightEnv,
    COMMAND_CENTER_DATA_DIR:path.join(scratch,'preflight-controls','\u0301','data')},'Data must be');
  await checkSetup('path traversal spelling',{...preflightEnv,CC_RETAINED_NAVIGATION_RESOURCES:`${resources}/../Resources`},'Invalid components');
  async function refusingLink(entry,kind,env,refusal) {
    const moved=`${entry}-real`;
    renameSync(entry,moved);
    try {
      symlinkSync(moved,entry,kind);
      try {await checkSetup(`same-tree ${path.basename(entry)} symlink`,env,refusal);}
      finally {unlinkSync(entry);}
    } finally {renameSync(moved,entry);}
  }
  await refusingLink(resources,'dir',preflightEnv,'Invalid resources:');
  await refusingLink(preflightEnv.COMMAND_CENTER_DATA_DIR,'dir',preflightEnv,'Invalid data:');
  await refusingLink(path.dirname(runtime),'dir',preflightEnv,'Invalid SDK runtime:');
  await refusingLink(path.join(runtime,'runtime.json'),'file',preflightEnv,'Invalid runtime.json:');
  const manifestFile=path.join(runtime,'runtime.json');
  renameSync(manifestFile,`${manifestFile}-saved`);
  try {await checkSetup('missing runtime manifest',preflightEnv,'Invalid runtime.json:');}
  finally {renameSync(`${manifestFile}-saved`,manifestFile);}
  const unmodifiedManifest=readFileSync(manifestFile);
  const incomplete=JSON.parse(unmodifiedManifest);
  delete incomplete.imports['@command-center/runtime/sdk'];
  try {
    writeFileSync(manifestFile,JSON.stringify(incomplete));
    await checkSetup('missing fixture import',preflightEnv,'Missing fixture SDK import: sdk');
  } finally {writeFileSync(manifestFile,unmodifiedManifest);}
  const chunk=runtimeFiles.find(file=>file.startsWith('browser/chunks/')&&file.endsWith('.js'));
  if (!chunk) throw new Error('Expected bundled SDK browser chunks');
  const chunkFile=path.join(runtime,chunk);
  renameSync(chunkFile,`${chunkFile}-saved`);
  try {await checkSetup('missing browser chunk',preflightEnv,'Invalid SDK asset:');}
  finally {renameSync(`${chunkFile}-saved`,chunkFile);}
  await refusingLink(chunkFile,'file',preflightEnv,'Invalid SDK asset:');
  if (prepareOnly) save('Prepared; no XCTest process executed.');
  else for (const [i,method] of methods.entries()) {
    console.log(`Running NavigationTests/${method}`);
    const text=await run(method,xctest,['-XCTest',`NavigationTests/${method}`,plugin],{
      env:testEnvs[i],ms:90_000,log:path.join(output,`${method}.log`),
    });
    save(receipt(text,method));
  }
} catch (error) {
  save(error.message);
  console.error(error.message);
  process.exitCode=1;
} finally {
  // Run cleanup outside the build/test budget; remove only this run's scratch tree, not its evidence.
  try {
    await run('scratch cleanup','/bin/rm',['-rf',scratch],{cwd:output,env:{PATH:'/usr/bin:/bin'},ms:10_000,cleanup:true});
    save('Scratch removed.');
  } catch (error) {
    save(error.message);
    console.error(error.message);
    process.exitCode=1;
  }
  if (interrupted) process.exitCode=1;
}
if (!process.exitCode) console.log(prepareOnly?'Prepared and verified scratch setup; XCTest was not run.':`All ${methods.length} selected native tests passed.`);
