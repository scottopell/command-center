import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {withRenderer} from '../tests/fixtures/query-views-driver.mjs';
import {checkNotes,checkQueryViews} from '../tests/fixtures/query-views-renderer.mjs';
import {checkStrag} from '../tests/fixtures/strag-renderer.mjs';

const usage=`Usage: node scripts/test-data-query-browser.mjs \\
  --dist <built dist> --playwright-core <preinstalled package directory> \\
  --chromium <preinstalled headless executable> [--drqs | --host | --strag | --slow-chrome | --notes | --notes-artifact <immutable NOTES build directory>]

Runs the synthetic query views by default. --strag runs the built-in STRAG over synthetic diagnostics.
--slow-chrome tests SLOW NAV local siblings, context and Back.
--drqs runs the built-in DRQS with synthetic reads and no worker calls.
--host runs the built-in HOST with synthetic snapshots, never the machine provider.
--notes runs the NOTES smoke test instead;
--notes-artifact renders that existing NOTES UI against the new runtime and a scratch NOTES worker.
Uses temporary state and loopback only; does not start CommandCenter.app or install anything.`;
const {values}=parseArgs({options:{
  dist:{type:'string'},'playwright-core':{type:'string'},chromium:{type:'string'},
  drqs:{type:'boolean'},host:{type:'boolean'},strag:{type:'boolean'},'slow-chrome':{type:'boolean'}, 'strag-refresh':{type:'boolean'},notes:{type:'boolean'},'notes-artifact':{type:'string'},help:{type:'boolean'},
}});
const options={dist:values.dist,playwrightCore:values['playwright-core'],chromium:values.chromium};
const artifact=values['notes-artifact'];
if(values.help)console.log(usage);
else if(!Object.values(options).every(Boolean)||artifact===''||[values.drqs,values.host,values.strag,values['slow-chrome'],values['strag-refresh'],values.notes||artifact].filter(Boolean).length>1) {
  console.error(usage);
  process.exitCode=1;
}else if(values.drqs) {
  const {drqsScenario}=await import('../tests/fixtures/drqs-renderer.mjs');
  const {drqsRead,check}=drqsScenario();
  await withRenderer({...options,mnemonic:'DRQS',drqsRead},check);
}else if(values.host) {
  const {hostScenario}=await import('../tests/fixtures/host-renderer.mjs');
  const {hostSnapshot,check}=hostScenario();
  await withRenderer({...options,mnemonic:'HOST',hostSnapshot},check);
}else if(values['strag-refresh']) {
  const {stragRefreshScenario}=await import('../tests/fixtures/strag-refresh-renderer.mjs');
  const {stragRead,check}=stragRefreshScenario();
  await withRenderer({...options,mnemonic:'STRAG',stragRead},check);
}else if(values.strag) {
  await withRenderer({...options,mnemonic:'STRAG'},checkStrag);
}else if(values['slow-chrome']) {
  const {checkSlowChrome}=await import('../tests/fixtures/slow-chrome-renderer.mjs');
  await withRenderer({...options,mnemonic:'SLOW'},checkSlowChrome);
}else if(values.notes||artifact) {
  const source=fileURLToPath(new URL('../examples/notes-pack/',import.meta.url));
  await withRenderer({...options,source,mnemonic:'NOTES',artifact},driver=>checkNotes(driver,{existingArtifact:Boolean(artifact)}));
}else{
  const source=fileURLToPath(new URL('../tests/fixtures/query-views/',import.meta.url));
  await withRenderer({...options,source,mnemonic:'QVIEW'},checkQueryViews);
}
