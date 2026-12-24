import {z} from 'zod';
import {createHash} from 'node:crypto';
import {epochError} from './runtime-contract.ts';
export {API_EPOCH,epochError} from './runtime-contract.ts';

const identifier=z.string().regex(/^[a-z][a-z0-9.-]{0,95}$/);
export const mcpServer=z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const mcpTool=z.string().min(1).refine(s=>!/^\p{White_Space}|\p{White_Space}$|[\p{Cc}*]/u.test(s));
// Zod records discard __proto__ before key validation; reject it in the input.
export const mcpReadsSchema=z.unknown().refine(raw=>raw===null||typeof raw!=='object'||!Object.hasOwn(raw,'__proto__'),'Invalid MCP read alias')
  .pipe(z.record(identifier,z.strictObject({server:mcpServer,tool:mcpTool})))
  .refine(reads=>Object.keys(reads).length<=64,'Declare at most 64 MCP reads per function');
export type McpReads=z.output<typeof mcpReadsSchema>;
const relative=z.string().min(1).max(512).refine(p=>!p.startsWith('/')&&!p.includes('\\')&&!p.split('/').some(s=>s==='..'||s==='.'),'Use a path inside the pack');
export const manifestSchema=z.strictObject({
  id:identifier,apiEpoch:z.number().int().positive(),
  functions:z.array(z.strictObject({id:identifier,mnemonic:z.string().regex(/^[A-Z][A-Z0-9]{0,31}$/),title:z.string().min(1).max(160),ui:relative,uiExport:z.string().regex(/^[A-Za-z_$][\w$]*$/),worker:relative.optional(),workerExport:z.string().regex(/^[A-Za-z_$][\w$]*$/).optional(),mcpReads:mcpReadsSchema.optional()})).min(1).max(64),
  assets:z.array(relative).max(64).default([]),
  localSourceOrigins:z.array(z.string().refine(value=>{try{const u=new URL(value);return u.protocol==='http:'&&['localhost','127.0.0.1'].includes(u.hostname)&&!u.username&&!u.password&&u.origin===value;}catch{return false;}},'Use an exact loopback HTTP origin')).max(32).default([]),
}).superRefine((m,ctx)=>{
  for(const key of ['id','mnemonic'] as const)if(new Set(m.functions.map(f=>f[key])).size!==m.functions.length)ctx.addIssue({code:'custom',message:`Duplicate function ${key}`,path:['functions']});
  for(const [i,f] of m.functions.entries()){
    if(Boolean(f.worker)!==Boolean(f.workerExport))ctx.addIssue({code:'custom',message:'worker and workerExport must be supplied together',path:['functions',i]});
    if(f.mcpReads&&Object.keys(f.mcpReads).length&&!f.worker)ctx.addIssue({code:'custom',message:'MCP reads require a worker',path:['functions',i,'mcpReads']});
  }
});
export type PackManifest=z.output<typeof manifestSchema>;
export function parsePackManifest(raw:unknown):PackManifest {
  if(raw&&typeof raw==='object'&&!Array.isArray(raw)){const reason=epochError(Reflect.get(raw,'apiEpoch'));if(reason)throw new Error(reason);}
  return manifestSchema.parse(raw);
}
export interface InstalledFunction {id:string;mnemonic:string;title:string;uiDirectory:string;operations:Record<string,boolean>;mcpReads?:McpReads}
export interface PackArtifact {id:string;apiEpoch:number;checkedWith?:string;revision:string;worker:string;functions:InstalledFunction[];localSourceOrigins:string[];privatePackSource?:string}
export interface PackRegistration {id:string;source:string;active?:string;candidate?:string;activeIntegrity?:string;candidateIntegrity?:string;removed?:boolean;functionIds?:string[];incompatible?:string;status:'changed'|'building'|'ready'|'failed'|'active';error?:string}
// REQ-PK-004: mnemonic changes cannot transfer storage ownership.
export function storageNamespace(packId:string,functionId:string){return 'pack-'+createHash('sha256').update(`${packId}\0${functionId}`).digest('hex');}
export function assertNoConflicts(packs:PackArtifact[]){
  const identities=new Set<string>(),commands=new Map<string,string>();
  for(const pack of packs){
    if(identities.has(pack.id))throw new Error(`Pack ${pack.id} is already installed`);identities.add(pack.id);
    for(const f of pack.functions){const prior=commands.get(f.mnemonic);if(prior)throw new Error(`${f.mnemonic} is provided by both ${prior} and ${pack.id}; remove the conflict before applying`);commands.set(f.mnemonic,pack.id);}
  }
}
