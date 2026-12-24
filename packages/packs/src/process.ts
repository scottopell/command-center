import {spawn} from 'node:child_process';
export async function run(command:string,args:string[],options:{cwd?:string;timeout?:number;leaseFd?:number}={}){
  return new Promise<string>((resolve,reject)=>{
    const stdio:Array<'ignore'|'pipe'|number>=['ignore','pipe','pipe'];
    if(options.leaseFd!==undefined)stdio.push(options.leaseFd);
    const child=spawn(command,args,{cwd:options.cwd,stdio});let output='',error='',timedOut=false;
    const timer=setTimeout(()=>{
      timedOut=true;
      if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
      // A subprocess can inherit these pipes. Stop draining at the deadline,
      // but still wait for close so the direct publisher has exited.
      child.stdout!.destroy();child.stderr!.destroy();
    },options.timeout??60000);
    child.stdout!.on('data',chunk=>{output=(output+chunk).slice(-1024*1024);});child.stderr!.on('data',chunk=>{error=(error+chunk).slice(-65536);});
    let spawnError:Error|undefined;
    child.once('error',e=>{spawnError=e;});
    child.once('close',code=>{
      clearTimeout(timer);
      if(timedOut)reject(new Error('Pack operation exceeded its deadline'));
      else if(spawnError)reject(spawnError);
      else if(code===0)resolve(output);
      else reject(new Error((error||output||`Pack command exited ${code}`).slice(-16384)));
    });
  });
}
