import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {withRenderer} from '../tests/fixtures/query-views-driver.mjs';
import {checkNotes,checkQueryViews} from '../tests/fixtures/query-views-renderer.mjs';

const usage=`Usage: node scripts/test-data-query-browser.mjs \\
  --dist <built dist> --playwright-core <preinstalled package directory> \\
  --chromium <preinstalled headless executable> [--notes | --notes-artifact <immutable NOTES build directory>]

Runs the synthetic query views by default. --notes runs the NOTES smoke test instead;
--notes-artifact renders that existing NOTES UI against the new runtime and a scratch NOTES worker.
Uses temporary state and loopback only; does not start CommandCenter.app or install anything.`;
const {values}=parseArgs({options:{
  dist:{type:'string'},'playwright-core':{type:'string'},chromium:{type:'string'},
  notes:{type:'boolean'},'notes-artifact':{type:'string'},help:{type:'boolean'},
}});
const options={dist:values.dist,playwrightCore:values['playwright-core'],chromium:values.chromium};
const artifact=values['notes-artifact'];
if(values.help)console.log(usage);
else if(!Object.values(options).every(Boolean)||artifact==='') {
  console.error(usage);
  process.exitCode=1;
}else if(values.notes||artifact) {
  const source=fileURLToPath(new URL('../examples/notes-pack/',import.meta.url));
  await withRenderer({...options,source,mnemonic:'NOTES',artifact},checkNotes);
}else{
  const source=fileURLToPath(new URL('../tests/fixtures/query-views/',import.meta.url));
  await withRenderer({...options,source,mnemonic:'QVIEW'},checkQueryViews);
}
