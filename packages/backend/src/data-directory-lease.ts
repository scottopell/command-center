import {spawnSync} from 'node:child_process';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';
import {AppError} from '../../contracts/src/core.ts';

export const leaseBusyExitCode=75;

// Keep the same open file description in the backend and its worker. If the
// backend dies first, a contender must still wait for the worker to exit.
// Never unlink the lock file: contenders must lock the same inode.
export async function claimDataDirectory(directory:string){
  const invalid=()=>new AppError('data_directory_lease_invalid','The backend could not lock the data directory.');
  const file=await open(path.join(directory,'.cc-backend-lease'),
    constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600).catch(error=>{
    if(error.code==='ELOOP')throw invalid();
    throw error;
  });
  try{
    const info=await file.stat();
    if(!info.isFile()||info.nlink!==1||info.size!==0)throw invalid();
    const attempt=spawnSync('/usr/bin/lockf',['-s','-t','0','3'],{stdio:['ignore','ignore','ignore',file.fd]});
    if(attempt.status===leaseBusyExitCode)throw new AppError('data_directory_busy','A CommandCenter backend already owns this data directory.');
    if(attempt.error||attempt.status!==0)throw invalid();
    return file;
  }catch(error){await file.close();throw error;}
}
