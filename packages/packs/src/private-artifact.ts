import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {PackArtifact} from './manifest.ts';

async function regularFile(file:string){
  const fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const info=await fd.stat();
    if(!info.isFile()||info.nlink!==1)throw new Error('Private pack artifact must use regular files');
    return await fd.readFile();
  }finally{await fd.close();}
}

// Integrity of the host's installed build, not a sandbox for trusted pack code.
export async function privateArtifact(directory:string){
  if(!(await fs.lstat(directory)).isDirectory()||await fs.realpath(directory)!==directory)throw new Error('Invalid private build directory');
  const metadata=await regularFile(path.join(directory,'artifact.json'));
  const artifact=JSON.parse(metadata.toString('utf8')) as PackArtifact;
  if(artifact.worker!=='worker.mjs')throw new Error('Invalid private pack worker entry');
  const worker=await regularFile(path.join(directory,'worker.mjs'));
  const integrity=createHash('sha256').update(`${metadata.length}:`).update(metadata).update(worker).digest('hex');
  return {artifact,integrity,worker};
}
