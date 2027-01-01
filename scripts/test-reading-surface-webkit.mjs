// npm exec --offline -- node scripts/test-reading-surface-webkit.mjs
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

if (process.platform!=='darwin') throw new Error('The reading surface regression requires macOS WebKit.');
const root=fileURLToPath(new URL('../',import.meta.url));
const scratch=mkdtempSync(path.join(tmpdir(),'cc-reading-webkit-'));
try {
  await build({
    absWorkingDir:root,
    entryPoints:{fixture:'tests/fixtures/reading-surface-webkit.tsx',sdk:'packages/sdk/src/style.css'},
    outdir:scratch,
    bundle:true,format:'iife',platform:'browser',target:'safari18',jsx:'automatic',
    // The fixture's about:blank document has no query string. Advertise the
    // native capability at build time to exercise the real reader bridge.
    define:{'process.env.NODE_ENV':'"production"','location.search':'"?readingControls=1"'},
  });
  // No app, service, network server or inherited application credentials/configuration.
  execFileSync('/usr/bin/xcrun',[
    'swift',path.join(root,'scripts/reading-surface-webkit-probe.swift'),
    ...['fixture.js','sdk.css','fixture.css'].map(name=>path.join(scratch,name)),
  ],{
    cwd:scratch,stdio:'inherit',timeout:90_000,
    env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:scratch,CFFIXED_USER_HOME:scratch,TMPDIR:scratch,
      ...(process.env.DEVELOPER_DIR?{DEVELOPER_DIR:process.env.DEVELOPER_DIR}:{})},
  });
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
