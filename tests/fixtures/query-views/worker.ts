import {AppError,defineWorker} from '@command-center/sdk/worker';
import {contract} from './contract.ts';

export const queryViewsWorker=defineWorker(contract,{
  list:async({kv},input)=>{
    if(input.search==='retry'&&!await kv.get('recovered'))throw new AppError('fixture_failure','Synthetic list failure.');
    const range=input.range.days===null?input.range.since.slice(0,10):`${input.range.days}d`;
    const key=`${input.search||'default'} / ${input.scope} / ${input.includeClosed?'closed':'open-only'} / ${range} / page ${input.page+1}`;
    const rows=input.search==='empty'?[]:[`Row ${input.offset+1}: ${key}`,`Row ${input.offset+2}: ${key}`];
    return {summary:`Summary: ${key}`,rows};
  },
  independent:async(_context,{key})=>({label:`Independent: ${key}`}),
  recover:async({kv})=>{await kv.put('recovered',true);return {recovered:true as const};},
});
