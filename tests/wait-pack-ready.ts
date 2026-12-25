import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import type {PackManager} from '../packages/packs/src/manager.ts';

// A late source notification can start a rebuild after add/build returned.
// Wait only for that transition; never switch revisions or retry an apply.
export async function waitPackReady(packs:PackManager,id:string,revision:string){
  const deadline=performance.now()+10_000;
  for(;;){
    const pack=packs.list().find(entry=>entry.id===id);
    assert.ok(pack&&!pack.removed,`Missing registration for ${id}`);
    assert.equal(pack.candidate,revision,`Candidate changed for ${id}`);
    assert.notEqual(pack.status,'failed',`Build failed for ${id}`);
    if(!pack.building&&(pack.status==='ready'||pack.status==='active'))return;
    assert.ok(pack.building||pack.status==='changed'||pack.status==='building',`Unexpected state for ${id}: ${pack.status}`);
    assert.ok(performance.now()<deadline,`Pack ${id} did not settle: ${pack.status}, building=${pack.building}`);
    await delay(20);
  }
}
